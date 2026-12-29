package orchestrator

import (
	"context"
	"io"
	"os"
	"sync"
	"testing"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/store"
)

// 2026-12 审计 P1-04 回归：clean 重放只在 API 调用里推进一次，抢不到并发额度 / 进程崩溃后
// 没有人再推它——常规调度候选不包含终态 Task 下的行，重放就永久 queued，泄漏的服务永不回收。

// recordingExecutor 记录 Submit 过的 Job；Watch 立即返回（不回调），Logs 无内容。
type recordingExecutor struct {
	mu     sync.Mutex
	submit []string
}

func (e *recordingExecutor) Submit(ctx context.Context, spec ports.JobSpec) (ports.JobHandle, error) {
	e.mu.Lock()
	e.submit = append(e.submit, spec.JobID)
	e.mu.Unlock()
	return ports.JobHandle{Namespace: spec.Namespace, JobName: spec.JobID}, nil
}
func (e *recordingExecutor) Watch(ctx context.Context, h ports.JobHandle, obs ports.JobObserver) error {
	return nil
}
func (e *recordingExecutor) Cancel(ctx context.Context, h ports.JobHandle) error { return nil }
func (e *recordingExecutor) Logs(ctx context.Context, h ports.JobHandle) (io.ReadCloser, error) {
	return nil, os.ErrNotExist
}
func (e *recordingExecutor) Delete(ctx context.Context, h ports.JobHandle, policy ports.DeletePolicy) error {
	return nil
}
func (e *recordingExecutor) submitted() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]string(nil), e.submit...)
}

// terminalTaskWithFailedClean 建一个「deploy 成功、clean 失败、Task 已终态」的 Task（可重放）。
func (e *cleanOutcomeEnv) terminalTaskWithFailedClean(t *testing.T, name string) string {
	t.Helper()
	taskID, clean := e.mkTask(t, name)
	if err := e.s.finishFailed(context.Background(), clean,
		domain.Failure{Code: domain.CodeRunnerNonzeroExit, Message: "uninstall failed"}, intPtr(1)); err != nil {
		t.Fatalf("finishFailed: %v", err)
	}
	if st := e.taskStatus(t, taskID); !st.IsTerminal() {
		t.Fatalf("前置：Task 应已终态，实际 %s", st)
	}
	return taskID
}

func (e *cleanOutcomeEnv) runnerStatus(t *testing.T, k domain.RunnerKey) (string, string) {
	t.Helper()
	rr, err := e.st.RunnerRuns.Get(context.Background(), nil, k)
	if err != nil {
		t.Fatalf("RunnerRuns.Get %v: %v", k, err)
	}
	reason := ""
	if rr.WaitingReason != nil {
		reason = *rr.WaitingReason
	}
	return rr.Status, reason
}

// 并发额度占满时提交重放：受理为 queued（waiting_reason=global_limit），额度释放后常规调度
// 必须把它接走，而不是永远 queued。
func TestIT_CleanReplayQueuedBehindGlobalLimitIsResumedByDispatch(t *testing.T) {
	env := newCleanOutcomeEnv(t)
	exec := &recordingExecutor{}
	env.s.exec = exec
	env.s.cfg.MaxGlobalConcurrency = 1
	env.s.cfg.Namespace = "ns"
	ctx := context.Background()

	taskID := env.terminalTaskWithFailedClean(t, "replay-global-limit")
	// 用另一个 Task 的一条 running 行占满唯一的并发额度。
	_, occupant := env.mkTask(t, "replay-occupant")

	res, err := env.s.ReplayClean(ctx, taskID, 0, false, "it", "admin")
	if err != nil {
		t.Fatalf("ReplayClean: %v", err)
	}
	k := res.Key
	if res.Status != domain.RunnerQueued {
		t.Fatalf("受理状态 = %s，应为 queued", res.Status)
	}
	if st, reason := env.runnerStatus(t, k); st != string(domain.RunnerQueued) || reason != "global_limit" {
		t.Fatalf("额度占满时重放行应为 queued/global_limit，实际 %s/%s", st, reason)
	}
	if len(exec.submitted()) != 0 {
		t.Fatalf("额度占满时不得提交 Job：%v", exec.submitted())
	}

	// 释放额度：占用行落终态。
	if _, err := env.mach.Runners.Succeed(ctx, occupant, store.RunnerResult{}); err != nil {
		t.Fatalf("Succeed occupant: %v", err)
	}
	for i := 0; i < 3; i++ {
		if err := env.s.DispatchOnce(ctx); err != nil {
			t.Fatalf("DispatchOnce: %v", err)
		}
	}
	st, _ := env.runnerStatus(t, k)
	if st == string(domain.RunnerQueued) {
		t.Fatalf("额度释放后重放行仍为 queued：常规调度未接管终态 Task 下的重放行")
	}
	if st != string(domain.RunnerRunning) {
		t.Fatalf("重放行状态 = %s，应为 running（已提交 Job）", st)
	}
	if subs := exec.submitted(); len(subs) != 1 || subs[0] == "" {
		t.Fatalf("应恰好提交一个重放 Job：%v", subs)
	}
}

