package api

import (
	"encoding/json"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/ucm-system/testplane/server/internal/domain"
)

// 请求解析与投影的通用小工具（07 §1 的约定集中在这里）。

// splitCSV 解析多值查询参数（`status=running,queued`，07 §6）。
func splitCSV(s string) []string {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	parts := strings.Split(s, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if v := strings.TrimSpace(p); v != "" {
			out = append(out, v)
		}
	}
	return out
}

// parseQueryStrict 解析原始查询串并校验解码后的键/值（#380）。
//
// r.URL.Query() 会静默丢掉非法百分号编码的键值对；这里改用 url.ParseQuery 把
// 解码错误显式变成 400，并拒绝非法 UTF-8、NUL 与其他控制字符——这些值传入
// PostgreSQL 会触发编码/协议错误，最终被错误地映射成 500 INTERNAL_ERROR。
// 合法 Unicode（如 submitter=张三）不受影响。
func parseQueryStrict(rawQuery string) (url.Values, error) {
	q, err := url.ParseQuery(rawQuery)
	if err != nil {
		return nil, domain.NewFailureError(domain.CodeValidationError,
			"查询参数不是合法的 URL 编码", map[string]any{"param": "query", "reason": "invalid_encoding"})
	}
	for key, values := range q {
		if err := validateQueryText(key, "query"); err != nil {
			return nil, err
		}
		for _, v := range values {
			if err := validateQueryText(v, key); err != nil {
				return nil, err
			}
		}
	}
	return q, nil
}

// validateQueryText 校验一个已解码的查询键或值：必须是合法 UTF-8，且不含
// NUL 或其他控制字符（C0/DEL/C1，含换行、制表符）。
func validateQueryText(v, param string) error {
	if !utf8.ValidString(v) {
		return domain.NewFailureError(domain.CodeValidationError,
			"查询参数 "+param+" 不是合法的 UTF-8",
			map[string]any{"param": param, "reason": "invalid_utf8"})
	}
	if strings.IndexFunc(v, unicode.IsControl) >= 0 {
		return domain.NewFailureError(domain.CodeValidationError,
			"查询参数 "+param+" 不能包含 NUL 或控制字符",
			map[string]any{"param": param, "reason": "control_character"})
	}
	return nil
}

// atoiDefault 解析整数查询参数；空/非法返回默认值。
func atoiDefault(s string, def int) int {
	if s == "" {
		return def
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return def
	}
	return n
}

// normalizeSubmitterFilter 把 submitter 过滤值归一成 tasks.submitted_by 的存储形态
// `user:<subject>`：调用方传裸 subject（文档示例 dev,qa）或带 `user:` 前缀都接受（#356）。
func normalizeSubmitterFilter(s string) string {
	s = strings.TrimSpace(s)
	for strings.HasPrefix(s, "user:") {
		s = strings.TrimPrefix(s, "user:")
	}
	if s == "" {
		return ""
	}
	return "user:" + s
}

// itoa 整数转字符串（路径拼接用）。
func itoa(v int) string { return strconv.Itoa(v) }

// firstNonEmptyStr 返回第一个非空字符串。
func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

// safePathComponent 拒绝路径穿越（C-7.5：不拼接用户输入中的 ..）。
func safePathComponent(v string) (string, bool) {
	if v == "" || v == "." || v == ".." || strings.ContainsAny(v, `/\`) {
		return "", false
	}
	return v, true
}

// timeLayoutRFC3339 是响应里时间统一用的格式（UTC，带 Z）。
const timeLayoutRFC3339 = time.RFC3339

// marshalPayload 是事件/审计载荷的统一 marshal（失败给空对象，不冒泡）。
func marshalPayload(v any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		return json.RawMessage(`{}`)
	}
	return b
}
