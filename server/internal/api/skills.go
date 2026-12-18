package api

// Skill 库（D-91；D-93 Agent Skills 规范包；07 §5.10）。
//
// 语义要点：
//   - Skill 是**建议性、可版本化**的操作知识（Markdown 正文 + 关联对象引用），不是运行时配置，
//     也不替代 runner.yaml / OpenAPI / 提交校验 / 后端逻辑里的强制约束；
//   - 版本**追加式不可变**：只有 POST /skills/{skill_id}/versions 能加版本，没有任何端点能
//     改写或删除已有版本；正文的 SHA-256 随版本落库；
//   - 生命周期 draft → published → deprecated：新建为 draft；`POST .../publish` 把
//     published_version 钉到某个已存在版本（追加新版本不会自动上线）；`POST .../deprecate`
//     仅对已发布 Skill 生效，行与全部版本保留；无物理删除；
//   - 读 viewer+（注册在 prefix router）、写 operator+（requireRole 组）；
//   - Agent 只读面 `GET /skills/published*` 只返回 status=published 的 published_version，
//     草稿 / 已废弃 / 未发布的新版本一律不可见；
//   - 写操作与 audit_log 同事务提交；失败也记一条 rejected。

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

const (
	// 审计动作（03 §4.6.1）与对象类型。
	actionSkillCreated          = "skill_created"
	actionSkillUpdated          = "skill_updated"
	actionSkillVersionAdded     = "skill_version_added"
	actionSkillVersionUpdated   = "skill_version_updated"
	actionSkillVersionDiscarded = "skill_version_discarded"
	actionSkillPublished        = "skill_published"
	actionSkillDeprecated       = "skill_deprecated"
	objectTypeSkill             = "skill"

	skillTitleMaxLen     = 200
	skillSummaryMaxLen   = 500
	skillOwnerMaxLen     = 200
	skillNoteMaxLen      = 500
	skillContentMaxLen   = 200 * 1024
	skillRunnersMaxCount = 20
	skillTagsMaxCount    = 20
	skillTagMaxLen       = 50
	skillRefsMaxCount    = 50
	skillRefMaxLen       = 500
	skillLabelMaxLen     = 200
	skillSlugMaxLen      = 64
	skillQueryMaxLen     = 200
	// Agent Skills 规范包（D-93）：SKILL.md 是 content；其余文件放 files（scripts/ / references/ / assets/ …）。
	skillFilePathMaxLen = 255
	// D-101：只保留平台单包技术上限（10 MiB）；不再限制文件个数 / 单文件大小 / UTF-8 文本。
	skillPackageMaxBytes = 10 * 1024 * 1024
	// 二进制附件经 base64 后膨胀约 4/3（10 MiB 包 ≈ 13.3 MiB JSON），另留 SKILL.md / JSON 包装余量；
	// 中间件按路径为携带 files 的 Skill 写请求放通这个上限，其余 API 仍为 1 MiB。
	skillRequestBodyMaxBytes = 20 << 20

	// runnerRelatedSkillsLimit 是 Runner 目录 / 详情里 related_skills 摘要的条数上限
	// （只回元数据摘要，不把正文塞进目录；Agent 需要正文时再调 argus_get_skill）。
	runnerRelatedSkillsLimit = 5
)

// ---- DTO ------------------------------------------------------------------

type skillDTO struct {
	ID                      string     `json:"id"`
	Seq                     int        `json:"seq"`
	Slug                    string     `json:"slug"`
	Title                   string     `json:"title"`
	Summary                 string     `json:"summary"`
	Kind                    string     `json:"kind"`
	Status                  string     `json:"status"`
	Owner                   string     `json:"owner"`
	Runners                 []string   `json:"runners"`
	Tags                    []string   `json:"tags"`
	LatestVersion           int        `json:"latest_version"`
	HasUnpublishedCandidate bool       `json:"has_unpublished_candidate"`
	PublishedVersion        *int       `json:"published_version"`
	PublishedBy             *string    `json:"published_by"`
	PublishedAt             *time.Time `json:"published_at"`
	DeprecatedBy            *string    `json:"deprecated_by"`
	DeprecatedAt            *time.Time `json:"deprecated_at"`
	DeprecatedNote          *string    `json:"deprecated_note"`
	CreatedBy               string     `json:"created_by"`
	CreatedAt               time.Time  `json:"created_at"`
	UpdatedBy               string     `json:"updated_by"`
	UpdatedAt               time.Time  `json:"updated_at"`
}

type skillVersionDTO struct {
	SkillID   string           `json:"skill_id"`
	Version   int              `json:"version"`
	Note      *string          `json:"note"`
	Refs      []store.SkillRef `json:"refs"`
	Files     []skillFileDTO   `json:"files"`
	SHA256    string           `json:"sha256"`
	SizeBytes int              `json:"size_bytes"`
	Locked    bool             `json:"locked"`
	CreatedBy string           `json:"created_by"`
	CreatedAt time.Time        `json:"created_at"`
	// Content 只在单版本端点（GET .../versions/{version}）、已发布面详情与写入响应里出现；
	// 条目详情里的版本列表只回元数据。
	Content *string `json:"content,omitempty"`
}

// skillFileDTO 是 Skill 包里的一个附加文件（不含 SKILL.md）。
// 版本/列表里只回元数据（path/size_bytes/sha256）；管理面单版本编辑、写入响应与单文件端点带 content。
type skillFileDTO struct {
	Path      string  `json:"path"`
	SizeBytes int     `json:"size_bytes"`
	SHA256    string  `json:"sha256"`
	Content   *string `json:"content,omitempty"`
	Encoding  string  `json:"encoding,omitempty"`
}

// skillFileContentDTO 是“按需读取单个文件”的响应（GET .../files?path=…）。
type skillFileContentDTO struct {
	SkillID   string `json:"skill_id"`
	Version   int    `json:"version"`
	Path      string `json:"path"`
	Content   string `json:"content"`
	SizeBytes int    `json:"size_bytes"`
	SHA256    string `json:"sha256"`
	Encoding  string `json:"encoding"`
}

type skillDetailDTO struct {
	Skill    skillDTO          `json:"skill"`
	Versions []skillVersionDTO `json:"versions"`
}

// skillPublishedDetailDTO 是 Agent 只读面 `GET /skills/published/{slug}` 的响应：
// Skill 元数据 + **published_version** 的完整正文（不是 latest_version）。
type skillPublishedDetailDTO struct {
	// Source 是稳定的来源标识（`skill:<slug>@<published_version>`），Agent 引用时应连同版本 / owner 一起标注。
	Source  string          `json:"source"`
	Skill   skillDTO        `json:"skill"`
	Version skillVersionDTO `json:"version"`
}

