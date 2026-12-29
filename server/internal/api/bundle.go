package api

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/orchestrator"
	"github.com/ucm-system/testplane/server/internal/store"
	"github.com/ucm-system/testplane/server/internal/taskfs"
)

// Task 打包下载（issue #41 / 裁决 D-56）：把"人排错 / AI 读盘"要的东西一次打成 zip。
//
// 固定布局（顺序也是这个顺序，MANIFEST.json 在最前）：
//
//	MANIFEST.json                                包内清单（files/missing/counts，唯一可信的"缺了什么"）
//	report.json  report.md  metadata.json        来自 <storage-root>/<task_id>/（缺失 → MANIFEST.missing）
//	events.jsonl                                 全量 state_events（库是权威，按 seq 升序；已脱敏）
//	artifacts/index.json                         产物索引（与 GET /tasks/{id}/artifacts 同源）
//	artifacts/<path>                             逐条产物（超过 ResultMaxBytes 截断并在 MANIFEST 标记）
//	exports/<n>/<seq>.exports.env                exports 落档（含注入清单，§5.12）
//	logs/attempts/<n>/runners/<seq>.log          runner 执行日志（logs/stdout.log）
//	logs/deploy/<pod>.log                        部署 Pod 日志（当前窗口可得部分）
//
// 流式：zip.Writer 直接写响应；只有 events 走临时文件（避免整包进内存），
// 其余条目边读边写、单条按上限截断。Task 非终态仍返回 200（MANIFEST.terminal=false）。

const (
	bundleFormatVersion = "3"
	bundleDeployTail    = 2000 // 每个 Pod 取最后 N 行
	bundleMaxDeployPods = 20
)

// bundleFile 是包内一个条目（source 三者其一：disk / bytes / concatLogs）。
type bundleFile struct {
	name       string
	disk       string   // 磁盘绝对路径
	concatLogs []string // 非空时按序拼接这些日志文件
	bytes      []byte   // 内存内容
	truncated  bool
	size       int64 // disk 来源：实际写入字节数（截断后）；其它来源由 finalize 计算
}

// bundleInputs 是打包所需的、已从 store 预取的只读数据。
// 与数据库解耦，测试可直接构造（issue #344）。
type bundleInputs struct {
	Task          *store.Task
	Events        []store.Event
	EventsErr     error
	Artifacts     []store.Artifact
	ArtifactsErr  error
	Runs          []store.RunnerRun // 全 Task 的 runner 执行记录（runner 日志）
	DeployRuns    []store.RunnerRun // 当前 attempt 的执行记录（部署 Pod 日志）
	DeployRunsErr error
}

// bundleManifest 是 MANIFEST.json 的结构。
type bundleManifest struct {
	FormatVersion string         `json:"format_version"`
	TaskID        string         `json:"task_id"`
	State         string         `json:"state"`
	Terminal      bool           `json:"terminal"`
	GeneratedAt   string         `json:"generated_at"`
	Counts        map[string]int `json:"counts"`
	Files         []bundleEntry  `json:"files"`
	Missing       []bundleMiss   `json:"missing"`
}

type bundleEntry struct {
	Path      string  `json:"path"`
	SizeBytes int64   `json:"size_bytes"`
	Truncated bool    `json:"truncated,omitempty"`
	SHA256    *string `json:"sha256,omitempty"`
}

type bundleMiss struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

// secretKeyRe 匹配"疑似敏感"的 JSON 键（事件 payload 里不得出现 Secret 值）。
var secretKeyRe = regexp.MustCompile(`(?i)(secret|token|password|passwd|credential|api[_-]?key|authorization|bearer)`)

// redactSecrets 递归把敏感键的值替换成 "***"（结构不变，便于审计"这里本来有值"）。
func redactSecrets(v any) any {
	switch t := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, val := range t {
			if secretKeyRe.MatchString(k) {
				out[k] = "***"
				continue
			}
			out[k] = redactSecrets(val)
		}
		return out
	case []any:
		out := make([]any, len(t))
		for i := range t {
			out[i] = redactSecrets(t[i])
		}
		return out
	default:
		return v
	}
}

