package api

import (
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/ucm-system/testplane/server/internal/domain"
)

// metricsRegistry 是手写的 Prometheus 指标登记处（不引 client_golang）：
// 计数在进程内原子累加，采样时再拼文本 exposition（07 §5.5）。
type metricsRegistry struct {
	mu   sync.RWMutex
	http map[httpKey]*atomic.Int64
	// cleanupFailures 是 cleanup_failed 事件计数（编排层每发一次事件调一次 IncCleanupFailures）。
	cleanupFailures atomic.Int64
}

type httpKey struct {
	method string
	code   int
}

func newMetricsRegistry() *metricsRegistry {
	return &metricsRegistry{http: map[httpKey]*atomic.Int64{}}
}

// NewMetricsRegistry 供进程装配（cmd/argusd）在编排层与 HTTP 层之间共享同一份计数器；
// 只经 api.New 构造服务时不必调用（Deps.Metrics 为 nil 会自动创建）。
func NewMetricsRegistry() *MetricsRegistry { return newMetricsRegistry() }

// MetricsRegistry 是 metricsRegistry 的对外名字（Deps.Metrics / cmd 装配引用它）。
type MetricsRegistry = metricsRegistry

// IncCleanupFailures 记一次 cleanup_failed（service-clean 未成功拆除服务：失败、超时、取消兜底、重放失败）。
func (m *metricsRegistry) IncCleanupFailures() { m.cleanupFailures.Add(1) }

// 拒绝审计管道的指标名（issue #40-6）。名字只在这里定义一次：
// exposition 与测试都引用同一组常量，改名后测试会跟着变（不会"改了名测试还绿"）。
// v2 品牌更名：testplane_* → argus_*（openapi /metrics 描述）。
const (
	metricAuditRejectedWritten    = "argus_audit_rejected_written_total"
	metricAuditRejectedDropped    = "argus_audit_rejected_dropped_total"
	metricAuditRejectedFailed     = "argus_audit_rejected_failed_total"
	metricAuditRejectedSuppressed = "argus_audit_rejected_suppressed_total"
	metricCleanupFailures         = "argus_cleanup_failures_total"
)

func (m *metricsRegistry) observeHTTP(method string, code int) {
	k := httpKey{method, code}
	m.mu.RLock()
	c := m.http[k]
	m.mu.RUnlock()
	if c != nil {
		c.Add(1)
		return
	}
	m.mu.Lock()
	c = m.http[k]
	if c == nil {
		c = &atomic.Int64{}
		m.http[k] = c
	}
	m.mu.Unlock()
	c.Add(1)
}

func (m *metricsRegistry) httpSnapshot() map[httpKey]int64 {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make(map[httpKey]int64, len(m.http))
	for k, v := range m.http {
		out[k] = v.Load()
	}
	return out
}

// middlewareMetrics 累计 method+status 维度的请求数（复用访问日志的 statusRecorder）。
func (s *Server) middlewareMetrics(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rec, ok := w.(*statusRecorder)
		if !ok {
			rec = &statusRecorder{ResponseWriter: w}
		}
		next.ServeHTTP(rec, r)
		code := rec.status
		if code == 0 {
			code = http.StatusOK
		}
		s.metrics.observeHTTP(r.Method, code)
	})
}

