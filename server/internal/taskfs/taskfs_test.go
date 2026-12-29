package taskfs

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

const taskID = "20261228-abcd"

// newTree 建出 <root>/<taskID>/ 与一个 Task 目录外的「控制面文件」，后者模拟
// /var/run/secrets/kubernetes.io/serviceaccount/token 这类只允许控制面自己读的文件。
func newTree(t *testing.T) (root, outside string) {
	t.Helper()
	base := t.TempDir()
	root = filepath.Join(base, "storage")
	outside = filepath.Join(base, "control-plane", "token")
	if err := os.MkdirAll(filepath.Join(root, taskID, "output", "raw"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(outside), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outside, []byte("eyJhbGciOiJSUzI1NiJ9.CONTROL-PLANE-TOKEN"), 0o600); err != nil {
		t.Fatal(err)
	}
	return root, outside
}

func mustSymlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		if runtime.GOOS == "windows" && strings.Contains(err.Error(), "privilege") {
			t.Skipf("本机无创建 symlink 权限（需开发者模式）：%v", err)
		}
		t.Fatalf("symlink %s -> %s: %v", link, target, err)
	}
}

func open(t *testing.T, root string) *FS {
	t.Helper()
	f, err := Open(root, taskID)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = f.Close() })
	return f
}

func TestOpenRejectsEmptyRoot(t *testing.T) {
	for _, root := range []string{"", ".", string(filepath.Separator)} {
		if _, err := Open(root, taskID); !errors.Is(err, ErrInvalidPath) {
			t.Errorf("Open(%q) err = %v，应为 ErrInvalidPath", root, err)
		}
	}
}

func TestOpenMissingTaskDirIsNotExist(t *testing.T) {
	root, _ := newTree(t)
	if _, err := Open(root, "no-such-task"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("err = %v，应为 fs.ErrNotExist", err)
	}
}

func TestValidateRel(t *testing.T) {
	bad := []string{"", " ", "/abs", "C:/x", "c:x", "a//b", "a/./b", "a/../b", "..", ".", "a\x00b"}
	for _, rel := range bad {
		if _, err := ValidateRel(rel); !errors.Is(err, ErrInvalidPath) {
			t.Errorf("ValidateRel(%q) err = %v，应为 ErrInvalidPath", rel, err)
		}
	}
	good := map[string]string{
		"report.json":                   "report.json",
		"output/raw/x.txt":              "output/raw/x.txt",
		"runners/a-b123456/result.json": "runners/a-b123456/result.json",
		`a\b\c.txt`:                     "a/b/c.txt",
		"  spaced/file.txt  ":           "spaced/file.txt",
	}
	for rel, want := range good {
		if got, err := ValidateRel(rel); err != nil || got != want {
			t.Errorf("ValidateRel(%q) = %q, %v；应为 %q", rel, got, err, want)
		}
	}
}