// handleTaskBundle GET /tasks/{id}/bundle → application/zip。
func (s *Server) handleTaskBundle(w http.ResponseWriter, r *http.Request) {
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

	inputs := bundleInputs{Task: task}
	inputs.Events, inputs.EventsErr = s.st.Events.AllByTask(ctx, nil, task.ID)
	inputs.Artifacts, inputs.ArtifactsErr = s.st.Artifacts.ListByTask(ctx, nil, task.ID)
	inputs.Runs, _ = s.st.RunnerRuns.ListByTask(ctx, nil, task.ID)
	attemptNo := task.CurrentAttempt
	if attemptNo < 1 {
		attemptNo = 1
	}
	inputs.DeployRuns, inputs.DeployRunsErr = s.st.RunnerRuns.ListByAttempt(ctx, nil, task.ID, attemptNo)

	now := s.now().UTC()
	files, man := s.assembleTaskBundle(inputs, now)
	s.writeBundleArchive(w, files, man, now)
}

// assembleTaskBundle 收集实际要打进 zip 的条目并生成 MANIFEST（不写响应，便于无 DB 测试）。
// MANIFEST.files / counts.files 统一由 finalizeBundleManifest 从最终条目生成。
func (s *Server) assembleTaskBundle(in bundleInputs, now time.Time) ([]bundleFile, bundleManifest) {
	task := in.Task
	man := bundleManifest{
		FormatVersion: bundleFormatVersion,
		TaskID:        task.ID,
		State:         task.Status,
		Terminal:      domain.TerminalTaskStatus(domain.TaskStatus(task.Status)),
		GeneratedAt:   now.UTC().Format(time.RFC3339),
		Counts:        map[string]int{},
		Files:         []bundleEntry{},
		Missing:       []bundleMiss{},
	}

	files := make([]bundleFile, 0, 32)
	addMissing := func(path, reason string) {
		man.Missing = append(man.Missing, bundleMiss{Path: path, Reason: reason})
	}
	// 盘上条目全部经 taskfs 读取：Runner 可在产物目录植入 symlink，直接 os.Open 会把
	// Task 目录之外的控制面文件打进 zip（2026-12 审计 P1-01）。Task 目录不存在时所有盘上
	// 条目按缺失处理，与原先 os.Stat 失败的行为一致。
	tfs, tfsErr := s.taskFS(task.ID)
	if tfsErr == nil {
		defer func() { _ = tfs.Close() }()
	}
	addDisk := func(name, disk string, max int64) {
		if tfsErr != nil {
			addMissing(name, "file_not_found")
			return
		}
		st, err := tfs.Stat(disk)
		if err != nil {
			addMissing(name, bundleMissingReason(err))
			return
		}
		if !st.Mode().IsRegular() {
			addMissing(name, "not_a_regular_file")
			return
		}
		bf := bundleFile{name: name, disk: disk, size: st.Size()}
		if max > 0 && st.Size() > max {
			bf.truncated = true
			bf.size = max
		}
		files = append(files, bf)
	}

	// 报告产物（未生成 → missing，不静默省略）。
	for _, name := range []string{"report.json", "report.md", "metadata.json"} {
		addDisk(name, filepath.Join(s.cfg.StorageRoot, task.ID, name), s.cfg.ResultMaxBytes)
	}

	// events.jsonl：库是权威，按 seq 升序；敏感键打码。
	eventsCount := 0
	if in.EventsErr != nil {
		addMissing("events.jsonl", "events_query_failed")
	} else {
		events := in.Events
		eventsCount = len(events)
		var evBuf strings.Builder
		for _, ev := range events {
			var payload any
			if len(ev.Payload) > 0 {
				_ = json.Unmarshal(ev.Payload, &payload)
				payload = redactSecrets(payload)
			}
			line, _ := json.Marshal(map[string]any{
				"seq": ev.Seq, "type": ev.Type, "task_id": ev.TaskID,
				"attempt_no": ev.AttemptNo, "runner_seq": ev.RunnerSeq,
				"from": ev.FromStatus, "to": ev.ToStatus, "reason": ev.Reason,
				"actor": ev.Actor, "at": ev.CreatedAt.UTC(), "payload": payload,
			})
			evBuf.Write(line)
			evBuf.WriteByte('\n')
		}
		raw := []byte(evBuf.String())
		files = append(files, bundleFile{name: "events.jsonl", bytes: raw, size: int64(len(raw))})
	}
	man.Counts["events"] = eventsCount

	// 产物索引与逐条产物。
	if in.ArtifactsErr != nil {
		addMissing("artifacts/index.json", "artifacts_query_failed")
	} else {
		rows := in.Artifacts
		idx, _ := json.Marshal(groupArtifacts(rows))
		files = append(files, bundleFile{name: "artifacts/index.json", bytes: idx, size: int64(len(idx))})
		for _, a := range rows {
			// 专属入口已有的 exports / collector stdout 不再重复塞一份 artifacts。
			if strings.HasPrefix(a.Path, "exports/") || strings.HasSuffix(a.Path, "/logs/stdout.log") {
				continue
			}
			if !safeRel(s.cfg.StorageRoot, task.ID, a.Path) {
				addMissing("artifacts/"+a.Path, "unsafe_path")
				continue
			}
			man.Counts["artifacts"]++
			addDisk(bundleArtifactName(a.Path), filepath.Join(s.cfg.StorageRoot, task.ID, filepath.FromSlash(a.Path)), s.cfg.ResultMaxBytes)
		}
	}

	// 新布局 exports/<可读执行名>.exports.env。
	if exportEntries, rerr := os.ReadDir(filepath.Join(s.cfg.StorageRoot, task.ID, "exports")); rerr == nil {
		for _, f := range exportEntries {
			if !f.IsDir() && strings.HasSuffix(f.Name(), ".exports.env") {
				addDisk("exports/"+f.Name(), filepath.Join(s.cfg.StorageRoot, task.ID, "exports", f.Name()), 0)
			}
		}
	}
	// 旧布局 exports 落档（attempts/<n>/exports/<seq>.exports.env）。
	if s.cfg.StorageRoot != "" {
		if entries, rerr := os.ReadDir(filepath.Join(s.cfg.StorageRoot, task.ID, "attempts")); rerr == nil {
			for _, e := range entries {
				if !e.IsDir() {
					continue
				}
				expDir := filepath.Join(s.cfg.StorageRoot, task.ID, "attempts", e.Name(), "exports")
				fs, ferr := os.ReadDir(expDir)
				if ferr != nil {
					continue
				}
				for _, f := range fs {
					if f.IsDir() {
						continue
					}
					rel := "attempts/" + e.Name() + "/exports/" + f.Name()
					addDisk("exports/"+e.Name()+"/"+f.Name(),
						filepath.Join(s.cfg.StorageRoot, task.ID, filepath.FromSlash(rel)), 0)
				}
			}
		}
	}

	// runner 日志（attempts/<n>/runners/<seq>/logs/stdout.log）。
	for _, rr := range in.Runs {
		logPath := filepath.Join(s.runnerDirForRun(&rr), "logs", orchestrator.AttemptLogFileName)
		name := fmt.Sprintf("logs/attempts/%d/runners/%d.log", rr.AttemptNo, rr.Seq)
		if artifactpath.NameForLayout(rr.AttemptNo, rr.InputRef, rr.Name) != "" {
			name = "logs/runners/" + artifactpath.RunnerSegment(rr.Name) + ".log"
		}
		if tfsErr != nil {
			addMissing(name, "log_not_captured")
			continue
		}
		if _, err := tfs.Stat(logPath); err != nil {
			reason := bundleMissingReason(err)
			if reason == "file_not_found" {
				reason = "log_not_captured" // 既有契约：日志缺失的原因码
			}
			addMissing(name, reason)
			continue
		}
		man.Counts["runner_logs"]++
		addDisk(name, logPath, 0)
	}

	// 部署 Pod 日志（attempts/<n>/runners/<deploy_seq>/logs/<pod>.log，只取可得部分）。
	if in.DeployRunsErr == nil {
		var deploy *store.RunnerRun
		for i := range in.DeployRuns {
			if in.DeployRuns[i].Role == domain.RoleDeploy {
				deploy = &in.DeployRuns[i]
				break
			}
		}
		if deploy != nil {
			s.appendDeployLogs(tfs, deploy, &files)
		}
	}

	// 所有条目都已归集：从这里统一生成 MANIFEST.files 与 counts.files。
	files = finalizeBundleManifest(&man, files, tfs)
	return files, man
}