// handleMetrics 是 GET /metrics（不带 /api/v1 前缀，也不参与 SPA fallback）。
// 文本格式手写：DB 采样失败只跳过对应指标，绝不让 /metrics 500。
func (s *Server) handleMetrics(w http.ResponseWriter, r *http.Request) {
	var b strings.Builder
	now := s.now()

	// ---- HTTP 请求计数 ----
	b.WriteString("# HELP argus_http_requests_total HTTP 请求总数（按 method/status 分组）。\n")
	b.WriteString("# TYPE argus_http_requests_total counter\n")
	snap := s.metrics.httpSnapshot()
	keys := make([]httpKey, 0, len(snap))
	for k := range snap {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].method != keys[j].method {
			return keys[i].method < keys[j].method
		}
		return keys[i].code < keys[j].code
	})
	for _, k := range keys {
		fmt.Fprintf(&b, "argus_http_requests_total{method=%q,code=%q} %d\n",
			k.method, strconv.Itoa(k.code), snap[k])
	}

	// ---- DB 计数（采样失败只跳过这一组） ----
	if s.st == nil {
		// 无库（单测 / 只起 HTTP 层）：跳过 DB 类指标。
	} else if stats, err := s.st.MetricsSnapshot(r.Context()); err == nil {
		writeSeriesMetric(&b, "argus_tasks_total", "Task 数量（按状态）。", "status",
			stats.TasksByStatus, taskStatusSeries)
		b.WriteString("# HELP argus_attempts_active 进行中的 Attempt 数（preparing/running）。\n")
		b.WriteString("# TYPE argus_attempts_active gauge\n")
		fmt.Fprintf(&b, "argus_attempts_active %d\n", stats.AttemptsActive)
		b.WriteString("# HELP argus_endpoint_leases 当前端点租约数（互斥槽位占用）。\n")
		b.WriteString("# TYPE argus_endpoint_leases gauge\n")
		fmt.Fprintf(&b, "argus_endpoint_leases %d\n", stats.Leases)
		writeSeriesMetric(&b, "argus_queue_waiting", "排队中的 Task 数（按 waiting_reason）。",
			"reason", stats.WaitingByReason, waitingReasonSeries)
		// ---- openapi /metrics 承诺的其余指标（都由同一次采样派生）----
		line := func(format string, args ...any) { fmt.Fprintf(&b, format+"\n", args...) }
		line("# HELP argus_queue_depth 排队中的执行记录总数（queued）。")
		line("# TYPE argus_queue_depth gauge")
		line("argus_queue_depth %d", stats.QueueDepth)
		writeSeriesMetric(&b, "argus_runner_failures_total", "终态为 failed/timeout 的执行记录累计数（按 error_code）。",
			"code", stats.RunnerFailuresByCode, failureCodeSeries)
		line("# HELP argus_precheck_failures_total pre_check 角色 runner 失败的累计数。")
		line("# TYPE argus_precheck_failures_total counter")
		line("argus_precheck_failures_total %d", stats.PrecheckFailures)
		line("# HELP argus_executor_errors_total 执行层错误（EXECUTOR_* 失败码）累计数。")
		line("# TYPE argus_executor_errors_total counter")
		line("argus_executor_errors_total %d", stats.ExecutorErrors)
		line("# HELP argus_deploy_state_blocked_total 部署被阻塞/超窗（DEPLOY_BLOCKED）的累计数。")
		line("# TYPE argus_deploy_state_blocked_total counter")
		line("argus_deploy_state_blocked_total %d", stats.DeployBlocked)
		// summary 形态（无分位数）：Prometheus 可按 rate(_sum)/rate(_count) 求平均时长。
		line("# HELP argus_runner_duration_seconds 已结束 runner 的运行时长（秒），summary：_sum 累计、_count 条数。")
		line("# TYPE argus_runner_duration_seconds summary")
		line("argus_runner_duration_seconds_sum %.3f", stats.RunnerDurationSum)
		line("argus_runner_duration_seconds_count %d", stats.RunnerDurationCount)
	} else {
		b.WriteString("# argus_db_metrics_error 1（采样失败，只影响 DB 类指标）\n")
	}

	// ---- 接入层拒绝审计管道（issue #40-6：异步有界队列 + 401 聚合）----
	rejectedWritten, rejectedDropped, rejectedFailed, rejectedSuppressed := auditHub.stats()
	b.WriteString("# HELP " + metricAuditRejectedWritten + " 已写入 audit_log 的拒绝审计条数（异步队列消费成功）。\n")
	b.WriteString("# TYPE " + metricAuditRejectedWritten + " counter\n")
	fmt.Fprintf(&b, "%s %d\n", metricAuditRejectedWritten, rejectedWritten)
	b.WriteString("# HELP " + metricAuditRejectedDropped + " 因队列/聚合表满而被丢弃的拒绝审计条数（不阻塞请求）。\n")
	b.WriteString("# TYPE " + metricAuditRejectedDropped + " counter\n")
	fmt.Fprintf(&b, "%s %d\n", metricAuditRejectedDropped, rejectedDropped)
	b.WriteString("# HELP " + metricAuditRejectedFailed + " 异步写 audit_log 失败的条数。\n")
	b.WriteString("# TYPE " + metricAuditRejectedFailed + " counter\n")
	fmt.Fprintf(&b, "%s %d\n", metricAuditRejectedFailed, rejectedFailed)
	b.WriteString("# HELP " + metricAuditRejectedSuppressed + " 401 聚合压掉的重复条数（窗口内同 IP）。\n")
	b.WriteString("# TYPE " + metricAuditRejectedSuppressed + " counter\n")
	fmt.Fprintf(&b, "%s %d\n", metricAuditRejectedSuppressed, rejectedSuppressed)

	b.WriteString("# HELP " + metricCleanupFailures + " cleanup_failed 事件数（service-clean 未成功拆除服务：失败、超时、取消兜底、重放失败）。\n")
	b.WriteString("# TYPE " + metricCleanupFailures + " counter\n")
	fmt.Fprintf(&b, "%s %d\n", metricCleanupFailures, s.metrics.cleanupFailures.Load())

	b.WriteString("# HELP argus_up 进程存活（恒为 1）。\n")
	b.WriteString("# TYPE argus_up gauge\n")
	b.WriteString("argus_up 1\n")
	b.WriteString("# HELP argus_metrics_scrape_timestamp_seconds 本次采样时间戳。\n")
	b.WriteString("# TYPE argus_metrics_scrape_timestamp_seconds gauge\n")
	fmt.Fprintf(&b, "argus_metrics_scrape_timestamp_seconds %d\n", now.Unix())

	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(b.String()))
}

