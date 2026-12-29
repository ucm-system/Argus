package api

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
	"github.com/ucm-system/testplane/server/internal/taskfs"
)

// Deploy Pod 日志（07 §5.1 / §8.6 / D-59）：日志在 deploy runner 的产物目录
// runners/<deploy_runner>/logs/<pod>.log（按 Pod 一份、持续追加；旧 attempt 的 Task 仍是
// attempts/<n>/runners/<deploy_seq>/logs/），本端点是它的读取口。分页规则（openapi getTaskDeployLogs）：
//
//   - 排队期没有 Pod → 200 + pods:[] + entries:[] + message（不是 404）；message 说明是哪一种空
//     （服务还没产出 Pod / 已产出但采集器没跟上 / Pod 已回收）；外接模式（无部署）同理；
//   - ?pod= 缺省时按 Pod 数量决定：0 Pod → 200+message；1 Pod → 直读该 Pod；
//     ≥2 Pod → 409 CONFLICT detail.reason=pod_ambiguous + available_pods[]（不默默取第一个）；
//   - 给了 pod 但不在当前列表 → 404 NOT_FOUND detail.reason=pod_not_found；
//   - 多容器 Pod 每个容器一条日志流（<pod>.<container>.log），?container= 选流；缺省取第一条
//     （默认容器 <pod>.log 优先，其余按容器名排序）。给了 container 但该 Pod 没有这条流 →
//     404 NOT_FOUND detail.reason=container_not_found + available_containers[]；
//   - offset 是所选 (Pod, container) 全文窗口的行偏移；limit 默认 200、上限 2000；
//     overlap(0..10) 用于增量刷新 CR 原地改写的尾行：窗口起点回退 max(0, offset-overlap)，
//     entry.offset 也按这个起点；tail_lines 与 offset/overlap 互斥；
//     tail_lines 只取末尾 N 行（tail 不可续页），与 offset 同时给出 → 400。
func (s *Server) handleTaskDeployLogs(w http.ResponseWriter, r *http.Request) {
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
	attemptNo, err := strconv.Atoi(r.URL.Query().Get("attempt"))
	if err != nil || attemptNo < 1 {
		attemptNo = task.CurrentAttempt
		if attemptNo < 1 {
			attemptNo = 1
		}
	}

	// 定位 service-deploy 执行记录（该 attempt 内 role=deploy 的那一行）。
	runs, err := s.st.RunnerRuns.ListByAttempt(ctx, nil, taskID, attemptNo)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	var deployRow *store.RunnerRun
	for i := range runs {
		if runs[i].Role == domain.RoleDeploy {
			deployRow = &runs[i]
			break
		}
	}
	// 外接模式（无部署）：task.Deploy 为空或该 attempt 没有 deploy runner，
	// 200 + 空列表 + message（不是 404，openapi 明确）。与 /deploy 同口径。
	if deployRow == nil || len(task.Deploy) == 0 {
		writeJSON(w, http.StatusOK, deployLogsEmpty(taskID, attemptNo, "",
			"该 Task 是外接模式（无部署），没有 Deploy Pod 日志"))
		return
	}

	logsDir := filepath.Join(s.runnerDirForRun(deployRow), "logs")
	logDir := s.runnerDirRef(deployRow) + "/logs"
	// logs/ 对 deploy runner 可写：pods.json 与各段日志全部经 taskfs 读取（P1-01）。
	tfs, _ := s.taskFS(taskID)
	if tfs != nil {
		defer func() { _ = tfs.Close() }()
	}
	snap := readDeployPodsSnapshot(tfs, logsDir)
	pods := listDeployPodsWith(logsDir, snap)

	q := r.URL.Query()
	offset, err := strconv.Atoi(q.Get("offset"))
	if err != nil || offset < 0 {
		offset = 0
	}
	limit := atoiDefault(q.Get("limit"), 200)
	if limit <= 0 {
		limit = 200
	}
	if limit > 2000 {
		limit = 2000
	}
	tailLines := atoiDefault(q.Get("tail_lines"), 0)
	if tailLines < 0 {
		tailLines = 0
	}
	overlap := atoiDefault(q.Get("overlap"), 0)
	if overlap < 0 {
		overlap = 0
	}
	if overlap > 10 {
		overlap = 10
	}
	if tailLines > 5000 {
		tailLines = 5000
	}
	if tailLines > 0 && q.Get("offset") != "" {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError,
			"offset 与 tail_lines 不可同时给出（两个窗口的行号基准不同）", nil, false)
		return
	}
	if tailLines > 0 && overlap > 0 {
		fail(w, r, http.StatusBadRequest, domain.CodeValidationError,
			"overlap 只用于按 offset 增量续读，不可与 tail_lines 同时给出", nil, false)
		return
	}

	podParam := q.Get("pod")
	if podParam != "" && !podInList(pods, podParam) {
		// 日志目录里还没有这个 Pod：它可能已经出现在 runner 写的 Pod 快照里（/deploy 据此渲染页签），
		// 只是采集器还没写出日志——放行，下面按"尚未落盘"说明，而不是报"Pod 不存在"。
		if !podInList(s.expectedDeployPods(ctx, taskID, attemptNo), podParam) {
			fail(w, r, http.StatusNotFound, domain.CodeNotFound,
				"指定的 Pod 不在该部署的 Pod 列表里", map[string]any{
					"reason": "pod_not_found", "pod": podParam, "available_pods": pods,
				}, false)
			return
		}
	}
	if podParam == "" && len(pods) >= 2 {
		// ≥2 Pod 且未指定 pod：端点不会替你挑一个（openapi 409 语义）。
		fail(w, r, http.StatusConflict, domain.CodeConflict,
			"该部署有多个 Pod，请用 ?pod= 指定要读哪个",
			map[string]any{"reason": "pod_ambiguous", "available_pods": pods}, false)
		return
	}
	if podParam == "" && len(pods) == 1 {
		podParam = pods[0]
	}
	if podParam == "" {
		// 0 Pod：说明是哪一种"没有日志"，运维不必再猜断在哪一环。
		writeJSON(w, http.StatusOK, s.deployLogsWithoutEntries(tfs, taskID, attemptNo, logDir, logsDir, nil, snap, "",
			s.deployLogsEmptyMessage(ctx, taskID, attemptNo, logsDir, snap)))
		return
	}

	containerParam := strings.TrimSpace(q.Get("container"))
	stream := pickDeployLogStream(logsDir, podParam, containerParam)
	if stream == nil {
		// 该 Pod 还没有任何日志流：已知流以落盘文件为准，否则以采集器快照里的容器清单为准。
		known := deployContainerNames(logsDir, podParam)
		if len(known) == 0 {
			known = snap.containerNames(podParam)
		}
		if containerParam != "" && len(known) > 0 && !podInList(known, containerParam) {
			fail(w, r, http.StatusNotFound, domain.CodeNotFound,
				"Pod "+podParam+" 没有这个容器的日志流", map[string]any{
					"reason": "container_not_found", "pod": podParam,
					"container":            containerParam,
					"available_containers": known,
				}, false)
			return
		}
		// 日志文件还没落盘：原因以采集器快照为准（没有权限 / 开流失败 / 采集已结束），不再一律
		// 归为"还没写出"。响应带上采集器已发现的容器拓扑，前端据此拼文件名、给容器页签。
		writeJSON(w, http.StatusOK, s.deployLogsWithoutEntries(tfs, taskID, attemptNo, logDir, logsDir, pods, snap, podParam,
			s.deployNotCollectedMessage(podParam, snap, domain.TaskStatus(task.Status).IsTerminal())))
		return
	}
	files := stream.files

	var lines []string
	windowStart := offset
	if tailLines > 0 {
		windowStart = 0
		lines = tailLinesOf(tfs, files, tailLines)
	} else {
		// overlap>0：一块已有的末行可能在 CR 进度刷新里原地改写。增量读取时
		// 回退 overlap 行重新取内容，前端用「截断旧尾 + 叠加新段」更新，而不是
		// 只追加。没有 overlap 的旧调用方语义完全不变。
		start := deployWindowStart(offset, overlap)
		windowStart = start
		lines = linesFromOffset(tfs, files, start, limit)
	}
	truncated := false
	next := 0
	if tailLines == 0 {
		total := countLines(tfs, files)
		next = windowStart + len(lines)
		truncated = next < total
		if !truncated {
			next = 0
		}
	}
	window := "full"
	if tailLines > 0 {
		window = "tail"
	}

	out := map[string]any{
		"task_id":     taskID,
		"attempt_no":  attemptNo,
		"pods":        deployLogPods(tfs, pods, logsDir),
		"entries":     deployLogEntriesFor(podParam, stream.container, windowStart, lines),
		"gaps":        deployPodGaps(tfs, logsDir, podParam, snap),
		"window":      window,
		"truncated":   truncated,
		"next_offset": next,
		"log_dir":     logDir,
	}
	// 命名空间级的采集错误（权限等）对所有 Pod 生效：别的容器有日志时也带出来。
	if accessErr := snap.accessError(); accessErr != "" {
		out["collector_error"] = accessErr
	}
	// 文件存在但**只有标记行**（采集窗口里没采到任何真实日志，如整段无权限、容器没输出）：
	// 正文解释不了"为什么没有内容"，message 给出真实原因——现场恰恰是任务结束后来看。
	if window == "full" && offset == 0 && onlyMarkerLines(lines) {
		if msg := s.deployNotCollectedMessage(podParam, snap, domain.TaskStatus(task.Status).IsTerminal()); msg != "" {
			out["message"] = msg
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// deployLogEntriesFor 把本次窗口（offset 起 / tail 末尾）读到的行包成 entries。
//
// lines 为空（offset 已到 EOF、轮询没有新行，或 tail 请求确实无行）时返回空切片，
// 不构造 line_count=0 的占位 entry（issue #372）：前端按 `${pod}:${offset}` 去重并
// 推进游标，一个占位 entry 会让同一 offset 稍后追加的真实行被当成"已消费"而永久丢弃。
// 有行时仍恰一条连续段（window=full 的既有契约）。
func deployLogEntriesFor(pod, container string, offset int, lines []string) []map[string]any {
	entries := make([]map[string]any, 0, 1)
	if len(lines) == 0 {
		return entries
	}
	return append(entries, map[string]any{
		"pod":        pod,
		"container":  container,
		"offset":     offset,
		"line_count": len(lines),
		"text":       strings.Join(lines, "\n"),
	})
}

// onlyMarkerLines 报告这些行是不是**只有**采集器标记行（`--- [ … ] ---`）与空行——
// 有它们在说明文件存在、采集跑过，但没有任何真实日志内容。
func onlyMarkerLines(lines []string) bool {
	for _, line := range lines {
		t := strings.TrimSpace(line)
		if t == "" {
			continue
		}
		if !strings.HasPrefix(t, "--- [") || !strings.HasSuffix(t, "] ---") {
			return false
		}
	}
	return true
}

// ---- DeployLogGap 推导（issue #367）---------------------------------------------------
//
// gaps[] 是事实缺口，不是错误。采集器在日志文件里写有结构化标记（execution §7.2）：
//   - `--- [container restarted #N at <t>, previous exit: <reason>] ---`
//   - `--- [pod already restarted #N before collection started at <t>] ---`
//   - `--- [log gap: <from> – <to>, <reason>] ---`（流异常断开 / previous 段不可用）
//   - `--- [collection stopped: <reason> at <t>] ---` / `--- [pod terminated at <t>] ---`
//
// 这些是"真的断过"的直接证据。这里按 Pod 的每个容器流扫描全部段（含滚档），解析出
// 时间区间；没有显式 gap 字段的老快照也能从日志标记推导。标记被滚档截掉、只剩
// pods.json 的 restarts>0 时，退回到快照区间（started_at/last_seen_at，其次段区间 /
// generated_at）做保守回退：只说明"这段观测里发生过重启"，不编造精确的断流时刻。
//
// 输出保持 OpenAPI DeployLogGap 的必填四字段（pod/from/to/reason）；container 是可选
// 扩展（日志流容器名，空/缺省 = 默认容器 <pod>.log），向后兼容。
type deployLogGapView struct {
	Pod       string `json:"pod"`
	Container string `json:"container,omitempty"`
	From      string `json:"from"`
	To        string `json:"to"`
	Reason    string `json:"reason"`
}

const gapReasonPodRestarted = "pod restarted"

var (
	deployRestartMarkerRe  = regexp.MustCompile(`^--- \[container restarted #\d+ at ([^,\]]+), previous exit: .*\] ---$`)
	deployAlreadyRestartRe = regexp.MustCompile(`^--- \[pod already restarted #\d+ before collection started at ([^\]]+)\] ---$`)
	deployLogGapMarkerRe   = regexp.MustCompile(`^--- \[log gap: (.+?) [–-] (.+?), (.*)\] ---$`)
	deployCollectionStopRe = regexp.MustCompile(`^--- \[collection stopped: (.*) at ([^\]]+)\] ---$`)
	deployPodTerminatedRe  = regexp.MustCompile(`^--- \[pod terminated at ([^\]]+)\] ---$`)
)

func gapTime(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return time.Time{}, false
	}
	return t.UTC(), true
}

// deployLogLineTime 从 K8s timestamps=true 的日志行前缀取时间（标记行没有这个前缀）。
func deployLogLineTime(line string) (time.Time, bool) {
	i := strings.IndexByte(line, ' ')
	if i <= 0 {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339Nano, line[:i])
	if err != nil {
		return time.Time{}, false
	}
	return t.UTC(), true
}

// segmentBounds 返回该 Pod 某个日志流（stream 为空 = 默认容器）已记录段的最早 start 与
// 最晚 end（RFC3339Nano）；没有可解析的段区间时返回空串。
func (p *deployPodSnap) segmentBounds(stream string) (earliest, latest string) {
	if p == nil {
		return "", ""
	}
	var e, l time.Time
	for _, s := range p.segments {
		c := s.container
		if len(p.containers) <= 1 {
			c = ""
		}
		if c != stream {
			continue
		}
		if t, ok := gapTime(s.start); ok && (e.IsZero() || t.Before(e)) {
			e = t
		}
		if t, ok := gapTime(s.end); ok && (l.IsZero() || t.After(l)) {
			l = t
		}
	}
	if e.IsZero() || l.IsZero() {
		return "", ""
	}
	return e.Format(time.RFC3339Nano), l.Format(time.RFC3339Nano)
}

// deployPodGaps 推导某个 Pod 当前的事实缺口（所有容器流）。没有事实就返回空切片。
func deployPodGaps(tfs *taskfs.FS, logsDir, pod string, snap *deployPodsSnapshot) []deployLogGapView {
	gaps := make([]deployLogGapView, 0)
	if pod == "" {
		return gaps
	}
	p := snap.pod(pod)
	restartWitnessed := map[string]bool{}
	add := func(container, from, to, reason string) {
		fromT, okFrom := gapTime(from)
		toT, okTo := gapTime(to)
		if !okFrom && !okTo {
			return
		}
		if !okFrom {
			fromT = toT
		}
		if !okTo {
			toT = fromT
		}
		if fromT.After(toT) {
			fromT, toT = toT, fromT
		}
		reason = strings.TrimSpace(reason)
		if reason == "" {
			reason = "log gap"
		}
		gaps = append(gaps, deployLogGapView{
			Pod: pod, Container: container, From: fromT.UTC().Format(time.RFC3339Nano),
			To: toT.UTC().Format(time.RFC3339Nano), Reason: reason,
		})
	}

	for _, stream := range deployPodStreams(logsDir, pod) {
		container := stream.container
		var lastLog time.Time
		haveLast := false
		// 采集中断：collection stopped / pod terminated 之后又出现了新的日志行 —— 中间
		// 没有采集器的这段时间就是真实缺口。正常收尾（后面没有行）不会产生 gap。
		var pendFrom time.Time
		pendReason := ""
		havePend := false
		for _, f := range stream.files {
			raw, err := tfs.ReadFile(f)
			if err != nil {
				continue
			}
			for _, line := range strings.Split(string(raw), "\n") {
				line = strings.TrimRight(line, "\r")
				if t, ok := deployLogLineTime(line); ok {
					if havePend && t.After(pendFrom) {
						add(container, pendFrom.Format(time.RFC3339Nano), t.Format(time.RFC3339Nano), pendReason)
						havePend = false
					}
					lastLog, haveLast = t, true
					continue
				}
				if !strings.HasPrefix(line, "--- [") {
					continue
				}
				if m := deployRestartMarkerRe.FindStringSubmatch(line); m != nil {
					at, ok := gapTime(m[1])
					if !ok {
						continue
					}
					from := at
					if haveLast && !lastLog.After(at) {
						from = lastLog
					}
					add(container, from.Format(time.RFC3339Nano), at.Format(time.RFC3339Nano), gapReasonPodRestarted)
					restartWitnessed[container] = true
					continue
				}
				if m := deployAlreadyRestartRe.FindStringSubmatch(line); m != nil {
					at, ok := gapTime(m[1])
					if !ok {
						continue
					}
					from := at
					if p != nil {
						if t, ok := gapTime(p.startedAt); ok && !t.After(at) {
							from = t
						}
					}
					add(container, from.Format(time.RFC3339Nano), at.Format(time.RFC3339Nano), gapReasonPodRestarted)
					restartWitnessed[container] = true
					continue
				}
				if m := deployLogGapMarkerRe.FindStringSubmatch(line); m != nil {
					add(container, m[1], m[2], m[3])
					continue
				}
				if m := deployCollectionStopRe.FindStringSubmatch(line); m != nil {
					at, ok := gapTime(m[2])
					if ok && !havePend {
						havePend = true
						pendFrom = at
						reason := strings.TrimSpace(m[1])
						if reason == "" {
							pendReason = "collection stopped"
						} else {
							pendReason = "collection stopped: " + reason
						}
					}
					continue
				}
				if m := deployPodTerminatedRe.FindStringSubmatch(line); m != nil {
					at, ok := gapTime(m[1])
					if ok && !havePend {
						havePend = true
						pendFrom = at
						pendReason = "pod terminated"
					}
				}
			}
		}
	}

	// 回退：快照明确记录 restarts>0，但日志里没有可解析的重启/断流标记（老数据、
	// 标记随滚档被丢弃、或日志还没落盘）。只用快照里真实存在的时间事实。
	if p != nil {
		anyContainerRestart := false
		for _, c := range p.containers {
			if c.restarts > 0 {
				anyContainerRestart = true
				break
			}
		}
		if p.restarts > 0 || anyContainerRestart {
			fallback := func(stream string) {
				if restartWitnessed[stream] {
					return
				}
				from, to := "", ""
				if t, ok := gapTime(p.startedAt); ok {
					from = t.Format(time.RFC3339Nano)
				}
				if t, ok := gapTime(p.lastSeenAt); ok {
					to = t.Format(time.RFC3339Nano)
				}
				if s, e := p.segmentBounds(stream); s != "" {
					if from == "" {
						from = s
					}
					if to == "" {
						to = e
					}
				}
				if g, ok := gapTime(snap.generatedAt); ok {
					if from == "" {
						from = g.Format(time.RFC3339Nano)
					}
					if to == "" {
						to = g.Format(time.RFC3339Nano)
					}
				}
				if from == "" || to == "" {
					return
				}
				add(stream, from, to, gapReasonPodRestarted)
				restartWitnessed[stream] = true
			}
			for _, c := range p.containers {
				if c.restarts <= 0 {
					continue
				}
				anyContainerRestart = true
				stream := c.name
				if len(p.containers) == 1 {
					stream = ""
				}
				fallback(stream)
			}
			// 旧快照只有 Pod 级 restarts（容器级计数缺失）：按默认容器出一条保守缺口；
			// 已有 witnessed 重启标记时不重复添加。
			if !anyContainerRestart && len(restartWitnessed) == 0 {
				fallback("")
			}
		}
	}

	// 确定性顺序：按起点、终点、容器、原因。去重（同一个事实可能由多条路径得到）。
	sort.SliceStable(gaps, func(i, j int) bool {
		fi, _ := gapTime(gaps[i].From)
		fj, _ := gapTime(gaps[j].From)
		if !fi.Equal(fj) {
			return fi.Before(fj)
		}
		ti, _ := gapTime(gaps[i].To)
		tj, _ := gapTime(gaps[j].To)
		if !ti.Equal(tj) {
			return ti.Before(tj)
		}
		if gaps[i].Container != gaps[j].Container {
			return gaps[i].Container < gaps[j].Container
		}
		return gaps[i].Reason < gaps[j].Reason
	})
	out := gaps[:0]
	seen := map[string]bool{}
	for _, g := range gaps {
		key := g.Container + "\x00" + g.From + "\x00" + g.To + "\x00" + g.Reason
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, g)
	}
	return out
}

