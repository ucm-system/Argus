package report

import (
	"strings"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

// issue #343：report.md 的产物指引必须指向 artifacts API / files?path= 的新布局，
// 不能再把读者引到已经不存在的 attempts/<n>/runners/<seq>/ 目录。
func TestBuildReportMarkdownArtifactGuidance(t *testing.T) {
	b := &store.TaskReportBundle{
		Task: &store.Task{ID: "t-20261216-0001", Name: "report-md", Status: string(domain.TaskSucceeded)},
		Runners: []store.RunnerRun{{
			Seq: 1, Name: "acc", Role: domain.RoleTest, Status: string(domain.RunnerSucceeded),
		}},
	}
	md := buildReportMarkdown(b, time.Date(2026, 12, 16, 0, 0, 0, 0, time.UTC))

	for _, want := range []string{
		"GET /api/v1/tasks/{task_id}/artifacts",
		"GET /api/v1/tasks/{task_id}/files?path=<path>",
		"runners/<runner>/",
		"result.json / result.html / result.csv",
		"raw/",
		"logs/",
	} {
		if !strings.Contains(md, want) {
			t.Fatalf("report.md 缺少产物指引 %q：\n%s", want, md)
		}
	}
	for _, old := range []string{"attempts/", "attempts/<n>", "runners/<seq>/"} {
		if strings.Contains(md, old) {
			t.Fatalf("report.md 不应再包含旧布局指引 %q：\n%s", old, md)
		}
	}
}
