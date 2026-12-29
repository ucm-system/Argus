package api

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
)

// 2026-12 审计 P2-06 / P2-08 回归：SSE 的连接上限、空闲释放与 resync 语义。

// streamRecorder 是可并发观察的 ResponseWriter / Flusher：每次 Flush 都通知一次，
// 测试据此知道连接已建立、事件已到达，而不必等 handler 返回。
type streamRecorder struct {
	mu    sync.Mutex
	buf   bytes.Buffer
	flush chan struct{}
}

func newStreamRecorder() *streamRecorder { return &streamRecorder{flush: make(chan struct{}, 256)} }

func (r *streamRecorder) Header() http.Header { return http.Header{} }
func (r *streamRecorder) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.buf.Write(p)
}
func (r *streamRecorder) WriteHeader(int) {}
func (r *streamRecorder) Flush()          { r.flush <- struct{}{} }
func (r *streamRecorder) String() string  { r.mu.Lock(); defer r.mu.Unlock(); return r.buf.String() }
func (r *streamRecorder) waitFlush(t *testing.T) bool {
	t.Helper()
	select {
	case <-r.flush:
		return true
	case <-time.After(5 * time.Second):
		return false
	}
}

// sseRequest 直接调 handler 并注入 chi 路由参数（绕过中间件，便于控制 ctx 与观察流）。
func (e *adminTestEnv) sseRequest(t *testing.T, ctx context.Context, taskID string, lastEventID string) *streamRecorder {
	t.Helper()
	rec := newStreamRecorder()
	go e.srv.handleTaskEvents(rec, sseReq(ctx, taskID, lastEventID))
	return rec
}

func sseReq(ctx context.Context, taskID, lastEventID string) *http.Request {
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("task_id", taskID)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/tasks/"+taskID+"/events", nil).WithContext(context.WithValue(ctx, chi.RouteCtxKey, rctx))
	if lastEventID != "" {
		req.Header.Set("Last-Event-ID", lastEventID)
	}
	return req
}

