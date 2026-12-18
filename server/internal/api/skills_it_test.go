package api

// Skill 库集成测试（D-91；真 PG）。
// 覆盖：生命周期（draft→published→deprecated→再发布）、已发布只读面（草稿不可见）、
// 版本不可变、元数据与检索、审计、RBAC、校验、试点种子。

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/store"
)

func uniqueSkillSlug(prefix string) string {
	return fmt.Sprintf("%s-%d-%d", strings.ToLower(prefix), time.Now().UnixNano()%1e9, adminNameSeq.Add(1))
}

func makeTestSkillZip(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("创建 ZIP 成员 %s: %v", name, err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatalf("写入 ZIP 成员 %s: %v", name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("关闭 ZIP: %v", err)
	}
	return buf.Bytes()
}

func importSkillZipRequest(t *testing.T, e *adminTestEnv, subject string, fields map[string]string, zipName string, zipData []byte) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatalf("写 multipart 字段 %s: %v", k, err)
		}
	}
	fw, err := mw.CreateFormFile("file", zipName)
	if err != nil {
		t.Fatalf("创建 multipart file: %v", err)
	}
	if _, err := fw.Write(zipData); err != nil {
		t.Fatalf("写 multipart file: %v", err)
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("关闭 multipart: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/skills/import", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if subject == "" {
		subject = "dev"
	}
	req.Header.Set("Authorization", "Bearer "+subject)
	rec := httptest.NewRecorder()
	e.srv.Handler().ServeHTTP(rec, req)
	return rec
}

func skillCreateBody(slug string, overrides map[string]any) string {
	m := map[string]any{
		"slug":    slug,
		"title":   "部署指南",
		"summary": "如何正确使用 Runner 的要点",
		"kind":    "deploy",
		"owner":   "平台组",
		"runners": []string{"genet-deploy"},
		"tags":    []string{"deploy", "genet"},
		"content": "# 标题\n\n正文第一版\n",
		"refs":    []map[string]any{{"kind": "deploy_yaml", "ref": "dye_demo", "label": "部署 YAML 示例"}},
		"note":    "首版",
	}
	for k, v := range overrides {
		m[k] = v
	}
	b, _ := json.Marshal(m)
	return string(b)
}

func skillVersionBody(content string, refs []map[string]any, note string) string {
	b, _ := json.Marshal(map[string]any{"content": content, "refs": refs, "note": note})
	return string(b)
}

func listItemByID(list map[string]any, id string) map[string]any {
	items, _ := list["items"].([]any)
	for _, it := range items {
		if m, _ := it.(map[string]any); m != nil && m["id"] == id {
			return m
		}
	}
	return nil
}

func requireIssue(t *testing.T, body map[string]any, path, code string) {
	t.Helper()
	issues, _ := detailOf(t, body)["issues"].([]any)
	for _, it := range issues {
		if m, _ := it.(map[string]any); m != nil && m["path"] == path && m["code"] == code {
			return
		}
	}
	t.Fatalf("期望 issue path=%s code=%s，实际 %v", path, code, issues)
}

// TestSkills_LifecyclePublishedSurfaceAndAudit 覆盖完整生命周期 + Agent 只读面只回已发布版本 + 审计。
func TestSkills_LifecyclePublishedSurfaceAndAudit(t *testing.T) {
	e := newAdminTestEnv(t)
	slug := uniqueSkillSlug("deploy-guide")

	// 建 Skill：v1 落库，状态 draft。
	rec := e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug, nil), "ops")
	created := requireStatus(t, rec, http.StatusCreated)
	id, _ := created["id"].(string)
	if id == "" {
		t.Fatalf("响应缺少 id: %v", created)
	}
	if created["status"] != "draft" || created["latest_version"] != float64(1) {
		t.Fatalf("新建应为 draft + latest_version=1: %v", created)
	}
	if created["published_version"] != nil {
		t.Fatalf("新建不应有 published_version: %v", created)
	}
	if created["slug"] != slug || created["kind"] != "deploy" || created["owner"] != "平台组" {
		t.Fatalf("元数据不对: %v", created)
	}

	// 管理面列表：默认含草稿；status=published 不含；runner 过滤命中。
	list := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills?status=draft&runner=genet-deploy", "", "viewer"), http.StatusOK)
	if listItemByID(list, id) == nil {
		t.Fatalf("管理面列表应包含草稿 %s: %v", id, list)
	}
	list = requireStatus(t, e.do(http.MethodGet, "/api/v1/skills?status=published", "", "viewer"), http.StatusOK)
	if listItemByID(list, id) != nil {
		t.Fatal("草稿不应出现在 status=published 的管理面列表")
	}

	// Agent 只读面：草稿不可见（列表与详情都不可见）。
	rec = e.do(http.MethodGet, "/api/v1/skills/published?runner=genet-deploy", "", "viewer")
	pubList := requireStatus(t, rec, http.StatusOK)
	if listItemByID(pubList, id) != nil {
		t.Fatal("草稿不应出现在 /skills/published 列表")
	}
	rec = e.do(http.MethodGet, "/api/v1/skills/published/"+slug, "", "viewer")
	requireError(t, rec, http.StatusNotFound, "NOT_FOUND")

	// 管理面详情：版本元数据不含 content；单版本端点含 content 与 refs。
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id, "", "viewer")
	detail := requireStatus(t, rec, http.StatusOK)
	versions, _ := detail["versions"].([]any)
	if len(versions) != 1 {
		t.Fatalf("详情应回 1 个版本: %v", detail)
	}
	v1Meta := versions[0].(map[string]any)
	if _, has := v1Meta["content"]; has {
		t.Fatalf("详情版本列表不应带 content 正文: %v", v1Meta)
	}
	if sha, _ := v1Meta["sha256"].(string); len(sha) != 64 {
		t.Fatalf("sha256 应为 64 位 hex: %v", v1Meta)
	}
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1", "", "viewer")
	v1 := requireStatus(t, rec, http.StatusOK)
	v1Content, _ := v1["content"].(string)
	if !strings.Contains(v1Content, "# 标题\n\n正文第一版\n") {
		t.Fatalf("v1 正文不对: %v", v1["content"])
	}
	// D-93：只写 Markdown 正文时按元数据自动补齐 Agent Skills 规范 frontmatter。
	if !strings.HasPrefix(v1Content, "---\n") || !strings.Contains(v1Content, "name: "+slug+"\n") ||
		!strings.Contains(v1Content, "description:") {
		t.Fatalf("v1 SKILL.md 应自动补齐规范 frontmatter: %q", v1Content)
	}
	if files, _ := v1["files"].([]any); len(files) != 0 {
		t.Fatalf("没有附加文件时 files 应为空数组: %v", v1["files"])
	}
	if refs, _ := v1["refs"].([]any); len(refs) != 1 {
		t.Fatalf("v1 refs 应回 1 条: %v", v1)
	}

	// 追加 v2（不可变：v1 不变、版本号递增）；此时仍为草稿。
	rec = e.do(http.MethodPost, "/api/v1/skills/"+id+"/versions",
		skillVersionBody("# v2\n\n第二版\n", []map[string]any{{"kind": "deploy_yaml", "ref": "dye_x"}}, "第二版"), "ops")
	v2 := requireStatus(t, rec, http.StatusCreated)
	v2Content, _ := v2["content"].(string)
	if v2["version"] != float64(2) || !strings.Contains(v2Content, "# v2\n\n第二版\n") {
		t.Fatalf("v2 不对: %v", v2)
	}
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1", "", "viewer")
	if again := requireStatus(t, rec, http.StatusOK); again["content"] != v1Content {
		t.Fatal("追加版本后 v1 正文被改写（版本必须不可变）")
	}
	requireError(t, e.do(http.MethodGet, "/api/v1/skills/published/"+slug, "", "viewer"),
		http.StatusNotFound, "NOT_FOUND")

	// 发布 v2：Agent 只读面立即可见且返回 v2 正文（不是 metadata-only）。
	rec = e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":2}`, "ops")
	published := requireStatus(t, rec, http.StatusOK)
	if published["status"] != "published" || published["published_version"] != float64(2) {
		t.Fatalf("发布 v2 后状态不对: %v", published)
	}
	pubList = requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/published?runner=genet-deploy", "", "viewer"), http.StatusOK)
	if item := listItemByID(pubList, id); item == nil || item["published_version"] != float64(2) {
		t.Fatalf("已发布列表应含该 Skill 且 published_version=2: %v", item)
	}
	rec = e.do(http.MethodGet, "/api/v1/skills/published/"+slug, "", "viewer")
	pubDetail := requireStatus(t, rec, http.StatusOK)
	if pubDetail["source"] != "skill:"+slug+"@2" {
		t.Fatalf("source 应为 skill:<slug>@<version>: %v", pubDetail["source"])
	}
	pv := pubDetail["version"].(map[string]any)
	if pv["content"] != v2Content || pv["version"] != float64(2) {
		t.Fatalf("已发布详情应回 published_version 的正文: %v", pv)
	}
	sk := pubDetail["skill"].(map[string]any)
	if sk["owner"] != "平台组" || sk["slug"] != slug {
		t.Fatalf("已发布详情应带 owner/slug 元数据: %v", sk)
	}

	// 已发布状态下追加 v3：不自动上线，Agent 仍拿到 v2。
	rec = e.do(http.MethodPost, "/api/v1/skills/"+id+"/versions",
		skillVersionBody("# v3 draft candidate\n", nil, "未发布候选"), "ops")
	v3 := requireStatus(t, rec, http.StatusCreated)
	v3Content, _ := v3["content"].(string)
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id, "", "viewer")
	afterAppend := requireStatus(t, rec, http.StatusOK)["skill"].(map[string]any)
	if afterAppend["status"] != "published" || afterAppend["latest_version"] != float64(3) ||
		afterAppend["published_version"] != float64(2) {
		t.Fatalf("追加版本不应改 published_version: %v", afterAppend)
	}
	rec = e.do(http.MethodGet, "/api/v1/skills/published/"+slug, "", "viewer")
	if got := requireStatus(t, rec, http.StatusOK)["version"].(map[string]any)["content"]; got != v2Content {
		t.Fatalf("未发布的新版本不得对 Agent 可见，实际是 %v", got)
	}

	// 可以发布旧版本（钉版本 / 回滚）。
	rec = e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":1}`, "ops")
	if got := requireStatus(t, rec, http.StatusOK)["published_version"]; got != float64(1) {
		t.Fatalf("publish v1 应把 published_version 钉到 1: %v", got)
	}
	rec = e.do(http.MethodGet, "/api/v1/skills/published/"+slug, "", "viewer")
	if got := requireStatus(t, rec, http.StatusOK)["version"].(map[string]any)["content"]; got != v1Content {
		t.Fatalf("发布 v1 后 Agent 应拿到 v1 正文: %v", got)
	}

	// PATCH 只改元数据：不改版本、不改状态；D-101 起不再有 runner_version_range。
	rec = e.do(http.MethodPatch, "/api/v1/skills/"+id,
		`{"title":"新标题","summary":"新摘要","owner":"运维组","kind":"troubleshooting","tags":["troubleshoot"],"runners":["genet-deploy","aisbench-acc"]}`,
		"ops")
	patched := requireStatus(t, rec, http.StatusOK)
	if patched["title"] != "新标题" || patched["kind"] != "troubleshooting" || patched["owner"] != "运维组" {
		t.Fatalf("PATCH 元数据未生效: %v", patched)
	}
	if patched["latest_version"] != float64(3) || patched["published_version"] != float64(1) ||
		patched["status"] != "published" {
		t.Fatalf("PATCH 不应改版本/状态: %v", patched)
	}
	if _, exists := patched["runner_version_range"]; exists {
		t.Fatalf("runner_version_range 已移除，不应出现在响应: %v", patched)
	}
	// 只按 Runner 命中，不再有版本范围 / runner_version 过滤。
	matchList := requireStatus(t, e.do(http.MethodGet,
		"/api/v1/skills/published?runner=genet-deploy&runner_version=2.0.0", "", "viewer"), http.StatusOK)
	if listItemByID(matchList, id) == nil {
		t.Fatal("适用 Runner 命中即应返回，不应再被 runner_version 过滤")
	}
	missList := requireStatus(t, e.do(http.MethodGet,
		"/api/v1/skills/published?runner=other-runner", "", "viewer"), http.StatusOK)
	if listItemByID(missList, id) != nil {
		t.Fatal("未命中 runners 的 Runner 不应返回")
	}

	// 按标签 / 关键字检索。
	byTag := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/published?tag=troubleshoot", "", "viewer"), http.StatusOK)
	if listItemByID(byTag, id) == nil {
		t.Fatal("tag 过滤应命中")
	}
	byQ := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/published?q="+slug, "", "viewer"), http.StatusOK)
	if listItemByID(byQ, id) == nil {
		t.Fatal("q 过滤应命中 slug")
	}

	// 废弃：Agent 只读面不再返回；管理面仍可读（行与全部版本保留）。
	rec = e.do(http.MethodPost, "/api/v1/skills/"+id+"/deprecate", `{"note":"已过期，请用新版"}`, "ops")
	deprecated := requireStatus(t, rec, http.StatusOK)
	if deprecated["status"] != "deprecated" || deprecated["deprecated_note"] != "已过期，请用新版" {
		t.Fatalf("废弃状态不对: %v", deprecated)
	}
	rec = e.do(http.MethodGet, "/api/v1/skills/published/"+slug, "", "viewer")
	requireError(t, rec, http.StatusNotFound, "NOT_FOUND")
	depList := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/published?runner=genet-deploy", "", "viewer"), http.StatusOK)
	if listItemByID(depList, id) != nil {
		t.Fatal("已废弃 Skill 不应出现在已发布列表")
	}
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id, "", "viewer")
	if got := requireStatus(t, rec, http.StatusOK)["skill"].(map[string]any); got["status"] != "deprecated" {
		t.Fatalf("管理面仍应读到已废弃 Skill: %v", got)
	}
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/2", "", "viewer")
	if got := requireStatus(t, rec, http.StatusOK)["content"]; got != v2Content {
		t.Fatalf("废弃后历史版本正文必须仍可读: %v", got)
	}

	// 已废弃 → 再次 publish 可重新启用，且清掉废弃标记。
	rec = e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":3}`, "ops")
	republished := requireStatus(t, rec, http.StatusOK)
	if republished["status"] != "published" || republished["published_version"] != float64(3) ||
		republished["deprecated_at"] != nil || republished["deprecated_note"] != nil {
		t.Fatalf("重新发布应重新启用并清掉废弃标记: %v", republished)
	}
	rec = e.do(http.MethodGet, "/api/v1/skills/published/"+slug, "", "viewer")
	if got := requireStatus(t, rec, http.StatusOK)["version"].(map[string]any)["content"]; got != v3Content {
		t.Fatalf("重新发布后 Agent 应拿到 v3 正文: %v", got)
	}

	// 草稿不能直接废弃（409）。
	draftSlug := uniqueSkillSlug("draft-only")
	rec = e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(draftSlug, nil), "ops")
	draftID := requireStatus(t, rec, http.StatusCreated)["id"].(string)
	requireError(t, e.do(http.MethodPost, "/api/v1/skills/"+draftID+"/deprecate", `{}`, "ops"),
		http.StatusConflict, "CONFLICT")

	// 审计：创建 / 追加版本 / 发布 / 元数据更新 / 废弃都留痕，对象类型=skill、对象 id 归属正确。
	rows := e.auditRows(store.AuditFilter{ObjectType: objectTypeSkill, ObjectID: id})
	seen := map[string]bool{}
	sawVersion2 := false
	for _, a := range rows {
		seen[a.Action] = true
		if a.Action == actionSkillVersionAdded {
			var detail map[string]any
			if err := json.Unmarshal(a.Detail, &detail); err == nil && detail["version"] == float64(2) {
				sawVersion2 = true
			}
		}
	}
	for _, want := range []string{actionSkillCreated, actionSkillUpdated, actionSkillVersionAdded,
		actionSkillPublished, actionSkillDeprecated} {
		if !seen[want] {
			t.Fatalf("审计缺少 %s（实际 %v）", want, seen)
		}
	}
	if !sawVersion2 {
		t.Fatal("skill_version_added 审计应带 version=2")
	}
}