// bundleMissingReason 把 taskfs 的读取失败映射成 MANIFEST.missing[].reason。
func bundleMissingReason(err error) string {
	switch {
	case err == nil:
		return "file_not_found"
	case taskfs.IsEscapes(err), errors.Is(err, taskfs.ErrInvalidPath):
		return "unsafe_path"
	case errors.Is(err, taskfs.ErrNotRegular):
		return "not_a_regular_file"
	default:
		return "file_not_found"
	}
}

// writeBundleArchive 把 MANIFEST.json 作为第一个 zip 条目写出，随后写全部内容条目。
func (s *Server) writeBundleArchive(w http.ResponseWriter, files []bundleFile, man bundleManifest, now time.Time) {
	manBytes, _ := json.MarshalIndent(man, "", "  ")
	entries := make([]bundleFile, 0, len(files)+1)
	entries = append(entries, bundleFile{name: "MANIFEST.json", bytes: manBytes, size: int64(len(manBytes))})
	entries = append(entries, files...)

	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", man.TaskID+"-bundle.zip"))
	w.WriteHeader(http.StatusOK)

	// 与 assemble 阶段各自持有句柄：两个阶段在无 DB 测试里是分开调用的。
	tfs, tfsErr := s.taskFS(man.TaskID)
	if tfsErr == nil {
		defer func() { _ = tfs.Close() }()
	}
	zw := zip.NewWriter(w)
	for _, bf := range entries {
		hdr := &zip.FileHeader{Name: bf.name, Method: zip.Deflate}
		hdr.Modified = now
		fw, err := zw.CreateHeader(hdr)
		if err != nil {
			_ = zw.Close()
			return
		}
		if err := s.writeBundleEntry(fw, bf, tfs); err != nil && s.logger != nil {
			s.logger.Warn("bundle 条目写入失败", "err", err, "entry", bf.name, "task_id", man.TaskID)
		}
	}
	_ = zw.Close()
}

