package orchestrator

// Runner 结束路径：Job 结局 → 成功/失败落库 → postFinish 推进管道 → clean 结局事件。

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"time"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/deploystate"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/executor"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/store"
)

// JobFinished 实现 ports.JobObserver：Job 终态 → 结果校验（D-74）→ exports 收割
// （C-5.4）→ FinishRunnerRun（管道推进 / abort 传播 / Task 终态判定）。
//
// 本回调里只做"外部 IO + 开新事务提交事实"，不做长事务（C-2.5）。
func (s *Scheduler) JobFinished(ctx context.Context, o ports.JobOutcome) error {
	rr, err := s.st.RunnerRuns.GetByJobID(ctx, nil, o.Handle.JobName)
	if err != nil {
		// Job 句柄查不到执行记录：句柄已被重试重建等。记日志，不报错（watch 无法推进）。
		s.logf("orchestrator: WARN job_finished: no task_runner for job %s: %v", o.Handle.JobName, err)
		return nil
	}
	k := rr.Key()

	// 先把 Pod 日志落盘（终态推进后异步删 Job，日志必须先落地）。
	// 仅当本回调仍是该执行记录的收口者时才采集：已被取消/跳过/看门狗先落库的行，
	// Job 可能正在被 Foreground 删除，晚到采集只能读到 containerd 错误文本（#363）。
	if o.Phase != "canceled" && runnerLogCaptureAllowed(rr) {
		s.captureRunnerLogs(k, o, artifactpath.NameForLayout(rr.AttemptNo, rr.InputRef, rr.Name))
	}

	var exitCode *int
	if o.ExitCode != nil {
		v := int(*o.ExitCode)
		exitCode = &v
	}

	switch o.Phase {
	case "succeeded":
		return s.finishSucceeded(ctx, rr, o, exitCode)
	case "canceled":
		// 取消路径：runner → canceled，管道推进交给 settleCancel（C-6.1）。
		applied, err := s.mach.Runners.Cancel(ctx, k, "system:orchestrator")
		if err != nil {
			if errors.Is(err, domain.ErrConflict) || errors.Is(err, domain.ErrPrecondition) {
				return nil // 先落库者胜
			}
			return err
		}
		if rr.Role == domain.RoleDeploy {
			if got, gerr := s.st.RunnerRuns.Get(ctx, nil, k); gerr == nil {
				s.archiveOneDeployState(ctx, got) // #361：取消终态也把部署快照收口为 blocked
			}
		}
		// clean 的 Job 在跑完前被取消（这里是回调先于 cancelActiveRunner 落库的竞态）：
		// 同样记 cleanup_failed；另一侧 CAS 冲突，不会重复发。
		if rr.Role == domain.RoleClean && !applied.Noop {
			if got, gerr := s.st.RunnerRuns.Get(ctx, nil, k); gerr == nil {
				s.emitCleanOutcome(ctx, k, got, domain.RunnerCanceled, "canceled")
			}
		}
		return s.settleCancel(ctx, k.TaskID)
	default: // failed | timeout | unknown
		// 失败归因优先级（issue #259 / #253）——从"谁该负责"出发，平台/节点侧事实优先：
		//  1. Pod 侧异常终止（K8sReason）：换节点/重调度可能成功，且容器被平台杀掉时
		//     产物不可信（可能是残留/半截），**不查产物**；
		//  2. deploy 超窗（timeout 相位）：按最近一份 deploy-state 快照归类
		//     DEPLOY_BLOCKED(detail.reason=timeout)（execution.md §9.3「超窗」）；
		//  3. runner 自报失败码（#236 result.json / #253 deploy-state.json）：平台侧异常终止
		//     已由第 1 条（K8sReason）挡住；这里不再额外要求"执行器归因必须是 RUNNER_NONZERO_EXIT"
		//     ——executor 在两处以 INTERNAL_ERROR 前缀开头（messageFor / reasonCodeFromPods），
		//     带着那道闸门会把 runner 自报的码丢掉，等于收窄 #236。
		//  4. 兜底：outcome 相位归因（failureFromOutcome）。
		// role=deploy 的超窗归类**只认明确的超时事实**：Job 的 activeDeadlineSeconds 到点
		// （observe.go 报 phase=timeout 或 K8sReason=DeadlineExceeded）。普通 failed
		// （例如外部删 Job 后 runner 收到 SIGTERM → exit 143）绝不能因为"没自报失败"
		// 就被当成部署超窗——那会把 235s 的终止误写成 DEPLOY_BLOCKED(timeout)，
		// 且 waited_seconds 与 timeout_seconds 对不上（#361）。
		if src := deployTimeoutSource(rr, o); src != "" {
			if f := s.deployTimeoutFailure(rr, src); f != nil {
				return s.finishFailed(ctx, k, *f, exitCode)
			}
		}
		// Pod 异常的事实可能只留在 message 前缀里（K8sReason 需要观测到 Pod 终止态；
		// 控制器重启/Job 先被删时可能拿不到）。两者任一命中都按"平台侧终止"处理：
		// 不查产物，避免残留 result.json 把节点故障改写成 runner 自报码（#259 家族）。
		podAbnormal := o.K8sReason != "" ||
			executor.OutcomeCode(o) == domain.CodeExecutorPodError ||
			executor.OutcomeCode(o) == domain.CodeExecutorOOMKilled
		if !podAbnormal {
			if o.Phase == "failed" && s.validator != nil && s.cfg.StorageRoot != "" {
				dir := s.runnerDir(k.TaskID, k.AttemptNo, k.Seq, artifactpath.NameForLayout(rr.AttemptNo, rr.InputRef, rr.Name))
				if f := s.validator.ClassifyRunnerFailure(ctx, k, rr.Role, dir, o.ExitCode); f != nil {
					return s.finishFailed(ctx, k, *f, exitCode)
				}
				// 产物里没有自报失败：按观测相位归因（RUNNER_NONZERO_EXIT / INTERNAL_ERROR），
				// 不凭空升级成部署超窗。#361：SIGTERM exit 143 走这里时不再是 timeout。
			}
		}
		f := s.failureFromOutcome(rr, o)
		return s.finishFailed(ctx, k, f, exitCode)
	}
}