func toSkillDTO(sk *store.Skill) skillDTO {
	runners := sk.Runners
	if runners == nil {
		runners = []string{}
	}
	tags := sk.Tags
	if tags == nil {
		tags = []string{}
	}
	return skillDTO{
		ID: sk.ID, Seq: sk.Seq, Slug: sk.Slug, Title: sk.Title, Summary: sk.Summary,
		Kind: sk.Kind, Status: sk.Status, Owner: sk.Owner, Runners: runners,
		Tags:          tags,
		LatestVersion: sk.LatestVersion, PublishedVersion: sk.PublishedVersion,
		HasUnpublishedCandidate: sk.HasUnpublishedCandidate,
		PublishedBy:             sk.PublishedBy, PublishedAt: sk.PublishedAt,
		DeprecatedBy: sk.DeprecatedBy, DeprecatedAt: sk.DeprecatedAt, DeprecatedNote: sk.DeprecatedNote,
		CreatedBy: sk.CreatedBy, CreatedAt: sk.CreatedAt,
		UpdatedBy: sk.UpdatedBy, UpdatedAt: sk.UpdatedAt,
	}
}

func toSkillVersionDTO(v *store.SkillVersion, withContent, withFileContent bool) skillVersionDTO {
	refs := v.Refs
	if refs == nil {
		refs = []store.SkillRef{}
	}
	files := make([]skillFileDTO, 0, len(v.Files))
	for i := range v.Files {
		files = append(files, toSkillFileDTO(&v.Files[i], withFileContent))
	}
	dto := skillVersionDTO{
		SkillID: v.SkillID, Version: v.Version, Note: v.Note, Refs: refs,
		Files:  files,
		SHA256: v.SHA256, SizeBytes: v.SizeBytes, Locked: v.Locked, CreatedBy: v.CreatedBy, CreatedAt: v.CreatedAt,
	}
	if withContent {
		content := v.Content
		dto.Content = &content
	}
	return dto
}

func toSkillFileDTO(f *store.SkillFile, withContent bool) skillFileDTO {
	dto := skillFileDTO{Path: f.Path, SizeBytes: f.SizeBytes, SHA256: f.SHA256}
	if withContent {
		content, encoding := encodeSkillFileContent(f.Content)
		dto.Encoding = encoding
		dto.Content = &content
	}
	return dto
}

// skillFileEncoding 判断附件按文本（UTF-8、无 NUL）还是 base64 传输 / 展示。
func skillFileEncoding(content []byte) string {
	if utf8.Valid(content) && bytes.IndexByte(content, 0) < 0 {
		return "utf-8"
	}
	return "base64"
}

func encodeSkillFileContent(data []byte) (string, string) {
	enc := skillFileEncoding(data)
	if enc == "base64" {
		return base64.StdEncoding.EncodeToString(data), enc
	}
	return string(data), enc
}

// runnerSkillRefDTO 是 Runner 目录 / 详情里的 related_skills 摘要（D-91 可发现性增强）：
// 只包含已发布 Skill 的定位与说明，不含正文；Agent 看到后调 argus_get_skill 取 published_version。
type runnerSkillRefDTO struct {
	Slug             string `json:"slug"`
	Title            string `json:"title"`
	Kind             string `json:"kind"`
	Summary          string `json:"summary"`
	PublishedVersion int    `json:"published_version"`
}

func toRunnerSkillRef(sk *store.Skill) runnerSkillRefDTO {
	dto := runnerSkillRefDTO{Slug: sk.Slug, Title: sk.Title, Kind: sk.Kind, Summary: sk.Summary}
	if sk.PublishedVersion != nil {
		dto.PublishedVersion = *sk.PublishedVersion
	}
	return dto
}

// runnerSkillSubject 是一次 Runner 引用（名字 + 版本），用于计算相关 Skill 摘要。
type runnerSkillSubject struct {
	Runner  string
	Version string
}

// applicableRunnerSkills 从已发布 Skill 列表里挑出适用于 runner 的摘要：
//   - Skill.runners 必须精确包含 runner（runners=[] 的通用 Skill 不在此处出现）；
//   - 按传入顺序（seq 升序）输出，最多 limit 条；
//   - 未发布 / 已废弃 / 无 published_version 的条目一律不出现在摘要里。
func applicableRunnerSkills(published []store.Skill, runner string, limit int) []runnerSkillRefDTO {
	out := make([]runnerSkillRefDTO, 0)
	if limit <= 0 {
		limit = runnerRelatedSkillsLimit
	}
	for i := range published {
		sk := &published[i]
		if sk.Status != domain.SkillStatusPublished || sk.PublishedVersion == nil {
			continue
		}
		matched := false
		for _, r := range sk.Runners {
			if r == runner {
				matched = true
				break
			}
		}
		if !matched {
			continue
		}
		out = append(out, toRunnerSkillRef(sk))
		if len(out) >= limit {
			break
		}
	}
	return out
}

// publishedSkillsForHints 取全部已发布 Skill 元数据（发现性提示用；失败只降级不阻断主流程）。
func (s *Server) publishedSkillsForHints(ctx context.Context) ([]store.Skill, error) {
	return s.st.Skills.List(ctx, nil, store.SkillFilter{Statuses: []string{domain.SkillStatusPublished}})
}

// relatedSkillsForRunner 是单个 Runner 的 related_skills 摘要；读库失败只降级为空数组。
func (s *Server) relatedSkillsForRunner(ctx context.Context, runner, version string) []runnerSkillRefDTO {
	published, err := s.publishedSkillsForHints(ctx)
	if err != nil {
		s.logger.Warn("读取已发布 Skill 摘要失败（Runner 目录继续返回，related_skills 降级为空）",
			"err", err, "runner", runner)
		return []runnerSkillRefDTO{}
	}
	return applicableRunnerSkills(published, runner, runnerRelatedSkillsLimit)
}

// relatedSkillsForSubjects 汇总多个 Runner 引用命中的已发布 Skill（按 slug 去重、总数 ≤ limit）。
func (s *Server) relatedSkillsForSubjects(ctx context.Context, subjects []runnerSkillSubject, limit int) []runnerSkillRefDTO {
	if len(subjects) == 0 {
		return []runnerSkillRefDTO{}
	}
	published, err := s.publishedSkillsForHints(ctx)
	if err != nil {
		s.logger.Warn("读取已发布 Skill 摘要失败（校验错误继续返回，related_skills 降级为空）", "err", err)
		return []runnerSkillRefDTO{}
	}
	if limit <= 0 {
		limit = runnerRelatedSkillsLimit
	}
	out := make([]runnerSkillRefDTO, 0)
	seen := map[string]bool{}
	for _, sub := range subjects {
		for _, hint := range applicableRunnerSkills(published, sub.Runner, limit) {
			if seen[hint.Slug] {
				continue
			}
			seen[hint.Slug] = true
			out = append(out, hint)
			if len(out) >= limit {
				return out
			}
		}
	}
	return out
}

// withRelatedSkills 返回带 related_skills 的 detail 副本（不改写原 map）。
func withRelatedSkills(detail map[string]any, hints []runnerSkillRefDTO) map[string]any {
	out := make(map[string]any, len(detail)+1)
	for k, v := range detail {
		out[k] = v
	}
	out["related_skills"] = hints
	return out
}

