package api

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
	"github.com/ucm-system/testplane/server/internal/taskfs"
)

// 部署端点族（03 §4.4 / D-70）：平台不直连 Genet——部署由内置 service-deploy runner
// 执行，状态经 deploy-state.json 副本承载。本端点读 tasks.deploy（增量合并列）与
// deploy-state.json 归档副本，phase ∈ queued|accepted|deploying|ready|blocked；
// queue 含全局水位与任务级队列状态；queue.position 在 Genet 未提供位次（旧后端/未排队）时
// 为 null，新接口 queuePosition>0 时原样返回。外接模式（无部署）返回 deploy:null、pods:[]。
// 归档副本的位置以 task_attempts.deploy_state_ref 为准（可读布局在 Task 根目录，
// 旧 attempt 在 attempts/<n>/，artifactpath.DeployStateRef）。

// handleTaskDeploy 是 GET /api/v1/tasks/{task_id}/deploy（openapi DeploySnapshot）。
func (s *Server) handleTaskDeploy(w http.ResponseWriter, r *http.Request) {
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
	attemptNo := task.CurrentAttempt
	if attemptNo < 1 {
		attemptNo = 1
	}

	resp := map[string]any{
		"task_id": taskID,
		"deploy":  nil,
		"pods":    []any{},
	}
	// 与 /deploy/logs 同口径：只有配置了部署且该 attempt 真有 role=deploy 执行记录，
	// 才算部署模式；task.Deploy 为空或没有 deploy runner 都是 service 外接模式（无部署）。
	hasDeploy := len(task.Deploy) > 0
	var deployRow *store.RunnerRun
	if hasDeploy {
		if runs, rerr := s.st.RunnerRuns.ListByAttempt(ctx, nil, taskID, attemptNo); rerr == nil {
			hasDeploy = false
			for i := range runs {
				if runs[i].Role == domain.RoleDeploy {
					hasDeploy = true
					deployRow = &runs[i]
					break
				}
			}
		}
	}
	if hasDeploy && len(task.Deploy) > 0 {
		resp["deploy"] = json.RawMessage(task.Deploy)
	}
	// Pod 拓扑来自归档副本 deploy-state.json 的 pods[]（service-deploy 周期改写，
	// 平台按 attempt 归档，C-5.3.2）。盘上没有就明确说明原因，不静默返回空数组。
	state, found := readDeployStateSnapshot(s.cfg.StorageRoot, taskID, s.deployStateCandidates(ctx, taskID, attemptNo))
	pods := state.Pods
	// issue #368：deploy-state 是 runner 周期刷新的旧快照，采集器的 pods.json 才是最新 Pod
	// 事实（restarts / ready / containers）。读取时以采集器快照合并同名 Pod，并补上采集器
	// 已发现但 deploy-state 还没刷新的 Pod——/deploy 与 /deploy/logs 的口径保持一致。
	if hasDeploy && deployRow != nil {
		logsDir := filepath.Join(s.runnerDirForRun(deployRow), "logs")
		if tfs, err := s.taskFS(taskID); err == nil {
			pods = deployPodsWithCollector(tfs, pods, logsDir)
			_ = tfs.Close()
		}
	}
	switch {
	case hasDeploy && len(pods) > 0:
		resp["pods"] = pods
	default:
		// 外接模式 / 已就绪且不创建 Pod（pod_count=0）/ 尚未写入 / blocked 等按实际状态说明。
		resp["pods_message"] = deploySnapshotPodsMessage(hasDeploy, state, found)
	}
	if found && state.GeneratedAt != nil {
		resp["pods_generated_at"] = state.GeneratedAt
	}
	resp["deploy_timeout_seconds"] = int(s.cfg.DeployTimeout.Seconds())
	writeJSON(w, http.StatusOK, resp)
}