// TestSkills_ValidationAndErrors 覆盖 400（必填 / 枚举 / 超限 / 非法约束 / PATCH 禁改字段）与 404/409。
func TestSkills_ValidationAndErrors(t *testing.T) {
	e := newAdminTestEnv(t)
	slug := uniqueSkillSlug("valid")

	base := map[string]any{
		"slug": slug, "title": "t", "summary": "s", "kind": "runner", "owner": "o",
		"runners": []string{"genet-deploy"}, "tags": []string{"a"}, "content": "# x\n",
	}
	cases := []struct {
		label  string
		mutate func(m map[string]any)
		path   string
		code   string
	}{
		{"slug 为空", func(m map[string]any) { m["slug"] = "  " }, "slug", "REQUIRED"},
		{"slug 非法", func(m map[string]any) { m["slug"] = "Bad_Slug" }, "slug", "INPUT_SYNTAX"},
		{"title 为空", func(m map[string]any) { m["title"] = " " }, "title", "REQUIRED"},
		{"summary 超长", func(m map[string]any) { m["summary"] = strings.Repeat("s", 501) }, "summary", "TOO_LONG"},
		{"kind 非法", func(m map[string]any) { m["kind"] = "unknown" }, "kind", "ENUM"},
		{"owner 为空", func(m map[string]any) { m["owner"] = "" }, "owner", "REQUIRED"},
		{"content 为空", func(m map[string]any) { m["content"] = " \n " }, "content", "REQUIRED"},
		{"content 超 200KiB", func(m map[string]any) { m["content"] = strings.Repeat("a", 200*1024+1) }, "content", "INPUT_TOO_LARGE"},
		{"note 超长", func(m map[string]any) { m["note"] = strings.Repeat("n", 501) }, "note", "TOO_LONG"},
		{"runner 非法", func(m map[string]any) { m["runners"] = []string{"Bad_Runner"} }, "runners[0]", "INPUT_SYNTAX"},
		{"runner 为空", func(m map[string]any) { m["runners"] = []string{" "} }, "runners[0]", "REQUIRED"},
		{"tag 超长", func(m map[string]any) { m["tags"] = []string{strings.Repeat("t", 51)} }, "tags[0]", "TOO_LONG"},
		{"refs kind 非法", func(m map[string]any) { m["refs"] = []map[string]any{{"kind": "nope", "ref": "x"}} }, "refs[0].kind", "ENUM"},
		{"refs ref 为空", func(m map[string]any) { m["refs"] = []map[string]any{{"kind": "deploy_yaml", "ref": " "}} }, "refs[0].ref", "REQUIRED"},
		{"refs label 超长", func(m map[string]any) {
			m["refs"] = []map[string]any{{"kind": "deploy_yaml", "ref": "x", "label": strings.Repeat("l", 201)}}
		}, "refs[0].label", "TOO_LONG"},
		{"SKILL.md name 与 slug 不一致", func(m map[string]any) {
			m["content"] = "---\nname: other-skill\ndescription: 说明\n---\n\n# x\n"
		}, "content.name", "INPUT_SYNTAX"},
		{"SKILL.md 缺 description", func(m map[string]any) {
			m["content"] = fmt.Sprintf("---\nname: %s\n---\n\n# x\n", slug)
		}, "content.description", "REQUIRED"},
		{"SKILL.md frontmatter 未闭合", func(m map[string]any) {
			m["content"] = "---\nname: " + slug + "\ndescription: d\n\n# x\n"
		}, "content", "INPUT_SYNTAX"},
		{"附加文件路径越界", func(m map[string]any) {
			m["files"] = []map[string]any{{"path": "../evil.sh", "content": "x"}}
		}, "files[0].path", "INPUT_SYNTAX"},
		{"附加文件不能是 SKILL.md", func(m map[string]any) {
			m["files"] = []map[string]any{{"path": "SKILL.md", "content": "x"}}
		}, "files[0].path", "INPUT_SYNTAX"},
		{"附加文件路径重复", func(m map[string]any) {
			m["files"] = []map[string]any{{"path": "scripts/run.sh", "content": "a"}, {"path": "scripts/run.sh", "content": "b"}}
		}, "files[1].path", "INPUT_SYNTAX"},
		{"附加文件含 NUL（二进制）", func(m map[string]any) {
			m["files"] = []map[string]any{{"path": "assets/logo.png", "content": "a\u0000b"}}
		}, "files[0].content", "INPUT_SYNTAX"},
		{"refs.kind=runner 已移除（Runner 关系只走 runners）", func(m map[string]any) {
			m["refs"] = []map[string]any{{"kind": "runner", "ref": "genet-deploy"}}
		}, "refs[0].kind", "ENUM"},
	}
	for _, c := range cases {
		m := map[string]any{}
		for k, v := range base {
			m[k] = v
		}
		c.mutate(m)
		b, _ := json.Marshal(m)
		rec := e.do(http.MethodPost, "/api/v1/skills", string(b), "ops")
		body := requireError(t, rec, http.StatusBadRequest, "VALIDATION_ERROR")
		requireIssue(t, body, c.path, c.code)
	}

	// 正例创建成功。
	rec := e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug, nil), "ops")
	created := requireStatus(t, rec, http.StatusCreated)
	id := created["id"].(string)

	// 重复 slug → 409。
	requireError(t, e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug, nil), "ops"),
		http.StatusConflict, "CONFLICT")

	// PATCH 禁改字段：一律 400 UNSUPPORTED（不静默忽略）。
	for _, body := range []string{`{"content":"x"}`, `{"slug":"other"}`, `{"status":"published"}`, `{"refs":[]}`, `{"files":[]}`, `{"version":2}`, `{"note":"x"}`} {
		rec := e.do(http.MethodPatch, "/api/v1/skills/"+id, body, "ops")
		resp := requireError(t, rec, http.StatusBadRequest, "VALIDATION_ERROR")
		issues, _ := detailOf(t, resp)["issues"].([]any)
		ok := false
		for _, it := range issues {
			if m, _ := it.(map[string]any); m["code"] == "UNSUPPORTED" {
				ok = true
			}
		}
		if !ok {
			t.Fatalf("PATCH %s 应 400 UNSUPPORTED: %v", body, issues)
		}
	}
	// 被拒后版本/元数据未变。
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id, "", "viewer")
	if got := requireStatus(t, rec, http.StatusOK)["skill"].(map[string]any); got["latest_version"] != float64(1) || got["slug"] != slug {
		t.Fatalf("被拒的 PATCH 不应改动数据: %v", got)
	}

	// 发布 / 废弃的错误路径。
	requireError(t, e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":9}`, "ops"),
		http.StatusNotFound, "NOT_FOUND")
	requireError(t, e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":0}`, "ops"),
		http.StatusBadRequest, "VALIDATION_ERROR")
	requireError(t, e.do(http.MethodPost, "/api/v1/skills/sk_missing/publish", `{"version":1}`, "ops"),
		http.StatusNotFound, "NOT_FOUND")
	requireError(t, e.do(http.MethodPost, "/api/v1/skills/"+id+"/deprecate", `{}`, "ops"),
		http.StatusConflict, "CONFLICT")
	requireError(t, e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/abc", "", "viewer"),
		http.StatusBadRequest, "VALIDATION_ERROR")
	requireError(t, e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/2", "", "viewer"),
		http.StatusNotFound, "NOT_FOUND")
	requireError(t, e.do(http.MethodGet, "/api/v1/skills/sk_missing", "", "viewer"),
		http.StatusNotFound, "NOT_FOUND")
	requireError(t, e.do(http.MethodGet, "/api/v1/skills/published/no-such-skill", "", "viewer"),
		http.StatusNotFound, "NOT_FOUND")

	// 查询参数校验。
	for _, q := range []string{
		"status=bogus", "kind=bogus", "runner=Bad_Runner",
		"ref_kind=deploy_yaml", "ref_kind=bogus&ref=x",
	} {
		rec := e.do(http.MethodGet, "/api/v1/skills?"+q, "", "viewer")
		requireError(t, rec, http.StatusBadRequest, "VALIDATION_ERROR")
		if q == "status=bogus" {
			// 已发布面固定 status=published，不接受 status 过滤参数（未知参数按惯例忽略）。
			continue
		}
		rec = e.do(http.MethodGet, "/api/v1/skills/published?"+q, "", "viewer")
		requireError(t, rec, http.StatusBadRequest, "VALIDATION_ERROR")
	}
}

