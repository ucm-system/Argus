package api

// Skill 写入校验：请求体解码、元数据 / 正文 / 文件 / 引用的校验与归一化。

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"sort"
	"strings"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

type skillCreateRequest struct {
	Slug    string           `json:"slug"`
	Title   string           `json:"title"`
	Summary string           `json:"summary"`
	Kind    string           `json:"kind"`
	Owner   string           `json:"owner"`
	Runners []string         `json:"runners"`
	Tags    []string         `json:"tags"`
	Content string           `json:"content"`
	Refs    []store.SkillRef `json:"refs"`
	Files   []skillFileInput `json:"files"`
	Note    *string          `json:"note"`
}

// skillUpdateRequest：PATCH 只改元数据；省略的字段保留旧值。
// runners / tags 传 [] 清空。
type skillUpdateRequest struct {
	Title   *string   `json:"title"`
	Summary *string   `json:"summary"`
	Kind    *string   `json:"kind"`
	Owner   *string   `json:"owner"`
	Runners *[]string `json:"runners"`
	Tags    *[]string `json:"tags"`
}

type skillVersionCreateRequest struct {
	Content string           `json:"content"`
	Refs    []store.SkillRef `json:"refs"`
	Files   []skillFileInput `json:"files"`
	Note    *string          `json:"note"`
}

// skillFileInput 是写入请求里的一个附加文本文件。
type skillFileInput struct {
	Path     string `json:"path"`
	Content  string `json:"content"`
	Encoding string `json:"encoding"`
}

type skillPublishRequest struct {
	Version int `json:"version"`
}

type skillDeprecateRequest struct {
	Note *string `json:"note"`
}

// ---- 校验 -----------------------------------------------------------------

// decodeSkillJSON 用于可能携带 files 的 Skill 写入请求：上限放宽到 skillRequestBodyMaxBytes（20 MiB），
// 以容纳 10 MiB 的 Skill 包（D-101；普通管理 JSON 仍为 1 MiB）。
func (s *Server) decodeSkillJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, skillRequestBodyMaxBytes)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			fail(w, r, http.StatusRequestEntityTooLarge, domain.CodeValidationError,
				"请求体超过 20 MiB", map[string]any{"limit_bytes": skillRequestBodyMaxBytes}, false)
			return false
		}
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "读取请求体失败", nil, false)
		return false
	}
	if len(bytes.TrimSpace(body)) == 0 {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "请求体不能为空", nil, false)
		return false
	}
	if err := json.Unmarshal(body, v); err != nil {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError,
			"请求体不是合法 JSON", map[string]any{"reason": err.Error()}, false)
		return false
	}
	return true
}

// hasSkillControlChar：拒绝控制字符（0x00–0x1F、0x7F）；allowNewlines 时放行 \n 与 \t。
func hasSkillControlChar(s string, allowNewlines bool) bool {
	for _, r := range s {
		if r == 0x7f || (r < 0x20 && !(allowNewlines && (r == '\n' || r == '\t'))) {
			return true
		}
	}
	return false
}

func skillIssue(path, code, message string) map[string]any {
	return map[string]any{"path": path, "code": code, "message": message}
}

func checkSkillText(path, v string, max int, allowNewlines bool) (string, map[string]any) {
	trimmed := strings.TrimSpace(v)
	switch {
	case trimmed == "":
		return "", skillIssue(path, domain.IssueCodeRequired, path+" 不能为空")
	case len(trimmed) > max:
		return "", skillIssue(path, domain.IssueCodeTooLong,
			fmt.Sprintf("%s 不得超过 %d 字节", path, max))
	case hasSkillControlChar(trimmed, allowNewlines):
		return "", skillIssue(path, domain.IssueCodeInputSyntax, path+" 不能含控制字符")
	}
	return trimmed, nil
}

// skillMetaInput 是元数据校验的原始输入（创建与 PATCH 合并后共用一套校验）。
type skillMetaInput struct {
	Slug    string
	Title   string
	Summary string
	Kind    string
	Owner   string
	Runners []string
	Tags    []string
}

