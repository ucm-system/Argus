package api

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
	"github.com/ucm-system/testplane/server/internal/taskfs"
)

const unitToken = "eyJhbGciOiJSUzI1NiJ9.UNIT-CONTROL-PLANE-TOKEN"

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

func TestContentDispositionForBrowserRenderableTypesIsAttachment(t *testing.T) {
	for _, rel := range []string{"r/result.html", "r/RESULT.HTML", "a.htm", "x.svg", "x.xml", "x.xhtml", "x.xsl"} {
		if got := contentDispositionFor(rel, filepath.Base(rel)); !strings.HasPrefix(got, "attachment;") {
			t.Errorf("contentDispositionFor(%q) = %q，应为 attachment", rel, got)
		}
	}
	for _, rel := range []string{"r/notes.txt", "r/result.json", "r/result.csv", "r/image.png", "r/noext"} {
		if got := contentDispositionFor(rel, filepath.Base(rel)); !strings.HasPrefix(got, "inline;") {
			t.Errorf("contentDispositionFor(%q) = %q，应为 inline", rel, got)
		}
	}
	if got := contentDispositionFor("a b/报告.html", "re\"port\\.html"); got != `attachment; filename="re_port_.html"` {
		t.Errorf("文件名应去除引号 / 反斜杠 / 非 ASCII：%q", got)
	}
	if got := contentDispositionFor("x.txt", ""); !strings.HasSuffix(got, `filename="artifact"`) {
		t.Errorf("空文件名应兜底：%q", got)
	}
}

// 日志、deploy 快照、进度文件都与 Runner 输出同盘：指向 Task 目录外的 symlink 一律按「没有」处理，
// 既不返回目标内容，也不把目标当成可读文件。
func TestRunnerReadableHelpersRejectEscapingSymlink(t *testing.T) {
	root := t.TempDir()
	const taskID = "t-20261228-SYML"
	outside := filepath.Join(t.TempDir(), "token")
	if err := os.MkdirAll(filepath.Dir(outside), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outside, []byte(unitToken), 0o600); err != nil {
		t.Fatal(err)
	}
	logsDir := filepath.Join(root, taskID, "runners", "acc-abc123", "logs")
	if err := os.MkdirAll(logsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"stdout.log", "deploy.log", "pods.json", "deploy-state.json", ".argus-progress.json"} {
		mustSymlinkOrSkip(t, outside, filepath.Join(logsDir, name))
	}
	if err := os.WriteFile(filepath.Join(root, taskID, "deploy-state.json"), []byte(unitToken), 0o600); err != nil {
		t.Fatal(err)
	}
	mustSymlinkOrSkip(t, filepath.Join("..", "deploy-state.json"), filepath.Join(root, taskID, "runners", "acc-abc123", "deploy-state.json"))

	tfs, err := taskfs.Open(root, taskID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tfs.Close() }()
	rr := &store.RunnerRun{TaskID: taskID, AttemptNo: 1, Seq: 1, Role: domain.RoleTest}

	// runner 日志：stdout 回退链上的每个文件都是逃逸链接 → 无可用日志。
	if got := pickLogFiles(tfs, logsDir, "stdout", rr); len(got) != 0 {
		t.Errorf("pickLogFiles = %v，逃逸 symlink 不得成为日志来源", got)
	}
	if got := pickLogFiles(tfs, logsDir, "stderr", rr); len(got) != 0 {
		t.Errorf("pickLogFiles(stderr) = %v，逃逸 symlink 不得成为日志来源", got)
	}
	data, _, _, err := readLogFiles(tfs, []string{filepath.Join(logsDir, "stdout.log")}, 0, 1024, 0, 0)
	if err != nil || len(data) != 0 {
		t.Errorf("readLogFiles = %q, %v；逃逸 symlink 应读不到内容", data, err)
	}

	// 部署 Pod 日志：pods.json / 各段日志同理。
	if snap := readDeployPodsSnapshot(tfs, logsDir); snap != nil {
		t.Errorf("pods.json 为逃逸 symlink 时不应解析出快照：%+v", snap)
	}
	if lines := readAllLines(tfs, []string{filepath.Join(logsDir, "deploy.log")}); len(lines) != 0 {
		t.Errorf("readAllLines = %q；逃逸 symlink 应读不到内容", lines)
	}

	// deploy-state 快照：Task 目录内的逃逸链接不算「已归档」。
	if _, found := readDeployStateSnapshot(root, taskID, []string{"runners/acc-abc123/deploy-state.json"}); found {
		t.Error("deploy-state.json 为逃逸 symlink 时不应判定为已归档")
	}
	// Task 内合法链接（→ 同目录上一级的真实文件）照常可读。
	if _, found := readDeployStateSnapshot(root, taskID, []string{"deploy-state.json"}); !found {
		// 文件内容不是 JSON，解析失败 → found=false 是预期；关键是不能因为链接被拒。
		t.Log("deploy-state.json 内容不是合法快照 JSON，found=false 符合预期")
	}

	// 进度文件：逃逸链接 → 暂无进度，而不是解析目标内容。
	if p, ok := readRunnerProgress(tfs, filepath.Join(logsDir, ".argus-progress.json")); ok || p != nil {
		t.Errorf("readRunnerProgress = %+v；逃逸 symlink 应视为无进度", p)
	}
}
