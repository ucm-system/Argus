package api

import (
	"fmt"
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
	"github.com/ucm-system/testplane/server/internal/taskfs"
)

// taskFSForLogTest 打开该 Runner 所属 Task 目录的安全访问句柄（日志读取全部经 taskfs）。
func taskFSForLogTest(t *testing.T, root string, rr *store.RunnerRun) *taskfs.FS {
	t.Helper()
	tfs, err := taskfs.Open(root, rr.TaskID)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tfs.Close() })
	return tfs
}

func appendRunnerLogForTest(t *testing.T, dir, name, body string) {
	t.Helper()
	f, err := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(body); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

func serveRunnerLogsRangeForTest(
	t *testing.T, srv *Server, rr *store.RunnerRun, stream string, offset, limit int64,
) *httptest.ResponseRecorder {
	t.Helper()
	target := "/api/v1/tasks/" + rr.TaskID + "/runners/" + strconv.Itoa(rr.Seq) + "/logs" +
		"?offset=" + strconv.FormatInt(offset, 10) + "&limit=" + strconv.FormatInt(limit, 10)
	if stream != "" {
		target += "&stream=" + stream
	}
	req := httptest.NewRequest(http.MethodGet, target, nil)
	rec := httptest.NewRecorder()
	srv.serveRunnerLogs(rec, req, rr)
	return rec
}

func deployRunnerRunForLogTest(taskID, status string) *store.RunnerRun {
	return &store.RunnerRun{
		TaskID: taskID, AttemptNo: 2, Seq: 1,
		Name: "genet-deploy", RunnerName: "genet-deploy", Role: domain.RoleDeploy,
		Status: status,
	}
}

// #374：deploy runner 的 stdout 回退只能选自己的 deploy.log，不能把同目录的服务
// Pod 日志（<pod>.log / <pod>.<container>.log / 滚段）拼进 Runner 日志。
func TestRunnerLogsPickDeployOnlyOwnLog(t *testing.T) {
	root := t.TempDir()
	rr := deployRunnerRunForLogTest("t-20261216-PICK", string(domain.RunnerRunning))
	dir := runnerLogsDirForTest(t, root, rr)
	tfs := taskFSForLogTest(t, root, rr)

	// 故意同时覆盖排在 deploy.log 之前、之后以及多容器/滚段的 Pod 日志名。
	for _, name := range []string{
		"-a-pod.log", "a-pod.log", "arg-svc.log", "arg-svc.worker.log",
		"arg-svc.1.log", "arg-svc.worker.2.log", "prod-0.log", "prod-0.worker.log",
	} {
		writeRunnerLogForTest(t, dir, name, "service pod line\n")
	}
	const deployLog = "deploy timeline\n"
	writeRunnerLogForTest(t, dir, "deploy.log", deployLog)

	assertOnly := func(t *testing.T, want string) {
		t.Helper()
		got := pickLogFiles(tfs, dir, "stdout", rr)
		if want == "" {
			if len(got) != 0 {
				t.Fatalf("pickLogFiles = %v, want none（不得回退 Pod 日志）", got)
			}
			return
		}
		if len(got) != 1 || filepath.Base(got[0]) != want {
			t.Fatalf("pickLogFiles = %v, want only %s", got, want)
		}
	}

	// stdout.log 缺失：只用 deploy.log。
	assertOnly(t, "deploy.log")
	// stdout.log 为空：只用 deploy.log。
	writeRunnerLogForTest(t, dir, "stdout.log", "")
	assertOnly(t, "deploy.log")
	// stdout.log 整段是 containerd 错误文本（#363）：仍只回退 deploy.log。
	writeRunnerLogForTest(t, dir, "stdout.log", testContainerdLogError)
	assertOnly(t, "deploy.log")
	// 真实 stdout.log 仍然优先。
	writeRunnerLogForTest(t, dir, "stdout.log", "runner stdout line\n")
	assertOnly(t, "stdout.log")

	// deploy.log 为空或整段错误文本时，不得退而拼接 Pod 日志。
	writeRunnerLogForTest(t, dir, "stdout.log", testContainerdLogError)
	writeRunnerLogForTest(t, dir, "deploy.log", "")
	assertOnly(t, "")
	writeRunnerLogForTest(t, dir, "deploy.log", testContainerdLogError)
	assertOnly(t, "")
	// deploy.log 缺失同理。
	if err := os.Remove(filepath.Join(dir, "deploy.log")); err != nil {
		t.Fatal(err)
	}
	assertOnly(t, "")

	// stderr 只认 stderr.log，与 stdout/deploy/Pod 日志无关。
	if got := pickLogFiles(tfs, dir, "stderr", rr); len(got) != 0 {
		t.Fatalf("stderr 缺失时 pickLogFiles = %v, want none", got)
	}
	writeRunnerLogForTest(t, dir, "stderr.log", "runner stderr line\n")
	if got := pickLogFiles(tfs, dir, "stderr", rr); len(got) != 1 || filepath.Base(got[0]) != "stderr.log" {
		t.Fatalf("stderr pickLogFiles = %v, want only stderr.log", got)
	}
}

// #374 + #363：运行中的 deploy runner 在 stdout 缺失/为空/整段 containerd 错误时，
// GET runner logs 只返回 deploy.log，不混入服务 Pod 日志。
func TestRunnerLogsDeployReadsOnlyDeployLogWhenStdoutUnavailable(t *testing.T) {
	root := t.TempDir()
	srv := &Server{cfg: &config.Config{StorageRoot: root}}
	rr := deployRunnerRunForLogTest("t-20261216-FALL", string(domain.RunnerRunning))
	dir := runnerLogsDirForTest(t, root, rr)

	writeRunnerLogForTest(t, dir, "-a-pod.log", strings.Repeat("service pod a line\n", 100))
	writeRunnerLogForTest(t, dir, "arg-svc.worker.log", strings.Repeat("service pod worker line\n", 100))
	writeRunnerLogForTest(t, dir, "prod-0.log", strings.Repeat("service pod prod line\n", 100))
	const realLog = "=== deploy start ===\nrelease arg-x\n=== deploy done ===\n"
	writeRunnerLogForTest(t, dir, "deploy.log", realLog)

	for _, tc := range []struct {
		name         string
		stdout       string
		removeStdout bool
	}{
		{"stdout 缺失", "", true},
		{"stdout 为空", "", false},
		{"stdout 为 containerd 错误文本", testContainerdLogError, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stdoutPath := filepath.Join(dir, "stdout.log")
			if tc.removeStdout {
				if err := os.Remove(stdoutPath); err != nil && !os.IsNotExist(err) {
					t.Fatal(err)
				}
			} else {
				writeRunnerLogForTest(t, dir, "stdout.log", tc.stdout)
			}

			rec := serveRunnerLogsForTest(t, srv, rr, "")
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200, body=%s", rec.Code, rec.Body.String())
			}
			if got := rec.Body.String(); got != realLog {
				t.Fatalf("只应返回 deploy.log，得到 %q", got)
			}
			if strings.Contains(rec.Body.String(), "service pod") ||
				strings.Contains(rec.Body.String(), "unable to retrieve container logs") {
				t.Fatalf("不得混入 Pod 日志或错误文本: %q", rec.Body.String())
			}
			if got := rec.Header().Get("X-Log-Offset"); got != strconv.Itoa(len(realLog)) {
				t.Fatalf("X-Log-Offset = %q, want %d", got, len(realLog))
			}
		})
	}
}

