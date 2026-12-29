package store

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
)

// 2026-12 审计 P2-05：候选查询固定取提交时间最早的 limit 条；若它们全在等同一个独占端点，
// 后面本可运行的候选永远扫描不到。轮换游标让每一轮从上一轮结束处继续，扫到末尾再从头补齐。
func TestIT_CandidatesRotateWithCursor(t *testing.T) {
	s := newITStore(t)
	ctx := context.Background()
	base := time.Now().Add(-time.Hour)

	// 7 个 Task 各一条 queued 行，提交时间依次递增。
	for i := 0; i < 7; i++ {
		taskID := NewTaskID(base)
		task := &Task{
			ID: taskID, Name: fmt.Sprintf("rotate-%d", i),
			Manifest: []byte(`{"task":{"name":"rotate","service":{"url":"http://x/v1"}}}`),
			Resolved: []byte(`{"precheck":{"injected":false},"runners":[{"seq":1,"name":"acc","runner":"aisbench-acc","version":"1.0.0","role":"test"}],"schema_version":"2.0"}`),
			Env:      []byte(`{}`), SecretEnv: []byte(`[]`), SubmittedBy: "it",
		}
		runners := []*RunnerRun{{
			Seq: 1, Name: "acc", RunnerName: "aisbench-acc", RunnerVersion: "1.0.0",
			Role: domain.RoleTest, ImageRef: "img:1", Profile: "k8s-npu", InputRef: "attempts/1/input/1",
			OnFailure: domain.OnFailureContinue, TimeoutSeconds: 600, Status: string(domain.RunnerPending),
		}}
		if _, _, err := s.SubmitTask(ctx, SubmitParams{Task: task, Runners: runners, Actor: "it", At: base.Add(time.Duration(i) * time.Minute)}); err != nil {
			t.Fatalf("SubmitTask: %v", err)
		}
		m := NewMachines(s, nil)
		_, _ = m.Tasks.Enqueue(ctx, taskID, "it")
		if _, err := m.Tasks.BeginPipeline(ctx, taskID, "it"); err != nil {
			t.Fatalf("BeginPipeline: %v", err)
		}
		if _, err := m.Runners.Queue(ctx, domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 1}); err != nil {
			t.Fatalf("Queue: %v", err)
		}
	}
	// Task ID 随机，先取全量得到按提交时间的真实顺序。
	cands, err := s.RunnerRuns.Candidates(ctx, nil, 10, nil)
	if err != nil || len(cands) != 7 {
		t.Fatalf("Candidates = %d, %v；应为 7", len(cands), err)
	}
	order := make([]string, 0, 7)
	for _, c := range cands {
		order = append(order, c.TaskID)
	}
	cursorOf := func(c Candidate) *CandidateCursor {
		return &CandidateCursor{SubmittedAt: c.SubmittedAt, TaskID: c.TaskID, Seq: c.Seq}
	}

	// 第 1 轮：limit=3，从头上取 3 条。
	page1, err := s.RunnerRuns.Candidates(ctx, nil, 3, nil)
	if err != nil || len(page1) != 3 {
		t.Fatalf("page1 = %d, %v", len(page1), err)
	}
	// 第 2 轮：从上一轮最后一条之后继续 → 第 4~6 条（此前它们永远不在窗口里）。
	page2, err := s.RunnerRuns.Candidates(ctx, nil, 3, cursorOf(page1[2]))
	if err != nil || len(page2) != 3 {
		t.Fatalf("page2 = %d, %v", len(page2), err)
	}
	for i := range page2 {
		if page2[i].TaskID != order[3+i] {
			t.Fatalf("page2[%d] = %s，应为第 %d 条", i, page2[i].TaskID, 4+i)
		}
	}
	// 第 3 轮：只剩第 7 条，扫到末尾后从头补齐到 limit（不重复）。
	page3, err := s.RunnerRuns.Candidates(ctx, nil, 3, cursorOf(page2[2]))
	if err != nil || len(page3) != 3 {
		t.Fatalf("page3 = %d, %v", len(page3), err)
	}
	if page3[0].TaskID != order[6] || page3[1].TaskID != order[0] || page3[2].TaskID != order[1] {
		t.Fatalf("page3 顺序应为 [第7条, 第1条, 第2条]，实际 %v", []string{page3[0].TaskID, page3[1].TaskID, page3[2].TaskID})
	}
	// 全量窗口（limit ≥ 总数）不受游标影响：每一轮都看全。
	pageAll, err := s.RunnerRuns.Candidates(ctx, nil, 10, cursorOf(page3[2]))
	if err != nil || len(pageAll) != 7 {
		t.Fatalf("pageAll = %d, %v；应为 7", len(pageAll), err)
	}
}
