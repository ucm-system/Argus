package domain

import (
	"strings"
	"testing"
)

// C-8.4：输入校验（D-66/D-67）。jsonl 语法级 + 结构级；yaml/text 仅语法级。
func TestValidateJSONLInput(t *testing.T) {
	params := []Param{
		{Name: "dataset", Type: "string", Required: true},
		{Name: "input", Type: "integer"},
		{Name: "concurrency", Type: "number"},
		{Name: "tags", Type: "array"},
	}

	t.Run("合法多行", func(t *testing.T) {
		raw := "# 注释行\n" +
			`{"dataset":"/data/a","input":512,"concurrency":8,"tags":["x"]}` + "\n" +
			"\n" +
			`{"dataset":"/data/b","input":1024,"concurrency":8.5,"extra":"放行"}`
		issues := ValidateJSONLInput(raw, params)
		if len(issues) != 0 {
			t.Fatalf("issues = %v", issues)
		}
	})

	t.Run("非法 JSON 带行号", func(t *testing.T) {
		raw := "{\"dataset\":\"/a\"}\n{broken"
		issues := ValidateJSONLInput(raw, params)
		if len(issues) == 0 || issues[0].Line != 2 || issues[0].Code != IssueCodeInputSyntax {
			t.Fatalf("issues = %v, want line=2 INPUT_SYNTAX", issues)
		}
	})

	t.Run("行不是对象", func(t *testing.T) {
		issues := ValidateJSONLInput("[1,2]", params)
		if len(issues) == 0 || issues[0].Code != IssueCodeInputSyntax {
			t.Fatalf("issues = %v, want INPUT_SYNTAX", issues)
		}
	})

	t.Run("类型不匹配带字段名", func(t *testing.T) {
		raw := `{"dataset":123,"input":"512"}`
		issues := ValidateJSONLInput(raw, params)
		codes := map[string]bool{}
		for _, is := range issues {
			codes[is.Code+":"+is.Field] = true
		}
		if !codes[IssueCodeTypeMismatch+":dataset"] || !codes[IssueCodeTypeMismatch+":input"] {
			t.Fatalf("issues = %v", issues)
		}
	})

	t.Run("integer 接受 number 声明；number 不接受小数给 integer", func(t *testing.T) {
		p := []Param{{Name: "n", Type: "number"}, {Name: "i", Type: "integer"}}
		issues := ValidateJSONLInput(`{"n":8,"i":8}`, p)
		if len(issues) != 0 {
			t.Fatalf("issues = %v", issues)
		}
		issues = ValidateJSONLInput(`{"n":8,"i":8.5}`, p)
		if len(issues) != 1 || issues[0].Field != "i" {
			t.Fatalf("issues = %v", issues)
		}
	})

	t.Run("required 缺失", func(t *testing.T) {
		issues := ValidateJSONLInput(`{"input":1}`, params)
		found := false
		for _, is := range issues {
			if is.Code == IssueCodeRequired && is.Field == "dataset" {
				found = true
			}
		}
		if !found {
			t.Fatalf("issues = %v, want REQUIRED dataset", issues)
		}
	})

	t.Run("空输入缺 required", func(t *testing.T) {
		issues := ValidateJSONLInput("", params)
		if len(issues) == 0 || issues[0].Code != IssueCodeRequired {
			t.Fatalf("issues = %v", issues)
		}
	})

	t.Run("未声明字段放行", func(t *testing.T) {
		issues := ValidateJSONLInput(`{"dataset":"/a","unknown_key":true}`, params)
		for _, is := range issues {
			if is.Field == "unknown_key" {
				t.Fatalf("未声明字段应放行: %v", issues)
			}
		}
	})
}

func TestValidateYAMLInput(t *testing.T) {
	if issues := ValidateYAMLInput("model: Qwen3-32B\nreplicas: 1\n"); len(issues) != 0 {
		t.Fatalf("合法 yaml 被拒: %v", issues)
	}
	issues := ValidateYAMLInput("a: [unclosed")
	if len(issues) == 0 || issues[0].Code != IssueCodeInputSyntax {
		t.Fatalf("非法 yaml 应报 INPUT_SYNTAX: %v", issues)
	}
}