// deployPodsWithCollector 把采集器 pods.json 的最新事实合并进 /deploy 的 pods[]。
//
//   - deploy-state 的 Pod 项保留角色/类型/其它字段与顺序；同名 Pod 的 ready、restarts、
//     containers、size_bytes（以及采集器给出的 started_at/last_seen_at/node）以采集器为准；
//   - 采集器已发现、但 deploy-state 还没刷新的 Pod 补在末尾（按名字排序），连同采集器
//     给出的 role/node/namespace 一起输出；
//   - 采集器没有快照（未启用 / 还没写出）时原样返回 deploy-state 的 pods[]。
//
// 返回的 containers 与 /deploy/logs 的 pods[].containers 是同一投影（deployLogPods）。
func deployPodsWithCollector(tfs *taskfs.FS, statePods []any, logsDir string) []any {
	snap := readDeployPodsSnapshot(tfs, logsDir)
	if snap == nil {
		return statePods
	}
	names := snap.podNames()
	views := deployLogPods(tfs, names, logsDir)
	viewByName := make(map[string]map[string]any, len(views))
	for _, v := range views {
		if n, _ := v["name"].(string); n != "" {
			viewByName[n] = v
		}
	}
	out := make([]any, 0, len(statePods)+len(names))
	seen := make(map[string]bool, len(statePods))
	for _, item := range statePods {
		m, ok := item.(map[string]any)
		if !ok {
			out = append(out, item)
			continue
		}
		name, _ := m["name"].(string)
		if name == "" {
			out = append(out, m)
			continue
		}
		seen[name] = true
		p := snap.pod(name)
		v := viewByName[name]
		if p == nil || v == nil {
			out = append(out, m)
			continue
		}
		merged := make(map[string]any, len(m)+6)
		for k, val := range m {
			merged[k] = val
		}
		for _, k := range []string{"ready", "restarts", "containers", "size_bytes", "started_at", "last_seen_at"} {
			if val, exists := v[k]; exists {
				merged[k] = val
			}
		}
		// #373：采集器是活集群的 Pod 阶段事实来源（phase / 容器 waiting reason）。
		// 只有新采集器快照带 phase 时才接管这三个字段（旧快照没有 phase，不能拿空值
		// 冲掉 runner 写的 deploy-state.phase）；接管时 waiting_* 以采集器为准，
		// 容器已不再 waiting 就清掉旧值，避免页面停在过期的「拉镜像」。
		if phase, _ := v["phase"].(string); phase != "" {
			merged["phase"] = phase
			for _, k := range []string{"waiting_reason", "waiting_message"} {
				if val, exists := v[k]; exists {
					merged[k] = val
				} else {
					delete(merged, k)
				}
			}
		}
		if p.node != "" {
			merged["node"] = p.node
		}
		out = append(out, merged)
	}
	// 采集器发现但 deploy-state 尚未刷新的 Pod：补在末尾，保证页签/拓扑不会漏掉它们。
	for _, name := range names {
		if seen[name] {
			continue
		}
		v := viewByName[name]
		if v == nil {
			continue
		}
		merged := make(map[string]any, len(v)+4)
		for k, val := range v {
			merged[k] = val
		}
		if p := snap.pod(name); p != nil {
			if p.role != "" {
				merged["role"] = p.role
			}
			if p.node != "" {
				merged["node"] = p.node
			}
		}
		if snap.namespace != "" {
			merged["namespace"] = snap.namespace
		}
		out = append(out, merged)
	}
	return out
}

// deployStateCandidates 给出归档副本的候选位置（相对 Task 目录，先到先得）：
// 落库的 task_attempts.deploy_state_ref 优先，其后是两个约定位置——兼容"文件已归档
// 但引用还没落库"的瞬间，以及没有引用的旧记录。
func (s *Server) deployStateCandidates(ctx context.Context, taskID string, attemptNo int) []string {
	var out []string
	if s != nil && s.st != nil && s.st.Attempts != nil {
		if att, err := s.st.Attempts.Get(ctx, nil, taskID, attemptNo); err == nil && att.DeployStateRef != nil {
			if ref := strings.TrimSpace(*att.DeployStateRef); ref != "" {
				out = append(out, ref)
			}
		}
	}
	if attemptNo == 1 {
		out = append(out, artifactpath.DeployStateRef(attemptNo, "deploy")) // 可读布局：Task 根目录
	}
	out = append(out, artifactpath.DeployStateRef(attemptNo, "")) // 旧 attempt：attempts/<n>/
	return out
}

// deployStateSnapshot 是 deploy-state.json 归档副本里平台关心的字段：
// phase/pod_count 用于区分"部署已就绪/不创建集群 Pod"与"确实尚未产出 Pod"，
// pods[] 仍原样透传（结构由 runner 契约定义）。
type deployStateSnapshot struct {
	Pods        []any
	Phase       string
	Reason      string
	PodCount    *int64
	GeneratedAt *time.Time
}