// TestSkills_RBAC 钉住 07 §2.3：读 viewer+、写 operator+（oidc 环境，dev 恒 admin 验不了）。
func TestSkills_RBAC(t *testing.T) {
	idp := newFakeIdP(t, "testplane")
	srv, _, cleanup := oidcTestServer(t, idp)
	defer cleanup()

	token := func(groups []string, sub string) string {
		return idp.signToken(map[string]any{
			"iss": idp.base(), "sub": sub, "aud": idp.client,
			"groups": groups,
			"exp":    time.Now().Add(5 * time.Minute).Unix(),
		})
	}
	operator := token([]string{"tp-ops"}, "ops-bob")
	viewer := token([]string{"tp-viewers"}, "view-carol")

	do := func(method, path, body, bearer string) *httptest.ResponseRecorder {
		var rdr io.Reader
		if body != "" {
			rdr = strings.NewReader(body)
		}
		req := httptest.NewRequest(method, path, rdr)
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Authorization", "Bearer "+bearer)
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	slug := uniqueSkillSlug("rbac")
	for _, path := range []string{"/api/v1/skills", "/api/v1/skills/published"} {
		if rec := do(http.MethodGet, path, "", viewer); rec.Code != http.StatusOK {
			t.Fatalf("viewer GET %s 应 200，得到 %d\nbody=%s", path, rec.Code, rec.Body.String())
		}
	}
	writeCases := []struct{ method, path, body string }{
		{http.MethodPost, "/api/v1/skills", skillCreateBody(slug, nil)},
		{http.MethodPatch, "/api/v1/skills/sk_x", `{"title":"x"}`},
		{http.MethodPost, "/api/v1/skills/sk_x/versions", skillVersionBody("# x\n", nil, "")},
		{http.MethodPost, "/api/v1/skills/sk_x/publish", `{"version":1}`},
		{http.MethodPost, "/api/v1/skills/sk_x/deprecate", `{}`},
		{http.MethodPut, "/api/v1/skills/sk_x/versions/1", `{"content":"# x\n"}`},
		{http.MethodDelete, "/api/v1/skills/sk_x/versions/1", ""},
		{http.MethodPost, "/api/v1/skills/import", ""},
	}
	for _, c := range writeCases {
		rec := do(c.method, c.path, c.body, viewer)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("viewer %s %s 应 403，得到 %d\nbody=%s", c.method, c.path, rec.Code, rec.Body.String())
		}
	}

	// operator 可写：创建 → 发布 → viewer 可读已发布正文。
	rec := do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug, nil), operator)
	if rec.Code != http.StatusCreated {
		t.Fatalf("operator POST /skills 应 201，得到 %d\nbody=%s", rec.Code, rec.Body.String())
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil || created.ID == "" {
		t.Fatalf("解析创建响应失败: %v body=%s", err, rec.Body.String())
	}
	rec = do(http.MethodPost, "/api/v1/skills/"+created.ID+"/publish", `{"version":1}`, operator)
	if rec.Code != http.StatusOK {
		t.Fatalf("operator publish 应 200，得到 %d\nbody=%s", rec.Code, rec.Body.String())
	}
	rec = do(http.MethodGet, "/api/v1/skills/published/"+slug, "", viewer)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "正文第一版") {
		t.Fatalf("viewer 读已发布 Skill 应 200 且含正文，得到 %d\nbody=%s", rec.Code, rec.Body.String())
	}
	rec = do(http.MethodPost, "/api/v1/skills/"+created.ID+"/deprecate", `{}`, operator)
	if rec.Code != http.StatusOK {
		t.Fatalf("operator deprecate 应 200，得到 %d\nbody=%s", rec.Code, rec.Body.String())
	}
}

