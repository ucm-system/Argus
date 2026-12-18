// Package deploystate 解析、校验并投影内置 service-deploy runner 产出的
// deploy-state.json（design/impl/execution.md §9.3/§9.5；D-70）。
//
// v2 职责重划：平台**不再直连 Genet**——与 Genet 的全部交互（OpenAPI 调用、轮询、
// 卸载、判干净）都在内置 service-deploy / service-clean runner 内执行。本包只读
// runner 写在产物目录里的 deploy-state.json：
//
//   - Parse：词法/结构校验 + 白名单字段提取（未知字段放行，前向兼容）；
//   - ErrorKind：把 phase/failure 归类为 genet_call_failed | blocked | timeout，
//     供编排层映射 DEPLOY_FAILED / DEPLOY_BLOCKED（ARCHITECTURE §7.5 / 附录 D）；
//   - Project：投影成 domain.DeployDoc 摘要（store.RecordDeployState 的输入，
//     03-data-view §4.4 的 deploy-state 副本合成）。
//
// 归档（attempts/<n>/deploy-state.json 副本 + tasks.deploy jsonb 合并 +
// deploy.state_changed 事件）由 store 层提供（第一波已实现：store.RecordDeployState）；
// 本包不发任何 HTTP、不判 runner 失败——坏文件由调用方决定"下轮重读"
// （execution §9.5：坏文件不判 runner 失败）。
//
// 文件分工：
//   - deploystate.go —— 类型 + Parse + 校验 + 归类；
//   - project.go     —— domain.DeployDoc 投影；
//   - fixtures/      —— deploy-state 样例（phase 全谱 + 归类用例）。
package deploystate

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

// Phase 是 deploy-state.json 的五值枚举（D-46/D-47 沿用，载体变更为
// deploy-state.json；ARCHITECTURE §7.4/§9.1）。平台五值没有 deploy "failed"
// 子态——Genet 终态失败折叠为 blocked（D-47）。
const (
	PhaseQueued    = "queued"
	PhaseAccepted  = "accepted"
	PhaseDeploying = "deploying"
	PhaseReady     = "ready"
	PhaseBlocked   = "blocked"
)

// ErrorKind 是本包对失败 deploy-state 的稳定归类 token（不是附录 D 的错误码）。
// 对外错误码见 FailureCode。
const (
	// ErrorKindGenetCallFailed：service-deploy 调 Genet 失败（连接/5xx/鉴权/同名冲突）。
	// → DEPLOY_FAILED（不可重试，Task failed，ARCHITECTURE §7.5 平台侧失败）。
	ErrorKindGenetCallFailed = "genet_call_failed"
	// ErrorKindBlocked：Genet 受理但未就绪 / blocked（含 superseded 等折叠）。
	// → DEPLOY_BLOCKED（可重试，Task service_unavailable）。
	ErrorKindBlocked = "blocked"
	// ErrorKindTimeout：超过部署窗口（默认 72h，AG_DEPLOY_TIMEOUT）。
	// → DEPLOY_BLOCKED(detail.reason=timeout)（ARCHITECTURE §7.4）。
	ErrorKindTimeout = "timeout"
)

// releaseNamePattern 是 Genet 对 releaseName 的约束（D-44：arg- 前缀由 runner 派生，
// 这里只校验形态；`^[a-z][a-z0-9-]{0,52}$`）。
var releaseNamePattern = regexp.MustCompile(`^[a-z][a-z0-9-]{0,52}$`)

// identityUserLabelPattern 约束 identity.user_label（issue #310）：必须是脱敏后的
// K8s label value 形态（小写、无 ':'、≤63；domain.SanitizeLabelValue 的产物形态）。
var identityUserLabelPattern = regexp.MustCompile(`^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$`)

