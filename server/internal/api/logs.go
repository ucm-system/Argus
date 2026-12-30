package api

import (
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/executor"
	"github.com/ucm-system/testplane/server/internal/store"
	"github.com/ucm-system/testplane/server/internal/taskfs"
)

// runner 日志端点（07 §5.2、C-7.5）：日志明文（不做脱敏，K-5），单次 ≤64 KiB；
// 翻页用 offset + limit，同一坐标系由 X-Log-Offset / X-Log-Coverage 交代。
// 日志不走 SSE（C-9.2）。
//
// 两条路由共用同一实现：
//   - GET /tasks/{task_id}/runners/{seq}/logs           （缺省最新 attempt，?attempt=）
//   - GET /tasks/{task_id}/attempts/{attempt_no}/runners/{seq}/logs

// maxLogChunk 是单次日志返回上限（07 §5.2：≤64 KiB）。
const maxLogChunk = 64 << 10

// handleTaskRunnerLogs 是 Task 级快捷定位（?attempt= 缺省最新）。
func (s *Server) handleTaskRunnerLogs(w http.ResponseWriter, r *http.Request) {
	_, rr, err := s.runnerKeyFromURL(r)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	s.serveRunnerLogs(w, r, rr)
}

// handleAttemptRunnerLogs 是 attempt 级权威定位。
func (s *Server) handleAttemptRunnerLogs(w http.ResponseWriter, r *http.Request) {
	_, rr, err := s.runnerKeyFromURL(r)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	s.serveRunnerLogs(w, r, rr)
}

// serveRunnerLogs 读 <storage-root>/<task_id>/attempts/<n>/runners/<seq>/logs/ 下的日志。
func (s *Server) serveRunnerLogs(w http.ResponseWriter, r *http.Request, rr *store.RunnerRun) {
	q := r.URL.Query()

	stream := q.Get("stream")
	if stream == "" {
		stream = "stdout"
	}
	if stream != "stdout" && stream != "stderr" {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError,
			"stream 只能是 stdout|stderr", nil, false)
		return
	}

	rawOffset := strings.TrimSpace(q.Get("offset"))
	rawTailBytes := strings.TrimSpace(q.Get("tail_bytes"))
	if rawOffset != "" && rawTailBytes != "" {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError,
			"offset 与 tail_bytes 不能同时指定", nil, false)
		return
	}

	var offset int64
	if rawOffset != "" {
		parsed, err := strconv.ParseInt(rawOffset, 10, 64)
		if err != nil || parsed < 0 {
			offset = 0
		} else {
			offset = parsed
		}
	}
	var tailBytes int64
	if rawTailBytes != "" {
		parsed, err := strconv.ParseInt(rawTailBytes, 10, 64)
		if err != nil || parsed <= 0 {
			fail(w, r, http.StatusBadRequest, domain.CodeValidationError,
				"tail_bytes 必须为正整数", nil, false)
			return
		}
		tailBytes = parsed
	}
	limit := atoiDefault(q.Get("limit"), maxLogChunk)
	if limit <= 0 || limit > maxLogChunk {
		limit = maxLogChunk
	}

	dir := filepath.Join(s.runnerDirForRun(rr), "logs")
	// 日志目录对 Runner 可写：全部经 taskfs 读取，逃逸出 Task 目录的 symlink 与非普通文件
	// 一律按「无可用日志」处理（P1-01）。Task 目录不存在时句柄为 nil，读取同样失败。
	tfs, _ := s.taskFS(rr.TaskID)
	if tfs != nil {
		defer func() { _ = tfs.Close() }()
	}
	files := pickLogFiles(tfs, dir, stream, rr)
	if len(files) == 0 {
		detail := map[string]any{
			"task_id":    rr.TaskID,
			"attempt_no": rr.AttemptNo,
			"runner_seq": rr.Seq,
			"stream":     stream,
		}
		// #370：终态 runner（或终态 Task 下不会再写的 runner）缺失/为空/只有错误文本的
		// stream 不可能再产出日志——404 但不可重试，避免误导 Agent 反复轮询。
		// 运行中的 runner 仍可能只是日志尚未 flush，保持可重试的 log_not_ready。
		if s.runnerLogsFinalForRequest(r, rr) {
			detail["reason"] = "stream_absent"
			fail(w, r, http.StatusNotFound, domain.CodeNotFound,
				"该流未产生日志，无需重试", detail, false)
			return
		}
		detail["reason"] = "log_not_ready"
		fail(w, r, http.StatusNotFound, domain.CodeNotFound, "日志尚未产出", detail, true)
		return
	}

	data, start, total, err := readLogFiles(tfs, files, offset, limit, 0, tailBytes)
	if err != nil {
		s.failErr(w, r, err)
		return
	}

	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// X-Log-Offset = 本次返回的**结束处**字节偏移（openapi headers 定义）：
	// 客户端下次直接用 offset= 这个值续读，不重读也不跳过。
	w.Header().Set("X-Log-Start", strconv.FormatInt(start, 10))
	w.Header().Set("X-Log-Offset", strconv.FormatInt(start+int64(len(data)), 10))
	w.Header().Set("X-Log-Size", strconv.FormatInt(total, 10))
	// 日志区间需要采集时间；拿不到就不编，留空。
	w.Header().Set("X-Log-Coverage", "")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

