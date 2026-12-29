package store

import "testing"

// 2026-12 审计 P2-04：随机源不可用时的兜底不能再退化成常量 "0000"。
func TestFallbackIDIsNotConstant(t *testing.T) {
	seen := map[string]bool{}
	for _, seed := range []uint64{0, 1, 2, 1000, 1 << 40, 1<<40 + 1, 1798460854000000000, 1798460854000000001} {
		id := fallbackID(4, seed)
		if len(id) != 4 {
			t.Fatalf("fallbackID(4, %d) = %q，长度应为 4", seed, id)
		}
		if id == "0000" || seen[id] {
			t.Errorf("fallbackID(4, %d) = %q，与其它 seed 重复或为常量", seed, id)
		}
		seen[id] = true
	}
	if fallbackID(8, 42) == fallbackID(8, 43) {
		t.Fatal("相邻 seed 不应得到相同 ID")
	}
}
