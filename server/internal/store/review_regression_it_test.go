package store

import (
	"context"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
)

// #337：取消收口时 runner_counts 的 canceled 单列，且 attempt 状态/时间戳与 Task 一致。
func TestIT_Review337CanceledCountsAndAttemptTimestamps(t *testing.T) {
	s := newITStore(t)
	ctx := context.Background()
	task, runners := itTask(t, time.Now())
	if _, _, err := s.SubmitTask(ctx, SubmitParams{Task: task, Runners: runners, Actor: "it"}); err != nil {
		t.Fatalf("SubmitTask: %v", err)
	}
	att, err := s.Attempts.Get(ctx, nil, task.ID, 1)
	if err != nil {
		t.Fatalf("Attempts.Get: %v", err)
	}
	if att.StartedAt == nil {
		t.Fatal("attempt 创建后 started_at 不应为 null")
	}

	m := NewMachines(s, nil)
	if _, err := m.Tasks.Enqueue(ctx, task.ID, "it"); err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := m.Tasks.BeginPipeline(ctx, task.ID, "it"); err != nil {
		t.Fatalf("BeginPipeline: %v", err)
	}
	k1 := domain.RunnerKey{TaskID: task.ID, AttemptNo: 1, Seq: 1}
	if _, err := m.Runners.Queue(ctx, k1); err != nil {
		t.Fatalf("Queue: %v", err)
	}
	if _, err := m.Runners.Prepare(ctx, k1, PrepareParams{}); err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	if _, err := m.Runners.Start(ctx, k1); err != nil {
		t.Fatalf("Start: %v", err)
	}

	if _, err := s.CancelTask(ctx, task.ID, "operator-a"); err != nil {
		t.Fatalf("CancelTask: %v", err)
	}
	if _, err := m.Runners.Cancel(ctx, k1, "system:orchestrator"); err != nil {
		t.Fatalf("cancel active runner: %v", err)
	}
	if _, err := m.Tasks.Canceled(ctx, task.ID, "system:orchestrator"); err != nil {
		t.Fatalf("TaskMachine.Canceled: %v", err)
	}

	counts, err := s.Tasks.RunnerCountsByTask(ctx, nil, []string{task.ID})
	if err != nil {
		t.Fatalf("RunnerCountsByTask: %v", err)
	}
	c := counts[task.ID]
	if c.Total != 4 || c.Canceled != 1 || c.Failed != 0 || c.Skipped != 2 || c.Pending != 1 {
		t.Fatalf("runner_counts 与 runner 状态不一致: %+v（want total=4 canceled=1 failed=0 skipped=2 pending=1）", c)
	}
	att, err = s.Attempts.Get(ctx, nil, task.ID, 1)
	if err != nil {
		t.Fatalf("Attempts.Get after cancel: %v", err)
	}
	if att.Status != string(domain.AttemptCanceled) {
		t.Fatalf("取消收口后 attempt.status = %q, want canceled", att.Status)
	}
	if att.StartedAt == nil || att.FinishedAt == nil {
		t.Fatalf("取消收口后 attempt 时间戳不完整: started=%v finished=%v", att.StartedAt, att.FinishedAt)
	}
}

// #339：跳过唯一 runner 后 Task 不落无原因的 failed；已手动 skipped 的重复调用即使 Task 已终态也幂等。
func TestIT_Review339SkipLastRunnerSucceedsAndRepeatsIdempotently(t *testing.T) {
	s := newITStore(t)
	ctx := context.Background()
	task, all := itTask(t, time.Now())
	// 只保留唯一的 test runner，且作为外接模式的管道首行（seq=1）。
	only := *all[2]
	only.Seq = 1
	runners := []*RunnerRun{&only}
	if _, _, err := s.SubmitTask(ctx, SubmitParams{Task: task, Runners: runners, Actor: "it"}); err != nil {
		t.Fatalf("SubmitTask: %v", err)
	}
	m := NewMachines(s, nil)
	if _, err := m.Tasks.Enqueue(ctx, task.ID, "it"); err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := m.Tasks.BeginPipeline(ctx, task.ID, "it"); err != nil {
		t.Fatalf("BeginPipeline: %v", err)
	}
	k := domain.RunnerKey{TaskID: task.ID, AttemptNo: 1, Seq: 1}
	if _, err := m.Runners.Queue(ctx, k); err != nil {
		t.Fatalf("Queue: %v", err)
	}
	if _, err := m.Runners.Prepare(ctx, k, PrepareParams{}); err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	if _, err := m.Runners.Start(ctx, k); err != nil {
		t.Fatalf("Start: %v", err)
	}

	res, err := s.SkipRunnerRun(ctx, k, "operator-a")
	if err != nil {
		t.Fatalf("SkipRunnerRun: %v", err)
	}
	if !res.Applied || !res.TaskTerminal || res.TaskStatus != domain.TaskSucceeded {
		t.Fatalf("跳过唯一 runner 应落 skipped 并判 Task succeeded，得到 %+v", res)
	}
	if got := s.mustTaskFin(t, task.ID); got != domain.TaskSucceeded {
		t.Fatalf("Task 终态 = %s, want succeeded", got)
	}
	again, err := s.SkipRunnerRun(ctx, k, "operator-a")
	if err != nil {
		t.Fatalf("重复 skip 已 skipped runner 应 200 幂等，实际错误: %v", err)
	}
	if again.Applied {
		t.Fatalf("重复 skip 不应再次落库: %+v", again)
	}
}

