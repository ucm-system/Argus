package api

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/report"
	"github.com/ucm-system/testplane/server/internal/store"
	"github.com/ucm-system/testplane/server/internal/taskfs"
)

// 产物端点族（07 §5.1/§5.2、C-7.5）：Task 级 / runner 级清单、runner result（D-74）、
// 文件下载（白名单 + Range，不越出 Task 目录）。

// runner 级产物清单与 result 的两条路由共用同一实现。

// handleTaskRunnerArtifacts 是 GET /tasks/{task_id}/runners/{seq}/artifacts。
func (s *Server) handleTaskRunnerArtifacts(w http.ResponseWriter, r *http.Request) {
	_, rr, err := s.runnerKeyFromURL(r)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	s.serveRunnerArtifacts(w, r, rr)
}

// handleAttemptRunnerArtifacts 是 GET /tasks/{task_id}/attempts/{attempt_no}/runners/{seq}/artifacts。
func (s *Server) handleAttemptRunnerArtifacts(w http.ResponseWriter, r *http.Request) {
	_, rr, err := s.runnerKeyFromURL(r)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	s.serveRunnerArtifacts(w, r, rr)
}

// handleTaskRunnerResult 是 GET .../runners/{seq}/result（D-74：只服务 result.json；
// 只产出 html/csv 时 404 + detail.produced[]）。
func (s *Server) handleTaskRunnerResult(w http.ResponseWriter, r *http.Request) {
	_, rr, err := s.runnerKeyFromURL(r)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	s.serveRunnerResult(w, r, rr)
}

// handleAttemptRunnerResult 是 attempt 级权威定位的 result。
func (s *Server) handleAttemptRunnerResult(w http.ResponseWriter, r *http.Request) {
	_, rr, err := s.runnerKeyFromURL(r)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	s.serveRunnerResult(w, r, rr)
}

