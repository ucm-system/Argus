package orchestrator

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/store"
)

// 2026-12 审计 P1-05 回归：AG_ARTIFACT_MAX_BYTES / AG_RETENTION_DAYS 必须有执行方。

// mustSymlinkOrSkip 创建 symlink；本机无权限（Windows 未开开发者模式）时 skip。
func mustSymlinkOrSkip(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		if runtime.GOOS == "windows" && strings.Contains(err.Error(), "privilege") {
			t.Skipf("本机无创建 symlink 权限：%v", err)
		}
		t.Fatalf("symlink %s -> %s: %v", link, target, err)
	}
}

func TestDirBytesCountsRegularFilesOnly(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "a", "b"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"a/one.bin", "a/b/two.bin", "top.bin"} {
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(p)), []byte("12345"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	outside := filepath.Join(t.TempDir(), "outside.bin")
	if err := os.WriteFile(outside, []byte("0123456789"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustSymlinkOrSkip(t, outside, filepath.Join(root, "a", "escape.bin")) // 逃逸链接不计入
	if got := dirBytes(root); got != 15 {
		t.Fatalf("dirBytes = %d，应为 15（3 个普通文件 × 5 字节，symlink 不计）", got)
	}
	if runtime.GOOS != "windows" {
		if err := os.Link(filepath.Join(root, "top.bin"), filepath.Join(root, "a", "hard.bin")); err != nil {
			t.Fatal(err)
		}
		if got := dirBytes(root); got != 15 {
			t.Fatalf("dirBytes = %d，硬链接应按 inode 去重仍为 15", got)
		}
	}
	if got := dirBytes(filepath.Join(root, "missing")); got != 0 {
		t.Fatalf("不存在的目录应为 0，得到 %d", got)
	}
}

func TestNextRetentionSweepIsDailyAtThree(t *testing.T) {
	loc := time.FixedZone("CST", 8*3600)
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, loc)
	if got := nextRetentionSweep(now); !got.Equal(time.Date(2026, 12, 29, 3, 0, 0, 0, loc)) {
		t.Fatalf("next = %v，应为次日 03:00", got)
	}
	now = time.Date(2026, 12, 28, 1, 0, 0, 0, loc)
	if got := nextRetentionSweep(now); !got.Equal(time.Date(2026, 12, 28, 3, 0, 0, 0, loc)) {
		t.Fatalf("next = %v，应为当日 03:00", got)
	}
	now = time.Date(2026, 12, 28, 3, 0, 0, 0, loc)
	if got := nextRetentionSweep(now); !got.Equal(time.Date(2026, 12, 29, 3, 0, 0, 0, loc)) {
		t.Fatalf("恰好 03:00 时应排到次日，得到 %v", got)
	}
}

func (e *cleanOutcomeEnv) writeTaskFile(t *testing.T, taskID, rel, content string) {
	t.Helper()
	p := filepath.Join(e.s.cfg.StorageRoot, taskID, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func (e *cleanOutcomeEnv) runner(t *testing.T, k domain.RunnerKey) *store.RunnerRun {
	t.Helper()
	rr, err := e.st.RunnerRuns.Get(context.Background(), nil, k)
	if err != nil {
		t.Fatalf("RunnerRuns.Get %v: %v", k, err)
	}
	return rr
}

// 结束时精确判定：Task 目录超过配额的 Runner 不得落 succeeded，而是 ARTIFACT_QUOTA_EXCEEDED。
func TestIT_ArtifactQuotaExceededOnFinish(t *testing.T) {
	env := newCleanOutcomeEnv(t)
	ctx := context.Background()
	taskID, clean := env.mkTask(t, "quota-finish")
	rr := env.runner(t, clean)
	outcome := ports.JobOutcome{Phase: "succeeded", Handle: ports.JobHandle{JobName: "job-" + clean.ID()}}

	// 对照：配额充足时正常成功。
	env.s.cfg.ArtifactMaxBytes = 1 << 20
	env.writeTaskFile(t, taskID, "runners/x/output/result.json", `{"status":"succeeded"}`)
	if err := env.s.finishSucceeded(ctx, rr, outcome, intPtr(0)); err != nil {
		t.Fatalf("finishSucceeded: %v", err)
	}
	if got := env.runner(t, clean); got.Status != string(domain.RunnerSucceeded) {
		t.Fatalf("配额充足时 clean 应成功，实际 %s", got.Status)
	}

	// 配额 1 字节：同样的产物必须改判 ARTIFACT_QUOTA_EXCEEDED（不可重试）。
	taskID, clean = env.mkTask(t, "quota-finish-exceeded")
	rr = env.runner(t, clean)
	env.s.cfg.ArtifactMaxBytes = 1
	env.writeTaskFile(t, taskID, "runners/x/output/result.json", `{"status":"succeeded"}`)
	if err := env.s.finishSucceeded(ctx, rr, outcome, intPtr(0)); err != nil {
		t.Fatalf("finishSucceeded: %v", err)
	}
	got := env.runner(t, clean)
	if got.Status != string(domain.RunnerFailed) || got.ErrorCode == nil || *got.ErrorCode != domain.CodeArtifactQuotaExceeded {
		t.Fatalf("超限 clean 应 failed(%s)，实际 %s / %v", domain.CodeArtifactQuotaExceeded, got.Status, got.ErrorCode)
	}
	var f domain.Failure
	if err := json.Unmarshal(got.Error, &f); err != nil || f.Retryable {
		t.Fatalf("ARTIFACT_QUOTA_EXCEEDED 应不可重试并带详情：%v %s", err, got.Error)
	}
	failed := env.eventsOf(t, taskID, domain.EventCleanupFailed)
	if len(failed) != 1 || failed[0]["error_code"] != domain.CodeArtifactQuotaExceeded {
		t.Errorf("cleanup_failed 事件应带 error_code=%s：%+v", domain.CodeArtifactQuotaExceeded, failed)
	}
}

// 执行期扫描：运行中的 Task 目录超过配额 → 删 Job 并落 ARTIFACT_QUOTA_EXCEEDED，而不是等它自己结束。
func TestIT_ArtifactQuotaScanStopsRunningRunner(t *testing.T) {
	env := newCleanOutcomeEnv(t)
	ctx := context.Background()
	taskID, clean := env.mkTask(t, "quota-scan")
	env.s.cfg.ArtifactMaxBytes = 64

	env.s.enforceArtifactQuota(ctx)
	if got := env.runner(t, clean); got.Status != string(domain.RunnerRunning) {
		t.Fatalf("未超限时运行中的 clean 不应被动（%s）", got.Status)
	}

	env.writeTaskFile(t, taskID, "runners/x/output/huge.bin", "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
	env.s.enforceArtifactQuota(ctx)
	got := env.runner(t, clean)
	if got.Status != string(domain.RunnerFailed) || got.ErrorCode == nil || *got.ErrorCode != domain.CodeArtifactQuotaExceeded {
		t.Fatalf("超限后运行中的 clean 应 failed(%s)，实际 %s / %v", domain.CodeArtifactQuotaExceeded, got.Status, got.ErrorCode)
	}
}

// 保留期清理：只删「终态且超期」的 Task 目录；未超期 / 非终态的不动；同一 Task 只清一次；
// 事件、索引删除、审计在同一事务里。
func TestIT_RetentionSweepPurgesOnlyExpiredTerminalTasks(t *testing.T) {
	env := newCleanOutcomeEnv(t)
	ctx := context.Background()
	env.s.cfg.RetentionDays = 30

	expired := env.terminalTaskWithFailedClean(t, "retention-expired")
	fresh := env.terminalTaskWithFailedClean(t, "retention-fresh")
	_, runningClean := env.mkTask(t, "retention-running")
	running := runningClean.TaskID
	for _, id := range []string{expired, fresh, running} {
		env.writeTaskFile(t, id, "report.json", `{"a":1}`)
		if err := env.st.Artifacts.UpsertBatch(ctx, nil, id, []store.Artifact{{TaskID: id, Path: "report.json", SizeBytes: 7, Kind: "report"}}); err != nil {
			t.Fatalf("UpsertBatch %s: %v", id, err)
		}
	}
	// 把 expired 与 running 的时间都拨回 40 天前：running 仍是非终态，不得被清理。
	conn, err := pgx.Connect(ctx, env.dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	old := time.Now().Add(-40 * 24 * time.Hour)
	submitted := old.Add(-time.Hour) // tasks_finished_ck: finished_at >= submitted_at
	if _, err := conn.Exec(ctx, `UPDATE tasks SET submitted_at = $1, finished_at = $2 WHERE id = $3`, submitted, old, expired); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, `UPDATE tasks SET submitted_at = $1, finished_at = $2 WHERE id = $3`, submitted, old, running); err != nil {
		t.Fatal(err)
	}

	env.s.sweepRetention(ctx)

	assertPurged := func(id string, want bool) {
		t.Helper()
		_, statErr := os.Stat(filepath.Join(env.s.cfg.StorageRoot, id))
		purged := os.IsNotExist(statErr)
		if purged != want {
			t.Errorf("task %s 目录 purged=%v，应为 %v（stat err=%v）", id, purged, want, statErr)
		}
		rows, err := env.st.Artifacts.ListByTask(ctx, nil, id)
		if err != nil {
			t.Fatal(err)
		}
		if want && len(rows) != 0 {
			t.Errorf("task %s 的产物索引应随目录删除，仍有 %d 行", id, len(rows))
		}
		if !want && len(rows) != 1 {
			t.Errorf("task %s 的产物索引不应被动，现有 %d 行", id, len(rows))
		}
		events := env.eventsOf(t, id, domain.EventRetentionPurged)
		if want && len(events) != 1 {
			t.Errorf("task %s 应恰好有一条 retention_purged 事件：%+v", id, events)
		}
		if !want && len(events) != 0 {
			t.Errorf("task %s 不应有 retention_purged 事件：%+v", id, events)
		}
		task, err := env.st.Tasks.Get(ctx, nil, id)
		if err != nil {
			t.Fatal(err)
		}
		if want && task.Status == "" {
			t.Errorf("清理不删除 Task 行")
		}
	}
	assertPurged(expired, true)
	assertPurged(fresh, false)
	assertPurged(running, false)

	// 审计：成功一条 result=ok；没有 rejected。
	var okCount, rejected int
	rows, err := conn.Query(ctx, `SELECT detail->>'result' FROM audit_log WHERE action = $1 AND object_id = $2`, retentionAction, expired)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var r *string
		if err := rows.Scan(&r); err != nil {
			t.Fatal(err)
		}
		if r != nil && *r == "ok" {
			okCount++
		} else {
			rejected++
		}
	}
	rows.Close()
	if okCount != 1 || rejected != 0 {
		t.Errorf("审计应有 1 条 ok / 0 条 rejected，实际 %d / %d", okCount, rejected)
	}

	// 再跑一轮：已清理的 Task 不会重复处理（事件已存在）。
	env.s.sweepRetention(ctx)
	assertPurged(expired, true)
}
