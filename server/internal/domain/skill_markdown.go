package domain

// Agent Skills 规范（https://agentskills.io/specification）的 SKILL.md 校验与生成。
//
// 一个 Skill 包 = 根目录必需的 SKILL.md（YAML frontmatter + Markdown 正文）
// + 可选的 scripts/、references/、assets/ 与其他相对路径文件。
// 本文件只负责标准里 SKILL.md frontmatter 的解析 / 校验；平台扩展的元数据（kind / owner /
// runners / tags 等）仍在 skills 表，不写进 YAML 规范字段里。

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

const (
	// SkillMarkdownFileName 是规范要求的根文件（大小写敏感）。
	SkillMarkdownFileName = "SKILL.md"
	// SkillNameMaxLen / SkillDescriptionMaxLen / SkillCompatibilityMaxLen 来自 Agent Skills 规范。
	SkillNameMaxLen          = 64
	SkillDescriptionMaxLen   = 1024
	SkillCompatibilityMaxLen = 500
)

// SkillFrontmatter 是 SKILL.md YAML frontmatter 的解析结果（规范字段）。
type SkillFrontmatter struct {
	Name          string
	Description   string
	License       *string
	Compatibility *string
	AllowedTools  *string
	Metadata      map[string]string
}

// SkillMarkdownIssue 是 SKILL.md 校验失败的原因（API 映射成 VALIDATION_ERROR detail.issues）。
type SkillMarkdownIssue struct {
	// Field 是 frontmatter 字段名（如 name / description / metadata）；空 = 整个文件级错误。
	Field   string
	Code    string
	Message string
}

func skillMarkdownIssue(field, code, msg string) *SkillMarkdownIssue {
	return &SkillMarkdownIssue{Field: field, Code: code, Message: msg}
}