// serveRunnerResult 返回该 runner 的 result.json 原文（平台只校验不收窄字段）。
func (s *Server) serveRunnerResult(w http.ResponseWriter, r *http.Request, rr *store.RunnerRun) {
	if rr.Role == domain.RoleDeploy || rr.Role == domain.RoleClean {
		fail(w, r, http.StatusNotFound, domain.CodeNotFound,
			"deploy/clean 角色无 result 产物", map[string]any{"seq": rr.Seq, "role": rr.Role}, false)
		return
	}
	dir := s.runnerDirForRun(rr)
	tfs, err := s.taskFS(rr.TaskID)
	if err != nil {
		s.failTaskDir(w, r, err, "该 runner 未产出 result.json", map[string]any{
			"task_id": rr.TaskID, "attempt_no": rr.AttemptNo, "seq": rr.Seq, "produced": []string{},
		})
		return
	}
	defer func() { _ = tfs.Close() }()
	produced := producedResults(tfs, dir)
	data, err := tfs.ReadFile(filepath.Join(dir, "result.json"))
	if err != nil {
		if taskfs.IsEscapes(err) {
			s.rejectEscapedArtifact(w, r, rr.TaskID, "result.json", map[string]any{
				"task_id": rr.TaskID, "attempt_no": rr.AttemptNo, "seq": rr.Seq,
			})
			return
		}
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, taskfs.ErrNotRegular) {
			fail(w, r, http.StatusNotFound, domain.CodeNotFound,
				"该 runner 未产出 result.json", map[string]any{
					"task_id": rr.TaskID, "attempt_no": rr.AttemptNo, "seq": rr.Seq,
					"produced": produced,
				}, false)
			return
		}
		s.failErr(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

// producedResults 列出该 runner 实际产出的三选一产物（detail.produced[] 用）。
// 经 taskfs 判定：逃逸出 Task 目录的 symlink 不算「已产出」。
func producedResults(tfs *taskfs.FS, dir string) []string {
	out := []string{}
	for _, name := range []string{"result.json", "result.html", "result.csv"} {
		if st, err := tfs.Stat(filepath.Join(dir, name)); err == nil && st.Mode().IsRegular() && st.Size() > 0 {
			out = append(out, name)
		}
	}
	return out
}

// taskFS 打开该 Task 目录的安全访问句柄。控制面读取 Runner 可写目录的每个入口都必须经它
// 打开文件（2026-12 审计 P1-01：os.Open 会跟随 Runner 植入的 symlink 读到控制面凭据）。
func (s *Server) taskFS(taskID string) (*taskfs.FS, error) {
	return taskfs.Open(s.cfg.StorageRoot, taskID)
}

// failTaskDir 把「Task 目录不存在」映射成调用方给定的 404；其它错误按 500 处理。
func (s *Server) failTaskDir(w http.ResponseWriter, r *http.Request, err error, msg string, detail map[string]any) {
	if errors.Is(err, fs.ErrNotExist) {
		fail(w, r, http.StatusNotFound, domain.CodeNotFound, msg, detail, false)
		return
	}
	s.failErr(w, r, err)
}

// rejectEscapedArtifact 处理 Runner 在产物目录植入、指向 Task 目录之外的 symlink：
// 记安全日志（只记链接自身的路径，不记目标）并返回 400。
func (s *Server) rejectEscapedArtifact(w http.ResponseWriter, r *http.Request, taskID, rel string, detail map[string]any) {
	s.logger.Warn("artifacts: 拒绝读取指向 Task 目录之外的符号链接",
		"task_id", taskID, "path", rel)
	if detail == nil {
		detail = map[string]any{}
	}
	detail["path"] = rel
	fail(w, r, http.StatusBadRequest, domain.CodeValidationError,
		"产物路径经符号链接指向 Task 目录之外，已拒绝访问", detail, false)
}

// serveRunnerArtifacts 返回该 runner 的产物清单（索引表 + exports 落档）。
func (s *Server) serveRunnerArtifacts(w http.ResponseWriter, r *http.Request, rr *store.RunnerRun) {
	ctx := r.Context()
	s.refreshTerminalRunnerArtifacts(ctx, rr)
	rows, err := s.st.Artifacts.ListByRunner(ctx, nil, rr.TaskID, rr.AttemptNo, rr.Seq)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	out := groupArtifacts(rows)
	// 增量索引会把 exports 落档纳入 artifacts 行；这里保留「索引为空时从盘上补列」
	// 的兜底，但必须按 path 去重，否则同一 exports 产物会在 items / by_kind /
	// total_size_bytes 中重复计数（#390 评审）。
	seen := make(map[string]bool, len(out.Items))
	for _, item := range out.Items {
		seen[item.Path] = true
	}
	if rr.ExportsRef != nil && *rr.ExportsRef != "" && s.cfg.StorageRoot != "" {
		// exports 落档与 Runner 输出同盘，同样只认 Task 目录内的普通文件（taskfs）。
		if tfs, terr := s.taskFS(rr.TaskID); terr == nil {
			st, serr := tfs.Stat(*rr.ExportsRef)
			_ = tfs.Close()
			if !seen[*rr.ExportsRef] && serr == nil && st.Mode().IsRegular() {
				dto := artifactDTO{Path: *rr.ExportsRef, Kind: "export", SizeBytes: st.Size(),
					AttemptNo: &rr.AttemptNo, RunnerSeq: &rr.Seq}
				out.Items = append(out.Items, dto)
				out.ByKind[dto.Kind] = append(out.ByKind[dto.Kind], dto)
				out.TotalSizeBytes += dto.SizeBytes
			}
		}
	}
	writeSortedArtifacts(w, out)
}

func writeSortedArtifacts(w http.ResponseWriter, out artifactListDTO) {
	sort.Slice(out.Items, func(i, j int) bool { return out.Items[i].Path < out.Items[j].Path })
	writeJSON(w, http.StatusOK, out)
}

// handleTaskArtifacts 是 GET /api/v1/tasks/{task_id}/artifacts（Task 级产物清单，含 exports 落档）。
func (s *Server) handleTaskArtifacts(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	taskID, ok := safePathComponent(chi.URLParam(r, "task_id"))
	if !ok {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "非法 task id", nil, false)
		return
	}
	task, err := s.st.Tasks.Get(ctx, nil, taskID)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	// Task 尚未终态时，先把已终态 Runner 的产物从磁盘补进索引，Task 级清单也能随
	// Runner 完成而及时更新，而不是等整条 Task 结束才出现（#390）。
	if !domain.TaskStatus(task.Status).IsTerminal() && s.cfg.StorageRoot != "" {
		if runs, rerr := s.st.RunnerRuns.ListByAttempt(ctx, nil, taskID, task.CurrentAttempt); rerr == nil {
			for i := range runs {
				s.refreshTerminalRunnerArtifacts(ctx, &runs[i])
			}
		} else {
			s.logger.Warn("artifacts: 读取执行记录失败（跳过索引补全）", "err", rerr, "task_id", taskID)
		}
	}
	rows, err := s.st.Artifacts.ListByTask(ctx, nil, taskID)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	out := groupArtifacts(rows)
	seen := make(map[string]bool, len(out.Items))
	for _, item := range out.Items {
		seen[item.Path] = true
	}
	// exports 落档（attempts/<n>/exports/*.exports.env）从盘上列（D-70：索引可重建）。
	if s.cfg.StorageRoot != "" {
		if entries, rerr := os.ReadDir(filepath.Join(s.cfg.StorageRoot, taskID, "attempts")); rerr == nil {
			for _, e := range entries {
				if !e.IsDir() {
					continue
				}
				no, perr := strconv.Atoi(e.Name())
				if perr != nil {
					continue
				}
				expDir := filepath.Join(s.cfg.StorageRoot, taskID, "attempts", e.Name(), "exports")
				files, ferr := os.ReadDir(expDir)
				if ferr != nil {
					continue
				}
				for _, f := range files {
					if f.IsDir() {
						continue
					}
					st, serr := f.Info()
					if serr != nil || !st.Mode().IsRegular() { // 目录、symlink（含逃逸链接）都不是交付产物
						continue
					}
					rel := "attempts/" + e.Name() + "/exports/" + f.Name()
					// 旧布局（attempt>=2）的 exports 已由增量/全量索引写入 artifacts 行；
					// 盘上补列仅兜底索引缺失的行，必须按 path 去重（#390 二轮评审）。
					if seen[rel] {
						continue
					}
					seen[rel] = true
					noCopy := no
					seq := seqOfExportFile(f.Name())
					dto := artifactDTO{Path: rel, Kind: "export", SizeBytes: st.Size(),
						AttemptNo: &noCopy, RunnerSeq: seq}
					out.Items = append(out.Items, dto)
					out.ByKind[dto.Kind] = append(out.ByKind[dto.Kind], dto)
					out.TotalSizeBytes += dto.SizeBytes
				}
			}
		}
	}
	// 新布局：exports/<可读执行名>.exports.env；同一路径不因归属投影重复出现。
	if files, rerr := os.ReadDir(filepath.Join(s.cfg.StorageRoot, taskID, "exports")); rerr == nil {
		for _, f := range files {
			if f.IsDir() || !strings.HasSuffix(f.Name(), ".exports.env") {
				continue
			}
			st, serr := f.Info()
			if serr != nil || !st.Mode().IsRegular() {
				continue
			}
			rel := "exports/" + f.Name()
			if seen[rel] {
				continue
			}
			seen[rel] = true
			dto := artifactDTO{Path: rel, Kind: "export", SizeBytes: st.Size()}
			out.Items = append(out.Items, dto)
			out.ByKind[dto.Kind] = append(out.ByKind[dto.Kind], dto)
			out.TotalSizeBytes += dto.SizeBytes
		}
	}
	sort.Slice(out.Items, func(i, j int) bool { return out.Items[i].Path < out.Items[j].Path })
	writeJSON(w, http.StatusOK, out)
}

// refreshTerminalRunnerArtifacts 在读取产物清单前，对已终态 Runner 从磁盘增量补全索引（#390）。
// 与 /result 直接读盘一致：result.json / 日志 / raw 一旦落盘即可见，不依赖 Task 终态报告重建；
// 晚到的异步日志采集、进程重启错过的回调也能在下一次查询时补上。增量索引幂等且只写本
// Runner 的行；失败不阻塞读取，照常返回索引里已有的行。
func (s *Server) refreshTerminalRunnerArtifacts(ctx context.Context, rr *store.RunnerRun) {
	if s.cfg == nil || s.cfg.StorageRoot == "" || rr == nil {
		return
	}
	if !domain.RunnerStatus(rr.Status).IsTerminal() {
		return
	}
	w := &report.Writer{Store: s.st, Root: s.cfg.StorageRoot, Logger: s.logger}
	if err := w.IndexRunnerArtifacts(ctx, rr.TaskID, rr.AttemptNo, rr.Seq); err != nil {
		s.logger.Warn("artifacts: 终态 Runner 索引补全失败（继续返回已有索引）",
			"err", err, "task_id", rr.TaskID, "attempt_no", rr.AttemptNo, "seq", rr.Seq)
	}
}

// seqOfExportFile 从 `<seq>.exports.env` 提取 seq（非该命名返回 nil）。
func seqOfExportFile(name string) *int {
	i := strings.IndexByte(name, '.')
	if i <= 0 {
		return nil
	}
	n, err := strconv.Atoi(name[:i])
	if err != nil {
		return nil
	}
	return &n
}

// maxFileDownloadBytes 是不带 Range 时允许整文件下载的上限（1 GiB）。
// 超过则 413，提示改用 Range 分段（07 §5.1「files 下载」）。
const maxFileDownloadBytes = 1 << 30

const (
	artifactLinkTTL     = 15 * time.Minute
	maxHTMLRewriteBytes = 10 << 20
)

var reportHrefRE = regexp.MustCompile(`(?i)(href\s*=\s*)(["'])([^"']+)(["'])`)

type artifactLinkClaims struct {
	TaskID  string `json:"t"`
	Path    string `json:"p"`
	Expires int64  `json:"e"`
}

func (s *Server) artifactSigningKey() []byte {
	if len(s.artifactKey) >= 32 {
		return s.artifactKey
	}
	var key []byte
	if s.cfg != nil {
		key = append([]byte(nil), s.cfg.SessionSecret...)
	}
	if len(key) < 32 {
		key = make([]byte, 32)
		_, _ = rand.Read(key)
	}
	s.artifactKey = key
	return key
}

// signArtifactLink returns a URL-safe short-lived token bound to taskID + rel.
// Possession grants read access to exactly that one validated Task artifact
// until expiry (used for report links inside a sandboxed srcDoc iframe).
func (s *Server) signArtifactLink(taskID, rel string) string {
	claims := artifactLinkClaims{TaskID: taskID, Path: rel, Expires: time.Now().Add(artifactLinkTTL).Unix()}
	payload, _ := json.Marshal(claims)
	encoded := base64.RawURLEncoding.EncodeToString(payload)
	mac := hmac.New(sha256.New, s.artifactSigningKey())
	_, _ = mac.Write([]byte(encoded))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return encoded + "." + sig
}

func (s *Server) validateArtifactLink(token string) (artifactLinkClaims, bool) {
	parts := strings.Split(token, ".")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return artifactLinkClaims{}, false
	}
	want, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return artifactLinkClaims{}, false
	}
	mac := hmac.New(sha256.New, s.artifactSigningKey())
	_, _ = mac.Write([]byte(parts[0]))
	if !hmac.Equal(want, mac.Sum(nil)) {
		return artifactLinkClaims{}, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return artifactLinkClaims{}, false
	}
	var claims artifactLinkClaims
	if err := json.Unmarshal(raw, &claims); err != nil {
		return artifactLinkClaims{}, false
	}
	if claims.TaskID == "" || claims.Path == "" || claims.Expires < time.Now().Unix() {
		return artifactLinkClaims{}, false
	}
	return claims, true
}

