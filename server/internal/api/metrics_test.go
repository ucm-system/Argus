package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/config"
)

// argus_cleanup_failures_total 由编排层每发一次 cleanup_failed 事件递增（Options.OnCleanupFailed）；
// /metrics 原样暴露进程内计数，不去扫 state_events（2026-12 审计 P1-03）。
func TestMetricsExposesCleanupFailuresCounter(t *testing.T) {
	reg := NewMetricsRegistry()
	srv := &Server{cfg: &config.Config{}, metrics: reg, now: func() time.Time { return time.Unix(0, 0) }}

	rec := httptest.NewRecorder()
	srv.handleMetrics(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("/metrics = %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), metricCleanupFailures+" 0\n") {
		t.Fatalf("初始应暴露 %s 0：\n%s", metricCleanupFailures, rec.Body.String())
	}

	reg.IncCleanupFailures()
	reg.IncCleanupFailures()
	rec = httptest.NewRecorder()
	srv.handleMetrics(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if !strings.Contains(rec.Body.String(), metricCleanupFailures+" 2\n") {
		t.Fatalf("两次 cleanup_failed 后应暴露 %s 2：\n%s", metricCleanupFailures, rec.Body.String())
	}
}

// openapi /metrics 承诺的指标名必须全部出现在输出里（抓取后的名字契约，2026-12 审计 P2-10）。
func TestMetricsExpositionUsesContractNames(t *testing.T) {
	srv := &Server{cfg: &config.Config{APIPrefix: "/api/v1", MetricsEnabled: true},
		metrics: newMetricsRegistry(), now: func() time.Time { return time.Unix(0, 0) }}
	rec := httptest.NewRecorder()
	srv.handleMetrics(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	body := rec.Body.String()
	if strings.Contains(body, "testplane_") {
		t.Fatalf("输出仍有 testplane_* 旧名：\n%s", body)
	}
	for _, name := range []string{
		"argus_http_requests_total", "argus_audit_rejected_written_total", "argus_audit_rejected_dropped_total",
		"argus_audit_rejected_failed_total", "argus_audit_rejected_suppressed_total", "argus_cleanup_failures_total",
		"argus_up", "argus_metrics_scrape_timestamp_seconds",
	} {
		if !strings.Contains(body, name+" ") && !strings.Contains(body, name+"{") {
			t.Errorf("输出缺少契约指标 %s：\n%s", name, body)
		}
	}
}
