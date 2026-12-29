package report

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 2026-12 审计 P2-02 回归：报告写盘失败必须有有界重试、启动/周期对账补建，且文件原子落盘。

func TestWithRetryIsBoundedAndContextAware(t *testing.T) {
	calls := 0
	booms := errors.New("boom")
	fn := func() (string, error) {
		calls++
		if calls < 3 {
			return "", booms
		}
		return "ok", nil
	}
	var slept []time.Duration
	sleep := func(ctx context.Context, d time.Duration) error { slept = append(slept, d); return ctx.Err() }

	got, err := withRetry(context.Background(), 3, sleep, fn)
	if err != nil || got != "ok" || calls != 3 {
		t.Fatalf("withRetry = %q, %v (calls=%d)，应第 3 次成功", got, err, calls)
	}
	if len(slept) != 2 || slept[0] != time.Second || slept[1] != 3*time.Second {
		t.Fatalf("退避序列 = %v，应为 [1s 3s]", slept)
	}

	// 用尽次数：返回最后一次错误，不再多试。
	calls = 0
	_, err = withRetry(context.Background(), 1, sleep, func() (string, error) { calls++; return "", booms })
	if !errors.Is(err, booms) || calls != 2 {
		t.Fatalf("retries=1 应共调用 2 次并返回错误，实际 calls=%d err=%v", calls, err)
	}

	// ctx 已取消：不再 sleep，直接返回。
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	calls = 0
	_, err = withRetry(ctx, 5, sleep, func() (string, error) { calls++; return "", booms })
	if !errors.Is(err, context.Canceled) || calls != 1 {
		t.Fatalf("ctx 取消后应立即停止：calls=%d err=%v", calls, err)
	}
}

func TestWriteFileAtomicReplacesWholeFileAndLeavesNoTemp(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "report.json")
	if err := writeFileAtomic(path, []byte(`{"v":1}`), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := writeFileAtomic(path, []byte(`{"v":2,"longer":true}`), 0o640); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != `{"v":2,"longer":true}` {
		t.Fatalf("report.json = %q, %v；应被整体替换", data, err)
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.Contains(e.Name(), ".tmp-") {
			t.Errorf("rename 后不应残留临时文件：%s", e.Name())
		}
	}
	// 目标是目录时 rename 失败（而不是写进目录里），由调用方重试 / 对账处理。
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := writeFileAtomic(path, []byte("x"), 0o640); err == nil {
		t.Fatal("覆盖目录应失败")
	}
}