// envKeyPattern 约束 exports 的键形态（§5.12：词法级 KV，凭据禁止入 exports）。
var envKeyPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// PodRef 是 deploy-state.json `pods[]` 的一项：service-deploy 周期写入的 Pod 拓扑
// 快照（§9.2），是部署 Pod 日志采集与多 Pod 拓扑还原的依据（D-26）。
type PodRef struct {
	Name     string `json:"name"`
	Role     string `json:"role,omitempty"` // engine | router | ...
	Node     string `json:"node,omitempty"` // 已调度才有值（queued 阶段为空）
	Restarts int    `json:"restarts,omitempty"`
	Ready    bool   `json:"ready,omitempty"`
	// Phase 是 Genet release 返回的 Pod phase 原值（Pending / Running / …，#373）。
	// 旧 runner 不写；采集器的活集群快照（/deploy pods[].phase）优先于它。
	Phase string `json:"phase,omitempty"`
}

// QueueWatermark 是队列观测快照：全局水位计数（§9.1）加上 Genet 任务级队列项
// （GET /api/open/queue/services）。旧 Genet/旧 runner 只有水位、没有位次：
// Position 缺失时为 null；新接口给出 queuePosition 时透传真实位次。
type QueueWatermark struct {
	Phase          string           `json:"phase,omitempty"` // 任务项 phase（如 Inqueue/Running）；缺失回落全局 queue.state
	Pending        int              `json:"pending"`         // 全局水位计数
	Inqueue        int              `json:"inqueue"`
	Running        int              `json:"running"`
	Position       *int             `json:"position"`         // 本任务位次；旧平台无位次/未排队时为 null，不会伪造
	Status         string           `json:"status,omitempty"` // 本任务 queueStatus，小写（queued|blocked|running|completed|…）
	Name           string           `json:"name,omitempty"`   // 队列名：任务项 queueName 优先，其次全局 queueName/queue.name
	PoolType       string           `json:"pool_type,omitempty"`
	WaitingSeconds *int64           `json:"waiting_seconds,omitempty"` // 本任务已等待秒数（非负；缺失为 nil）
	TotalQueued    *int             `json:"total_queued,omitempty"`    // 队列排队总数（非负；缺失为 nil）
	BlockReason    string           `json:"block_reason,omitempty"`    // 调度器阻塞原因原文（单行化）
	PodGroupName   string           `json:"pod_group_name,omitempty"`
	Conditions     []QueueCondition `json:"conditions,omitempty"`  // PodGroup 条件（单行化，最多 16 条）
	ObservedAt     string           `json:"observed_at,omitempty"` // RFC3339 UTC 抓取时间
	Source         string           `json:"source,omitempty"`      // 来源标识：genet:/api/open/queue 或 genet:/api/open/queue+services
}

// QueueCondition 是任务级队列项 podGroupConditions 的一项（仅保留展示用字段）。
type QueueCondition struct {
	Type    string `json:"type"`
	Status  string `json:"status"`
	Reason  string `json:"reason"`
	Message string `json:"message"`
}

// 队列文本字段的长度上限（runner 侧同口径截断；异常超长/多行内容拒绝整份快照）。
const (
	maxQueueConditions       = 16
	maxQueuePhaseRunes       = 256
	maxQueueStatusRunes      = 64
	maxQueueNameRunes        = 256
	maxQueuePoolTypeRunes    = 64
	maxQueueBlockReasonRunes = 1024
	maxQueuePodGroupRunes    = 256
	maxQueueObservedRunes    = 256
	maxQueueSourceRunes      = 256
	maxQueueCondTypeRunes    = 64
	maxQueueCondReasonRunes  = 128
	maxQueueCondMsgRunes     = 512
)