// 候选查询显式包含终态 Task 下的重放行，且不会把终态 Task 下非重放的 queued 行当成候选。
func TestIT_CandidatesIncludeQueuedReplayOnTerminalTask(t *testing.T) {
	env := newCleanOutcomeEnv(t)
	ctx := context.Background()
	// 额度占满，让重放行停在 queued（否则 ReplayClean 的即时推进会直接把它提交成 Job）。
	env.s.cfg.MaxGlobalConcurrency = 1
	taskID := env.terminalTaskWithFailedClean(t, "replay-candidates")
	env.mkTask(t, "replay-candidates-occupant")
	res, err := env.s.ReplayClean(ctx, taskID, 0, false, "it", "admin")
	if err != nil {
		t.Fatalf("ReplayClean: %v", err)
	}
	cands, err := env.st.RunnerRuns.Candidates(ctx, nil, 50, nil)
	if err != nil {
		t.Fatalf("Candidates: %v", err)
	}
	found := false
	for _, c := range cands {
		if c.TaskID == taskID && c.Seq == res.Key.Seq {
			found = true
		}
	}
	if !found {
		t.Fatalf("终态 Task 下的 queued 重放行应出现在候选中：%+v", cands)
	}
}

// 旧版本残留的 pending 重放行（入队失败留下的）：对账把它接进队列，后续重放请求不再被判"进行中"。
func TestIT_PendingReplayRowIsQueuedByAdvance(t *testing.T) {
	env := newCleanOutcomeEnv(t)
	exec := &recordingExecutor{}
	env.s.exec = exec
	env.s.cfg.Namespace = "ns"
	ctx := context.Background()
	taskID := env.terminalTaskWithFailedClean(t, "replay-pending-ghost")

	ghost := &store.RunnerRun{
		TaskID: taskID, AttemptNo: 1, Seq: 3, Name: domain.CleanReplayBaseName, RunnerName: "mock-clean-co",
		RunnerVersion: "1.0.0", Role: domain.RoleClean, ImageRef: "img:1", Profile: "k8s-npu",
		InputRef: "attempts/1/input/2", OnFailure: domain.OnFailureContinue, TimeoutSeconds: 3600,
		Status: string(domain.RunnerPending),
	}
	if err := env.st.RunnerRuns.Insert(ctx, nil, ghost); err != nil {
		t.Fatalf("Insert ghost: %v", err)
	}
	k := domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 3}

	// 残留行存在时，新的重放请求被判成进行中（既有行为）；对账收口后应可再次重放。
	if err := env.s.AdvanceOnce(ctx); err != nil {
		t.Fatalf("AdvanceOnce: %v", err)
	}
	if st, _ := env.runnerStatus(t, k); st != string(domain.RunnerQueued) {
		t.Fatalf("pending 重放行应被对账入队，实际 %s", st)
	}
	if err := env.s.DispatchOnce(ctx); err != nil {
		t.Fatalf("DispatchOnce: %v", err)
	}
	if st, _ := env.runnerStatus(t, k); st != string(domain.RunnerRunning) {
		t.Fatalf("入队后的重放行应由常规调度提交，实际 %s", st)
	}
}

// 2026-12 审计 P2-01：整 Task 重试按「提交时冻结的管道」重建，不得把上个 attempt 终态后追加的
// clean 重放行也复制进新 attempt（否则会多执行一次 clean）。
func TestIT_RetryTaskDoesNotCopyCleanReplayRows(t *testing.T) {
	env := newCleanOutcomeEnv(t)
	ctx := context.Background()
	taskID := env.terminalTaskWithFailedClean(t, "retry-excludes-replay")
	res, err := env.s.ReplayClean(ctx, taskID, 0, false, "it", "admin")
	if err != nil {
		t.Fatalf("ReplayClean: %v", err)
	}
	// 重放行落终态（失败），模拟一次已完成的重放。
	if err := env.s.finishFailed(ctx, res.Key, domain.Failure{Code: domain.CodeCleanupFailed, Message: "replay failed"}, intPtr(1)); err != nil {
		t.Fatalf("finishFailed(replay): %v", err)
	}

	next, err := env.st.RetryTask(ctx, taskID, "it", "admin", 3)
	if err != nil {
		t.Fatalf("RetryTask: %v", err)
	}
	rows, err := env.st.RunnerRuns.ListByAttempt(ctx, nil, taskID, next)
	if err != nil {
		t.Fatalf("ListByAttempt: %v", err)
	}
	var names []string
	for _, rr := range rows {
		names = append(names, rr.Name)
		if store.IsCleanReplayRow(&rr) {
			t.Errorf("新 attempt 复制了重放行 %q（role=%s）", rr.Name, rr.Role)
		}
	}
	if len(rows) != 2 {
		t.Errorf("新 attempt 应只含冻结管道的 deploy + clean 两行，实际 %d 行：%v", len(rows), names)
	}
}
