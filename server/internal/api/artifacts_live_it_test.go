package api

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/report"
	"github.com/ucm-system/testplane/server/internal/store"
)

func writeAPITestArtifact(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o640); err != nil {
		t.Fatal(err)
	}
}

// issue #390：Task 尚 running 时，已终态 Runner（precheck）的 result.json / 日志 / raw
// 已经落盘，/artifacts（Runner 级与 Task 级）就必须可见，与 /result 直接读盘一致；
// Task 终态报告重建索引后清单完整且不重复。
func TestIT_TerminalRunnerArtifactsVisibleWhileTaskRunning(t *testing.T) {
	srv, st, cleanup := integrationServer(t)
	defer cleanup()
	ctx := context.Background()
	if err := st.SeedDefaults(ctx); err != nil {
		t.Fatalf("seed: %v", err)
	}

	now := time.Now()
	taskID := store.NewTaskID(now)
	task := &store.Task{
		ID: taskID, Name: "artifacts-live-it",
		Manifest:    []byte(`{"task":{"name":"artifacts-live-it","service":{"url":"http://x/v1"}}}`),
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
	preExportRef := artifactpath.ExportRef("precheck")
	runners[0].ExportsRef = &preExportRef
	if _, _, err := st.SubmitTask(ctx, store.SubmitParams{Task: task, Runners: runners, Actor: "it"}); err != nil {
		t.Fatalf("SubmitTask: %v", err)
	}
	m := store.NewMachines(st, nil)
	if _, err := m.Tasks.Enqueue(ctx, taskID, "it"); err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := m.Tasks.BeginPipeline(ctx, taskID, "it"); err != nil {
		t.Fatalf("BeginPipeline: %v", err)
	}
	k1 := domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 1}
	k2 := domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 2}
	if _, err := m.Runners.Queue(ctx, k1); err != nil {
		t.Fatalf("Queue: %v", err)
	}
	if _, err := m.Runners.Prepare(ctx, k1, store.PrepareParams{}); err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	if _, err := m.Runners.Start(ctx, k1); err != nil {
		t.Fatalf("Start: %v", err)
	}

	taskRoot := filepath.Join(srv.cfg.StorageRoot, taskID)
	preSeg := artifactpath.RunnerSegment("precheck")
	accSeg := artifactpath.RunnerSegment("acc")
	writeAPITestArtifact(t, filepath.Join(taskRoot, "runners", preSeg, "result.json"), `{"status":"ok"}`)
	writeAPITestArtifact(t, filepath.Join(taskRoot, "runners", preSeg, "logs", "stdout.log"), "precheck ok\n")
	writeAPITestArtifact(t, filepath.Join(taskRoot, "runners", preSeg, "raw", "out.bin"), "raw")
	writeAPITestArtifact(t, filepath.Join(taskRoot, filepath.FromSlash(preExportRef)), "AG_PRE=ok\n")
	writeAPITestArtifact(t, filepath.Join(taskRoot, "runners", accSeg, "result.json"), `{"status":"todo"}`)

	out, err := st.FinishRunnerRun(ctx, store.RunnerFinish{
		Key: k1, Succeeded: true, ExitCode: ptrToInt(0), Phase: "succeeded", FinishedAt: time.Now(),
	})
	if err != nil {
		t.Fatalf("FinishRunnerRun: %v", err)
	}
	if out.TaskTerminal {
		t.Fatalf("seq2 仍待执行，Task 不应终态")
	}
	tk, err := st.Tasks.Get(ctx, nil, taskID)
	if err != nil || tk.Status != string(domain.TaskRunning) {
		t.Fatalf("Task 应仍 running: %+v err=%v", tk, err)
	}

	runnerArtifactsURL := "/api/v1/tasks/" + taskID + "/runners/1/artifacts"
	taskArtifactsURL := "/api/v1/tasks/" + taskID + "/artifacts"
	runnerPrePath := "runners/" + preSeg + "/result.json"
	runnerLogPath := "runners/" + preSeg + "/logs/stdout.log"
	runnerRawPath := "runners/" + preSeg + "/raw/out.bin"

	// Task 级清单（未先调 Runner 级接口）：磁盘补全让已终态 Runner 的产物立即可见。
	rec := srv.do(t, http.MethodGet, taskArtifactsURL, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("Task 级 artifacts 应 200: %d %s", rec.Code, rec.Body.String())
	}
	paths := artifactPaths(decodeBody(t, rec))
	for _, want := range []string{runnerPrePath, runnerLogPath, runnerRawPath} {
		if !paths[want] {
			t.Errorf("Task 运行中 Task 级 artifacts 缺 %s；实际 %v", want, paths)
		}
	}

	// Runner 级清单：与 /result 直接读盘一致，运行中不再为空。
	rec = srv.do(t, http.MethodGet, runnerArtifactsURL, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("Runner artifacts 应 200: %d %s", rec.Code, rec.Body.String())
	}
	paths = artifactPaths(decodeBody(t, rec))
	for _, want := range []string{runnerPrePath, runnerLogPath, runnerRawPath} {
		if !paths[want] {
			t.Errorf("Runner 运行中 artifacts 缺 %s；实际 %v", want, paths)
		}
	}
	if paths["runners/"+accSeg+"/result.json"] {
		t.Errorf("seq2 尚未终态，其文件不应出现在 seq1 的 artifacts: %v", paths)
	}
	// issue #390 评审：增量索引把 exports 写入 artifacts 行后，Runner 级兜底不能再
	// 从盘上追加一份；items / by_kind.export / total_size_bytes 都只算一次。
	runnerBody := decodeBody(t, rec)
	if !paths[preExportRef] {
		t.Errorf("Runner 级 artifacts 缺 exports 结算产物 %s", preExportRef)
	}
	items, _ := runnerBody["items"].([]any)
	if len(items) != len(paths) {
		t.Fatalf("Runner 级 artifacts 有重复 path：items=%d unique=%d body=%v", len(items), len(paths), runnerBody)
	}
	if byKind, _ := runnerBody["by_kind"].(map[string]any); byKind != nil {
		exports, _ := byKind["export"].([]any)
		if len(exports) != 1 {
			t.Fatalf("by_kind.export 应只有 1 条（不重复计数），实际 %d: %v", len(exports), exports)
		}
	}
	var sum int64
	for _, it := range items {
		if m, _ := it.(map[string]any); m != nil {
			if n, ok := m["size_bytes"].(float64); ok {
				sum += int64(n)
			}
		}
	}
	if got, _ := runnerBody["total_size_bytes"].(float64); int64(got) != sum {
		t.Fatalf("total_size_bytes=%v，应为各 item 之和 %d（重复计数会把它算大）", runnerBody["total_size_bytes"], sum)
	}
	rec = srv.do(t, http.MethodGet, "/api/v1/tasks/"+taskID+"/runners/1/result", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("运行中 /result 应 200: %d %s", rec.Code, rec.Body.String())
	}

	// 推进 seq2 至终态 → Task 落终态 → 终态报告重建索引（兜底）。
	if _, err := m.Runners.Prepare(ctx, k2, store.PrepareParams{}); err != nil {
		t.Fatalf("Prepare seq2: %v", err)
	}
	if _, err := m.Runners.Start(ctx, k2); err != nil {
		t.Fatalf("Start seq2: %v", err)
	}
	out2, err := st.FinishRunnerRun(ctx, store.RunnerFinish{
		Key: k2, Succeeded: true, ExitCode: ptrToInt(0), Phase: "succeeded", FinishedAt: time.Now(),
	})
	if err != nil {
		t.Fatalf("FinishRunnerRun seq2: %v", err)
	}
	if !out2.TaskTerminal {
		t.Fatalf("全部 Runner 终态后 Task 应终态")
	}
	w := &report.Writer{Store: st, Root: srv.cfg.StorageRoot, MaxReportBytes: 20 << 20}
	if _, err := w.WriteTaskReport(ctx, taskID); err != nil {
		t.Fatalf("WriteTaskReport: %v", err)
	}
	rec = srv.do(t, http.MethodGet, taskArtifactsURL, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("Task 级 artifacts 应 200: %d %s", rec.Code, rec.Body.String())
	}
	body := decodeBody(t, rec)
	paths = artifactPaths(body)
	for _, want := range []string{
		runnerPrePath, runnerLogPath, runnerRawPath,
		"runners/" + accSeg + "/result.json",
	} {
		if !paths[want] {
			t.Errorf("Task 终态索引缺 %s；实际 %v", want, paths)
		}
	}
	if items, _ := body["items"].([]any); len(items) != len(paths) {
		t.Fatalf("Task 终态产物清单有重复 path：items=%d unique=%d", len(items), len(paths))
	}
}