// #374：运行中的 deploy runner 读 deploy.log 时，同目录的服务 Pod 日志（含按文件名
// 排在 deploy.log 之前、之后以及多容器/滚段）持续增长，多次按 X-Log-Offset 续读
// 必须只看到 deploy.log，offset 连续、无重复、无截断。
func TestRunnerLogsDeployCursorStableWhilePodLogsGrow(t *testing.T) {
	root := t.TempDir()
	srv := &Server{cfg: &config.Config{StorageRoot: root}}
	rr := deployRunnerRunForLogTest("t-20261216-GROW", string(domain.RunnerRunning))
	dir := runnerLogsDirForTest(t, root, rr)

	// "-a-pod.log"/"a-pod.log"/"arg-svc.*" 排在 deploy.log 前，"prod-0.log" 排在其后。
	podLogs := []string{
		"-a-pod.log", "a-pod.log", "arg-svc.log", "arg-svc.worker.log",
		"arg-svc.1.log", "prod-0.log", "prod-0.worker.log",
	}
	for i, name := range podLogs {
		writeRunnerLogForTest(t, dir, name,
			strings.Repeat(fmt.Sprintf("pod-log-%d-initial\n", i), 20))
	}

	chunks := []string{
		"deploy-line-000\n",
		"deploy-line-001\n",
		"deploy-line-002\n",
		"deploy-line-003\n",
	}
	var want strings.Builder
	var got strings.Builder
	const limit = int64(7) // 小于行宽，强制跨越多次 offset 续读
	var offset int64
	growPodLogs := func(round int) {
		for i, name := range podLogs {
			appendRunnerLogForTest(t, dir, name,
				strings.Repeat(fmt.Sprintf("pod-log-%d-growth-%d\n", i, round), 30))
		}
	}

	for round, chunk := range chunks {
		if round == 0 {
			writeRunnerLogForTest(t, dir, "deploy.log", chunk)
		} else {
			// 先让服务 Pod 日志增长，再追加 deploy.log：按旧实现把同目录 *.log 按
			// 绝对字节 offset 拼接时，后续续读会错位到 Pod 日志或回读 deploy.log。
			growPodLogs(round)
			appendRunnerLogForTest(t, dir, "deploy.log", chunk)
		}
		want.WriteString(chunk)
		stageEnd := int64(want.Len())
		for offset < stageEnd {
			rec := serveRunnerLogsRangeForTest(t, srv, rr, "", offset, limit)
			if rec.Code != http.StatusOK {
				t.Fatalf("round=%d offset=%d: status=%d body=%s", round, offset, rec.Code, rec.Body.String())
			}
			body := rec.Body.String()
			if body == "" {
				t.Fatalf("round=%d offset=%d: 应读到 deploy.log 的后续字节，却返回空", round, offset)
			}
			if strings.Contains(body, "pod-log") {
				t.Fatalf("round=%d offset=%d: 混入服务 Pod 日志: %q", round, offset, body)
			}
			to := offset + int64(len(body))
			if to > stageEnd {
				t.Fatalf("round=%d offset=%d: 读到 %d 字节，越过当前 deploy.log 末尾 %d（Pod 日志被拼进同一流）: %q",
					round, offset, to, stageEnd, body)
			}
			if body != want.String()[offset:to] {
				t.Fatalf("round=%d offset=%d: 内容错位（重复/截断），得到 %q，want %q",
					round, offset, body, want.String()[offset:to])
			}
			next, err := strconv.ParseInt(rec.Header().Get("X-Log-Offset"), 10, 64)
			if err != nil {
				t.Fatalf("round=%d offset=%d: X-Log-Offset 非法: %v", round, offset, err)
			}
			if next != to {
				t.Fatalf("round=%d offset=%d: X-Log-Offset=%d, want %d（游标必须连续）", round, offset, next, to)
			}
			got.WriteString(body)
			offset = next
		}
	}
	if got.String() != want.String() {
		t.Fatalf("累计读取 = %q, want %q（不得重复/截断/混入 Pod 日志）", got.String(), want.String())
	}
	if offset != int64(want.Len()) {
		t.Fatalf("最终 offset = %d, want %d", offset, want.Len())
	}
	if raw, err := os.ReadFile(filepath.Join(dir, "deploy.log")); err != nil || string(raw) != want.String() {
		t.Fatalf("deploy.log 落盘内容 = %q err=%v, want %q", string(raw), err, want.String())
	}

	// 读到末尾后 Pod 日志继续增长，再读仍是空且 offset 不变（幂等，不会被 Pod 日志推动）。
	growPodLogs(len(chunks))
	rec := serveRunnerLogsRangeForTest(t, srv, rr, "", offset, limit)
	if rec.Code != http.StatusOK {
		t.Fatalf("末尾再读 status = %d, body=%s", rec.Code, rec.Body.String())
	}
	if rec.Body.Len() != 0 {
		t.Fatalf("deploy.log 无新增时不应读到内容（不得混入 Pod 日志）: %q", rec.Body.String())
	}
	if gotOff := rec.Header().Get("X-Log-Offset"); gotOff != strconv.FormatInt(offset, 10) {
		t.Fatalf("末尾再读 X-Log-Offset = %q, want %d（Pod 日志增长不得使游标前移）", gotOff, offset)
	}
}

