package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ucm-system/testplane/server/internal/config"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

func decodeRunnerLogsError(t *testing.T, rec *httptest.ResponseRecorder) errorBody {
	t.Helper()
	var body errorBody
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("错误响应不是合法 JSON: %v, body=%s", err, rec.Body.String())
	}
	return body
}

// #370：runner 已终态且请求的流不曾产出（文件不存在/为空/只有错误文本）时，
// 404 必须带不可重试的 stream_absent，而不是让 Agent 反复轮询 log_not_ready。
func TestRunnerLogsTerminalMissingStreamIsNotRetryable(t *testing.T) {
	for _, status := range []domain.RunnerStatus{
		domain.RunnerSucceeded, domain.RunnerFailed, domain.RunnerSkipped, domain.RunnerCanceled,
	} {
		for _, tc := range []struct{ query, wantStream string }{
			{"", "stdout"}, {"stdout", "stdout"}, {"stderr", "stderr"},
		} {
			t.Run(string(status)+"/"+tc.wantStream, func(t *testing.T) {
				root := t.TempDir()
				srv := &Server{cfg: &config.Config{StorageRoot: root}}
				rr := &store.RunnerRun{
					TaskID: "t-20261216-TERM", AttemptNo: 2, Seq: 3,
					Status: string(status),
				}
				runnerLogsDirForTest(t, root, rr) // 目录存在但没有任何日志文件

				rec := serveRunnerLogsForTest(t, srv, rr, tc.query)
				if rec.Code != http.StatusNotFound {
					t.Fatalf("status = %d, want 404, body=%s", rec.Code, rec.Body.String())
				}
				body := decodeRunnerLogsError(t, rec)
				if body.Code != domain.CodeNotFound {
					t.Fatalf("code = %q, want %q", body.Code, domain.CodeNotFound)
				}
				if body.Retryable {
					t.Fatalf("终态 runner 缺失日志不得可重试: %s", rec.Body.String())
				}
				if body.Message != "该流未产生日志，无需重试" {
					t.Fatalf("message = %q", body.Message)
				}
				if body.Detail["reason"] != "stream_absent" {
					t.Fatalf("reason = %v, want stream_absent", body.Detail["reason"])
				}
				if body.Detail["task_id"] != rr.TaskID ||
					body.Detail["runner_seq"] != float64(rr.Seq) ||
					body.Detail["attempt_no"] != float64(rr.AttemptNo) ||
					body.Detail["stream"] != tc.wantStream {
					t.Fatalf("detail = %v", body.Detail)
				}
			})
		}
	}
}

// 运行中/排队中（Task 未终态）的 runner 缺失日志可能只是还没 flush，
// 必须保持原有 404 + log_not_ready + retryable=true。
func TestRunnerLogsActiveMissingStreamRemainsRetryable(t *testing.T) {
	for _, status := range []string{
		"", string(domain.RunnerPending), string(domain.RunnerQueued),
		string(domain.RunnerPreparing), string(domain.RunnerRunning),
	} {
		for _, stream := range []string{"", "stderr"} {
			t.Run(status+"/"+stream, func(t *testing.T) {
				root := t.TempDir()
				srv := &Server{cfg: &config.Config{StorageRoot: root}}
				rr := &store.RunnerRun{
					TaskID: "t-20261216-ACTV", AttemptNo: 1, Seq: 1, Status: status,
				}
				runnerLogsDirForTest(t, root, rr)

				rec := serveRunnerLogsForTest(t, srv, rr, stream)
				if rec.Code != http.StatusNotFound {
					t.Fatalf("status = %d, want 404, body=%s", rec.Code, rec.Body.String())
				}
				body := decodeRunnerLogsError(t, rec)
				if !body.Retryable {
					t.Fatalf("未终态 runner 缺失日志仍应可重试: %s", rec.Body.String())
				}
				if body.Detail["reason"] != "log_not_ready" {
					t.Fatalf("reason = %v, want log_not_ready", body.Detail["reason"])
				}
				if body.Message != "日志尚未产出" {
					t.Fatalf("message = %q", body.Message)
				}
			})
		}
	}
}

// stderr 缺失时不得回退 stdout.log / deploy.log；空文件与 pure containerd 错误文本
// 同样按“缺失”处理（#363），终态 runner 返回不可重试的 stream_absent。
func TestRunnerLogsTerminalStderrNeverFallsBackToOtherStreams(t *testing.T) {
	root := t.TempDir()
	srv := &Server{cfg: &config.Config{StorageRoot: root}}
	rr := &store.RunnerRun{
		TaskID: "t-20261216-STDE", AttemptNo: 2, Seq: 1,
		Name: "genet-deploy", Role: domain.RoleDeploy,
		Status: string(domain.RunnerSucceeded),
	}
	dir := runnerLogsDirForTest(t, root, rr)
	const stdoutText = "runner stdout line\n"
	const deployText = "deploy timeline\n"
	writeRunnerLogForTest(t, dir, "stdout.log", stdoutText)
	writeRunnerLogForTest(t, dir, "deploy.log", deployText)

	assertAbsent := func(t *testing.T, label string) {
		t.Helper()
		rec := serveRunnerLogsForTest(t, srv, rr, "stderr")
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s: status = %d, want 404, body=%s", label, rec.Code, rec.Body.String())
		}
		body := decodeRunnerLogsError(t, rec)
		if body.Retryable || body.Detail["reason"] != "stream_absent" || body.Detail["stream"] != "stderr" {
			t.Fatalf("%s: 应为不可重试的 stream_absent: %s", label, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "runner stdout line") ||
			strings.Contains(rec.Body.String(), "deploy timeline") ||
			strings.Contains(rec.Body.String(), "unable to retrieve container logs") {
			t.Fatalf("%s: 不得回退/泄露其它流或错误文本: %s", label, rec.Body.String())
		}
	}

	assertAbsent(t, "stderr 文件不存在")
	writeRunnerLogForTest(t, dir, "stderr.log", "")
	assertAbsent(t, "stderr 为空")
	writeRunnerLogForTest(t, dir, "stderr.log", testContainerdLogError)
	assertAbsent(t, "stderr 为 containerd 错误文本")

	const stderrText = "runner stderr line\n"
	writeRunnerLogForTest(t, dir, "stderr.log", stderrText)
	rec := serveRunnerLogsForTest(t, srv, rr, "stderr")
	if rec.Code != http.StatusOK || rec.Body.String() != stderrText {
		t.Fatalf("真实 stderr 应返回 200: status=%d body=%q", rec.Code, rec.Body.String())
	}
	// stdout 仍优先返回真实 stdout，不受 stderr 变化影响（#363）。
	rec = serveRunnerLogsForTest(t, srv, rr, "stdout")
	if rec.Code != http.StatusOK || rec.Body.String() != stdoutText {
		t.Fatalf("真实 stdout 应优先: status=%d body=%q", rec.Code, rec.Body.String())
	}
}