// failErrWithSkillHints 在提交校验失败（VALIDATION_ERROR）的 detail 里附加 related_skills 摘要：
// 只是发现性提示，不改变错误码 / retryable / issues，也不让 Skill 参与校验判定。
func (s *Server) failErrWithSkillHints(w http.ResponseWriter, r *http.Request, err error, subjects []runnerSkillSubject) {
	hints := s.relatedSkillsForSubjects(r.Context(), subjects, runnerRelatedSkillsLimit)
	if len(hints) == 0 {
		s.failErr(w, r, err)
		return
	}
	var ve *domain.ValidationError
	if errors.As(err, &ve) {
		f := ve.Failure()
		f.Detail = withRelatedSkills(f.Detail, hints)
		writeFailure(w, r, f)
		return
	}
	var fe *domain.FailureError
	if errors.As(err, &fe) {
		f := fe.Failure
		f.Detail = withRelatedSkills(f.Detail, hints)
		writeFailure(w, r, f)
		return
	}
	s.failErr(w, r, err)
}

// ---- 请求体 ---------------------------------------------------------------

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

// skillIDFromPath 取路径里的 skill_id（空串视为非法）。
func skillIDFromPath(r *http.Request) (string, bool) {
	id := strings.TrimSpace(chi.URLParam(r, "skill_id"))
	return id, id != ""
}

// ---- 查询解析 --------------------------------------------------------------

// parseSkillListQuery 解析列表查询参数（管理面与已发布面共用）。
// forcePublished=true 时强制只查已发布（忽略 status 参数）。
func parseSkillListQuery(r *http.Request, forcePublished bool) (store.SkillFilter, string, string) {
	q := r.URL.Query()
	f := store.SkillFilter{}
	if forcePublished {
		f.Statuses = []string{domain.SkillStatusPublished}
	} else if raw := strings.TrimSpace(q.Get("status")); raw != "" {
		seen := map[string]bool{}
		for _, part := range strings.Split(raw, ",") {
			st := strings.TrimSpace(part)
			if st == "" {
				continue
			}
			if !domain.ValidSkillStatus(st) {
				return f, "status", "status 只能是 draft|published|deprecated（可逗号分隔多个）"
			}
			if !seen[st] {
				seen[st] = true
				f.Statuses = append(f.Statuses, st)
			}
		}
	}
	if kind := strings.TrimSpace(q.Get("kind")); kind != "" {
		if !domain.ValidSkillKind(kind) {
			return f, "kind", "kind 只能是 runner|deploy|test-design|troubleshooting"
		}
		f.Kind = kind
	}
	f.Runner = strings.TrimSpace(q.Get("runner"))
	if f.Runner != "" && !domain.ValidRunnerName(f.Runner) {
		return f, "runner", "runner 必须是小写字母/数字/连字符，≤63 字符"
	}
	f.Tag = strings.TrimSpace(q.Get("tag"))
	if len(f.Tag) > skillTagMaxLen {
		return f, "tag", fmt.Sprintf("tag 不得超过 %d 字节", skillTagMaxLen)
	}
	f.Q = strings.TrimSpace(q.Get("q"))
	if len(f.Q) > skillQueryMaxLen {
		return f, "q", fmt.Sprintf("q 不得超过 %d 字节", skillQueryMaxLen)
	}
	f.RefKind = strings.TrimSpace(q.Get("ref_kind"))
	f.Ref = strings.TrimSpace(q.Get("ref"))
	if f.RefKind != "" || f.Ref != "" {
		if f.RefKind == "" || f.Ref == "" {
			return f, "ref", "ref_kind 与 ref 必须同时提供"
		}
		if !domain.ValidSkillRefKind(f.RefKind) {
			return f, "ref_kind", "ref_kind 只能是 deploy_yaml|issue|profile|dataset|url"
		}
		if len(f.Ref) > skillRefMaxLen {
			return f, "ref", fmt.Sprintf("ref 不得超过 %d 字节", skillRefMaxLen)
		}
	}
	return f, "", ""
}

// ---- 读（viewer+） --------------------------------------------------------

// handleListSkills 是 GET /api/v1/skills（viewer+）：管理面列表，默认含全部状态（草稿 / 已发布 / 已废弃），
// 按稳定序号升序；只回元数据，不含正文。
func (s *Server) handleListSkills(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	f, field, msg := parseSkillListQuery(r, false)
	if field != "" {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "查询参数非法",
			map[string]any{"field": field, "reason": msg}, false)
		return
	}
	rows, err := s.st.Skills.List(ctx, nil, f)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	items := make([]skillDTO, 0, len(rows))
	for i := range rows {
		items = append(items, toSkillDTO(&rows[i]))
	}
	writeJSON(w, http.StatusOK, paged[skillDTO]{Items: items})
}

// handleGetSkill 是 GET /api/v1/skills/{skill_id}（viewer+）：元数据 + 全部版本元数据（不含正文）。
func (s *Server) handleGetSkill(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, ok := skillIDFromPath(r)
	if !ok {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "路径里的 skill_id 非法",
			map[string]any{"param": "skill_id"}, false)
		return
	}
	sk, err := s.st.Skills.Get(ctx, nil, id)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	versions, err := s.st.Skills.ListVersions(ctx, nil, id)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	items := make([]skillVersionDTO, 0, len(versions))
	for i := range versions {
		items = append(items, toSkillVersionDTO(&versions[i], false, false))
	}
	writeJSON(w, http.StatusOK, skillDetailDTO{Skill: toSkillDTO(sk), Versions: items})
}

// parseSkillVersionPath 解析路径里的版本号：必须是 ≥1 的整数。
func parseSkillVersionPath(r *http.Request, param string) (int, bool) {
	n, err := strconv.Atoi(strings.TrimSpace(chi.URLParam(r, param)))
	return n, err == nil && n >= 1
}

// handleGetSkillVersion 是 GET /api/v1/skills/{skill_id}/versions/{version}（viewer+）：
// 单版本全文（含 content 与 refs），含未发布草稿版本——管理面用；Agent 走 /skills/published。
func (s *Server) handleGetSkillVersion(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, ok := skillIDFromPath(r)
	if !ok {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "路径里的 skill_id 非法",
			map[string]any{"param": "skill_id"}, false)
		return
	}
	version, ok := parseSkillVersionPath(r, "version")
	if !ok {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "路径里的 version 必须是 ≥1 的整数",
			map[string]any{"param": "version"}, false)
		return
	}
	if _, err := s.st.Skills.Get(ctx, nil, id); err != nil {
		s.failErr(w, r, err)
		return
	}
	v, err := s.st.Skills.GetVersion(ctx, nil, id, version)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	// 管理面单版本编辑需要附加文件正文（Agent 已发布面详情只回清单，见 handleGetPublishedSkill）。
	for i := range v.Files {
		f, ferr := s.st.Skills.GetFile(ctx, nil, id, version, v.Files[i].Path)
		if ferr != nil {
			s.failErr(w, r, ferr)
			return
		}
		v.Files[i].Content = f.Content
	}
	writeJSON(w, http.StatusOK, toSkillVersionDTO(v, true, true))
}

