//go:build unix

package taskfs

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// Runner 造一个 FIFO 冒充产物：打开不能挂死（O_NONBLOCK），且必须按非普通文件拒绝。
func TestOpenFIFODoesNotBlockAndIsRejected(t *testing.T) {
	root, _ := newTree(t)
	fifo := filepath.Join(root, taskID, "output", "raw", "result.html")
	if err := syscall.Mkfifo(fifo, 0o644); err != nil {
		t.Skipf("mkfifo 不可用：%v", err)
	}
	f := open(t, root)

	done := make(chan error, 1)
	go func() {
		_, _, err := f.Open("output/raw/result.html")
		done <- err
	}()
	select {
	case err := <-done:
		if !errors.Is(err, ErrNotRegular) {
			t.Fatalf("Open(fifo) err = %v，应为 ErrNotRegular", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Open(fifo) 阻塞超过 5s：O_NONBLOCK 未生效，处理协程会被 Runner 挂死")
	}
	if _, err := f.ReadFile("output/raw/result.html"); !errors.Is(err, ErrNotRegular) {
		t.Fatalf("ReadFile(fifo) err = %v，应为 ErrNotRegular", err)
	}
	if _, err := os.Stat(fifo); err != nil {
		t.Fatal(err)
	}
}
