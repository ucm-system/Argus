package main

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/ucm-system/testplane/server/internal/report"
)

// issue #352：report.written 的 payload 只带 Task 目录内的相对路径，不泄露绝对存储路径。
func TestReportWrittenPayloadIsTaskRelative(t *testing.T) {
	root := t.TempDir()
	abs := filepath.Join(root, "t-20261216-0001", "report.json")
	payload := report.ReportWrittenPayload(abs)
	got, _ := payload["path"].(string)
	if got != "report.json" {
		t.Fatalf("payload.path = %q，应为 report.json", got)
	}
	if strings.Contains(got, root) || filepath.IsAbs(got) || strings.ContainsAny(got, `/\`) {
		t.Fatalf("payload.path 不能是绝对路径或含目录：%q", got)
	}
}