// TestSkills_PilotSeeds 验证种子：两份试点 Skill 已发布且可被 Agent 只读面按 Runner 取得。
func TestSkills_PilotSeeds(t *testing.T) {
	e := newAdminTestEnv(t)

	for _, c := range []struct {
		runner string
		slug   string
	}{
		{"genet-deploy", "genet-deploy"},
		{"aisbench-acc", "aisbench-acc-perf-sla"},
		{"aisbench-perf", "aisbench-acc-perf-sla"},
		{"aisbench-sla", "aisbench-acc-perf-sla"},
	} {
		rec := e.do(http.MethodGet, "/api/v1/skills/published?runner="+c.runner, "", "viewer")
		list := requireStatus(t, rec, http.StatusOK)
		found := false
		items, _ := list["items"].([]any)
		for _, it := range items {
			if m, _ := it.(map[string]any); m != nil && m["slug"] == c.slug && m["status"] == "published" {
				found = true
			}
		}
		if !found {
			t.Fatalf("试点 Skill %s 应可通过 runner=%s 在已发布面检索到: %v", c.slug, c.runner, items)
		}
	}

	rec := e.do(http.MethodGet, "/api/v1/skills/published/genet-deploy", "", "viewer")
	detail := requireStatus(t, rec, http.StatusOK)
	v := detail["version"].(map[string]any)
	content, _ := v["content"].(string)
	if len(content) < 200 || !strings.Contains(content, "genet-deploy") {
		t.Fatalf("genet-deploy 试点正文过短或不是 Markdown 内容: len=%d", len(content))
	}
	if refs, _ := v["refs"].([]any); len(refs) == 0 {
		t.Fatal("试点 Skill 应带有关联对象引用")
	}
	// D-93：试点 genet-deploy 是 Agent Skills 多文件包，带一个随附脚本（清单，不含 content）。
	if files, _ := v["files"].([]any); len(files) != 1 || files[0].(map[string]any)["path"] != "scripts/check-placeholders.sh" {
		t.Fatalf("试点 genet-deploy 应带 scripts/check-placeholders.sh 附加文件: %v", v["files"])
	}
	if files, _ := v["files"].([]any); len(files) > 0 {
		if _, has := files[0].(map[string]any)["content"]; has {
			t.Fatal("已发布面 files 清单不应带 content")
		}
	}
}

// TestSkills_DiscoverabilityHints 覆盖 D-91 可发现性增强：
// /meta 能力标记、Runner 目录/详情的 related_skills（按版本范围过滤、跳过草稿）、
// 提交校验失败 detail.related_skills 提示（不改变 VALIDATION_ERROR 判定）。
func TestSkills_DiscoverabilityHints(t *testing.T) {
	e := newAdminTestEnv(t)

	// /meta：features.skill_library + agent_caps.skills 给出只读入口与工具名。
	meta := requireStatus(t, e.do(http.MethodGet, "/api/v1/meta", "", "viewer"), http.StatusOK)
	features, _ := meta["features"].(map[string]any)
	if features["skill_library"] != true {
		t.Fatalf("meta.features.skill_library 应为 true: %v", meta["features"])
	}
	caps, _ := meta["agent_caps"].(map[string]any)
	skillCap, _ := caps["skills"].(map[string]any)
	if skillCap["published_only"] != true || skillCap["list"] != "/api/v1/skills/published" {
		t.Fatalf("meta.agent_caps.skills 不对: %v", caps["skills"])
	}
	if tools, _ := skillCap["mcp_tools"].([]any); len(tools) != 3 {
		t.Fatalf("meta.agent_caps.skills.mcp_tools 应含 3 个工具: %v", skillCap["mcp_tools"])
	}
	if f, _ := skillCap["file"].(string); f != "/api/v1/skills/published/{slug}/files?path=" {
		t.Fatalf("meta.agent_caps.skills.file = %v", skillCap["file"])
	}
	if p, _ := skillCap["package"].(string); p != "/api/v1/skills/published/{slug}/package.zip" {
		t.Fatalf("meta.agent_caps.skills.package = %v", skillCap["package"])
	}

	// 注册 Runner 目录行（真实目录端点读 runners 表，不走 fake catalog）。
	upsertRunner := func(name, version, sha string) {
		t.Helper()
		row := &store.Runner{
			Name: name, Version: version, Role: "test", OnFailure: "continue",
			Entry: []byte(`["/runner/run.sh"]`), InputFormat: "jsonl",
			Image:       "registry/argus/" + name + ":" + version,
			Resources:   []byte(`{"cpu":"1","memory":"512Mi"}`),
			Concurrency: []byte(`{}`), Mounts: []byte(`[]`), K8s: []byte(`{}`),
			Parameters: []byte(`[]`), Exports: []byte(`[]`), Consumes: []byte(`[]`),
			EnvDecl: []byte(`{}`), SourceFile: "runners/" + name + "/runner.yaml",
			ContentSHA: sha, RegisteredBy: "it",
		}
		if err := e.st.Runners.Upsert(context.Background(), nil, row); err != nil {
			t.Fatalf("upsert runner %s: %v", name, err)
		}
	}
	upsertRunner("aisbench-acc", "1.0.0", "hintsha-aisbench")

	findHint := func(hints []any, slug string) map[string]any {
		t.Helper()
		for _, h := range hints {
			if m, _ := h.(map[string]any); m != nil && m["slug"] == slug {
				return m
			}
		}
		return nil
	}

	// Runner 详情：related_skills 含试点 aisbench 指南（已发布摘要，不含 content）。
	rec := e.do(http.MethodGet, "/api/v1/runners/aisbench-acc", "", "viewer")
	detail := requireStatus(t, rec, http.StatusOK)
	hints, _ := detail["related_skills"].([]any)
	hint := findHint(hints, "aisbench-acc-perf-sla")
	if hint == nil {
		t.Fatalf("Runner 详情 related_skills 应含 aisbench-acc-perf-sla: %v", detail["related_skills"])
	}
	if hint["published_version"] != float64(1) || hint["summary"] == "" || hint["title"] == "" {
		t.Fatalf("related_skills 摘要字段不完整: %v", hint)
	}
	if _, has := hint["content"]; has {
		t.Fatal("related_skills 不应包含 Skill 正文")
	}
	// 指定版本端点同样带按版本过滤的 related_skills。
	rec = e.do(http.MethodGet, "/api/v1/runners/aisbench-acc/versions/1.0.0", "", "viewer")
	versionDetail := requireStatus(t, rec, http.StatusOK)
	if h, _ := versionDetail["related_skills"].([]any); findHint(h, "aisbench-acc-perf-sla") == nil {
		t.Fatalf("Runner 指定版本详情 related_skills 应含 aisbench-acc-perf-sla: %v", versionDetail["related_skills"])
	}

	// Runner 列表：默认只回最新版本，条目同样带 related_skills。
	rec = e.do(http.MethodGet, "/api/v1/runners", "", "viewer")
	list := requireStatus(t, rec, http.StatusOK)
	items, _ := list["items"].([]any)
	foundListHint := false
	for _, it := range items {
		m, _ := it.(map[string]any)
		if m == nil || m["name"] != "aisbench-acc" {
			continue
		}
		h, _ := m["related_skills"].([]any)
		if findHint(h, "aisbench-acc-perf-sla") != nil {
			foundListHint = true
		}
	}
	if !foundListHint {
		t.Fatalf("Runner 列表条目应带 related_skills: %v", items)
	}

	// 草稿不进入 related_skills（即使 runner 名匹配）。
	draftSlug := uniqueSkillSlug("hint-draft")
	rec = e.do(http.MethodPost, "/api/v1/skills",
		skillCreateBody(draftSlug, map[string]any{"runners": []string{"hint-draft-runner"}}), "ops")
	requireStatus(t, rec, http.StatusCreated)
	upsertRunner("hint-draft-runner", "1.0.0", "hintsha-draft")
	rec = e.do(http.MethodGet, "/api/v1/runners/hint-draft-runner", "", "viewer")
	draftDetail := requireStatus(t, rec, http.StatusOK)
	if h, _ := draftDetail["related_skills"].([]any); len(h) != 0 {
		t.Fatalf("草稿不应进入 related_skills: %v", draftDetail["related_skills"])
	}

	// 提交校验失败：detail.related_skills 给出提示，但仍是 VALIDATION_ERROR + issues（校验判定不变）。
	badManifest := `{"task":{"name":"skill-hint-test","service":{"url":"http://127.0.0.1:1/v1","model_name":"m","model_path":"/models/m"},` +
		`"precheck":"off","runners":[{"name":"acc","runner":"aisbench-acc","version":"1.0.0",` +
		`"execution":{"profile":"k8s-npu"},"input":"{\"dataset\":123}\n"}]}}`
	rec = e.do(http.MethodPost, "/api/v1/tasks", badManifest, "ops")
	errBody := requireError(t, rec, http.StatusBadRequest, "VALIDATION_ERROR")
	detailMap := detailOf(t, errBody)
	issues, _ := detailMap["issues"].([]any)
	if len(issues) == 0 {
		t.Fatalf("校验失败仍应有 detail.issues: %v", detailMap)
	}
	errHints, _ := detailMap["related_skills"].([]any)
	if findHint(errHints, "aisbench-acc-perf-sla") == nil {
		t.Fatalf("提交校验失败应附带 related_skills 提示: %v", detailMap)
	}
}