// runnerLogCaptureAllowed 判断 JobFinished 是否仍应采集 runner 日志（#363）。
//
// 只有执行记录仍在准备/运行、且没有取消意图时，Job 才还没进入删除流程。
// 取消（CancelTask 置 cancel_requested / 已落 canceled）、手动跳过（skipped）、
// 看门狗超时（已先落 failed 再删 Job）等路径的晚到回调不得再读容器日志——
// Pod 已被删除时 kubelet/containerd 返回的是错误文本，不是日志。
func runnerLogCaptureAllowed(rr *store.RunnerRun) bool {
	if rr == nil || rr.CancelRequested {
		return false
	}
	return rr.Status == string(domain.RunnerPreparing) || rr.Status == string(domain.RunnerRunning)
}

// finishSucceeded 处理成功的 runner：产物校验（D-74）→ exports 收割（C-5.4）→ 推进。
func (s *Scheduler) finishSucceeded(ctx context.Context, rr *store.RunnerRun, o ports.JobOutcome, exitCode *int) error {
	k := rr.Key()
	artifactName := artifactpath.NameForLayout(rr.AttemptNo, rr.InputRef, rr.Name)
	dir := s.runnerDir(k.TaskID, k.AttemptNo, k.Seq, artifactName)

	// 1. 产物契约校验（C-7.1 / D-74 三选一）。校验器不可用或目录不可见时不判失败
	//（平台没挂存储 ≠ runner 没写产物），只记 WARN。
	if s.validator != nil && s.cfg.StorageRoot != "" {
		if f := s.validator.ValidateRunnerOutput(ctx, k, rr.Role, dir, o.ExitCode); f != nil {
			return s.finishFailed(ctx, k, *f, exitCode)
		}
	}

	// 1.5 产物配额（§12.7 / G-7）：结束后对整个 Task 目录精确统计一次，超限改判
	// ARTIFACT_QUOTA_EXCEEDED（不可重试）。放在落库前：不产生两次状态转移，也不收割超限 Task 的 exports。
	if f := s.quotaExceeded(k.TaskID); f != nil {
		s.logf("orchestrator: runner %s: %s", k.ID(), f.Message)
		return s.finishFailed(ctx, k, *f, exitCode)
	}

	// 2. exports 收割流水线（仅 test/pre_check/deploy 成功时；C-5.4）。
	exportsRef, keys, kvs, herr := s.harvestExports(ctx, k, rr.Role, dir, artifactName)
	if herr != nil {
		return s.finishFailed(ctx, k, *herr, exitCode)
	}

	// 3. 终态推进：succeeded + 产物引用（只填真实存在的文件，不造死链）。
	out, err := s.st.FinishRunnerRun(ctx, store.RunnerFinish{
		Key:         k,
		Succeeded:   true,
		Phase:       "succeeded",
		ExitCode:    exitCode,
		ImageDigest: o.ImageDigest,
		FinishedAt:  s.finishAt(o),
		ExportsRef:  exportsRef,
		ResultRef:   s.refIfFile(k, "result.json", artifactName),
		LogRef:      s.logRefIfFile(k, artifactName),
	})
	if err != nil {
		if errors.Is(err, domain.ErrConflict) {
			return nil // 先落库者胜
		}
		return err
	}
	if exportsRef != "" && len(keys) > 0 {
		if _, err := s.st.EmitRunnerEvent(ctx, k, domain.EventExportsHarvested, map[string]any{
			"keys": keys, "exports_ref": exportsRef,
		}, "system:orchestrator"); err != nil {
			s.logf("orchestrator: WARN exports_harvested event %s: %v", k.ID(), err)
		}
		// service-deploy 的四件套回填 tasks.Endpoint（§5.12 / 03 §4.3）。
		if rr.Role == domain.RoleDeploy {
			s.backfillDeployEndpoint(ctx, k, harvestKeys(kvs))
		}
	}
	s.postFinish(ctx, k, out, rr)
	return nil
}

