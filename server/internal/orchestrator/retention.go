package orchestrator

// 产物配额与保留期（execution.md §12.7 / G-7，web-and-delivery §11；2026-12 审计 P1-05）。
//
// AG_ARTIFACT_MAX_BYTES / AG_RETENTION_DAYS 此前只进了配置、没有任何执行方：单个 Runner 可以无限写
// 共享产物卷，历史 Task 目录也永不清理。本文件补上两个执行方：
//   - 配额：Runner 结束落库前对 Task 目录做一次精确统计，超限改判 ARTIFACT_QUOTA_EXCEEDED（不可重试）；
//     执行期间每 QuotaScanInterval 扫描一次活跃 Task，超限即删 Job 并落同一终态。
//   - 保留期：每日 RetentionSweepHour 点对「终态且 finished_at 超过保留期」的 Task 做清理：
//     同一事务写 retention_purged 事件 + 删产物索引 + 写审计，提交后再删目录；单轮最多
//     retentionSweepBatch 个，避免打满共享存储 IO。非终态 Task 永不清理。

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
	"github.com/ucm-system/testplane/server/internal/taskfs"
)

const (
	// DefaultQuotaScanInterval 是执行期产物配额扫描的默认周期（G-7：每 60s）。
	DefaultQuotaScanInterval = time.Minute
	// RetentionSweepHour 是每日保留期清理的本地整点（web-and-delivery §11：cron 0 3 * * *）。
	RetentionSweepHour = 3
	// retentionSweepBatch 是单轮保留期清理的 Task 上限（避免打满 NFS IO）。
	retentionSweepBatch = 200

	retentionActor  = "system:retention"
	retentionAction = "retention_purge"
)

// removeAll 是删除产物目录的接缝（测试可替换为观测删除目标而不真删）。
var removeAll = os.RemoveAll

// dirBytes 统计目录下普通文件的总字节数（硬链接按 inode 去重，不跟随 symlink，单个文件
// 出错不中断）。这是配额判定与清理审计共用的口径：Runner 植入的 symlink 既不计入、也不会
// 让统计读到 Task 目录之外。
func dirBytes(dir string) int64 {
	var total int64
	seen := map[fileID]bool{}
	_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			if path == dir {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}
		info, err := d.Info()
		if err != nil || !info.Mode().IsRegular() {
			return nil
		}
		if id, ok := fileIDOf(info); ok {
			if seen[id] {
				return nil
			}
			seen[id] = true
		}
		total += info.Size()
		return nil
	})
	return total
}

// quotaExceeded 判定 Task 目录是否超过产物配额；未配置配额 / 未挂存储 / 未超限时返回 nil。
func (s *Scheduler) quotaExceeded(taskID string) *domain.Failure {
	if s.cfg.ArtifactMaxBytes <= 0 || s.cfg.StorageRoot == "" {
		return nil
	}
	size := dirBytes(s.taskDir(taskID))
	if size <= s.cfg.ArtifactMaxBytes {
		return nil
	}
	return &domain.Failure{
		Code:    domain.CodeArtifactQuotaExceeded,
		Message: fmt.Sprintf("产物 %d 字节超过单 Task 配额 %d 字节（AG_ARTIFACT_MAX_BYTES）", size, s.cfg.ArtifactMaxBytes),
		Detail: map[string]any{
			"task_id": taskID, "artifact_bytes": size, "quota_bytes": s.cfg.ArtifactMaxBytes,
		},
		Retryable: false,
	}
}

// enforceArtifactQuota 是执行期扫描（维护 tick 每轮调用）：活跃 Task 的目录超过配额时，
// 先删 Job 停掉写入方，再以 ARTIFACT_QUOTA_EXCEEDED 落终态（复用 finishFailed：on_failure
// 传播、clean finally、事件都走既有路径）。watch 晚到的 canceled 回调会因 CAS 冲突被忽略。
func (s *Scheduler) enforceArtifactQuota(ctx context.Context) {
	if s.cfg.ArtifactMaxBytes <= 0 || s.cfg.StorageRoot == "" {
		return
	}
	active, err := s.st.ListActiveRunnerRuns(ctx, nil, s.cfg.MaxCandidates)
	if err != nil {
		s.logf("orchestrator: WARN artifact quota scan: %v", err)
		return
	}
	seen := map[string]bool{}
	for i := range active {
		rr := &active[i]
		if seen[rr.TaskID] {
			continue // 一个 Task 同时只有一条活动行；重放行也按 Task 去重
		}
		seen[rr.TaskID] = true
		f := s.quotaExceeded(rr.TaskID)
		if f == nil {
			continue
		}
		s.logf("orchestrator: task %s artifact quota exceeded (%v > %d): stopping runner seq=%d",
			rr.TaskID, f.Detail["artifact_bytes"], s.cfg.ArtifactMaxBytes, rr.Seq)
		s.cancelJobAsync(ctx, rr.JobID)
		if err := s.finishFailed(ctx, rr.Key(), *f, nil); err != nil {
			s.logf("orchestrator: WARN artifact quota: finish %s: %v", rr.Key().ID(), err)
		}
	}
}

