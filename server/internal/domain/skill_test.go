package domain

import (
	"strings"
	"testing"
)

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
	for _, s := range []string{"", "-a", "a-", "a--b", "A", "a_b", "a b", "a/b", strings.Repeat("a", 65)} {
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

func TestParseSkillMarkdown(t *testing.T) {
	valid := "---\nname: genet-deploy\ndescription: 部署指南：队列与排障\nmetadata:\n  argus_owner: argus-platform\n---\n\n# 标题\n正文\n"
	fm, body, issue := ParseSkillMarkdown(valid, "genet-deploy")
	if issue != nil {
		t.Fatalf("合法 SKILL.md 不应报错: %+v", issue)
	}
	if fm.Name != "genet-deploy" || fm.Description != "部署指南：队列与排障" || fm.Metadata["argus_owner"] != "argus-platform" {
		t.Fatalf("frontmatter 解析不对: %+v", fm)
	}
	if !strings.Contains(body, "# 标题") {
		t.Fatalf("body = %q", body)
	}

	// 可选字段
	full := "---\nname: demo-skill\ndescription: d\nlicense: Apache-2.0\ncompatibility: Requires bash\nallowed-tools: Bash(git:*) Read\nmetadata:\n  version: \"1.0\"\n---\nbody\n"
	fm, _, issue = ParseSkillMarkdown(full, "demo-skill")
	if issue != nil {
		t.Fatalf("带可选字段的 SKILL.md 不应报错: %+v", issue)
	}
	if fm.License == nil || *fm.License != "Apache-2.0" || fm.Compatibility == nil || *fm.Compatibility != "Requires bash" ||
		fm.AllowedTools == nil || *fm.AllowedTools != "Bash(git:*) Read" || fm.Metadata["version"] != "1.0" {
		t.Fatalf("可选字段解析不对: %+v", fm)
	}

	cases := []struct {
		label string
		raw   string
		slug  string
		path  string
		code  string
	}{
		{"缺 frontmatter", "# 标题\n正文", "demo", "", "INPUT_SYNTAX"},
		{"frontmatter 未闭合", "---\nname: demo\ndescription: d\n# 没有结束标记", "demo", "", "INPUT_SYNTAX"},
		{"name 缺失", "---\ndescription: d\n---\nbody", "demo", "name", "REQUIRED"},
		{"name 非法", "---\nname: Demo_Skill\ndescription: d\n---\nbody", "demo", "name", "INPUT_SYNTAX"},
		{"name 与 slug 不一致", "---\nname: other\ndescription: d\n---\nbody", "demo", "name", "INPUT_SYNTAX"},
		{"description 缺失", "---\nname: demo\n---\nbody", "demo", "description", "REQUIRED"},
		{"description 超长", "---\nname: demo\ndescription: " + strings.Repeat("长", 1025) + "\n---\nbody", "demo", "description", "TOO_LONG"},
		{"compatibility 超长", "---\nname: demo\ndescription: d\ncompatibility: " + strings.Repeat("x", 501) + "\n---\nbody", "demo", "compatibility", "TOO_LONG"},
		{"metadata 非字符串", "---\nname: demo\ndescription: d\nmetadata:\n  version: 1.0\n---\nbody", "demo", "metadata.version", "INPUT_SYNTAX"},
		{"YAML 不合法", "---\nname: [demo\ndescription: d\n---\nbody", "demo", "", "INPUT_SYNTAX"},
	}
	for _, c := range cases {
		_, _, iss := ParseSkillMarkdown(c.raw, c.slug)
		if iss == nil {
			t.Errorf("%s: 应报错", c.label)
			continue
		}
		if iss.Field != c.path || iss.Code != c.code {
			t.Errorf("%s: got field=%q code=%q，期望 field=%q code=%q（%s）", c.label, iss.Field, iss.Code, c.path, c.code, iss.Message)
		}
	}

	desc := "摘要里可以有 \"引号\" 与换行\n第二行"
	built := BuildSkillMarkdown("# 正文\n", "genet-deploy", desc, "argus-platform", "deploy")
	fm, _, issue = ParseSkillMarkdown(built, "genet-deploy")
	if issue != nil || fm.Name != "genet-deploy" || fm.Description != desc ||
		fm.Metadata["argus_owner"] != "argus-platform" || fm.Metadata["argus_kind"] != "deploy" {
		t.Fatalf("BuildSkillMarkdown 往返失败: fm=%+v issue=%+v", fm, issue)
	}
}