// 每 Task 5 条：第 6 条 429（RESOURCE_EXHAUSTED）；断开一条后可再次连接。
func TestIT_SSEConnectionLimitPerTask(t *testing.T) {
	env := newAdminTestEnvFor(t, "sse-limit")
	env.cfg.SSEMaxConnectionsPerTask = 2
	env.cfg.SSEIdleTimeout = 30 * time.Second
	taskID := env.newTaskID(t)

	ctx1, cancel1 := context.WithCancel(context.Background())
	defer cancel1()
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	for _, ctx := range []context.Context{ctx1, ctx2} {
		if rec := env.sseRequest(t, ctx, taskID, ""); !rec.waitFlush(t) {
			t.Fatal("连接未建立")
		}
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/tasks/"+taskID+"/events", nil)
	req.Header.Set("Authorization", "Bearer dev")
	env.srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusTooManyRequests || !strings.Contains(rec.Body.String(), "RESOURCE_EXHAUSTED") ||
		!strings.Contains(rec.Body.String(), "per_task") {
		t.Fatalf("超限应 429 RESOURCE_EXHAUSTED(per_task)：%d %s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Retry-After") == "" {
		t.Fatal("429 应带 Retry-After")
	}

	// 断开一条：名额释放，第 3 条能连上。
	cancel2()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if rec := env.sseRequest(t, ctx1, taskID, ""); rec.waitFlush(t) {
			return
		}
	}
	t.Fatal("释放名额后仍无法建立新连接")
}

// 60s（测试缩短）无事件：服务端主动释放连接，而不是永远挂着。
func TestIT_SSEIdleTimeoutClosesConnection(t *testing.T) {
	env := newAdminTestEnvFor(t, "sse-idle")
	env.cfg.SSEIdleTimeout = 200 * time.Millisecond
	taskID := env.newTaskID(t)

	done := make(chan string, 1)
	rec := newStreamRecorder()
	go func() {
		env.srv.handleTaskEvents(rec, sseReq(context.Background(), taskID, ""))
		done <- rec.String()
	}()
	select {
	case body := <-done:
		if !strings.Contains(body, ": idle timeout") || !strings.Contains(body, ": connected") {
			t.Fatalf("空闲释放的连接应带 idle timeout 标记：%q", body)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("连接未因空闲而释放")
	}
}

// 分页读满（>1000 条）只是继续翻页，不得发 resync_required；只有回放窗口越界才发。
func TestIT_SSEReplayPagesWithoutResync(t *testing.T) {
	env := newAdminTestEnvFor(t, "sse-replay")
	env.cfg.SSEIdleTimeout = 300 * time.Millisecond
	taskID := env.newTaskID(t)
	ctx := context.Background()
	for i := 0; i < 1005; i++ {
		if _, err := env.st.EmitTaskEvent(ctx, taskID, "state_changed", map[string]any{"i": i}, "it"); err != nil {
			t.Fatalf("EmitTaskEvent: %v", err)
		}
	}
	// 窗口足够大：从头回放全部事件（测试写入的 1006 条 + 提交本身产生的 submitted / state_changed），没有 resync。
	latest, err := env.st.Events.LatestSeq(ctx, nil, taskID)
	if err != nil {
		t.Fatal(err)
	}
	env.cfg.SSEReplayWindow = 24 * time.Hour
	body := env.drainSSE(t, taskID, "0")
	if n := countSSEIDs(body); n != int(latest) {
		seen := map[string]int{}
		for _, line := range strings.Split(body, "\n") {
			if strings.HasPrefix(line, "id: ") {
				seen[line]++
			}
		}
		var dups []string
		for k, v := range seen {
			if v > 1 {
				dups = append(dups, k)
			}
		}
		t.Fatalf("应回放 %d 条，实际 %d 条（重复的 id：%v）", latest, n, dups)
	}
	if strings.Contains(body, "resync_required") {
		t.Fatalf("分页读满不应发 resync_required：\n%s", body[:min(len(body), 400)])
	}

	// 窗口越界：回放窗口缩到 10ms，再补一条窗口内的事件——起点 0 早于窗口下界，
	// 先发恰好一次 resync_required，然后从窗口内最老事件继续（不静默截断）。
	// 窗口用秒级：created_at 由数据库时钟写入，毫秒级窗口会被主机与数据库的时钟差吞掉。
	env.cfg.SSEReplayWindow = 2 * time.Second
	time.Sleep(2500 * time.Millisecond)
	if _, err := env.st.EmitTaskEvent(ctx, taskID, "state_changed", map[string]any{"i": "in-window"}, "it"); err != nil {
		t.Fatal(err)
	}
	// 起点 1：游标在窗口下界之前（游标 0 表示从头重建，本就不需要 resync）。
	body = env.drainSSE(t, taskID, "1")
	if c := strings.Count(body, "event: resync_required"); c != 1 { // 帧内 data 也含该词，只数 event: 行
		t.Fatalf("越窗应恰好发 1 次 resync_required，实际 %d", c)
	}
	if !strings.Contains(body, "in-window") {
		t.Fatal("resync 后仍应把窗口内的事件发给客户端")
	}
}

func (e *adminTestEnv) drainSSE(t *testing.T, taskID, lastEventID string) string {
	t.Helper()
	done := make(chan string, 1)
	rec := newStreamRecorder()
	go func() {
		e.srv.handleTaskEvents(rec, sseReq(context.Background(), taskID, lastEventID))
		done <- rec.String()
	}()
	select {
	case body := <-done:
		return body
	case <-time.After(10 * time.Second):
		t.Fatal("SSE 连接未按空闲释放")
		return ""
	}
}

func (e *adminTestEnv) newTaskID(t *testing.T) string {
	t.Helper()
	rec := e.do(http.MethodPost, "/api/v1/tasks", manifestJSON, "")
	id, _ := decodeBody(t, rec)["task"].(map[string]any)["id"].(string)
	if id == "" {
		t.Fatalf("提交 Task 失败：%d %s", rec.Code, rec.Body.String())
	}
	return id
}

// countSSEIDs 统计 SSE 帧数（以 "id: " 开头的行），不受 data 内容影响。
func countSSEIDs(body string) int {
	n := 0
	for _, line := range strings.Split(body, "\n") {
		if strings.HasPrefix(line, "id: ") {
			n++
		}
	}
	return n
}
