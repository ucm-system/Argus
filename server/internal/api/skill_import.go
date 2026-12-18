package api

// Skill ZIP 导入（D-98；07 §5.10）：POST /api/v1/skills/import（operator+，multipart/form-data）
//
// 一个请求完成「上传标准 Agent Skills ZIP → 解析 frontmatter 与全部附加文件 → 创建 Skill 草稿」。
// 复用原有 create 的元数据 / 校验 / 审计 / 响应语义；不自动发布。可选的表单字段覆盖自动推导：
//   title / summary / kind / owner / runners / runner_version_range / tags / note
// slug 永远取 SKILL.md frontmatter 的 name（必须合法且等于包名）；不支持在导入时改 slug。
// 文件仍走 validateSkillFiles / normalizeSkillMarkdown 权威校验；ZIP 结构错误以 issues[].path = "file" 返回。

import (
	"archive/zip"
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

// handleImportSkill 是 POST /api/v1/skills/import（operator+，201）：
// multipart/form-data，file = 标准 Skill ZIP；可选表单字段覆盖 title / summary / kind / owner /
// runners / runner_version_range / tags / note。导入成功返回 Skill（draft，v1），与原 POST /skills 同形。
func (s *Server) handleImportSkill(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if !strings.HasPrefix(ct, "multipart/form-data") {
		s.rejectValidation(w, r, actionSkillCreated, objectTypeSkill, "",
			"Skill ZIP 导入校验失败", map[string]any{"issues": []map[string]any{
				skillIssue("file", domain.IssueCodeInputSyntax, "需要 multipart/form-data（file=标准 Skill ZIP）"),
			}})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	if err := r.ParseMultipartForm(maxBodyBytes); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) || strings.Contains(strings.ToLower(err.Error()), "too large") {
			fail(w, r, http.StatusRequestEntityTooLarge, domain.CodeValidationError,
				"请求体超过 1 MiB", map[string]any{"limit_bytes": maxBodyBytes}, false)
			return
		}
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError,
			"multipart/form-data 解析失败", map[string]any{"reason": err.Error()}, false)
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}
	file, _, err := r.FormFile("file")
	if err != nil {
		s.rejectValidation(w, r, actionSkillCreated, objectTypeSkill, "",
			"Skill ZIP 导入校验失败", map[string]any{"issues": []map[string]any{
				skillIssue("file", domain.IssueCodeRequired, "file 不能为空（上传标准 Skill ZIP 压缩包）"),
			}})
		return
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxBodyBytes+1))
	if err != nil {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "读取上传文件失败",
			map[string]any{"field": "file"}, false)
		return
	}
	if len(data) > maxBodyBytes {
		fail(w, r, http.StatusRequestEntityTooLarge, domain.CodeValidationError,
			"请求体超过 1 MiB", map[string]any{"limit_bytes": maxBodyBytes}, false)
		return
	}
	skillMd, fileInputs, issues := parseImportedSkillZip(data)
	if len(issues) > 0 {
		s.rejectValidation(w, r, actionSkillCreated, objectTypeSkill, "",
			"Skill ZIP 导入校验失败", map[string]any{"issues": issues})
		return
	}
	fm, _, issue := domain.ParseSkillFrontmatter(skillMd)
	if issue != nil {
		path := "content"
		if issue.Field != "" {
			path = "content." + issue.Field
		}
		s.rejectValidation(w, r, actionSkillCreated, objectTypeSkill, "",
			"Skill ZIP 导入校验失败", map[string]any{"issues": []map[string]any{
				skillIssue(path, issue.Code, issue.Message),
			}})
		return
	}
	slug := fm.Name
	summary := strings.TrimSpace(r.FormValue("summary"))
	if summary == "" {
		summary = clipSkillUTF8Bytes(fm.Description, skillSummaryMaxLen)
	}
	title := strings.TrimSpace(r.FormValue("title"))
	if title == "" {
		title = slug
	}
	kind := strings.TrimSpace(r.FormValue("kind"))
	if kind == "" {
		if mk := strings.TrimSpace(fm.Metadata["argus_kind"]); domain.ValidSkillKind(mk) {
			kind = mk
		} else {
			kind = "runner"
		}
	}
	owner := strings.TrimSpace(r.FormValue("owner"))
	if owner == "" {
		owner = strings.TrimSpace(fm.Metadata["argus_owner"])
	}
	if owner == "" {
		owner = Actor(ctx)
	}
	runners := importSkillListField(r, "runners")
	tags := importSkillListField(r, "tags")
	rangeValue := strings.TrimSpace(r.FormValue("runner_version_range"))
	var rangePtr *string
	if rangeValue != "" {
		rangePtr = &rangeValue
	}
	var note *string
	if n := strings.TrimSpace(r.FormValue("note")); n != "" {
		note = &n
	}

	meta, metaIssues := validateSkillMeta(skillMetaInput{
		Slug: slug, Title: title, Summary: summary, Kind: kind, Owner: owner,
		Runners: runners, RunnerVersionRange: rangePtr, Tags: tags,
	}, true)
	issues = append(metaIssues, validateSkillNote(note)...)
	files, fileIssues := validateSkillFiles(fileInputs)
	issues = append(issues, fileIssues...)
	content := skillMd
	if len(issues) == 0 {
		normalized, mdIssues := normalizeSkillMarkdown(skillMd, slug, meta.Summary, meta.Owner, meta.Kind)
		if len(mdIssues) > 0 {
			issues = append(issues, mdIssues...)
		} else {
			content = normalized
			issues = append(issues, skillPackageSizeIssues(content, files)...)
		}
	}
	if len(issues) > 0 {
		s.rejectValidation(w, r, actionSkillCreated, objectTypeSkill, "",
			"Skill ZIP 导入校验失败", map[string]any{"issues": issues})
		return
	}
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
		Runners: meta.Runners, RunnerVersionRange: meta.RunnerVersionRange, Tags: meta.Tags,
		CreatedBy: Actor(ctx), UpdatedBy: Actor(ctx),
	}
	version := &store.SkillVersion{Content: content, Files: files, Refs: []store.SkillRef{}, Note: note, CreatedBy: Actor(ctx)}
	err = s.st.InAuditedTx(ctx, s.auditEntry(r, actionSkillCreated, objectTypeSkill, sk.ID,
		map[string]any{"slug": meta.Slug, "kind": meta.Kind, "version": 1,
			"size_bytes": len(content), "file_count": len(files), "source": "zip_import",
			"runners": meta.Runners}), func(tx pgx.Tx) error {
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
	s.logger.Info("skill imported from zip", "id", sk.ID, "slug", sk.Slug, "seq", sk.Seq,
		"version", version.Version, "files", len(files))
	writeJSON(w, http.StatusCreated, toSkillDTO(sk))
}

// parseImportedSkillZip 从 ZIP 字节读取标准 Agent Skills 包：
// 根目录 SKILL.md（或单层包装目录 foo/SKILL.md）+ 其余文本文件作为附加文件；
// 忽略 __MACOSX/、.DS_Store、Thumbs.db；结构 / 大小 / 二进制问题统一作为 issues[].path="file" 返回。
func parseImportedSkillZip(data []byte) (string, []skillFileInput, []map[string]any) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return "", nil, []map[string]any{skillIssue("file", domain.IssueCodeInputSyntax, "不是有效的 ZIP 文件："+err.Error())}
	}
	type importEntry struct {
		name string
		f    *zip.File
	}
	var entries []importEntry
	for _, zf := range zr.File {
		if zf.FileInfo().IsDir() {
			continue
		}
		name := strings.TrimPrefix(strings.ReplaceAll(zf.Name, "\\", "/"), "./")
		if name == "" || ignoredImportZipPath(name) {
			continue
		}
		entries = append(entries, importEntry{name: name, f: zf})
	}
	rootSkills := 0
	prefixSet := map[string]struct{}{}
	for _, e := range entries {
		if e.name == "SKILL.md" {
			rootSkills++
			continue
		}
		parts := strings.Split(e.name, "/")
		if len(parts) == 2 && parts[1] == "SKILL.md" && parts[0] != "" {
			prefixSet[parts[0]+"/"] = struct{}{}
		}
	}
	issues := []map[string]any{}
	prefix := ""
	switch {
	case rootSkills > 1:
		issues = append(issues, skillIssue("file", domain.IssueCodeInputSyntax, "ZIP 内有重复的 SKILL.md"))
	case rootSkills == 0 && len(prefixSet) > 1:
		issues = append(issues, skillIssue("file", domain.IssueCodeInputSyntax,
			"ZIP 内有多个顶层目录都含 SKILL.md，无法确定要导入哪个 Skill 包"))
	case rootSkills == 0 && len(prefixSet) == 1:
		for p := range prefixSet {
			prefix = p
		}
	case rootSkills == 0:
		issues = append(issues, skillIssue("file", domain.IssueCodeRequired,
			"ZIP 里找不到 SKILL.md（标准 Skill 包需要根目录或单层目录下的 SKILL.md）"))
	}
	if len(issues) > 0 {
		return "", nil, issues
	}

	readEntry := func(zf *zip.File, limit int) ([]byte, error) {
		rc, err := zf.Open()
		if err != nil {
			return nil, err
		}
		defer rc.Close()
		b, err := io.ReadAll(io.LimitReader(rc, int64(limit)+1))
		if err != nil {
			return nil, err
		}
		return b, nil
	}
	var skillMd string
	hasSkillMd := false
	totalBytes := 0
	inputs := []skillFileInput{}
	for _, e := range entries {
		if prefix != "" && !strings.HasPrefix(e.name, prefix) {
			continue
		}
		rel := strings.TrimPrefix(e.name, prefix)
		if rel == "" {
			continue
		}
		if rel == "SKILL.md" {
			if hasSkillMd {
				issues = append(issues, skillIssue("file", domain.IssueCodeInputSyntax, "ZIP 内有重复的 SKILL.md"))
				continue
			}
			b, rerr := readEntry(e.f, skillContentMaxLen)
			if rerr != nil {
				issues = append(issues, skillIssue("file", domain.IssueCodeInputSyntax, "读取 "+rel+" 失败："+rerr.Error()))
				continue
			}
			if len(b) > skillContentMaxLen {
				issues = append(issues, skillIssue("file", domain.IssueCodeInputTooLarge, "SKILL.md 超过 200 KiB 上限"))
				continue
			}
			totalBytes += len(b)
			if totalBytes > skillPackageMaxBytes {
				issues = append(issues, skillIssue("file", domain.IssueCodeInputTooLarge,
					"Skill 包总大小超过 512 KiB 上限（SKILL.md + 附加文件）"))
				break
			}
			if !utf8.Valid(b) || bytes.IndexByte(b, 0) >= 0 {
				issues = append(issues, skillIssue("file", domain.IssueCodeInputSyntax,
					"SKILL.md 不是 UTF-8 文本文件（目前只支持文本：脚本 / Markdown / YAML / JSON 等）"))
				continue
			}
			hasSkillMd = true
			skillMd = string(b)
			continue
		}
		if !validSkillFilePath(rel) {
			issues = append(issues, skillIssue("file", domain.IssueCodeInputSyntax, "ZIP 内有非法文件路径："+rel))
			continue
		}
		if len(inputs) >= skillFilesMaxCount {
			issues = append(issues, skillIssue("file", domain.IssueCodeInputTooLarge,
				fmt.Sprintf("附加文件超过 %d 个上限", skillFilesMaxCount)))
			break
		}
		b, rerr := readEntry(e.f, skillFileMaxBytes)
		if rerr != nil {
			issues = append(issues, skillIssue("file", domain.IssueCodeInputSyntax, "读取 "+rel+" 失败："+rerr.Error()))
			continue
		}
		if len(b) > skillFileMaxBytes {
			issues = append(issues, skillIssue("file", domain.IssueCodeInputTooLarge, "文件 "+rel+" 超过 200 KiB 上限"))
			continue
		}
		totalBytes += len(b)
		if totalBytes > skillPackageMaxBytes {
			issues = append(issues, skillIssue("file", domain.IssueCodeInputTooLarge,
				"Skill 包总大小超过 512 KiB 上限（SKILL.md + 附加文件）"))
			break
		}
		if !utf8.Valid(b) || bytes.IndexByte(b, 0) >= 0 {
			issues = append(issues, skillIssue("file", domain.IssueCodeInputSyntax,
				"文件 "+rel+" 不是 UTF-8 文本文件（目前只支持文本：脚本 / Markdown / YAML / JSON 等）"))
			continue
		}
		inputs = append(inputs, skillFileInput{Path: rel, Content: string(b)})
	}
	if len(issues) == 0 && !hasSkillMd {
		issues = append(issues, skillIssue("file", domain.IssueCodeRequired, "ZIP 里找不到 SKILL.md"))
	}
	if len(issues) > 0 {
		return "", nil, issues
	}
	return skillMd, inputs, nil
}

func ignoredImportZipPath(name string) bool {
	if name == "__MACOSX" || strings.HasPrefix(name, "__MACOSX/") {
		return true
	}
	base := name
	if i := strings.LastIndex(name, "/"); i >= 0 {
		base = name[i+1:]
	}
	return base == ".DS_Store" || base == "Thumbs.db"
}

func clipSkillUTF8Bytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	used := 0
	for i, r := range s {
		n := utf8.RuneLen(r)
		if n < 0 {
			n = 1
		}
		if used+n > maxBytes {
			return s[:i]
		}
		used += n
	}
	return s
}

func splitImportSkillList(s string) []string {
	return strings.FieldsFunc(s, func(r rune) bool {
		return r == ',' || r == '，' || unicode.IsSpace(r)
	})
}

func importSkillListField(r *http.Request, name string) []string {
	var raw []string
	if r.MultipartForm != nil {
		raw = append(raw, r.MultipartForm.Value[name]...)
	}
	var out []string
	for _, value := range raw {
		out = append(out, splitImportSkillList(value)...)
	}
	return out
}
