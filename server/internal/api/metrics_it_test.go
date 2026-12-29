package api

import (
	"net/http"
	"strings"
	"testing"
)

// AG_METRICS_ENABLED=false 时 /metrics 不注册；开启后输出 openapi 承诺的全部指标名
// （2026-12 审计 P2-10：此前开关不生效，且实现输出 testplane_* 与契约不符）。
func TestIT_MetricsSwitchAndContractNames(t *testing.T) {
	srv, _, cleanup := integrationServer(t)
	defer cleanup()

	// integrationServer 的配置未开开关：端点不存在。
	if rec := srv.do(t, http.MethodGet, "/metrics", ""); rec.Code != http.StatusNotFound {
		t.Fatalf("AG_METRICS_ENABLED 未开启时 /metrics 应 404，实际 %d", rec.Code)
	}

	srv.cfg.MetricsEnabled = true
	rec := srv.do(t, http.MethodGet, "/metrics", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("/metrics = %d %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	if strings.Contains(body, "testplane_") {
		t.Fatalf("输出仍有 testplane_* 旧名：\n%s", body)
	}
	for _, name := range []string{
		"argus_http_requests_total", "argus_audit_rejected_written_total", "argus_audit_rejected_dropped_total",
		"argus_audit_rejected_failed_total", "argus_audit_rejected_suppressed_total", "argus_cleanup_failures_total",
		"argus_up", "argus_metrics_scrape_timestamp_seconds",
		// DB 类（integrationServer 带真实库）
		"argus_tasks_total", "argus_attempts_active", "argus_endpoint_leases", "argus_queue_waiting",
		"argus_queue_depth", "argus_runner_failures_total", "argus_precheck_failures_total",
		"argus_executor_errors_total", "argus_deploy_state_blocked_total",
		"argus_runner_duration_seconds_sum", "argus_runner_duration_seconds_count",
	} {
		if !strings.Contains(body, name+" ") && !strings.Contains(body, name+"{") {
			t.Errorf("输出缺少契约指标 %s", name)
		}
	}
	if strings.Contains(body, "argus_db_metrics_error") {
		t.Errorf("DB 采样不应失败：\n%s", body)
	}
}