// deployLogsEmpty 是"没有日志可读"的 200 响应（排队期 / 外接模式 / 尚未落盘 / Pod 已回收）。
// logDir 是日志目录相对 Task 目录的引用（外接模式为空，省略）。
func deployLogsEmpty(taskID string, attemptNo int, logDir, message string) map[string]any {
	out := map[string]any{
		"task_id":     taskID,
		"attempt_no":  attemptNo,
		"pods":        []any{},
		"entries":     []any{},
		"gaps":        []any{},
		"window":      "full",
		"truncated":   false,
		"next_offset": 0,
		"message":     message,
	}
	if logDir != "" {
		out["log_dir"] = logDir
	}
	return out
}

// deployLogsWithoutEntries 在 deployLogsEmpty 之上补上采集器快照里的诊断信息：
//   - pods 非空时给出各 Pod 的容器拓扑（有快照的容器即使还没有日志文件也列出，size_bytes=0），
//     前端据此拼文件名、给容器页签，不必按 Pod 角色猜容器名；
//   - collector_error 原样带出采集器记录的命名空间级错误（没有权限等）。
//
// snap 为 nil（采集器没写过快照）时与 deployLogsEmpty 相同。
// targetPod 非空时（带 ?pod= 读到尚未落盘的 Pod）同样返回该 Pod 的事实缺口——空 entries
// 不代表"没有断过"，重启/断流事实在日志文件还没写出来时也要可见。
func (s *Server) deployLogsWithoutEntries(tfs *taskfs.FS, taskID string, attemptNo int, logDir, logsDir string, pods []string,
	snap *deployPodsSnapshot, targetPod, message string) map[string]any {

	out := deployLogsEmpty(taskID, attemptNo, logDir, message)
	out["gaps"] = deployPodGaps(tfs, logsDir, targetPod, snap)
	if snap == nil {
		return out
	}
	if len(pods) > 0 {
		out["pods"] = deployLogPods(tfs, pods, logsDir)
	}
	if accessErr := snap.accessError(); accessErr != "" {
		out["collector_error"] = accessErr
	}
	return out
}