// TestSkills_AgentSkillsPackageFiles 覆盖 D-93（Agent Skills 规范包）：
// SKILL.md frontmatter 严格校验、附加文件（scripts/ / references/ / assets/）不可变快照、
// progressive disclosure（清单不含 content，按需单文件端点）、草稿文件对 Agent 不可见、按发布版本切换。
func TestSkills_AgentSkillsPackageFiles(t *testing.T) {
	e := newAdminTestEnv(t)
	slug := uniqueSkillSlug("pkg-guide")
	skillMd := "---\nname: " + slug + "\ndescription: 带脚本的 Skill 包测试\nmetadata:\n  author: it\n---\n\n# 包正文\n"
	files := []map[string]any{
		{"path": "scripts/run.sh", "content": "#!/usr/bin/env bash\necho hi\n"},
		{"path": "references/REFERENCE.md", "content": "# 参考\n"},
		{"path": "assets/template.yaml", "content": "a: 1\n"},
	}
	rec := e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug, map[string]any{
		"content": skillMd, "files": files,
	}), "ops")
	created := requireStatus(t, rec, http.StatusCreated)
	id := created["id"].(string)

	// 管理面单版本读取：SKILL.md 原文 + files 按 path 升序，且带 content 供编辑器复制修改。
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1", "", "viewer")
	v1 := requireStatus(t, rec, http.StatusOK)
	if v1["content"] != skillMd {
		t.Fatalf("带 frontmatter 的 SKILL.md 应原样保存: %v", v1["content"])
	}
	gotFiles, _ := v1["files"].([]any)
	if len(gotFiles) != 3 {
		t.Fatalf("v1 files 应有 3 个: %v", v1["files"])
	}
	wantPaths := []string{"assets/template.yaml", "references/REFERENCE.md", "scripts/run.sh"}
	for i, want := range wantPaths {
		f := gotFiles[i].(map[string]any)
		if f["path"] != want {
			t.Fatalf("files[%d].path = %v，期望 %s（应按 path 升序）", i, f["path"], want)
		}
		if f["content"] == nil || f["content"] == "" || len(f["sha256"].(string)) != 64 || f["size_bytes"].(float64) <= 0 {
			t.Fatalf("管理面单版本 files[%d] 应带 content/size/sha256: %v", i, f)
		}
	}

	// 发布 v1：Agent 详情只回 SKILL.md 全文 + files 清单（不含附加文件 content）。
	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":1}`, "ops"), http.StatusOK)
	pub := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/published/"+slug, "", "viewer"), http.StatusOK)
	pv := pub["version"].(map[string]any)
	if pv["content"] != skillMd {
		t.Fatalf("已发布详情应带 SKILL.md 全文")
	}
	pubFiles, _ := pv["files"].([]any)
	if len(pubFiles) != 3 {
		t.Fatalf("已发布详情 files 清单应有 3 个: %v", pv["files"])
	}
	for _, it := range pubFiles {
		f := it.(map[string]any)
		if _, has := f["content"]; has {
			t.Fatalf("已发布详情 files 清单不应带 content（按需读取）: %v", f)
		}
	}

	// 单文件端点：按 path 取原文。
	rec = e.do(http.MethodGet, "/api/v1/skills/published/"+slug+"/files?path=scripts/run.sh", "", "viewer")
	fileResp := requireStatus(t, rec, http.StatusOK)
	if fileResp["content"] != "#!/usr/bin/env bash\necho hi\n" || fileResp["path"] != "scripts/run.sh" ||
		fileResp["version"] != float64(1) || fileResp["skill_id"] != id || len(fileResp["sha256"].(string)) != 64 {
		t.Fatalf("单文件响应不对: %v", fileResp)
	}
	// SKILL.md 不能走 files 端点；缺失 / 越界 path → 400；不存在的文件 → 404。
	for _, q := range []string{"path=SKILL.md", "path=../secret", "", "path=%2e%2e%2fsecret"} {
		rec = e.do(http.MethodGet, "/api/v1/skills/published/"+slug+"/files?"+q, "", "viewer")
		requireError(t, rec, http.StatusBadRequest, "VALIDATION_ERROR")
	}
	requireError(t, e.do(http.MethodGet, "/api/v1/skills/published/"+slug+"/files?path=scripts/nope.sh", "", "viewer"),
		http.StatusNotFound, "NOT_FOUND")

	// 追加 v2（新的 files）不自动上线：Agent 仍只读 v1 的文件；管理面可按版本读 v2 文件。
	mdV2 := "---\nname: " + slug + "\ndescription: v2\n---\n\n# v2\n"
	rec = e.do(http.MethodPost, "/api/v1/skills/"+id+"/versions",
		func() string {
			b, _ := json.Marshal(map[string]any{
				"content": mdV2,
				"files":   []map[string]any{{"path": "scripts/new.sh", "content": "echo new\n"}},
				"note":    "换脚本",
			})
			return string(b)
		}(), "ops")
	requireStatus(t, rec, http.StatusCreated)
	requireError(t, e.do(http.MethodGet, "/api/v1/skills/published/"+slug+"/files?path=scripts/new.sh", "", "viewer"),
		http.StatusNotFound, "NOT_FOUND")
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/2/files?path=scripts/new.sh", "", "viewer")
	if got := requireStatus(t, rec, http.StatusOK); got["content"] != "echo new\n" || got["version"] != float64(2) {
		t.Fatalf("管理面应能读取草稿版本 v2 的附加文件: %v", got)
	}

	// 发布 v2：Agent 拿到的文件随 published_version 切换；v1 的管理面文件仍可读（版本不可变）。
	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":2}`, "ops"), http.StatusOK)
	rec = e.do(http.MethodGet, "/api/v1/skills/published/"+slug+"/files?path=scripts/new.sh", "", "viewer")
	if got := requireStatus(t, rec, http.StatusOK); got["content"] != "echo new\n" {
		t.Fatalf("发布 v2 后应读到新文件: %v", got)
	}
	requireError(t, e.do(http.MethodGet, "/api/v1/skills/published/"+slug+"/files?path=scripts/run.sh", "", "viewer"),
		http.StatusNotFound, "NOT_FOUND")
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1/files?path=scripts/run.sh", "", "viewer")
	if got := requireStatus(t, rec, http.StatusOK); got["content"] != "#!/usr/bin/env bash\necho hi\n" {
		t.Fatalf("v1 文件应不可变可读: %v", got)
	}
}