// DeployFailure 是 service-deploy 失败时写进 deploy-state.json 的归类
// （§9.3 第 6 步）。Code 只有两个值（附录 D / D-47）：
// DEPLOY_FAILED（调 Genet 失败）与 DEPLOY_BLOCKED（blocked / 超窗）。
type DeployFailure struct {
	Code    string `json:"code"`              // DEPLOY_FAILED | DEPLOY_BLOCKED
	Reason  string `json:"reason,omitempty"`  // 兼容旧字段：genet_call_failed | blocked | timeout | superseded | uninstalling | uninstalled
	Message string `json:"message,omitempty"` // 面向提交者的中文可读结论（#360）；原始 Genet 文本在诊断日志/raw
	// ReasonCode 是细分机器原因（#360，前向兼容新增；旧 runner 不写）。
	ReasonCode string `json:"reason_code,omitempty"`
	// NextAction 是给提交者的下一步建议（中文可读，#360）。
	NextAction string `json:"next_action,omitempty"`
}

// Identity 是任务身份块（issue #310 审计，可选）：genet-deploy 把平台注入的身份 env
// 原样抄进 deploy-state.json，让集群侧事故（OOM / 异常 Pod，Pod 名前缀 = release_name）
// 能反查任务与提交者——Pod 到 Task 的映射因此自包含，不再依赖「用户自己报」或翻存储。
// 旧 runner 不写该块（Parse 放行 nil，前向兼容）；写了就校验形态。
type Identity struct {
	TaskID      string `json:"task_id"`                // AG_TASK_ID 原值（非空）
	Attempt     int    `json:"attempt,omitempty"`      // AG_ATTEMPT
	Runner      string `json:"runner,omitempty"`       // 产生该负载的 runner 名（genet-deploy）
	SubmittedBy string `json:"submitted_by,omitempty"` // 提交者原文（user:u1234567，审计用）
	UserLabel   string `json:"user_label"`             // 脱敏 K8s label value（打标签用，issue #310 诉求 2）
}

// DeployState 是 deploy-state.json 的解析结果（白名单字段；未知字段被 Parse
// 静默忽略以保证前向兼容——execution §9.5）。
type DeployState struct {
	// ReleaseName / Namespace 是定位键（namespace + releaseName，D-44）。
	ReleaseName string `json:"release_name"`
	Namespace   string `json:"namespace"`
	// GenetStatus 是 helm release.status 原值（pending-install / deployed / …）。
	// 原值保留：排障要能区分"Genet 说 deployed、平台说 deploying"（§9.5）。
	GenetStatus string `json:"genet_status"`
	// EndpointStatus 是 callInfo.endpoint.status 原值（pending | ready | blocked）。
	// ready 只代表地址可解析（D-45），可用性由 pre_check runner 判定。
	EndpointStatus string `json:"endpoint_status,omitempty"`
	// Phase 是五值枚举本体（queued|accepted|deploying|ready|blocked）。
	Phase string `json:"phase"`
	// Reason 是给人看的原因（PodGroup condition 原文 / 启发式判据）。
	Reason string `json:"reason,omitempty"`
	// WaitedSeconds 是部署排队/执行已等待时长（UI 展示用；位次见 Queue.Position）。
	WaitedSeconds int64 `json:"waited_seconds,omitempty"`
	// LabelSelector 是部署 Pod 的发现依据（部署 Pod 日志采集，E-7.2）。
	LabelSelector string `json:"label_selector,omitempty"`
	// Pods 是 Pod 拓扑快照（§9.2）。
	Pods []PodRef `json:"pods,omitempty"`
	// Queue 是队列观测：全局水位 + 可选任务级队列状态（见 QueueWatermark）。
	Queue *QueueWatermark `json:"queue,omitempty"`
	// QueueDoneAt 是 issue #394 的排队完成锚点：runner 实际观测到任务级队列项
	// queueStatus=running/completed 的时刻（RFC3339 UTC，可选，旧 runner 不写）。
	QueueDoneAt string `json:"queue_done_at,omitempty"`
	// Exports 是 ready 时 service-deploy 导出的四件套副本
	// （AG_SERVED_URL / AG_SERVED_MODEL_NAME / AG_MODEL_PATH / AG_DEPLOY_REF，§9.3 第 5 步）。
	// 注意：真正注入下游的通道是 exports.env 收割（D-71），这里只是状态副本。
	Exports map[string]string `json:"exports,omitempty"`
	// Identity 是任务身份块（可选，issue #310 审计；§9.3）。
	Identity *Identity `json:"identity,omitempty"`
	// ModelPath / ModelPathSource / ServedModelName 是模型路径解析的只读展示字段
	// （issue #315B：任何 phase 都写，失败时也能看到「当时解析成了什么」——Genet 侧没有
	// model path 字段（callInfo.model 只是 --served-model-name），只能平台自己回显）。
	// Source 枚举：spec_top_key（顶层 model_path 键，推荐写法）| script_body |
	// serve_first | mount_infer | 空=未解析到。
	ModelPath       string `json:"model_path,omitempty"`
	ModelPathSource string `json:"model_path_source,omitempty"`
	ServedModelName string `json:"served_model_name,omitempty"`
	// Failure 是失败归类（ready 时为 nil）。
	Failure *DeployFailure `json:"failure,omitempty"`
}

