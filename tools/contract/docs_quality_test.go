package main

import "testing"

// 真实契约的 description / summary 必须全部通过面向使用者的质量门禁。
func TestRealSpecUserFacingDocsClean(t *testing.T) {
	spec := loadRealSpec(t)
	if issues := spec.userFacingDocIssues(); len(issues) != 0 {
		t.Fatalf("description/summary 仍有 %d 处违规（示例）：%s", len(issues), firstN(issues, 10, ""))
	}
	seen := false
	checks, _ := spec.StaticChecks()
	for _, c := range checks {
		if c.Name != "spec.user_facing_docs" {
			continue
		}
		seen = true
		if !c.OK {
			t.Errorf("spec.user_facing_docs 应通过：%s", c.Detail)
		}
	}
	if !seen {
		t.Fatal("StaticChecks 缺少 spec.user_facing_docs 检查")
	}
}

// 门禁必须能红：每类内部设计痕迹与行话都要被抓住，空 description 也算违规。
func TestUserFacingDocsGateCanFail(t *testing.T) {
	cases := []struct{ name, text string }{
		{"decision id", "创建令牌（D-83）"},
		{"design section", "返回分页结果（§6）"},
		{"change id", "默认行为见 C-8.2"},
		{"issue", "见 issue #364"},
		{"pr", "见 PR #33"},
		{"hash", "修复 #299"},
		{"architecture", "详见 ARCHITECTURE"},
		{"appendix", "返回见附录 C"},
		{"jargon", "并发槽位不足时排队"},
		{"empty", "   "},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			spec := &Spec{Raw: map[string]any{
				"info": map[string]any{"description": tc.text},
			}}
			if got := spec.userFacingDocIssues(); len(got) == 0 {
				t.Fatalf("应判红：%q", tc.text)
			}
		})
	}
}

// 合法 API 术语、普通技术词与带锚点的 URL 不应被误报。
func TestUserFacingDocsGateAllowsAPITerms(t *testing.T) {
	spec := &Spec{Raw: map[string]any{
		"info": map[string]any{"description": "Task / Runner / attempt / endpoint / Profile / PAT / exports。请求体上限 1 MiB。`GET /api/v1/tasks` 与 https://example.com/docs#section。"},
		"paths": map[string]any{"/x": map[string]any{
			"get": map[string]any{"summary": "Task 列表", "description": "字段名 snake_case；时间 RFC3339。"},
		}},
		"components": map[string]any{"schemas": map[string]any{
			"Task": map[string]any{"description": "一次评测任务。"},
		}},
	}}
	if got := spec.userFacingDocIssues(); len(got) != 0 {
		t.Fatalf("合法 API 术语不应被误报：%v", got)
	}
}