// expectedDeployPods 是归档的 deploy-state.json 里记录的 Pod 名（runner 写的权威拓扑，
// 与 /deploy 的 pods[] 同源）：采集器还没跟上时，用它判断一个 Pod 是否属于该部署。
func (s *Server) expectedDeployPods(ctx context.Context, taskID string, attemptNo int) []string {
	state, _ := readDeployStateSnapshot(s.cfg.StorageRoot, taskID, s.deployStateCandidates(ctx, taskID, attemptNo))
	return deployStatePodNames(state)
}

// deployPodsReserved 是平台/runner 自身占用的日志文件名（不是 Pod 日志）：
// runner 的 logs/deploy.log 与平台采集的 logs/stdout.log 曾被误判成 Pod（issue #190）。
var deployPodsReserved = map[string]bool{"deploy": true, "stdout": true, "stderr": true}

// listDeployPods 列出该部署已有 Pod 日志的 Pod 名。
//
// 权威来源是 collector 写的 pods.json（logcollect，§7.2）；没有 pods.json 时退回文件名
// 归并（历史目录 / collector 未启用），并排除平台保留名 deploy/stdout/stderr。
// Pod 名是 DNS-1123（不含点），所以 `<pod>.<container>.log` 去掉容器段即可归并。
func listDeployPods(tfs *taskfs.FS, logsDir string) []string {
	return listDeployPodsWith(logsDir, readDeployPodsSnapshot(tfs, logsDir))
}

