package api

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/config"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/orchestrator"
	"github.com/ucm-system/testplane/server/internal/store"
)

func writeBundleTestFile(t *testing.T, root, rel, body string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o770); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(body), 0o640); err != nil {
		t.Fatal(err)
	}
}

func bundleEntryMap(t *testing.T, entries []bundleEntry) map[string]bundleEntry {
	t.Helper()
	out := make(map[string]bundleEntry, len(entries))
	for _, e := range entries {
		if _, dup := out[e.Path]; dup {
			t.Fatalf("MANIFEST.files 含重复 path %q", e.Path)
		}
		out[e.Path] = e
	}
	return out
}

// issue #344：files[] 必须覆盖 events.jsonl / artifacts/index.json / 截断产物 / exports /
// runner 日志 / deploy 日志等所有实际写入 zip 的条目，并与 zip 条目集合一致；
// MANIFEST.json 自己永远是第一个条目、但不列入 files[]（避免摘要自引用）。
func TestAssembleTaskBundleManifestMatchesZip(t *testing.T) {
	root := t.TempDir()
	taskID := "t-1"
	now := time.Date(2026, 12, 16, 1, 2, 3, 0, time.UTC)
	accDir := artifactpath.RunnerSegment("acc")
	deployDir := artifactpath.RunnerSegment("service-deploy")
	missingRunner := artifactpath.RunnerSegment("missing-runner")

	writeBundleTestFile(t, root, taskID+"/report.json", `{"status":"succeeded"}`)
	writeBundleTestFile(t, root, taskID+"/report.md", "# report\n")
	resultContent := strings.Repeat("0123456789", 20) // 200 字节，超过 ResultMaxBytes=64 → 截断
	relResult := "runners/" + accDir + "/result.json"
	writeBundleTestFile(t, root, taskID+"/"+relResult, resultContent)
	relRaw := "runners/" + accDir + "/raw/data.txt"
	writeBundleTestFile(t, root, taskID+"/"+relRaw, "hello raw")
	relMissingArtifact := "runners/" + accDir + "/raw/missing.bin"
	writeBundleTestFile(t, root, taskID+"/exports/acc.exports.env", "AG_SERVED_URL=http://x\n")
	writeBundleTestFile(t, root, taskID+"/"+filepath.ToSlash(artifactpath.RunnerDir("acc"))+"/logs/"+orchestrator.AttemptLogFileName, "acc log\n")
	writeBundleTestFile(t, root, taskID+"/"+filepath.ToSlash(artifactpath.RunnerDir("service-deploy"))+"/logs/"+orchestrator.AttemptLogFileName, "deploy runner stdout\n")
	writeBundleTestFile(t, root, taskID+"/"+filepath.ToSlash(artifactpath.RunnerDir("service-deploy"))+"/logs/pod-a.log", "pod log line\n")

	runs := []store.RunnerRun{
		{TaskID: taskID, AttemptNo: 1, Seq: 1, Name: "acc", InputRef: "input/acc", Role: domain.RoleTest},
		{TaskID: taskID, AttemptNo: 1, Seq: 2, Name: "missing-runner", InputRef: "input/missing-runner", Role: domain.RoleTest},
		{TaskID: taskID, AttemptNo: 1, Seq: 3, Name: "service-deploy", InputRef: "input/service-deploy", Role: domain.RoleDeploy},
	}
	artifacts := []store.Artifact{
		{TaskID: taskID, Path: relResult, Kind: "result"},
		{TaskID: taskID, Path: relRaw, Kind: "raw"},
		{TaskID: taskID, Path: relMissingArtifact, Kind: "raw"},
		{TaskID: taskID, Path: "runners/" + accDir + "/logs/stdout.log", Kind: "log"},
		{TaskID: taskID, Path: "exports/acc.exports.env", Kind: "export"},
	}
	inputs := bundleInputs{
		Task:       &store.Task{ID: taskID, Status: string(domain.TaskSucceeded), CurrentAttempt: 1},
		Events:     []store.Event{{TaskID: taskID, Seq: 1, Type: "task.state_changed", Payload: json.RawMessage(`{"secret":"s3cr3t","ok":1}`), CreatedAt: now}},
		Artifacts:  artifacts,
		Runs:       runs,
		DeployRuns: runs,
	}
	srv := &Server{cfg: &config.Config{StorageRoot: root, ResultMaxBytes: 64}}
	files, man := srv.assembleTaskBundle(inputs, now)

	wantFiles := []string{
		"report.json", "report.md", "events.jsonl", "artifacts/index.json",
		"result/" + accDir + "/result.json",
		"artifacts/" + relRaw,
		"exports/acc.exports.env",
		"logs/runners/" + accDir + ".log",
		"logs/runners/" + deployDir + ".log",
		"logs/deploy/pod-a.log",
	}
	byPath := bundleEntryMap(t, man.Files)
	if len(man.Files) != len(wantFiles) {
		t.Fatalf("MANIFEST.files 条目数 = %d，应为 %d：%+v", len(man.Files), len(wantFiles), man.Files)
	}
	for _, p := range wantFiles {
		if _, ok := byPath[p]; !ok {
			t.Fatalf("MANIFEST.files 缺少 %q：%+v", p, man.Files)
		}
	}
	if _, ok := byPath["MANIFEST.json"]; ok {
		t.Fatal("MANIFEST.files 不应自引用 MANIFEST.json")
	}
	if man.Counts["files"] != len(man.Files) {
		t.Fatalf("counts.files = %d，应等于 files 条目数 %d", man.Counts["files"], len(man.Files))
	}
	if man.Counts["events"] != 1 || man.Counts["artifacts"] != 3 || man.Counts["runner_logs"] != 2 {
		t.Fatalf("counts = %v（events=1 artifacts=3 runner_logs=2）", man.Counts)
	}

	// 截断条目的 size/sha256 必须按实际写入的前 64 字节计算。
	sum := sha256.Sum256([]byte(resultContent[:64]))
	wantHash := hex.EncodeToString(sum[:])
	truncated := byPath["result/"+accDir+"/result.json"]
	if truncated.SizeBytes != 64 || !truncated.Truncated ||
		truncated.SHA256 == nil || *truncated.SHA256 != wantHash {
		t.Fatalf("截断产物元数据 = %+v，want size=64 truncated=true sha256=%s", truncated, wantHash)
	}
	// 未截断条目按全文哈希。
	reportSum := sha256.Sum256([]byte(`{"status":"succeeded"}`))
	if e := byPath["report.json"]; e.SizeBytes != int64(len(`{"status":"succeeded"}`)) || e.Truncated ||
		e.SHA256 == nil || *e.SHA256 != hex.EncodeToString(reportSum[:]) {
		t.Fatalf("report.json 元数据 = %+v", e)
	}

	// missing[] 保留报告/artifact/log 三类真实缺失。
	missing := map[string]string{}
	for _, m := range man.Missing {
		missing[m.Path] = m.Reason
	}
	for path, reason := range map[string]string{
		"metadata.json":                          "file_not_found",
		"artifacts/" + relMissingArtifact:        "file_not_found",
		"logs/runners/" + missingRunner + ".log": "log_not_captured",
	} {
		if missing[path] != reason {
			t.Fatalf("missing[%q] = %q，应为 %q；全部 missing = %+v", path, missing[path], reason, man.Missing)
		}
	}

	// httptest 验实际 zip：MANIFEST 第一、无重复条目、条目集合与 files[] 一致。
	rec := httptest.NewRecorder()
	srv.writeBundleArchive(rec, files, man, now)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/zip" {
		t.Fatalf("Content-Type = %q", ct)
	}
	body := rec.Body.Bytes()
	zr, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}
	if len(zr.File) == 0 || zr.File[0].Name != "MANIFEST.json" {
		t.Fatalf("zip 第一个条目应为 MANIFEST.json：%v", zr.File)
	}
	zipNames := map[string]bool{}
	var rawManifest []byte
	for i, zf := range zr.File {
		if zipNames[zf.Name] {
			t.Fatalf("zip 含重复条目 %q", zf.Name)
		}
		zipNames[zf.Name] = true
		if i == 0 {
			rc, err := zf.Open()
			if err != nil {
				t.Fatal(err)
			}
			rawManifest, err = io.ReadAll(rc)
			_ = rc.Close()
			if err != nil {
				t.Fatal(err)
			}
		}
	}
	if len(zipNames) != len(man.Files)+1 || !zipNames["MANIFEST.json"] {
		t.Fatalf("zip 条目数 = %d，files[] = %d（应恰好多 MANIFEST.json）", len(zipNames), len(man.Files))
	}
	for _, e := range man.Files {
		if !zipNames[e.Path] {
			t.Fatalf("files[] 列了 %q 但 zip 里没有", e.Path)
		}
	}
	var got bundleManifest
	if err := json.Unmarshal(rawManifest, &got); err != nil {
		t.Fatalf("解析 zip 内 MANIFEST.json: %v", err)
	}
	if got.Counts["files"] != len(got.Files) || got.Counts["files"] != man.Counts["files"] {
		t.Fatalf("zip 内 MANIFEST counts.files = %d，files = %d", got.Counts["files"], len(got.Files))
	}
	gotByPath := bundleEntryMap(t, got.Files)
	for _, e := range man.Files {
		g, ok := gotByPath[e.Path]
		if !ok || g.SizeBytes != e.SizeBytes || g.Truncated != e.Truncated ||
			g.SHA256 == nil || e.SHA256 == nil || *g.SHA256 != *e.SHA256 {
			t.Fatalf("zip 内 MANIFEST 条目 %q = %+v，内存 = %+v", e.Path, g, e)
		}
	}

	// 事件敏感键已脱敏，且 events.jsonl 是实际写入的条目。
	for _, zf := range zr.File {
		if zf.Name != "events.jsonl" {
			continue
		}
		rc, err := zf.Open()
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(raw), `"secret":"***"`) || strings.Contains(string(raw), "s3cr3t") {
			t.Fatalf("events.jsonl 未脱敏：%s", raw)
		}
	}
}