// finishFailed 处理失败的 runner：校验器语义失败 / EXECUTOR_UNAVAILABLE / RUNNER_TIMEOUT
// 等统一入口；on_failure=abort_task 的传播与 clean 排程由 store.FinishRunnerRun + 本层完成。
func (s *Scheduler) finishFailed(ctx context.Context, k domain.RunnerKey, f domain.Failure, exitCode *int) error {
	out, err := s.st.FinishRunnerRun(ctx, store.RunnerFinish{
		Key:        k,
		Succeeded:  false,
		Failure:    &f,
		Phase:      "failed",
		ExitCode:   exitCode,
		FinishedAt: s.now(),
	})
	if err != nil {
		if errors.Is(err, domain.ErrConflict) {
			return nil // 先落库者胜（取消/对账已给出结论）
		}
		return err
	}
	s.logf("orchestrator: runner %s failed: %s", k.ID(), f.Code)
	s.postFinish(ctx, k, out, nil)
	return nil
}

// postFinish 是 FinishRunnerRun 之后的编排动作（全部幂等）：
//   - deploy 行终态 → 归档终态 deploy-state.json（成败皆归档：失败时是带原因的最后一份快照）；
//   - clean 行终态 或 Task 终态 → 停止部署 POD 日志采集（§7.2 的停止时机）；
//   - abort_task 触发 → 排程 service-clean（store 只传播 SKIPPED，clean 由本层放行，C-5.5/C-5.7）；
//   - Task 全终态且处于 cancelling → 落 canceled（C-6.1）。
func (s *Scheduler) postFinish(ctx context.Context, k domain.RunnerKey, out *store.RunnerFinishResult, rr *store.RunnerRun) {
	if out == nil {
		return
	}
	// 失败路径的调用方只带 key（finishFailed）：按 key 补取执行行——终态归档、采集
	// 停止与 clean 结果事件都取决于"刚结束的是哪一行"，不能因为失败就当成没有这一行。
	if rr == nil {
		if got, err := s.st.RunnerRuns.Get(ctx, nil, k); err == nil {
			rr = got
		}
	}
	if rr != nil && rr.Role == domain.RoleDeploy {
		// deploy runner 终态时补一次 deploy-state.json 归档（终态快照）：
		// 周期对账只采样 RUNNING 状态，短部署（数十秒）会整段错过，
		// 不补归档则 /deploy 的状态轨迹与 Pod 快照为空（deploy-check 断言依赖）。
		s.archiveOneDeployState(ctx, rr)
	}
	// 部署 POD 日志采集的停止时机（§7.2/§8.6）：clean 完成（成败皆算完成）或 Task 终态。
	// 不是 deploy 成功即停，也不是测试结束即停——服务要活到 clean 才回收。
	if s.collector != nil {
		switch {
		case rr != nil && rr.Role == domain.RoleClean:
			s.stopDeployCollector(k.TaskID, k.AttemptNo, "clean finished")
		case out.TaskTerminal:
			s.stopDeployCollector(k.TaskID, k.AttemptNo, "task finished")
		}
	}
	if out.AbortTriggered {
		if err := s.scheduleClean(ctx, k.TaskID, k.AttemptNo); err != nil {
			s.logf("orchestrator: schedule clean after abort %s: %v", k.TaskID, err)
		}
	}
	if out.TaskTerminal {
		if out.TaskStatus == domain.TaskCancelling {
			// clean finally 完成：cancelling → canceled（C-6.1 第 4 步）。
			if _, err := s.mach.Tasks.Canceled(ctx, k.TaskID, "system:orchestrator"); err != nil {
				s.logf("orchestrator: finish canceled task %s: %v", k.TaskID, err)
			}
		}
		s.logf("orchestrator: task %s attempt %d reached terminal state (%s)", k.TaskID, k.AttemptNo, out.TaskStatus)
	}
	// clean 行刚落终态：按真实结果发 clean_finished / cleanup_failed（C-5.7、02 R3/R7）。
	// 不以 TaskTerminal 为前提——重放行（Task 早已终态）的成败同样要有事件；
	// 更不能把失败写成 succeeded（2026-12 审计 P1-03）。
	if rr != nil && rr.Role == domain.RoleClean && !out.RunnerApplied.Noop {
		if got, err := s.st.RunnerRuns.Get(ctx, nil, k); err == nil {
			s.emitCleanOutcome(ctx, k, got, domain.RunnerStatus(got.Status), "")
		}
	}
}

