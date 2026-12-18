package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

// issue #118：GET /tasks?q= 跨分页搜索 Task ID / name / submitted_by（不区分大小写，
// 字面子串），total 与 facets 同口径；与列筛选、分页正交组合。
func TestIT_TaskListSearchAcrossPages(t *testing.T) {
	srv, st, cleanup := integrationServer(t)
	defer cleanup()
	ctx := context.Background()
	nonce := fmt.Sprintf("zz%d", time.Now().UnixNano()%1e9)
	submitter := "user:" + nonce
	runnerName := "search-runner-" + nonce
	var ids []string
	for _, suffix := range []string{"alpha", "beta"} {
		now := time.Now()
		taskID := store.NewTaskID(now)
		task := &store.Task{
			ID: taskID, Name: "zz-" + nonce + "-" + suffix,
			Manifest:    []byte(`{"task":{"name":"search-it","service":{"url":"http://x/v1"}}}`),
			Resolved:    []byte(`{"precheck":{"injected":false},"runners":[],"schema_version":"2.0"}`),
			Env:         []byte(`{}`),
			SecretEnv:   []byte(`[]`),
			SubmittedBy: submitter,
		}
		runners := []*store.RunnerRun{{
			Seq: 1, Name: "sleep", RunnerName: runnerName, RunnerVersion: "1.0.0",
			Role: domain.RoleTest, ImageRef: "img:1", Profile: "k8s-npu",
			InputRef: "attempts/1/input/1", OnFailure: domain.OnFailureContinue,
			TimeoutSeconds: 600, Status: string(domain.RunnerPending),
		}}
		if _, _, err := st.SubmitTask(ctx, store.SubmitParams{Task: task, Runners: runners, Actor: "it"}); err != nil {
			t.Fatalf("SubmitTask: %v", err)
		}
		ids = append(ids, taskID)
	}
	get := func(path string) map[string]any {
		t.Helper()
		rec := srv.do(t, http.MethodGet, path, "")
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: %d %s", path, rec.Code, rec.Body.String())
		}
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode %s: %v", path, err)
		}
		return body
	}
	totalOf := func(body map[string]any) int {
		v, _ := body["total"].(float64)
		return int(v)
	}
	itemsOf := func(body map[string]any) []any {
		v, _ := body["items"].([]any)
		return v
	}

	// 跨分页：q 命中两条，page_size=1 两页各一条且 total=2；第 2 页换到第 1 页搜完整 ID 也能直接命中。
	p1 := get("/api/v1/tasks?page=1&page_size=1&q=" + url.QueryEscape(nonce))
	if totalOf(p1) != 2 || len(itemsOf(p1)) != 1 {
		t.Fatalf("q=%s page1: total=%v items=%v，期望 total=2 items=1", nonce, p1["total"], p1["items"])
	}
	p2 := get("/api/v1/tasks?page=2&page_size=1&q=" + url.QueryEscape(nonce))
	if totalOf(p2) != 2 || len(itemsOf(p2)) != 1 {
		t.Fatalf("q=%s page2: total=%v items=%v，期望 total=2 items=1", nonce, p2["total"], p2["items"])
	}
	// 第 2 页那条的完整 ID 在第 1 页搜索必须返回唯一命中（#118 验收）。
	var secondID string
	if item, _ := itemsOf(p2)[0].(map[string]any); item != nil {
		secondID, _ = item["id"].(string)
	}
	if secondID == "" {
		t.Fatal("page2 item 缺少 id")
	}
	idHit := get("/api/v1/tasks?page=1&page_size=10&q=" + url.QueryEscape(secondID))
	if totalOf(idHit) != 1 || len(itemsOf(idHit)) != 1 {
		t.Fatalf("完整 Task ID %s 应唯一命中: total=%v items=%v", secondID, idHit["total"], idHit["items"])
	}
	if item, _ := itemsOf(idHit)[0].(map[string]any); item == nil || item["id"] != secondID {
		t.Fatalf("ID 搜索命中错误: %v", idHit["items"])
	}
	// 不区分大小写（Task ID / name / submitted_by 都在同一 q 条件内）。
	upper := get("/api/v1/tasks?page=1&page_size=10&q=" + url.QueryEscape("ZZ-"+nonce+"-ALPHA"))
	if totalOf(upper) != 1 {
		t.Fatalf("名称搜索应不区分大小写: total=%v", upper["total"])
	}
	bySubmitter := get("/api/v1/tasks?page=1&page_size=10&q=" + url.QueryEscape("USER:"+nonce))
	if totalOf(bySubmitter) != 2 {
		t.Fatalf("提交者搜索应命中两条: total=%v", bySubmitter["total"])
	}
	// 与列筛选组合：submitter 命中 → 2；换一个不匹配的 submitter → 0。
	combined := get("/api/v1/tasks?page=1&page_size=10&q=" + url.QueryEscape(nonce) + "&submitter=" + url.QueryEscape(submitter))
	if totalOf(combined) != 2 {
		t.Fatalf("q+submitter 组合应命中两条: total=%v", combined["total"])
	}
	none := get("/api/v1/tasks?page=1&page_size=10&q=" + url.QueryEscape(nonce) + "&submitter=" + url.QueryEscape("user:nobody-"+nonce))
	if totalOf(none) != 0 {
		t.Fatalf("q+不匹配 submitter 应为 0: total=%v", none["total"])
	}
	// q 是字面子串：% / _ 不作通配符；首尾空白忽略；与 runner 过滤正交。
	if esc := get("/api/v1/tasks?page=1&page_size=10&q=" + url.QueryEscape(nonce+"%")); totalOf(esc) != 0 {
		t.Fatalf("q 中的 %% 应按字面匹配，不应命中: total=%v", esc["total"])
	}
	if ws := get("/api/v1/tasks?page=1&page_size=10&q=" + url.QueryEscape("  "+nonce+"  ")); totalOf(ws) != 2 {
		t.Fatalf("q 首尾空白应忽略: total=%v", ws["total"])
	}
	if byRunner := get("/api/v1/tasks?page=1&page_size=10&q=" + url.QueryEscape(nonce) + "&runner=" + url.QueryEscape(runnerName)); totalOf(byRunner) != 2 {
		t.Fatalf("q+runner 组合应命中两条: total=%v", byRunner["total"])
	}
	if noRunner := get("/api/v1/tasks?page=1&page_size=10&q=" + url.QueryEscape(nonce) + "&runner=no-such-runner"); totalOf(noRunner) != 0 {
		t.Fatalf("q+不匹配 runner 应为 0: total=%v", noRunner["total"])
	}
	// 长度上限 200 字符：超限 400 VALIDATION_ERROR。
	tooLong := srv.do(t, http.MethodGet, "/api/v1/tasks?q="+strings.Repeat("x", 210), "")
	if tooLong.Code != http.StatusBadRequest {
		t.Fatalf("q 超过 200 字符应 400，实际 %d %s", tooLong.Code, tooLong.Body.String())
	}
	// facets 与列表同口径：q 也约束 facets 的计数（这里用 runner 维度验证命中 2 条）。
	facets := get("/api/v1/tasks/facets?q=" + url.QueryEscape(nonce))
	runners, _ := facets["runner"].([]any)
	foundRunner := false
	for _, b := range runners {
		m, _ := b.(map[string]any)
		if m != nil && m["value"] == runnerName {
			if count, _ := m["count"].(float64); int(count) != 2 {
				t.Fatalf("facets runner %s count=%v, want 2", runnerName, count)
			}
			foundRunner = true
		}
	}
	if !foundRunner {
		t.Fatalf("facets 未按 q 约束到 runner=%s: %v", runnerName, facets)
	}
}