// issue #344：events / artifacts 查询失败时 missing[] 必须保留原因，且不伪造对应空条目。
func TestAssembleTaskBundleMissingEventsAndIndexOnQueryFailure(t *testing.T) {
	root := t.TempDir()
	now := time.Date(2026, 12, 16, 1, 2, 3, 0, time.UTC)
	srv := &Server{cfg: &config.Config{StorageRoot: root, ResultMaxBytes: 1024}}
	inputs := bundleInputs{
		Task:         &store.Task{ID: "t-2", Status: string(domain.TaskRunning)},
		EventsErr:    errors.New("events unavailable"),
		ArtifactsErr: errors.New("artifacts unavailable"),
	}
	files, man := srv.assembleTaskBundle(inputs, now)
	if len(files) != 0 || len(man.Files) != 0 || man.Counts["files"] != 0 {
		t.Fatalf("查询失败且无报告/产物时不应有条目：files=%d manifest.files=%d counts=%v", len(files), len(man.Files), man.Counts)
	}
	missing := map[string]string{}
	for _, m := range man.Missing {
		missing[m.Path] = m.Reason
	}
	for path, reason := range map[string]string{
		"events.jsonl":         "events_query_failed",
		"artifacts/index.json": "artifacts_query_failed",
		"report.json":          "file_not_found",
		"report.md":            "file_not_found",
		"metadata.json":        "file_not_found",
	} {
		if missing[path] != reason {
			t.Fatalf("missing[%q] = %q，应为 %q；全部 missing = %+v", path, missing[path], reason, man.Missing)
		}
	}
}
