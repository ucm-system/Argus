package store

import (
	"context"
	"fmt"
)

// MetricsSnapshot 是 /metrics 需要的库内计数（一次采样若干聚合查询；都走
// task_runners(status, seq) / tasks(status) 索引，不做全表扫描）。
type MetricsSnapshot struct {
	TasksByStatus   map[string]int
	RunnersActive   int
	AttemptsActive  int
	Leases          int
	WaitingByReason map[string]int
	// QueueDepth 是 queued 的执行记录数（WaitingByReason 之和），契约名 argus_queue_depth。
	QueueDepth int
	// RunnerFailuresByCode：终态为 failed/timeout 的执行记录数，按 error_code 分组
	// （契约 argus_runner_failures_total{code}）。历史累计，不是速率。
	RunnerFailuresByCode map[string]int
	// PrecheckFailures / ExecutorErrors / DeployBlocked 是 RunnerFailuresByCode 的三个口径：
	// role=pre_check / error_code 以 EXECUTOR_ 开头 / DEPLOY_BLOCKED。
	PrecheckFailures int64
	ExecutorErrors   int64
	DeployBlocked    int64
	// RunnerDurationSum / RunnerDurationCount：已结束执行记录的运行时长（秒）合计与条数，
	// 暴露为 argus_runner_duration_seconds_sum / _count（summary 形态，无分位数）。
	RunnerDurationSum   float64
	RunnerDurationCount int64
}

// MetricsSnapshot 采样当前计数。只读、不走事务：/metrics 是运维端点，
// 单条查询失败只影响对应指标（由调用方决定是否降级）。
func (s *Store) MetricsSnapshot(ctx context.Context) (*MetricsSnapshot, error) {
	out := &MetricsSnapshot{
		TasksByStatus:        map[string]int{},
		WaitingByReason:      map[string]int{},
		RunnerFailuresByCode: map[string]int{},
	}
	rows, err := s.pool.Query(ctx, `SELECT status, count(*) FROM tasks GROUP BY status`)
	if err != nil {
		return nil, fmt.Errorf("store: metrics tasks: %w", err)
	}
	for rows.Next() {
		var st string
		var n int
		if err := rows.Scan(&st, &n); err != nil {
			rows.Close()
			return nil, fmt.Errorf("store: scan metrics tasks: %w", err)
		}
		out.TasksByStatus[st] = n
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: metrics tasks: %w", err)
	}

	if err := s.pool.QueryRow(ctx, `
		SELECT count(*) FROM task_runners WHERE status IN ('preparing','running')`).
		Scan(&out.RunnersActive); err != nil {
		return nil, fmt.Errorf("store: metrics active runners: %w", err)
	}
	if err := s.pool.QueryRow(ctx, `
		SELECT count(*) FROM task_attempts WHERE status = 'running'`).
		Scan(&out.AttemptsActive); err != nil {
		return nil, fmt.Errorf("store: metrics active attempts: %w", err)
	}
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM endpoint_leases`).
		Scan(&out.Leases); err != nil {
		return nil, fmt.Errorf("store: metrics leases: %w", err)
	}
	rows, err = s.pool.Query(ctx, `
		SELECT COALESCE(waiting_reason, 'unknown'), count(*)
		  FROM task_runners WHERE status = 'queued' GROUP BY 1`)
	if err != nil {
		return nil, fmt.Errorf("store: metrics waiting: %w", err)
	}
	for rows.Next() {
		var reason string
		var n int
		if err := rows.Scan(&reason, &n); err != nil {
			rows.Close()
			return nil, fmt.Errorf("store: scan metrics waiting: %w", err)
		}
		out.WaitingByReason[reason] = n
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: metrics waiting: %w", err)
	}
	for _, n := range out.WaitingByReason {
		out.QueueDepth += n
	}

	// 失败按 error_code 分组，并顺带派生 pre_check / executor / deploy_blocked 三个口径。
	rows, err = s.pool.Query(ctx, `
		SELECT COALESCE(error_code, 'UNKNOWN'), count(*),
		       count(*) FILTER (WHERE role = 'pre_check'),
		       count(*) FILTER (WHERE COALESCE(error_code, '') LIKE 'EXECUTOR_%'),
		       count(*) FILTER (WHERE error_code = 'DEPLOY_BLOCKED')
		  FROM task_runners
		 WHERE status IN ('failed', 'timeout')
		 GROUP BY 1`)
	if err != nil {
		return nil, fmt.Errorf("store: metrics runner failures: %w", err)
	}
	for rows.Next() {
		var code string
		var n, precheck, executor, blocked int64
		if err := rows.Scan(&code, &n, &precheck, &executor, &blocked); err != nil {
			rows.Close()
			return nil, fmt.Errorf("store: scan metrics runner failures: %w", err)
		}
		out.RunnerFailuresByCode[code] = int(n)
		out.PrecheckFailures += precheck
		out.ExecutorErrors += executor
		out.DeployBlocked += blocked
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: metrics runner failures: %w", err)
	}

	if err := s.pool.QueryRow(ctx, `
		SELECT COALESCE(sum(EXTRACT(EPOCH FROM (finished_at - started_at))), 0), count(*)
		  FROM task_runners
		 WHERE status IN ('succeeded', 'failed', 'timeout', 'canceled')
		   AND started_at IS NOT NULL AND finished_at IS NOT NULL AND finished_at >= started_at`).
		Scan(&out.RunnerDurationSum, &out.RunnerDurationCount); err != nil {
		return nil, fmt.Errorf("store: metrics runner duration: %w", err)
	}
	return out, nil
}