// runnerLogsFinal 报告该 runner 的日志是否已确定不会再写：
// runner 自身已终态，或所属 Task 已终态（Task 结束后该 runner 不会再产出日志）。
// 运行中/排队中的 runner 且 Task 未终态时，日志可能只是还没 flush，必须保持可重试。
func runnerLogsFinal(rr *store.RunnerRun, taskStatus string) bool {
	if rr != nil && domain.TerminalRunnerStatus(domain.RunnerStatus(rr.Status)) {
		return true
	}
	return domain.TerminalTaskStatus(domain.TaskStatus(taskStatus))
}

// runnerLogsFinalForRequest 只在日志缺失且 runner 自身未终态时按需查一次所属 Task
// （正常日志读取路径没有额外查询）。查不到（单测无 store / 读取失败）时按未终态
// 处理，退回可重试的 log_not_ready——附加判据不应让日志端点变成 500。
func (s *Server) runnerLogsFinalForRequest(r *http.Request, rr *store.RunnerRun) bool {
	if runnerLogsFinal(rr, "") {
		return true
	}
	if s.st == nil || s.st.Tasks == nil {
		return false
	}
	task, err := s.st.Tasks.Get(r.Context(), nil, rr.TaskID)
	if err != nil {
		return false
	}
	return runnerLogsFinal(rr, task.Status)
}

// pickLogFiles 按优先级选日志文件：
//   - stderr 模式：只认 stderr.log（内容为 K8s/containerd 错误文本时同样不可读）。
//   - stdout 模式：stdout.log 存在、非空且不是 K8s/containerd 错误响应文本时只用它；
//     缺失/为空/整段是已知错误文本时进入回退，且跳过内容为已知错误文本的文件——
//     不能把那句错误回给 UI。
//   - deploy runner（#374）：回退只认 runner 自己的 deploy.log。部署期间 logcollect 会把
//     服务 Pod 日志（<pod>.log / <pod>.<container>.log 及滚段）采集到 deploy 行的 logs/
//     下；把同目录其它 *.log 拼进 Runner 日志既污染内容，又让字节 offset 随 Pod 日志
//     增长而漂移（前端按 X-Log-Offset 续读会重复/截断）。没有可用 deploy.log 就返回空，
//     不借用 Pod 日志。
//   - 其它角色（test/pre_check/clean）：保持原有回退，读同目录其余可读 *.log（deploy.log
//     优先，其余按文件名排序）。采集器只把服务 Pod 日志写进 deploy 行的 logs/（见
//     orchestrator.ensureDeployCollector），这些目录里只有 runner 自身日志（如
//     clean.log、agentx.log、acc.log、probe.log）。
func pickLogFiles(tfs *taskfs.FS, dir, stream string, rr *store.RunnerRun) []string {
	if stream == "stderr" {
		p := filepath.Join(dir, "stderr.log")
		if usableLogFile(tfs, p) {
			return []string{p}
		}
		return nil
	}
	preferred := filepath.Join(dir, "stdout.log")
	if usableLogFile(tfs, preferred) {
		return []string{preferred}
	}
	if runnerLogsDeployOnly(rr, dir) {
		p := filepath.Join(dir, "deploy.log")
		if usableLogFile(tfs, p) {
			return []string{p}
		}
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".log") {
			continue
		}
		// 平台保留名：stdout/stderr 属于各自的流，不参与 stdout 的回退拼接。
		if e.Name() == "stdout.log" || e.Name() == "stderr.log" {
			continue
		}
		if !usableLogFile(tfs, filepath.Join(dir, e.Name())) {
			continue
		}
		names = append(names, e.Name())
	}
	// 非 deploy 角色的回退保持旧顺序：deploy.log（若存在）优先，其余按文件名排序。
	sort.Slice(names, func(i, j int) bool {
		if (names[i] == "deploy.log") != (names[j] == "deploy.log") {
			return names[i] == "deploy.log"
		}
		return names[i] < names[j]
	})
	out := make([]string, 0, len(names))
	for _, n := range names {
		out = append(out, filepath.Join(dir, n))
	}
	return out
}

