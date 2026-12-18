package report

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

// newRunningTaskWithRunners 造一个 running 的 Task：seq1=pre_check、seq2=test，均 pending 待推进。
func newRunningTaskWithRunners(t *testing.T, s *store.Store) (string, *store.Machines) {
	t.Helper()
	ctx := context.Background()
	now := time.Now()
	taskID := store.NewTaskID(now)
	task := &store.Task{
		ID: taskID, Name: "artifact-it",
		Manifest:    []byte(`{"task":{"name":"artifact-it","service":{"url":"http://x/v1"}}}`),
		Resolved:    []byte(`{"precheck":{"injected":true},"runners":[],"schema_version":"2.0"}`),
		Env:         []byte(`{}`),
		SecretEnv:   []byte(`[]`),
		SubmittedBy: "it",
	}
	runners := []*store.RunnerRun{
		{Seq: 1, Name: "precheck", RunnerName: "endpoint-probe", RunnerVersion: "1.0.0",
			Role: domain.RolePreCheck, ImageRef: "img:1", Profile: "k8s-npu",
			InputRef: "input/" + artifactpath.RunnerSegment("precheck") + "/", OnFailure: domain.OnFailureAbortTask,
			TimeoutSeconds: 600, Status: string(domain.RunnerPending)},
		{Seq: 2, Name: "acc", RunnerName: "aisbench-acc", RunnerVersion: "1.0.0",
			Role: domain.RoleTest, ImageRef: "img:1", Profile: "k8s-npu",
			InputRef: "input/" + artifactpath.RunnerSegment("acc") + "/", OnFailure: domain.OnFailureContinue,
			TimeoutSeconds: 600, Status: string(domain.RunnerPending)},
	}
	if _, _, err := s.SubmitTask(ctx, store.SubmitParams{Task: task, Runners: runners, Actor: "it"}); err != nil {
		t.Fatalf("SubmitTask: %v", err)
	}
	m := store.NewMachines(s, nil)
	if _, err := m.Tasks.Enqueue(ctx, taskID, "it"); err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := m.Tasks.BeginPipeline(ctx, taskID, "it"); err != nil {
		t.Fatalf("BeginPipeline: %v", err)
	}
	k1 := domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 1}
	if _, err := m.Runners.Queue(ctx, k1); err != nil {
		t.Fatalf("Queue: %v", err)
	}
	if _, err := m.Runners.Prepare(ctx, k1, store.PrepareParams{}); err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	if _, err := m.Runners.Start(ctx, k1); err != nil {
		t.Fatalf("Start: %v", err)
	}
	return taskID, m
}