// Parse 解析并校验一份 deploy-state.json。
//
// 校验失败返回 error（坏文件**不判 runner 失败**：controller 下轮重读，§9.5）。
// 校验项：
//   - 必须是合法 JSON 对象；
//   - phase 必填且 ∈ 五值枚举（deploy-state.json 是唯一状态出口，§9.3）；
//   - release_name 非空时必须满足 Genet 形态（^[a-z][a-z0-9-]{0,52}$）；
//   - waited_seconds / pods[].restarts / queue 计数非负；
//   - queue 任务级字段：position 为 null 或正整数，waiting_seconds/total_queued 非负，
//     展示字符串单行且有长度上限，observed_at 为 RFC3339，conditions 不超过 16 条；
//   - exports 键必须是合法环境变量名且值不含换行（§5.12 词法约束）；
//   - identity 块（可选，issue #310 审计）写了就必须形态合格：task_id 非空、
//     user_label 是脱敏 K8s label value（小写、无 ':'、≤63）；
//   - model_path / model_path_source / served_model_name（issue #315B 展示字段）
//     值不含换行。
func Parse(b []byte) (*DeployState, error) {
	if len(strings.TrimSpace(string(b))) == 0 {
		return nil, errors.New("deploystate: deploy-state.json is empty")
	}
	var s DeployState
	if err := json.Unmarshal(b, &s); err != nil {
		return nil, fmt.Errorf("deploystate: decode deploy-state.json: %w", err)
	}
	if err := s.validate(); err != nil {
		return nil, err
	}
	return &s, nil
}

