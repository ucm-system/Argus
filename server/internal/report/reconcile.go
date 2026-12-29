package report

import (
	"context"
	"fmt"
	"path/filepath"
	"time"
)

// 报告生成的恢复路径（2026-12 审计 P2-02）。WriteTaskReport 由 Task 终态钩子 fire-and-forget 调用：
// 此前写盘失败只留一条日志，没有任何重试，也没有启动对账——report.json 一旦没写成，报告接口就永远 404。

// EventReportWritten / ReportWrittenPayload 与 report.written 事件的口径（载荷只带文件名，不带绝对路径）。
const EventReportWritten = "report.written"

// ReportWrittenPayload 是 report.written 事件的载荷。
func ReportWrittenPayload(reportPath string) map[string]any {
	return map[string]any{"path": filepath.Base(filepath.Clean(reportPath))}
}

// DefaultReportRetries / defaultReportBackoff 是有界重试的默认参数：瞬时故障（NFS 抖动、
// 目标被短暂占用）大多在几次内恢复；超过次数仍失败交给周期对账兜底，而不是无限重试。
const DefaultReportRetries = 3

var defaultReportBackoff = []time.Duration{time.Second, 3 * time.Second, 9 * time.Second}

// WriteTaskReportRetry 是带退避的有界重试包装；ctx 取消立即停止。
func (w *Writer) WriteTaskReportRetry(ctx context.Context, taskID string, retries int, sleep func(ctx context.Context, d time.Duration) error) (string, error) {
	if retries < 0 {
		retries = 0
	}
	if sleep == nil {
		sleep = sleepContext
	}
	return withRetry(ctx, retries, sleep, func() (string, error) { return w.WriteTaskReport(ctx, taskID) })
}

// withRetry 是通用的有界退避重试：fn 成功或用尽次数即返回；ctx 取消时返回 ctx 错误。
func withRetry(ctx context.Context, retries int, sleep func(context.Context, time.Duration) error, fn func() (string, error)) (string, error) {
	var (
		path string
		err  error
	)
	for attempt := 0; ; attempt++ {
		path, err = fn()
		if err == nil || attempt >= retries {
			return path, err
		}
		backoff := defaultReportBackoff[len(defaultReportBackoff)-1]
		if attempt < len(defaultReportBackoff) {
			backoff = defaultReportBackoff[attempt]
		}
		if serr := sleep(ctx, backoff); serr != nil {
			return "", serr
		}
	}
}

func sleepContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// ReconcileMissingReports 为「已终态但没有 report.written 事件」的 Task 补建报告（最多 limit 个）。
// 进程启动时与周期对账各调用一次：进程在报告写盘中途崩溃、或连续重试都失败的 Task 由此收口。
// 返回成功补建的数量；单个 Task 失败只记日志，不中断其余 Task。
func (w *Writer) ReconcileMissingReports(ctx context.Context, limit int) (int, error) {
	if w.Store == nil {
		return 0, fmt.Errorf("report: writer 缺少 store")
	}
	taskIDs, err := w.Store.Tasks.ListMissingReports(ctx, nil, limit)
	if err != nil {
		return 0, err
	}
	done := 0
	for _, taskID := range taskIDs {
		if ctx.Err() != nil {
			return done, ctx.Err()
		}
		path, err := w.WriteTaskReportRetry(ctx, taskID, 1, nil)
		if err != nil {
			w.warn("report: 补建报告失败（下一轮对账再试）", "task_id", taskID, "err", err)
			continue
		}
		if _, err := w.Store.EmitTaskEvent(ctx, taskID, EventReportWritten, ReportWrittenPayload(path), "system:report"); err != nil {
			w.warn("report: 补建后写 report.written 事件失败", "task_id", taskID, "err", err)
			continue
		}
		done++
	}
	return done, nil
}

func (w *Writer) warn(msg string, kv ...any) {
	if w.Logger != nil {
		w.Logger.Warn(msg, kv...)
	}
}