func listDeployPodsWith(logsDir string, snap *deployPodsSnapshot) []string {
	if names := snap.podNames(); len(names) > 0 {
		return names
	}
	entries, err := os.ReadDir(logsDir)
	if err != nil {
		return nil
	}
	seen := map[string]bool{}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".log") {
			continue
		}
		name := strings.TrimSuffix(e.Name(), ".log")
		// 滚档段（<pod>.N.log / <pod>.<container>.N.log）归并回 pod 名。
		if i := strings.LastIndexByte(name, '.'); i > 0 && isSegmentSuffix(name[i+1:]) {
			name = name[:i]
		}
		// 多容器文件（<pod>.<container>.log）：Pod 名不含点，去掉容器段。
		if i := strings.LastIndexByte(name, '.'); i > 0 {
			name = name[:i]
		}
		if deployPodsReserved[name] {
			continue
		}
		seen[name] = true
	}
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// ---- 采集器快照 pods.json（logcollect，execution §7.2）--------------------------------
//
// 读取端只取诊断与拓扑需要的字段。采集器在开流失败时把错误写进快照：
//   - access_error：命名空间级问题（argusd 的 ServiceAccount 没有 pods/log get 权限）；
//   - containers[].log_error / log_error_since：该容器的日志流打不开，以及从何时起。
// 没有这两项 = 采集器没有在失败（文件没落盘只可能是还没解析到部署 / 容器还没输出）。

