package api

// Skill 写入端点：创建、更新、发布、废弃与失败映射。

import (
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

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