// emitCleanOutcome 记录 clean 行的终态：succeeded 发 clean_finished，其余（failed / timeout /
// canceled）发 cleanup_failed 并携带真实状态、错误码与错误详情。clean 失败不改变 Task 终态
// （§7.6），但时间线、告警与重放清单都以这条事件为准，所以每条 clean 行（含重放行）恰好发一次。
func (s *Scheduler) emitCleanOutcome(ctx context.Context, k domain.RunnerKey, rr *store.RunnerRun, status domain.RunnerStatus, reason string) {
	if rr == nil || rr.Role != domain.RoleClean {
		return
	}
	payload := map[string]any{
		"attempt_no": k.AttemptNo, "runner_seq": k.Seq, "status": string(status),
	}
	event := domain.EventCleanFinished
	if status != domain.RunnerSucceeded {
		event = domain.EventCleanupFailed
		if reason != "" {
			payload["reason"] = reason
		}
		if rr.ErrorCode != nil && *rr.ErrorCode != "" {
			payload["error_code"] = *rr.ErrorCode
		}
		if len(rr.Error) > 0 {
			var detail any
			if json.Unmarshal(rr.Error, &detail) == nil {
				payload["error"] = detail
			}
		}
		if s.onCleanupFailed != nil {
			s.onCleanupFailed()
		}
	}
	if _, err := s.st.EmitTaskEvent(ctx, k.TaskID, event, payload, "system:orchestrator"); err != nil {
		s.logf("orchestrator: WARN %s event %s: %v", event, k.TaskID, err)
	}
}