// issue #390 二轮评审：旧布局（重试 attempt>=2）的 attempts/<n>/exports/*.exports.env
// 已由索引写入 artifacts 行，Task 级 /artifacts 从盘上补列时必须按 path 去重，
// 不能再次追加导致 items / by_kind.export / total_size_bytes 双计。
func TestIT_TaskArtifactsOldLayoutExportsNotDuplicated(t *testing.T) {
	srv, st, cleanup := integrationServer(t)
	defer cleanup()
	ctx := context.Background()
	if err := st.SeedDefaults(ctx); err != nil {
		t.Fatalf("seed: %v", err)
	}
	now := time.Now()
	taskID := store.NewTaskID(now)
	task := &store.Task{
		ID: taskID, Name: "old-layout-exports-dedupe",
		Manifest:    []byte(`{"task":{"name":"old-layout-exports-dedupe","service":{"url":"http://x/v1"}}}`),
		Resolved:    []byte(`{"precheck":{"injected":false},"runners":[],"schema_version":"2.0"}`),
		Env:         []byte(`{}`),
		SecretEnv:   []byte(`[]`),
		SubmittedBy: "it",
	}
	runners := []*store.RunnerRun{{
		Seq: 1, Name: "acc", RunnerName: "aisbench-acc", RunnerVersion: "1.0.0",
		Role: domain.RoleTest, ImageRef: "img:1", Profile: "k8s-npu",
		InputRef: "input/" + artifactpath.RunnerSegment("acc") + "/", OnFailure: domain.OnFailureContinue,
		TimeoutSeconds: 600, Status: string(domain.RunnerPending),
	}}
	if _, _, err := st.SubmitTask(ctx, store.SubmitParams{Task: task, Runners: runners, Actor: "it"}); err != nil {
		t.Fatalf("SubmitTask: %v", err)
	}
	taskRoot := filepath.Join(srv.cfg.StorageRoot, taskID)
	// 旧布局重试 attempt=2 的 exports 文件；索引里已有对应 artifacts 行。
	const oldRel = "attempts/2/exports/3.exports.env"
	content := "AG_SERVED_URL=http://old/v1\n"
	writeAPITestArtifact(t, filepath.Join(taskRoot, filepath.FromSlash(oldRel)), content)
	att, seq := 2, 3
	if err := st.Artifacts.UpsertItems(ctx, nil, []store.Artifact{{
		TaskID: taskID, AttemptNo: &att, RunnerSeq: &seq, Path: oldRel,
		SizeBytes: int64(len(content)), Kind: "export",
	}}); err != nil {
		t.Fatalf("UpsertItems(old export): %v", err)
	}
	rec := srv.do(t, http.MethodGet, "/api/v1/tasks/"+taskID+"/artifacts", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("Task 级 artifacts 应 200: %d %s", rec.Code, rec.Body.String())
	}
	body := decodeBody(t, rec)
	items, _ := body["items"].([]any)
	paths := artifactPaths(body)
	if len(paths) != 1 || !paths[oldRel] {
		t.Fatalf("应只有旧布局 export 一条，实际 paths=%v body=%v", paths, body)
	}
	if len(items) != len(paths) {
		t.Fatalf("Task 级 artifacts 重复追加旧布局 exports：items=%d unique=%d body=%v", len(items), len(paths), body)
	}
	if byKind, _ := body["by_kind"].(map[string]any); byKind != nil {
		exports, _ := byKind["export"].([]any)
		if len(exports) != 1 {
			t.Fatalf("by_kind.export 应只有 1 条，实际 %d: %v", len(exports), exports)
		}
	}
	if got, _ := body["total_size_bytes"].(float64); int64(got) != int64(len(content)) {
		t.Fatalf("total_size_bytes=%v，应为文件大小 %d（双计会翻倍）", body["total_size_bytes"], len(content))
	}
}

func ptrToInt(i int) *int { return &i }

// artifactPaths 从 ArtifactList 响应体提取 path 集合（顺带检查不重复）。
func artifactPaths(body map[string]any) map[string]bool {
	out := map[string]bool{}
	items, _ := body["items"].([]any)
	for _, it := range items {
		m, _ := it.(map[string]any)
		if m == nil {
			continue
		}
		p, _ := m["path"].(string)
		if p != "" {
			out[p] = true
		}
	}
	return out
}
