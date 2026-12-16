package main

// 面向 API 使用者的 description / summary 质量门禁。
//
// Web /api 页会把本契约里的 description / summary 原样渲染给调用方，所以这两类
// 人类可读文本不能夹带内部设计笔记：决策编号（D-xx / C-xx / §x）、设计文档章节、
// issue / PR 编号、内部行话。机器契约的其余字段不在本检查范围（由 StaticChecks
// 的其它检查覆盖）。
//
// 只匹配明确属于内部设计笔记的标记，避免误伤 API 术语（Task / Runner / attempt /
// endpoint / Profile / PAT / exports）与合法技术词（例如「请求体上限」）。

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
)

type internalDocPattern struct {
	label string
	re    *regexp.Regexp
}

var internalDocPatterns = []internalDocPattern{
	{"决策编号", regexp.MustCompile(`(?:^|[^A-Za-z0-9])[CD]-[0-9]+`)},
	{"章节引用", regexp.MustCompile(`§\s*[0-9]`)},
	{"issue 编号", regexp.MustCompile(`(?i)issue\s*#?\s*[0-9]+`)},
	{"PR 编号", regexp.MustCompile(`(?i)\bPR\s*#\s*[0-9]+`)},
	{"井号编号", regexp.MustCompile(`#[0-9]+`)},
	{"设计文档名", regexp.MustCompile(`ARCHITECTURE|design/|GLOSSARY`)},
	{"附录编号", regexp.MustCompile(`附录\s*[A-E]`)},
	{"用例编号", regexp.MustCompile(`UC-[0-9]+|E-Q[0-9]+`)},
}

// internalJargon 是内部设计笔记里常见、但不属于 API 契约词汇的说法。
var internalJargon = []string{
	"口径", "落档", "收割", "收口", "兜底", "红线", "真源", "裁决",
	"现场", "返工", "租约", "槽位", "词法", "不变量", "台账", "对齐", "落地", "母版", "管理面",
}

type docText struct {
	path string
	text string
}

// userFacingDocTexts 收集文档里所有 description / summary 标量的路径与文本。
func (s *Spec) userFacingDocTexts() []docText {
	var out []docText
	var walk func(v any, path string)
	walk = func(v any, path string) {
		switch node := v.(type) {
		case map[string]any:
			for k, child := range node {
				p := path + "." + k
				if k == "description" || k == "summary" {
					if text, ok := child.(string); ok {
						out = append(out, docText{p, text})
					}
				}
				walk(child, p)
			}
		case []any:
			for i, child := range node {
				walk(child, fmt.Sprintf("%s[%d]", path, i))
			}
		}
	}
	walk(s.Raw, "$")
	sort.Slice(out, func(i, j int) bool { return out[i].path < out[j].path })
	return out
}

// userFacingDocIssues 返回 description / summary 违反面向使用者规范的条目。
func (s *Spec) userFacingDocIssues() []string {
	var issues []string
	for _, d := range s.userFacingDocTexts() {
		if strings.TrimSpace(d.text) == "" {
			issues = append(issues, d.path+" 为空")
			continue
		}
		for _, p := range internalDocPatterns {
			if m := p.re.FindString(d.text); m != "" {
				issues = append(issues, fmt.Sprintf("%s 含内部%s %q", d.path, p.label, strings.TrimSpace(m)))
			}
		}
		for _, word := range internalJargon {
			if strings.Contains(d.text, word) {
				issues = append(issues, fmt.Sprintf("%s 含内部用语 %q", d.path, word))
			}
		}
	}
	return issues
}
