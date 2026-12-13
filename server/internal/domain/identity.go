package domain

import (
	"crypto/sha1"
	"encoding/hex"
	"regexp"
	"strings"
)

// K8s label value 合法集：(([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9])?，最长 63。
const (
	labelValueMaxLen = 63
	// 截断保留 54 字符 + '-' + sha1 前 8 位 = 63：同名截断后仍可区分、映射稳定。
	labelValueTruncateKeep = 54
)

// labelValueIllegalChar 是脱敏后仍不合法的字符（小写化之后剩余的非 [a-z0-9._-]）。
var labelValueIllegalChar = regexp.MustCompile(`[^a-z0-9._-]`)

// SanitizeLabelValue 把提交者标识（tasks.submitted_by，形如 user:u1234567）转成合法的
// K8s label value（issue #310 诉求 2：':' 不在合法集、上限 63——直接当 label value 会被
// API server 以 Invalid value 拒掉，发生在 release create 阶段就是整个部署失败，比没有
// 标签更糟）。确定性映射：同一输入恒同一输出。原文的保留由调用方另行负责
// （annotation argus.io/submitted-by / 日志 / deploy-state identity）。
//
// 规则（issue #310 建议，平台公共函数）：
//  1. 去掉 user:/service: 等前缀；
//  2. 转小写，[^a-z0-9._-] → '-'；
//  3. 去掉首尾的非字母数字；
//  4. 超 63 截断为前 54 字符 + "-" + sha1(原文) 前 8 位；
//  5. 结果为空 → "unknown"。
func SanitizeLabelValue(sub string) string {
	s := strings.TrimSpace(sub)
	for {
		t := strings.TrimSpace(s)
		if strings.HasPrefix(t, "user:") {
			s = t[len("user:"):]
			continue
		}
		if strings.HasPrefix(t, "service:") {
			s = t[len("service:"):]
			continue
		}
		s = t
		break
	}
	s = strings.ToLower(s)
	s = labelValueIllegalChar.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-._")
	if len(s) > labelValueMaxLen {
		sum := sha1.Sum([]byte(sub))
		s = s[:labelValueTruncateKeep] + "-" + hex.EncodeToString(sum[:])[:8]
	}
	if s == "" {
		return "unknown"
	}
	return s
}
