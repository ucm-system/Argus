package domain

import "testing"

func TestVersionRangeParseAndMatch(t *testing.T) {
	cases := []struct {
		rng     string
		version string
		want    bool
	}{
		{"", "1.2.3", true},
		{"*", "9.9.9", true},
		{">=1.0.0", "1.0.0", true},
		{">=1.0.0", "0.9.9", false},
		{">1.0.0", "1.0.0", false},
		{">1.0.0", "1.0.1", true},
		{"<=2.0.0", "2.0.0", true},
		{"<2.0.0", "2.0.0", false},
		{"=1.2.3", "1.2.3", true},
		{"1.2.3", "1.2.3", true},
		{"1.2.3", "1.2.4", false},
		{">=1.0.0 <2.0.0", "1.5.0", true},
		{">=1.0.0 <2.0.0", "2.0.0", false},
		{">=1.0.0, <2.0.0", "1.5.0", true},
		{">=1.0.0,<2.0.0", "1.0.0", true},
		// 预发布后缀按同数值处理（与 Runner 目录排序一致）。
		{">=1.0.0", "1.0.0-rc1", true},
		{"=1.0.0", "1.0.0-rc1", true},
		{">=2.0.0", "1.9.9-rc1", false},
		// 非法版本号不匹配。
		{">=1.0.0", "abc", false},
		{"", "not-a-version", false},
	}
	for _, c := range cases {
		got := VersionRangeMatches(c.rng, c.version)
		if got != c.want {
			t.Errorf("VersionRangeMatches(%q, %q) = %v，期望 %v", c.rng, c.version, got, c.want)
		}
	}
	for _, bad := range []string{">=abc", "^1.2.3", "~1.2.3", "1.2", "* >=1.0.0", ">=1.0.0 || <0.5.0"} {
		if _, err := ParseVersionRange(bad); err == nil {
			t.Errorf("ParseVersionRange(%q) 应报错", bad)
		}
		if VersionRangeMatches(bad, "1.2.3") {
			t.Errorf("非法约束 %q 不应匹配任何版本", bad)
		}
	}
}

func TestSkillValidators(t *testing.T) {
	for _, s := range []string{"genet-deploy", "aisbench-acc-perf-sla", "a", "a1-b2"} {
		if !ValidSkillSlug(s) {
			t.Errorf("slug %q 应合法", s)
		}
	}
	for _, s := range []string{"", "-a", "A", "a_b", "a b", "a/b"} {
		if ValidSkillSlug(s) {
			t.Errorf("slug %q 应非法", s)
		}
	}
	if ValidSkillSlug("a" + string(make([]byte, 64))) {
		t.Error("超长 slug 应非法")
	}
	if !ValidRunnerVersion("1.2.3") || !ValidRunnerVersion("1.2.3-rc1") || ValidRunnerVersion("1.2") {
		t.Error("Runner 版本判定不对")
	}
	if !ValidSkillKind("test-design") || ValidSkillKind("nope") {
		t.Error("Skill kind 判定不对")
	}
	if !ValidSkillStatus("deprecated") || ValidSkillStatus("archived") {
		t.Error("Skill status 判定不对")
	}
	if !ValidSkillRefKind("deploy_yaml") || ValidSkillRefKind("secret") {
		t.Error("Skill ref kind 判定不对")
	}
	if !ValidRunnerName("genet-deploy") || ValidRunnerName("Bad_Runner") || ValidRunnerName("") {
		t.Error("Runner 名判定不对")
	}
}
