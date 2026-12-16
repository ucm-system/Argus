package store

import (
	"encoding/base64"
	"errors"
	"testing"
)

// #378：集群游标（按 name 升序）可编码/回解，且非法游标统一是 ErrBadCursor。
func TestClusterCursorRoundTripAndRejectsMalformed(t *testing.T) {
	for _, name := range []string{"cluster-01", "集群-甲", "a|b"} {
		cur := EncodeClusterCursor(name)
		got, err := DecodeClusterCursor(cur)
		if err != nil || got != name {
			t.Fatalf("round-trip %q: got=%q err=%v", name, got, err)
		}
	}
	if got, err := DecodeClusterCursor(""); err != nil || got != "" {
		t.Fatalf("空游标应返回空名字: got=%q err=%v", got, err)
	}
	for _, raw := range []string{
		"xx",
		"!!!not-base64!!!",
		base64.RawURLEncoding.EncodeToString([]byte("c|")),
		base64.RawURLEncoding.EncodeToString([]byte("x|cluster-01")),
	} {
		if _, err := DecodeClusterCursor(raw); !errors.Is(err, ErrBadCursor) {
			t.Errorf("游标 %q 应返回 ErrBadCursor，得到 %v", raw, err)
		}
	}
}