// rewriteReportArtifactLinks resolves report-relative hrefs (raw/agent/...)
// against the report's directory and replaces them with signed absolute URLs
// that a sandboxed iframe can navigate to directly (#427).
func rewriteReportArtifactLinks(doc, taskID, reportRel string, sign func(string, string) string) string {
	dir := path.Dir(strings.ReplaceAll(reportRel, "\\", "/"))
	if dir == "." {
		dir = ""
	}
	return reportHrefRE.ReplaceAllStringFunc(doc, func(match string) string {
		parts := reportHrefRE.FindStringSubmatch(match)
		if len(parts) != 5 {
			return match
		}
		href := html.UnescapeString(parts[3])
		if href == "" || strings.HasPrefix(href, "#") || strings.HasPrefix(href, "/") ||
			strings.HasPrefix(href, "mailto:") || strings.HasPrefix(href, "javascript:") ||
			strings.HasPrefix(href, "data:") || strings.HasPrefix(href, "blob:") ||
			strings.Contains(href, "://") {
			return match
		}
		clean := href
		if i := strings.IndexAny(clean, "?#"); i >= 0 {
			clean = clean[:i]
		}
		resolved := path.Clean(path.Join(dir, strings.ReplaceAll(clean, "\\", "/")))
		if resolved == "." || resolved == ".." || strings.HasPrefix(resolved, "../") ||
			strings.HasPrefix(resolved, "/") || strings.Contains(resolved, "\x00") {
			return match
		}
		token := sign(taskID, resolved)
		return parts[1] + parts[2] + "/artifact-links/" + token + parts[4]
	})
}

