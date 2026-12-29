package orchestrator

// 取消、重试与跳过：用户主动干预 Task / Runner 的入口与取消结算。

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/store"
)

// CancelTask 取消 Task：store.CancelTask 落 cancelling + 批量 SKIPPED（传播到 clean 为止）
// + cancel_requested；本层停掉进行中的非 clean Job → runner 落 canceled → 推进 clean。
func (s *Scheduler) CancelTask(ctx context.Context, taskID, actor string) error {
	if _, err := s.st.CancelTask(ctx, taskID, actor); err != nil {
		return err
	}
	// 与 controller 每轮推进的收口同一条路径：只停非 clean 行，clean 留给调度器跑完。
	s.cancelRequestedRunners(ctx)
	return s.settleCancel(ctx, taskID)
}

// cancelActiveRunner 删 Job 并把执行记录落成 canceled（尽力而为，不阻塞）。
func (s *Scheduler) cancelActiveRunner(ctx context.Context, k domain.RunnerKey) {
	rr, err := s.st.RunnerRuns.Get(ctx, nil, k)
	if err != nil {
		return
	}
	jobID := rr.JobID
	s.cancelJobAsync(ctx, jobID)
	// Job 已请求删除：CAS preparing|running → canceled（竞态下先落库者胜）。
	applied, err := s.mach.Runners.Cancel(ctx, k, "system:orchestrator")
	if err != nil {
		if !errors.Is(err, domain.ErrConflict) && !errors.Is(err, domain.ErrPrecondition) {
			s.logf("orchestrator: cancel runner %s: %v", k.ID(), err)
		}
	} else if rr.Role == domain.RoleClean && !applied.Noop {
		// 02 R7 的兜底：cancelling 超过 CancelSettleTimeout，不再等 clean 跑完就落终态。
		// 服务此时可能还没拆除——记 cleanup_failed（不改终态，进 §9.3 重放清单）。
		if got, gerr := s.st.RunnerRuns.Get(ctx, nil, k); gerr == nil {
			s.emitCleanOutcome(ctx, k, got, domain.RunnerCanceled, "cancel_settle_timeout")
		}
	}
	// #361：取消/超时收口后立刻重采并覆盖归档快照（canceled → phase=blocked），
	// 不能等 RUNNING 采样（那会停在 deploying）。
	if rr.Role == domain.RoleDeploy {
		if got, gerr := s.st.RunnerRuns.Get(ctx, nil, k); gerr == nil {
			s.archiveOneDeployState(ctx, got)
		}
	}
}

// settleCancel 是取消与对账共用的收口：把 cancelling Task 的管道推进到 clean 为止；
// 全部终态且没有 clean 可执行时直接落 canceled。
func (s *Scheduler) settleCancel(ctx context.Context, taskID string) error {
	t, err := s.st.Tasks.Get(ctx, nil, taskID)
	if err != nil {
		return err
	}
	if domain.TaskStatus(t.Status) != domain.TaskCancelling {
		return nil
	}
	runs, err := s.st.RunnerRuns.ListByAttempt(ctx, nil, taskID, t.CurrentAttempt)
	if err != nil {
		return err
	}
	// 有仍在执行的行：等它的 Watch 回调收口，这里不能落 canceled。此时只可能是 clean——非 clean
	// 行由 cancelRequestedRunners 先行停掉；clean 负责回收服务，必须跑完。若在此落 Task 终态，
	// effectCloseActive 会把它改写成 canceled，服务 Pod 日志也会在 clean 结束前停止采集。
	if active := activeRuns(runs); len(active) > 0 {
		if !s.cancelSettleExpired(ctx, taskID) {
			return nil
		}
		// 02 R7 的兜底：等不下去了。先停掉剩余的 Job（不留还在跑的 clean），再落终态。
		s.logf("orchestrator: task %s cancelling beyond %s: stop waiting for clean and settle",
			taskID, s.cfg.CancelSettleTimeout)
		for i := range active {
			s.cancelActiveRunner(ctx, active[i].Key())
		}
	}
	// 已 queued 的交给调度器；找第一个 pending（effects 保证只可能是 clean）。
	for _, rr := range runs {
		if rr.Status == string(domain.RunnerQueued) {
			return nil
		}
	}
	for _, rr := range runs {
		if rr.Status == string(domain.RunnerPending) {
			if _, err := s.mach.Runners.Queue(ctx, rr.Key()); err != nil &&
				!errors.Is(err, domain.ErrConflict) && !errors.Is(err, domain.ErrPrecondition) {
				return err
			}
			return nil
		}
	}
	// 没有可推进的 runner（外接模式无 clean / clean 已终态）→ 落 canceled。
	if _, err := s.mach.Tasks.Canceled(ctx, taskID, "system:orchestrator"); err != nil {
		if errors.Is(err, domain.ErrConflict) || errors.Is(err, domain.ErrPrecondition) {
			return nil
		}
		return err
	}
	// 取消落终态不经 FinishRunnerRun/postFinish：这里补停采集（§7.2 停止时机）。
	s.stopDeployCollector(taskID, t.CurrentAttempt, "task canceled")
	s.logf("orchestrator: task %s canceled (nothing left to clean)", taskID)
	return nil
}