// hasSkillFrontmatter 报告原文是否以 frontmatter 开始行（允许 UTF-8 BOM）。
func hasSkillFrontmatter(raw string) bool {
	raw = strings.TrimPrefix(raw, "\uFEFF")
	line, _, _ := strings.Cut(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	return strings.TrimRight(line, " \t") == "---"
}

// HasSkillFrontmatter 报告 SKILL.md 原文是否以 --- frontmatter 开始（允许 UTF-8 BOM）。
func HasSkillFrontmatter(raw string) bool { return hasSkillFrontmatter(raw) }

// splitSkillFrontmatter 按行切出 frontmatter 与正文；没有开始/结束标记返回 ok=false。
func splitSkillFrontmatter(raw string) (front, body string, ok bool) {
	s := strings.TrimPrefix(raw, "\uFEFF")
	s = strings.ReplaceAll(s, "\r\n", "\n")
	lines := strings.Split(s, "\n")
	if len(lines) == 0 || strings.TrimRight(lines[0], " \t") != "---" {
		return "", "", false
	}
	end := -1
	for i := 1; i < len(lines); i++ {
		if strings.TrimRight(lines[i], " \t") == "---" {
			end = i
			break
		}
	}
	if end < 0 {
		return "", "", false
	}
	return strings.Join(lines[1:end], "\n"), strings.Join(lines[end+1:], "\n"), true
}

// SkillMarkdownBody 返回 SKILL.md 的正文部分（frontmatter 之后）；无合法 frontmatter 时原样返回。
func SkillMarkdownBody(raw string) string {
	if _, body, ok := splitSkillFrontmatter(raw); ok {
		return body
	}
	return raw
}

// ParseSkillFrontmatter 按 Agent Skills 规范解析并校验 SKILL.md 的 frontmatter：
//   - 必须从 YAML frontmatter 开始并以 --- 闭合；
//   - name 必填，1–64 字符，小写字母/数字/连字符，不能以连字符开头或结尾、不能连续连字符，
//     并返回解析后的 name（是否等于 slug 由调用方用 ParseSkillMarkdown 校验）；
//   - description 必填，1–1024 字符；
//   - compatibility 可选，≤500 字符；metadata 可选，必须是字符串到字符串的映射；
//   - license / allowed-tools 可选字符串；未知字段忽略（规范允许客户端扩展）。
//
// 失败返回 *SkillMarkdownIssue；成功返回解析后的 frontmatter。
func ParseSkillFrontmatter(raw string) (SkillFrontmatter, string, *SkillMarkdownIssue) {
	frontText, body, ok := splitSkillFrontmatter(raw)
	if !ok {
		return SkillFrontmatter{}, "", skillMarkdownIssue("",
			IssueCodeInputSyntax, "SKILL.md 必须以 YAML frontmatter 开头并以 --- 结束（--- ... ---）；参见 Agent Skills 规范")
	}
	var fm struct {
		Name          *string        `yaml:"name"`
		Description   *string        `yaml:"description"`
		License       *string        `yaml:"license"`
		Compatibility *string        `yaml:"compatibility"`
		AllowedTools  *string        `yaml:"allowed-tools"`
		Metadata      map[string]any `yaml:"metadata"`
	}
	if err := yaml.Unmarshal([]byte(frontText), &fm); err != nil {
		return SkillFrontmatter{}, "", skillMarkdownIssue("",
			IssueCodeInputSyntax, "SKILL.md frontmatter 不是合法 YAML："+err.Error())
	}

	name := ""
	if fm.Name != nil {
		name = strings.TrimSpace(*fm.Name)
	}
	switch {
	case name == "":
		return SkillFrontmatter{}, "", skillMarkdownIssue("name", IssueCodeRequired, "SKILL.md frontmatter 缺少必填字段 name")
	case !ValidSkillSlug(name):
		return SkillFrontmatter{}, "", skillMarkdownIssue("name", IssueCodeInputSyntax,
			"name 必须为 1–64 位小写字母/数字，用单个连字符分隔，不能以连字符开头或结尾、不能有连续连字符")
	}

	description := ""
	if fm.Description != nil {
		description = strings.TrimSpace(*fm.Description)
	}
	switch {
	case description == "":
		return SkillFrontmatter{}, "", skillMarkdownIssue("description", IssueCodeRequired,
			"SKILL.md frontmatter 缺少必填字段 description")
	case utf8.RuneCountInString(description) > SkillDescriptionMaxLen:
		return SkillFrontmatter{}, "", skillMarkdownIssue("description", IssueCodeTooLong,
			fmt.Sprintf("description 不得超过 %d 个字符", SkillDescriptionMaxLen))
	}

	if fm.Compatibility != nil && utf8.RuneCountInString(*fm.Compatibility) > SkillCompatibilityMaxLen {
		return SkillFrontmatter{}, "", skillMarkdownIssue("compatibility", IssueCodeTooLong,
			fmt.Sprintf("compatibility 不得超过 %d 个字符", SkillCompatibilityMaxLen))
	}

	metadata := map[string]string{}
	for k, v := range fm.Metadata {
		s, ok := v.(string)
		if !ok {
			return SkillFrontmatter{}, "", skillMarkdownIssue("metadata."+k, IssueCodeInputSyntax,
				"metadata 必须是字符串到字符串的映射")
		}
		metadata[k] = s
	}

	return SkillFrontmatter{
		Name: name, Description: description, License: fm.License,
		Compatibility: fm.Compatibility, AllowedTools: fm.AllowedTools, Metadata: metadata,
	}, body, nil
}

// ParseSkillMarkdown 在规范 frontmatter 校验之外，再校验 name 必须等于 Skill 的 slug（父目录名）。
// 失败返回 *SkillMarkdownIssue；成功返回解析后的 frontmatter。
func ParseSkillMarkdown(raw, expectedSlug string) (SkillFrontmatter, string, *SkillMarkdownIssue) {
	fm, body, issue := ParseSkillFrontmatter(raw)
	if issue != nil {
		return SkillFrontmatter{}, "", issue
	}
	if fm.Name != expectedSlug {
		return SkillFrontmatter{}, "", skillMarkdownIssue("name", IssueCodeInputSyntax,
			fmt.Sprintf("name 必须等于 Skill 的 slug（%s）：规范要求 name 与父目录名一致", expectedSlug))
	}
	return fm, body, nil
}

// yamlDoubleQuoted 用 JSON 字节串表示一个 YAML 双引号标量：YAML 1.2 是 JSON 的超集，
// 多行 / 引号 / 反斜杠 / 控制字符都能安全往返。
func yamlDoubleQuoted(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// BuildSkillMarkdown 在调用方只写了 Markdown 正文（没有 frontmatter）时，按 Skill 的平台元数据
// 补齐规范要求的 frontmatter（name = slug、description = 摘要，并把 owner / kind 放进 metadata）。
// 对于已经以 --- 开头的原文不调用此函数（走 ParseSkillMarkdown 严格校验）。
func BuildSkillMarkdown(body, slug, description, owner, kind string) string {
	var b strings.Builder
	b.WriteString("---\n")
	b.WriteString("name: " + slug + "\n")
	b.WriteString("description: " + yamlDoubleQuoted(description) + "\n")
	b.WriteString("metadata:\n")
	b.WriteString("  argus_owner: " + yamlDoubleQuoted(owner) + "\n")
	b.WriteString("  argus_kind: " + yamlDoubleQuoted(kind) + "\n")
	b.WriteString("---\n\n")
	b.WriteString(body)
	return b.String()
}