// scheduleClean 把当前 attempt 里仍 pending 的 clean runner 放行（pending → queued）。
// clean finally（C-5.7）：成功/失败/取消/超时四路径都排程 service-clean。
func (s *Scheduler) scheduleClean(ctx context.Context, taskID string, attemptNo int) error {
	runs, err := s.st.RunnerRuns.ListByAttempt(ctx, nil, taskID, attemptNo)
	if err != nil {
		return err
	}
	for _, r := range runs {
		if r.Role == domain.RoleClean && r.Status == string(domain.RunnerPending) {
			k := r.Key()
			if _, err := s.mach.Runners.Queue(ctx, k); err != nil &&
				!errors.Is(err, domain.ErrConflict) && !errors.Is(err, domain.ErrPrecondition) {
				return err
			}
			s.logf("orchestrator: service-clean scheduled: task %s attempt %d seq=%d", taskID, attemptNo, r.Seq)
			return nil
		}
	}
	return nil
}

// failureFromOutcome 把 executor 的失败相位翻译成附录 D 的 Failure（E-8.1）。
// rr 可为 nil（个别调用方只有 outcome）；timeout 相位带上该执行记录冻结的时限（#160）。
func (s *Scheduler) failureFromOutcome(rr *store.RunnerRun, o ports.JobOutcome) domain.Failure {
	switch o.Phase {
	case "timeout":
		timeoutSeconds := 0
		if rr != nil {
			timeoutSeconds = rr.TimeoutSeconds
		}
		f := s.timeoutFailure(timeoutSeconds, "executor")
		if msg := o.Message; msg != "" {
			// executor 给了更具体的原因（如 Job 侧 activeDeadlineSeconds 先到）就带上
			f.Detail["executor_message"] = msg
		}
		return f
	}
	code := executor.OutcomeCode(o)
	switch {
	case code == domain.CodeExecutorOOMKilled:
		// 执行器已归因为运行中 OOM；保留独立码。
	case o.ExitCode != nil && *o.ExitCode == 137 &&
		(o.K8sReason == "" || o.K8sReason == "Error" || o.K8sReason == "OOMKilled"):
		// issue #284：exit=137 fallback；OOMKilled 但 exit!=137 不算 OOM（留在 PodError）。
		code = domain.CodeExecutorOOMKilled
	case o.K8sReason != "":
		// Pod 异常终止（Evicted / OOMKilled / StartError / 节点驱逐…）：平台/节点侧错误，
		// **优先于退出码**（issue #259）。StartError 的 exit 128、Evicted/OOMKilled 的 137
		// 都是非零，若按退出码判会落 RUNNER_NONZERO_EXIT（不可重试），把节点故障引去查 runner。
		code = domain.CodeExecutorPodError
	case code == domain.CodeRunnerNonzeroExit && (o.ExitCode == nil || *o.ExitCode == 0):
		// 没有退出码 / 退出码为 0 却判失败，且执行器没给出更具体的码：executor 侧报错。
		code = domain.CodeInternalError
	case code == "":
		code = domain.CodeInternalError
	}
	message := firstNonEmpty(o.Message, "runner failed")
	if code == domain.CodeExecutorOOMKilled && !strings.Contains(message, "内存不足") {
		message = "容器内存不足（OOMKilled），请调大 Runner 的 resources.memory 后重试（" + message + "）"
	}
	f := domain.Failure{
		Code:      code,
		Message:   message,
		Retryable: domain.Retryable(code),
		Detail:    map[string]any{"phase": o.Phase},
	}
	if code == domain.CodeExecutorOOMKilled && (o.K8sReason == "" || o.K8sReason == "Error") {
		f.Detail["k8s_reason"] = "OOMKilled"
	} else if o.K8sReason != "" {
		f.Detail["k8s_reason"] = o.K8sReason
	}
	if o.ExitCode != nil {
		f.Detail["exit_code"] = *o.ExitCode
	}
	return f
}

