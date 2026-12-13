package domain

import (
	"strings"
	"testing"
)

// issue #310 诉求 2：user:<id> 直接当 K8s label value 非法（':' 不在合法集、上限 63），
// 脱敏必须确定性、不炸部署。向量覆盖 issue 验收建议的三种输入（带 ':' / 超长 / 大小写空格）。
func TestSanitizeLabelValue(t *testing.T) {
	long := strings.Repeat("a", 100)
	cases := []struct {
		in   string
		want string
	}{
		{"user:u1234567", "u1234567"},
		{"  user:u1234567  ", "u1234567"},
		{"user:user:u1", "u1"}, // #297 之后仍可能有历史重复前缀
		{"service:foo", "foo"},
		{"user: U 1234 567", "u-1234-567"}, // 大小写 + 空格（issue 验收向量）
		{"U_1234.567-x", "u_1234.567-x"},   // 合法字符原样保留
		{"foo/bar:baz", "foo-bar-baz"},     // '/' 与 ':' 都要替换
		{"", "unknown"},
		{"user:", "unknown"},
		{":::", "unknown"},
		{"---", "unknown"},
	}
	for _, c := range cases {
		got := SanitizeLabelValue(c.in)
		if got != c.want {
			t.Errorf("SanitizeLabelValue(%q) = %q, want %q", c.in, got, c.want)
		}
		if len(got) > 63 {
			t.Errorf("SanitizeLabelValue(%q) 长度 %d 超 63", c.in, len(got))
		}
	}
	// 超长输入：63 = 54 保留 + '-' + sha1 前 8 位；同一输入恒定（稳定映射）。
	got := SanitizeLabelValue(long)
	if len(got) != 63 || !strings.HasPrefix(got, strings.Repeat("a", 54)+"-") {
		t.Errorf("超长截断形态不对: %q (len=%d)", got, len(got))
	}
	if got != SanitizeLabelValue(long) {
		t.Errorf("映射不稳定: %q != %q", got, SanitizeLabelValue(long))
	}
	// 两个不同的超长原文截断后仍可区分（sha1 指纹落在尾部 8 位）。
	long2 := strings.Repeat("a", 99) + "b"
	if SanitizeLabelValue(long) == SanitizeLabelValue(long2) {
		t.Errorf("不同原文截断后应可区分：%q", SanitizeLabelValue(long))
	}
}
