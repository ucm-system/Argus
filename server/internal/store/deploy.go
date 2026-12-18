package store

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
)

// Deploy 归档（D-70）：平台不直连 Genet——部署状态由内置 service-deploy runner 周期
// 写 `deploy-state.json`，平台按 attempt 归档副本并把**摘要增量合并**进 tasks.deploy
// （03 §4.4）。键名与 domain.DeployDoc 一致；调用方只填变化的键，合并由 jsonb `||`
// 完成（见 TaskRepo.SetDeploy：绝不能整段覆盖，否则 release_name 会被冲掉）。
//
// `queue.position`：旧平台/旧 runner 没有任务级队列位次时为 null；新 Genet 提供
// 真实 queuePosition 时**原样保留**（不再强制清空）。该键无 omitempty，nil 即显式 null。
func (s *Store) RecordDeployState(ctx context.Context, taskID string, attemptNo int,
	deployStateRef string, snap domain.DeployDoc) error {
	return s.InTx(ctx, func(tx pgx.Tx) error {
		if _, err := s.Tasks.Lock(ctx, tx, taskID); err != nil {
			return err
		}
		t, err := s.Tasks.Get(ctx, tx, taskID)
		if err != nil {
			return err
		}
		// issue #334：只允许当前 attempt 更新 tasks.deploy 摘要。重试产生新 attempt 后，
		// 旧 attempt 的延迟归档（postFinish / backfill / 取消收尾）不能再用 release_name /
		// phase / failure 把新 attempt 的冻结值覆盖回旧值；旧 attempt 的归档引用仍可补记。
		if attemptNo < t.CurrentAttempt {
			if deployStateRef != "" {
				if err := s.Attempts.SetRefs(ctx, tx, taskID, attemptNo, "", "", deployStateRef); err != nil {
					return fmt.Errorf("store: record deploy %s: set historical attempt ref: %w", taskID, err)
				}
			}
			return nil
		}
		if attemptNo > t.CurrentAttempt {
			return fmt.Errorf("store: record deploy %s: attempt %d 超过当前 attempt %d: %w",
				taskID, attemptNo, t.CurrentAttempt, domain.ErrPrecondition)
		}
		raw, err := json.Marshal(snap)
		if err != nil {
			return fmt.Errorf("store: record deploy: marshal: %w", err)
		}
		if err := s.Tasks.SetDeploy(ctx, tx, taskID, raw); err != nil {
			return fmt.Errorf("store: record deploy %s: %w", taskID, err)
		}
		// SetDeploy 是 jsonb `||`（顶层合并），而 DeployDoc.Failure 是 omitempty——
		// 新快照没有 failure 时旧值会**永久留下**（短暂 blocked 后恢复 ready 的部署会一直挂着
		// DEPLOY_BLOCKED）。所以显式删键：这一轮快照没报失败，就当它没失败。
		if snap.Failure == nil {
			if err := s.Tasks.ClearDeployFailure(ctx, tx, taskID); err != nil {
				return fmt.Errorf("store: record deploy %s: clear failure: %w", taskID, err)
			}
		}
		if err := s.Attempts.SetRefs(ctx, tx, taskID, attemptNo, "", "", deployStateRef); err != nil {
			return fmt.Errorf("store: record deploy %s: set deploy_state_ref: %w", taskID, err)
		}
		seq, err := s.nextSeq(ctx, tx, taskID)
		if err != nil {
			return err
		}
		// 事件 payload 用本次增量快照（完整列请看 tasks.deploy）。
		if _, err := tx.Exec(ctx, `
			INSERT INTO state_events (task_id, attempt_no, seq, type, reason, payload, actor, created_at)
			VALUES ($1, $2, $3, $4, $5, $6, 'system:orchestrator', $7)`,
			taskID, attemptNo, seq, domain.EventDeployStateChanged, nullableText(snap.Reason), raw,
			s.now()); err != nil {
			return fmt.Errorf("store: record deploy event %s: %w", taskID, err)
		}
		return nil
	})
}
