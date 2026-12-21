package orchestrator

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/executor"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/store"
)

// logCaptureExecutor 只实现日志源；captureRunnerLogs 的失败路径不会碰 Store。
type logCaptureExecutor struct {
	body  string
	err   error
	calls int
	mu    sync.Mutex
}

type liveLogCaptureExecutor struct {
	logCaptureExecutor
	pr        *io.PipeReader
	liveCalls int
	liveMu    sync.Mutex
}

func (e *liveLogCaptureExecutor) FollowLogs(context.Context, ports.JobHandle) (io.ReadCloser, error) {
	e.liveMu.Lock()
	e.liveCalls++
	e.liveMu.Unlock()
	return e.pr, nil
}

func (e *logCaptureExecutor) Submit(context.Context, ports.JobSpec) (ports.JobHandle, error) {
	return ports.JobHandle{}, errors.New("not used")
}
func (e *logCaptureExecutor) Watch(context.Context, ports.JobHandle, ports.JobObserver) error {
	return nil
}
func (e *logCaptureExecutor) Cancel(context.Context, ports.JobHandle) error { return nil }
func (e *logCaptureExecutor) Delete(context.Context, ports.JobHandle, ports.DeletePolicy) error {
	return nil
}
func (e *logCaptureExecutor) Logs(context.Context, ports.JobHandle) (io.ReadCloser, error) {
	e.mu.Lock()
	e.calls++
	e.mu.Unlock()
	if e.err != nil {
		return nil, e.err
	}
	return io.NopCloser(strings.NewReader(e.body)), nil
}

func captureTestLogsDir(t *testing.T, root string, k domain.RunnerKey) string {
	t.Helper()
	return filepath.Join(root, k.TaskID, "attempts", fmt.Sprintf("%d", k.AttemptNo), "runners", fmt.Sprintf("%d", k.Seq), "logs")
}