type skillMeta struct {
	Slug    string
	Title   string
	Summary string
	Kind    string
	Owner   string
	Runners []string
	Tags    []string
}

// validateSkillMeta 校验并归一化 Skill 元数据。checkSlug=true 用于创建（slug 必填且合法）。
func validateSkillMeta(in skillMetaInput, checkSlug bool) (skillMeta, []map[string]any) {
	var out skillMeta
	var issues []map[string]any

	if checkSlug {
		slug := strings.TrimSpace(in.Slug)
		switch {
		case slug == "":
			issues = append(issues, skillIssue("slug", domain.IssueCodeRequired, "slug 不能为空"))
		case !domain.ValidSkillSlug(slug):
			issues = append(issues, skillIssue("slug", domain.IssueCodeInputSyntax,
				"slug 必须是 1–64 位小写字母/数字/连字符，且以字母或数字开头"))
		default:
			out.Slug = slug
		}
	}

	check := func(path, raw string, max int, allowNewlines bool) string {
		v, iss := checkSkillText(path, raw, max, allowNewlines)
		if iss != nil {
			issues = append(issues, iss)
		}
		return v
	}
	out.Title = check("title", in.Title, skillTitleMaxLen, false)
	out.Summary = check("summary", in.Summary, skillSummaryMaxLen, true)
	out.Owner = check("owner", in.Owner, skillOwnerMaxLen, false)
	kind := strings.TrimSpace(in.Kind)
	switch {
	case kind == "":
		issues = append(issues, skillIssue("kind", domain.IssueCodeRequired, "kind 不能为空"))
	case !domain.ValidSkillKind(kind):
		issues = append(issues, skillIssue("kind", domain.IssueCodeEnum,
			"kind 只能是 runner|deploy|test-design|troubleshooting"))
	default:
		out.Kind = kind
	}

	// runners：非空字符串、小写字母/数字/连字符、≤63 字符；去重；最多 20 项。
	out.Runners = []string{}
	if len(in.Runners) > skillRunnersMaxCount {
		issues = append(issues, skillIssue("runners", domain.IssueCodeInputTooLarge,
			fmt.Sprintf("runners 最多 %d 项", skillRunnersMaxCount)))
	}
	seenRunner := map[string]bool{}
	for i, raw := range in.Runners {
		path := fmt.Sprintf("runners[%d]", i)
		name := strings.TrimSpace(raw)
		switch {
		case name == "":
			issues = append(issues, skillIssue(path, domain.IssueCodeRequired, path+" 不能为空"))
		case !domain.ValidRunnerName(name):
			issues = append(issues, skillIssue(path, domain.IssueCodeInputSyntax,
				path+" 必须是小写字母/数字/连字符，≤63 字符"))
		case seenRunner[name]:
			// 重复项静默去重（不制造无意义报错）
		default:
			seenRunner[name] = true
			out.Runners = append(out.Runners, name)
		}
	}

	// tags：去首尾空白、非空、≤50 字节、无控制字符；去重；最多 20 项。
	out.Tags = []string{}
	if len(in.Tags) > skillTagsMaxCount {
		issues = append(issues, skillIssue("tags", domain.IssueCodeInputTooLarge,
			fmt.Sprintf("tags 最多 %d 项", skillTagsMaxCount)))
	}
	seenTag := map[string]bool{}
	for i, raw := range in.Tags {
		path := fmt.Sprintf("tags[%d]", i)
		tag := strings.TrimSpace(raw)
		switch {
		case tag == "":
			issues = append(issues, skillIssue(path, domain.IssueCodeRequired, path+" 不能为空"))
		case len(tag) > skillTagMaxLen:
			issues = append(issues, skillIssue(path, domain.IssueCodeTooLong,
				fmt.Sprintf("%s 不得超过 %d 字节", path, skillTagMaxLen)))
		case hasSkillControlChar(tag, false):
			issues = append(issues, skillIssue(path, domain.IssueCodeInputSyntax, path+" 不能含控制字符"))
		case seenTag[tag]:
		default:
			seenTag[tag] = true
			out.Tags = append(out.Tags, tag)
		}
	}
	return out, issues
}