func TestValidateTextInput(t *testing.T) {
	if issues := ValidateTextInput("anything at all\n不校验"); len(issues) != 0 {
		t.Fatalf("text 输入应零校验: %v", issues)
	}
}

func TestInputFileName(t *testing.T) {
	cases := map[string]string{
		InputFormatJSONL: "params.jsonl",
		InputFormatYAML:  "params.yaml",
		InputFormatText:  "params.txt",
		"":               "params.jsonl",
	}
	for f, want := range cases {
		if got := InputFileName(f); got != want {
			t.Errorf("InputFileName(%q) = %q, want %q", f, got, want)
		}
	}
}

// C-8.5 第 5 条：endpoint_key 规范化。
func TestNormalizeEndpointKey(t *testing.T) {
	cases := []struct{ raw, want string }{
		{"http://10.0.0.10:8000/v1", "http://10.0.0.10:8000"},
		{"HTTP://Example.COM", "http://example.com:80"},
		{"https://example.com", "https://example.com:443"},
		{"10.0.0.10:8000", "http://10.0.0.10:8000"},
	}
	for _, c := range cases {
		if got := NormalizeEndpointKey(c.raw); got != c.want {
			t.Errorf("NormalizeEndpointKey(%q) = %q, want %q", c.raw, got, c.want)
		}
	}
	k := NormalizeEndpointKey("::bad url::")
	if !strings.HasPrefix(k, "raw:") {
		t.Errorf("解析失败应退化为 raw:<sha256>，得到 %q", k)
	}
	if k != NormalizeEndpointKey("::bad url::") {
		t.Error("同一字符串的 raw 键必须互斥一致")
	}
}

func TestPublicParamsEnv(t *testing.T) {
	env := PublicParamsEnv(Endpoint{BaseURL: "http://x/v1", ModelName: "m"})
	if env[EnvServedURL] != "http://x/v1" || env[EnvServedModelName] != "m" {
		t.Fatalf("env = %v", env)
	}
	if _, ok := env[EnvModelPath]; ok {
		t.Error("空值不应注入")
	}
	for _, name := range PublicParamEnvs() {
		if !strings.HasPrefix(name, "AG_") {
			t.Errorf("公共参数 env 必须是 AG_* 前缀（D-66），得到 %q", name)
		}
	}
}

func TestReleaseName(t *testing.T) {
	n := ReleaseName("t-20261110-0001", 1)
	if !strings.HasPrefix(n, "arg-") || len(n) != 4+12 {
		t.Fatalf("release name = %q, want arg- + 12 hex（D-44）", n)
	}
	if n == ReleaseName("t-20261110-0001", 2) {
		t.Error("不同 attempt 必须派生不同 release（fresh deploy，§7.8）")
	}
}

// issue #238：数值/布尔给了 string 参数时，TYPE_MISMATCH 消息要带可操作提示。
func TestValidateJSONLInputTypeMismatchHint(t *testing.T) {
	params := []Param{
		{Name: "repeat_rate", Type: "string", Required: true},
		{Name: "flag", Type: "string"},
	}
	raw := `{"repeat_rate":90}` + "\n" + `{"repeat_rate":"0.9","flag":true}`
	issues := ValidateJSONLInput(raw, params)
	if len(issues) != 2 {
		t.Fatalf("issues = %v，期望 2 条", issues)
	}
	for _, issue := range issues {
		if issue.Code != IssueCodeTypeMismatch {
			t.Fatalf("code = %s，期望 TYPE_MISMATCH", issue.Code)
		}
		if !strings.Contains(issue.Message, "声明为 string") || !strings.Contains(issue.Message, "加引号") {
			t.Errorf("message 缺可操作提示：%s", issue.Message)
		}
	}
	// 反向：string 参数给字符串值不报（hint 只该出现在数值/布尔给 string 的场景）。
	issues = ValidateJSONLInput(`{"repeat_rate":"90","flag":"on"}`, params)
	if len(issues) != 0 {
		t.Fatalf("合法字符串不应报：%v", issues)
	}
}