func isResultHTMLPath(rel string) bool {
	return strings.EqualFold(path.Base(strings.ReplaceAll(rel, "\\", "/")), "result.html")
}

// handleSignedArtifactLink serves one file authorized solely by a valid,
// unexpired HMAC token issued while rendering a platform result report (#427).
func (s *Server) handleSignedArtifactLink(w http.ResponseWriter, r *http.Request) {
	token := chi.URLParam(r, "token")
	claims, ok := s.validateArtifactLink(token)
	if !ok {
		http.Error(w, "artifact link invalid or expired", http.StatusForbidden)
		return
	}
	taskID, ok := safePathComponent(claims.TaskID)
	if !ok {
		http.Error(w, "invalid artifact link", http.StatusBadRequest)
		return
	}
	s.serveTaskFileRel(w, r, taskID, claims.Path, false)
}

// handleTaskFile 是 GET /api/v1/tasks/{task_id}/files?path=<Task 目录相对路径>：
// 产物下载，支持 HTTP Range（206/416）。路径只由 task 目录 + 校验后的相对路径拼出。
func (s *Server) handleTaskFile(w http.ResponseWriter, r *http.Request) {
	taskID, ok := safePathComponent(chi.URLParam(r, "task_id"))
	if !ok {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError, "非法 task id", nil, false)
		return
	}
	rel := r.URL.Query().Get("path")
	if rel == "" {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError,
			"缺少 path 参数", map[string]any{"param": "path"}, false)
		return
	}
	// 容忍两种形态：task 相对（契约）与 storage-root 相对（/artifacts 返回的 path）。
	rel = stripTaskPrefix(taskID, rel)
	s.serveTaskFileRel(w, r, taskID, rel, true)
}