// 终态 runner 的 stdout 回退逻辑（#363）不能被 #370 破坏：stdout 错误/为空时
// 仍回退 deploy.log；没有任何可用文件时才返回 stream_absent。
func TestRunnerLogsTerminalStdoutFallbackStillWorks(t *testing.T) {
	root := t.TempDir()
	srv := &Server{cfg: &config.Config{StorageRoot: root}}
	rr := &store.RunnerRun{
		TaskID: "t-20261216-FLBC", AttemptNo: 2, Seq: 1,
		Name: "genet-deploy", Role: domain.RoleDeploy,
		Status: string(domain.RunnerFailed),
	}
	dir := runnerLogsDirForTest(t, root, rr)
	writeRunnerLogForTest(t, dir, "stdout.log", testContainerdLogError)
	const deployText = "=== deploy start ===\n"
	writeRunnerLogForTest(t, dir, "deploy.log", deployText)
	writeRunnerLogForTest(t, dir, "stderr.log", "stderr-only line\n")

	rec := serveRunnerLogsForTest(t, srv, rr, "stdout")
	if rec.Code != http.StatusOK || rec.Body.String() != deployText {
		t.Fatalf("终态 runner 的 stdout 仍应回退真实 deploy.log: status=%d body=%q",
			rec.Code, rec.Body.String())
	}

	// 去掉唯一可用回退后：只剩不可用的 stdout（错误文本）与 stderr，stdout 不得借用 stderr。
	if err := os.Remove(filepath.Join(dir, "deploy.log")); err != nil {
		t.Fatal(err)
	}
	rec = serveRunnerLogsForTest(t, srv, rr, "stdout")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("无可用 stdout 日志且 runner 已终态应 404: status=%d body=%s", rec.Code, rec.Body.String())
	}
	body := decodeRunnerLogsError(t, rec)
	if body.Retryable || body.Detail["reason"] != "stream_absent" || body.Detail["stream"] != "stdout" {
		t.Fatalf("应为不可重试的 stream_absent: %s", rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "stderr-only line") ||
		strings.Contains(rec.Body.String(), "unable to retrieve container logs") {
		t.Fatalf("stdout 不得借用 stderr 或泄露错误文本: %s", rec.Body.String())
	}
}

// 终态判定：runner 自身终态即可；runner 非终态但所属 Task 已终态（不会再写）也算；
// 两者都未终态才保持可重试。
func TestRunnerLogsFinality(t *testing.T) {
	activeRunner := []string{
		"", string(domain.RunnerPending), string(domain.RunnerQueued),
		string(domain.RunnerPreparing), string(domain.RunnerRunning),
	}
	terminalRunner := []string{
		string(domain.RunnerSucceeded), string(domain.RunnerFailed),
		string(domain.RunnerSkipped), string(domain.RunnerCanceled),
	}
	activeTask := []string{
		"", string(domain.TaskQueued), string(domain.TaskRunning), string(domain.TaskCancelling),
	}
	terminalTask := []string{
		string(domain.TaskSucceeded), string(domain.TaskFailed),
		string(domain.TaskServiceUnavailable), string(domain.TaskCanceled),
	}

	for _, rs := range terminalRunner {
		for _, ts := range append(append([]string{}, activeTask...), terminalTask...) {
			rr := &store.RunnerRun{Status: rs}
			if !runnerLogsFinal(rr, ts) {
				t.Fatalf("runner=%q task=%q: 终态 runner 应判定为不再产出日志", rs, ts)
			}
		}
	}
	for _, rs := range activeRunner {
		for _, ts := range terminalTask {
			rr := &store.RunnerRun{Status: rs}
			if !runnerLogsFinal(rr, ts) {
				t.Fatalf("runner=%q task=%q: 终态 Task 下应判定为不再产出日志", rs, ts)
			}
		}
		for _, ts := range activeTask {
			rr := &store.RunnerRun{Status: rs}
			if runnerLogsFinal(rr, ts) {
				t.Fatalf("runner=%q task=%q: 运行中应保持可重试", rs, ts)
			}
		}
	}
	if runnerLogsFinal(nil, string(domain.TaskRunning)) {
		t.Fatal("nil runner 且 Task 运行中时不应判定为终态")
	}
}