// #342：waiting 只统计真正等待调度的 queued（不含后续 pending）；by_reason 覆盖五值，
// queued 在入队时就有合法默认原因，Claim 失败可改写成 global_limit。
func TestIT_Review342QueueStatusCountsOnlyQueuedWithFiveReasons(t *testing.T) {
	s := newITStore(t)
	ctx := context.Background()
	task, runners := itTask(t, time.Now())
	if _, _, err := s.SubmitTask(ctx, SubmitParams{Task: task, Runners: runners, Actor: "it"}); err != nil {
		t.Fatalf("SubmitTask: %v", err)
	}
	m := NewMachines(s, nil)
	if _, err := m.Tasks.Enqueue(ctx, task.ID, "it"); err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := m.Tasks.BeginPipeline(ctx, task.ID, "it"); err != nil {
		t.Fatalf("BeginPipeline: %v", err)
	}
	k1 := domain.RunnerKey{TaskID: task.ID, AttemptNo: 1, Seq: 1}
	if _, err := m.Runners.Queue(ctx, k1); err != nil {
		t.Fatalf("Queue seq1: %v", err)
	}
	rr, err := s.RunnerRuns.Get(ctx, nil, k1)
	if err != nil {
		t.Fatalf("RunnerRuns.Get: %v", err)
	}
	if rr.WaitingReason == nil || *rr.WaitingReason != domain.WaitSlotWaiting {
		t.Fatalf("queued 行入队后应有合法默认 waiting_reason=slot_waiting，得到 %v", rr.WaitingReason)
	}

	byReason, err := s.RunnerRuns.WaitingBreakdown(ctx, nil)
	if err != nil {
		t.Fatalf("WaitingBreakdown: %v", err)
	}
	for _, reason := range []string{
		domain.WaitSlotWaiting, domain.WaitGlobalLimit, domain.WaitQueueFull,
		domain.WaitInsufficientResources, domain.WaitGangPending,
	} {
		if _, ok := byReason[reason]; !ok {
			t.Fatalf("by_reason 缺枚举键 %q: %+v", reason, byReason)
		}
	}
	if byReason[domain.WaitSlotWaiting] != 1 {
		t.Fatalf("只应统计 queued 的 1 条 slot_waiting（pending 后续阶段不属排队），得到 %+v", byReason)
	}
	total := 0
	for _, n := range byReason {
		total += n
	}
	if total != 1 {
		t.Fatalf("by_reason 总数 = %d, want 1", total)
	}
	waiting, err := s.RunnerRuns.ListWaiting(ctx, nil, 50)
	if err != nil {
		t.Fatalf("ListWaiting: %v", err)
	}
	if len(waiting) != 1 || waiting[0].Seq != 1 || waiting[0].WaitingReason != domain.WaitSlotWaiting {
		t.Fatalf("waiting 明细应只有 queued seq1(slot_waiting)，得到 %+v", waiting)
	}

	if err := s.RunnerRuns.SetWaitingReason(ctx, nil, k1, domain.WaitGlobalLimit); err != nil {
		t.Fatalf("SetWaitingReason(global_limit): %v", err)
	}
	byReason, err = s.RunnerRuns.WaitingBreakdown(ctx, nil)
	if err != nil {
		t.Fatalf("WaitingBreakdown(global_limit): %v", err)
	}
	if byReason[domain.WaitGlobalLimit] != 1 || byReason[domain.WaitSlotWaiting] != 0 {
		t.Fatalf("global_limit 分桶异常: %+v", byReason)
	}
}