func waitForRunnerArtifacts(t *testing.T, s *store.Store, taskID string, seq int, wantPath string) []store.Artifact {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		rows, err := s.Artifacts.ListByRunner(context.Background(), nil, taskID, 1, seq)
		if err != nil {
			t.Fatalf("ListByRunner: %v", err)
		}
		if wantPath == "" && len(rows) > 0 {
			return rows
		}
		for _, r := range rows {
			if r.Path == wantPath {
				return rows
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("等待 runner seq=%d 产物 %q 超时；当前 %+v", seq, wantPath, rows)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// issue #390：Task 仍在 running 时，已终态 Runner 落盘后应尽快进入 artifacts 索引（由
// Runner 终态回调触发），不依赖 Task 终态报告的全量重建；晚到的文件可增量补上且不重复；
// Task 终态全量重建后索引完整、去重。
func TestIT_IndexRunnerArtifactsWhileTaskRunning(t *testing.T) {
	s := newITStoreReport(t)
	ctx := context.Background()
	taskID, m := newRunningTaskWithRunners(t, s)

	root := t.TempDir()
	w := &Writer{Store: s, Root: root, MaxReportBytes: 20 << 20}
	s.SetRunnerFinishedHook(func(ctx context.Context, taskID string, attemptNo, seq int) {
		_ = w.IndexRunnerArtifacts(ctx, taskID, attemptNo, seq)
	})

	taskRoot := filepath.Join(root, taskID)
	preDir := filepath.Join(taskRoot, filepath.FromSlash(artifactpath.RunnerDir("precheck")))
	accDir := filepath.Join(taskRoot, filepath.FromSlash(artifactpath.RunnerDir("acc")))
	writeTestArtifact(t, filepath.Join(preDir, "result.json"), `{"status":"ok"}`)
	writeTestArtifact(t, filepath.Join(preDir, "logs", "stdout.log"), "precheck ok\n")
	writeTestArtifact(t, filepath.Join(preDir, "raw", "detail.dat"), "raw")
	// seq2 尚未结束：它的文件即使已存在也不能被算到 seq1 的索引里。
	writeTestArtifact(t, filepath.Join(accDir, "result.json"), `{"status":"todo"}`)

	k1 := domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 1}
	out, err := s.FinishRunnerRun(ctx, store.RunnerFinish{
		Key: k1, Succeeded: true, ExitCode: intPtr(0), Phase: "succeeded", FinishedAt: time.Now(),
	})
	if err != nil {
		t.Fatalf("FinishRunnerRun: %v", err)
	}
	if out.TaskTerminal {
		t.Fatalf("seq2 尚未结束，Task 不应落终态")
	}
	task, err := s.Tasks.Get(ctx, nil, taskID)
	if err != nil || task.Status != string(domain.TaskRunning) {
		t.Fatalf("Task 应仍 running: status=%v err=%v", task, err)
	}

	rows := waitForRunnerArtifacts(t, s, taskID, 1, "")
	got := map[string]string{}
	for _, r := range rows {
		got[r.Path] = r.Kind
	}
	for path, kind := range map[string]string{
		"runners/" + artifactpath.RunnerSegment("precheck") + "/result.json":     "result",
		"runners/" + artifactpath.RunnerSegment("precheck") + "/logs/stdout.log": "log",
		"runners/" + artifactpath.RunnerSegment("precheck") + "/raw/detail.dat":  "raw",
	} {
		if got[path] != kind {
			t.Errorf("artifact %s kind = %q, want %q（rows=%+v）", path, got[path], kind, rows)
		}
	}
	for _, r := range rows {
		if r.Path == "runners/"+artifactpath.RunnerSegment("acc")+"/result.json" {
			t.Fatalf("seq2 的文件不应出现在 seq1 的产物索引: %+v", rows)
		}
	}

	// 模拟异步日志采集晚于终态回调落盘：下一次增量索引补上，且不产生重复行。
	writeTestArtifact(t, filepath.Join(preDir, "logs", "late.log"), "late\n")
	if err := w.IndexRunnerArtifacts(ctx, taskID, 1, 1); err != nil {
		t.Fatalf("IndexRunnerArtifacts#2: %v", err)
	}
	rows, err = s.Artifacts.ListByRunner(ctx, nil, taskID, 1, 1)
	if err != nil {
		t.Fatalf("ListByRunner#2: %v", err)
	}
	seen := map[string]bool{}
	lateFound := false
	for _, r := range rows {
		if seen[r.Path] {
			t.Fatalf("增量索引出现重复行: %s", r.Path)
		}
		seen[r.Path] = true
		if r.Path == "runners/"+artifactpath.RunnerSegment("precheck")+"/logs/late.log" {
			lateFound = true
		}
	}
	if !lateFound {
		t.Fatalf("晚到日志未补进索引: %+v", rows)
	}

	// 推进 seq2 至终态 → Task 落终态 → 终态报告全量重建索引。
	k2 := domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 2}
	if _, err := m.Runners.Prepare(ctx, k2, store.PrepareParams{}); err != nil {
		t.Fatalf("Prepare seq2: %v", err)
	}
	if _, err := m.Runners.Start(ctx, k2); err != nil {
		t.Fatalf("Start seq2: %v", err)
	}
	out2, err := s.FinishRunnerRun(ctx, store.RunnerFinish{
		Key: k2, Succeeded: true, ExitCode: intPtr(0), Phase: "succeeded", FinishedAt: time.Now(),
	})
	if err != nil {
		t.Fatalf("FinishRunnerRun seq2: %v", err)
	}
	if !out2.TaskTerminal {
		t.Fatalf("全部 runner 终态后 Task 应落终态")
	}
	waitForRunnerArtifacts(t, s, taskID, 2, "")
	if _, err := w.WriteTaskReport(ctx, taskID); err != nil {
		t.Fatalf("WriteTaskReport: %v", err)
	}
	all, err := s.Artifacts.ListByTask(ctx, nil, taskID)
	if err != nil {
		t.Fatalf("ListByTask: %v", err)
	}
	seen = map[string]bool{}
	need := map[string]bool{
		"runners/" + artifactpath.RunnerSegment("precheck") + "/result.json":     false,
		"runners/" + artifactpath.RunnerSegment("precheck") + "/logs/stdout.log": false,
		"runners/" + artifactpath.RunnerSegment("precheck") + "/logs/late.log":   false,
		"runners/" + artifactpath.RunnerSegment("acc") + "/result.json":          false,
	}
	for _, r := range all {
		if seen[r.Path] {
			t.Fatalf("Task 终态索引出现重复行: %s", r.Path)
		}
		seen[r.Path] = true
		if _, ok := need[r.Path]; ok {
			need[r.Path] = true
		}
	}
	for path, found := range need {
		if !found {
			t.Errorf("Task 终态全量索引缺 %s；rows=%+v", path, all)
		}
	}
}

// issue #390：取消路径（RunnerMachine.Cancel → runner canceled）同样触发增量索引，
// 被取消 Runner 已落盘的部分产物也可见。
func TestIT_RunnerCancelHookIndexesArtifacts(t *testing.T) {
	s := newITStoreReport(t)
	ctx := context.Background()
	taskID, m := newRunningTaskWithRunners(t, s)
	root := t.TempDir()
	w := &Writer{Store: s, Root: root, MaxReportBytes: 20 << 20}
	s.SetRunnerFinishedHook(func(ctx context.Context, taskID string, attemptNo, seq int) {
		_ = w.IndexRunnerArtifacts(ctx, taskID, attemptNo, seq)
	})
	preDir := filepath.Join(root, taskID, filepath.FromSlash(artifactpath.RunnerDir("precheck")))
	writeTestArtifact(t, filepath.Join(preDir, "raw", "partial.dat"), "partial")

	k1 := domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 1}
	if _, err := m.Runners.Cancel(ctx, k1, "system:orchestrator"); err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	rows := waitForRunnerArtifacts(t, s, taskID, 1, "")
	if len(rows) == 0 || rows[0].Kind != "raw" {
		t.Fatalf("取消后的部分产物应进入索引: %+v", rows)
	}
	// 另一个 runner 仍 pending，Task 还没落终态。
	task, err := s.Tasks.Get(ctx, nil, taskID)
	if err != nil || task.Status != string(domain.TaskRunning) {
		t.Fatalf("Task 应仍 running: status=%v err=%v", task, err)
	}
}

