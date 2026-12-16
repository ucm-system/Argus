package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

// requireValidationFailure 断言 err 是 400 对应的 VALIDATION_ERROR FailureError。
func requireValidationFailure(t *testing.T, err error) {
	t.Helper()
	var fe *domain.FailureError
	if !errors.As(err, &fe) {
		t.Fatalf("err = %v，期望 *domain.FailureError", err)
	}
	if fe.Failure.Code != domain.CodeValidationError {
		t.Fatalf("code = %q，期望 %s（message=%s）", fe.Failure.Code, domain.CodeValidationError, fe.Failure.Message)
	}
}

// #380：Task 过滤参数解码后的非法 UTF-8、NUL、控制字符与非法百分号编码必须 400，
// 而不是传到 PostgreSQL 后变成 500 INTERNAL_ERROR。
func TestIssue380TaskFilterRejectsInvalidQueryText(t *testing.T) {
	cases := []string{
		"submitter=%00",
		"runner=%00",
		"runner=%ff",
		"status=%00",
		"cursor=%00",
		"limit=%00",
		"page_size=%ff",
		"submitter=alice%00bob",
		"submitter=a%0Ab",
		"submitter=a%0Db",
		"submitter=a%09b",
		"submitter=a%7Fb",
		"submitter=%C2%80",     // C1 控制字符 U+0080
		"submitter=%C3%28",     // 非法 UTF-8 续字节
		"submitter=%E5%BC",     // 截断的多字节 UTF-8
		"%00=1",                // 键里的 NUL
		"foo%FF=1",             // 键里的非法 UTF-8
		"submitter=%zz",        // 非法百分号编码
		"submitter=1;runner=2", // 分号不是合法分隔符
	}
	for _, raw := range cases {
		t.Run(raw, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/api/v1/tasks", nil)
			r.URL.RawQuery = raw
			_, _, _, err := parseTaskFilter(r)
			requireValidationFailure(t, err)
		})
	}
}

// #380：HTTP 边界上 tasks 列表与 facets 对同样的非法过滤值都返回 400 JSON 信封。
func TestIssue380HTTPValidationErrorEnvelope(t *testing.T) {
	srv := newBareServer(t, nil)
	for _, target := range []string{
		"/api/v1/tasks?submitter=%00",
		"/api/v1/tasks?runner=%00",
		"/api/v1/tasks?runner=%ff",
		"/api/v1/tasks/facets?submitter=%00",
		"/api/v1/tasks/facets?runner=%ff",
	} {
		t.Run(target, func(t *testing.T) {
			body := requireJSONError(t, bareDo(t, srv, http.MethodGet, target, "", nil),
				http.StatusBadRequest, domain.CodeValidationError)
			detail, _ := body["detail"].(map[string]any)
			if detail["param"] == "" || detail["param"] == nil {
				t.Fatalf("detail.param 应指明出问题的查询参数: %v", body["detail"])
			}
		})
	}
}

// #380：正常的 Unicode 过滤值（URL 编码或原文）必须继续生效。
func TestIssue380UnicodeFiltersStillWork(t *testing.T) {
	cases := []struct {
		raw         string
		wantSubmit  []string
		wantRunners []string
	}{
		{raw: "submitter=%E5%BC%A0%E4%B8%89&runner=%E6%A8%A1%E5%9E%8B&limit=10",
			wantSubmit: []string{"user:张三"}, wantRunners: []string{"模型"}},
		{raw: "submitter=张三&runner=模型",
			wantSubmit: []string{"user:张三"}, wantRunners: []string{"模型"}},
		{raw: "submitter=user:%E7%94%A8%E6%88%B7&runner=r%20one",
			wantSubmit: []string{"user:用户"}, wantRunners: []string{"r one"}},
	}
	for _, tc := range cases {
		r := httptest.NewRequest(http.MethodGet, "/api/v1/tasks", nil)
		r.URL.RawQuery = tc.raw
		f, _, _, err := parseTaskFilter(r)
		if err != nil {
			t.Fatalf("正常 Unicode 查询 %q 被拒: %v", tc.raw, err)
		}
		if strings.Join(f.Submitters, ",") != strings.Join(tc.wantSubmit, ",") {
			t.Fatalf("query %q: submitters = %v，期望 %v", tc.raw, f.Submitters, tc.wantSubmit)
		}
		if strings.Join(f.Runners, ",") != strings.Join(tc.wantRunners, ",") {
			t.Fatalf("query %q: runners = %v，期望 %v", tc.raw, f.Runners, tc.wantRunners)
		}
	}
}