func (s *Server) serveTaskFileRel(w http.ResponseWriter, r *http.Request, taskID, rel string, rewriteReport bool) {
	// 产物内容来自 Runner / 被测代码，按不可信处理：禁止浏览器按内容嗅探类型（2026-12 审计 P1-02）。
	w.Header().Set("X-Content-Type-Options", "nosniff")
	task, err := s.st.Tasks.Get(r.Context(), nil, taskID)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	rel = stripTaskPrefix(task.ID, rel)
	if !safeRel(s.cfg.StorageRoot, task.ID, rel) {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError,
			"非法路径（不允许绝对路径、盘符、上级目录或空段）",
			map[string]any{"path": rel}, false)
		return
	}
	// 经 taskfs 打开：Runner 植入的 symlink 只能落在 Task 目录内，且目标必须是普通文件（P1-01）。
	tfs, err := s.taskFS(task.ID)
	if err != nil {
		s.failTaskDir(w, r, err, "产物不存在", map[string]any{"path": rel})
		return
	}
	defer func() { _ = tfs.Close() }()
	f, info, err := tfs.Open(rel)
	if err != nil {
		switch {
		case taskfs.IsEscapes(err):
			s.rejectEscapedArtifact(w, r, task.ID, rel, nil)
		case errors.Is(err, taskfs.ErrNotRegular):
			fail(w, r, http.StatusNotFound, domain.CodeNotFound, "目标不是普通文件",
				map[string]any{"path": rel}, false)
		case errors.Is(err, fs.ErrNotExist):
			fail(w, r, http.StatusNotFound, domain.CodeNotFound, "产物不存在",
				map[string]any{"path": rel}, false)
		default:
			s.failErr(w, r, err)
		}
		return
	}
	defer func() { _ = f.Close() }()
	if info.Size() > maxFileDownloadBytes && r.Header.Get("Range") == "" {
		fail(w, r, http.StatusRequestEntityTooLarge, domain.CodeValidationError,
			"文件超过 1 GiB，请使用 Range 头分段下载",
			map[string]any{"size_bytes": info.Size(), "max_bytes": maxFileDownloadBytes}, false)
		return
	}

	if ct := contentTypeFor(rel); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Content-Disposition", contentDispositionFor(rel, path.Base(rel)))
	if rewriteReport && isResultHTMLPath(rel) && r.Header.Get("Range") == "" && info.Size() <= maxHTMLRewriteBytes {
		if raw, readErr := io.ReadAll(io.LimitReader(f, maxHTMLRewriteBytes+1)); readErr == nil && int64(len(raw)) <= maxHTMLRewriteBytes {
			rewritten := rewriteReportArtifactLinks(string(raw), task.ID, rel, s.signArtifactLink)
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			http.ServeContent(w, r, path.Base(rel), info.ModTime(), strings.NewReader(rewritten))
			return
		}
		// 改写失败 / 读超限：回到文件头，按原始内容服务。
		if _, seekErr := f.Seek(0, io.SeekStart); seekErr != nil {
			s.failErr(w, r, seekErr)
			return
		}
	}
	// ServeContent 负责 200/206/416 与 If-Range 等完整语义。
	http.ServeContent(w, r, info.Name(), info.ModTime(), f)
}