// validateSkillContent：正文非空、≤200 KiB（不改写原文——原样落库并算 sha256）。
func validateSkillContent(raw string) []map[string]any {
	if strings.TrimSpace(raw) == "" {
		return []map[string]any{skillIssue("content", domain.IssueCodeRequired, "content 不能为空")}
	}
	if len(raw) > skillContentMaxLen {
		return []map[string]any{skillIssue("content", domain.IssueCodeInputTooLarge,
			"SKILL.md（content）超过 200 KiB 上限")}
	}
	return nil
}

var skillFilePathPattern = regexp.MustCompile(`^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$`)

// validSkillFilePath 校验 Skill 包内相对路径：POSIX 分隔符、不允许绝对路径 / .. / 空段 / 反斜杠 / 控制字符。
func validSkillFilePath(p string) bool {
	if p == "" || len(p) > skillFilePathMaxLen || !skillFilePathPattern.MatchString(p) {
		return false
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

// validateSkillFiles 校验附加文件（SKILL.md 走 content，不放在 files 里）：
// path 为安全相对路径且不重复；content 默认为 UTF-8 文本，encoding=base64 时为二进制；
// 不再限制文件个数 / 单文件大小（只受整个 Skill 包技术上限 10 MiB 约束）；按 path 排序返回。
func validateSkillFiles(inputs []skillFileInput) ([]store.SkillFile, []map[string]any) {
	var issues []map[string]any
	out := make([]store.SkillFile, 0, len(inputs))
	seen := map[string]bool{}
	for i, in := range inputs {
		base := fmt.Sprintf("files[%d]", i)
		path := strings.TrimSpace(in.Path)
		switch {
		case path == "":
			issues = append(issues, skillIssue(base+".path", domain.IssueCodeRequired, base+".path 不能为空"))
		case path == domain.SkillMarkdownFileName:
			issues = append(issues, skillIssue(base+".path", domain.IssueCodeInputSyntax,
				"SKILL.md 是必需的根文件，请写在 content 字段里（不要放进 files）"))
		case !validSkillFilePath(path):
			issues = append(issues, skillIssue(base+".path", domain.IssueCodeInputSyntax,
				base+".path 必须是相对路径（如 scripts/run.sh、references/REFERENCE.md），只含字母数字 . _ - /，不能有 .. 或绝对路径"))
		case seen[path]:
			issues = append(issues, skillIssue(base+".path", domain.IssueCodeInputSyntax,
				base+".path 重复："+path))
		default:
			seen[path] = true
		}
		var data []byte
		encoding := strings.ToLower(strings.TrimSpace(in.Encoding))
		switch encoding {
		case "", "utf-8":
			if strings.ContainsRune(in.Content, '\x00') {
				issues = append(issues, skillIssue(base+".content", domain.IssueCodeInputSyntax,
					base+".content 含 NUL 字节；二进制内容请用 encoding=base64"))
				continue
			}
			data = []byte(in.Content)
		case "base64":
			decoded, derr := base64.StdEncoding.DecodeString(strings.TrimSpace(in.Content))
			if derr != nil {
				issues = append(issues, skillIssue(base+".content", domain.IssueCodeInputSyntax,
					base+".content 不是合法的 base64："+derr.Error()))
				continue
			}
			data = decoded
		default:
			issues = append(issues, skillIssue(base+".encoding", domain.IssueCodeEnum,
				base+".encoding 只能是 utf-8 或 base64"))
			continue
		}
		out = append(out, store.SkillFile{Path: path, Content: data, SizeBytes: len(data)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, issues
}

// normalizeSkillMarkdown 按 Agent Skills 规范处理 SKILL.md（content 字段）：
//   - 已经以 --- 开头：按规范严格解析 / 校验（name 必须等于 slug、description 必填 ≤1024 字符…）；
//   - 只写了 Markdown 正文：按平台元数据（slug / 摘要 / owner / kind）补齐规范 frontmatter。
//
// 返回规范化后的 SKILL.md 原文与校验 issues（path 形如 content.name / content.description）。
func normalizeSkillMarkdown(raw, slug, summary, owner, kind string) (string, []map[string]any) {
	content := raw
	if !domain.HasSkillFrontmatter(raw) {
		content = domain.BuildSkillMarkdown(raw, slug, summary, owner, kind)
	}
	if len(content) > skillContentMaxLen {
		return "", []map[string]any{skillIssue("content", domain.IssueCodeInputTooLarge,
			"SKILL.md（content）超过 200 KiB 上限")}
	}
	if _, _, issue := domain.ParseSkillMarkdown(content, slug); issue != nil {
		path := "content"
		if issue.Field != "" {
			path = "content." + issue.Field
		}
		return "", []map[string]any{skillIssue(path, issue.Code, issue.Message)}
	}
	return content, nil
}

// skillPackageSizeIssues 校验整个 Skill 包（SKILL.md + 附加文件）不超过平台技术上限 10 MiB。
func skillPackageSizeIssues(content string, files []store.SkillFile) []map[string]any {
	total := len(content)
	for i := range files {
		total += len(files[i].Content)
	}
	if total > skillPackageMaxBytes {
		return []map[string]any{skillIssue("files", domain.IssueCodeInputTooLarge,
			fmt.Sprintf("Skill 包总大小超过 %d MiB 上限（SKILL.md + files）", skillPackageMaxBytes/(1024*1024)))}
	}
	return nil
}

func validateSkillNote(note *string) []map[string]any {
	if note == nil {
		return nil
	}
	if len(*note) > skillNoteMaxLen {
		return []map[string]any{skillIssue("note", domain.IssueCodeTooLong, "note 不得超过 500 字节")}
	}
	return nil
}

// validateSkillRefs 校验 refs：最多 50 条；kind 白名单；ref 非空且 ≤500 字节；label 可空且 ≤200 字节。
func validateSkillRefs(refs []store.SkillRef) ([]store.SkillRef, []map[string]any) {
	var issues []map[string]any
	out := make([]store.SkillRef, 0, len(refs))
	if len(refs) > skillRefsMaxCount {
		issues = append(issues, skillIssue("refs", domain.IssueCodeInputTooLarge,
			fmt.Sprintf("refs 最多 %d 项", skillRefsMaxCount)))
	}
	for i, ref := range refs {
		base := fmt.Sprintf("refs[%d]", i)
		kind := strings.TrimSpace(ref.Kind)
		switch {
		case kind == "":
			issues = append(issues, skillIssue(base+".kind", domain.IssueCodeRequired, base+".kind 不能为空"))
		case !domain.ValidSkillRefKind(kind):
			issues = append(issues, skillIssue(base+".kind", domain.IssueCodeEnum,
				base+".kind 只能是 deploy_yaml|issue|profile|dataset|url"))
		}
		refText := strings.TrimSpace(ref.Ref)
		switch {
		case refText == "":
			issues = append(issues, skillIssue(base+".ref", domain.IssueCodeRequired, base+".ref 不能为空"))
		case len(refText) > skillRefMaxLen:
			issues = append(issues, skillIssue(base+".ref", domain.IssueCodeTooLong,
				fmt.Sprintf("%s.ref 不得超过 %d 字节", base, skillRefMaxLen)))
		case hasSkillControlChar(refText, false):
			issues = append(issues, skillIssue(base+".ref", domain.IssueCodeInputSyntax, base+".ref 不能含控制字符"))
		}
		var label *string
		if ref.Label != nil {
			l := strings.TrimSpace(*ref.Label)
			if l != "" {
				switch {
				case len(l) > skillLabelMaxLen:
					issues = append(issues, skillIssue(base+".label", domain.IssueCodeTooLong,
						fmt.Sprintf("%s.label 不得超过 %d 字节", base, skillLabelMaxLen)))
				case hasSkillControlChar(l, false):
					issues = append(issues, skillIssue(base+".label", domain.IssueCodeInputSyntax,
						base+".label 不能含控制字符"))
				default:
					label = &l
				}
			}
		}
		out = append(out, store.SkillRef{Kind: kind, Ref: refText, Label: label})
	}
	return out, issues
}