type deployPodsSnapshot struct {
	namespace   string
	accessErr   string
	generatedAt string
	pods        map[string]*deployPodSnap
}

type deployPodSnap struct {
	name           string
	role           string
	node           string
	phase          string
	waitingReason  string
	waitingMessage string
	ready          bool
	restarts       int
	startedAt      string
	lastSeenAt     string
	containers     []deployContainerSnap
	segments       []deploySegmentSnap
}

// deploySegmentSnap 是 pods.json 里的一段区间事实（segmentInfo 的读取端子集）。
type deploySegmentSnap struct {
	container string
	start     string
	end       string
	restarts  int
	truncated bool
}

type deployContainerSnap struct {
	name           string // 采集器看到的容器名（单容器 Pod 的日志流对应默认容器 ""）
	restarts       int
	lastExit       string
	ready          bool
	state          string
	waitingReason  string
	waitingMessage string
	logError       string
	logErrorSince  string
}

func (s *deployPodsSnapshot) podNames() []string {
	if s == nil {
		return nil
	}
	out := make([]string, 0, len(s.pods))
	for name := range s.pods {
		out = append(out, name)
	}
	sort.Strings(out)
	return out
}

func (s *deployPodsSnapshot) accessError() string {
	if s == nil {
		return ""
	}
	return s.accessErr
}

// containerNames 是该 Pod 日志流的容器名清单（与落盘文件的约定一致）：单容器 Pod 只有
// 默认容器 ""（文件 <pod>.log），多容器 Pod 逐容器具名（<pod>.<container>.log）。
// 快照里没有这个 Pod 时返回 nil。
func (s *deployPodsSnapshot) containerNames(pod string) []string {
	p := s.pod(pod)
	if p == nil {
		return nil
	}
	if len(p.containers) <= 1 {
		return []string{""}
	}
	out := make([]string, 0, len(p.containers))
	for _, c := range p.containers {
		out = append(out, c.name)
	}
	return out
}

func (s *deployPodsSnapshot) pod(pod string) *deployPodSnap {
	if s == nil {
		return nil
	}
	return s.pods[pod]
}

// container 取该 Pod 上对应日志流的容器诊断；streamName 为空 = 默认容器。
func (p *deployPodSnap) container(streamName string) *deployContainerSnap {
	if p == nil {
		return nil
	}
	if len(p.containers) == 1 {
		if streamName == "" || streamName == p.containers[0].name {
			return &p.containers[0]
		}
		return nil
	}
	for i := range p.containers {
		if p.containers[i].name == streamName {
			return &p.containers[i]
		}
	}
	return nil
}