// TestSkills_PackageZipDownload 覆盖 D-95：Skill 包 ZIP 下载（管理面任意版本 + Agent 只读面 published_version）。
// 校验 ZIP 结构（根 SKILL.md + scripts/ / references/ 相对路径）、原文、脚本可执行位、
// 发布前草稿不可从已发布面下载、发布后切换版本、X-Package-Sha256 与本版本内容稳定。
func TestSkills_PackageZipDownload(t *testing.T) {
	e := newAdminTestEnv(t)
	slug := uniqueSkillSlug("zip-guide")
	mdV1 := "---\nname: " + slug + "\ndescription: ZIP 下载测试\n---\n\n# v1 正文\n"
	scriptV1 := "#!/usr/bin/env bash\necho v1\n"
	refV1 := "# 参考 v1\n"
	rec := e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug, map[string]any{
		"content": mdV1,
		"files": []map[string]any{
			{"path": "scripts/run.sh", "content": scriptV1},
			{"path": "references/REFERENCE.md", "content": refV1},
		},
	}), "ops")
	id := requireStatus(t, rec, http.StatusCreated)["id"].(string)

	readZip := func(rec *httptest.ResponseRecorder) (map[string]string, map[string]uint32) {
		t.Helper()
		if rec.Code != http.StatusOK {
			t.Fatalf("下载 ZIP 状态 = %d，期望 200；body=%s", rec.Code, rec.Body.String())
		}
		if ct := rec.Header().Get("Content-Type"); ct != "application/zip" {
			t.Fatalf("Content-Type = %q，期望 application/zip", ct)
		}
		if cd := rec.Header().Get("Content-Disposition"); !strings.Contains(cd, slug+"-v") || !strings.Contains(cd, ".zip") {
			t.Fatalf("Content-Disposition = %q，应包含 <slug>-v<version>.zip", cd)
		}
		raw := rec.Body.Bytes()
		if got := rec.Header().Get("X-Package-Sha256"); len(got) != 64 || got != fmt.Sprintf("%x", sha256.Sum256(raw)) {
			t.Fatalf("X-Package-Sha256 = %q，应为 ZIP 字节的 sha256", got)
		}
		zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
		if err != nil {
			t.Fatalf("ZIP 无法解析: %v", err)
		}
		files := map[string]string{}
		modes := map[string]uint32{}
		for _, f := range zr.File {
			rc, err := f.Open()
			if err != nil {
				t.Fatalf("打开 ZIP 成员 %s: %v", f.Name, err)
			}
			b, rerr := io.ReadAll(rc)
			_ = rc.Close()
			if rerr != nil {
				t.Fatalf("读取 ZIP 成员 %s: %v", f.Name, rerr)
			}
			files[f.Name] = string(b)
			modes[f.Name] = uint32(f.Mode().Perm())
		}
		return files, modes
	}

	// 草稿版本：管理面可下载（编辑 / 归档用），Agent 已发布面不可见（404）。
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1/package.zip", "", "viewer")
	mgmtFiles, mgmtModes := readZip(rec)
	mgmtZip := append([]byte(nil), rec.Body.Bytes()...)
	if mgmtFiles["SKILL.md"] != mdV1 || mgmtFiles["scripts/run.sh"] != scriptV1 || mgmtFiles["references/REFERENCE.md"] != refV1 {
		t.Fatalf("v1 管理面 ZIP 内容不对: %v", mgmtFiles)
	}
	if mgmtModes["scripts/run.sh"]&0o111 == 0 {
		t.Fatalf("scripts/ 下的脚本应带可执行位，实际 mode=%o", mgmtModes["scripts/run.sh"])
	}
	if mgmtModes["SKILL.md"]&0o111 != 0 {
		t.Fatalf("SKILL.md 不应带可执行位，实际 mode=%o", mgmtModes["SKILL.md"])
	}
	if len(mgmtFiles) != 3 {
		t.Fatalf("v1 ZIP 应恰好 3 个成员（SKILL.md + 2 个附加文件），实际 %v", mgmtFiles)
	}
	if rec.Header().Get("X-Skill-Version") != "1" {
		t.Fatalf("X-Skill-Version = %q，期望 1", rec.Header().Get("X-Skill-Version"))
	}
	requireError(t, e.do(http.MethodGet, "/api/v1/skills/published/"+slug+"/package.zip", "", "viewer"),
		http.StatusNotFound, "NOT_FOUND")

	// 发布 v1 后：已发布面 ZIP 内容与同版本管理面一致（字节级稳定，便于校验 sha256）。
	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":1}`, "ops"), http.StatusOK)
	rec = e.do(http.MethodGet, "/api/v1/skills/published/"+slug+"/package.zip", "", "viewer")
	pubFiles, _ := readZip(rec)
	if len(pubFiles) != 3 || pubFiles["SKILL.md"] != mdV1 || pubFiles["scripts/run.sh"] != scriptV1 ||
		pubFiles["references/REFERENCE.md"] != refV1 {
		t.Fatalf("已发布 v1 ZIP 内容不对: %v", pubFiles)
	}
	if !bytes.Equal(mgmtZip, rec.Body.Bytes()) {
		t.Fatalf("同一版本的管理面 / 已发布面 ZIP 字节应稳定一致")
	}
	if rec.Header().Get("X-Skill-Version") != "1" {
		t.Fatalf("已发布 ZIP X-Skill-Version = %q，期望 1", rec.Header().Get("X-Skill-Version"))
	}

	// 追加 v2（新内容 + 不同文件）不自动上线：已发布面仍下载 v1；管理面可下载 v2。
	mdV2 := "---\nname: " + slug + "\ndescription: ZIP 下载测试 v2\n---\n\n# v2 正文\n"
	rec = e.do(http.MethodPost, "/api/v1/skills/"+id+"/versions", func() string {
		b, _ := json.Marshal(map[string]any{
			"content": mdV2,
			"files":   []map[string]any{{"path": "scripts/new.sh", "content": "echo new\n"}},
			"note":    "换脚本",
		})
		return string(b)
	}(), "ops")
	requireStatus(t, rec, http.StatusCreated)
	rec = e.do(http.MethodGet, "/api/v1/skills/published/"+slug+"/package.zip", "", "viewer")
	pubV1Files, _ := readZip(rec)
	if pubV1Files["SKILL.md"] != mdV1 || pubV1Files["scripts/run.sh"] != scriptV1 {
		t.Fatalf("未发布候选不得改变已发布面 ZIP: %v", pubV1Files)
	}
	if _, has := pubV1Files["scripts/new.sh"]; has {
		t.Fatalf("已发布面 ZIP 不应包含草稿 v2 的文件")
	}
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/2/package.zip", "", "viewer")
	mgmtV2, _ := readZip(rec)
	if mgmtV2["SKILL.md"] != mdV2 || mgmtV2["scripts/new.sh"] != "echo new\n" {
		t.Fatalf("管理面 v2 ZIP 内容不对: %v", mgmtV2)
	}
	if _, has := mgmtV2["scripts/run.sh"]; has {
		t.Fatalf("v2 是独立版本，ZIP 不应带上 v1 的文件")
	}

	// 发布 v2 后已发布面切换到 v2 包。
	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":2}`, "ops"), http.StatusOK)
	rec = e.do(http.MethodGet, "/api/v1/skills/published/"+slug+"/package.zip", "", "viewer")
	pubV2, _ := readZip(rec)
	if pubV2["SKILL.md"] != mdV2 || pubV2["scripts/new.sh"] != "echo new\n" || len(pubV2) != 2 {
		t.Fatalf("发布 v2 后已发布 ZIP 应切换为 v2: %v", pubV2)
	}
	if rec.Header().Get("X-Skill-Version") != "2" {
		t.Fatalf("已发布 ZIP X-Skill-Version = %q，期望 2", rec.Header().Get("X-Skill-Version"))
	}

	// 非法版本路径 → 400；不存在的版本 → 404。
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/0/package.zip", "", "viewer")
	requireError(t, rec, http.StatusBadRequest, "VALIDATION_ERROR")
	rec = e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/99/package.zip", "", "viewer")
	requireError(t, rec, http.StatusNotFound, "NOT_FOUND")
}