// #370 + #374：deploy runner 自己的日志缺失/为空/整段错误文本时，即使同目录的
// 服务 Pod 日志真实可读，也绝不能回退返回它们。运行中保持 log_not_ready（可重试），
// 终态返回 stream_absent（不可重试）；stderr 只认 stderr.log。
func TestRunnerLogsDeployMissingOwnLogNeverFallsBackToPodLogs(t *testing.T) {
	for _, tc := range []struct {
		name     string
		status   string
		terminal bool
	}{
		{"running", string(domain.RunnerRunning), false},
		{"succeeded", string(domain.RunnerSucceeded), true},
		{"failed", string(domain.RunnerFailed), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			srv := &Server{cfg: &config.Config{StorageRoot: root}}
			rr := deployRunnerRunForLogTest("t-20261216-NOOWN", tc.status)
			dir := runnerLogsDirForTest(t, root, rr)

			// 服务 Pod 日志有真实、可读、持续增长的内容——绝不能回退给 Runner 日志端点。
			writeRunnerLogForTest(t, dir, "-a-pod.log", strings.Repeat("service pod a line\n", 50))
			writeRunnerLogForTest(t, dir, "prod-0.log", strings.Repeat("service pod prod line\n", 50))
			writeRunnerLogForTest(t, dir, "arg-svc.worker.log", strings.Repeat("service pod worker line\n", 50))

			assertAbsent := func(t *testing.T, label string) {
				t.Helper()
				for _, q := range []struct{ stream, wantStream string }{
					{"", "stdout"}, {"stdout", "stdout"}, {"stderr", "stderr"},
				} {
					rec := serveRunnerLogsForTest(t, srv, rr, q.stream)
					if rec.Code != http.StatusNotFound {
						t.Fatalf("%s stream=%q: status = %d, want 404, body=%s", label, q.stream, rec.Code, rec.Body.String())
					}
					body := decodeRunnerLogsError(t, rec)
					wantReason := "log_not_ready"
					if tc.terminal {
						wantReason = "stream_absent"
					}
					if body.Retryable != !tc.terminal {
						t.Fatalf("%s stream=%q: retryable=%v, want %v: %s", label, q.stream, body.Retryable, !tc.terminal, rec.Body.String())
					}
					if body.Detail["reason"] != wantReason {
						t.Fatalf("%s stream=%q: reason=%v, want %s", label, q.stream, body.Detail["reason"], wantReason)
					}
					if body.Detail["stream"] != q.wantStream {
						t.Fatalf("%s stream=%q: detail.stream=%v, want %s", label, q.stream, body.Detail["stream"], q.wantStream)
					}
					for _, leaked := range []string{"service pod", "unable to retrieve container logs"} {
						if strings.Contains(rec.Body.String(), leaked) {
							t.Fatalf("%s stream=%q: 泄露 %q: %s", label, q.stream, leaked, rec.Body.String())
						}
					}
				}
			}

			assertAbsent(t, "只有 Pod 日志")
			writeRunnerLogForTest(t, dir, "deploy.log", "")
			assertAbsent(t, "deploy.log 为空")
			writeRunnerLogForTest(t, dir, "deploy.log", testContainerdLogError)
			assertAbsent(t, "deploy.log 为 containerd 错误文本")
			writeRunnerLogForTest(t, dir, "stdout.log", testContainerdLogError)
			assertAbsent(t, "stdout.log 与 deploy.log 均为 containerd 错误文本")
		})
	}
}