// runnerLogsDeployOnly 报告该执行记录的 logs/ 是否属于 deploy runner——即目录里可能
// 混有 logcollect 采集的服务 Pod 日志，stdout 回退时只能读 runner 自己的 deploy.log。
//
// 正式执行记录以 Role 为准（平台按角色决定采集：只有 deploy seq 的目录会落 Pod 日志）。
// 兼容未填 Role 的旧记录/单测：按 runner 名（内置 deploy runner 均以 -deploy 命名）
// 或目录里的 deploy 侧产物（deploy.log / 采集器快照 pods.json）识别，避免把
// test/pre_check/clean 的 clean.log、acc.log 等误判。
func runnerLogsDeployOnly(rr *store.RunnerRun, dir string) bool {
	if rr != nil {
		if rr.Role != "" {
			return rr.Role == domain.RoleDeploy
		}
		for _, name := range []string{rr.Name, rr.RunnerName} {
			if name == "deploy" || strings.HasSuffix(name, "-deploy") {
				return true
			}
		}
	}
	for _, marker := range []string{"deploy.log", "pods.json"} {
		if _, err := os.Stat(filepath.Join(dir, marker)); err == nil {
			return true
		}
	}
	return false
}

// usableLogFile 报告日志文件存在、非空、可读且内容不是 K8s/containerd 错误响应文本。
// 超过 MaxK8sLogErrorBytes 的文件不可能是整段错误响应，不再读取（也避免读大文件）。
func usableLogFile(tfs *taskfs.FS, path string) bool {
	info, err := tfs.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		return false
	}
	if info.Size() > executor.MaxK8sLogErrorBytes {
		return true
	}
	fh, _, err := tfs.Open(path)
	if err != nil {
		return false
	}
	defer fh.Close()
	raw, err := io.ReadAll(io.LimitReader(fh, executor.MaxK8sLogErrorBytes+1))
	if err != nil {
		return false
	}
	return !executor.K8sLogErrorText(string(raw))
}

