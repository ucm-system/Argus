package api

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestReadAllLinesKeepsLegacyTrailingEmptySemantics(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "pod.log")
	if err := os.WriteFile(path, []byte("a\nb\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// 既有行号坐标系：文件末尾 LF 仍留一个 "" 行。overlap 刷新用包含该空行
	// 的窗口更新已消费的尾行，不靠改变全站行号来修 tqdm。
	if got, want := readAllLines(taskFSForDirTest(t, dir), []string{path}), []string{"a", "b", ""}; !reflect.DeepEqual(got, want) {
		t.Fatalf("readAllLines = %#v, want %#v", got, want)
	}
}

// Repro of the Deploy tqdm freeze: first poll consumes the partial 10% line,
// then the file updates that same line in place. With overlap=1 the next poll
// must return the updated line (start offset moves back one line), including
// after tqdm's closing LF.
func TestDeployOverlapRefreshesMutableLastLine(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "pod.log")
	files := []string{path}

	write := func(body string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	write("Progress:  10%|#         | 1/10")
	first := linesFromOffset(taskFSForDirTest(t, dir), files, 0, 200)
	if len(first) != 1 || first[0] != "Progress:  10%|#         | 1/10" {
		t.Fatalf("first window = %#v", first)
	}
	cursor := 1 // frontend consumed the one partial line

	write("Progress:  60%|######    | 6/10")
	middle := linesFromOffset(taskFSForDirTest(t, dir), files, deployOverlapStart(cursor, 1), 200)
	if len(middle) != 1 || middle[0] != "Progress:  60%|######    | 6/10" {
		t.Fatalf("overlap window should refresh the mutable line: %#v", middle)
	}
	if got := linesFromOffset(taskFSForDirTest(t, dir), files, cursor, 200); len(got) != 0 {
		t.Fatalf("old append-only cursor should still see EOF: %#v", got)
	}

	write("Progress: 100%|##########| 10/10\n")
	closed := linesFromOffset(taskFSForDirTest(t, dir), files, deployOverlapStart(cursor, 1), 200)
	if len(closed) != 2 || closed[0] != "Progress: 100%|##########| 10/10" || closed[1] != "" {
		t.Fatalf("closing LF must not hide the final line: %#v", closed)
	}
}

func deployOverlapStart(offset, overlap int) int {
	return deployWindowStart(offset, overlap)
}