// skillFileQueryPath 解析并校验附加文件查询参数 path（相对 Skill 根目录，不允许 SKILL.md）。
// 不合法时返回 (path, false, reason)。
func skillFileQueryPath(r *http.Request) (string, bool) {
	p := strings.TrimSpace(r.URL.Query().Get("path"))
	if p == "" {
		return "", false
	}
	if p == domain.SkillMarkdownFileName {
		return p, false
	}
	return p, validSkillFilePath(p)
}

// handleGetSkillFile 是 GET /api/v1/skills/{skill_id}/versions/{version}/files?path=（viewer+）：
// 管理面按需读取某版本的附加文件原文（scripts/ / references/ / assets/ …；SKILL.md 走版本 content）。
func (s *Server) handleGetSkillFile(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, ok := skillIDFromPath(r)
	if !ok {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "路径里的 skill_id 非法",
			map[string]any{"param": "skill_id"}, false)
		return
	}
	version, ok := parseSkillVersionPath(r, "version")
	if !ok {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "路径里的 version 必须是 ≥1 的整数",
			map[string]any{"param": "version"}, false)
		return
	}
	path, ok := skillFileQueryPath(r)
	if !ok {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "查询参数 path 非法",
			map[string]any{"field": "path", "reason": "path 必须是附加文件的相对路径（如 scripts/run.sh）；SKILL.md 请读版本 content"}, false)
		return
	}
	if _, err := s.st.Skills.Get(ctx, nil, id); err != nil {
		s.failErr(w, r, err)
		return
	}
	f, err := s.st.Skills.GetFile(ctx, nil, id, version, path)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	content, encoding := encodeSkillFileContent(f.Content)
	writeJSON(w, http.StatusOK, skillFileContentDTO{
		SkillID: f.SkillID, Version: f.Version, Path: f.Path, Content: content, Encoding: encoding,
		SizeBytes: f.SizeBytes, SHA256: f.SHA256,
	})
}

// handleListPublishedSkills 是 GET /api/v1/skills/published（viewer+）：
// Agent 只读面，只返回 status=published 的 Skill 元数据（不含正文，正文走 /skills/published/{slug}）。
// 支持 runner / runner_version / kind / tag / q / ref_kind+ref 过滤；草稿与已废弃一律不可见。
func (s *Server) handleListPublishedSkills(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	f, field, msg := parseSkillListQuery(r, true)
	if field != "" {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "查询参数非法",
			map[string]any{"field": field, "reason": msg}, false)
		return
	}
	rows, err := s.st.Skills.List(ctx, nil, f)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	items := make([]skillDTO, 0, len(rows))
	for i := range rows {
		items = append(items, toSkillDTO(&rows[i]))
	}
	writeJSON(w, http.StatusOK, paged[skillDTO]{Items: items})
}

// handleGetPublishedSkill 是 GET /api/v1/skills/published/{slug}（viewer+）：
// 返回已发布 Skill 的元数据 + **published_version** 的完整正文与 refs。
// 草稿 / 已废弃 / 不存在统一 404，不泄露未发布内容。
func (s *Server) handleGetPublishedSkill(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	slug := strings.TrimSpace(chi.URLParam(r, "slug"))
	if slug == "" {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "路径里的 slug 非法",
			map[string]any{"param": "slug"}, false)
		return
	}
	sk, err := s.st.Skills.GetBySlug(ctx, nil, slug)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			fail(w, r, http.StatusNotFound, domain.CodeNotFound, "已发布的 Skill 不存在",
				map[string]any{"slug": slug}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	if sk.Status != domain.SkillStatusPublished || sk.PublishedVersion == nil {
		fail(w, r, http.StatusNotFound, domain.CodeNotFound, "已发布的 Skill 不存在",
			map[string]any{"slug": slug}, false)
		return
	}
	v, err := s.st.Skills.GetVersion(ctx, nil, sk.ID, *sk.PublishedVersion)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, skillPublishedDetailDTO{
		Source:  fmt.Sprintf("skill:%s@%d", sk.Slug, *sk.PublishedVersion),
		Skill:   toSkillDTO(sk),
		Version: toSkillVersionDTO(v, true, false),
	})
}

