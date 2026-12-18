package orchestrator

import (
	"encoding/json"
	"time"

	"github.com/ucm-system/testplane/server/internal/deploystate"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/store"
)

// deployTimeoutSource 判断一次 deploy 执行记录的终局观测是否是**明确的部署超时事实**
// （#361）。只有平台观测到的 Job deadline（executor timeout 相位 / DeadlineExceeded）
// 才允许按部署超窗收口；普通 failed（SIGTERM → exit 143、外部删 Job 等）不在此列，
// 必须走 failureFromOutcome，绝不能因为 runner 没来得及写 failure 就伪造成超时。
func deployTimeoutSource(rr *store.RunnerRun, o ports.JobOutcome) string {
	if rr == nil || rr.Role != domain.RoleDeploy {
		return ""
	}
	if o.K8sReason == "DeadlineExceeded" || o.Phase == "timeout" {
		return "executor"
	}
	return ""
}

// terminalDeployStateOverlay 在平台收口 deploy runner 终态时补写可展示的终态快照（#361）。
//
// runner 自己收到 SIGTERM 会先写终态；但 OOMKilled / SIGKILL / 平台先落终态再删 Job 时，
// 归档副本可能停在 queued/accepted/deploying。前端只能读归档副本，所以平台按**已知的
// 终态事实**把非终态快照覆盖为 blocked（或 succeeded 时的 ready），保留其余字段不变。
//
//   - 只处理 role=deploy、终态执行记录、可解析且 phase 非终态的快照；
//   - ready 一律原样保留；blocked 只有 runner 自己失败时保留（自报的失败更准确）。
//     平台已明确落成 canceled/skipped 时，runner 的 blocked 往往只是收到 SIGTERM 后写的
//     通用终止快照，不能盖住“用户取消/手动跳过”这个更具体的真实原因（#361）。
//   - 坏快照不覆盖（§9.5 坏文件不判失败，归档测试要求原样保留）。
func terminalDeployStateOverlay(raw []byte, rr *store.RunnerRun, now time.Time) []byte {
	if rr == nil || rr.Role != domain.RoleDeploy || !domain.RunnerStatus(rr.Status).IsTerminal() {
		return raw
	}
	ds, err := deploystate.Parse(raw)
	if err != nil {
		return raw
	}
	if ds.Phase == deploystate.PhaseReady {
		return raw
	}
	if ds.Phase == deploystate.PhaseBlocked &&
		rr.Status != string(domain.RunnerCanceled) && rr.Status != string(domain.RunnerSkipped) {
		return raw
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return raw
	}
	waited := ds.WaitedSeconds
	if rr.StartedAt != nil {
		if w := int64(now.Sub(*rr.StartedAt).Seconds()); w > waited {
			waited = w
		}
	}
	if waited < 0 {
		waited = 0
	}
	fields["waited_seconds"] = mustJSON(waited)

	if rr.Status == string(domain.RunnerSucceeded) {
		fields["phase"] = mustJSON(deploystate.PhaseReady)
		fields["reason"] = mustJSON("部署已完成")
		delete(fields, "failure")
	} else {
		var pf domain.Failure
		if len(rr.Error) > 0 {
			_ = json.Unmarshal(rr.Error, &pf)
		}
		code, legacy, reasonCode, msg, next := deployTerminalDisplay(rr, pf)
		fields["phase"] = mustJSON(deploystate.PhaseBlocked)
		fields["reason"] = mustJSON(msg)
		fields["failure"] = mustJSON(map[string]string{
			"code": code, "reason": legacy, "reason_code": reasonCode,
			"message": msg, "next_action": next,
		})
	}
	out, err := json.Marshal(fields)
	if err != nil {
		return raw
	}
	return out
}

