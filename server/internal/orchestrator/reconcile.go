package orchestrator

// 对账：重启后重新接管 Job、归档 deploy 状态、回收僵尸租约。

import (
	"context"
	"errors"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/deploystate"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/store"
)

// ReconcileOnce 是一轮对账：
//  1. queued Task / cancelling Task 的推进（AdvanceOnce）；
//  2. 重启恢复：活跃执行记录的 Watch 丢了就重建（Watch 阻塞到终态，幂等）；
//  3. service-deploy 的 deploy-state.json 副本归档（C-5.3.2）；
//  4. 僵尸租约清理：Task 已终态但 endpoint_leases 还有行。
func (s *Scheduler) ReconcileOnce(ctx context.Context) error {
	if err := s.AdvanceOnce(ctx); err != nil {
		s.logf("orchestrator: reconcile advance: %v", err)
	}
	s.reconcileWatches(ctx)
	s.archiveDeployStates(ctx)
	s.reconcileCollectors(ctx)
	s.releaseStaleLeases(ctx)
	return nil
}

// reconcileWatches 给仍在 preparing/running 的执行记录补 Watch（重启恢复）。
func (s *Scheduler) reconcileWatches(ctx context.Context) {
	active, err := s.st.ListActiveRunnerRuns(ctx, nil, s.cfg.MaxCandidates)
	if err != nil {
		s.logf("orchestrator: reconcile active runners: %v", err)
		return
	}
	for i := range active {
		rr := &active[i]
		s.mu.Lock()
		_, watching := s.watches[rr.JobID]
		s.mu.Unlock()
		if watching {
			continue
		}
		h := ports.JobHandle{Namespace: s.cfg.Namespace, JobName: rr.JobID}
		s.startWatch(ctx, rr.Key(), h)
		s.logf("orchestrator: watch re-established: job %s", rr.JobID)
	}
}

// archiveDeployStates 把 RUNNING 的 service-deploy 产出的 deploy-state.json 归档
// （副本 + tasks.deploy 增量合并 + deploy.state_changed 事件）。
func (s *Scheduler) archiveDeployStates(ctx context.Context) {
	if s.cfg.StorageRoot == "" {
		return
	}
	active, err := s.st.ListActiveRunnerRuns(ctx, nil, s.cfg.MaxCandidates)
	if err != nil {
		return
	}
	for i := range active {
		rr := &active[i]
		if rr.Role != domain.RoleDeploy || rr.Status != string(domain.RunnerRunning) {
			continue
		}
		s.archiveOneDeployState(ctx, rr)
	}
	s.backfillDeployStates(ctx)
}

// backfillDeployStates 补采"deploy 行已终态、该 attempt 却还没有归档引用"的部署 Task。
//
// 终态归档正常由 postFinish 在 deploy 行退出时完成，但有两条路径会漏：取消时 deploy 行
// 被直接落 canceled（不经 postFinish）、runner 退出与归档之间 argusd 重启。漏掉的后果是
// /deploy 的 pods[] 与状态轨迹停留在最后一次周期采样（极短部署则整段为空）。
// 只补未终态 Task（数量有界）；runner 还没写出文件时下一轮再试。
func (s *Scheduler) backfillDeployStates(ctx context.Context) {
	tasks, _, err := s.st.Tasks.List(ctx, nil, store.TaskFilter{
		Statuses: []string{string(domain.TaskRunning), string(domain.TaskCancelling)},
		Limit:    s.cfg.MaxCandidates,
	})
	if err != nil {
		return
	}
	for i := range tasks {
		t := &tasks[i]
		if len(t.Deploy) == 0 {
			continue // 外接模式（无部署）
		}
		att, err := s.st.Attempts.Get(ctx, nil, t.ID, t.CurrentAttempt)
		if err != nil || (att.DeployStateRef != nil && *att.DeployStateRef != "") {
			continue
		}
		runs, err := s.st.RunnerRuns.ListByAttempt(ctx, nil, t.ID, t.CurrentAttempt)
		if err != nil {
			continue
		}
		for j := range runs {
			if rr := &runs[j]; rr.Role == domain.RoleDeploy && domain.RunnerStatus(rr.Status).IsTerminal() {
				s.archiveOneDeployState(ctx, rr)
			}
		}
	}
}

