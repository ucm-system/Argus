package domain

// Skill 库的值对象与约束（D-91；views/07 §5.10）。
//
// Skill 是**建议性、可版本化**的操作知识，不是运行时配置、也不是校验器替代品：
// 这里只做 Skill 自身的元数据 / 版本约束校验，不解析 Markdown 正文语义。

import (
	"fmt"
	"regexp"
	"strings"
)

// Skill 类型（`skills.kind`）。
const (
	SkillKindRunner       = "runner"
	SkillKindDeploy       = "deploy"
	SkillKindTestDesign   = "test-design"
	SkillKindTroubleshoot = "troubleshooting"
	SkillStatusDraft      = "draft"
	SkillStatusPublished  = "published"
	SkillStatusDeprecated = "deprecated"
)

// SkillRefKind* 是版本里关联对象（refs[].kind）的白名单取值。
const (
	SkillRefDeployYaml = "deploy_yaml"
	SkillRefRunner     = "runner"
	SkillRefIssue      = "issue"
	SkillRefProfile    = "profile"
	SkillRefDataset    = "dataset"
	SkillRefURL        = "url"
)

// ValidSkillKind 报告 kind 是否在白名单内。
func ValidSkillKind(k string) bool {
	switch k {
	case SkillKindRunner, SkillKindDeploy, SkillKindTestDesign, SkillKindTroubleshoot:
		return true
	}
	return false
}

// ValidSkillStatus 报告 status 是否在白名单内。
func ValidSkillStatus(s string) bool {
	switch s {
	case SkillStatusDraft, SkillStatusPublished, SkillStatusDeprecated:
		return true
	}
	return false
}

// ValidSkillRefKind 报告 refs[].kind 是否在白名单内。
func ValidSkillRefKind(k string) bool {
	switch k {
	case SkillRefDeployYaml, SkillRefRunner, SkillRefIssue, SkillRefProfile, SkillRefDataset, SkillRefURL:
		return true
	}
	return false
}

// skillNamePattern 是 Agent Skills 规范（agentskills.io/specification）的 name 约束：
// 1–64 个字符，只允许小写字母、数字、连字符；不能以连字符开头或结尾，不能有连续连字符。
// 本平台的 slug 同时是 Skill 包目录名，因此必须满足同一约束，且 SKILL.md 的 name 必须等于 slug。
var skillNamePattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// ValidSkillSlug 报告 slug 是否合法（稳定检索键 + 包目录名，创建后不可改）。
func ValidSkillSlug(s string) bool {
	return len(s) >= 1 && len(s) <= 64 && skillNamePattern.MatchString(s)
}

// runnerVersionPattern 与 registry 的版本口径一致：三段语义化版本 + 可选预发布后缀。
var runnerVersionPattern = regexp.MustCompile(`^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$`)

// ValidRunnerVersion 报告字符串是否是一个合法的 Runner 版本号（三段 semver）。
func ValidRunnerVersion(v string) bool { return runnerVersionPattern.MatchString(v) }

// runnerNamePattern 与注册表 Runner 名口径一致：小写字母 / 数字 / 连字符，≤63 字符。
var runnerNamePattern = regexp.MustCompile(`^[a-z0-9-]{1,63}$`)

// ValidRunnerName 报告字符串是否是一个合法的 Runner 名（Skill 的适用 Runner 过滤用）。
func ValidRunnerName(v string) bool { return runnerNamePattern.MatchString(v) }

// VersionRange 是 Skill 的 `runner_version_range` 解析结果。
//
// 语法（MVP，刻意保持小）：空串 / `*` = 任意版本；否则由空白或逗号分隔的若干**与**条件组成，
// 每个条件是 `[>=|<=|>|<|=]<三段版本>`（缺省运算符 = 精确匹配）；不支持 `||`、`^`、`~`、通配符。
// 版本比较与 Runner 目录排序同一口径（domain.ParseVersion：只看三段数字，预发布后缀按同数值处理）。
type VersionRange struct {
	any   bool
	terms []versionTerm
}

type versionTerm struct {
	op  string
	ver [3]int
}

// IsAnyRangeText 报告原始约束文本是否表示「任意版本」（空或 *）。
func IsAnyRangeText(s string) bool {
	t := strings.TrimSpace(s)
	return t == "" || t == "*"
}

// ParseVersionRange 解析版本约束文本；语法非法返回错误（API 层映射为 VALIDATION_ERROR）。
func ParseVersionRange(s string) (VersionRange, error) {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" || trimmed == "*" {
		return VersionRange{any: true}, nil
	}
	fields := strings.Fields(strings.ReplaceAll(trimmed, ",", " "))
	if len(fields) == 0 {
		return VersionRange{any: true}, nil
	}
	r := VersionRange{terms: make([]versionTerm, 0, len(fields))}
	for _, f := range fields {
		if f == "*" {
			// `*` 只能单独出现（与其它条件混写没有明确语义，直接拒绝）。
			return VersionRange{}, fmt.Errorf("版本约束里 * 只能单独使用")
		}
		op, rest := "=", f
		for _, cand := range []string{">=", "<=", ">", "<", "="} {
			if strings.HasPrefix(f, cand) {
				op, rest = cand, strings.TrimPrefix(f, cand)
				break
			}
		}
		if !runnerVersionPattern.MatchString(rest) {
			return VersionRange{}, fmt.Errorf("无法解析版本约束 %q（支持 [>=|<=|>|<|=]x.y.z，多个条件用空格或逗号分隔）", f)
		}
		r.terms = append(r.terms, versionTerm{op: op, ver: ParseVersion(rest)})
	}
	return r, nil
}

// IsAny 报告约束是否匹配任意版本。
func (r VersionRange) IsAny() bool { return r.any }

// Matches 报告给定 Runner 版本是否满足约束；非法版本号一律不匹配。
func (r VersionRange) Matches(version string) bool {
	if !ValidRunnerVersion(version) {
		return false
	}
	if r.any {
		return true
	}
	v := ParseVersion(version)
	for _, t := range r.terms {
		c := compareVersions(v, t.ver)
		ok := false
		switch t.op {
		case ">=":
			ok = c >= 0
		case "<=":
			ok = c <= 0
		case ">":
			ok = c > 0
		case "<":
			ok = c < 0
		case "=":
			ok = c == 0
		}
		if !ok {
			return false
		}
	}
	return true
}

func compareVersions(a, b [3]int) int {
	for i := 0; i < 3; i++ {
		if a[i] < b[i] {
			return -1
		}
		if a[i] > b[i] {
			return 1
		}
	}
	return 0
}

// VersionRangeMatches 是检索过滤用的宽容版本：约束不合法或版本非法时返回 false（不 panic、不报错）。
func VersionRangeMatches(rangeText, version string) bool {
	r, err := ParseVersionRange(rangeText)
	if err != nil {
		return false
	}
	return r.Matches(version)
}