// issue #390 评审：全量重建在事务锁内完成扫描后、DELETE+重插前，增量路径必须等待同一把锁；
// 否则晚到文件会被“过期快照 + 无条件 DELETE”永久删除。本测试用确定性挂起复现交错：
// 全量已扫描（没有 late.log）→ 写 late.log 并启动增量 → 增量应阻塞 → 放行全量提交 →
// 增量再补上 late.log；最终 Task/Runner 清单均含 late.log 且无重复。
func TestIT_ArtifactFullRebuildAndIncrementalDoNotLoseLateFiles(t *testing.T) {
	s := newITStoreReport(t)
	ctx := context.Background()
	taskID, _ := newRunningTaskWithRunners(t, s)
	root := t.TempDir()
	w := &Writer{Store: s, Root: root, MaxReportBytes: 20 << 20}
	taskRoot := filepath.Join(root, taskID)
	preSeg := artifactpath.RunnerSegment("precheck")
	writeTestArtifact(t, filepath.Join(taskRoot, "runners", preSeg, "result.json"), `{}`)
	latePath := "runners/" + preSeg + "/logs/late.log"
	lateFull := filepath.Join(taskRoot, filepath.FromSlash(latePath))

	runs, err := s.RunnerRuns.ListByAttempt(ctx, nil, taskID, 1)
	if err != nil {
		t.Fatalf("ListByAttempt: %v", err)
	}

	scanned := make(chan struct{})
	release := make(chan struct{})
	var once bool
	artifactIndexBeforeReplaceHook = func(id string) {
		if id == taskID && !once {
			once = true
			close(scanned)
			<-release
		}
	}
	t.Cleanup(func() { artifactIndexBeforeReplaceHook = nil })

	rebuildDone := make(chan error, 1)
	go func() {
		rebuildDone <- w.indexArtifacts(ctx, taskID, taskRoot, runs)
	}()
	select {
	case <-scanned:
	case <-time.After(5 * time.Second):
		t.Fatal("全量重建未在 5s 内扫描到挂起点")
	}
	// 全量快照已生成（此时没有 late.log），现在晚到日志落盘，并启动增量索引。
	writeTestArtifact(t, lateFull, "late log\n")
	incDone := make(chan error, 1)
	go func() {
		incDone <- w.IndexRunnerArtifacts(ctx, taskID, 1, 1)
	}()
	// 增量必须等待全量事务持有的 Task 级咨询锁；若提前完成，错误就在此处暴露。
	select {
	case err := <-incDone:
		t.Fatalf("增量索引在全量重建持锁期间提前完成（会被随后的 DELETE 删掉晚到文件）: %v", err)
	case <-time.After(200 * time.Millisecond):
	}
	close(release)
	if err := <-rebuildDone; err != nil {
		t.Fatalf("全量重建: %v", err)
	}
	if err := <-incDone; err != nil {
		t.Fatalf("增量索引: %v", err)
	}

	rows, err := s.Artifacts.ListByTask(ctx, nil, taskID)
	if err != nil {
		t.Fatalf("ListByTask: %v", err)
	}
	seen := map[string]int{}
	for _, r := range rows {
		seen[r.Path]++
	}
	if seen[latePath] != 1 {
		t.Fatalf("晚到产物 %s 应恰好出现 1 次，实际 rows=%+v", latePath, rows)
	}
	if seen["runners/"+preSeg+"/result.json"] != 1 {
		t.Fatalf("全量重建后的原有产物应保留且不重复: %+v", rows)
	}
	for path, n := range seen {
		if n != 1 {
			t.Fatalf("产物 %s 重复 %d 次", path, n)
		}
	}
}