// #378（1）：offset 分页的 next_cursor 恒为 null；游标分页仍回 next_cursor。
func TestIssue378TaskListResponsePaginationContract(t *testing.T) {
	items := []taskDTO{{ID: "t-1"}, {ID: "t-2"}}

	offset := taskListResponse(items, 1, 5, 7, "opaque-next")
	if offset.NextCursor != nil {
		t.Fatalf("offset 分页 next_cursor 必须为 null，得到 %q", *offset.NextCursor)
	}
	if !offset.HasMore {
		t.Fatal("offset 分页还有下一页时 has_more 应为 true")
	}
	if offset.Total == nil || *offset.Total != 7 || offset.Page == nil || *offset.Page != 1 ||
		offset.PageSize == nil || *offset.PageSize != 5 {
		t.Fatalf("offset 分页 total/page/page_size 异常: %+v", offset)
	}
	raw, err := json.Marshal(offset)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if !strings.Contains(string(raw), `"next_cursor":null`) {
		t.Fatalf("offset 分页 JSON 应显式包含 next_cursor:null: %s", raw)
	}

	cursor := taskListResponse(items, 0, 0, 0, "opaque-next")
	if cursor.NextCursor == nil || *cursor.NextCursor != "opaque-next" {
		t.Fatalf("游标分页应回 next_cursor=self，得到 %v", cursor.NextCursor)
	}
	if !cursor.HasMore {
		t.Fatal("游标分页有下一页时 has_more 应为 true")
	}
	if cursor.Total != nil || cursor.Page != nil || cursor.PageSize != nil {
		t.Fatalf("游标分页不应回 total/page/page_size: %+v", cursor)
	}

	last := taskListResponse(items, 0, 0, 0, "")
	if last.NextCursor != nil || last.HasMore {
		t.Fatalf("游标末页应 next_cursor=null、has_more=false: %+v", last)
	}
}

// #378（2）：空 waiting.runners 必须是 []（不是 null）。
func TestIssue378WaitingRunnersIsEmptyArray(t *testing.T) {
	empty := nonNilWaitingRunners(nil)
	if empty == nil || len(empty) != 0 {
		t.Fatalf("nil 输入应归一为空数组，得到 %#v", empty)
	}
	raw, err := json.Marshal(map[string]any{"runners": empty})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if !strings.Contains(string(raw), `"runners":[]`) {
		t.Fatalf("空 waiting.runners 应序列化成 []: %s", raw)
	}
	rows := []store.WaitingRunner{{TaskID: "t-1", AttemptNo: 1, Seq: 1}}
	if got := nonNilWaitingRunners(rows); len(got) != 1 || got[0].TaskID != "t-1" {
		t.Fatalf("非空输入被改写: %#v", got)
	}
}

// #378（3）：/clusters 的 cursor/limit 校验与 openapi Limit(1..200) 一致。
func TestIssue378ClusterListQueryValidation(t *testing.T) {
	valid := []struct {
		raw        string
		wantLimit  int
		wantCursor string
	}{
		{raw: "", wantLimit: 50},
		{raw: "limit=1", wantLimit: 1},
		{raw: "limit=200", wantLimit: 200},
		{raw: "limit=17&cursor=abc", wantLimit: 17, wantCursor: "abc"},
		{raw: "cursor=abc", wantLimit: 50, wantCursor: "abc"},
	}
	for _, tc := range valid {
		q, err := url.ParseQuery(tc.raw)
		if err != nil {
			t.Fatalf("parse %q: %v", tc.raw, err)
		}
		limit, cursor, err := parseClusterListQuery(q)
		if err != nil || limit != tc.wantLimit || cursor != tc.wantCursor {
			t.Fatalf("query %q: limit=%d cursor=%q err=%v，期望 limit=%d cursor=%q",
				tc.raw, limit, cursor, err, tc.wantLimit, tc.wantCursor)
		}
	}

	for _, raw := range []string{
		"limit=0", "limit=201", "limit=abc", "limit=1.5", "limit=-1", "limit=",
		"bogus=1", "page=1", "sort=name", "status=running",
	} {
		q, err := url.ParseQuery(raw)
		if err != nil {
			t.Fatalf("parse %q: %v", raw, err)
		}
		_, _, err = parseClusterListQuery(q)
		requireValidationFailure(t, err)
	}
}

// #378（3）：/clusters 的 HTTP 边界对非法 limit/cursor 与未知参数回 400 JSON。
func TestIssue378ClustersHTTPValidationErrorEnvelope(t *testing.T) {
	srv := newBareServer(t, nil)
	for _, target := range []string{
		"/api/v1/clusters?limit=0",
		"/api/v1/clusters?limit=201",
		"/api/v1/clusters?limit=abc",
		"/api/v1/clusters?limit=",
		"/api/v1/clusters?cursor=xx",
		"/api/v1/clusters?bogus=1",
		"/api/v1/clusters?limit=%00",
		"/api/v1/clusters?cursor=%ff",
	} {
		t.Run(target, func(t *testing.T) {
			requireJSONError(t, bareDo(t, srv, http.MethodGet, target, "", nil),
				http.StatusBadRequest, domain.CodeValidationError)
		})
	}
}
