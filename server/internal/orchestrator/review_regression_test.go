package orchestrator

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/ports"
)

// #345：service.url 必填且必须是合法 http/https URL；dry-run 与正式提交共用 Assemble。
func TestReview345ServiceURLRequiredAndValidated(t *testing.T) {
	cases := []struct {
		name string
		url  string
		code string
	}{
		{"missing", "", domain.IssueCodeRequired},
		{"blank", "   ", domain.IssueCodeRequired},
		{"no scheme", "10.0.0.10:8000/v1", domain.IssueCodeInputSyntax},
		{"bad scheme", "ftp://10.0.0.10/v1", domain.IssueCodeInputSyntax},
		{"no host", "http:///v1", domain.IssueCodeInputSyntax},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			m := baseManifest()
			m.Task.Service.URL = c.url
			_, err := testAssembler(catalogWithBuiltin()).Assemble(context.Background(), m, "t-20261216-AAAA", "dev", "", nil)
			if err == nil {
				t.Fatalf("service.url=%q 应被拒绝", c.url)
			}
			var ve *domain.ValidationError
			if !errors.As(err, &ve) {
				t.Fatalf("应返回字段级 ValidationError，实际 %T: %v", err, err)
			}
			if len(ve.Issues) != 1 || ve.Issues[0].Path != "task.service.url" || ve.Issues[0].Code != c.code {
				t.Fatalf("issues = %+v, want path=task.service.url code=%s", ve.Issues, c.code)
			}
		})
	}

	// 完整三元组应通过，并冻结到 endpoint。
	m := baseManifest()
	m.Task.Service = &ServiceManifest{
		URL: "https://svc.example.internal:8443/v1", ModelName: "m", ModelPath: "/models/m",
	}
	p, err := testAssembler(catalogWithBuiltin()).Assemble(context.Background(), m, "t-20261216-AAAB", "dev", "", nil)
	if err != nil {
		t.Fatalf("合法 service.url 被拒: %v", err)
	}
	if p.Endpoint == nil || p.Endpoint.BaseURL != m.Task.Service.URL || p.Endpoint.ModelPath != "/models/m" {
		t.Fatalf("endpoint 未按 service 三元组冻结: %+v", p.Endpoint)
	}
}

// #346：Manifest 解析失败文案不泄露 Go 内部类型（orchestrator.Manifest / Go value of type）。
func TestReview346ManifestParseErrorIsUserFacing(t *testing.T) {
	for _, raw := range [][]byte{
		[]byte(`[{"task":{}}]`),
		[]byte(`"just-a-string"`),
		[]byte(`{"task":{"service":{"url":["x"]}}}`),
		[]byte("task:\n  - not\n  - an-object\n"),
	} {
		_, err := ParseManifest(raw)
		if err == nil {
			t.Fatalf("Malformed manifest %q 应失败", string(raw))
		}
		msg := err.Error()
		for _, leak := range []string{"orchestrator.", "Go value of type", "Go struct field"} {
			if strings.Contains(msg, leak) {
				t.Errorf("解析错误泄露内部细节 %q: %s", leak, msg)
			}
		}
	}
}

// cleanupProbeExecutor 记录异步清理看到的 context 状态；只需实现 Cancel/Delete 语义。
type cleanupProbeExecutor struct {
	mu        sync.Mutex
	ctxErr    error
	cancelled bool
	done      chan struct{}
}

func (e *cleanupProbeExecutor) Submit(context.Context, ports.JobSpec) (ports.JobHandle, error) {
	return ports.JobHandle{}, errors.New("not used")
}

func (e *cleanupProbeExecutor) Watch(context.Context, ports.JobHandle, ports.JobObserver) error {
	return nil
}

func (e *cleanupProbeExecutor) Cancel(ctx context.Context, _ ports.JobHandle) error {
	e.mu.Lock()
	e.ctxErr = ctx.Err()
	e.cancelled = true
	e.mu.Unlock()
	close(e.done)
	return ctx.Err()
}

func (e *cleanupProbeExecutor) Logs(context.Context, ports.JobHandle) (io.ReadCloser, error) {
	return io.NopCloser(strings.NewReader("")), nil
}

func (e *cleanupProbeExecutor) Delete(context.Context, ports.JobHandle, ports.DeletePolicy) error {
	return nil
}

// #338：skip 等在 HTTP 返回后会取消请求 ctx；后台删 Job 必须使用独立超时的 ctx。
func TestReview338CancelJobUsesDetachedContext(t *testing.T) {
	ex := &cleanupProbeExecutor{done: make(chan struct{})}
	s := &Scheduler{exec: ex, cfg: Config{Namespace: "argus"}}
	reqCtx, cancel := context.WithCancel(context.Background())
	s.cancelJobAsync(reqCtx, "job-race")
	cancel() // 模拟 HTTP 请求已返回、请求 ctx 被取消

	select {
	case <-ex.done:
	case <-time.After(2 * time.Second):
		t.Fatal("后台清理没有在请求 ctx 取消后继续执行（疑似 context.WithTimeout(请求ctx)）")
	}
	ex.mu.Lock()
	defer ex.mu.Unlock()
	if !ex.cancelled {
		t.Fatal("未调用 executor.Cancel")
	}
	if ex.ctxErr != nil {
		t.Fatalf("清理看到的 ctx 已被取消: %v", ex.ctxErr)
	}
}
