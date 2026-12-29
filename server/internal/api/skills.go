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
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"time"
	"unicode/utf8"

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