// activeRuns 挑出仍在执行（preparing / running）的执行记录。
func activeRuns(runs []store.RunnerRun) []store.RunnerRun {
	var out []store.RunnerRun
	for _, rr := range runs {
		if rr.Status == string(domain.RunnerPreparing) || rr.Status == string(domain.RunnerRunning) {
			out = append(out, rr)
		}
	}
	return out
}

// cancelSettleExpired 报告 Task 处于 cancelling 是否已超过兜底窗口（CancelSettleTimeout）。
// 起点取任务进入 cancelling 的状态事件；取不到时不按超时处理（交给 clean 自身的执行时限）。
func (s *Scheduler) cancelSettleExpired(ctx context.Context, taskID string) bool {
	since, ok, err := s.st.TaskStatusSince(ctx, nil, taskID, string(domain.TaskCancelling))
	if err != nil {
		s.logf("orchestrator: WARN task %s cancelling since: %v", taskID, err)
		return false
	}
	return ok && s.now().Sub(since) >= s.cfg.CancelSettleTimeout
}

// settleCancelling 对账兜底：扫描 cancelling 的 Task 并收口（Job 删除可能在上个进程里丢了）。
func (s *Scheduler) settleCancelling(ctx context.Context) error {
	tasks, _, err := s.st.Tasks.List(ctx, nil, store.TaskFilter{
		Statuses: []string{string(domain.TaskCancelling)},
		Limit:    s.cfg.MaxCandidates,
	})
	if err != nil {
		return err
	}
	for i := range tasks {
		if err := s.settleCancel(ctx, tasks[i].ID); err != nil {
			s.logf("orchestrator: settle cancelling %s: %v", tasks[i].ID, err)
		}
	}
	return nil
}

// cancelJobAsync 异步删除 Job（Foreground 兜底；失败只记 CLEANUP_FAILED 语义的日志，
// 不回滚状态，C-6.4）。
//
// 清理不能继承 HTTP 请求的取消信号：skip 等接口返回后请求 ctx 会立刻取消，若直接拿它
// 做 WithTimeout，K8s 删除请求会被连带取消并留下继续运行的 Job/Pod（#338）。这里保留
// ctx 值但剥离取消/截止时间，每次尝试使用独立超时；短暂失败后再做有限次重试。
func (s *Scheduler) cancelJobAsync(parent context.Context, jobID string) {
	if jobID == "" {
		return
	}
	base := context.WithoutCancel(parent)
	go func() {
		h := ports.JobHandle{Namespace: s.cfg.Namespace, JobName: jobID}
		const maxAttempts = 3
		for attempt := 1; attempt <= maxAttempts; attempt++ {
			ctx, cancel := context.WithTimeout(base, jobCancelTimeout)
			err := s.exec.Cancel(ctx, h)
			if err == nil {
				cancel()
				return
			}
			s.logf("orchestrator: WARN cleanup_failed: cancel job %s (attempt %d/%d): %v",
				jobID, attempt, maxAttempts, err)
			derr := s.exec.Delete(ctx, h, ports.DeleteForeground)
			cancel()
			if derr == nil {
				return
			}
			s.logf("orchestrator: WARN cleanup_failed: foreground delete job %s (attempt %d/%d): %v",
				jobID, attempt, maxAttempts, derr)
			if attempt < maxAttempts {
				time.Sleep(time.Duration(attempt) * 500 * time.Millisecond)
			}
		}
		s.logf("orchestrator: ERROR cleanup_failed: job %s still not cleaned after %d attempts", jobID, maxAttempts)
	}()
}

