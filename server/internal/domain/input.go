package domain

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

// 本文件是 C-8.4（输入校验）与 C-8.5（公共参数注入、endpoint_key 规范化）的
// 纯函数实现。
//
// v2 裁决（D-66/D-67）：业务输入**不走 argv**——平台把提交的输入原文按 Runner 的
// input_format 校验后落盘为输入文件（AG_PARAMS_FILE 注入路径），entry 的 argv 恒空。
// 输入校验只做词法/结构级：jsonl 逐行 JSON.parse + "是对象" + 类型/required 存在性；
// yaml/text 仅语法级。枚举、范围、正则、跨字段约束一律归 Runner（§5.4）。
// 所有函数**无 IO**、不 shell；错误带行号 + 字段名。

const (
	// MaxInputLineBytes 是 jsonl 单行的字节上限（C-8.4 防滥用）。
	MaxInputLineBytes = 1 << 20 // 1 MiB
	// MaxInputLines 是 jsonl 总行数上限（C-8.4 防滥用）。
	MaxInputLines = 100000
)

// InputFileName 返回该 input_format 的输入文件约定名（§5.3：params.jsonl / params.yaml / params.txt）。
func InputFileName(format string) string {
	switch format {
	case InputFormatYAML:
		return "params.yaml"
	case InputFormatText:
		return "params.txt"
	default:
		return "params.jsonl"
	}
}

// jsonTypeOf 返回 JSON 值的类型名（object/array/string/number/integer/boolean/null），
// 供 parameters[].type 的结构校验使用；integer 单独区分（number 且无小数部分）。
func jsonTypeOf(raw json.RawMessage) string {
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return ""
	}
	switch t := v.(type) {
	case map[string]any:
		return "object"
	case []any:
		return "array"
	case string:
		return "string"
	case json.Number:
		if _, err := t.Int64(); err == nil {
			return "integer"
		}
		return "number"
	case bool:
		return "boolean"
	case nil:
		return "null"
	}
	return ""
}

// ValidateJSONLInput 按 C-8.4 校验 jsonl 输入原文（默认 cardinality=multi）：
//   - 逐行 JSON.parse（错误带行号）；
//   - 校验"是对象"（错误带行号）；
//   - 按 params 校验字段**类型**与 **required 存在性**（错误带行号 + 字段名）；
//   - 未声明的字段**放行**（是否允许归 Runner 决定，§5.4）；
//   - 空行跳过；`#` 开头为注释行跳过；
//   - 单行超 MaxInputLineBytes、总行数超 MaxInputLines → 防滥用拒绝。
func ValidateJSONLInput(raw string, params []Param) []ValidationIssue {
	return ValidateJSONLInputCardinality(raw, params, InputCardinalityMulti)
}

