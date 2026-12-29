package orchestrator

// clean 重放：在终态 Task 上以新的 clean 行重新执行清理。

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

// cleanReplayBaseName 是重放执行记录的基础名；同一 attempt 重复重放时为
// service-clean-replay-2、-3…（task_runners 有 UNIQUE (task_id, attempt_no, name)，issue #449）。
const cleanReplayBaseName = domain.CleanReplayBaseName

// ReplayCleanResult 是泄漏重放的受理结果。
type ReplayCleanResult struct {
	Key        domain.RunnerKey
	Name       string // service-clean-replay（重复重放为 -2/-3…）
	RunnerName string // 原 clean 执行记录的 runner 名（内置 clean Runner，如 genet-clean）
	Status     domain.RunnerStatus
	Accepted   bool
}

// ErrCleanReplayConflict 是泄漏重放前置条件不满足（API 层映射 409 + detail.reason）。
type ErrCleanReplayConflict struct {
	Reason string
	Detail map[string]any
}

// isCleanReplayRow 识别泄漏重放行：重放行复制原 clean 后改用 service-clean-replay
// （重复重放为 -2/-3…），与注入的原 clean 行（Name == RunnerName）区分。
func isCleanReplayRow(rr *store.RunnerRun) bool { return store.IsCleanReplayRow(rr) }

// nextCleanReplayName 为本次重放选择 Task 内唯一的执行名：首次 service-clean-replay，
// 之后 service-clean-replay-2 / -3…（task_runners 的 name 唯一约束，issue #449）。
func nextCleanReplayName(runs []store.RunnerRun) string {
	used := make(map[string]bool, len(runs))
	for i := range runs {
		used[runs[i].Name] = true
	}
	if !used[cleanReplayBaseName] {
		return cleanReplayBaseName
	}
	for n := 2; ; n++ {
		cand := fmt.Sprintf("%s-%d", cleanReplayBaseName, n)
		if !used[cand] {
			return cand
		}
	}
}

// replayInputRef 生成与 executor 推导一致的 input_ref（issue #449）：
// 新可读布局（attempt=1 且原 clean 的 input_ref 以 input/ 开头）使用新重放名的
// input 目录（executor 按 artifactName 推导 input/<RunnerSegment(name)>）；
// 旧布局或后续 attempt 使用 attempts/<n>/input/<seq>/（executor 按 seq 推导）。
func replayInputRef(attemptNo, seq int, originalRef, replayName string) string {
	if attemptNo == 1 && strings.HasPrefix(originalRef, "input/") {
		return artifactpath.InputDir(replayName) + "/"
	}
	return fmt.Sprintf("attempts/%d/input/%d/", attemptNo, seq)
}