// deployTimeoutFailure 把**部署超窗**按最近一份 deploy-state 快照归类成
// DEPLOY_BLOCKED(detail.reason=timeout)（execution.md §9.3「超窗」/ ARCHITECTURE §7.4：
// runner 自己不判超时，由平台 watchdog / Job 侧 deadline 终止后按快照收口）。
// 命中即 DEPLOY_BLOCKED（可重试）→ Task service_unavailable，而不是 RUNNER_TIMEOUT →
// platformTimeout → failed。
//
// 只对 role=deploy 生效；快照缺失 / 解析失败 / 快照已 ready（部署其实成了、只是 runner
// 没来得及退出）一律返回 nil，调用方照旧落 RUNNER_TIMEOUT。source 标明是谁判的超窗
// （watchdog 权威判定 / executor 侧 Job deadline 兜底）；timeout_seconds 是**实际到点的
// 窗口**（部署总窗口），runner_timeout_seconds 是该行冻结的时限（受列 CHECK ≤24h）。
func (s *Scheduler) deployTimeoutFailure(rr *store.RunnerRun, source string) *domain.Failure {
	if rr == nil || rr.Role != domain.RoleDeploy || s.cfg.StorageRoot == "" {
		return nil
	}
	dir := s.runnerDir(rr.TaskID, rr.AttemptNo, rr.Seq, artifactpath.NameForLayout(rr.AttemptNo, rr.InputRef, rr.Name))
	raw, err := osReadFile(filepath.Join(dir, "deploy-state.json"))
	if err != nil || len(raw) == 0 {
		return nil // runner 还没写第一份快照：无法归类，照旧 RUNNER_TIMEOUT
	}
	ds, perr := deploystate.Parse(raw)
	if perr != nil {
		return nil // 坏快照不判失败（§9.5）：照旧 RUNNER_TIMEOUT
	}
	f := deploystate.TimeoutFailureFromState(ds)
	if f == nil {
		return nil
	}
	window := s.deployWindowSeconds()
	if window <= 0 {
		window = rr.TimeoutSeconds // 未接线部署窗口：退回行冻结时限
	}
	f.Detail["source"] = source
	f.Detail["timeout_seconds"] = window
	f.Detail["runner_timeout_seconds"] = rr.TimeoutSeconds
	f.Detail["task_id"] = rr.TaskID
	f.Detail["attempt_no"] = rr.AttemptNo
	f.Detail["seq"] = rr.Seq
	return f
}

// deployWindowSeconds 返回部署总窗口（AG_DEPLOY_TIMEOUT 投影，秒）；未接线（≤0）返回 0，
// 调用方退回该行冻结的 timeout_seconds。
func (s *Scheduler) deployWindowSeconds() int {
	if s.cfg.DeployTimeout <= 0 {
		return 0
	}
	return int(s.cfg.DeployTimeout / time.Second)
}

func (s *Scheduler) finishAt(o ports.JobOutcome) time.Time {
	if o.FinishedAt.IsZero() {
		return s.now()
	}
	return o.FinishedAt
}

// ---- Watchdog（C-6.3）------------------------------------------------------