// ValidateJSONLInputCardinality 与 ValidateJSONLInput 相同，额外校验记录数上限：
// cardinality=single 时最多一条有效记录（空行/`#` 注释不计）；出现第二条时在第二条所在行加
// TOO_MANY_RECORDS。0 条不因 cardinality 报错，required 校验仍按原规则拦截。
func ValidateJSONLInputCardinality(raw string, params []Param, cardinality string) []ValidationIssue {
	var issues []ValidationIssue
	add := func(line int, code, field, format string, args ...any) {
		issues = append(issues, ValidationIssue{
			Path: "input", Code: code, Field: field, Line: line,
			Message: fmt.Sprintf(format, args...),
		})
	}
	if raw == "" {
		// 空输入：required 字段校验仍然成立（全部缺失）。
		for _, p := range params {
			if p.Required {
				add(1, IssueCodeRequired, p.Name, "输入为空，缺少必填字段 %q", p.Name)
			}
		}
		return issues
	}

	byName := make(map[string]Param, len(params))
	for _, p := range params {
		byName[p.Name] = p
	}

	lines := strings.Split(raw, "\n")
	present := map[string]bool{}
	count := 0
	recordCount := 0
	if cardinality == "" {
		cardinality = InputCardinalityMulti
	}
	for i, line := range lines {
		lineNo := i + 1
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		count++
		if count > MaxInputLines {
			add(lineNo, IssueCodeInputTooLarge, "", "行数超过上限 %d", MaxInputLines)
			return issues
		}
		if len(line) > MaxInputLineBytes {
			add(lineNo, IssueCodeInputTooLarge, "", "单行超过 %d 字节", MaxInputLineBytes)
			continue
		}
		var obj map[string]json.RawMessage
		if err := json.Unmarshal([]byte(trimmed), &obj); err != nil {
			add(lineNo, IssueCodeInputSyntax, "", "第 %d 行不是合法 JSON: %s", lineNo, err.Error())
			continue
		}
		recordCount++
		if cardinality == InputCardinalitySingle && recordCount == 2 {
			add(lineNo, IssueCodeTooManyRecords, "",
				"该 Runner 仅接受单条记录；第 %d 行是多余的第二条记录（input_cardinality: single）", lineNo)
		}
		for name, val := range obj {
			p, declared := byName[name]
			if !declared {
				continue // 未声明字段放行（§5.4）
			}
			present[name] = true
			got := jsonTypeOf(val)
			if got == "" {
				add(lineNo, IssueCodeInputSyntax, name, "第 %d 行字段 %q 不是合法 JSON 值", lineNo, name)
				continue
			}
			if got == "null" {
				continue // null 视为"未提供"，由 required 校验处理
			}
			// number 接受 integer（jsonl 里 512 是合法的 number）；integer 不接受带小数的 number。
			typeOK := got == p.Type ||
				(p.Type == "number" && got == "integer")
			if !typeOK {
				// issue #238：最常踩的是「值本身是数值/布尔，但参数声明为 string」
				// （如 repeat_rate 写成裸数字 90）。只说「声明为 string」用户不知道
				// 怎么改，补一句可操作提示。
				msg := fmt.Sprintf("第 %d 行字段 %q 类型为 %s，声明为 %s", lineNo, name, got, p.Type)
				if p.Type == "string" && (got == "number" || got == "integer" || got == "boolean") {
					msg += "；该参数声明为字符串，请把值加引号写成字符串（如 \"90\"）"
				}
				add(lineNo, IssueCodeTypeMismatch, name, "%s", msg)
			}
		}
	}
	for _, p := range params {
		if p.Required && !present[p.Name] {
			add(1, IssueCodeRequired, p.Name, "缺少必填字段 %q", p.Name)
		}
	}
	return issues
}

// ValidateYAMLInput 按 C-8.4 对 yaml 输入做**语法级**校验（可解析即可；语义完全归 Runner）。
func ValidateYAMLInput(raw string) []ValidationIssue {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var v any
	if err := yaml.Unmarshal([]byte(raw), &v); err != nil {
		return []ValidationIssue{{
			Path: "input", Code: IssueCodeInputSyntax,
			Message: "yaml 语法错误: " + err.Error(),
		}}
	}
	return nil
}

// ValidateTextInput 对 text 输入不做校验（§5.4：语义完全归 Runner）。
func ValidateTextInput(raw string) []ValidationIssue { return nil }

// ValidateInput 是提交校验的一步到位入口（C-8.4）：按 input_format 分派。
// yaml/text 时 parameters 必须为 []（由提交校验另行保证，这里不重复判）。
func ValidateInput(format, raw string, params []Param) []ValidationIssue {
	return ValidateInputCardinality(format, raw, params, InputCardinalityMulti)
}

// ValidateInputCardinality 与 ValidateInput 相同，并为 jsonl 传入记录数上限声明。
func ValidateInputCardinality(format, raw string, params []Param, cardinality string) []ValidationIssue {
	switch format {
	case InputFormatYAML:
		return ValidateYAMLInput(raw)
	case InputFormatText:
		return ValidateTextInput(raw)
	default:
		return ValidateJSONLInputCardinality(raw, params, cardinality)
	}
}