func (s *DeployState) validate() error {
	switch s.Phase {
	case PhaseQueued, PhaseAccepted, PhaseDeploying, PhaseReady, PhaseBlocked:
	default:
		return fmt.Errorf("deploystate: phase %q not in {queued,accepted,deploying,ready,blocked}", s.Phase)
	}
	if s.ReleaseName != "" && !releaseNamePattern.MatchString(s.ReleaseName) {
		return fmt.Errorf("deploystate: release_name %q does not match ^[a-z][a-z0-9-]{0,52}$", s.ReleaseName)
	}
	if s.WaitedSeconds < 0 {
		return fmt.Errorf("deploystate: waited_seconds %d is negative", s.WaitedSeconds)
	}
	for i, p := range s.Pods {
		if strings.TrimSpace(p.Name) == "" {
			return fmt.Errorf("deploystate: pods[%d].name is empty", i)
		}
		if p.Restarts < 0 {
			return fmt.Errorf("deploystate: pods[%d].restarts is negative", i)
		}
		if strings.ContainsAny(p.Phase, "\r\n") || len([]rune(p.Phase)) > 32 {
			return fmt.Errorf("deploystate: pods[%d].phase malformed", i)
		}
	}
	if q := s.Queue; q != nil {
		if q.Pending < 0 || q.Inqueue < 0 || q.Running < 0 {
			return fmt.Errorf("deploystate: queue counts must be >= 0 (pending=%d inqueue=%d running=%d)",
				q.Pending, q.Inqueue, q.Running)
		}
		if q.Position != nil && *q.Position <= 0 {
			return fmt.Errorf("deploystate: queue.position must be > 0 when present (got %d; omitted/0 = no position)", *q.Position)
		}
		if q.WaitingSeconds != nil && *q.WaitingSeconds < 0 {
			return fmt.Errorf("deploystate: queue.waiting_seconds must be >= 0 (got %d)", *q.WaitingSeconds)
		}
		if q.TotalQueued != nil && *q.TotalQueued < 0 {
			return fmt.Errorf("deploystate: queue.total_queued must be >= 0 (got %d)", *q.TotalQueued)
		}
		queueStrings := []struct {
			name string
			val  string
			max  int
		}{
			{"phase", q.Phase, maxQueuePhaseRunes},
			{"status", q.Status, maxQueueStatusRunes},
			{"name", q.Name, maxQueueNameRunes},
			{"pool_type", q.PoolType, maxQueuePoolTypeRunes},
			{"block_reason", q.BlockReason, maxQueueBlockReasonRunes},
			{"pod_group_name", q.PodGroupName, maxQueuePodGroupRunes},
			{"observed_at", q.ObservedAt, maxQueueObservedRunes},
			{"source", q.Source, maxQueueSourceRunes},
		}
		for _, f := range queueStrings {
			if err := validateQueueString("queue."+f.name, f.val, f.max); err != nil {
				return err
			}
		}
		if q.ObservedAt != "" {
			if _, err := time.Parse(time.RFC3339, q.ObservedAt); err != nil {
				return fmt.Errorf("deploystate: queue.observed_at %q is not RFC3339 (want UTC like 2026-12-16T12:00:00Z)", q.ObservedAt)
			}
		}
		if len(q.Conditions) > maxQueueConditions {
			return fmt.Errorf("deploystate: queue.conditions has %d entries, want <= %d", len(q.Conditions), maxQueueConditions)
		}
		for i, c := range q.Conditions {
			fields := []struct {
				name string
				val  string
				max  int
			}{
				{"type", c.Type, maxQueueCondTypeRunes},
				{"status", c.Status, maxQueueCondTypeRunes},
				{"reason", c.Reason, maxQueueCondReasonRunes},
				{"message", c.Message, maxQueueCondMsgRunes},
			}
			for _, f := range fields {
				if err := validateQueueString(fmt.Sprintf("queue.conditions[%d].%s", i, f.name), f.val, f.max); err != nil {
					return err
				}
			}
		}
	}
	for k, v := range s.Exports {
		if !envKeyPattern.MatchString(k) {
			return fmt.Errorf("deploystate: exports key %q is not a valid env name", k)
		}
		if strings.ContainsAny(v, "\n\r") {
			return fmt.Errorf("deploystate: exports[%s] contains a newline (§5.12: 值不含换行)", k)
		}
	}
	// identity（可选，issue #310 审计）：写了就必须形态合格——旧 runner 不写该块，
	// Parse 放行 nil；坏形态拒绝（deploy-state 是唯一状态出口，坏文件按"下轮重读"处理）。
	if id := s.Identity; id != nil {
		if strings.TrimSpace(id.TaskID) == "" {
			return fmt.Errorf("deploystate: identity.task_id is empty")
		}
		if len(id.UserLabel) > 63 || !identityUserLabelPattern.MatchString(id.UserLabel) {
			return fmt.Errorf("deploystate: identity.user_label %q is not a sanitized K8s label value (issue #310)", id.UserLabel)
		}
	}
	// model_path 展示字段（issue #315B）：词法校验（值不含换行；来源枚举外的值放行——
	// 前向兼容，runner 未来可能引入新来源）。
	if strings.ContainsAny(s.ModelPath, "\n\r") {
		return fmt.Errorf("deploystate: model_path contains a newline")
	}
	if strings.ContainsAny(s.ModelPathSource, "\n\r") {
		return fmt.Errorf("deploystate: model_path_source contains a newline")
	}
	if strings.ContainsAny(s.ServedModelName, "\n\r") {
		return fmt.Errorf("deploystate: served_model_name contains a newline")
	}
	if s.QueueDoneAt != "" {
		if _, err := time.Parse(time.RFC3339, s.QueueDoneAt); err != nil {
			return fmt.Errorf("deploystate: queue_done_at %q is not RFC3339 (want UTC like 2026-12-17T12:00:00Z)", s.QueueDoneAt)
		}
	}
	if f := s.Failure; f != nil {
		if strings.ContainsAny(f.ReasonCode, "\n\r") {
			return fmt.Errorf("deploystate: failure.reason_code contains a newline")
		}
		if strings.ContainsAny(f.NextAction, "\n\r") {
			return fmt.Errorf("deploystate: failure.next_action contains a newline")
		}
	}
	return nil
}