// TestSkills_EditDraftVersion 覆盖 D-97：只有最新且从未发布过的草稿版本能原地修改；
// 发布即永久冻结（locked=true），回滚发布旧版本也不会解锁历史版本。
func TestSkills_EditDraftVersion(t *testing.T) {
	e := newAdminTestEnv(t)
	slug := uniqueSkillSlug("edit-draft")
	rec := e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug, nil), "ops")
	id := requireStatus(t, rec, http.StatusCreated)["id"].(string)

	v1 := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1", "", "viewer"), http.StatusOK)
	if v1["locked"] != false {
		t.Fatalf("新建的 v1 应为未锁定草稿: %v", v1["locked"])
	}
	body, _ := json.Marshal(map[string]any{
		"content": "# 修改后的草稿正文\n\n直接改 v1，不新增版本。\n",
		"files":   []map[string]any{{"path": "scripts/fixed.sh", "content": "#!/usr/bin/env bash\necho fixed\n"}},
		"refs":    []map[string]any{{"kind": "deploy_yaml", "ref": "dye_demo"}},
		"note":    "原地修正",
	})
	updated := requireStatus(t, e.do(http.MethodPut, "/api/v1/skills/"+id+"/versions/1", string(body), "ops"), http.StatusOK)
	if updated["version"] != float64(1) || updated["locked"] != false {
		t.Fatalf("原地修改不应改变版本号 / locked: %v", updated)
	}
	content, _ := updated["content"].(string)
	if !strings.Contains(content, "# 修改后的草稿正文") {
		t.Fatalf("更新后的 content 不对: %v", updated["content"])
	}
	if updated["sha256"] == v1["sha256"] {
		t.Fatalf("原地修改后 sha256 应更新")
	}
	files, _ := updated["files"].([]any)
	if len(files) != 1 {
		t.Fatalf("更新后的 files 应有 1 个: %v", updated["files"])
	}
	f0 := files[0].(map[string]any)
	if f0["path"] != "scripts/fixed.sh" || f0["content"] != "#!/usr/bin/env bash\necho fixed\n" {
		t.Fatalf("更新后的 files[0] 不对: %v", f0)
	}
	if refs, _ := updated["refs"].([]any); len(refs) != 1 {
		t.Fatalf("更新后的 refs 不对: %v", updated["refs"])
	}
	if updated["note"] != "原地修正" {
		t.Fatalf("更新后的 note 不对: %v", updated["note"])
	}
	// 管理面读回 + 列表版本元数据同步（没有新增版本 / 没有 content 泄漏到版本列表）。
	gotV1 := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1", "", "viewer"), http.StatusOK)
	if gotV1["content"] != updated["content"] || gotV1["sha256"] != updated["sha256"] {
		t.Fatalf("读回的单版本不是更新后的内容: %v", gotV1)
	}
	detail := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/"+id, "", "viewer"), http.StatusOK)
	skillRow := detail["skill"].(map[string]any)
	if skillRow["latest_version"] != float64(1) || skillRow["status"] != "draft" {
		t.Fatalf("原地修改不应改 latest_version / status: %v", skillRow)
	}
	versions := detail["versions"].([]any)
	if len(versions) != 1 || versions[0].(map[string]any)["locked"] != false {
		t.Fatalf("版本列表元数据应带 locked: %v", versions)
	}
	// 审计：skill_version_updated。
	foundAudit := false
	for _, a := range e.auditRows(store.AuditFilter{ObjectType: objectTypeSkill, ObjectID: id}) {
		if a.Action == actionSkillVersionUpdated {
			foundAudit = true
		}
	}
	if !foundAudit {
		t.Fatalf("原地修改应写审计 skill_version_updated")
	}

	// 非法 frontmatter 仍然走同一套校验。
	requireError(t, e.do(http.MethodPut, "/api/v1/skills/"+id+"/versions/1",
		`{"content":"---\nname: wrong-skill\ndescription: d\n---\nbody\n"}`, "ops"),
		http.StatusBadRequest, "VALIDATION_ERROR")

	// 发布 v1 → 永久锁定；再原地改 → 409 VERSION_LOCKED，内容保持原样。
	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":1}`, "ops"), http.StatusOK)
	lockedV1 := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1", "", "viewer"), http.StatusOK)
	if lockedV1["locked"] != true {
		t.Fatalf("发布后版本应 locked=true: %v", lockedV1["locked"])
	}
	rec = e.do(http.MethodPut, "/api/v1/skills/"+id+"/versions/1", string(body), "ops")
	errBody := requireError(t, rec, http.StatusConflict, "CONFLICT")
	if d := errBody["detail"].(map[string]any); d["reason"] != "VERSION_LOCKED" {
		t.Fatalf("已发布版本编辑冲突应带 reason=VERSION_LOCKED: %v", d)
	}
	stillV1 := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1", "", "viewer"), http.StatusOK)
	if stillV1["content"] != updated["content"] || stillV1["sha256"] != updated["sha256"] {
		t.Fatalf("被拒绝的编辑不得修改已发布版本")
	}

	// 追加 v2（未发布候选）：仍可原地修改；修改 v2 不影响 v1。
	rec = e.do(http.MethodPost, "/api/v1/skills/"+id+"/versions", skillVersionBody("# v2 草稿\n", nil, "v2"), "ops")
	v2 := requireStatus(t, rec, http.StatusCreated)
	if v2["version"] != float64(2) || v2["locked"] != false {
		t.Fatalf("新追加的候选版本应未锁定: %v", v2)
	}
	rec = e.do(http.MethodPut, "/api/v1/skills/"+id+"/versions/2",
		`{"content":"# v2 原地修改后\n","note":"v2 原地改"}`, "ops")
	updatedV2 := requireStatus(t, rec, http.StatusOK)
	if updatedV2["version"] != float64(2) || !strings.Contains(updatedV2["content"].(string), "# v2 原地修改后") {
		t.Fatalf("v2 原地修改失败: %v", updatedV2)
	}
	v1Again := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1", "", "viewer"), http.StatusOK)
	if v1Again["content"] != updated["content"] {
		t.Fatalf("修改 v2 不得改变 v1")
	}

	// 发布 v2 后再回滚发布 v1：v2 虽然成为 latest，但它曾发布过 → 仍 locked，不可改。
	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":2}`, "ops"), http.StatusOK)
	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":1}`, "ops"), http.StatusOK)
	rec = e.do(http.MethodPut, "/api/v1/skills/"+id+"/versions/2", `{"content":"# hack v2\n"}`, "ops")
	errBody = requireError(t, rec, http.StatusConflict, "CONFLICT")
	if d := errBody["detail"].(map[string]any); d["reason"] != "VERSION_LOCKED" {
		t.Fatalf("回滚后曾经发布的 latest 版本仍应 VERSION_LOCKED: %v", d)
	}

	// 不存在版本 / 非 >=1 的 version 路径。
	requireError(t, e.do(http.MethodPut, "/api/v1/skills/"+id+"/versions/99", `{"content":"x"}`, "ops"),
		http.StatusNotFound, "NOT_FOUND")
	requireError(t, e.do(http.MethodPut, "/api/v1/skills/"+id+"/versions/0", `{"content":"x"}`, "ops"),
		http.StatusBadRequest, "VALIDATION_ERROR")
}

// TestSkills_ImportZipAPI 覆盖 D-98：POST /api/v1/skills/import（multipart ZIP 上传创建草稿）。
func TestSkills_ImportZipAPI(t *testing.T) {
	e := newAdminTestEnv(t)
	slug := uniqueSkillSlug("import-zip")
	md := fmt.Sprintf("---\nname: %s\ndescription: 从 API 导入的演示 Skill\nmetadata:\n  argus_owner: 导入组\n  argus_kind: test-design\n---\n\n# API 导入正文\n", slug)
	zipData := makeTestSkillZip(t, map[string]string{
		slug + "/SKILL.md":          md,
		slug + "/scripts/run.sh":    "#!/usr/bin/env bash\necho imported\n",
		slug + "/references/REF.md": "# REF\n",
		slug + "/.DS_Store":         "junk",
		"__MACOSX/._SKILL.md":       "junk",
	})
	rec := importSkillZipRequest(t, e, "ops", map[string]string{
		"title": "API 导入示例", "runners": "genet-deploy, aisbench-acc", "tags": "api import",
	}, "demo.zip", zipData)
	created := requireStatus(t, rec, http.StatusCreated)
	id := created["id"].(string)
	if created["slug"] != slug || created["title"] != "API 导入示例" || created["summary"] != "从 API 导入的演示 Skill" ||
		created["kind"] != "test-design" || created["owner"] != "导入组" || created["status"] != "draft" ||
		created["latest_version"] != float64(1) {
		t.Fatalf("导入后的 Skill 元数据不对: %v", created)
	}
	if runners, _ := created["runners"].([]any); len(runners) != 2 || runners[0] != "genet-deploy" || runners[1] != "aisbench-acc" {
		t.Fatalf("runners 表单字段未正确解析: %v", created["runners"])
	}
	if tags, _ := created["tags"].([]any); len(tags) != 2 || tags[0] != "api" || tags[1] != "import" {
		t.Fatalf("tags 表单字段未正确解析: %v", created["tags"])
	}
	v1 := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1", "", "viewer"), http.StatusOK)
	if v1["content"] != md || v1["locked"] != false {
		t.Fatalf("导入的 SKILL.md 应原样保存且版本可编辑: %v", v1)
	}
	files, _ := v1["files"].([]any)
	if len(files) != 2 {
		t.Fatalf("导入应带 2 个附加文件（忽略 Mac 垃圾）: %v", v1["files"])
	}
	if p0 := files[0].(map[string]any); p0["path"] != "references/REF.md" || p0["content"] != "# REF\n" {
		t.Fatalf("导入文件排序 / 内容不对: %v", files)
	}
	if p1 := files[1].(map[string]any); p1["path"] != "scripts/run.sh" || p1["content"] != "#!/usr/bin/env bash\necho imported\n" {
		t.Fatalf("导入脚本内容不对: %v", files)
	}
	// 重复 slug → 409。
	rec = importSkillZipRequest(t, e, "ops", nil, "demo.zip", zipData)
	requireError(t, rec, http.StatusConflict, "CONFLICT")

	// 无 SKILL.md / 缺 file / 非 multipart / viewer 无权限。
	rec = importSkillZipRequest(t, e, "ops", nil, "no-skill.zip",
		makeTestSkillZip(t, map[string]string{"README.md": "no skill"}))
	body := requireError(t, rec, http.StatusBadRequest, "VALIDATION_ERROR")
	requireIssue(t, body, "file", "REQUIRED")

	// 非 multipart / 缺少 file 字段 → 400。
	rec = e.do(http.MethodPost, "/api/v1/skills/import", `{"file":"x"}`, "ops")
	body = requireError(t, rec, http.StatusBadRequest, "VALIDATION_ERROR")
	requireIssue(t, body, "file", "INPUT_SYNTAX")

	// ZIP 内 frontmatter 不合规 → 400（content.name）。
	badMd := "---\nname: Wrong_Name\ndescription: d\n---\nbody\n"
	rec = importSkillZipRequest(t, e, "ops", nil, "bad.zip", makeTestSkillZip(t, map[string]string{"SKILL.md": badMd}))
	body = requireError(t, rec, http.StatusBadRequest, "VALIDATION_ERROR")
	requireIssue(t, body, "content.name", "INPUT_SYNTAX")
}

