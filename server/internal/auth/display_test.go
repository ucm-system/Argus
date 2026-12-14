// display_test.go —— NormalizeDisplayName 的边界用例（issue #331 建议进单测的表格逐条覆盖）。
package auth

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestNormalizeDisplayName(t *testing.T) {
	cases := []struct{ in, want string }{
		{"cn=张三,en=Zhang San", "张三"},             // 属性串 → 优先 cn
		{"cn=张三", "张三"},                          // 单段属性串
		{"en=Zhang San", "Zhang San"},            // 无 cn → 依次回落
		{"cn=张三,ou=people,dc=corp", "张三"},        // 完整 DN
		{"cn=,en=Zhang San", "Zhang San"},        // cn 空值 → 回落
		{"张三", "张三"},                             // 普通姓名（非属性串）原样
		{"  Zhang San  ", "Zhang San"},           // TrimSpace
		{`cn="Zhang, San"`, "Zhang, San"},        // 引号包裹（含逗号的值，拆段引号感知）
		{"cn=ignored,displayName=张三", "ignored"}, // issue 规则 1：cn 恒优先（多候选）
		{"ou=people,dc=corp", ""},                // 无可用键 → 空（调用方回落工号）
		{"", ""},                                 // 空 → 空
		{"   ", ""},                              // 纯空白 → 空
	}
	for _, c := range cases {
		got := NormalizeDisplayName(c.in)
		if got != c.want {
			t.Errorf("NormalizeDisplayName(%q) = %q, want %q", c.in, got, c.want)
		}
		if utf8.RuneCountInString(got) > 64 {
			t.Errorf("NormalizeDisplayName(%q) 超 64 rune", c.in)
		}
	}
	// 超长串：截断到 64 rune、不 panic、utf8 安全（不切出半个字符）。
	long := strings.Repeat("名", 100)
	got := NormalizeDisplayName(long)
	if utf8.RuneCountInString(got) != 64 {
		t.Errorf("超长截断 = %d rune, want 64", utf8.RuneCountInString(got))
	}
	longAttr := "cn=" + strings.Repeat("名", 100)
	got = NormalizeDisplayName(longAttr)
	if utf8.RuneCountInString(got) != 64 {
		t.Errorf("属性串超长截断 = %d rune, want 64", utf8.RuneCountInString(got))
	}
	// 属性串里被截断的值仍不含 key= 残渣。
	if strings.Contains(got, "cn=") {
		t.Errorf("截断后的 cn 值不应残留键名: %q", got)
	}
	// 转义：RFC4514 的 \, \= 还原为字面字符。
	if got := NormalizeDisplayName(`cn=Zhang\, San`); got != "Zhang, San" {
		t.Errorf("转义还原 = %q", got)
	}
}