// browserRenderableExt 列出浏览器直接导航时会按文档解析、从而能执行内嵌脚本的扩展名。
// 原始产物 URL 一律以 attachment 返回：应用内预览走前端 sandbox iframe（srcDoc），不受影响；
// 直接打开 URL 的用户则不会再在 Argus 源下执行 Runner 写入的脚本（2026-12 审计 P1-02）。
var browserRenderableExt = map[string]bool{
	".html": true, ".htm": true, ".xhtml": true, ".shtml": true,
	".svg": true, ".xml": true, ".xsl": true, ".xslt": true, ".mht": true, ".mhtml": true,
}

// contentDispositionFor 决定产物响应的 Content-Disposition：浏览器可渲染为文档的类型
// 用 attachment，其余保持 inline（文本 / 图片 / JSON 等无脚本执行面）。
func contentDispositionFor(rel, filename string) string {
	disposition := "inline"
	if browserRenderableExt[strings.ToLower(path.Ext(rel))] {
		disposition = "attachment"
	}
	return fmt.Sprintf(`%s; filename="%s"`, disposition, sanitizeAttachmentFilename(filename))
}

// sanitizeAttachmentFilename 去掉文件名里的引号、控制字符与非 ASCII 字符，
// 避免破坏 Content-Disposition 头（非 ASCII 名字浏览器自行按 URL 兜底）。
func sanitizeAttachmentFilename(name string) string {
	var b strings.Builder
	for _, r := range name {
		if r < 0x20 || r == 0x7f || r == '"' || r == '\\' || r > 0x7e {
			b.WriteRune('_')
			continue
		}
		b.WriteRune(r)
	}
	if b.Len() == 0 {
		return "artifact"
	}
	return b.String()
}

// stripTaskPrefix 剥掉 `<task_id>/` 前缀（/artifacts 返回的 path 是 storage-root 相对）。
// 只剥一层、只在整段匹配时剥。
func stripTaskPrefix(taskID, rel string) string {
	norm := strings.ReplaceAll(rel, "\\", "/")
	prefix := taskID + "/"
	if taskID != "" && strings.HasPrefix(norm, prefix) {
		return strings.TrimPrefix(norm, prefix)
	}
	return rel
}

// safeRel 只做词法校验（规则见 taskfs.ValidateRel），不拼路径。
// 真正打开文件必须再经 taskfs，词法校验挡不住 Runner 在盘上植入的 symlink。
func safeRel(storageRoot, taskID, rel string) bool {
	_, errTask := taskfs.ValidateRel(taskID)
	_, errRel := taskfs.ValidateRel(rel)
	return errTask == nil && errRel == nil
}

// safeJoin 把 <storage-root>/<task_id> 与用户给的相对路径安全拼起来（只做词法校验，
// 规则由 taskfs.ValidateRel 统一定义）。返回的路径仍须经 taskfs 打开。
func safeJoin(storageRoot, taskID, rel string) (string, bool) {
	clean, err := taskfs.ValidateRel(rel)
	if err != nil || !safeRel(storageRoot, taskID, rel) {
		return "", false
	}
	base := filepath.Join(storageRoot, taskID)
	full := filepath.Join(base, filepath.FromSlash(clean))
	return full, true
}

// contentTypeFor 给常见产物补 Content-Type（ServeContent 亦会按扩展名猜，这里显式兜底）。
func contentTypeFor(rel string) string {
	switch strings.ToLower(path.Ext(rel)) {
	case ".json", ".jsonl":
		return "application/json"
	case ".md":
		return "text/markdown; charset=utf-8"
	case ".log", ".txt":
		return "text/plain; charset=utf-8"
	case ".csv":
		return "text/csv; charset=utf-8"
	case ".html":
		return "text/html; charset=utf-8"
	case ".env":
		return "text/plain; charset=utf-8"
	default:
		return "application/octet-stream"
	}
}