func (s *Scheduler) archiveOneDeployState(ctx context.Context, rr *store.RunnerRun) {
	artifactName := artifactpath.NameForLayout(rr.AttemptNo, rr.InputRef, rr.Name)
	src := s.runnerDir(rr.TaskID, rr.AttemptNo, rr.Seq, artifactName) + "/deploy-state.json"
	raw, err := osReadFile(src)
	if err != nil || len(raw) == 0 {
		return // runner 还没写第一份快照：下轮再读
	}
	// #361：终态收口时若 runner 的快照仍停在 deploying（OOMKill/SIGKILL/平台先落终态），
	// 按平台已知终态事实覆盖成 blocked/ready，保证 UI 不再显示"部署中"。
	raw = terminalDeployStateOverlay(raw, rr, s.deployOverlayNow())
	// 归档副本位置与读取端（/deploy）共用同一个定义（artifactpath.DeployStateRef）。
	ref := artifactpath.DeployStateRef(rr.AttemptNo, artifactName)
	// 归档副本（temp + rename 原子落盘，产物直落 NFS）**无条件先落**：`/deploy` 的 pods[]
	// 与 `/deploy/logs` 的"部署已记录 N 个 Pod"证据都读它，不能被下面的结构校验挡住。
	dst := s.taskDir(rr.TaskID) + "/" + ref
	if err := osWriteFileAtomic(dst, raw); err != nil {
		s.logf("orchestrator: WARN deploy_state archive %s: %v", dst, err)
		return
	}
	// DB 摘要走 deploystate 的解析 + 投影（Parse 含五值 phase 枚举与字段校验）。投影保证
	// failure 带 detail.reason 与附录 D 的 retryable——此前这里直接 json.Unmarshal 成
	// DeployDoc，reason 被丢掉、retryable 恒 false。
	//
	// **坏快照不冻结 DB**：runner 每轮都重写同一形状，下轮重读也未必能好（一个带点/连字符的
	// exports key 就能让整场部署后续快照全部被拒），直接 return 会把 tasks.deploy 的
	// phase/pod_count 与 deploy.state_changed 事件永久冻在上一个有效快照。所以严格校验只管
	// failure 投影；摘要字段退化成宽松解析（phase 不在五值枚举里就不写这一项）。
	ds, perr := deploystate.Parse(raw)
	var doc domain.DeployDoc
	if perr != nil {
		s.logf("orchestrator: WARN deploy_state parse %s: %v（摘要走宽松解析）", src, perr)
		doc = deploystate.LenientProject(raw, ref)
	} else {
		doc = ds.Project(ref)
	}
	if err := s.st.RecordDeployState(ctx, rr.TaskID, rr.AttemptNo, ref, doc); err != nil {
		s.logf("orchestrator: WARN deploy_state record %s: %v", rr.TaskID, err)
	}
}

// releaseStaleLeases 清理"Task 已终态但租约还在"的僵尸行（C-4.3 泄漏兜底）。
func (s *Scheduler) releaseStaleLeases(ctx context.Context) {
	leases, err := s.st.Leases.List(ctx, nil)
	if err != nil {
		s.logf("orchestrator: list leases: %v", err)
		return
	}
	for _, l := range leases {
		t, err := s.st.Tasks.Get(ctx, nil, l.TaskID)
		if err != nil {
			if errors.Is(err, domain.ErrNotFound) {
				if derr := s.st.Leases.DeleteByTask(ctx, nil, l.TaskID); derr == nil {
					s.logf("orchestrator: released lease of deleted task %s", l.TaskID)
				}
			}
			continue
		}
		if domain.TaskStatus(t.Status).IsTerminal() {
			if err := s.st.Leases.DeleteByTask(ctx, nil, l.TaskID); err != nil {
				s.logf("orchestrator: release stale lease %s: %v", l.TaskID, err)
				continue
			}
			s.logf("orchestrator: released stale lease held by task %s", l.TaskID)
		}
	}
}

// ---- 取消（C-6.1）----------------------------------------------------------
