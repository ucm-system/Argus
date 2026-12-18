package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/ucm-system/testplane/server/internal/config"
	"github.com/ucm-system/testplane/server/internal/imagereg"
	"github.com/ucm-system/testplane/server/internal/store"
)

// newBareServer 只装配不需要 PostgreSQL 的 API 依赖，用于 HTTP 边界与纯校验回归。
func newBareServer(t *testing.T, mutate func(*Deps)) *Server {
	t.Helper()
	cfg := &config.Config{
		APIPrefix: "/api/v1", AuthMode: "dev", Env: "dev", StorageRoot: t.TempDir(),
	}
	d := Deps{Config: cfg}
	if mutate != nil {
		mutate(&d)
	}
	return New(d)
}

func bareDo(t *testing.T, srv *Server, method, target, body string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var r *http.Request
	if body == "" {
		r = httptest.NewRequest(method, target, nil)
	} else {
		r = httptest.NewRequest(method, target, strings.NewReader(body))
	}
	r.Header.Set("Authorization", "Bearer dev")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, r)
	return rec
}

func requireJSONError(t *testing.T, rec *httptest.ResponseRecorder, status int, code string) map[string]any {
	t.Helper()
	if rec.Code != status {
		t.Fatalf("status = %d, want %d; body=%s", rec.Code, status, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json; body=%s", ct, rec.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("error body is not JSON: %v; body=%s", err, rec.Body.String())
	}
	if body["code"] != code {
		t.Fatalf("code = %v, want %s; body=%s", body["code"], code, rec.Body.String())
	}
	for _, key := range []string{"message", "retryable", "trace_id"} {
		if _, ok := body[key]; !ok {
			t.Fatalf("error envelope missing %q: %s", key, rec.Body.String())
		}
	}
	return body
}

// #346：未知 API 路径 / 不支持的方法 / 超大请求体统一 JSON 信封。
func TestReview346HTTPErrorEnvelope(t *testing.T) {
	srv := newBareServer(t, nil)

	requireJSONError(t, bareDo(t, srv, http.MethodGet, "/api/v1/does-not-exist", "", nil),
		http.StatusNotFound, "NOT_FOUND")
	requireJSONError(t, bareDo(t, srv, http.MethodDelete, "/api/v1/tasks", "", nil),
		http.StatusMethodNotAllowed, "VALIDATION_ERROR")

	// 超过 1 MiB：Content-Length 在入口被拒绝，不进入业务处理，也不返回 nginx/Go 的明文 HTML。
	rec := bareDo(t, srv, http.MethodPost, "/api/v1/tasks", strings.Repeat("x", maxBodyBytes+1),
		map[string]string{"Content-Type": "application/json"})
	body := requireJSONError(t, rec, http.StatusRequestEntityTooLarge, "VALIDATION_ERROR")
	detail, _ := body["detail"].(map[string]any)
	if detail["limit_bytes"] != float64(maxBodyBytes) {
		t.Fatalf("413 detail limit_bytes = %v", detail)
	}
}

// #348：镜像名语法错误 400；仓库不存在返回 not_found，不再误报凭据问题。
func TestReview348ImageValidationAndNotFound(t *testing.T) {
	fake := &fakeImageCatalog{
		host:    "https://harbor.example.com",
		tagsErr: imagereg.ErrNotFound,
	}
	srv := newBareServer(t, func(d *Deps) { d.ImageCatalog = fake })

	for _, target := range []string{
		"/api/v1/images/tags?image=badname",
		"/api/v1/images/tags?image=BadName/repo",
		"/api/v1/images/tags?image=p/r:latest",
		"/api/v1/images/tags?image=p//r",
	} {
		requireJSONError(t, bareDo(t, srv, http.MethodGet, target, "", nil),
			http.StatusBadRequest, "VALIDATION_ERROR")
	}
	if fake.tagCalls != 0 {
		t.Fatalf("非法镜像名不应调用上游，tagCalls=%d", fake.tagCalls)
	}

	rec := bareDo(t, srv, http.MethodGet, "/api/v1/images/tags?image=missing/repo", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("仓库不存在应降级为 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body["available"] != false || body["reason"] != "not_found" {
		t.Fatalf("仓库不存在应 reason=not_found，得到 %v", body)
	}
	if msg, _ := body["message"].(string); strings.Contains(msg, "凭据无效") || strings.Contains(msg, "权限不足") {
		t.Fatalf("仓库不存在的文案不应引导排查凭据：%q", msg)
	}
	if fake.tagCalls != 1 {
		t.Fatalf("合法镜像名应调用上游一次，实际 %d", fake.tagCalls)
	}
	for _, valid := range []string{"p/r", "flash_stor/vllm-ascend", "ai-dailybuild/ucm-sglang.a2/cache"} {
		if !validImageName(valid) {
			t.Errorf("合法镜像名 %q 被误拒", valid)
		}
	}
}

// #348（0.15.0 复测残留）：从假 Harbor 到 HTTP 应答的整条链路。
// 覆盖 Harbor 把缺失项目回成 403、缺失仓库被回成 200+[]、权限不足、认证失败与合法空仓库。
func TestReview348ImageTagsHarborClassification(t *testing.T) {
	type testCase struct {
		name            string
		image           string
		handler         http.HandlerFunc
		wantAvailable   bool
		wantReason      string
		wantTags        []string
		wantMsgContains []string
		forbidMsg       []string
	}
	cases := []testCase{
		{
			name:  "missing project masked as 403",
			image: "missing/repo",
			handler: func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v2.0/projects/missing/repositories/repo/artifacts",
					"/api/v2.0/projects/missing":
					w.WriteHeader(http.StatusForbidden)
				case "/api/v2.0/projects":
					_, _ = w.Write([]byte(`[]`))
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			},
			wantAvailable:   false,
			wantReason:      "not_found",
			wantMsgContains: []string{"不存在"},
			forbidMsg:       []string{"凭据", "AG_HARBOR_USERNAME", "AG_HARBOR_PASSWORD"},
		},
		{
			name:  "missing repository hidden behind empty artifacts",
			image: "existing/does-not-exist",
			handler: func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v2.0/projects/existing/repositories/does-not-exist/artifacts":
					_, _ = w.Write([]byte(`[]`))
				case "/api/v2.0/projects/existing":
					_, _ = w.Write([]byte(`{"name":"existing"}`))
				case "/api/v2.0/projects/existing/repositories/does-not-exist":
					w.WriteHeader(http.StatusNotFound)
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			},
			wantAvailable:   false,
			wantReason:      "not_found",
			wantMsgContains: []string{"仓库不存在"},
			forbidMsg:       []string{"凭据"},
		},
		{
			name:  "permission denied",
			image: "private/repo",
			handler: func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v2.0/projects/private/repositories/repo/artifacts":
					w.WriteHeader(http.StatusForbidden)
				case "/api/v2.0/projects/private/repositories/repo":
					// 仓库元数据存在：403 是真正的无权限，不能因探测失败误判成仓库不存在。
					_, _ = w.Write([]byte(`{"name":"private/repo"}`))
				case "/api/v2.0/projects/private":
					_, _ = w.Write([]byte(`{"name":"private"}`))
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			},
			wantAvailable:   false,
			wantReason:      "auth_failed",
			wantMsgContains: []string{"无权"},
			forbidMsg:       []string{"凭据", "AG_HARBOR_PASSWORD"},
		},
		{
			name:  "project detail forbidden + listed + metadata forbidden masks missing repo",
			image: "private/missing",
			handler: func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v2.0/projects/private/repositories/missing/artifacts",
					"/api/v2.0/projects/private/repositories/missing",
					"/api/v2.0/projects/private":
					w.WriteHeader(http.StatusForbidden)
				case "/api/v2.0/projects":
					_, _ = w.Write([]byte(`[{"name":"private"}]`))
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			},
			wantAvailable:   false,
			wantReason:      "not_found",
			wantMsgContains: []string{"仓库不存在或当前账号无权访问"},
			forbidMsg:       []string{"凭据", "AG_HARBOR_USERNAME", "AG_HARBOR_PASSWORD"},
		},
		{
			name:  "project detail unauthorized + listed + metadata unauthorized masks missing repo",
			image: "private/missing",
			handler: func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v2.0/projects/private/repositories/missing/artifacts",
					"/api/v2.0/projects/private/repositories/missing",
					"/api/v2.0/projects/private":
					w.WriteHeader(http.StatusUnauthorized)
				case "/api/v2.0/projects":
					_, _ = w.Write([]byte(`[{"name":"private"}]`))
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			},
			wantAvailable:   false,
			wantReason:      "not_found",
			wantMsgContains: []string{"仓库不存在或当前账号无权访问"},
			forbidMsg:       []string{"凭据", "AG_HARBOR_USERNAME", "AG_HARBOR_PASSWORD"},
		},
		{
			name:  "invalid credentials",
			image: "existing/repo",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusUnauthorized)
			},
			wantAvailable:   false,
			wantReason:      "auth_failed",
			wantMsgContains: []string{"认证失败"},
		},
		{
			name:  "valid repository with tags",
			image: "existing/repo",
			handler: func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/api/v2.0/projects/existing/repositories/repo/artifacts" {
					t.Errorf("合法仓库有标签时不应额外探测: %s", r.URL.Path)
					w.WriteHeader(http.StatusNotFound)
					return
				}
				_, _ = w.Write([]byte(`[{"tags":[{"name":"v1"},{"name":"latest"}]}]`))
			},
			wantAvailable: true,
			wantTags:      []string{"v1", "latest"},
		},
		{
			name:  "valid repository with no tags",
			image: "existing/empty",
			handler: func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v2.0/projects/existing/repositories/empty/artifacts":
					_, _ = w.Write([]byte(`[]`))
				case "/api/v2.0/projects/existing/repositories/empty":
					_, _ = w.Write([]byte(`{"name":"existing/empty"}`))
				default:
					t.Errorf("意外探测路径: %s", r.URL.Path)
					w.WriteHeader(http.StatusNotFound)
				}
			},
			wantAvailable: true,
			wantTags:      []string{},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			harbor := httptest.NewServer(tc.handler)
			t.Cleanup(harbor.Close)
			client, err := imagereg.NewClient(imagereg.Options{
				BaseURL: harbor.URL, Username: "robot", Password: "secret",
			})
			if err != nil {
				t.Fatalf("NewClient: %v", err)
			}
			srv := newBareServer(t, func(d *Deps) {
				d.ImageCatalog = imagereg.NewCatalog(client, 0, nil)
			})
			rec := bareDo(t, srv, http.MethodGet, "/api/v1/images/tags?image="+tc.image, "", nil)
			if rec.Code != http.StatusOK {
				t.Fatalf("标签端点应统一 200 降级，实际 %d: %s", rec.Code, rec.Body.String())
			}
			var body map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("decode: %v; body=%s", err, rec.Body.String())
			}
			if body["available"] != tc.wantAvailable {
				t.Fatalf("available = %v, want %v; body=%v", body["available"], tc.wantAvailable, body)
			}
			if tc.wantReason != "" && body["reason"] != tc.wantReason {
				t.Fatalf("reason = %v, want %s; body=%v", body["reason"], tc.wantReason, body)
			}
			msg, _ := body["message"].(string)
			for _, want := range tc.wantMsgContains {
				if !strings.Contains(msg, want) {
					t.Fatalf("message %q 应包含 %q", msg, want)
				}
			}
			for _, forbid := range tc.forbidMsg {
				if strings.Contains(msg, forbid) {
					t.Fatalf("message %q 不应包含 %q", msg, forbid)
				}
			}
			if tc.wantAvailable {
				if _, ok := body["reason"]; ok {
					t.Fatalf("可用应答不应带 reason: %v", body)
				}
				gotTags, _ := body["tags"].([]any)
				if len(gotTags) != len(tc.wantTags) {
					t.Fatalf("tags = %v, want %v", body["tags"], tc.wantTags)
				}
				for i, want := range tc.wantTags {
					if gotTags[i] != want {
						t.Fatalf("tags = %v, want %v", body["tags"], tc.wantTags)
					}
				}
			} else if _, ok := body["tags"]; ok {
				t.Fatalf("不可用应答不应带 tags: %v", body)
			}
		})
	}
}