// #363：含 containerd 错误文本的流绝不能写成 stdout.log；已有真实日志保持不变，
// 临时文件清干净，并留下带 log_error 原文的结构化 WARN。
func TestCaptureRunnerLogsRejectsContainerdErrorText(t *testing.T) {
	const errText = "unable to retrieve container logs for containerd://" + "0123456789abcdef"
	k := domain.RunnerKey{TaskID: "t-20261216-AAAA", AttemptNo: 2, Seq: 1}

	for _, tc := range []struct {
		name          string
		existing      string // 已有 stdout.log 内容（空 = 不存在）
		wantPreserved string
	}{
		{"no existing stdout.log", "", ""},
		{"existing real stdout.log preserved", "real runner output\nline 2\n", "real runner output\nline 2\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			dir := captureTestLogsDir(t, root, k)
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			if tc.existing != "" {
				if err := os.WriteFile(filepath.Join(dir, AttemptLogFileName), []byte(tc.existing), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			var mu sync.Mutex
			var lines []string
			ex := &logCaptureExecutor{body: errText}
			s := &Scheduler{
				exec: ex,
				cfg:  Config{Namespace: "argus", StorageRoot: root},
				logf: func(format string, args ...any) {
					mu.Lock()
					defer mu.Unlock()
					lines = append(lines, fmt.Sprintf(format, args...))
				},
			}
			s.captureRunnerLogs(k, ports.JobOutcome{Handle: ports.JobHandle{JobName: "job-363"}})
			s.WaitLogCapture()

			raw, err := os.ReadFile(filepath.Join(dir, AttemptLogFileName))
			if tc.existing == "" {
				if !os.IsNotExist(err) {
					t.Fatalf("不应写出 stdout.log，得到 err=%v content=%q", err, raw)
				}
			} else if err != nil || string(raw) != tc.wantPreserved {
				t.Fatalf("已有真实 stdout.log 不应被改写：err=%v content=%q", err, raw)
			}
			if _, err := os.Stat(filepath.Join(dir, AttemptLogFileName+".tmp")); !os.IsNotExist(err) {
				t.Fatalf("临时文件未清理: %v", err)
			}

			mu.Lock()
			gotLogs := strings.Join(lines, "\n")
			mu.Unlock()
			if !strings.Contains(gotLogs, "runner_logs_rejected") || !strings.Contains(gotLogs, "log_error=") ||
				!strings.Contains(gotLogs, "unable to retrieve container logs for containerd://") {
				t.Fatalf("应有带 log_error 的结构化平台告警，得到：%q", gotLogs)
			}
		})
	}
}

// 正常日志仍照常落盘；真实日志不会被内容校验误伤。
func TestWriteRunnerLogStreamWritesRealLogs(t *testing.T) {
	dir := t.TempDir()
	const realLog = "step 1 deploying\nstep 2 ready\n"
	written, err := writeRunnerLogStream(dir, strings.NewReader(realLog))
	if err != nil || !written {
		t.Fatalf("正常日志应落盘: written=%v err=%v", written, err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, AttemptLogFileName))
	if err != nil || string(raw) != realLog {
		t.Fatalf("stdout.log = %q err=%v", raw, err)
	}
	if _, err := os.Stat(filepath.Join(dir, AttemptLogFileName+".tmp")); !os.IsNotExist(err) {
		t.Fatalf("临时文件未清理: %v", err)
	}

	// 直接调 helper 也拒绝错误响应：返回 *executor.K8sLogError，不产生 stdout.log。
	dir2 := t.TempDir()
	written, err = writeRunnerLogStream(dir2, strings.NewReader("unable to retrieve container logs for containerd://abc\n"))
	var kerr *executor.K8sLogError
	if written || !errors.As(err, &kerr) || !errors.Is(err, executor.ErrK8sLogResponse) {
		t.Fatalf("应拒绝错误文本: written=%v err=%T %v", written, err, err)
	}
	if _, serr := os.Stat(filepath.Join(dir2, AttemptLogFileName)); !os.IsNotExist(serr) {
		t.Fatalf("错误文本不应产生 stdout.log: %v", serr)
	}
}

// 取消/跳过/看门狗先落库后的晚到回调不得再采集（Pod 可能正在被删）。
func TestRunnerLogCaptureAllowedSkipsLateCanceledPaths(t *testing.T) {
	cases := []struct {
		name string
		rr   *store.RunnerRun
		want bool
	}{
		{"running", &store.RunnerRun{Status: string(domain.RunnerRunning)}, true},
		{"preparing", &store.RunnerRun{Status: string(domain.RunnerPreparing)}, true},
		{"cancel requested flag", &store.RunnerRun{Status: string(domain.RunnerRunning), CancelRequested: true}, false},
		{"already canceled", &store.RunnerRun{Status: string(domain.RunnerCanceled), CancelRequested: true}, false},
		{"manual skip", &store.RunnerRun{Status: string(domain.RunnerSkipped)}, false},
		{"watchdog already failed", &store.RunnerRun{Status: string(domain.RunnerFailed)}, false},
		{"already succeeded", &store.RunnerRun{Status: string(domain.RunnerSucceeded)}, false},
		{"nil", nil, false},
	}
	for _, tc := range cases {
		if got := runnerLogCaptureAllowed(tc.rr); got != tc.want {
			t.Errorf("%s: runnerLogCaptureAllowed = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// #417: the runtime follower must make stdout.log readable while the runner
// is still running, and terminal capture must not open a second stream or
// truncate the already-written live log.
func TestRuntimeRunnerLogFollowerWritesLiveLogAndTerminalCaptureSkipsDuplicate(t *testing.T) {
	root := t.TempDir()
	k := domain.RunnerKey{TaskID: "t-20261221-LIVE", AttemptNo: 1, Seq: 1}
	pr, pw := io.Pipe()
	ex := &liveLogCaptureExecutor{pr: pr}
	s := &Scheduler{
		exec:       ex,
		cfg:        Config{Namespace: "argus", StorageRoot: root},
		logf:       func(string, ...any) {},
		runnerLogs: make(map[string]*runnerLogFollower),
	}
	h := ports.JobHandle{JobName: "job-live"}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s.startRunnerLogFollower(ctx, k, h)
	path := filepath.Join(captureTestLogsDir(t, root, k), AttemptLogFileName)

	_, _ = pw.Write([]byte("live-line-1\n"))
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(path); err == nil && strings.Contains(string(raw), "live-line-1") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	raw, err := os.ReadFile(path)
	if err != nil || !strings.Contains(string(raw), "live-line-1") {
		t.Fatalf("运行中 stdout.log 应已包含实时日志: err=%v content=%q", err, raw)
	}
	_, _ = pw.Write([]byte("live-line-2\n"))
	_ = pw.Close()

	s.captureRunnerLogs(k, ports.JobOutcome{Handle: h})
	s.WaitLogCapture()
	raw, err = os.ReadFile(path)
	if err != nil || !strings.Contains(string(raw), "live-line-1") || !strings.Contains(string(raw), "live-line-2") {
		t.Fatalf("终态后日志应完整: err=%v content=%q", err, raw)
	}
	if ex.calls != 0 {
		t.Fatalf("实时 follower 已成功时不应再调用终态 Logs(): calls=%d", ex.calls)
	}
	ex.liveMu.Lock()
	liveCalls := ex.liveCalls
	ex.liveMu.Unlock()
	if liveCalls != 1 {
		t.Fatalf("FollowLogs calls = %d, want 1", liveCalls)
	}
}