// ---- 公共参数与 endpoint_key（C-8.5）--------------------------------------

// 公共参数保留字对应的环境变量（§5.4.1 / D-66：名称固定，禁止变体）。
const (
	EnvServedURL       = "AG_SERVED_URL"
	EnvServedModelName = "AG_SERVED_MODEL_NAME"
	EnvModelPath       = "AG_MODEL_PATH"
	EnvDeployRef       = "AG_DEPLOY_REF"
	// 元信息 env（附录 B：每 Job 恒注入）。
	EnvTaskID     = "AG_TASK_ID"
	EnvAttempt    = "AG_ATTEMPT"
	EnvRunnerSeq  = "AG_RUNNER_SEQ"
	EnvParamsFile = "AG_PARAMS_FILE"
	EnvOutputDir  = "AG_OUTPUT_DIR"
)

// PublicParamEnvs 返回三个公共参数 env 名（顺序固定）。
func PublicParamEnvs() []string {
	return []string{EnvServedURL, EnvServedModelName, EnvModelPath}
}

// PublicParamsEnv 把 Endpoint 投影成注入 env（只含有值的项；D-27：deploy XOR service）。
func PublicParamsEnv(ep Endpoint) map[string]string {
	out := map[string]string{}
	if ep.BaseURL != "" {
		out[EnvServedURL] = ep.BaseURL
	}
	if ep.ModelName != "" {
		out[EnvServedModelName] = ep.ModelName
	}
	if ep.ModelPath != "" {
		out[EnvModelPath] = ep.ModelPath
	}
	if ep.DeployRef != "" {
		out[EnvDeployRef] = ep.DeployRef
	}
	return out
}