// #348：reason 枚举保持不变；not_found 文案区分项目/仓库，权限不足不再说“凭据无效”。
func TestReview348ClassifyImageErrorMessages(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantReason string
		wantMsg    string
	}{
		{"project not found", imagereg.ErrProjectNotFound, "not_found", "镜像项目不存在"},
		{"project missing or inaccessible", imagereg.ErrProjectNotAccessible, "not_found", "不存在或当前账号无权访问"},
		{"repository not found", imagereg.ErrRepositoryNotFound, "not_found", "镜像仓库不存在"},
		{"repository missing or inaccessible", imagereg.ErrRepositoryNotAccessible, "not_found", "仓库不存在或当前账号无权访问"},
		{"generic not found", imagereg.ErrNotFound, "not_found", "镜像项目或仓库不存在"},
		{"forbidden", imagereg.ErrForbidden, "auth_failed", "无权访问"},
		{"unauthorized", imagereg.ErrUnauthorized, "auth_failed", "认证失败"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reason, message := classifyImageError(tc.err)
			if reason != tc.wantReason {
				t.Fatalf("reason = %q, want %q", reason, tc.wantReason)
			}
			if !strings.Contains(message, tc.wantMsg) {
				t.Fatalf("message = %q, want contains %q", message, tc.wantMsg)
			}
			if errors.Is(tc.err, imagereg.ErrNotFound) && strings.Contains(message, "凭据") {
				t.Fatalf("not_found 文案不应指向凭据: %q", message)
			}
			if errors.Is(tc.err, imagereg.ErrForbidden) && strings.Contains(message, "凭据") {
				t.Fatalf("无权限文案不应说凭据无效: %q", message)
			}
		})
	}
}