// bundleArtifactName 把用户最关心的结果提升到包顶 result/，日志与输入也按用途分顶层目录。
// 新路径本身已含可读 Runner 名；旧 attempts 路径保留，保证历史 Task 可下载。
func bundleArtifactName(rel string) string {
	base := pathBase(rel)
	if base == "result.json" || base == "result.html" || base == "result.csv" {
		return "result/" + strings.TrimPrefix(rel, "runners/")
	}
	if strings.Contains(rel, "/logs/") {
		return "logs/artifacts/" + strings.TrimPrefix(rel, "runners/")
	}
	if strings.HasPrefix(rel, "input/") {
		return rel
	}
	return "artifacts/" + rel
}

func pathBase(rel string) string {
	if i := strings.LastIndexByte(rel, '/'); i >= 0 {
		return rel[i+1:]
	}
	return rel
}

// writeBundleEntry 把一个条目写进 zip（disk 截断 / concat / bytes 三种来源）。
// disk 与 concat 的每个文件都经 tfs 打开；tfs 为 nil（Task 目录不存在）时按打不开处理。
func (s *Server) writeBundleEntry(w io.Writer, bf bundleFile, tfs *taskfs.FS) error {
	if bf.bytes != nil {
		_, err := w.Write(bf.bytes)
		return err
	}
	if len(bf.concatLogs) > 0 {
		for _, p := range bf.concatLogs {
			f, _, err := tfs.Open(p)
			if err != nil {
				continue
			}
			_, _ = io.Copy(w, f)
			_ = f.Close()
		}
		return nil
	}
	if bf.disk == "" {
		return nil
	}
	f, _, err := tfs.Open(bf.disk)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	if bf.truncated && bf.size > 0 {
		_, err = io.CopyN(w, f, bf.size)
		return err
	}
	_, err = io.Copy(w, f)
	return err
}

