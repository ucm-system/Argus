package api

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/ucm-system/testplane/server/internal/config"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

const testContainerdLogError = "unable to retrieve container logs for containerd://0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n"

func runnerLogsDirForTest(t *testing.T, root string, rr *store.RunnerRun) string {
	t.Helper()
	dir := filepath.Join(root, rr.TaskID, "attempts", strconv.Itoa(rr.AttemptNo), "runners", strconv.Itoa(rr.Seq), "logs")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

func writeRunnerLogForTest(t *testing.T, dir, name, body string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func serveRunnerLogsForTest(t *testing.T, srv *Server, rr *store.RunnerRun, stream string) *httptest.ResponseRecorder {
	t.Helper()
	target := "/api/v1/tasks/" + rr.TaskID + "/runners/" + strconv.Itoa(rr.Seq) + "/logs"
	if stream != "" {
		target += "?stream=" + stream
	}
	req := httptest.NewRequest(http.MethodGet, target, nil)
	rec := httptest.NewRecorder()
	srv.serveRunnerLogs(rec, req, rr)
	return rec
}

// #363：stdout.log 整段是 containerd 错误文本时，日志 API 必须回退同目录真实的
// deploy.log，不能把那句错误回给 UI。
func TestRunnerLogsFallbackWhenStdoutIsContainerdError(t *testing.T) {
	root := t.TempDir()
	srv := &Server{cfg: &config.Config{StorageRoot: root}}
	rr := &store.RunnerRun{TaskID: "t-20261216-AAAA", AttemptNo: 2, Seq: 1, Name: "genet-deploy", Role: domain.RoleDeploy}
	dir := runnerLogsDirForTest(t, root, rr)

	writeRunnerLogForTest(t, dir, "stdout.log", testContainerdLogError)
	const realLog = "=== deploy start ===\nrelease arg-x\n=== deploy canceled ===\n"
	writeRunnerLogForTest(t, dir, "deploy.log", realLog)

	rec := serveRunnerLogsForTest(t, srv, rr, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body=%s", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != realLog {
		t.Fatalf("应回退返回真实 deploy.log，得到 %q", got)
	}
	if strings.Contains(rec.Body.String(), "unable to retrieve container logs") {
		t.Fatalf("containerd 错误文本不得返回 UI: %q", rec.Body.String())
	}
	if got := rec.Header().Get("X-Log-Offset"); got != strconv.Itoa(len(realLog)) {
		t.Fatalf("X-Log-Offset = %q, want %d", got, len(realLog))
	}
}

// 非 deploy runner（test/pre_check/clean）保持原有回退：stdout.log 缺失或为空时
// 回退全部可读 runner 自身 *.log（按文件名排序）；内容为 K8s 错误文本的文件跳过。
func TestRunnerLogsFallbackOrderAndFiltering(t *testing.T) {
	root := t.TempDir()
	srv := &Server{cfg: &config.Config{StorageRoot: root}}
	rr := &store.RunnerRun{
		TaskID: "t-20261216-AAAB", AttemptNo: 2, Seq: 1,
		Name: "accuracy", RunnerName: "aisbench-acc", Role: domain.RoleTest,
	}
	dir := runnerLogsDirForTest(t, root, rr)

	writeRunnerLogForTest(t, dir, "acc.log", "acc-line\n")
	writeRunnerLogForTest(t, dir, "a-other.log", "a-line\n")
	writeRunnerLogForTest(t, dir, "b-error.log", testContainerdLogError)
	writeRunnerLogForTest(t, dir, "stderr.log", "stderr-line\n")

	// stdout.log 为空：按文件名排序拼接可读的 runner 日志，错误文本不参与拼接。
	writeRunnerLogForTest(t, dir, "stdout.log", "")
	rec := serveRunnerLogsForTest(t, srv, rr, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body=%s", rec.Code, rec.Body.String())
	}
	want := "a-line\nacc-line\n"
	if got := rec.Body.String(); got != want {
		t.Fatalf("回退内容/顺序 = %q, want %q", got, want)
	}
	if strings.Contains(rec.Body.String(), "unable to retrieve container logs") {
		t.Fatalf("错误文本文件不得被拼接进日志: %q", rec.Body.String())
	}

	// stdout.log 缺失：同样回退。
	if err := os.Remove(filepath.Join(dir, "stdout.log")); err != nil {
		t.Fatal(err)
	}
	rec = serveRunnerLogsForTest(t, srv, rr, "")
	if rec.Code != http.StatusOK || rec.Body.String() != want {
		t.Fatalf("stdout.log 缺失时应回退: status=%d body=%q", rec.Code, rec.Body.String())
	}
}

// 真实有效的 stdout.log 仍优先（保持既有语义，不被 deploy.log 抢走）。
func TestRunnerLogsValidStdoutStillPreferred(t *testing.T) {
	root := t.TempDir()
	srv := &Server{cfg: &config.Config{StorageRoot: root}}
	rr := &store.RunnerRun{TaskID: "t-20261216-AAAC", AttemptNo: 2, Seq: 1, Name: "genet-deploy", Role: domain.RoleDeploy}
	dir := runnerLogsDirForTest(t, root, rr)
	writeRunnerLogForTest(t, dir, "stdout.log", "runner stdout line\n")
	writeRunnerLogForTest(t, dir, "deploy.log", "deploy timeline\n")

	rec := serveRunnerLogsForTest(t, srv, rr, "")
	if rec.Code != http.StatusOK || rec.Body.String() != "runner stdout line\n" {
		t.Fatalf("有效 stdout.log 应优先: status=%d body=%q", rec.Code, rec.Body.String())
	}
}

// 目录里只有 K8s/containerd 错误文本时：不得返回任何错误正文（404 log_not_ready 可接受）。
func TestRunnerLogsNeverReturnsContainerdErrorText(t *testing.T) {
	root := t.TempDir()
	srv := &Server{cfg: &config.Config{StorageRoot: root}}
	rr := &store.RunnerRun{TaskID: "t-20261216-AAAD", AttemptNo: 2, Seq: 1, Name: "genet-deploy", Role: domain.RoleDeploy}
	dir := runnerLogsDirForTest(t, root, rr)
	for _, name := range []string{"stdout.log", "deploy.log", "stderr.log", "other.log"} {
		writeRunnerLogForTest(t, dir, name, testContainerdLogError)
	}
	writeRunnerLogForTest(t, dir, "stdout2.log", `Error from server (NotFound): pods "argus-x" not found`)
	// #374：同目录的服务 Pod 日志即使有真实内容，也不是 deploy runner 的 stdout。
	writeRunnerLogForTest(t, dir, "-a-pod.log", "service pod line\n")
	writeRunnerLogForTest(t, dir, "prod-0.log", "service pod line 2\n")

	for _, stream := range []string{"", "stderr"} {
		rec := serveRunnerLogsForTest(t, srv, rr, stream)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("stream=%q: 只有错误文本时应 404，得到 %d body=%s", stream, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "unable to retrieve container logs") ||
			strings.Contains(rec.Body.String(), "Error from server (NotFound)") {
			t.Fatalf("stream=%q: 错误文本不得返回 UI: %s", stream, rec.Body.String())
		}
	}
}