func mustJSON(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

func detailString(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	if s, ok := m[key].(string); ok {
		return s
	}
	return ""
}

// deployTerminalDisplay 把平台终态事实翻译成用户可读的部署快照失败信息。
func deployTerminalDisplay(rr *store.RunnerRun, pf domain.Failure) (code, legacy, reasonCode, msg, next string) {
	switch rr.Status {
	case string(domain.RunnerCanceled):
		return "DEPLOY_BLOCKED", "canceled", "canceled",
			"部署已取消：任务在部署完成前被取消，服务未完成部署。",
			"如仍需部署，请重新提交任务。"
	case string(domain.RunnerSkipped):
		return "DEPLOY_BLOCKED", "skipped", "manual_skip",
			"部署已跳过：该部署步骤被手动跳过，服务未完成部署。",
			"如需部署，请重新提交任务。"
	}
	reason := detailString(pf.Detail, "reason")
	srcCode := detailString(pf.Detail, "reason_code")
	nextDetail := detailString(pf.Detail, "next_action")
	k8sReason := detailString(pf.Detail, "k8s_reason")
	exitCode := ""
	if v, ok := pf.Detail["exit_code"]; ok {
		if b, err := json.Marshal(v); err == nil {
			exitCode = string(b)
		}
	}
	switch pf.Code {
	case domain.CodeRunnerTimeout, domain.CodeDeployBlocked:
		if pf.Code == domain.CodeRunnerTimeout || reason == "timeout" || srcCode == "platform_timeout" || srcCode == "deploy_timeout" {
			return "DEPLOY_BLOCKED", "timeout", "deploy_timeout",
				"部署超时：在部署窗口内服务未就绪，已被平台终止。",
				"请检查部署配置（values）、资源配额和集群状态后重试任务。"
		}
		m := pf.Message
		if m == "" {
			m = "部署未完成：Genet 报告部署无法继续。"
		}
		if reason == "" {
			reason = "blocked"
		}
		if srcCode == "" {
			srcCode = "blocked"
		}
		if nextDetail == "" {
			nextDetail = "请检查部署配置和集群状态后重试任务。"
		}
		return "DEPLOY_BLOCKED", reason, srcCode, m, nextDetail
	case domain.CodeDeployFailed:
		m := pf.Message
		if m == "" {
			m = "部署失败：Genet 调用失败，服务未完成部署。"
		}
		if reason == "" {
			reason = "genet_call_failed"
		}
		if srcCode == "" {
			srcCode = "deploy_failed"
		}
		if nextDetail == "" {
			nextDetail = "请检查部署配置和 Genet 服务状态后重试任务。"
		}
		return "DEPLOY_FAILED", reason, srcCode, m, nextDetail
	case domain.CodeExecutorOOMKilled:
		return "DEPLOY_BLOCKED", "terminated", "oom_killed",
			"部署进程内存不足（OOMKilled），服务未完成部署。",
			"请调大部署 Runner 的 resources.memory，并检查部署资源限制后重试任务。"
	case domain.CodeExecutorPodError:
		rc := "pod_error"
		switch k8sReason {
		case "OOMKilled":
			rc = "oom_killed"
		case "Evicted":
			rc = "evicted"
		case "DeadlineExceeded":
			rc = "deploy_timeout"
		}
		extra := ""
		if k8sReason != "" {
			extra = "（" + k8sReason + "）"
		}
		return "DEPLOY_BLOCKED", "terminated", rc,
			"部署进程异常终止" + extra + "，服务未完成部署。",
			"请检查部署资源限制和节点状态后重试任务。"
	case domain.CodeRunnerNonzeroExit:
		if exitCode == "143" || exitCode == "137" || exitCode == "" {
			return "DEPLOY_BLOCKED", "terminated", "terminated",
				"部署进程被终止（常见于 Job 被删除、外部终止或任务取消），服务未完成部署。",
				"请查看任务事件确认终止原因；如仍需部署，请重新提交任务。"
		}
		return "DEPLOY_BLOCKED", "terminated", "process_exit",
			"部署进程异常退出（退出码 " + exitCode + "），服务未完成部署。",
			"请查看部署日志定位原因后重试任务。"
	default:
		return "DEPLOY_BLOCKED", "terminated", "runner_failed",
			"部署进程异常结束，服务未完成部署。",
			"请查看任务事件和部署日志后重试任务。"
	}
}

func (s *Scheduler) deployOverlayNow() time.Time {
	if s.clock != nil {
		return s.now()
	}
	return time.Now().UTC()
}