// issue #371：jsonl 输入 issue code 是稳定的 API 契约，文档示例必须与这里返回的字面量一致。
func TestValidateJSONLInputIssueCodesAreStable(t *testing.T) {
	stableConstants := map[string]string{
		"REQUIRED":         IssueCodeRequired,
		"TYPE_MISMATCH":    IssueCodeTypeMismatch,
		"INPUT_SYNTAX":     IssueCodeInputSyntax,
		"INPUT_TOO_LARGE":  IssueCodeInputTooLarge,
		"TOO_MANY_RECORDS": IssueCodeTooManyRecords,
		"EXPORT_KEY_DUP":   IssueCodeExportDupKey,
	}
	for want, got := range stableConstants {
		if got != want {
			t.Errorf("issue code 常量值变化：got %q, want %q", got, want)
		}
	}

	params := []Param{
		{Name: "dataset", Type: "string", Required: true},
		{Name: "limit", Type: "integer", Required: true},
	}
	cases := []struct {
		name string
		raw  string
		code string
		line int
	}{
		{"类型不符", `{"dataset":"/a","limit":"ten"}`, "TYPE_MISMATCH", 1},
		{"缺 required", `{"dataset":"/a"}`, "REQUIRED", 1},
		{"逐行解析失败", "{not json", "INPUT_SYNTAX", 1},
		{"行不是对象", `[1,2]`, "INPUT_SYNTAX", 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			issues := ValidateJSONLInput(tc.raw, params)
			if len(issues) == 0 {
				t.Fatalf("没有返回 issue")
			}
			if issues[0].Code != tc.code || issues[0].Line != tc.line {
				t.Fatalf("first issue = %+v, want code=%s line=%d", issues[0], tc.code, tc.line)
			}
		})
	}
}

func TestValidateJSONLInputCardinality(t *testing.T) {
	params := []Param{
		{Name: "dataset", Type: "string", Required: true},
		{Name: "limit", Type: "integer"},
	}
	one := `{"dataset":"/a","limit":1}`
	two := `{"dataset":"/b","limit":2}`

	// single：0 或 1 条有效记录合法（空行与 # 注释不计），0 条仍由 required 规则处理。
	if issues := ValidateJSONLInputCardinality("# 注释\n\n"+one+"\n", params, InputCardinalitySingle); len(issues) != 0 {
		t.Fatalf("single + 单条记录应通过: %v", issues)
	}
	if issues := ValidateJSONLInputCardinality("", params, InputCardinalitySingle); len(issues) == 0 ||
		issues[0].Code != IssueCodeRequired {
		t.Fatalf("single + 空输入仍应按 required 拒绝: %v", issues)
	}

	// single：第二条有效记录在它所在的行报 TOO_MANY_RECORDS。
	raw := "# 注释\n" + one + "\n\n" + two + "\n"
	issues := ValidateJSONLInputCardinality(raw, params, InputCardinalitySingle)
	if len(issues) != 1 {
		t.Fatalf("single + 两条记录应只有一条 TOO_MANY_RECORDS，实际 %v", issues)
	}
	if issues[0].Code != IssueCodeTooManyRecords || issues[0].Line != 4 || issues[0].Field != "" {
		t.Fatalf("issue = %+v, want TOO_MANY_RECORDS at line 4 with empty field", issues[0])
	}

	// multi（默认/空串）：多行是正常的多条记录。
	for _, cardinality := range []string{InputCardinalityMulti, ""} {
		if issues := ValidateJSONLInputCardinality(one+"\n"+two+"\n", params, cardinality); len(issues) != 0 {
			t.Fatalf("multi 多行应通过（cardinality=%q）: %v", cardinality, issues)
		}
	}

	// ValidateInputCardinality 透传到 jsonl；yaml/text 不受 cardinality 影响。
	if issues := ValidateInputCardinality(InputFormatJSONL, one+"\n"+two+"\n", params, InputCardinalitySingle); len(issues) != 1 ||
		issues[0].Code != IssueCodeTooManyRecords {
		t.Fatalf("ValidateInputCardinality 未透传 single: %v", issues)
	}
}