// TestSkills_DiscardDraftVersion 覆盖 D-97/D-99：最新未发布草稿版本可丢弃；
// 丢弃 vN（N>1）只回退 latest_version，丢弃 v1 草稿删除整个草稿 Skill；已发布过的版本不可丢弃。
func TestSkills_DiscardDraftVersion(t *testing.T) {
	e := newAdminTestEnv(t)
	slug := uniqueSkillSlug("discard-draft")
	rec := e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug, nil), "ops")
	id := requireStatus(t, rec, http.StatusCreated)["id"].(string)
	// 追加 v2（未发布候选）；v1 仍未锁定但已非最新 → 不可丢弃。
	rec = e.do(http.MethodPost, "/api/v1/skills/"+id+"/versions", skillVersionBody("# v2 候选\n", nil, "v2"), "ops")
	requireStatus(t, rec, http.StatusCreated)
	rec = e.do(http.MethodDelete, "/api/v1/skills/"+id+"/versions/1", "", "ops")
	errBody := requireError(t, rec, http.StatusConflict, "CONFLICT")
	if d := errBody["detail"].(map[string]any); d["reason"] != "VERSION_LOCKED" && d["reason"] != "NOT_LATEST" {
		t.Fatalf("非最新 / 已锁版本丢弃应冲突: %v", d)
	}
	// 丢弃 v2：204；latest_version 回到 1，版本列表只剩 v1，v1 仍可读。
	rec = e.do(http.MethodDelete, "/api/v1/skills/"+id+"/versions/2", "", "ops")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("丢弃 v2 应 204，得到 %d body=%s", rec.Code, rec.Body.String())
	}
	detail := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/"+id, "", "viewer"), http.StatusOK)
	sk := detail["skill"].(map[string]any)
	if sk["latest_version"] != float64(1) || sk["status"] != "draft" || sk["published_version"] != nil {
		t.Fatalf("丢弃 v2 后条目应回到 draft v1: %v", sk)
	}
	versions := detail["versions"].([]any)
	if len(versions) != 1 || versions[0].(map[string]any)["version"] != float64(1) {
		t.Fatalf("丢弃 v2 后版本列表应只剩 v1: %v", versions)
	}
	requireError(t, e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/2", "", "viewer"), http.StatusNotFound, "NOT_FOUND")
	// 丢弃仅有的草稿版本 v1：整个草稿 Skill 被删除（管理面 / 列表都不可见）。
	rec = e.do(http.MethodDelete, "/api/v1/skills/"+id+"/versions/1", "", "ops")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("丢弃 v1 草稿应 204，得到 %d body=%s", rec.Code, rec.Body.String())
	}
	requireError(t, e.do(http.MethodGet, "/api/v1/skills/"+id, "", "viewer"), http.StatusNotFound, "NOT_FOUND")
	list := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills?q="+slug, "", "viewer"), http.StatusOK)
	if items, _ := list["items"].([]any); len(items) != 0 {
		t.Fatalf("丢弃草稿 Skill 后列表不应再有: %v", items)
	}
	// 审计记录保留。
	foundAudit := false
	for _, a := range e.auditRows(store.AuditFilter{ObjectType: objectTypeSkill, ObjectID: id}) {
		if a.Action == actionSkillVersionDiscarded {
			foundAudit = true
		}
	}
	if !foundAudit {
		t.Fatalf("丢弃草稿版本应写审计 skill_version_discarded")
	}

	// 已发布版本不可丢弃；新候选 v2 可改可丢，丢弃后 published_version 保持 v1。
	slug2 := uniqueSkillSlug("discard-pub")
	rec = e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug2, nil), "ops")
	id2 := requireStatus(t, rec, http.StatusCreated)["id"].(string)
	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+id2+"/publish", `{"version":1}`, "ops"), http.StatusOK)
	rec = e.do(http.MethodDelete, "/api/v1/skills/"+id2+"/versions/1", "", "ops")
	errBody = requireError(t, rec, http.StatusConflict, "CONFLICT")
	if d := errBody["detail"].(map[string]any); d["reason"] != "VERSION_LOCKED" {
		t.Fatalf("已发布 v1 丢弃应 VERSION_LOCKED: %v", d)
	}
	rec = e.do(http.MethodPost, "/api/v1/skills/"+id2+"/versions", skillVersionBody("# v2 候选\n", nil, "v2"), "ops")
	requireStatus(t, rec, http.StatusCreated)
	rec = e.do(http.MethodDelete, "/api/v1/skills/"+id2+"/versions/2", "", "ops")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("丢弃已发布 Skill 的 v2 候选应 204，得到 %d body=%s", rec.Code, rec.Body.String())
	}
	detail = requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/"+id2, "", "viewer"), http.StatusOK)
	sk = detail["skill"].(map[string]any)
	if sk["status"] != "published" || sk["published_version"] != float64(1) || sk["latest_version"] != float64(1) {
		t.Fatalf("丢弃 v2 后应回到已发布 v1: %v", sk)
	}
}

// TestSkills_BinaryAttachmentsAndNoArbitraryLimits 验证 D-101：
// 附件支持 base64 二进制；不再限制 50 个文件 / 单文件 200 KiB（只受单包 10 MiB 技术上限约束）；
// 二进制在写入响应、单文件读取、已发布读取与 ZIP 下载中保持原始字节。
func TestSkills_BinaryAttachmentsAndNoArbitraryLimits(t *testing.T) {
	e := newAdminTestEnv(t)
	slug := uniqueSkillSlug("binary-limits")
	files := make([]map[string]any, 0, 53)
	for i := 0; i < 51; i++ {
		files = append(files, map[string]any{"path": fmt.Sprintf("notes/f%02d.txt", i), "content": "ok"})
	}
	const largeSize = 1200 * 1024
	files = append(files, map[string]any{"path": "scripts/large.sh", "content": strings.Repeat("x", largeSize)})
	png := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d}
	pngB64 := base64.StdEncoding.EncodeToString(png)
	files = append(files, map[string]any{"path": "assets/logo.png", "content": pngB64, "encoding": "base64"})
	// 7.5 MiB 二进制 → base64 约 10 MiB；连同 1.2 MiB 文本，JSON 请求体 > 11 MiB，验证中间件放通到 20 MiB。
	blob := bytes.Repeat([]byte{0x00, 0x01, 0x02, 0x03, 0xff}, (7*1024*1024+512*1024)/5)
	blobB64 := base64.StdEncoding.EncodeToString(blob)
	files = append(files, map[string]any{"path": "assets/blob.bin", "content": blobB64, "encoding": "base64"})

	rec := e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug, map[string]any{"files": files}), "ops")
	created := requireStatus(t, rec, http.StatusCreated)
	id := created["id"].(string)
	version := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1", "", "viewer"), http.StatusOK)
	foundLogo := false
	foundLarge := false
	foundBlob := false
	for _, raw := range version["files"].([]any) {
		f := raw.(map[string]any)
		switch f["path"] {
		case "assets/logo.png":
			foundLogo = true
			if f["encoding"] != "base64" || f["content"] != pngB64 || f["size_bytes"] != float64(len(png)) {
				t.Fatalf("二进制附件元数据/内容不对: %v", f)
			}
		case "scripts/large.sh":
			foundLarge = true
			if f["encoding"] != "utf-8" || len(f["content"].(string)) != largeSize {
				t.Fatalf("超过 200 KiB 的文本附件应被接受: path=%v encoding=%v", f["path"], f["encoding"])
			}
		case "assets/blob.bin":
			foundBlob = true
			if f["encoding"] != "base64" || f["content"] != blobB64 || f["size_bytes"] != float64(len(blob)) {
				t.Fatalf("大二进制附件元数据/内容不对: encoding=%v size=%v", f["encoding"], f["size_bytes"])
			}
		}
	}
	if !foundLogo || !foundLarge || !foundBlob {
		t.Fatalf("缺少 logo/large/blob 文件: foundLogo=%v foundLarge=%v foundBlob=%v", foundLogo, foundLarge, foundBlob)
	}
	fileResp := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1/files?path=assets/logo.png", "", "viewer"), http.StatusOK)
	if fileResp["encoding"] != "base64" || fileResp["content"] != pngB64 {
		t.Fatalf("单文件端点应返回 base64 + encoding: %v", fileResp)
	}

	zipRec := e.do(http.MethodGet, "/api/v1/skills/"+id+"/versions/1/package.zip", "", "viewer")
	if zipRec.Code != http.StatusOK {
		t.Fatalf("ZIP 下载状态 = %d", zipRec.Code)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipRec.Body.Bytes()), int64(zipRec.Body.Len()))
	if err != nil {
		t.Fatalf("ZIP 无法解析: %v", err)
	}
	var gotLogo, gotBlob []byte
	for _, f := range zr.File {
		if f.Name == "assets/logo.png" {
			rc, err := f.Open()
			if err != nil {
				t.Fatalf("打开 logo: %v", err)
			}
			gotLogo, _ = io.ReadAll(rc)
			_ = rc.Close()
		} else if f.Name == "assets/blob.bin" {
			rc, err := f.Open()
			if err != nil {
				t.Fatalf("打开 blob: %v", err)
			}
			gotBlob, _ = io.ReadAll(rc)
			_ = rc.Close()
		}
	}
	if !bytes.Equal(gotLogo, png) {
		t.Fatalf("ZIP 内二进制字节应保持原始 PNG，得到 %x", gotLogo)
	}
	if !bytes.Equal(gotBlob, blob) {
		t.Fatalf("ZIP 内大二进制字节应保持原始字节，长度 got=%d want=%d", len(gotBlob), len(blob))
	}

	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":1}`, "ops"), http.StatusOK)
	pubFile := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/published/"+slug+"/files?path=assets/logo.png", "", "viewer"), http.StatusOK)
	if pubFile["encoding"] != "base64" || pubFile["content"] != pngB64 {
		t.Fatalf("已发布面单文件端点应返回 base64: %v", pubFile)
	}
}