// handleGetPublishedSkillFile 是 GET /api/v1/skills/published/{slug}/files?path=（viewer+）：
// Agent 只读面的按需文件读取（progressive disclosure：先拿 SKILL.md + files manifest，再按需取单个文件）。
// 只读 published_version 的文件；草稿 / 已废弃 / 不存在统一 404。
func (s *Server) handleGetPublishedSkillFile(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	slug := strings.TrimSpace(chi.URLParam(r, "slug"))
	if slug == "" {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "路径里的 slug 非法",
			map[string]any{"param": "slug"}, false)
		return
	}
	path, ok := skillFileQueryPath(r)
	if !ok {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "查询参数 path 非法",
			map[string]any{"field": "path", "reason": "path 必须是附加文件的相对路径（如 scripts/run.sh）；SKILL.md 请读 /skills/published/{slug} 的 version.content"}, false)
		return
	}
	sk, err := s.st.Skills.GetBySlug(ctx, nil, slug)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			fail(w, r, http.StatusNotFound, domain.CodeNotFound, "已发布的 Skill 不存在",
				map[string]any{"slug": slug}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	if sk.Status != domain.SkillStatusPublished || sk.PublishedVersion == nil {
		fail(w, r, http.StatusNotFound, domain.CodeNotFound, "已发布的 Skill 不存在",
			map[string]any{"slug": slug}, false)
		return
	}
	f, err := s.st.Skills.GetFile(ctx, nil, sk.ID, *sk.PublishedVersion, path)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			fail(w, r, http.StatusNotFound, domain.CodeNotFound, "Skill 文件不存在",
				map[string]any{"slug": slug, "path": path}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	content, encoding := encodeSkillFileContent(f.Content)
	writeJSON(w, http.StatusOK, skillFileContentDTO{
		SkillID: f.SkillID, Version: f.Version, Path: f.Path, Content: content, Encoding: encoding,
		SizeBytes: f.SizeBytes, SHA256: f.SHA256,
	})
}

// loadSkillVersionPackage 读取一个版本的完整包内容（SKILL.md + 每个附加文件的正文）。
// 包总量有技术上限（10 MiB），在内存里组装 ZIP 足够；管理面可下载任意版本（含草稿）。
func (s *Server) loadSkillVersionPackage(ctx context.Context, skillID string, version int) (*store.SkillVersion, error) {
	v, err := s.st.Skills.GetVersion(ctx, nil, skillID, version)
	if err != nil {
		return nil, err
	}
	for i := range v.Files {
		f, ferr := s.st.Skills.GetFile(ctx, nil, skillID, version, v.Files[i].Path)
		if ferr != nil {
			return nil, ferr
		}
		v.Files[i].Content = f.Content
	}
	return v, nil
}

// buildSkillPackageZip 把版本组装成标准 Agent Skills 目录结构的 ZIP：
// 根下是 SKILL.md，附加文件按各自相对路径（scripts/…、references/…、assets/…）平铺。
// 用固定方法 / 权限，无时间戳依赖，相同版本内容产生稳定字节（可用 X-Package-Sha256 校验）。
func buildSkillPackageZip(v *store.SkillVersion) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name string, content []byte, mode fs.FileMode) error {
		hdr := &zip.FileHeader{Name: name, Method: zip.Deflate}
		hdr.SetMode(mode)
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			return err
		}
		_, err = w.Write(content)
		return err
	}
	if err := add(domain.SkillMarkdownFileName, []byte(v.Content), 0o644); err != nil {
		_ = zw.Close()
		return nil, err
	}
	for i := range v.Files {
		mode := fs.FileMode(0o644)
		if strings.HasPrefix(v.Files[i].Path, "scripts/") {
			mode = 0o755
		}
		if err := add(v.Files[i].Path, v.Files[i].Content, mode); err != nil {
			_ = zw.Close()
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func writeSkillPackageZip(w http.ResponseWriter, r *http.Request, slug string, v *store.SkillVersion) {
	data, err := buildSkillPackageZip(v)
	if err != nil {
		fail(w, r, http.StatusInternalServerError, domain.CodeInternalError, "Skill 包生成失败",
			map[string]any{"reason": err.Error()}, false)
		return
	}
	sum := sha256.Sum256(data)
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s-v%d.zip"`, slug, v.Version))
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.Header().Set("X-Package-Sha256", fmt.Sprintf("%x", sum))
	w.Header().Set("X-Skill-Version", strconv.Itoa(v.Version))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

// handleGetSkillPackageZip 是 GET /api/v1/skills/{skill_id}/versions/{version}/package.zip（viewer+）：
// 管理面下载任意版本的完整 Skill 包（SKILL.md + scripts/ / references/ / assets/ …；可含草稿版本）。
func (s *Server) handleGetSkillPackageZip(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, ok := skillIDFromPath(r)
	if !ok {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "路径里的 skill_id 非法",
			map[string]any{"param": "skill_id"}, false)
		return
	}
	version, ok := parseSkillVersionPath(r, "version")
	if !ok {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "路径里的 version 必须是 ≥1 的整数",
			map[string]any{"param": "version"}, false)
		return
	}
	sk, err := s.st.Skills.Get(ctx, nil, id)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	v, err := s.loadSkillVersionPackage(ctx, id, version)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	writeSkillPackageZip(w, r, sk.Slug, v)
}

// handleGetPublishedSkillPackageZip 是 GET /api/v1/skills/published/{slug}/package.zip（viewer+）：
// Agent 只读面下载 published_version 的完整包（供「复制安装 Prompt」或工具直接安装）；
// 草稿 / 已废弃 / 不存在统一 404，未发布的新版本不会被打包。
func (s *Server) handleGetPublishedSkillPackageZip(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	slug := strings.TrimSpace(chi.URLParam(r, "slug"))
	if slug == "" {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "路径里的 slug 非法",
			map[string]any{"param": "slug"}, false)
		return
	}
	sk, err := s.st.Skills.GetBySlug(ctx, nil, slug)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			fail(w, r, http.StatusNotFound, domain.CodeNotFound, "已发布的 Skill 不存在",
				map[string]any{"slug": slug}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	if sk.Status != domain.SkillStatusPublished || sk.PublishedVersion == nil {
		fail(w, r, http.StatusNotFound, domain.CodeNotFound, "已发布的 Skill 不存在",
			map[string]any{"slug": slug}, false)
		return
	}
	v, err := s.loadSkillVersionPackage(ctx, sk.ID, *sk.PublishedVersion)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	writeSkillPackageZip(w, r, sk.Slug, v)
}

// ---- 写（operator+） ------------------------------------------------------

// handleCreateSkill 是 POST /api/v1/skills（operator+，201）：建 Skill 并写入首版正文（v1），状态 draft。
func (s *Server) handleCreateSkill(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req skillCreateRequest
	if !s.decodeSkillJSON(w, r, &req) {
		return
	}
	meta, issues := validateSkillMeta(skillMetaInput{
		Slug: req.Slug, Title: req.Title, Summary: req.Summary, Kind: req.Kind, Owner: req.Owner,
		Runners: req.Runners, Tags: req.Tags,
	}, true)
	refs, refIssues := validateSkillRefs(req.Refs)
	files, fileIssues := validateSkillFiles(req.Files)
	issues = append(issues, validateSkillContent(req.Content)...)
	issues = append(issues, refIssues...)
	issues = append(issues, fileIssues...)
	issues = append(issues, validateSkillNote(req.Note)...)
	content := req.Content
	if len(issues) == 0 {
		normalized, mdIssues := normalizeSkillMarkdown(req.Content, meta.Slug, meta.Summary, meta.Owner, meta.Kind)
		if len(mdIssues) > 0 {
			issues = append(issues, mdIssues...)
		} else {
			content = normalized
			issues = append(issues, skillPackageSizeIssues(content, files)...)
		}
	}
	if len(issues) > 0 {
		s.rejectValidation(w, r, actionSkillCreated, objectTypeSkill, "",
			"Skill 校验失败", map[string]any{"issues": issues})
		return
	}
	// slug 唯一：先给可读的 409（并发窗口由 store 的 UNIQUE 冲突兜底）。
	if _, err := s.st.Skills.GetBySlug(ctx, nil, meta.Slug); err == nil {
		s.rejectWrite(w, r, actionSkillCreated, objectTypeSkill, "",
			http.StatusConflict, domain.CodeConflict, "slug 已存在",
			map[string]any{"slug": meta.Slug}, false)
		return
	} else if !errors.Is(err, domain.ErrNotFound) {
		s.failErr(w, r, err)
		return
	}

	sk := &store.Skill{
		ID: store.NewSkillID(time.Now()), Slug: meta.Slug, Title: meta.Title, Summary: meta.Summary,
		Kind: meta.Kind, Status: domain.SkillStatusDraft, Owner: meta.Owner,
		Runners: meta.Runners, Tags: meta.Tags,
		CreatedBy: Actor(ctx), UpdatedBy: Actor(ctx),
	}
	version := &store.SkillVersion{Content: content, Files: files, Refs: refs, Note: req.Note, CreatedBy: Actor(ctx)}
	err := s.st.InAuditedTx(ctx, s.auditEntry(r, actionSkillCreated, objectTypeSkill, sk.ID,
		map[string]any{"slug": meta.Slug, "kind": meta.Kind, "version": 1,
			"size_bytes": len(content), "file_count": len(files), "runners": meta.Runners}), func(tx pgx.Tx) error {
		if err := s.st.Skills.Create(ctx, tx, sk); err != nil {
			return err
		}
		version.SkillID = sk.ID
		return s.st.Skills.AppendVersion(ctx, tx, version)
	})
	if err != nil {
		s.failSkillWrite(w, r, actionSkillCreated, sk.ID, err)
		return
	}
	sk.LatestVersion = version.Version
	s.logger.Info("skill created", "id", sk.ID, "slug", sk.Slug, "seq", sk.Seq, "version", version.Version)
	writeJSON(w, http.StatusCreated, toSkillDTO(sk))
}

// handleUpdateSkill 是 PATCH /api/v1/skills/{skill_id}（operator+，200）：只改元数据。
// slug / status / content / refs / version 不可通过 PATCH 改（正文请追加新版本）。
func (s *Server) handleUpdateSkill(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, ok := skillIDFromPath(r)
	if !ok {
		s.rejectValidation(w, r, actionSkillUpdated, objectTypeSkill, "",
			"路径里的 skill_id 非法", map[string]any{"param": "skill_id"})
		return
	}
	var req skillUpdateRequest
	raw, ok := s.decodeAdminJSONRaw(w, r, &req)
	if !ok {
		return
	}
	if key := jsonHasAnyKey(raw, "slug", "status", "content", "refs", "files", "version", "published_version",
		"latest_version", "note"); key != "" {
		s.rejectValidation(w, r, actionSkillUpdated, objectTypeSkill, id,
			"Skill 只允许改元数据", map[string]any{"issues": []map[string]any{skillIssue(key,
				domain.IssueCodeUnsupported,
				key+" 不可通过 PATCH 修改：正文/refs 请 POST /skills/{skill_id}/versions 追加新版本；"+
					"slug 不可改；状态请用 publish / deprecate 端点")}})
		return
	}
	cur, err := s.st.Skills.Get(ctx, nil, id)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			s.rejectWrite(w, r, actionSkillUpdated, objectTypeSkill, id,
				http.StatusNotFound, domain.CodeNotFound, "Skill 不存在",
				map[string]any{"skill_id": id}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	in := skillMetaInput{
		Slug: cur.Slug, Title: cur.Title, Summary: cur.Summary, Kind: cur.Kind, Owner: cur.Owner,
		Runners: cur.Runners, Tags: cur.Tags,
	}
	if req.Title != nil {
		in.Title = *req.Title
	}
	if req.Summary != nil {
		in.Summary = *req.Summary
	}
	if req.Kind != nil {
		in.Kind = *req.Kind
	}
	if req.Owner != nil {
		in.Owner = *req.Owner
	}
	if req.Runners != nil {
		in.Runners = *req.Runners
	}
	if req.Tags != nil {
		in.Tags = *req.Tags
	}
	meta, issues := validateSkillMeta(in, false)
	if len(issues) > 0 {
		s.rejectValidation(w, r, actionSkillUpdated, objectTypeSkill, id,
			"Skill 校验失败", map[string]any{"issues": issues})
		return
	}
	next := &store.Skill{
		ID: id, Title: meta.Title, Summary: meta.Summary, Kind: meta.Kind, Owner: meta.Owner,
		Runners: meta.Runners, Tags: meta.Tags,
		UpdatedBy: Actor(ctx),
	}
	err = s.st.InAuditedTx(ctx, s.auditEntry(r, actionSkillUpdated, objectTypeSkill, id,
		map[string]any{"slug": cur.Slug, "kind": next.Kind, "title": next.Title,
			"runners": next.Runners, "tags": next.Tags}), func(tx pgx.Tx) error {
		return s.st.Skills.UpdateMeta(ctx, tx, next)
	})
	if err != nil {
		s.failSkillWrite(w, r, actionSkillUpdated, id, err)
		return
	}
	// 回填不可变字段，返回完整条目。
	next.Seq, next.Slug, next.Status = cur.Seq, cur.Slug, cur.Status
	next.LatestVersion, next.PublishedVersion = cur.LatestVersion, cur.PublishedVersion
	next.HasUnpublishedCandidate = cur.HasUnpublishedCandidate
	next.PublishedBy, next.PublishedAt = cur.PublishedBy, cur.PublishedAt
	next.DeprecatedBy, next.DeprecatedAt, next.DeprecatedNote = cur.DeprecatedBy, cur.DeprecatedAt, cur.DeprecatedNote
	next.CreatedBy, next.CreatedAt = cur.CreatedBy, cur.CreatedAt
	s.logger.Info("skill updated", "id", id, "slug", cur.Slug)
	writeJSON(w, http.StatusOK, toSkillDTO(next))
}

// handleCreateSkillVersion 是 POST /api/v1/skills/{skill_id}/versions（operator+，201）：
// 追加一个不可变的新版本。已发布 Skill 追加后 published_version 不变（新版是未发布候选）。
func (s *Server) handleCreateSkillVersion(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, ok := skillIDFromPath(r)
	if !ok {
		s.rejectValidation(w, r, actionSkillVersionAdded, objectTypeSkill, "",
			"路径里的 skill_id 非法", map[string]any{"param": "skill_id"})
		return
	}
	var req skillVersionCreateRequest
	if !s.decodeSkillJSON(w, r, &req) {
		return
	}
	refs, issues := validateSkillRefs(req.Refs)
	files, fileIssues := validateSkillFiles(req.Files)
	issues = append(validateSkillContent(req.Content), issues...)
	issues = append(issues, fileIssues...)
	issues = append(issues, validateSkillNote(req.Note)...)
	cur, err := s.st.Skills.Get(ctx, nil, id)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			s.rejectWrite(w, r, actionSkillVersionAdded, objectTypeSkill, id,
				http.StatusNotFound, domain.CodeNotFound, "Skill 不存在",
				map[string]any{"skill_id": id}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	content := req.Content
	if len(issues) == 0 {
		normalized, mdIssues := normalizeSkillMarkdown(req.Content, cur.Slug, cur.Summary, cur.Owner, cur.Kind)
		if len(mdIssues) > 0 {
			issues = append(issues, mdIssues...)
		} else {
			content = normalized
			issues = append(issues, skillPackageSizeIssues(content, files)...)
		}
	}
	if len(issues) > 0 {
		s.rejectValidation(w, r, actionSkillVersionAdded, objectTypeSkill, id,
			"Skill 版本校验失败", map[string]any{"issues": issues})
		return
	}
	version := &store.SkillVersion{SkillID: id, Content: content, Files: files, Refs: refs, Note: req.Note,
		CreatedBy: Actor(ctx)}
	// 版本号在事务里才确定（latest_version + 1），审计条目也放进同一事务：业务写成功带真实版本号。
	err = s.st.InTx(ctx, func(tx pgx.Tx) error {
		if err := s.st.Skills.AppendVersion(ctx, tx, version); err != nil {
			return err
		}
		if err := s.st.AppendAuditTx(ctx, tx, s.auditEntry(r, actionSkillVersionAdded, objectTypeSkill, id,
			map[string]any{"version": version.Version, "sha256": version.SHA256,
				"size_bytes": len(content), "file_count": len(files)})); err != nil {
			return fmt.Errorf("api: 审计写入失败，业务变更已回滚: %w: %w", domain.ErrTx, err)
		}
		return nil
	})
	if err != nil {
		s.failSkillWrite(w, r, actionSkillVersionAdded, id, err)
		return
	}
	s.logger.Info("skill version appended", "id", id, "version", version.Version, "sha256", version.SHA256)
	writeJSON(w, http.StatusCreated, toSkillVersionDTO(version, true, true))
}

// handleUpdateSkillVersion 是 PUT /api/v1/skills/{skill_id}/versions/{version}（operator+，200）：
// 原地替换**最新且从未发布过**的草稿版本（D-97）。请求体与追加版本相同（content / files / refs / note）；
// 不改变版本号、latest_version 与 published_version。已发布过的版本永久 locked（409 CONFLICT，
// detail.reason=VERSION_LOCKED），非最新版本不可改（detail.reason=NOT_LATEST）；只能追加新版本。
func (s *Server) handleUpdateSkillVersion(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, ok := skillIDFromPath(r)
	if !ok {
		s.rejectValidation(w, r, actionSkillVersionUpdated, objectTypeSkill, "",
			"路径里的 skill_id 非法", map[string]any{"param": "skill_id"})
		return
	}
	versionNo, ok := parseSkillVersionPath(r, "version")
	if !ok {
		s.rejectValidation(w, r, actionSkillVersionUpdated, objectTypeSkill, id,
			"路径里的 version 必须是 ≥1 的整数", map[string]any{"param": "version"})
		return
	}
	var req skillVersionCreateRequest
	if !s.decodeSkillJSON(w, r, &req) {
		return
	}
	cur, err := s.st.Skills.Get(ctx, nil, id)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			s.rejectWrite(w, r, actionSkillVersionUpdated, objectTypeSkill, id,
				http.StatusNotFound, domain.CodeNotFound, "Skill 不存在",
				map[string]any{"skill_id": id}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	existing, err := s.st.Skills.GetVersion(ctx, nil, id, versionNo)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			s.rejectWrite(w, r, actionSkillVersionUpdated, objectTypeSkill, id,
				http.StatusNotFound, domain.CodeNotFound, "Skill 版本不存在",
				map[string]any{"skill_id": id, "version": versionNo}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	if versionNo != cur.LatestVersion || existing.Locked {
		reason := "NOT_LATEST"
		msg := "只能修改最新版本；要改历史版本请追加新版本"
		if existing.Locked {
			reason = "VERSION_LOCKED"
			msg = "已发布过的版本不可修改；请追加新版本"
		}
		s.rejectWrite(w, r, actionSkillVersionUpdated, objectTypeSkill, id,
			http.StatusConflict, domain.CodeConflict, msg,
			map[string]any{
				"skill_id": id, "version": versionNo, "latest_version": cur.LatestVersion,
				"locked": existing.Locked, "reason": reason,
			}, false)
		return
	}

	refs, issues := validateSkillRefs(req.Refs)
	files, fileIssues := validateSkillFiles(req.Files)
	issues = append(validateSkillContent(req.Content), issues...)
	issues = append(issues, fileIssues...)
	issues = append(issues, validateSkillNote(req.Note)...)
	content := req.Content
	if len(issues) == 0 {
		normalized, mdIssues := normalizeSkillMarkdown(req.Content, cur.Slug, cur.Summary, cur.Owner, cur.Kind)
		if len(mdIssues) > 0 {
			issues = append(issues, mdIssues...)
		} else {
			content = normalized
			issues = append(issues, skillPackageSizeIssues(content, files)...)
		}
	}
	if len(issues) > 0 {
		s.rejectValidation(w, r, actionSkillVersionUpdated, objectTypeSkill, id,
			"Skill 版本校验失败", map[string]any{"issues": issues})
		return
	}
	existing.Content = content
	existing.Files = files
	existing.Refs = refs
	existing.Note = req.Note
	err = s.st.InTx(ctx, func(tx pgx.Tx) error {
		if err := s.st.Skills.UpdateDraftVersion(ctx, tx, existing, Actor(ctx)); err != nil {
			return err
		}
		if err := s.st.AppendAuditTx(ctx, tx, s.auditEntry(r, actionSkillVersionUpdated, objectTypeSkill, id,
			map[string]any{"version": existing.Version, "sha256": existing.SHA256,
				"size_bytes": len(content), "file_count": len(files)})); err != nil {
			return fmt.Errorf("api: 审计写入失败，业务变更已回滚: %w: %w", domain.ErrTx, err)
		}
		return nil
	})
	if err != nil {
		s.failSkillWrite(w, r, actionSkillVersionUpdated, id, err)
		return
	}
	s.logger.Info("skill draft version updated", "id", id, "version", existing.Version, "sha256", existing.SHA256)
	writeJSON(w, http.StatusOK, toSkillVersionDTO(existing, true, true))
}

// handleDiscardSkillVersion 是 DELETE /api/v1/skills/{skill_id}/versions/{version}（operator+，204，D-97/D-99）：
// 丢弃最新且从未发布过的草稿版本：N>1 时删除 vN（含附加文件）并把 latest_version 回退到 N-1；
// N=1 时删除整个从未发布过的草稿 Skill（行 / 版本 / 附件）。已发布过 → 409 VERSION_LOCKED；非最新 → 409 NOT_LATEST。
func (s *Server) handleDiscardSkillVersion(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, ok := skillIDFromPath(r)
	if !ok {
		s.rejectValidation(w, r, actionSkillVersionDiscarded, objectTypeSkill, "",
			"路径里的 skill_id 非法", map[string]any{"param": "skill_id"})
		return
	}
	versionNo, ok := parseSkillVersionPath(r, "version")
	if !ok {
		s.rejectValidation(w, r, actionSkillVersionDiscarded, objectTypeSkill, id,
			"路径里的 version 必须是 ≥1 的整数", map[string]any{"param": "version"})
		return
	}
	cur, err := s.st.Skills.Get(ctx, nil, id)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			s.rejectWrite(w, r, actionSkillVersionDiscarded, objectTypeSkill, id,
				http.StatusNotFound, domain.CodeNotFound, "Skill 不存在",
				map[string]any{"skill_id": id}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	existing, err := s.st.Skills.GetVersion(ctx, nil, id, versionNo)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			s.rejectWrite(w, r, actionSkillVersionDiscarded, objectTypeSkill, id,
				http.StatusNotFound, domain.CodeNotFound, "Skill 版本不存在",
				map[string]any{"skill_id": id, "version": versionNo}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	if versionNo != cur.LatestVersion || existing.Locked {
		reason := "NOT_LATEST"
		msg := "只能丢弃最新版本；历史版本不可删除"
		if existing.Locked {
			reason = "VERSION_LOCKED"
			msg = "已发布过的版本不可丢弃"
		}
		s.rejectWrite(w, r, actionSkillVersionDiscarded, objectTypeSkill, id,
			http.StatusConflict, domain.CodeConflict, msg,
			map[string]any{
				"skill_id": id, "version": versionNo, "latest_version": cur.LatestVersion,
				"locked": existing.Locked, "reason": reason,
			}, false)
		return
	}
	skillDeleted := false
	err = s.st.InTx(ctx, func(tx pgx.Tx) error {
		var derr error
		skillDeleted, derr = s.st.Skills.DiscardDraftVersion(ctx, tx, id, versionNo, Actor(ctx))
		if derr != nil {
			return derr
		}
		return s.st.AppendAuditTx(ctx, tx, s.auditEntry(r, actionSkillVersionDiscarded, objectTypeSkill, id,
			map[string]any{
				"skill_id": id, "version": versionNo, "discarded_version": versionNo,
				"latest_version": versionNo - 1, "skill_deleted": skillDeleted,
			}))
	})
	if err != nil {
		s.failSkillWrite(w, r, actionSkillVersionDiscarded, id, err)
		return
	}
	s.logger.Info("skill draft version discarded", "id", id, "version", versionNo, "skill_deleted", skillDeleted)
	w.WriteHeader(http.StatusNoContent)
}

// handlePublishSkill 是 POST /api/v1/skills/{skill_id}/publish（operator+，200）：
// 把某个已存在的版本设为对 Agent 生效的 published_version（draft / deprecated 也由此重新上线）。
func (s *Server) handlePublishSkill(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, ok := skillIDFromPath(r)
	if !ok {
		s.rejectValidation(w, r, actionSkillPublished, objectTypeSkill, "",
			"路径里的 skill_id 非法", map[string]any{"param": "skill_id"})
		return
	}
	var req skillPublishRequest
	if !s.decodeAdminJSON(w, r, &req) {
		return
	}
	if req.Version < 1 {
		s.rejectValidation(w, r, actionSkillPublished, objectTypeSkill, id,
			"Skill 发布校验失败", map[string]any{"issues": []map[string]any{skillIssue("version",
				domain.IssueCodeRequired, "version 必须是 ≥1 的整数")}})
		return
	}
	cur, err := s.st.Skills.Get(ctx, nil, id)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			s.rejectWrite(w, r, actionSkillPublished, objectTypeSkill, id,
				http.StatusNotFound, domain.CodeNotFound, "Skill 不存在",
				map[string]any{"skill_id": id}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	if _, err := s.st.Skills.GetVersion(ctx, nil, id, req.Version); err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			s.rejectWrite(w, r, actionSkillPublished, objectTypeSkill, id,
				http.StatusNotFound, domain.CodeNotFound, "Skill 版本不存在",
				map[string]any{"skill_id": id, "version": req.Version}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	prev := any(nil)
	if cur.PublishedVersion != nil {
		prev = *cur.PublishedVersion
	}
	err = s.st.InAuditedTx(ctx, s.auditEntry(r, actionSkillPublished, objectTypeSkill, id,
		map[string]any{"slug": cur.Slug, "version": req.Version, "previous_version": prev}),
		func(tx pgx.Tx) error {
			return s.st.Skills.Publish(ctx, tx, id, req.Version, Actor(ctx))
		})
	if err != nil {
		s.failSkillWrite(w, r, actionSkillPublished, id, err)
		return
	}
	next, err := s.st.Skills.Get(ctx, nil, id)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	s.logger.Info("skill published", "id", id, "slug", next.Slug, "version", req.Version)
	writeJSON(w, http.StatusOK, toSkillDTO(next))
}

// handleDeprecateSkill 是 POST /api/v1/skills/{skill_id}/deprecate（operator+，200）：
// 已发布 → 已废弃（行与全部版本保留；可再次 publish 重新启用）。
func (s *Server) handleDeprecateSkill(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, ok := skillIDFromPath(r)
	if !ok {
		s.rejectValidation(w, r, actionSkillDeprecated, objectTypeSkill, "",
			"路径里的 skill_id 非法", map[string]any{"param": "skill_id"})
		return
	}
	var req skillDeprecateRequest
	if !s.decodeAdminJSON(w, r, &req) {
		return
	}
	if issues := validateSkillNote(req.Note); len(issues) > 0 {
		s.rejectValidation(w, r, actionSkillDeprecated, objectTypeSkill, id,
			"Skill 废弃校验失败", map[string]any{"issues": issues})
		return
	}
	cur, err := s.st.Skills.Get(ctx, nil, id)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			s.rejectWrite(w, r, actionSkillDeprecated, objectTypeSkill, id,
				http.StatusNotFound, domain.CodeNotFound, "Skill 不存在",
				map[string]any{"skill_id": id}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	if cur.Status != domain.SkillStatusPublished {
		s.rejectWrite(w, r, actionSkillDeprecated, objectTypeSkill, id,
			http.StatusConflict, domain.CodeConflict, "只有已发布的 Skill 可以废弃",
			map[string]any{"skill_id": id, "status": cur.Status}, false)
		return
	}
	version := 0
	if cur.PublishedVersion != nil {
		version = *cur.PublishedVersion
	}
	err = s.st.InAuditedTx(ctx, s.auditEntry(r, actionSkillDeprecated, objectTypeSkill, id,
		map[string]any{"slug": cur.Slug, "published_version": version}),
		func(tx pgx.Tx) error {
			return s.st.Skills.Deprecate(ctx, tx, id, req.Note, Actor(ctx))
		})
	if err != nil {
		s.failSkillWrite(w, r, actionSkillDeprecated, id, err)
		return
	}
	next, err := s.st.Skills.Get(ctx, nil, id)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	s.logger.Info("skill deprecated", "id", id, "slug", next.Slug)
	writeJSON(w, http.StatusOK, toSkillDTO(next))
}

// failSkillWrite 把写路径的错误映射成统一响应（与 deploy yaml 写端点同一套）。
func (s *Server) failSkillWrite(w http.ResponseWriter, r *http.Request, action, id string, err error) {
	switch {
	case errors.Is(err, domain.ErrTx):
		s.failAuditTx(w, r, action, objectTypeSkill, id, err)
	case errors.Is(err, domain.ErrNotFound):
		s.rejectWrite(w, r, action, objectTypeSkill, id,
			http.StatusNotFound, domain.CodeNotFound, "Skill 或版本不存在",
			map[string]any{"skill_id": id}, false)
	case errors.Is(err, domain.ErrConflict):
		s.rejectWrite(w, r, action, objectTypeSkill, id,
			http.StatusConflict, domain.CodeConflict, "Skill 状态或 slug 冲突，请重试或更换 slug",
			map[string]any{"skill_id": id}, true)
	default:
		s.failWriteErr(w, r, action, objectTypeSkill, id, err)
	}
}