// #357：Task 过滤 / 分页参数不静默忽略；#356：裸 submitter 与 user: 前缀等价。
func TestReview356And357TaskFilterValidation(t *testing.T) {
	parse := func(query string) (store.TaskFilter, int, int, error) {
		r := httptest.NewRequest(http.MethodGet, "/api/v1/tasks?"+query, nil)
		return parseTaskFilter(r)
	}

	for _, q := range []string{
		"foo=bar", "sort=name", "status=not-a-status", "status=",
		"limit=abc", "limit=0", "limit=201",
		"page=0", "page=abc", "page_size=0", "page_size=101",
		"page=1&page_size=2&limit=1", "page=1&cursor=abc",
	} {
		if _, _, _, err := parse(q); err == nil {
			t.Errorf("query %q 应返回 400，却被接受", q)
		}
	}
	f, _, _, err := parse("submitter=alice,user:bob&status=running,queued&limit=20")
	if err != nil {
		t.Fatalf("合法查询被拒: %v", err)
	}
	if len(f.Submitters) != 2 || f.Submitters[0] != "user:alice" || f.Submitters[1] != "user:bob" {
		t.Fatalf("submitter 归一结果 = %v", f.Submitters)
	}
	if f.Limit != 20 || len(f.Statuses) != 2 {
		t.Fatalf("合法过滤解析异常: %+v", f)
	}
	_, page, pageSize, err := parse("page=2&page_size=10")
	if err != nil || page != 2 || pageSize != 10 {
		t.Fatalf("offset 分页解析异常: page=%d pageSize=%d err=%v", page, pageSize, err)
	}
}

