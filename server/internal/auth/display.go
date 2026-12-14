// display.go —— 展示名归一化（issue #331）。
//
// 企业 IdP（华为 UniPortal 一类）的 name/userinfo 字段给的是 RFC4514 属性串：
//
//	cn=<中文名>,en=<Latin name>
//	cn=<中文名>,ou=people,dc=corp
//
// 直接透传会让 UI（/me、/api/v1/users、会话）与 user_profiles.display_name 存满
// `key=value` 串。NormalizeDisplayName 在 auth 层构造展示名时统一归一化（displayFromRaw
// 与 oauth2 的 display 选择都走它）——Agent/API 消费者同样拿到干净值，不在 UI 层补丁。
package auth

import (
	"strings"
	"unicode/utf8"
)

// maxDisplayNameRunes 是展示名的截断上限（防 IdP 塞超长串；issue #331 规则 5）。
const maxDisplayNameRunes = 64

// displayNameAttrFallback 是属性串里取姓名的键优先级（issue #331 规则 1/2）：
// 先 cn，无 cn 再依次 displayName / name / en / uid；其余键（ou/dc/…）不用于展示。
var displayNameAttrFallback = []string{"cn", "displayname", "name", "en", "uid"}

// NormalizeDisplayName 把 IdP 给的「展示名候选值」归一成可读姓名。
//
// 规则（顺序即优先级，issue #331）：
//  1. 形如 RFC4514 属性串（逗号分段、每段 key=value）→ 拆段、去引号/转义，优先取
//     cn；无 cn → 依次回落 displayName / name / en / uid；
//  2. 不是属性串（普通姓名）→ TrimSpace 原样返回；
//  3. 归一化结果为空 → 返回空串（调用方回落 subject 工号，与现有行为一致）；
//  4. 统一截断到 64 rune。
func NormalizeDisplayName(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if values, ok := parseAttrString(s); ok {
		for _, key := range displayNameAttrFallback {
			if v := strings.TrimSpace(values[key]); v != "" {
				return truncateRunes(v, maxDisplayNameRunes)
			}
		}
		return "" // 属性串里没有可用于展示的键（如只有 ou/dc）→ 回落工号
	}
	return truncateRunes(s, maxDisplayNameRunes)
}

// parseAttrString 判断 s 是否为 RFC4514 形态的属性串：分段（只按**未转义**的逗号切，
// `\,` 是值的一部分）的每个非空段都形如 `key=value`（key 是字母开头的属性类型）。
// 是 → 返回键（小写）→ 值表（同键首值胜，去引号与转义）；否（普通姓名、或某段不像
// key=value）→ ok=false。
func parseAttrString(s string) (map[string]string, bool) {
	segments := splitAttrSegments(s)
	values := map[string]string{}
	parsed := 0
	for _, seg := range segments {
		seg = strings.TrimSpace(seg)
		if seg == "" {
			return nil, false // 空段（如结尾逗号）→ 不当属性串，原样返回更安全
		}
		eq := strings.IndexByte(seg, '=')
		if eq <= 0 {
			return nil, false
		}
		key := strings.ToLower(strings.TrimSpace(seg[:eq]))
		if !isAttrKey(key) {
			return nil, false
		}
		value := unquoteAttrValue(seg[eq+1:])
		if _, exists := values[key]; !exists {
			values[key] = value
		}
		parsed++
	}
	if parsed == 0 {
		return nil, false
	}
	return values, true
}

// splitAttrSegments 按未转义的逗号分段：`\` 让下一个字符（含 `,`）并入当前段；
// 引号内的逗号不分段（`cn="Zhang, San"` 是一段）。
func splitAttrSegments(s string) []string {
	var segments []string
	var cur strings.Builder
	inQuote := false
	var quote byte
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '\\' && i+1 < len(s) {
			cur.WriteByte(c)
			i++
			cur.WriteByte(s[i])
			continue
		}
		if inQuote {
			if c == quote {
				inQuote = false
			}
			cur.WriteByte(c)
			continue
		}
		if c == '"' || c == '\'' {
			inQuote = true
			quote = c
			cur.WriteByte(c)
			continue
		}
		if c == ',' {
			segments = append(segments, cur.String())
			cur.Reset()
			continue
		}
		cur.WriteByte(c)
	}
	return append(segments, cur.String())
}

// isAttrKey 判断属性类型名：字母开头、字母/数字/连字符（cn、en、ou、dc、uid、
// displayName……大小写不敏感，RFC4514 的 attr 允许数字开头但现场 IdP 不会，保守收紧）。
func isAttrKey(key string) bool {
	if key == "" || !isASCIILetter(key[0]) {
		return false
	}
	for i := 1; i < len(key); i++ {
		c := key[i]
		if !isASCIILetter(c) && (c < '0' || c > '9') && c != '-' {
			return false
		}
	}
	return true
}

func isASCIILetter(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

// unquoteAttrValue 去引号与 RFC4514 转义（\, \= \\ 等还原为字面字符）。
func unquoteAttrValue(v string) string {
	v = strings.TrimSpace(v)
	if len(v) >= 2 && (v[0] == '"' && v[len(v)-1] == '"' || v[0] == '\'' && v[len(v)-1] == '\'') {
		v = v[1 : len(v)-1]
	}
	if !strings.Contains(v, `\`) {
		return strings.TrimSpace(v)
	}
	var b strings.Builder
	for i := 0; i < len(v); i++ {
		if v[i] == '\\' && i+1 < len(v) {
			i++
		}
		b.WriteByte(v[i])
	}
	return strings.TrimSpace(b.String())
}

// truncateRunes 按 rune 截断（防超长串；utf8 安全，不会切出半个字符）。
func truncateRunes(s string, max int) string {
	if utf8.RuneCountInString(s) <= max {
		return s
	}
	runes := []rune(s)
	return string(runes[:max])
}
