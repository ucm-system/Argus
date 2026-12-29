package api

// Skill 读取端点：列表、详情、版本、文件与 zip 包下载。

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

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