func TestOpenRegularFileRelativeAndAbsolute(t *testing.T) {
	root, _ := newTree(t)
	full := filepath.Join(root, taskID, "output", "raw", "result.json")
	if err := os.WriteFile(full, []byte(`{"status":"succeeded"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	f := open(t, root)

	for name, p := range map[string]string{
		"relative":     "output/raw/result.json",
		"windows-seps": `output\raw\result.json`,
		"absolute":     full,
	} {
		fh, info, err := f.Open(p)
		if err != nil {
			t.Fatalf("%s: Open(%q): %v", name, p, err)
		}
		if !info.Mode().IsRegular() || info.Size() != int64(len(`{"status":"succeeded"}`)) {
			t.Errorf("%s: info = %v", name, info.Mode())
		}
		_ = fh.Close()
	}

	data, err := f.ReadFile("output/raw/result.json")
	if err != nil || string(data) != `{"status":"succeeded"}` {
		t.Fatalf("ReadFile = %q, %v", data, err)
	}
	st, err := f.Stat(full)
	if err != nil || st.Size() != int64(len(data)) {
		t.Fatalf("Stat(abs) = %v, %v", st, err)
	}
	st, err = f.Stat("output")
	if err != nil || !st.IsDir() {
		t.Fatalf("Stat(dir) = %v, %v", st, err)
	}
}

func TestOpenRejectsPathsOutsideTask(t *testing.T) {
	root, outside := newTree(t)
	f := open(t, root)
	for name, p := range map[string]string{
		"dotdot":        "output/../../control-plane/token",
		"absolute":      outside,
		"abs-parent":    filepath.Join(root, taskID, "..", "control-plane", "token"),
		"empty":         "",
		"nul":           "a\x00b",
		"missing":       "output/raw/nope.txt",
		"under-missing": "no-such-dir/x.txt",
	} {
		_, _, err := f.Open(p)
		switch name {
		case "missing", "under-missing":
			if !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("%s: err = %v，应为 fs.ErrNotExist", name, err)
			}
		default:
			if !errors.Is(err, ErrInvalidPath) {
				t.Errorf("%s: err = %v，应为 ErrInvalidPath", name, err)
			}
		}
	}
}

func TestOpenRejectsNonRegular(t *testing.T) {
	root, _ := newTree(t)
	f := open(t, root)
	_, _, err := f.Open("output")
	if !errors.Is(err, ErrNotRegular) {
		t.Fatalf("Open(dir) err = %v，应为 ErrNotRegular", err)
	}
	if _, err := f.ReadFile("output"); !errors.Is(err, ErrNotRegular) {
		t.Fatalf("ReadFile(dir) err = %v，应为 ErrNotRegular", err)
	}
}

// 审计 P1-01 的原始复现：Runner 在 output/raw 下放一个指向控制面 ServiceAccount token 的
// 末级 symlink，文件接口不得读到目标内容。
func TestSymlinkFinalComponentEscapes(t *testing.T) {
	root, outside := newTree(t)
	mustSymlink(t, outside, filepath.Join(root, taskID, "output", "raw", "serviceaccount-token.txt"))
	f := open(t, root)

	_, _, err := f.Open("output/raw/serviceaccount-token.txt")
	if !errors.Is(err, ErrEscapes) || !IsEscapes(err) {
		t.Fatalf("Open err = %v，应为 ErrEscapes", err)
	}
	if _, err := f.ReadFile("output/raw/serviceaccount-token.txt"); !errors.Is(err, ErrEscapes) {
		t.Fatalf("ReadFile err = %v，应为 ErrEscapes", err)
	}
	if _, err := f.Stat("output/raw/serviceaccount-token.txt"); !errors.Is(err, ErrEscapes) {
		t.Fatalf("Stat err = %v，应为 ErrEscapes", err)
	}
	if strings.Contains(err.Error(), "CONTROL-PLANE-TOKEN") {
		t.Fatalf("错误信息不得包含目标文件内容：%v", err)
	}
}

// 中间目录是指向外部的 symlink：即使末级文件名无害，整条路径也必须拒绝。
func TestSymlinkIntermediateDirEscapes(t *testing.T) {
	root, outside := newTree(t)
	mustSymlink(t, filepath.Dir(outside), filepath.Join(root, taskID, "output", "raw", "secrets"))
	f := open(t, root)

	_, _, err := f.Open("output/raw/secrets/token")
	if !errors.Is(err, ErrEscapes) {
		t.Fatalf("Open err = %v，应为 ErrEscapes", err)
	}
	// 经绝对路径访问同一个链接目录，结果一致。
	_, _, err = f.Open(filepath.Join(root, taskID, "output", "raw", "secrets", "token"))
	if !errors.Is(err, ErrEscapes) {
		t.Fatalf("Open(abs) err = %v，应为 ErrEscapes", err)
	}
}

// 跨 Task 链接：另一个 Task 的目录也在 storage root 下，但不在本 Task 目录内。
func TestSymlinkToSiblingTaskEscapes(t *testing.T) {
	root, _ := newTree(t)
	other := filepath.Join(root, "20261228-efgh", "output", "result.json")
	if err := os.MkdirAll(filepath.Dir(other), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(other, []byte(`{"task_id":"20261228-efgh"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	mustSymlink(t, other, filepath.Join(root, taskID, "output", "raw", "result.json"))
	mustSymlink(t, filepath.Join(root, "20261228-efgh"), filepath.Join(root, taskID, "output", "other-task"))
	f := open(t, root)

	for _, p := range []string{"output/raw/result.json", "output/other-task/output/result.json"} {
		if _, _, err := f.Open(p); !errors.Is(err, ErrEscapes) {
			t.Errorf("Open(%q) err = %v，应为 ErrEscapes", p, err)
		}
	}
}

// 链式链接 a -> b -> 目录外，最终仍以真实目标判定。
func TestSymlinkChainEscapes(t *testing.T) {
	root, outside := newTree(t)
	dir := filepath.Join(root, taskID, "output", "raw")
	mustSymlink(t, outside, filepath.Join(dir, "b"))
	mustSymlink(t, "b", filepath.Join(dir, "a"))
	f := open(t, root)

	if _, _, err := f.Open("output/raw/a"); !errors.Is(err, ErrEscapes) {
		t.Fatalf("Open err = %v，应为 ErrEscapes", err)
	}
}

// Task 目录内的合法链接（例如 latest -> 真实文件）照常可读：边界是 Task 目录，不是「凡链接皆拒」。
func TestSymlinkInsideTaskIsFollowed(t *testing.T) {
	root, _ := newTree(t)
	dir := filepath.Join(root, taskID, "output", "raw")
	if err := os.WriteFile(filepath.Join(dir, "result.json"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustSymlink(t, "result.json", filepath.Join(dir, "latest.json"))
	mustSymlink(t, filepath.Join("..", "..", "report.json"), filepath.Join(dir, "rel.json"))
	if err := os.WriteFile(filepath.Join(root, taskID, "report.json"), []byte("rep"), 0o644); err != nil {
		t.Fatal(err)
	}
	f := open(t, root)

	for p, want := range map[string]string{"output/raw/latest.json": "ok", "output/raw/rel.json": "rep"} {
		data, err := f.ReadFile(p)
		if err != nil || string(data) != want {
			t.Errorf("ReadFile(%q) = %q, %v；应为 %q", p, data, err, want)
		}
	}
}

func TestClosedFSFailsClosed(t *testing.T) {
	root, _ := newTree(t)
	f, err := Open(root, taskID)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.Open("report.json"); !errors.Is(err, ErrClosed) {
		t.Fatalf("Open after Close err = %v，应为 ErrClosed", err)
	}
	var nilFS *FS
	if _, _, err := nilFS.Open("report.json"); !errors.Is(err, ErrClosed) {
		t.Fatalf("nil FS Open err = %v，应为 ErrClosed", err)
	}
	if err := nilFS.Close(); err != nil {
		t.Fatalf("nil Close err = %v", err)
	}
}