// finalizeBundleManifest 根据最终要写入 zip 的条目重建 MANIFEST.files 与 counts.files。
//
// 约定（issue #344）：
//   - MANIFEST.json 永远是 zip 的第一个条目，但不列入 files[]（否则它的摘要要包含自身）；
//   - 其余每个实际写入 zip 的条目恰好出现一次（同名条目只保留第一个，避免重复条目）；
//   - size_bytes/sha256 按实际写入内容计算：磁盘文件截断时只哈希前 size 字节；
//   - 哈希失败的条目不写入 zip，转入 missing[]（reason=file_not_readable），保持两边一致。
func finalizeBundleManifest(man *bundleManifest, files []bundleFile, tfs *taskfs.FS) []bundleFile {
	kept := make([]bundleFile, 0, len(files))
	entries := make([]bundleEntry, 0, len(files))
	seen := make(map[string]bool, len(files))
	for _, bf := range files {
		if bf.name == "MANIFEST.json" || seen[bf.name] {
			continue
		}
		sum, size, err := hashBundleFile(bf, tfs)
		if err != nil {
			man.Missing = append(man.Missing, bundleMiss{Path: bf.name, Reason: "file_not_readable"})
			continue
		}
		seen[bf.name] = true
		kept = append(kept, bf)
		entries = append(entries, bundleEntry{
			Path:      bf.name,
			SizeBytes: size,
			Truncated: bf.truncated,
			SHA256:    strPtr(sum),
		})
	}
	man.Files = entries
	man.Counts["files"] = len(entries)
	return kept
}

// hashBundleFile 按 writeBundleEntry 的同一口径读取条目内容并计算 size/sha256。
func hashBundleFile(bf bundleFile, tfs *taskfs.FS) (string, int64, error) {
	h := sha256.New()
	if bf.bytes != nil || (bf.disk == "" && len(bf.concatLogs) == 0) {
		if _, err := h.Write(bf.bytes); err != nil {
			return "", 0, err
		}
		return hex.EncodeToString(h.Sum(nil)), int64(len(bf.bytes)), nil
	}
	if len(bf.concatLogs) > 0 {
		var total int64
		for _, p := range bf.concatLogs {
			f, _, err := tfs.Open(p)
			if err != nil {
				continue // 与 writeBundleEntry 一致：打不开的拼接源跳过
			}
			n, cerr := io.Copy(h, f)
			_ = f.Close()
			if cerr != nil {
				return "", 0, cerr
			}
			total += n
		}
		return hex.EncodeToString(h.Sum(nil)), total, nil
	}
	f, _, err := tfs.Open(bf.disk)
	if err != nil {
		return "", 0, err
	}
	defer func() { _ = f.Close() }()
	var src io.Reader = f
	if bf.truncated && bf.size > 0 {
		src = io.LimitReader(f, bf.size)
	}
	n, err := io.Copy(h, src)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// appendDeployLogs 把部署 Pod 日志的当前可得部分加进包（logs/deploy/<pod>.log）。
// 只把条目交给 files：MANIFEST.files/counts.files 由 finalizeBundleManifest 统一生成，
// 这里不再直接 append man.Files（旧实现会造成重复/与实际条目不一致）。
func (s *Server) appendDeployLogs(tfs *taskfs.FS, deploy *store.RunnerRun, files *[]bundleFile) {
	if s.cfg == nil || s.cfg.StorageRoot == "" || deploy == nil {
		return
	}
	logsDir := filepath.Join(s.runnerDirForRun(deploy), "logs")
	pods := listDeployPods(tfs, logsDir)
	count := 0
	for _, pod := range pods {
		if count >= bundleMaxDeployPods {
			break
		}
		// 多容器 Pod 每个容器一条流，各打一个文件（<pod>.<container>.log）；只打默认容器会让它们整段缺席。
		for _, stream := range deployPodStreams(logsDir, pod) {
			if count >= bundleMaxDeployPods {
				break
			}
			count++
			lines := tailLinesOf(tfs, stream.files, bundleDeployTail)
			text := strings.Join(lines, "\n")
			name := pod
			if stream.container != "" {
				name = pod + "." + stream.container
			}
			*files = append(*files, bundleFile{name: "logs/deploy/" + name + ".log", bytes: []byte(text), size: int64(len(text))})
		}
	}
}

func strPtr(s string) *string { return &s }
