package executor

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	"github.com/ucm-system/testplane/server/internal/ports"
)

func TestK8sLogErrorTextDetectsWholeErrorResponses(t *testing.T) {
	// #363：kubelet/containerd 把错误当响应体返回的各种已知形态。
	bad := []string{
		"unable to retrieve container logs for containerd://" + strings.Repeat("a", 64),
		"unable to retrieve container logs for containerd://abc\n",
		"unable to retrieve container logs",
		"unable to retrieve container logs for docker://deadbeef",
		"unable to retrieve logs for pod x",
		`Error from server (NotFound): pods "argus-x" not found`,
		`error from server (Forbidden): pods/log is forbidden`,
		`container "runner" in pod "argus-x" is waiting to start: ContainerCreating`,
	}
	for _, s := range bad {
		if !K8sLogErrorText(s) {
			t.Errorf("应识别为 K8s 错误文本：%q", s)
		}
	}

	good := []string{
		"",
		"\n\n",
		"step 1 deploying\nstep 2 ready\n",
		// 有别的行/前缀时不是"整段错误响应"，不能误伤真实日志。
		"heading\nError from server (NotFound): pods \"x\" not found\n",
		"INFO unable to retrieve container logs for containerd://abc\n",
		"2026-12-16T00:00:00Z unable to retrieve container logs for containerd://abc\n",
		`2026-12-16T00:00:00Z Error from server (NotFound): pods "x" not found`,
		strings.Repeat("A", MaxK8sLogErrorBytes+1),
	}
	for _, s := range good {
		if K8sLogErrorText(s) {
			t.Errorf("真实日志被误判为 K8s 错误文本：%q", s)
		}
	}
}

func TestGuardLogStreamRejectsErrorResponseNotPassThrough(t *testing.T) {
	const errText = "unable to retrieve container logs for containerd://" + "0123456789abcdef"

	// 终态整段嗅探：错误响应被拒绝（返回 *K8sLogError），普通日志原样通过。
	rc := guardLogStream(io.NopCloser(strings.NewReader(errText)), true)
	_, err := io.ReadAll(rc)
	var kerr *K8sLogError
	if !errors.As(err, &kerr) || !errors.Is(err, ErrK8sLogResponse) {
		t.Fatalf("应返回 *K8sLogError，得到 %T %v", err, err)
	}
	if kerr.Text != errText {
		t.Fatalf("log_error 原文 = %q，want %q", kerr.Text, errText)
	}
	_ = rc.Close()

	const realLog = "line-1\nline-2\n"
	rc = guardLogStream(io.NopCloser(strings.NewReader(realLog)), true)
	got, err := io.ReadAll(rc)
	if err != nil {
		t.Fatalf("真实日志不应被拒绝: %v", err)
	}
	if string(got) != realLog {
		t.Fatalf("真实日志 = %q，want %q", got, realLog)
	}

	// 长日志（超过嗅探上限）原样通过，不被当作短错误响应。
	long := strings.Repeat("A", MaxK8sLogErrorBytes+100)
	rc = guardLogStream(io.NopCloser(strings.NewReader(long)), true)
	got, err = io.ReadAll(rc)
	if err != nil || string(got) != long {
		t.Fatalf("长日志被改写了: err=%v len=%d", err, len(got))
	}

	// 实时流（首行嗅探）：带换行的错误响应首行也被拒绝；带时间戳的真实行照常放行。
	rc = guardLogStream(io.NopCloser(strings.NewReader(errText+"\n")), false)
	if _, err := io.ReadAll(rc); !errors.Is(err, ErrK8sLogResponse) {
		t.Fatalf("实时流首行错误文本应被拒绝，得到 %v", err)
	}
	timestamped := "2026-12-16T00:00:00Z unable to retrieve container logs for containerd://abc\n"
	rc = guardLogStream(io.NopCloser(strings.NewReader(timestamped)), false)
	got, err = io.ReadAll(rc)
	if err != nil || string(got) != timestamped {
		t.Fatalf("带时间戳的真实日志被改写: err=%v data=%q", err, got)
	}
}

// Executor.Logs 必须把 kubelet HTTP 200 响应体里的 containerd 错误文本识别出来
// （client-go 对 200 不报错，原实现会把这句文本当正常流交给落盘方）。
func TestExecutorLogsRejectsContainerdErrorBody(t *testing.T) {
	const errText = "unable to retrieve container logs for containerd://" + "0123456789abcdef"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/pods/pod-x/log") {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, errText)
	}))
	defer srv.Close()

	cs, err := kubernetes.NewForConfig(&rest.Config{Host: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	ex := NewWithNamespace(cs, "argus", Options{})

	rc, err := ex.Logs(context.Background(), ports.JobHandle{Namespace: "argus", JobName: "job-x", PodName: "pod-x"})
	if err != nil {
		t.Fatalf("Logs: %v", err)
	}
	defer rc.Close()
	got, err := io.ReadAll(rc)
	if !errors.Is(err, ErrK8sLogResponse) {
		t.Fatalf("Executor.Logs 应拒绝 containerd 错误响应，得到 data=%q err=%v", got, err)
	}
	if len(got) != 0 || strings.Contains(string(got), "unable to retrieve") {
		t.Fatalf("错误文本不应作为日志返回: %q", got)
	}
	var kerr *K8sLogError
	if !errors.As(err, &kerr) || kerr.Text != errText {
		t.Fatalf("log_error 原文 = %+v", err)
	}

	// 同一个 Executor.StreamLogs（部署 Pod 采集）同样不能把错误文本当正文。
	rc2, err := ex.StreamLogs(context.Background(), "argus", "pod-x", "runner", ports.LogStreamOptions{Follow: true, Timestamps: true})
	if err != nil {
		t.Fatalf("StreamLogs: %v", err)
	}
	defer rc2.Close()
	if got2, err2 := io.ReadAll(rc2); !errors.Is(err2, ErrK8sLogResponse) || len(got2) != 0 {
		t.Fatalf("StreamLogs 应拒绝错误响应，得到 data=%q err=%v", got2, err2)
	}
}