// readLogFiles 把一组文件当成一条连续的字节流来读。
// tail>0 时先从尾部找最后 N 行的起点；tailBytes>0 时从 max(0, total-tailBytes) 开始
// （若落在文件中间则对齐到下一个换行符，避免切半行或拆断 UTF-8），再从该起点读 limit 字节。
func readLogFiles(tfs *taskfs.FS, files []string, offset int64, limit, tail int, tailBytes int64) ([]byte, int64, int64, error) {
	sizes := make([]int64, len(files))
	var total int64
	for i, f := range files {
		info, err := tfs.Stat(f)
		if err != nil {
			sizes[i] = 0
			continue
		}
		sizes[i] = info.Size()
		total += info.Size()
	}
	if total == 0 {
		return nil, 0, 0, nil
	}

	start := offset
	if tail > 0 {
		start = tailStartOffset(tfs, files, sizes, tail)
		if start < 0 {
			start = 0
		}
	} else if tailBytes > 0 {
		if total > tailBytes {
			start = total - tailBytes
			start = alignToNextLine(tfs, files, sizes, total, start)
		} else {
			start = 0
		}
	}
	if start > total {
		start = total
	}
	want := int64(limit)
	if start+want > total {
		want = total - start
	}
	if want <= 0 {
		return nil, start, total, nil
	}

	buf := make([]byte, want)
	var read int64
	remain := start + want // 绝对终点
	var pos int64
	for i, f := range files {
		fileSize := sizes[i]
		if fileSize == 0 {
			continue
		}
		fileStart, fileEnd := pos, pos+fileSize
		pos = fileEnd
		if fileEnd <= start || fileStart >= remain {
			continue
		}
		from := int64(0)
		if start > fileStart {
			from = start - fileStart
		}
		to := fileSize
		if remain < fileEnd {
			to = remain - fileStart
		}
		fh, _, err := tfs.Open(f)
		if err != nil {
			return nil, start, total, err
		}
		if _, err := fh.Seek(from, io.SeekStart); err != nil {
			_ = fh.Close()
			return nil, start, total, err
		}
		n, err := io.ReadFull(fh, buf[read:read+(to-from)])
		_ = fh.Close()
		if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, start, total, err
		}
		read += int64(n)
		if read >= want {
			break
		}
	}
	return buf[:read], start, total, nil
}

// alignToNextLine 在 tail_bytes 切入文件中间时向前最多探测 4 KiB，对齐到下一个完整行起点，
// 避免展示半行或截断多字节 UTF-8 字符；找不到换行符则保留原 start。
func alignToNextLine(tfs *taskfs.FS, files []string, sizes []int64, total, start int64) int64 {
	if start <= 0 || start >= total {
		return start
	}
	probeLen := int64(4 << 10)
	if start+probeLen > total {
		probeLen = total - start
	}
	probe := make([]byte, probeLen)
	n, err := readAtVirtual(tfs, files, sizes, start, probe)
	if err != nil || n <= 0 {
		return start
	}
	for i := 0; i < n; i++ {
		if probe[i] == '\n' {
			next := start + int64(i) + 1
			if next < total {
				return next
			}
			return start
		}
	}
	return start
}

// tailStartOffset 从尾部往前扫，找到最后 n 行的起点（跨文件连续字节流）。
func tailStartOffset(tfs *taskfs.FS, files []string, sizes []int64, n int) int64 {
	var total int64
	for _, s := range sizes {
		total += s
	}
	if total == 0 {
		return 0
	}
	// 只按行数找起点：从尾部按 8KiB 块回读，数到 n 个换行即停。
	const chunk = 8 << 10
	newlines := 0
	var offset int64 = total
	for offset > 0 {
		size := int64(chunk)
		if offset < size {
			size = offset
		}
		start := offset - size
		buf := make([]byte, size)
		if _, err := readAtVirtual(tfs, files, sizes, start, buf); err != nil {
			return 0
		}
		for i := len(buf) - 1; i >= 0; i-- {
			if buf[i] == '\n' {
				newlines++
				if newlines >= n+1 {
					return start + int64(i) + 1
				}
			}
		}
		offset = start
	}
	return 0
}

// readAtVirtual 从虚拟拼接流里读 len(buf) 字节到 buf。
func readAtVirtual(tfs *taskfs.FS, files []string, sizes []int64, offset int64, buf []byte) (int, error) {
	var read int
	var pos int64
	remain := offset + int64(len(buf))
	for i, f := range files {
		size := sizes[i]
		if size == 0 {
			continue
		}
		fileStart, fileEnd := pos, pos+size
		pos = fileEnd
		if fileEnd <= offset || fileStart >= remain {
			continue
		}
		from := int64(0)
		if offset > fileStart {
			from = offset - fileStart
		}
		to := size
		if remain < fileEnd {
			to = remain - fileStart
		}
		fh, _, err := tfs.Open(f)
		if err != nil {
			return read, err
		}
		if _, err := fh.Seek(from, io.SeekStart); err != nil {
			_ = fh.Close()
			return read, err
		}
		n, err := io.ReadFull(fh, buf[read:read+int(to-from)])
		_ = fh.Close()
		read += n
		if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
			return read, err
		}
		if int64(read) >= int64(len(buf)) {
			break
		}
	}
	return read, nil
}

var _ = chi.URLParam
