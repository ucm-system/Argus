package orchestrator

// 看门狗：超时与租约过期的 Runner 判失败并释放端点。

import (
	"context"
	"fmt"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
)

// WatchdogOnce 扫描超时的活跃执行记录：先落库终态（RUNNER_TIMEOUT），再异步删 Job。
// 权威判定在平台（Job 侧 activeDeadlineSeconds 只是兜底）。
func (s *Scheduler) WatchdogOnce(ctx context.Context) error {
	expired, err := s.st.RunnerRuns.ExpiredRunnerRuns(ctx, nil, s.now(), s.deployWindowSeconds())
	if err != nil {
		return fmt.Errorf("orchestrator: expired runner runs: %w", err)
	}
	for _, e := range expired {
		// 到点的时限用**本次判定实际用的**那个：deploy 行是部署总窗口（AG_DEPLOY_TIMEOUT，
		// 默认 72h），其余是该行冻结的 timeout_seconds。
		f := s.timeoutFailure(e.EffectiveTimeoutSeconds, "watchdog")
		f.Detail["runner_seq"] = e.Key.Seq
		// 部署超窗按 design 归类 DEPLOY_BLOCKED(reason=timeout)，不是 RUNNER_TIMEOUT
		//（execution.md §9.3「超窗」；按 key 补取执行行才能读到产物目录里的快照）。
		if rr, err := s.st.RunnerRuns.Get(ctx, nil, e.Key); err == nil {
			if df := s.deployTimeoutFailure(rr, "watchdog"); df != nil {
				// 只把**归类**换成部署超窗；#160 契约里的字段（timeout_seconds /
				// platform_max_seconds / runner_seq / source）必须留着——openapi 3578-3582
				// 就是按它们写的，整块替换会把"到点的时限"丢掉。
				if df.Detail == nil {
					df.Detail = map[string]any{}
				}
				for key, value := range f.Detail {
					if _, ok := df.Detail[key]; !ok {
						df.Detail[key] = value
					}
				}
				f = *df
			}
		}
		if err := s.finishFailed(ctx, e.Key, f, nil); err != nil {
			s.logf("orchestrator: timeout %s: %v", e.Key.ID(), err)
			continue
		}
		s.cancelJobAsync(ctx, e.JobName)
	}
	return nil
}

// timeoutFailure 构造 RUNNER_TIMEOUT 的 Failure（#160）。Message 把**到点的时限**写明，
// Detail 带 timeout_seconds（冻结值，来自提交体 runners[].timeout_seconds 或平台默认
// AG_RUNNER_TIMEOUT）与 platform_max_seconds（AG_RUNNER_TIMEOUT_MAX，可调上界的锚点）——
// 用户看到「10m 到点」能立刻分清是自己设的（提交体）还是平台默认的，而不是以为
// 平台偷偷加了限制。source 标明是 watchdog（权威判定）还是 executor（Job 侧兜底）。
func (s *Scheduler) timeoutFailure(timeoutSeconds int, source string) domain.Failure {
	msg := "runner exceeded its timeout and was terminated by the platform"
	detail := map[string]any{"source": source}
	if timeoutSeconds > 0 {
		msg = fmt.Sprintf("runner 超过时限 %s 被平台终止（timeout_seconds=%d）",
			humanDuration(timeoutSeconds), timeoutSeconds)
		detail["timeout_seconds"] = timeoutSeconds
	}
	if s.cfg.RunnerTimeoutMax > 0 {
		detail["platform_max_seconds"] = int(s.cfg.RunnerTimeoutMax / time.Second)
	}
	return domain.Failure{
		Code:      domain.CodeRunnerTimeout,
		Message:   msg,
		Retryable: true,
		Detail:    detail,
	}
}

// humanDuration 把秒数写成 4h / 10m / 90s 这类人读形态（只用于错误文案）。
func humanDuration(seconds int) string {
	switch {
	case seconds%3600 == 0 && seconds >= 3600:
		return fmt.Sprintf("%dh", seconds/3600)
	case seconds%60 == 0 && seconds >= 60:
		return fmt.Sprintf("%dm", seconds/60)
	default:
		return fmt.Sprintf("%ds", seconds)
	}
}

// ---- 对账（C-3.5，最小可用版）----------------------------------------------

// MarkStaleRunnerTimeout 是 GC 规则 4（运行中但超过 25h 的卡死 Job）的落库侧修复：
// 把对应执行记录修成 FAILED(RUNNER_TIMEOUT)（execution §6.3），Job 本体由 GC 删除。
// cmd 装配层把它绑进 executor.GCOptions.OnStaleRunning。已终态的执行记录 CAS 失败
// （先落库者胜），按幂等忽略。
func (s *Scheduler) MarkStaleRunnerTimeout(ctx context.Context, taskID string, attemptNo, seq int) error {
	k := domain.RunnerKey{TaskID: taskID, AttemptNo: attemptNo, Seq: seq}
	// deploy 行按快照归类部署超窗（DEPLOY_BLOCKED → service_unavailable），
	// 而不是 RUNNER_TIMEOUT → failed——否则 GC 兜底会把部署窗口的语义改掉。
	if rr, err := s.st.RunnerRuns.Get(ctx, nil, k); err == nil {
		if df := s.deployTimeoutFailure(rr, "gc"); df != nil {
			return s.finishFailed(ctx, k, *df, nil)
		}
	}
	return s.finishFailed(ctx, k, domain.Failure{
		Code:      domain.CodeRunnerTimeout,
		Message:   "runner job 卡死（运行中超过 GC 年龄上限），由 GC 修复为超时失败",
		Retryable: true,
		Detail:    map[string]any{"runner_seq": seq, "source": "gc"},
	}, nil)
}