// nextRetentionSweep 返回 now 之后最近的本地 RetentionSweepHour 整点。
func nextRetentionSweep(now time.Time) time.Time {
	next := time.Date(now.Year(), now.Month(), now.Day(), RetentionSweepHour, 0, 0, 0, now.Location())
	if !next.After(now) {
		next = next.Add(24 * time.Hour)
	}
	return next
}

// sweepRetention 清理保留期已过的终态 Task 产物（每轮最多 retentionSweepBatch 个）。
func (s *Scheduler) sweepRetention(ctx context.Context) {
	if s.cfg.RetentionDays <= 0 || s.cfg.StorageRoot == "" {
		return
	}
	cutoff := s.now().Add(-time.Duration(s.cfg.RetentionDays) * 24 * time.Hour)
	taskIDs, err := s.st.Tasks.ListRetentionCandidates(ctx, nil, cutoff, retentionSweepBatch)
	if err != nil {
		s.logf("orchestrator: WARN retention sweep: %v", err)
		return
	}
	for _, taskID := range taskIDs {
		s.purgeTaskArtifacts(ctx, taskID, cutoff)
	}
	if len(taskIDs) > 0 {
		s.logf("orchestrator: retention sweep: %d task(s) processed (retention_days=%d)", len(taskIDs), s.cfg.RetentionDays)
	}
}

// purgeTaskArtifacts 清理单个 Task：事务内写 retention_purged 事件 + 删索引 + 写审计，
// 提交后删目录；目录删除失败补写一条 rejected 审计（与人工清理 DELETE /admin/tasks/{id}/artifacts 同序）。
func (s *Scheduler) purgeTaskArtifacts(ctx context.Context, taskID string, cutoff time.Time) {
	if _, err := taskfs.ValidateRel(taskID); err != nil {
		s.logf("orchestrator: WARN retention purge: illegal task id %q", taskID)
		return
	}
	dir := filepath.Join(s.cfg.StorageRoot, taskID)
	entries, freed := 0, int64(0)
	if rows, err := s.st.Artifacts.ListByTask(ctx, nil, taskID); err == nil {
		entries = len(rows)
		for _, a := range rows {
			freed += a.SizeBytes
		}
	}
	detail := map[string]any{
		"result": "ok", "directory": dir, "deleted_entries": entries, "freed_bytes": freed,
		"retention_days": s.cfg.RetentionDays, "cutoff": cutoff.UTC().Format(time.RFC3339),
	}
	payload := map[string]any{
		"reason": "retention_purged", "directory": dir, "freed_bytes": freed,
		"retention_days": s.cfg.RetentionDays,
	}
	err := s.st.InAuditedTx(ctx, store.AuditEntry{
		Actor: retentionActor, Role: "system", Action: retentionAction, ObjectType: "task", ObjectID: taskID,
		Detail: detail,
	}, func(tx pgx.Tx) error {
		if _, err := s.st.EmitTaskEventInTx(ctx, tx, taskID, domain.EventRetentionPurged, payload, retentionActor); err != nil {
			return err
		}
		return s.st.Artifacts.DeleteByTask(ctx, tx, taskID)
	})
	if err != nil {
		s.logf("orchestrator: WARN retention purge %s: %v", taskID, err)
		s.auditRetentionResult(ctx, taskID, detail, err.Error())
		return
	}
	if err := removeAll(dir); err != nil && !os.IsNotExist(err) {
		s.logf("orchestrator: WARN retention purge %s: remove dir: %v", taskID, err)
		s.auditRetentionResult(ctx, taskID, detail, "remove dir: "+err.Error())
	}
}

// auditRetentionResult 补写一条 result=rejected 的审计（清理失败必须留痕）。
func (s *Scheduler) auditRetentionResult(ctx context.Context, taskID string, detail map[string]any, reason string) {
	detail = withKeys(detail, "result", "rejected", "reason", reason)
	_ = s.st.AppendAudit(ctx, store.AuditEntry{
		Actor: retentionActor, Role: "system", Action: retentionAction, ObjectType: "task", ObjectID: taskID,
		Detail: detail,
	})
}

func withKeys(in map[string]any, kv ...any) map[string]any {
	out := make(map[string]any, len(in)+2)
	for k, v := range in {
		out[k] = v
	}
	for i := 0; i+1 < len(kv); i += 2 {
		out[fmt.Sprint(kv[i])] = kv[i+1]
	}
	return out
}