// NormalizeEndpointKey 计算端点互斥键（C-8.5 第 5 条，仅外接模式租约用）：
// 无 scheme 补 http；host 小写；端口补默认（80/443）；key = scheme://host:port；
// 解析失败时退化为 raw:<sha256>，仍保证同一字符串互斥。
func NormalizeEndpointKey(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if !strings.Contains(s, "://") {
		s = "http://" + s
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		sum := sha256.Sum256([]byte(raw))
		return "raw:" + hex.EncodeToString(sum[:])
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme == "" {
		scheme = "http"
	}
	hostname := strings.ToLower(u.Hostname())
	port := u.Port()
	if port == "" {
		switch scheme {
		case "https":
			port = "443"
		case "http":
			port = "80"
		}
	}
	host := hostname
	if port != "" {
		host = net.JoinHostPort(hostname, port)
	}
	return scheme + "://" + host
}

// EndpointFromManifest 把提交里的 service 对象投影成 Endpoint（C-8.5 第 1 条）。
// source 只有 genet 或 service 两种。
func EndpointFromManifest(url, modelName, modelPath string) Endpoint {
	return Endpoint{
		Key:       NormalizeEndpointKey(url),
		BaseURL:   url,
		ModelName: modelName,
		ModelPath: modelPath,
	}
}

// ReleaseName 按 D-44 派生 Genet release 名："arg-" + sha256(task_id:attempt_no)[:12]。
// 必须满足 ^[a-z][a-z0-9-]{0,52}$（arg- 前缀 + 12 个 hex，天然满足）。
// 提交者非空时用 ReleaseNameWithUser（runner 侧派生必须与其同式，D-44）。
func ReleaseName(taskID string, attemptNo int) string {
	sum := sha256.Sum256([]byte(taskID + ":" + strconv.Itoa(attemptNo)))
	return "arg-" + hex.EncodeToString(sum[:])[:12]
}

// releaseUserFragment 把提交者转成 release 名可用的片段（issue #310：userName 合法进
// podName）。SanitizeLabelValue 的输出含 . _（label 合法、release 名非法）→ 再映射为
// '-'、裁边、截 16（总长 4+12+1+16=33，稳在 ^[a-z][a-z0-9-]{0,52}$ 内）。空提交者返回
// 空——release 名与旧公式完全一致（向后兼容，独立/外接运行不受影响）。
func releaseUserFragment(submittedBy string) string {
	if strings.TrimSpace(submittedBy) == "" {
		return ""
	}
	frag := SanitizeLabelValue(submittedBy)
	if frag == "" {
		return ""
	}
	frag = strings.NewReplacer(".", "-", "_", "-").Replace(frag)
	frag = strings.Trim(frag, "-")
	if len(frag) > 16 {
		frag = frag[:16]
	}
	return strings.TrimRight(frag, "-")
}

// UserFragment 是工号片段（issue #310）：SanitizeLabelValue 再压到 K8s 名字字符集
// （. _ → -）、裁边、截 16。命名片段的**兜底**来源（邮箱缺失时，issue #334）。
func UserFragment(submittedBy string) string {
	return releaseUserFragment(submittedBy)
}

// UserSlug 把邮箱转成名字片段（issue #334）：取 @ 前的本地部分 → 小写 → 非
// [a-z0-9-] 一律 '-' → 折叠连续 '-' → 去首尾 '-' → 超 16 截断并以 "-<sha256 前 8 位>"
// 尾缀保持稳定。空/非法返回空（调用方回落工号片段）。同名本地部分（a@x 与 a@y）
// 按「前缀即标识」处理——同一 slug。
func UserSlug(email string) string {
	local := strings.TrimSpace(email)
	at := strings.IndexByte(local, '@')
	if at <= 0 {
		return "" // 无 @ 或 @ 在首位（无本地部分）→ 非法邮箱，调用方回落工号
	}
	local = local[:at]
	local = strings.ToLower(local)
	var b strings.Builder
	prevDash := false
	for i := 0; i < len(local); i++ {
		c := local[i]
		ok := (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-'
		if !ok {
			c = '-'
		}
		if c == '-' && prevDash {
			continue // 折叠连续 '-'
		}
		prevDash = c == '-'
		b.WriteByte(c)
	}
	local = strings.Trim(b.String(), "-")
	if local == "" {
		return ""
	}
	if len(local) > 16 {
		sum := sha256.Sum256([]byte(strings.TrimSpace(email)))
		local = local[:7] + "-" + hex.EncodeToString(sum[:])[:8]
	}
	return strings.TrimRight(local, "-")
}

// RunnerNameFragment 返回 runner Job/Pod 名与 Genet release 名共用的用户片段
// （issue #334：邮箱前缀 slug 优先——一眼认人、与通讯录一致；邮箱缺失/非法回落
// 工号片段）。两处命名必须同式，改这里就一起变。
func RunnerNameFragment(submittedEmail, submittedBy string) string {
	if frag := UserSlug(submittedEmail); frag != "" {
		return frag
	}
	return releaseUserFragment(submittedBy)
}

// ReleaseNameWithUser 在 D-44 公式上追加用户片段（issue #310/#334）：Genet 由 release
// 名派生工作负载名（arg-<hash>-engine-0-0），片段进 release 名 → **Pod 名前缀自带
// 提交者**，无需 Genet 支持 labels。片段 = RunnerNameFragment（邮箱 slug 优先，回落
// 工号）；hash 前缀不变——幂等键语义与泄漏重放（§9.6）不受影响；邮箱快照在 tasks
// 上冻结（submitted_email），已提交任务的名字不随邮箱变更漂移。
func ReleaseNameWithUser(taskID string, attemptNo int, submittedEmail, submittedBy string) string {
	base := ReleaseName(taskID, attemptNo)
	if frag := RunnerNameFragment(submittedEmail, submittedBy); frag != "" {
		return base + "-" + frag
	}
	return base
}