// readDeployPodsSnapshot 读采集器的 pods.json；没写过 / 解析失败返回 nil。
func readDeployPodsSnapshot(tfs *taskfs.FS, logsDir string) *deployPodsSnapshot {
	raw, err := tfs.ReadFile(filepath.Join(logsDir, "pods.json"))
	if err != nil || len(raw) == 0 {
		return nil
	}
	var doc struct {
		GeneratedAt string `json:"generated_at"`
		Namespace   string `json:"namespace"`
		AccessError string `json:"access_error"`
		Pods        []struct {
			Name           string `json:"name"`
			Role           string `json:"role"`
			Node           string `json:"node"`
			Phase          string `json:"phase"`
			WaitingReason  string `json:"waiting_reason"`
			WaitingMessage string `json:"waiting_message"`
			Ready          bool   `json:"ready"`
			Restarts       int    `json:"restarts"`
			StartedAt      string `json:"started_at"`
			LastSeenAt     string `json:"last_seen_at"`
			Containers     []struct {
				Name           string `json:"name"`
				Restarts       int    `json:"restarts"`
				LastExit       string `json:"last_exit"`
				Ready          bool   `json:"ready"`
				State          string `json:"state"`
				WaitingReason  string `json:"waiting_reason"`
				WaitingMessage string `json:"waiting_message"`
				LogError       string `json:"log_error"`
				LogErrorSince  string `json:"log_error_since"`
			} `json:"containers"`
			Segments []struct {
				Container string `json:"container"`
				Start     string `json:"start"`
				End       string `json:"end"`
				Restarts  int    `json:"restarts"`
				Truncated bool   `json:"truncated"`
			} `json:"segments"`
		} `json:"pods"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return nil
	}
	snap := &deployPodsSnapshot{namespace: doc.Namespace, accessErr: doc.AccessError, generatedAt: doc.GeneratedAt, pods: map[string]*deployPodSnap{}}
	for _, p := range doc.Pods {
		if p.Name == "" {
			continue
		}
		e := &deployPodSnap{name: p.Name, role: p.Role, node: p.Node, phase: p.Phase,
			waitingReason: p.WaitingReason, waitingMessage: p.WaitingMessage,
			ready: p.Ready, restarts: p.Restarts,
			startedAt: p.StartedAt, lastSeenAt: p.LastSeenAt}
		for _, c := range p.Containers {
			e.containers = append(e.containers, deployContainerSnap{name: c.Name, restarts: c.Restarts, lastExit: c.LastExit,
				ready: c.Ready, state: c.State, waitingReason: c.WaitingReason, waitingMessage: c.WaitingMessage,
				logError: c.LogError, logErrorSince: c.LogErrorSince})
		}
		for _, s := range p.Segments {
			e.segments = append(e.segments, deploySegmentSnap{container: s.Container, start: s.Start, end: s.End,
				restarts: s.Restarts, truncated: s.Truncated})
		}
		snap.pods[p.Name] = e
	}
	return snap
}

// isSegmentSuffix 报告是不是滚档的数字段（"1"、"2"…）。
func isSegmentSuffix(s string) bool {
	if s == "" {
		return false
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

// podInList 报告 pod 是否在当前 Pod 列表里。
func podInList(pods []string, pod string) bool {
	for _, p := range pods {
		if p == pod {
			return true
		}
	}
	return false
}

// deployLogStream 是一个 (Pod, container) 的日志流。container 为空 = 默认容器
// （单容器 Pod 落盘为 <pod>.log；entries[].container 对它同样用空串）。
type deployLogStream struct {
	container string
	files     []string // 时间正序：滚段降序在前、活动段最后
}

// deployPodStreams 列出该 Pod 在日志目录里已有的日志流（默认容器在前，其余按容器名排序）。
//
// 文件命名与采集器（logcollect.follower）互为约定：
//   - 默认容器：<pod>.log，滚段 <pod>.N.log（N 越大越老）；
//   - 多容器 Pod：<pod>.<container>.log，滚段 <pod>.<container>.N.log。
//
// Pod 名是 DNS-1123（不含点），所以"去掉 .log、去掉数字滚段位之后，紧跟 Pod 名的第一个点"
// 之后就是容器名。
func deployPodStreams(logsDir, pod string) []deployLogStream {
	entries, err := os.ReadDir(logsDir)
	if err != nil {
		return nil
	}
	rolled := map[string][]int{} // container → 已存在的滚段编号
	live := map[string]bool{}    // 有活动段的 container
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".log") {
			continue
		}
		name := strings.TrimSuffix(e.Name(), ".log")
		if i := strings.LastIndexByte(name, '.'); i > 0 && isSegmentSuffix(name[i+1:]) {
			if container, ok := deployStreamContainer(pod, name[:i]); ok {
				if n, _ := strconv.Atoi(name[i+1:]); n >= 1 && n <= 99 {
					rolled[container] = append(rolled[container], n)
				}
			}
			continue
		}
		if container, ok := deployStreamContainer(pod, name); ok {
			live[container] = true
		}
	}
	names := make([]string, 0, len(rolled)+len(live))
	for container := range live {
		names = append(names, container)
	}
	for container := range rolled {
		if !live[container] {
			names = append(names, container)
		}
	}
	sort.Strings(names)
	streams := make([]deployLogStream, 0, len(names))
	for _, container := range names {
		stream := deployLogStream{container: container}
		base := pod
		if container != "" {
			base = pod + "." + container
		}
		nums := append([]int(nil), rolled[container]...)
		sort.Sort(sort.Reverse(sort.IntSlice(nums)))
		for _, n := range nums {
			stream.files = append(stream.files, filepath.Join(logsDir, base+"."+strconv.Itoa(n)+".log"))
		}
		if live[container] {
			stream.files = append(stream.files, filepath.Join(logsDir, base+".log"))
		}
		if len(stream.files) > 0 {
			streams = append(streams, stream)
		}
	}
	return streams
}

// deployStreamContainer 报告日志文件名（不含 .log 与滚段位）属于该 Pod 的哪个容器；
// ok=false 表示不是这个 Pod 的文件。
func deployStreamContainer(pod, name string) (string, bool) {
	if name == pod {
		return "", true
	}
	if container, ok := strings.CutPrefix(name, pod+"."); ok && container != "" && !strings.Contains(container, ".") {
		return container, true
	}
	return "", false
}

// pickDeployLogStream 选出要读的流：container 为空取第一条（默认容器优先）；否则精确匹配，
// 该 Pod 没有这条流时返回 nil。
func pickDeployLogStream(logsDir, pod, container string) *deployLogStream {
	streams := deployPodStreams(logsDir, pod)
	if container == "" {
		if len(streams) > 0 {
			return &streams[0]
		}
		return nil
	}
	for i := range streams {
		if streams[i].container == container {
			return &streams[i]
		}
	}
	return nil
}

// deployContainerNames 列出该 Pod 已有日志流的容器名（空串 = 默认容器）。
func deployContainerNames(logsDir, pod string) []string {
	streams := deployPodStreams(logsDir, pod)
	out := make([]string, 0, len(streams))
	for i := range streams {
		out = append(out, streams[i].container)
	}
	return out
}

// deployPodLogSegments 返回该 Pod 默认容器的日志分段文件（当前段在前：*.N.log 降序 + <pod>.log）。
func deployPodLogSegments(logsDir, pod string) []string {
	for _, st := range deployPodStreams(logsDir, pod) {
		if st.container == "" {
			return st.files
		}
	}
	return nil
}

// deployLogPods 投影 Pod 页签数据（openapi DeployLogPod）。
// ready/restarts 取 collector 的 pods.json 快照（有则准，无则零值）。
// containers 是该 Pod 的容器日志流：有落盘文件的在前（size_bytes 为落盘字节数，默认容器在前、
// 其余按名称排序）；采集器已发现但还没落盘的容器也列出（size_bytes=0，可带 log_error）——
// 前端据此给出容器页签与文件名，不按 Pod 角色猜容器名（曾把单容器 Pod 显示成不存在的
// `<pod>.main.log`）。
func deployLogPods(tfs *taskfs.FS, pods []string, logsDir string) []map[string]any {
	facts := deployPodFacts(tfs, logsDir)
	type containerView struct {
		name           string
		size           int64
		logError       string
		logErrorSince  string
		ready          bool
		state          string
		waitingReason  string
		waitingMessage string
	}
	out := make([]map[string]any, 0, len(pods))
	for _, p := range pods {
		fct := facts[p]
		var views []containerView
		size := int64(0)
		for _, st := range deployPodStreams(logsDir, p) {
			csize := int64(0)
			for _, f := range st.files {
				if fi, err := tfs.Stat(f); err == nil && fi.Mode().IsRegular() {
					csize += fi.Size()
				}
			}
			size += csize
			v := containerView{name: st.container, size: csize}
			if cs := fct.container(st.container); cs != nil {
				v.logError, v.logErrorSince = cs.logError, cs.logErrorSince
				v.ready, v.state = cs.ready, cs.state
				v.waitingReason, v.waitingMessage = cs.waitingReason, cs.waitingMessage
			}
			views = append(views, v)
		}
		streamed := map[string]bool{}
		for _, v := range views {
			streamed[v.name] = true
		}
		for _, cs := range fct.unstreamedContainers(streamed) {
			views = append(views, containerView{
				name: cs.name, logError: cs.logError, logErrorSince: cs.logErrorSince,
				ready: cs.ready, state: cs.state,
				waitingReason: cs.waitingReason, waitingMessage: cs.waitingMessage,
			})
		}
		sort.SliceStable(views, func(i, j int) bool {
			if (views[i].name == "") != (views[j].name == "") {
				return views[i].name == ""
			}
			return views[i].name < views[j].name
		})
		containers := make([]map[string]any, 0, len(views))
		for _, v := range views {
			c := map[string]any{"name": v.name, "size_bytes": v.size}
			if v.ready {
				c["ready"] = true
			}
			if v.state != "" {
				c["state"] = v.state
			}
			if v.waitingReason != "" {
				c["waiting_reason"] = v.waitingReason
			}
			if v.waitingMessage != "" {
				c["waiting_message"] = v.waitingMessage
			}
			if v.logError != "" {
				c["log_error"] = v.logError
				if v.logErrorSince != "" {
					c["log_error_since"] = v.logErrorSince
				}
			}
			containers = append(containers, c)
		}
		var ready bool
		var restarts int
		if fct != nil {
			ready, restarts = fct.ready, fct.restarts
		}
		podView := map[string]any{
			"name": p, "ready": ready, "restarts": restarts,
			"size_bytes": size,
			"containers": containers,
		}
		if fct != nil {
			if fct.phase != "" {
				podView["phase"] = fct.phase
			}
			if fct.waitingReason != "" {
				podView["waiting_reason"] = fct.waitingReason
			}
			if fct.waitingMessage != "" {
				podView["waiting_message"] = fct.waitingMessage
			}
			if fct.startedAt != "" {
				podView["started_at"] = fct.startedAt
			}
			if fct.lastSeenAt != "" {
				podView["last_seen_at"] = fct.lastSeenAt
			}
		}
		out = append(out, podView)
	}
	return out
}

// unstreamedContainers 是快照里有、但 streamed（已有落盘文件的日志流）里还没有的容器，
// name 已换成日志流的容器名（单容器 Pod = 默认容器 ""）。
func (p *deployPodSnap) unstreamedContainers(streamed map[string]bool) []deployContainerSnap {
	if p == nil {
		return nil
	}
	var out []deployContainerSnap
	for _, c := range p.containers {
		name := c.name
		if len(p.containers) == 1 {
			name = ""
		}
		if !streamed[name] {
			c.name = name
			out = append(out, c)
		}
	}
	return out
}

// streamErrors 是该 Pod 各容器日志流的打开失败（去重），格式"自 <时间> 起：<错误>"。
func (p *deployPodSnap) streamErrors() []string {
	if p == nil {
		return nil
	}
	var out []string
	seen := map[string]bool{}
	for _, c := range p.containers {
		if c.logError == "" || seen[c.logError] {
			continue
		}
		seen[c.logError] = true
		if c.logErrorSince != "" {
			out = append(out, "自 "+c.logErrorSince+" 起："+c.logError)
		} else {
			out = append(out, c.logError)
		}
	}
	return out
}

// collectorDisabled：argusd 没有配置存储根时编排层不构造采集器（orchestrator.New），不会有人写 Pod 日志。
func (s *Server) collectorDisabled() bool { return s.cfg == nil || s.cfg.StorageRoot == "" }

// deployNotCollectedMessage 解释"Pod 已知但拿不到日志内容"。用户主文案只说人话，
// 一行内说清原因/下一步；原始权限错误与容器开流错误留在 collector_error / pods[].containers[].log_error：
//   - 采集器未启用（没配存储根）；
//   - 命名空间级没有读取 Pod 日志的权限（access_error；它同时会让每个容器的开流失败，
//     所以排在容器错误之前——权限是可修复的原因，容器的 forbidden 只是它的表现）；
//   - 该 Pod 的日志流打不开（快照记了每个容器的 log_error）；
//   - Task 已结束、采集已停止：这段日志无法补采；
//   - 其余：采集器还没跟上，落盘后自动显示。
func (s *Server) deployNotCollectedMessage(pod string, snap *deployPodsSnapshot, taskEnded bool) string {
	if s.collectorDisabled() {
		return "未启用日志采集。"
	}
	if accessErr := snap.accessError(); accessErr != "" {
		return "没有读取服务 Pod 日志的权限，请联系管理员授权 pods/log。"
	}
	if errs := snap.pod(pod).streamErrors(); len(errs) > 0 {
		return "暂时打不开这个 Pod 的日志流，稍后再试。"
	}
	if taskEnded {
		return "任务结束前没有采集到日志，无法补采。"
	}
	return "Pod 日志还没出现，稍后会自动显示。"
}

// deployLogsEmptyMessage 区分三种"没有 Pod 日志"，说明断在哪一环：
//   - 归档 deploy-state 已就绪且不创建集群 Pod（phase=ready / pod_count=0，如 mock-deploy）：
//     没有 Deploy Pod 日志（不是排队）；
//   - 其他已归档状态（blocked / queued / deploying 等）：按实际 phase/reason 说明；
//   - 采集器已解析部署（写出了 pods.json）但没匹配到 Pod：服务还没起来，或 label_selector 没命中；
//   - runner 的 deploy-state.json 已记录 Pod，但日志目录里还没有任何 <pod>.log：采集器没跟上
//     （未启用、刚启动、或还没解析到部署）；
//   - 连 Pod 快照都还没有：部署排队中，或 Pod 已回收。
func (s *Server) deployLogsEmptyMessage(ctx context.Context, taskID string, attemptNo int, logsDir string,
	snap *deployPodsSnapshot) string {

	root := ""
	if s.cfg != nil {
		root = s.cfg.StorageRoot
	}
	state, found := readDeployStateSnapshot(root, taskID, s.deployStateCandidates(ctx, taskID, attemptNo))
	if msg := deployStateLogsEmptyMessage(state, found); msg != "" {
		return msg
	}
	if s.collectorDisabled() {
		return "未启用日志采集。"
	}
	if snap != nil {
		if accessErr := snap.accessError(); accessErr != "" {
			return "没有读取服务 Pod 日志的权限，请联系管理员授权 pods/log。"
		}
		return "采集器还没找到服务 Pod，稍后会自动刷新。"
	}
	if names := deployStatePodNames(state); len(names) > 0 {
		return "日志还没开始采集，稍后会自动刷新。"
	}
	return "当前没有可读取的部署 Pod。"
}

// deployPodFacts 读 pods.json 的 name → {ready, restarts, containers}（读不到时空表）。
func deployPodFacts(tfs *taskfs.FS, logsDir string) map[string]*deployPodSnap {
	if snap := readDeployPodsSnapshot(tfs, logsDir); snap != nil {
		return snap.pods
	}
	return map[string]*deployPodSnap{}
}

// linesFromOffset 从分段拼接流读 offset 起的 limit 行。
func linesFromOffset(tfs *taskfs.FS, files []string, offset, limit int) []string {
	lines := readAllLines(tfs, files)
	if offset >= len(lines) {
		return []string{}
	}
	end := offset + limit
	if end > len(lines) {
		end = len(lines)
	}
	return lines[offset:end]
}

// deployWindowStart 计算 full 窗口实际起点：offset 是客户端已消费到的行号，
// overlap>0 时回退若干已消费行重取（用于 CR 原地改写的尾行刷新），限制为 0..10。
func deployWindowStart(offset, overlap int) int {
	if offset < 0 {
		offset = 0
	}
	if overlap <= 0 {
		return offset
	}
	if overlap > 10 {
		overlap = 10
	}
	if overlap > offset {
		return 0
	}
	return offset - overlap
}

// tailLinesOf 取末尾 N 行。
func tailLinesOf(tfs *taskfs.FS, files []string, n int) []string {
	lines := readAllLines(tfs, files)
	if n >= len(lines) {
		return lines
	}
	return lines[len(lines)-n:]
}

// countLines 统计分段拼接流的总行数。
func countLines(tfs *taskfs.FS, files []string) int { return len(readAllLines(tfs, files)) }

// readAllLines 把分段文件按顺序拼成行数组（部署日志按行分页，行号坐标系就是它）。
func readAllLines(tfs *taskfs.FS, files []string) []string {
	var out []string
	for _, f := range files {
		data, err := tfs.ReadFile(f)
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(data), "\n") {
			if line == "" && len(out) > 0 && out[len(out)-1] == "" {
				continue
			}
			out = append(out, line)
		}
	}
	return out
}

var _ = json.Marshal
