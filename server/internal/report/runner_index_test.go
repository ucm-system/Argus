package report

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/store"
)

func writeTestArtifact(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o640); err != nil {
		t.Fatal(err)
	}
}

// 新可读布局：只收该 Runner 的 runners/<segment>/、input/<segment>/、exports/<segment>.exports.env，
// 跳过实时进度侧通道，不把别的 Runner 目录带进该 Runner 的索引行。
func TestCollectRunnerArtifactsNewLayout(t *testing.T) {
	tmp := t.TempDir()
	taskID := "t-20261217-ABCD"
	taskRoot := filepath.Join(tmp, taskID)
	rr := store.RunnerRun{
		TaskID: taskID, AttemptNo: 1, Seq: 2, Name: "precheck",
		InputRef: "input/" + artifactpath.RunnerSegment("precheck") + "/",
	}
	exportRef := artifactpath.ExportRef(rr.Name)
	rr.ExportsRef = &exportRef
	runnerDir := filepath.Join(taskRoot, filepath.FromSlash(artifactpath.RunnerDir(rr.Name)))
	inputDir := filepath.Join(taskRoot, filepath.FromSlash(artifactpath.InputDir(rr.Name)))
	writeTestArtifact(t, filepath.Join(runnerDir, "result.json"), `{"metrics":{}}`)
	writeTestArtifact(t, filepath.Join(runnerDir, "logs", "stdout.log"), "ok\n")
	writeTestArtifact(t, filepath.Join(runnerDir, "raw", "out.dat"), "raw")
	writeTestArtifact(t, filepath.Join(runnerDir, "raw", ".argus-progress.json"), `{"progress":1}`)
	writeTestArtifact(t, filepath.Join(inputDir, "params.jsonl"), "{}\n")
	writeTestArtifact(t, filepath.Join(taskRoot, filepath.FromSlash(exportRef)), "AG_DEPLOY_REF=x\n")
	// 别的 Runner 的目录在同一个 Task 下，不能混进本 Runner 的索引。
	other := filepath.Join(taskRoot, filepath.FromSlash(artifactpath.RunnerDir("aisbench-acc")))
	writeTestArtifact(t, filepath.Join(other, "result.json"), `{"other":true}`)

	dirs, gotExport := runnerArtifactPaths(taskRoot, &rr)
	if gotExport != exportRef {
		t.Fatalf("exportRef = %q, want %q", gotExport, exportRef)
	}
	rows := collectRunnerArtifacts(taskRoot, taskID, dirs, gotExport, rr)
	if len(rows) != 5 {
		t.Fatalf("rows = %d, want 5: %+v", len(rows), rows)
	}
	byPath := map[string]store.Artifact{}
	for _, r := range rows {
		if _, dup := byPath[r.Path]; dup {
			t.Fatalf("重复产物行: %s", r.Path)
		}
		byPath[r.Path] = r
		if r.TaskID != taskID || r.AttemptNo == nil || *r.AttemptNo != 1 ||
			r.RunnerSeq == nil || *r.RunnerSeq != 2 {
			t.Fatalf("归属错误: %+v", r)
		}
		if filepath.Base(r.Path) == ".argus-progress.json" {
			t.Fatalf("进度侧通道不应进产物索引: %+v", r)
		}
	}
	wantKinds := map[string]string{
		"runners/" + artifactpath.RunnerSegment(rr.Name) + "/result.json":     "result",
		"runners/" + artifactpath.RunnerSegment(rr.Name) + "/logs/stdout.log": "log",
		"runners/" + artifactpath.RunnerSegment(rr.Name) + "/raw/out.dat":     "raw",
		"input/" + artifactpath.RunnerSegment(rr.Name) + "/params.jsonl":      "other",
		"exports/" + artifactpath.RunnerSegment(rr.Name) + ".exports.env":     "export",
	}
	for path, kind := range wantKinds {
		r, ok := byPath[path]
		if !ok {
			t.Errorf("缺少产物 %s；实际 %v", path, keysOf(byPath))
			continue
		}
		if r.Kind != kind {
			t.Errorf("%s kind = %q, want %q", path, r.Kind, kind)
		}
	}
}

// 旧布局（attempt>=2 或 input_ref 仍指向 attempts/）：只扫 attempts/<n>/runners/<seq>、
// attempts/<n>/input/<seq> 与 attempts/<n>/exports/<seq>.exports.env。
func TestCollectRunnerArtifactsLegacyLayout(t *testing.T) {
	tmp := t.TempDir()
	taskID := "t-20261217-EFGH"
	taskRoot := filepath.Join(tmp, taskID)
	rr := store.RunnerRun{
		TaskID: taskID, AttemptNo: 2, Seq: 3, Name: "legacy",
		InputRef: "attempts/2/input/3/",
	}
	exportRef := "attempts/2/exports/3.exports.env"
	rr.ExportsRef = &exportRef
	base := filepath.Join(taskRoot, "attempts", "2")
	writeTestArtifact(t, filepath.Join(base, "runners", "3", "result.json"), `{}`)
	writeTestArtifact(t, filepath.Join(base, "runners", "3", "raw", "x.bin"), "x")
	writeTestArtifact(t, filepath.Join(base, "runners", "3", ".argus-progress.json"), `{}`)
	writeTestArtifact(t, filepath.Join(base, "input", "3", "params.jsonl"), "{}\n")
	writeTestArtifact(t, filepath.Join(taskRoot, filepath.FromSlash(exportRef)), "K=V\n")
	// 新布局目录不属于这个旧布局执行记录。
	writeTestArtifact(t, filepath.Join(taskRoot, filepath.FromSlash(artifactpath.RunnerDir(rr.Name)), "result.json"), `{}`)

	dirs, gotExport := runnerArtifactPaths(taskRoot, &rr)
	rows := collectRunnerArtifacts(taskRoot, taskID, dirs, gotExport, rr)
	if len(rows) != 4 {
		t.Fatalf("rows = %d, want 4: %+v", len(rows), rows)
	}
	want := map[string]bool{
		"attempts/2/runners/3/result.json": true,
		"attempts/2/runners/3/raw/x.bin":   true,
		"attempts/2/input/3/params.jsonl":  true,
		"attempts/2/exports/3.exports.env": true,
	}
	for _, r := range rows {
		if !want[r.Path] {
			t.Errorf("非预期产物 %q", r.Path)
		}
		if r.AttemptNo == nil || *r.AttemptNo != 2 || r.RunnerSeq == nil || *r.RunnerSeq != 3 {
			t.Errorf("归属错误: %+v", r)
		}
	}
}

func keysOf(m map[string]store.Artifact) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
