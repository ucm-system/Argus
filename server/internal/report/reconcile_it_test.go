package report

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

// terminalTask 建一个已终态（无 report.written 事件）的 Task，模拟报告钩子没跑成的现场。
func terminalTask(t *testing.T, s *store.Store, name string) string {
	t.Helper()
	ctx := context.Background()
	row := &store.Task{
		ID:          store.NewTaskID(time.Now()),
		Name:        name,
		Manifest:    []byte(`{"task":{"name":"` + name + `","service":{"url":"http://x/v1"}}}`),
		Resolved:    []byte(`{"precheck":{"injected":false},"runners":[{"seq":1,"name":"acc","runner":"aisbench-acc","version":"1.0.0","role":"test"}],"schema_version":"2.0"}`),
		Env:         []byte(`{}`),
		SecretEnv:   []byte(`[]`),
		SubmittedBy: "it",
	}
	runners := []*store.RunnerRun{{
		Seq: 1, Name: "acc", RunnerName: "aisbench-acc", RunnerVersion: "1.0.0",
		Role: domain.RoleTest, ImageRef: "img:1", Profile: "k8s-npu",
		InputRef: "attempts/1/input/1", OnFailure: domain.OnFailureContinue,
		TimeoutSeconds: 600, Status: string(domain.RunnerPending),
	}}
	if _, _, err := s.SubmitTask(ctx, store.SubmitParams{Task: row, Runners: runners, Actor: "it"}); err != nil {
		t.Fatalf("SubmitTask: %v", err)
	}
	m := store.NewMachines(s, nil)
	_, _ = m.Tasks.Enqueue(ctx, row.ID, "it")
	if _, err := m.Tasks.BeginPipeline(ctx, row.ID, "it"); err != nil {
		t.Fatalf("BeginPipeline: %v", err)
	}
	k := domain.RunnerKey{TaskID: row.ID, AttemptNo: 1, Seq: 1}
	for _, step := range []struct {
		name string
		fn   func() error
	}{
		{"Queue", func() error { _, err := m.Runners.Queue(ctx, k); return err }},
		{"Prepare", func() error { _, err := m.Runners.Prepare(ctx, k, store.PrepareParams{}); return err }},
		{"Start", func() error { _, err := m.Runners.Start(ctx, k); return err }},
	} {
		if err := step.fn(); err != nil {
			t.Fatalf("%s: %v", step.name, err)
		}
	}
	if _, err := s.FinishRunnerRun(ctx, store.RunnerFinish{
		Key: k, Succeeded: true, ExitCode: intPtr(0), Phase: "succeeded", FinishedAt: time.Now(),
	}); err != nil {
		t.Fatalf("FinishRunnerRun: %v", err)
	}
	got, err := s.Tasks.Get(ctx, nil, row.ID)
	if err != nil {
		t.Fatalf("Tasks.Get: %v", err)
	}
	if st := domain.TaskStatus(got.Status); !st.IsTerminal() {
		t.Fatalf("前置：Task 应已终态，实际 %s", st)
	}
	return row.ID
}

// 审计原文的复现：report.json 被建成目录 → 生成失败且没有事件；故障源移除后，对账必须补建
// 报告并补发 report.written，而不是永远 404。
func TestIT_ReconcileMissingReportsRecoversAfterFaultRemoved(t *testing.T) {
	s := newITStoreReport(t)
	ctx := context.Background()
	root := t.TempDir()
	w := &Writer{Store: s, Root: root, MaxReportBytes: 20 << 20}
	taskID := terminalTask(t, s, "report-reconcile")

	// 故障源：<task>/report.json 是目录，rename 无法覆盖。
	if err := os.MkdirAll(filepath.Join(root, taskID, "report.json"), 0o750); err != nil {
		t.Fatal(err)
	}
	if n, err := w.ReconcileMissingReports(ctx, 100); err != nil || n != 0 {
		t.Fatalf("故障未移除时应 0 个成功，实际 n=%d err=%v", n, err)
	}
	if evs := eventsOfType(t, s, taskID, EventReportWritten); len(evs) != 0 {
		t.Fatalf("失败时不应写 report.written 事件：%+v", evs)
	}

	// 移除故障源后对账：补建报告 + 补发事件。
	if err := os.RemoveAll(filepath.Join(root, taskID, "report.json")); err != nil {
		t.Fatal(err)
	}
	if n, err := w.ReconcileMissingReports(ctx, 100); err != nil || n != 1 {
		t.Fatalf("故障移除后应补建 1 份报告，实际 n=%d err=%v", n, err)
	}
	data, err := os.ReadFile(filepath.Join(root, taskID, "report.json"))
	if err != nil {
		t.Fatalf("report.json 应已生成：%v", err)
	}
	var doc map[string]any
	if err := json.Unmarshal(data, &doc); err != nil || doc["task_id"] != taskID {
		t.Fatalf("report.json 内容异常：%v %s", err, data)
	}
	if evs := eventsOfType(t, s, taskID, EventReportWritten); len(evs) != 1 {
		t.Fatalf("应恰好补发一条 report.written 事件：%+v", evs)
	}

	// 幂等：已有事件的 Task 不再重复处理。
	if n, err := w.ReconcileMissingReports(ctx, 100); err != nil || n != 0 {
		t.Fatalf("第二轮应无事可做，实际 n=%d err=%v", n, err)
	}
}

func eventsOfType(t *testing.T, s *store.Store, taskID, typ string) []store.Event {
	t.Helper()
	evs, err := s.Events.AllByTask(context.Background(), nil, taskID)
	if err != nil {
		t.Fatalf("AllByTask: %v", err)
	}
	var out []store.Event
	for _, e := range evs {
		if e.Type == typ {
			out = append(out, e)
		}
	}
	return out
}