// #357：events/history 的 since_seq / limit 校验。
func TestReview357EventHistoryQueryValidation(t *testing.T) {
	for _, raw := range []string{
		"limit=0", "limit=1001", "limit=abc", "since_seq=-1", "since_seq=abc", "foo=bar", "cursor=x",
	} {
		q, _ := url.ParseQuery(raw)
		if _, _, err := parseEventHistoryQuery(q); err == nil {
			t.Errorf("history query %q 应返回 400，却被接受", raw)
		}
	}
	q, _ := url.ParseQuery("since_seq=0&limit=1000")
	since, limit, err := parseEventHistoryQuery(q)
	if err != nil || since != 0 || limit != 1000 {
		t.Fatalf("合法 history 参数解析异常: since=%d limit=%d err=%v", since, limit, err)
	}
}

// #351：SSE cursor 缺省 / 0 / 非法值的区分。
func TestReview351SSELastEventIDParsing(t *testing.T) {
	newReq := func(header, query string) *http.Request {
		r := httptest.NewRequest(http.MethodGet, "/api/v1/tasks/t-1/events"+query, nil)
		if header != "" {
			r.Header.Set("Last-Event-ID", header)
		}
		return r
	}
	if last, present, err := sseLastEventID(newReq("", "")); err != nil || present || last != 0 {
		t.Fatalf("缺省应无 cursor 且无错误: last=%d present=%v err=%v", last, present, err)
	}
	if last, present, err := sseLastEventID(newReq("0", "")); err != nil || !present || last != 0 {
		t.Fatalf("显式 0 应有效且从头回放: last=%d present=%v err=%v", last, present, err)
	}
	if last, present, err := sseLastEventID(newReq("42", "")); err != nil || !present || last != 42 {
		t.Fatalf("42 解析异常: last=%d present=%v err=%v", last, present, err)
	}
	for _, raw := range []string{"abc", "-1", "1.5"} {
		if _, _, err := sseLastEventID(newReq(raw, "")); err == nil {
			t.Errorf("非法 Last-Event-ID %q 应返回 400", raw)
		}
	}
	// 兼容 query 别名：?last_event_id=0 等同于显式 cursor。
	if last, present, err := sseLastEventID(newReq("", "?last_event_id=0")); err != nil || !present || last != 0 {
		t.Fatalf("query cursor 解析异常: last=%d present=%v err=%v", last, present, err)
	}
}

