package api

import (
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

// SSE（07 §7、C-9.2）：
//   - 回放：从 Last-Event-ID+1 开始读库，窗口 24h、单次 ≤1000 条；越窗先发 resync_required；
//   - 实时：本进程 LISTEN/NOTIFY 的 hub 立即唤醒；另有轮询兜底（有 hub 5s、无 hub 500ms）；
//   - 心跳：15s 一行 `: ping`（AG_SSE_HEARTBEAT）；
//   - 断开：客户端断开 / ctx 取消 / Task 已终态且事件发完 / 60s 无事件（AG_SSE_IDLE_SECONDS）；
//   - 连接上限：每 Task 5、每用户 20，超限 429 RESOURCE_EXHAUSTED（07 §9）。
//
// 事件只描述事实，不带凭据、不带日志正文。事件名是 v2 无前缀集
//（openapi EventType：submitted/state_changed/runner_started/runner_finished/
// exports_harvested/clean_finished/cleanup_failed/task_finished/report.written/resync_required）。

const (
	sseReplayLimit = 1000
	// ssePollEvery 是没有通知 hub 时的兜底轮询；ssePollSlow 是有 hub 时的漏通知兜底。
	ssePollEvery   = 500 * time.Millisecond
	ssePollSlow    = 5 * time.Second
	ssePingEvery   = 15 * time.Second
	sseIdleDefault = 60 * time.Second
)

// handleTaskEvents 是 GET /api/v1/tasks/{task_id}/events（SSE）。
func (s *Server) handleTaskEvents(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	taskID, ok := safePathComponent(chi.URLParam(r, "task_id"))
	if !ok {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "非法 task id", nil, false)
		return
	}
	if _, err := s.st.Tasks.Get(ctx, nil, taskID); err != nil {
		s.failErr(w, r, err)
		return
	}
	// 并发连接上限（07 §9：每 Task 5、每用户 20）：SSE 是长连接，不设限的话一个页面刷新
	// 几次就能把控制面的 goroutine / 文件句柄耗光。此前契约有、实现无（2026-12 审计 P2-08）。
	release, ok, reason := s.sseConns.acquire(taskID, Actor(ctx),
		sseLimit(s.cfg.SSEMaxConnectionsPerTask, 5), sseLimit(s.cfg.SSEMaxConnectionsPerUser, 20))
	if !ok {
		w.Header().Set("Retry-After", "2")
		fail(w, r, http.StatusTooManyRequests, domain.CodeResourceExhausted,
			"SSE 并发连接已达上限，请关闭多余的任务页面后重试",
			map[string]any{"task_id": taskID, "reason": reason,
				"max_per_task": sseLimit(s.cfg.SSEMaxConnectionsPerTask, 5),
				"max_per_user": sseLimit(s.cfg.SSEMaxConnectionsPerUser, 20)}, true)
		return
	}
	defer release()

	lastSeq, hasCursor, err := sseLastEventID(r)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	if !hasCursor {
		// 契约（openapi Last-Event-ID）：缺省表示不回放、只推实时事件。起点取当前最大
		// seq，后续轮询只拿 seq 更大的新事件；显式传 0 才表示从头回放（#351）。
		latest, lerr := s.st.Events.LatestSeq(ctx, nil, taskID)
		if lerr != nil {
			s.failErr(w, r, lerr)
			return
		}
		lastSeq = latest
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		fail(w, r, http.StatusInternalServerError, domain.CodeInternalError,
			"响应不支持流式", nil, false)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	// 立刻 flush：否则响应头一直留在 bufio 里，客户端在这段时间看到的是"未连接"。
	if _, err := io.WriteString(w, ": connected\n\n"); err != nil {
		return
	}
	flusher.Flush()

	// 回放窗口：起点早于窗口下界 → 中间的事件已被清掉，先让客户端整页重建（不静默截断）。
	// 这是唯一会发 resync_required 的情形：只是分页读满并不代表丢事件（P2-06）。
	if lastSeq > 0 {
		oldest, err := s.st.Events.OldestSeqSince(ctx, nil, taskID, s.now().Add(-s.cfg.SSEReplayWindow))
		if err == nil && oldest > 0 && lastSeq < oldest-1 {
			writeSSE(w, store.Event{Seq: lastSeq, TaskID: taskID, Type: domain.EventResyncRequired,
				CreatedAt: s.now()}, domain.EventResyncRequired)
			flusher.Flush()
			lastSeq = oldest - 1
		}
	}

	var hubCh <-chan store.Notification
	if n := s.st.NotifierRef(); n != nil {
		var cancel func()
		hubCh, cancel = n.Hub().Subscribe(taskID)
		defer cancel()
	}
	// 有通知 hub 时轮询只是漏通知的兜底，可以放慢；没有 hub 时才需要高频轮询。
	pollEvery := ssePollEvery
	if hubCh != nil {
		pollEvery = ssePollSlow
	}
	pingEvery := s.cfg.SSEHeartbeat
	if pingEvery <= 0 {
		pingEvery = ssePingEvery
	}
	idleAfter := s.cfg.SSEIdleTimeout
	if idleAfter <= 0 {
		idleAfter = sseIdleDefault
	}

	ping := time.NewTicker(pingEvery)
	defer ping.Stop()
	poll := time.NewTicker(pollEvery)
	defer poll.Stop()
	// 空闲计时：60s 没有发出任何事件就由服务端释放连接（07 §7），客户端带 Last-Event-ID 重连。
	idle := time.NewTimer(idleAfter)
	defer idle.Stop()

	for {
		// 1) 把库里的新事件发出去：回放与实时共用一条路径，天然幂等。超过单页上限时
		// 连续翻页直到追平，而不是每 500ms 一页、更不是读满一页就发 resync（P2-06）。
		for {
			events, err := s.st.Events.ListByTask(ctx, nil, taskID, lastSeq, sseReplayLimit)
			if err != nil {
				s.logger.Warn("SSE 读事件失败", "err", err, "task_id", taskID)
				break
			}
			for i := range events {
				ev := events[i]
				writeSSE(w, ev, ev.Type)
				lastSeq = ev.Seq
			}
			if len(events) == 0 {
				break
			}
			flusher.Flush()
			idle.Reset(idleAfter)
			if len(events) < sseReplayLimit {
				break
			}
		}

		// 2) Task 已终态且事件发完 → 收尾断开（客户端以 SSE 为最终结果，07 §8）。
		if cur, err := s.st.Tasks.Get(ctx, nil, taskID); err == nil {
			if domain.TaskStatus(cur.Status).IsTerminal() {
				latest, err := s.st.Events.LatestSeq(ctx, nil, taskID)
				if err == nil && lastSeq >= latest {
					return
				}
			}
		}

		select {
		case <-ctx.Done():
			return
		case <-idle.C:
			_, _ = w.Write([]byte(": idle timeout\n\n"))
			flusher.Flush()
			return
		case _, ok := <-hubCh:
			if !ok {
				hubCh = nil
			}
		case <-poll.C:
		case <-ping.C:
			_, _ = w.Write([]byte(": ping\n\n"))
			flusher.Flush()
		}
	}
}

func sseLimit(v, def int) int {
	if v <= 0 {
		return def
	}
	return v
}

// sseConnLimiter 是进程内的 SSE 并发连接计数（按 Task、按用户）。多副本部署时各副本独立
// 计数（上限按副本生效）。
type sseConnLimiter struct {
	mu     sync.Mutex
	byTask map[string]int
	byUser map[string]int
}

// acquire 占用一个连接名额；超限返回 ok=false 与原因（per_task / per_user）。
// 调用方必须在连接结束时调用返回的 release。
func (l *sseConnLimiter) acquire(taskID, user string, maxTask, maxUser int) (release func(), ok bool, reason string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.byTask == nil {
		l.byTask, l.byUser = map[string]int{}, map[string]int{}
	}
	if maxTask > 0 && l.byTask[taskID] >= maxTask {
		return nil, false, "per_task"
	}
	if maxUser > 0 && user != "" && l.byUser[user] >= maxUser {
		return nil, false, "per_user"
	}
	l.byTask[taskID]++
	if user != "" {
		l.byUser[user]++
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			if l.byTask[taskID] <= 1 {
				delete(l.byTask, taskID)
			} else {
				l.byTask[taskID]--
			}
			if user != "" {
				if l.byUser[user] <= 1 {
					delete(l.byUser, user)
				} else {
					l.byUser[user]--
				}
			}
		})
	}, true, ""
}

