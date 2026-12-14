package domain

import (
	"regexp"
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

// issue #310 终极落地：userName 合法进 podName——提交者片段进 release 名（Genet 由
// release 派生工作负载名，Pod 名前缀自带提交者）。片段必须满足 release 字符集
// ^[a-z][a-z0-9-]{0,52}$（SanitizeLabelValue 的 . _ 要再映射为 '-'），空提交者与旧公式
// 完全一致（向后兼容），hash 前缀不变（幂等键语义不变）。
func TestReleaseNameWithUser(t *testing.T) {
	base := ReleaseName("t-x", 1)
	relRe := regexp.MustCompile(`^[a-z][a-z0-9-]{0,52}$`)
	cases := []struct{ sub, wantFrag string }{
		{"", ""},
		{"   ", ""},
		{"user:u1234567", "u1234567"},
		{"user:U_1.x-", "u-1-x"}, // SanitizeLabelValue 的 . _ 再映射为 '-'、裁边
		{strings.Repeat("a", 100), strings.Repeat("a", 16)},
		{"service:foo", "foo"},
	}
	for _, c := range cases {
		got := ReleaseNameWithUser("t-x", 1, "", c.sub)
		want := base
		if c.wantFrag != "" {
			want = base + "-" + c.wantFrag
		}
		if got != want {
			t.Errorf("ReleaseNameWithUser(%q) = %q, want %q", c.sub, got, want)
		}
		if !relRe.MatchString(got) {
			t.Errorf("ReleaseNameWithUser(%q) = %q 不满足 release 正则", c.sub, got)
		}
	}
	// "---" 的脱敏结果是 unknown → 片段 unknown（确定性、合法即可）。
	if got := ReleaseNameWithUser("t-x", 1, "", "---"); got != base+"-unknown" {
		t.Errorf(`ReleaseNameWithUser("---") = %q, want %q`, got, base+"-unknown")
	}
	// hash 前缀不变：幂等键语义与泄漏重放不受影响。
	if !strings.HasPrefix(ReleaseNameWithUser("t-x", 1, "", "user:u1"), base+"-") {
		t.Errorf("片段必须追加在 hash 前缀之后：%q", ReleaseNameWithUser("t-x", 1, "", "user:u1"))
	}
	// 同输入恒同输出（确定性）。
	if ReleaseNameWithUser("t-x", 1, "", "user:u1") != ReleaseNameWithUser("t-x", 1, "", "user:u1") {
		t.Error("派生不稳定")
	}
}

// issue #334：邮箱前缀 slug——取 @ 前、小写、非法字符折叠为 -、去首尾、超 16 用
// "-<sha8>" 尾缀保持稳定；同名本地部分（a@x vs a@y）按「前缀即标识」处理。
func TestUserSlug(t *testing.T) {
	cases := []struct{ in, want string }{
		{"zhangsan@corp.example", "zhangsan"},
		{"Zhang_San.x@corp.example", "zhang-san-x"},
		{"zhangsan@a.co", "zhangsan"},             // 同名不同域 → 同 slug（前缀即标识）
		{"  zhangsan@corp.example  ", "zhangsan"}, // TrimSpace
		{"a--b@x", "a-b"},                         // 折叠连续 '-'
		{"-zhangsan-@x", "zhangsan"},              // 去首尾 '-'
		{"", ""},                                  // 空 → 空（调用方回落工号）
		{"@corp.example", ""},                     // 无本地部分 → 空
	}
	for _, c := range cases {
		got := UserSlug(c.in)
		if got != c.want {
			t.Errorf("UserSlug(%q) = %q, want %q", c.in, got, c.want)
		}
		if len(got) > 16 {
			t.Errorf("UserSlug(%q) 超 16: %q", c.in, got)
		}
	}
	// 超长截断：总长恰 16，尾缀 -<sha8> 稳定。
	long := strings.Repeat("w", 40) + "@x"
	got := UserSlug(long)
	if len(got) != 16 || !strings.HasPrefix(got, strings.Repeat("w", 7)+"-") {
		t.Errorf("超长 slug 形态不对: %q", got)
	}
	if got != UserSlug(long) {
		t.Error("slug 派生不稳定")
	}
	// 大小写不同的邮箱 → 同 slug（前缀即标识）。
	if UserSlug("Zhang@x") != UserSlug("zhang@x") {
		t.Error("大小写应归一")
	}
}

// issue #334：命名片段 = 邮箱 slug 优先，缺失回落工号片段；两者皆空 → 空（旧格式）。
func TestRunnerNameFragment(t *testing.T) {
	if got := RunnerNameFragment("zhangsan@corp.example", "user:u1234567"); got != "zhangsan" {
		t.Errorf("slug 应优先: %q", got)
	}
	if got := RunnerNameFragment("", "user:u1234567"); got != "u1234567" {
		t.Errorf("无邮箱应回落工号片段: %q", got)
	}
	if got := RunnerNameFragment("", ""); got != "" {
		t.Errorf("双空应为空（旧格式）: %q", got)
	}
	// 非法邮箱 → slug 空 → 回落工号。
	if got := RunnerNameFragment("@", "user:u1"); got != "u1" {
		t.Errorf("非法邮箱回落工号: %q", got)
	}
}