// ---- 整 Task 重试（C-5.6）--------------------------------------------------

// RetryTask 执行整 Task 重试：新 attempt 全量重跑含 fresh deploy。
// 错误映射：store.ErrRetryConflict → 409 CONFLICT；ATTEMPT_EXHAUSTED 原样透传（409）。
func (s *Scheduler) RetryTask(ctx context.Context, taskID, actor, role string) (int, error) {
	no, err := s.st.RetryTask(ctx, taskID, actor, role, s.cfg.AttemptMax)
	if err != nil {
		if errors.Is(err, store.ErrRetryConflict) {
			return 0, domain.NewFailureError(domain.CodeConflict,
				"Task 尚未结束（或已取消），不能重试", map[string]any{"task_id": taskID})
		}
		return 0, err
	}
	s.logf("orchestrator: task %s retry accepted: attempt %d", taskID, no)
	return no, nil
}

// ---- 手动跳过（D-84）--------------------------------------------------------

// ErrCleanNotSkippable 是 API 层映射 409 detail.reason=clean_not_skippable 的哨兵。
var ErrCleanNotSkippable = store.ErrCleanNotSkippable

// SkipRunner 手动跳过一个 runner：落 skipped(manual_skip)，Task 继续推进（D-84）。
//
// 与取消整 Task（C-6.1）的区别：只动这一个执行记录，后续 runner 照常放行（下一条由 dispatch
// 循环按节拍扫 queued 提交，这里不用立刻 submit）。preparing/running 的要先删 Job（与 watchdog
// 超时路径同款 cancelJobAsync：Foreground 删，等 Pod 消失，避免容器继续写 NFS）；
// 随后到达的 Watch 回调在 FinishRunnerRun 的 CAS 上失败，按幂等忽略。
// 错误映射：store.ErrCleanNotSkippable → 409 clean_not_skippable；ErrConflict → 409。
func (s *Scheduler) SkipRunner(ctx context.Context, k domain.RunnerKey, actor string) (*store.SkipResult, error) {
	rr, err := s.st.RunnerRuns.Get(ctx, nil, k)
	if err != nil {
		return nil, err
	}
	jobName := ""
	if rr.ExecutorRef != nil {
		var ref struct {
			Job string `json:"job"`
		}
		_ = json.Unmarshal(rr.ExecutorRef, &ref)
		jobName = ref.Job
	}
	res, err := s.st.SkipRunnerRun(ctx, k, actor)
	if err != nil {
		return nil, err
	}
	if res.Applied {
		s.logf("orchestrator: runner %s skipped by %s (was %s)", k.ID(), actor, rr.Status)
		if rr.Role == domain.RoleDeploy {
			if got, gerr := s.st.RunnerRuns.Get(ctx, nil, k); gerr == nil {
				s.archiveOneDeployState(ctx, got) // #361：跳过也是终态，快照不得停在 deploying
			}
		}
		if res.WasActive && jobName != "" {
			s.cancelJobAsync(ctx, jobName)
		}
	}
	if res.TaskTerminal {
		s.logf("orchestrator: task %s attempt %d reached terminal state (%s) after skip", k.TaskID, k.AttemptNo, res.TaskStatus)
	}
	return res, nil
}

// ---- 泄漏重放（§9.3 / D-72）------------------------------------------------