// readDeployStateSnapshot 依次尝试候选位置读取归档副本（结构由 runner 契约定义，
// 平台只透传）。解析失败 / 缺失返回 found=false（UI 提示"尚未产生"，不判部署失败）。
//
// 位置以候选为准而不是在这里另拼一份：归档端改了落点而读取端没跟上时，盘上明明有
// pods[]，接口却恒返回空。候选只接受 Task 目录内的相对路径，且经 taskfs 读取
// （归档副本由 runner 写入，不能跟随它植入的 symlink 读到 Task 目录之外）。
func readDeployStateSnapshot(root, taskID string, candidates []string) (deployStateSnapshot, bool) {
	tfs, err := taskfs.Open(root, taskID)
	if err != nil {
		return deployStateSnapshot{}, false
	}
	defer func() { _ = tfs.Close() }()
	seen := map[string]bool{}
	for _, ref := range candidates {
		if ref == "" || seen[ref] {
			continue
		}
		seen[ref] = true
		if _, err := taskfs.ValidateRel(ref); err != nil {
			continue
		}
		raw, err := tfs.ReadFile(ref)
		if err != nil || len(raw) == 0 {
			continue // 尚未归档 / 该位置没有文件 / 不是普通文件：试下一个
		}
		var doc struct {
			Pods        []any      `json:"pods"`
			Phase       string     `json:"phase"`
			Reason      string     `json:"reason"`
			PodCount    *int64     `json:"pod_count"`
			GeneratedAt *time.Time `json:"generated_at"`
			UpdatedAt   *time.Time `json:"updated_at"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			continue
		}
		if doc.Pods == nil {
			doc.Pods = []any{}
		}
		at := doc.GeneratedAt
		if at == nil {
			at = doc.UpdatedAt
		}
		if at != nil {
			u := at.UTC()
			at = &u
		}
		return deployStateSnapshot{
			Pods:        doc.Pods,
			Phase:       doc.Phase,
			Reason:      doc.Reason,
			PodCount:    doc.PodCount,
			GeneratedAt: at,
		}, true
	}
	return deployStateSnapshot{}, false
}

// readDeployStatePods 是只读 pods[]/时间的兼容入口（既有调用与测试）。
func readDeployStatePods(root, taskID string, candidates []string) ([]any, *time.Time, bool) {
	state, found := readDeployStateSnapshot(root, taskID, candidates)
	return state.Pods, state.GeneratedAt, found
}

// deployStateHasNoClusterPods 报告归档快照是否明确说明该部署没有集群 Pod：
//   - pod_count=0（如 mock-deploy：部署已就绪但不创建集群 Pod）；
//   - phase=ready 且快照没有 pod_count 与 pods[]（已就绪、无 Pod 可列）。
func deployStateHasNoClusterPods(state deployStateSnapshot, found bool) bool {
	if !found {
		return false
	}
	if state.PodCount != nil && *state.PodCount == 0 {
		return true
	}
	return state.Phase == "ready" && state.PodCount == nil && len(state.Pods) == 0
}

func deployStatePhaseLabel(state deployStateSnapshot) string {
	if p := strings.TrimSpace(state.Phase); p != "" {
		return p
	}
	return "unknown"
}

func deployStateReasonSuffix(state deployStateSnapshot) string {
	if r := strings.TrimSpace(state.Reason); r != "" {
		return "（reason: " + r + "）"
	}
	return ""
}

// deploySnapshotPodsMessage 是 /deploy 在 pods[] 为空时的 pods_message。
//
// 与 /deploy/logs 共用同一套状态判断（issue #358）：
//   - service 外接模式（task.Deploy 为空 / 没有 deploy runner）绝不提示排队/尚未创建；
//   - phase=ready 或 pod_count=0（如 mock-deploy）明确"已就绪/不创建集群 Pod"，不提示排队；
//   - 归档副本确实不存在且未就绪时才提示尚未写入/排队；
//   - blocked 等其他 phase 按实际状态说明。
func deploySnapshotPodsMessage(hasDeploy bool, state deployStateSnapshot, found bool) string {
	if !hasDeploy {
		return "外接模式，没有部署 Pod。"
	}
	if !found {
		return "部署信息还没写入，稍后会自动刷新。"
	}
	if state.Phase == "blocked" {
		msg := "部署未完成，没有 Pod 快照。"
		if state.PodCount != nil && *state.PodCount == 0 {
			msg += "该部署不创建集群 Pod。"
		}
		return msg
	}
	if deployStateHasNoClusterPods(state, true) {
		if state.Phase == "ready" {
			return "部署已就绪，不创建集群 Pod。"
		}
		return "该部署不创建集群 Pod。"
	}
	switch state.Phase {
	case "ready":
		return "部署已就绪，Pod 信息还没到。"
	case "queued", "accepted", "deploying":
		return "部署进行中，Pod 还没有创建。"
	default:
		if state.Phase != "" {
			return "部署还没有创建 Pod。"
		}
		return "部署还没有创建 Pod。"
	}
}

// deployStateLogsEmptyMessage 是 /deploy/logs 在 0 Pod 时来自归档状态的首层说明。
// 返回空串表示该状态不直接决定文案（交给采集器快照/预期 Pod 的细分支）。
func deployStateLogsEmptyMessage(state deployStateSnapshot, found bool) string {
	if !found {
		return ""
	}
	if state.Phase == "blocked" {
		msg := "部署未完成，没有 Pod 日志。"
		if state.PodCount != nil && *state.PodCount == 0 {
			msg += "该部署不创建集群 Pod。"
		}
		return msg
	}
	if deployStateHasNoClusterPods(state, true) {
		if state.Phase == "ready" {
			return "该部署不创建集群 Pod，没有 Pod 日志。"
		}
		return "该部署不创建集群 Pod，没有 Pod 日志。"
	}
	switch state.Phase {
	case "ready":
		return "" // 已就绪但快照里有 Pod 记录：交给采集器是否跟上的说明
	case "queued", "accepted", "deploying":
		return "部署进行中，还没有 Pod 日志。"
	default:
		if state.Phase != "" {
			return "部署还没有产生 Pod 日志。"
		}
		return ""
	}
}

// deployStatePodNames 从归档快照的 pods[] 提取 Pod 名。
func deployStatePodNames(state deployStateSnapshot) []string {
	names := []string{}
	for _, p := range state.Pods {
		if m, ok := p.(map[string]any); ok {
			if n, _ := m["name"].(string); n != "" {
				names = append(names, n)
			}
		}
	}
	return names
}