// validateQueueString 校验队列观测里的展示字符串：不得含换行（runner 负责单行化），
// 且长度受限（防止异常 Genet 响应把整份 deploy-state 撑爆）。
func validateQueueString(field, v string, maxRunes int) error {
	if strings.ContainsAny(v, "\n\r") {
		return fmt.Errorf("deploystate: %s contains a newline", field)
	}
	if utf8.RuneCountInString(v) > maxRunes {
		return fmt.Errorf("deploystate: %s exceeds %d characters", field, maxRunes)
	}
	return nil
}

// PodCount 返回 Pod 拓扑快照的数量（tasks.deploy.pod_count 的来源）。
func (s *DeployState) PodCount() int64 { return int64(len(s.Pods)) }

// ErrorKind 把 deploy-state 归类为三值之一；未失败（phase=ready 或仍在推进）返回 ""。
//
// 归类规则（§9.3 第 5-6 步 / D-47）：
//   - failure.code = DEPLOY_FAILED → genet_call_failed；
//   - failure.code = DEPLOY_BLOCKED → reason=timeout 归 timeout，其余归 blocked；
//   - 无 failure 但 phase=blocked（少见：runner 崩溃前只来得及改 phase）→ blocked；
//   - 其余（ready / queued / accepted / deploying）→ ""。
func (s *DeployState) ErrorKind() string {
	if s == nil {
		return ""
	}
	if f := s.Failure; f != nil {
		switch f.Code {
		case "DEPLOY_FAILED":
			return ErrorKindGenetCallFailed
		case "DEPLOY_BLOCKED":
			if f.Reason == ErrorKindTimeout {
				return ErrorKindTimeout
			}
			return ErrorKindBlocked
		}
		// 未知 code：按 reason 兜底（timeout 优先），再退 blocked。
		if f.Reason == ErrorKindTimeout {
			return ErrorKindTimeout
		}
		if s.Phase == PhaseBlocked {
			return ErrorKindBlocked
		}
		return ""
	}
	if s.Phase == PhaseBlocked {
		return ErrorKindBlocked
	}
	return ""
}

// FailureCode 返回对外错误码（附录 D）：未失败返回 ""；genet_call_failed →
// DEPLOY_FAILED；blocked / timeout → DEPLOY_BLOCKED。编排层按它映射 Task 终态
// （§7.5：DEPLOY_FAILED → failed；DEPLOY_BLOCKED → service_unavailable）。
func (s *DeployState) FailureCode() string {
	switch s.ErrorKind() {
	case ErrorKindGenetCallFailed:
		return "DEPLOY_FAILED"
	case ErrorKindBlocked, ErrorKindTimeout:
		return "DEPLOY_BLOCKED"
	default:
		return ""
	}
}
