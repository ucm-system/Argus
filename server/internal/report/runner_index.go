package report

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"

	"github.com/jackc/pgx/v5"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

// IndexRunnerArtifacts 增量扫描单个 Runner 的产物目录并写入 artifacts 索引（#390）。
//
// Runner 达到终态后即可调用：只扫描该执行记录自己的输出目录（以及它的输入/导出落档），
// 不触碰同 Task 其它 Runner 的行；按 (task_id, path) 幂等 upsert，因此重复调用、与 Task
// 终态报告的全量重建交错都不会产生重复行。索引是派生数据，调用方失败时只记日志即可。
func (w *Writer) IndexRunnerArtifacts(ctx context.Context, taskID string, attemptNo, seq int) error {
	if w.Store == nil {
		return fmt.Errorf("report: writer 缺少 store")
	}
	if w.Root == "" || taskID == "" || attemptNo <= 0 || seq <= 0 {
		return nil
	}
	k := domain.RunnerKey{TaskID: taskID, AttemptNo: attemptNo, Seq: seq}
	rr, err := w.Store.RunnerRuns.Get(ctx, nil, k)
	if err != nil {
		return fmt.Errorf("report: 读 runner %s: %w", k.ID(), err)
	}
	root := filepath.Join(w.Root, taskID)
	dirs, exportRef := runnerArtifactPaths(root, rr)
	return w.Store.InTx(ctx, func(tx pgx.Tx) error {
		// 与 Task 终态全量重建共用同一把 Task 级事务咨询锁，并把扫描放进临界区：
		// 否则全量路径「先扫盘、再 DELETE+重插」可能删掉快照后增量提交的晚到文件（#390 评审）。
		if err := lockArtifactIndex(ctx, tx, taskID); err != nil {
			return err
		}
		rows := collectRunnerArtifacts(root, taskID, dirs, exportRef, *rr)
		if len(rows) == 0 {
			return nil
		}
		return w.Store.Artifacts.UpsertItems(ctx, tx, rows)
	})
}

// lockArtifactIndex 串行化同一 Task 的增量/全量产物索引（跨连接、跨 Writer 生效）。
// 必须在扫描文件之前取得，直到事务提交/回滚才释放；因此：
//   - 全量重建先拿到锁：扫描时晚到文件已落盘就进快照，之后到达的增量会等全量提交后再 upsert；
//   - 增量先拿到锁：全量重建等待其提交后再扫描/DELETE+重插，不会删除晚到行。
func lockArtifactIndex(ctx context.Context, tx pgx.Tx, taskID string) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, taskID); err != nil {
		return fmt.Errorf("report: lock artifact index for %s: %w", taskID, err)
	}
	return nil
}

// runnerArtifactPaths 返回该执行记录按磁盘布局对应的扫描目录与 exports 落档引用。
// 新布局（attempt=1 且 input_ref 以 input/ 开头）：runners/<name>/ 与 input/<name>/；
// 旧布局：attempts/<n>/runners/<seq>/ 与 attempts/<n>/input/<seq>/。
func runnerArtifactPaths(root string, rr *store.RunnerRun) (dirs []string, exportRef string) {
	if name := artifactpath.NameForLayout(rr.AttemptNo, rr.InputRef, rr.Name); name != "" {
		dirs = append(dirs,
			filepath.Join(root, filepath.FromSlash(artifactpath.RunnerDir(name))),
			filepath.Join(root, filepath.FromSlash(artifactpath.InputDir(name))))
	} else {
		base := filepath.Join(root, "attempts", strconv.Itoa(rr.AttemptNo))
		dirs = append(dirs,
			filepath.Join(base, "runners", strconv.Itoa(rr.Seq)),
			filepath.Join(base, "input", strconv.Itoa(rr.Seq)))
	}
	if rr.InputRef != "" {
		// input_ref 是任务目录相对路径（尾部可能带 /），比按布局推导更贴近实际落盘位置。
		in := filepath.Join(root, filepath.FromSlash(rr.InputRef))
		dirs[1] = in
	}
	if rr.ExportsRef != nil && *rr.ExportsRef != "" {
		exportRef = filepath.ToSlash(*rr.ExportsRef)
	}
	return dirs, exportRef
}

// collectRunnerArtifacts 扫描给定目录（不存在/不可读时跳过）并产出去重后的索引行。
func collectRunnerArtifacts(root, taskID string, dirs []string, exportRef string, rr store.RunnerRun) []store.Artifact {
	seen := map[string]bool{}
	var rows []store.Artifact
	addPath := func(path string) {
		if filepath.Base(path) == ".argus-progress.json" {
			return // 实时进度侧通道，不是交付产物（与全量重建同口径）
		}
		// Lstat：symlink 不是交付产物（可能与全量重建同口径，见 indexArtifacts），不跟随、不入索引。
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			return
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return
		}
		rel = filepath.ToSlash(rel)
		if rel == "." || rel == ".." || len(rel) >= 3 && rel[:3] == "../" || seen[rel] {
			return
		}
		seen[rel] = true
		att, seq := rr.AttemptNo, rr.Seq
		rows = append(rows, store.Artifact{
			TaskID:    taskID,
			AttemptNo: &att,
			RunnerSeq: &seq,
			Path:      rel,
			SizeBytes: info.Size(),
			Kind:      classifyArtifact(rel),
			MTime:     ptrTime(info.ModTime()),
		})
	}
	for _, dir := range dirs {
		_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
			if err != nil || d == nil || d.IsDir() {
				return nil
			}
			addPath(path)
			return nil
		})
	}
	if exportRef != "" {
		addPath(filepath.Join(root, filepath.FromSlash(exportRef)))
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Path < rows[j].Path })
	return rows
}