// sseLastEventID 从 Last-Event-ID 头（兼容 ?last_event_id=）取起点 seq。
// 返回值 hasCursor=false 表示完全缺省（不回放）；显式 0 是合法 cursor（从头回放）。
// 非整数 / 负数返回 400 VALIDATION_ERROR，不再静默当 0（#351）。
func sseLastEventID(r *http.Request) (last int64, hasCursor bool, err error) {
	raw := r.Header.Values("Last-Event-ID")
	if len(raw) == 0 {
		raw = r.URL.Query()["last_event_id"]
	}
	if len(raw) == 0 {
		return 0, false, nil
	}
	value := strings.TrimSpace(raw[0])
	if value == "" {
		return 0, false, nil
	}
	n, perr := strconv.ParseInt(value, 10, 64)
	if perr != nil || n < 0 {
		return 0, false, domain.NewFailureError(domain.CodeValidationError,
			"Last-Event-ID 必须是非负整数", map[string]any{"last_event_id": value})
	}
	return n, true, nil
}

// writeSSE 按 07 §7 的格式写一条事件：id / event / data 三行 + 空行。
func writeSSE(w http.ResponseWriter, ev store.Event, eventType string) {
	if eventType == "" {
		eventType = domain.EventTaskStateChanged
	}
	payload := ev.Payload
	if len(payload) == 0 {
		payload = json.RawMessage(`{}`)
	}
	body, err := json.Marshal(map[string]any{
		"seq":        ev.Seq,
		"type":       eventType,
		"task_id":    ev.TaskID,
		"attempt_no": ev.AttemptNo,
		"runner_seq": ev.RunnerSeq,
		"from":       ev.FromStatus,
		"to":         ev.ToStatus,
		"reason":     ev.Reason,
		"actor":      ev.Actor,
		"at":         ev.CreatedAt.UTC(),
		"payload":    payload,
	})
	if err != nil {
		return
	}
	_, _ = w.Write([]byte("id: " + strconv.FormatInt(ev.Seq, 10) + "\n"))
	_, _ = w.Write([]byte("event: " + eventType + "\n"))
	_, _ = w.Write([]byte("data: "))
	_, _ = w.Write(body)
	_, _ = w.Write([]byte("\n\n"))
}