// 非 deploy runner（test/pre_check/clean）的原有回退不能破坏：它们各自把自身日志写成
// clean.log / probe.log / agentx.log，stdout.log 缺失/为空/整段错误文本时仍应回退到
// 这些可读的 runner 自身日志（#363）。服务 Pod 日志不会采集到这些角色的目录。
func TestRunnerLogsNonDeployRolesStillFallbackToOwnLogs(t *testing.T) {
	for _, tc := range []struct {
		role       string
		runnerName string
		logName    string
	}{
		{domain.RoleTest, "agentx", "agentx.log"},
		{domain.RolePreCheck, "endpoint-probe", "probe.log"},
		{domain.RoleClean, "genet-clean", "clean.log"},
	} {
		t.Run(tc.role, func(t *testing.T) {
			root := t.TempDir()
			srv := &Server{cfg: &config.Config{StorageRoot: root}}
			rr := &store.RunnerRun{
				TaskID: "t-20261216-ROLE", AttemptNo: 2, Seq: 1,
				Name: tc.runnerName, RunnerName: tc.runnerName, Role: tc.role,
				Status: string(domain.RunnerRunning),
			}
			dir := runnerLogsDirForTest(t, root, rr)
			const ownLog = "runner own log line\n"
			writeRunnerLogForTest(t, dir, tc.logName, ownLog)
			writeRunnerLogForTest(t, dir, "stdout.log", "")
			writeRunnerLogForTest(t, dir, "stderr.log", "stderr-only line\n")

			for _, stdout := range []struct {
				name         string
				body         string
				removeStdout bool
			}{
				{"stdout 缺失", "", true},
				{"stdout 为空", "", false},
				{"stdout 为 containerd 错误文本", testContainerdLogError, false},
			} {
				t.Run(stdout.name, func(t *testing.T) {
					stdoutPath := filepath.Join(dir, "stdout.log")
					if stdout.removeStdout {
						if err := os.Remove(stdoutPath); err != nil && !os.IsNotExist(err) {
							t.Fatal(err)
						}
					} else {
						writeRunnerLogForTest(t, dir, "stdout.log", stdout.body)
					}
					rec := serveRunnerLogsForTest(t, srv, rr, "")
					if rec.Code != http.StatusOK || rec.Body.String() != ownLog {
						t.Fatalf("应回退 runner 自身日志 %s: status=%d body=%q", tc.logName, rec.Code, rec.Body.String())
					}
				})
			}

			// 真实 stdout.log 仍优先。
			writeRunnerLogForTest(t, dir, "stdout.log", "runner stdout line\n")
			rec := serveRunnerLogsForTest(t, srv, rr, "")
			if rec.Code != http.StatusOK || rec.Body.String() != "runner stdout line\n" {
				t.Fatalf("有效 stdout.log 应优先: status=%d body=%q", rec.Code, rec.Body.String())
			}
		})
	}
}

// taskFSForDirTest 把 dir 本身当作 Task 目录打开安全访问句柄（纯文件系统单测用）。
func taskFSForDirTest(t *testing.T, dir string) *taskfs.FS {
	t.Helper()
	tfs, err := taskfs.Open(filepath.Dir(dir), filepath.Base(dir))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tfs.Close() })
	return tfs
}