// 指标里的状态维度**全量预置**（即使计数为 0 也输出），让看板不必处理"序列时有时无"。
// 终态部分必须走 domain 的单一真源：手抄一份会在新增状态时静默漏掉（issue #45-5）。
var (
	// taskStatusSeries 是 tasks.status 的 8 值全量（v2：无 deploying/testing/cleanup，D-70）。
	taskStatusSeries = append(
		[]string{"submitted", "queued", "running", "cancelling"},
		sortedCopy(domain.TerminalTaskStatusStrings())...,
	)
	// failureCodeSeries 是 error_code 的全量预置（domain 附录 D 枚举；历史累计，计数为 0 也输出）。
	failureCodeSeries = sortedCopy(func() []string {
		var out []string
		for _, c := range domain.AllCodes() {
			out = append(out, c)
		}
		return out
	}())
	waitingReasonSeries = []string{
		"slot_waiting", "global_limit", "queue_full", "insufficient_resources", "gang_pending",
	}
)

// sortedCopy 复制并排序（domain 返回的顺序不是契约，指标序列要稳定）。
func sortedCopy(in []string) []string {
	out := make([]string, len(in))
	copy(out, in)
	sort.Strings(out)
	return out
}

// writeSeriesMetric 输出 `<name>{<label>="<v>"} n`。
// keys 非 nil 时先按给定顺序补齐（看板要求 6 个 waiting_reason 全在）。
func writeSeriesMetric(b *strings.Builder, name, help, label string, counts map[string]int, keys []string) {
	fmt.Fprintf(b, "# HELP %s %s\n", name, help)
	fmt.Fprintf(b, "# TYPE %s gauge\n", name)
	if keys == nil {
		names := make([]string, 0, len(counts))
		for k := range counts {
			names = append(names, k)
		}
		sort.Strings(names)
		for _, k := range names {
			fmt.Fprintf(b, "%s{%s=%q} %d\n", name, label, k, counts[k])
		}
		return
	}
	for _, k := range keys {
		fmt.Fprintf(b, "%s{%s=%q} %d\n", name, label, k, counts[k])
	}
}