// ReplayClean 重放 clean（泄漏兜底）：用冻结快照在该 attempt 内追加一条
// `service-clean-replay`（重复重放为 -2/-3…）执行记录并立即调度执行。重放失败不改 Task 终态。
// clean 配对由 deploy runner 的 clean_runner 声明决定（deploy/clean 解耦）：
// 该 attempt 没有 clean 角色行 = 没有可拆除对象，409 nothing_to_clean。
func (s *Scheduler) ReplayClean(ctx context.Context, taskID string, attemptNo int, force bool, actor, role string) (*ReplayCleanResult, error) {
	t, err := s.st.Tasks.Get(ctx, nil, taskID)
	if err != nil {
		return nil, err
	}
	if !domain.TaskStatus(t.Status).IsTerminal() {
		return nil, &ErrCleanReplayConflict{Reason: ReplayReasonTaskRunning,
			Detail: map[string]any{"reason": ReplayReasonTaskRunning, "task_id": taskID, "status": t.Status}}
	}
	if attemptNo <= 0 {
		attemptNo = t.CurrentAttempt
	}
	if attemptNo < 1 || attemptNo > t.CurrentAttempt {
		return nil, &ErrCleanReplayConflict{Reason: ReplayReasonNoDeploy,
			Detail: map[string]any{"reason": ReplayReasonNoDeploy, "task_id": taskID, "attempt_no": attemptNo}}
	}
	runs, err := s.st.RunnerRuns.ListByAttempt(ctx, nil, taskID, attemptNo)
	if err != nil {
		return nil, err
	}
	var deployRow, cleanRow *store.RunnerRun
	replayInProgress := false
	maxSeq := 0
	for i := range runs {
		rr := &runs[i]
		if rr.Seq > maxSeq {
			maxSeq = rr.Seq
		}
		switch {
		case isCleanReplayRow(rr):
			// 重放行：Name ≠ RunnerName、Role 也是 clean——必须在 clean 判定前截获。
			if !domain.RunnerStatus(rr.Status).IsTerminal() {
				replayInProgress = true
			}
		case rr.Role == domain.RoleDeploy:
			deployRow = rr
		case rr.Role == domain.RoleClean:
			cleanRow = rr
		}
	}
	if deployRow == nil {
		return nil, &ErrCleanReplayConflict{Reason: ReplayReasonNoDeploy,
			Detail: map[string]any{"reason": ReplayReasonNoDeploy, "task_id": taskID, "attempt_no": attemptNo}}
	}
	// 该 attempt 无 clean 角色行 = deploy runner 未声明 clean_runner（无可拆除对象）。
	if cleanRow == nil {
		return nil, &ErrCleanReplayConflict{Reason: ReplayReasonNothingToClean,
			Detail: map[string]any{"reason": ReplayReasonNothingToClean, "task_id": taskID,
				"attempt_no": attemptNo, "detail": "该 attempt 没有 clean 角色的执行记录（deploy runner 未声明 clean_runner，没有可拆除对象）"}}
	}
	if cleanRow.Status == string(domain.RunnerSucceeded) && !force {
		return nil, &ErrCleanReplayConflict{Reason: ReplayReasonCleanAlreadyVerified,
			Detail: map[string]any{"reason": ReplayReasonCleanAlreadyVerified, "task_id": taskID, "attempt_no": attemptNo}}
	}
	if replayInProgress {
		return nil, &ErrCleanReplayConflict{Reason: ReplayReasonReplayInProgress,
			Detail: map[string]any{"reason": ReplayReasonReplayInProgress, "task_id": taskID, "attempt_no": attemptNo}}
	}

	// 追加执行记录：复用原 clean 的冻结快照（runner/镜像/profile/输入/超时/on_failure）。
	k := domain.RunnerKey{TaskID: taskID, AttemptNo: attemptNo, Seq: maxSeq + 1}
	replayName := nextCleanReplayName(runs)
	row := *cleanRow
	row.TaskID = taskID
	row.AttemptNo = attemptNo
	row.Seq = k.Seq
	row.Name = replayName
	row.InputRef = replayInputRef(attemptNo, k.Seq, cleanRow.InputRef, replayName)
	row.Status = string(domain.RunnerPending)
	row.StatusReason = nil
	row.WaitingReason = nil
	row.ExitCode = nil
	row.ErrorCode = nil
	row.Error = nil
	row.ExportsRef = nil
	row.ResultRef = nil
	row.LogRef = nil
	row.Phase = nil
	row.ImageDigest = nil
	row.ExecutorRef = nil
	row.CancelRequested = false
	row.StartedAt = nil
	row.FinishedAt = nil
	row.CreatedAt = s.now()
	row.UpdatedAt = s.now()
	// 重放的 clean runner 同样带提交者片段（issue #310 跟进；task 的 submitted_by 稳定）。
	row.JobID = store.JobNameWithUser(k, t.SubmittedEmail, t.SubmittedBy)
	row.JobNamespace = nil

	// 插入 + 入队 + 审计同一事务：要么都成立，要么都不留痕。分开提交时入队一旦失败，
	// 会留下一条 pending 的重放行，后续请求全被判成"进行中"（2026-12 审计 P1-04）。
	err = s.st.InTx(ctx, func(tx pgx.Tx) error {
		if err := s.st.RunnerRuns.Insert(ctx, tx, &row); err != nil {
			return err
		}
		if err := s.st.Audits.Insert(ctx, tx, store.AuditEntry{
			Actor: actor, Role: firstNonEmpty(role, "operator"),
			Action: "clean_replay", ObjectType: "task", ObjectID: taskID,
			Detail: map[string]any{"result": "ok", "attempt_no": attemptNo, "seq": k.Seq},
		}); err != nil {
			return err
		}
		_, err := s.mach.Runners.QueueInTx(ctx, tx, k)
		return err
	})
	if err != nil {
		// 并发重放竞态：两次请求可能选中同一个 seq/name，唯一约束（23505）按
		// 进行中冲突返回 409，而不是把未包装的 store 错误暴露成 500（issue #449）。
		if store.IsUniqueViolation(err) {
			return nil, &ErrCleanReplayConflict{Reason: ReplayReasonReplayInProgress,
				Detail: map[string]any{"reason": ReplayReasonReplayInProgress, "task_id": taskID, "attempt_no": attemptNo}}
		}
		return nil, err
	}

	// 这里只做一次即时推进（queued → claim → submit → watch）。抢不到并发额度、进程在
	// 任一环节崩溃，都由常规调度接管：Candidates 显式包含终态 Task 下的重放行（P1-04），
	// 不再依赖本次 API 调用把它一口气推到底。
	s.dispatchOneByKey(ctx, k)
	return &ReplayCleanResult{Key: k, Name: row.Name, RunnerName: row.RunnerName,
		Status: domain.RunnerQueued, Accepted: true}, nil
}

// dispatchOneByKey 按三元组调度一条执行记录（泄漏重放专用入口）。
func (s *Scheduler) dispatchOneByKey(ctx context.Context, k domain.RunnerKey) {
	rr, err := s.st.RunnerRuns.Get(ctx, nil, k)
	if err != nil {
		s.logf("orchestrator: dispatch replay %s: %v", k.ID(), err)
		return
	}
	jobID := rr.JobID
	ref, _ := json.Marshal(map[string]string{
		"cluster":   s.cfg.ClusterName,
		"namespace": s.cfg.Namespace,
		"job":       jobID,
	})
	claimed, ok, reason, err := s.st.ClaimForExecution(ctx, store.ClaimRequest{
		Key:          k,
		GlobalLimit:  s.cfg.MaxGlobalConcurrency,
		JobID:        jobID,
		JobNamespace: s.cfg.Namespace,
		ExecutorRef:  ref,
	})
	if err != nil {
		s.logf("orchestrator: claim replay %s: %v", k.ID(), err)
		return
	}
	if !ok {
		if reason != "" {
			_ = s.st.RunnerRuns.SetWaitingReason(ctx, nil, k, reason)
		}
		return
	}
	if err := s.launchClaimed(ctx, k, rr, claimed.JobName); err != nil {
		s.logf("orchestrator: launch replay %s: %v", k.ID(), err)
	}
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}
