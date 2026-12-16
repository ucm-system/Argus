package api

import (
	"context"
	"net/http"
	"net/url"
	"sort"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

// 需要 AG_TEST_DATABASE_URL 的回归用例（#378：offset 分页 next_cursor、空 waiting.runners、
// /clusters 分页）。没设测试库时这些用例与同包其它 IT 一样如实 skip。

func seedIssue378Task(t *testing.T, env *adminTestEnv, submitter string, at time.Time) {
	t.Helper()
	task := &store.Task{
		ID:          store.NewTaskID(at),
		Name:        "contract-378",
		Manifest:    []byte(`{"task":{"name":"contract-378"}}`),
		Resolved:    []byte(`{"tasks":[]}`),
		SubmittedBy: "user:" + submitter,
		SubmittedAt: at,
	}
	rr := &store.RunnerRun{
		Seq: 1, Name: "acc", RunnerName: "aisbench-acc", RunnerVersion: "1.0.0",
		Role: string(domain.RoleTest), ImageRef: "registry/argus/aisbench-acc:1.0.0",
		Profile: "k8s-npu", InputRef: "attempts/1/input/runners/1",
		OnFailure: domain.OnFailureContinue, TimeoutSeconds: 3600,
	}
	if _, _, err := env.st.SubmitTask(context.Background(), store.SubmitParams{
		Task: task, Runners: []*store.RunnerRun{rr},
		Actor: "user:" + submitter, Role: "admin", At: at,
	}); err != nil {
		t.Fatalf("造 Task: %v", err)
	}
}

func TestITIssue378TaskOffsetPaginationNextCursorNull(t *testing.T) {
	env := newAdminTestEnv(t)
	submitter := uniqueAdminName("c378")
	base := time.Now().UTC().Add(-time.Hour)
	for i := 0; i < 3; i++ {
		seedIssue378Task(t, env, submitter, base.Add(time.Duration(i)*time.Minute))
	}

	list := func(params url.Values) map[string]any {
		t.Helper()
		rec := env.do(http.MethodGet, "/api/v1/tasks?"+params.Encode(), "", "dev")
		return requireStatus(t, rec, http.StatusOK)
	}
	itemsOf := func(body map[string]any) []any {
		t.Helper()
		items, ok := body["items"].([]any)
		if !ok {
			t.Fatalf("items 应为数组: %#v", body["items"])
		}
		return items
	}

	// offset 第 1 页：has_more=true，但 next_cursor 必须为 null。
	page1 := list(url.Values{"submitter": {submitter}, "page": {"1"}, "page_size": {"2"}})
	if v, ok := page1["next_cursor"]; !ok || v != nil {
		t.Fatalf("offset 第 1 页 next_cursor 必须为 null，得到 %#v", v)
	}
	if page1["has_more"] != true || page1["total"] != float64(3) ||
		page1["page"] != float64(1) || page1["page_size"] != float64(2) {
		t.Fatalf("offset 第 1 页分页字段异常: %v", page1)
	}
	if got := len(itemsOf(page1)); got != 2 {
		t.Fatalf("offset 第 1 页 items = %d，期望 2", got)
	}

	// offset 末页：next_cursor 仍为 null，has_more=false。
	page2 := list(url.Values{"submitter": {submitter}, "page": {"2"}, "page_size": {"2"}})
	if v, ok := page2["next_cursor"]; !ok || v != nil {
		t.Fatalf("offset 末页 next_cursor 必须为 null，得到 %#v", v)
	}
	if page2["has_more"] != false || len(itemsOf(page2)) != 1 {
		t.Fatalf("offset 末页异常: %v", page2)
	}

	// 游标分页保持原有语义：有下一页时 next_cursor 非空、不回 offset 字段。
	cur1 := list(url.Values{"submitter": {submitter}, "limit": {"1"}})
	next, _ := cur1["next_cursor"].(string)
	if next == "" || cur1["has_more"] != true {
		t.Fatalf("游标分页第 1 页应回 next_cursor 且 has_more=true: %v", cur1)
	}
	if cur1["total"] != nil || cur1["page"] != nil || cur1["page_size"] != nil {
		t.Fatalf("游标分页不应回 total/page/page_size: %v", cur1)
	}
	cur2 := list(url.Values{"submitter": {submitter}, "limit": {"1"}, "cursor": {next}})
	if len(itemsOf(cur2)) != 1 {
		t.Fatalf("沿 next_cursor 取第 2 页应得 1 条: %v", cur2)
	}
}

func TestITIssue378QueueStatusWaitingRunnersAlwaysArray(t *testing.T) {
	env := newAdminTestEnv(t)
	rec := env.do(http.MethodGet, "/api/v1/queue-status", "", "dev")
	body := requireStatus(t, rec, http.StatusOK)
	waiting, ok := body["waiting"].(map[string]any)
	if !ok {
		t.Fatalf("响应缺少 waiting 块: %v", body)
	}
	runners, ok := waiting["runners"].([]any)
	if !ok {
		t.Fatalf("waiting.runners 必须是数组（空队列应为 []，不能是 null）: %#v", waiting["runners"])
	}
	if total, _ := waiting["total"].(float64); total == 0 && len(runners) != 0 {
		t.Fatalf("waiting.total=0 时 runners 应为 []，得到 %v", runners)
	}
}

func TestITIssue378ClustersCursorPagination(t *testing.T) {
	env := newAdminTestEnv(t)
	for i := 0; i < 3; i++ {
		name := uniqueAdminName("c378")
		payload := `{"name":"` + name + `","api_server":"https://10.0.0.9:6443","kubeconfig_key":"` + name + `.kubeconfig"}`
		rec := env.do(http.MethodPost, "/api/v1/admin/clusters", payload, "dev")
		requireStatus(t, rec, http.StatusCreated)
	}

	// 非法/未知查询参数必须 400 VALIDATION_ERROR JSON。
	for _, raw := range []string{"limit=0", "limit=201", "limit=abc", "cursor=xx", "bogus=1"} {
		rec := env.do(http.MethodGet, "/api/v1/clusters?"+raw, "", "dev")
		requireError(t, rec, http.StatusBadRequest, domain.CodeValidationError)
	}

	all, err := env.st.Clusters.List(context.Background(), nil)
	if err != nil {
		t.Fatalf("查全部集群: %v", err)
	}
	if len(all) <= 1 {
		t.Skip("库里只有一个集群，无法验证分页")
	}

	// limit=1 第一页：1 条 + has_more=true + next_cursor 非空。
	first := requireStatus(t, env.do(http.MethodGet, "/api/v1/clusters?limit=1", "", "dev"), http.StatusOK)
	if items, _ := first["items"].([]any); len(items) != 1 {
		t.Fatalf("limit=1 应回 1 条: %v", first)
	}
	if first["has_more"] != true {
		t.Fatalf("还有更多集群时 has_more 应为 true: %v", first)
	}
	if next, _ := first["next_cursor"].(string); next == "" {
		t.Fatalf("has_more=true 时 next_cursor 不能为空: %v", first)
	}

	// 沿 next_cursor 取完所有页：条数等于全量，且严格按 name 升序、无重复。
	var got []string
	cursor := ""
	for pages := 0; ; pages++ {
		if pages > 100 {
			t.Fatal("分页循环疑似不前进")
		}
		params := url.Values{"limit": {"200"}}
		if cursor != "" {
			params.Set("cursor", cursor)
		}
		body := requireStatus(t, env.do(http.MethodGet, "/api/v1/clusters?"+params.Encode(), "", "dev"), http.StatusOK)
		items, _ := body["items"].([]any)
		for _, it := range items {
			row, _ := it.(map[string]any)
			name, _ := row["name"].(string)
			got = append(got, name)
		}
		if body["has_more"] != true {
			if body["next_cursor"] != nil {
				t.Fatalf("has_more=false 时 next_cursor 应为 null: %v", body)
			}
			break
		}
		next, _ := body["next_cursor"].(string)
		if next == "" || next == cursor {
			t.Fatalf("has_more=true 时 next_cursor 非法: %q", next)
		}
		cursor = next
	}
	want := make([]string, 0, len(all))
	for _, c := range all {
		want = append(want, c.Name)
	}
	sort.Strings(want)
	if len(got) != len(want) {
		t.Fatalf("分页取到 %d 个集群，全量是 %d 个", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("集群分页顺序/内容异常：第 %d 个是 %q，期望 %q", i, got[i], want[i])
		}
	}
}