// #350：路径中任何 .. 段（即使 Clean 后仍在 Task 目录内）都拒绝。
func TestReview350SafeJoinRejectsDotDotSegments(t *testing.T) {
	root, taskID := t.TempDir(), "t-1"
	for _, rel := range []string{
		"runners/../report.json", "runners/../../report.json", "runners/./result.json",
		"runners//result.json", "runners/", "/runners/result.json", "C:/runners/result.json",
	} {
		if _, ok := safeJoin(root, taskID, rel); ok {
			t.Errorf("非法路径 %q 被接受", rel)
		}
	}
	for _, rel := range []string{"runners/a-b/result.json", "attempts/1/runners/1/logs/stdout.log", "report.json"} {
		if _, ok := safeJoin(root, taskID, rel); !ok {
			t.Errorf("合法路径 %q 被拒", rel)
		}
	}
}

// #357：POST /tokens 的 TokenCreateRequest 拒绝未知字段（additionalProperties:false）。
func TestReview357TokenCreateRejectsUnknownField(t *testing.T) {
	srv := newBareServer(t, nil)
	rec := bareDo(t, srv, http.MethodPost, "/api/v1/tokens", `{"name":"x","extra":true}`,
		map[string]string{"Content-Type": "application/json"})
	body := requireJSONError(t, rec, http.StatusBadRequest, "VALIDATION_ERROR")
	if msg, _ := body["message"].(string); !strings.Contains(msg, "extra") {
		t.Fatalf("未知字段错误应指明字段名，得到 %v", body["message"])
	}
}
