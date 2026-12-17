package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// issueCodesSourcePath 是 issue code 常量的唯一实现来源。
const issueCodesSourcePath = "../../server/internal/domain/codes.go"

// loadIssueCodeConstants 从 domain 源码解析 IssueCode* 常量的字面量值。
// tools/contract 与 server 是两个独立 Go module，因此读取源码而不是跨 module import。
func loadIssueCodeConstants(t *testing.T) map[string]string {
	t.Helper()
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, issueCodesSourcePath, nil, 0)
	if err != nil {
		t.Fatalf("解析 %s 失败：%v", issueCodesSourcePath, err)
	}
	out := map[string]string{}
	for _, decl := range file.Decls {
		gen, ok := decl.(*ast.GenDecl)
		if !ok || gen.Tok != token.CONST {
			continue
		}
		for _, spec := range gen.Specs {
			vs, ok := spec.(*ast.ValueSpec)
			if !ok {
				continue
			}
			for i, name := range vs.Names {
				if !strings.HasPrefix(name.Name, "IssueCode") || i >= len(vs.Values) {
					continue
				}
				lit, ok := vs.Values[i].(*ast.BasicLit)
				if !ok || lit.Kind != token.STRING {
					continue
				}
				value, err := strconv.Unquote(lit.Value)
				if err != nil {
					t.Fatalf("解析常量 %s 失败：%v", name.Name, err)
				}
				out[name.Name] = value
			}
		}
	}
	if len(out) == 0 {
		t.Fatalf("%s 里没有解析到 IssueCode 常量", issueCodesSourcePath)
	}
	return out
}

// issueCodeTokens 提取文档/夹具里所有输入校验或导出冲突相关的 code 字面量。
var issueCodeTokens = regexp.MustCompile(`\b(?:INPUT|TYPE|EXPORT_KEY|TOO)_[A-Z0-9_]+\b|\bREQUIRED(?:_[A-Z0-9_]+)?\b`)

func issueCodeValues(constants map[string]string) map[string]bool {
	out := map[string]bool{}
	for _, value := range constants {
		out[value] = true
	}
	return out
}

// staleIssueCodes 返回文本里不属于 domain.IssueCode* 常量的 code 字面量。
func staleIssueCodes(text string, constants map[string]string) []string {
	values := issueCodeValues(constants)
	seen := map[string]bool{}
	var stale []string
	for _, token := range issueCodeTokens.FindAllString(text, -1) {
		if values[token] || seen[token] {
			continue
		}
		seen[token] = true
		stale = append(stale, token)
	}
	sort.Strings(stale)
	return stale
}

// TestJSONLInputIssueCodeConstantsStable 锁住实现侧的稳定取值，防止静默改名。
func TestJSONLInputIssueCodeConstantsStable(t *testing.T) {
	constants := loadIssueCodeConstants(t)
	want := map[string]string{
		"IssueCodeRequired":       "REQUIRED",
		"IssueCodeTypeMismatch":   "TYPE_MISMATCH",
		"IssueCodeInputSyntax":    "INPUT_SYNTAX",
		"IssueCodeInputTooLarge":  "INPUT_TOO_LARGE",
		"IssueCodeTooManyRecords": "TOO_MANY_RECORDS",
		"IssueCodeExportDupKey":   "EXPORT_KEY_DUP",
	}
	for name, value := range want {
		if got := constants[name]; got != value {
			t.Errorf("%s = %q，期望稳定值 %q", name, got, value)
		}
	}
}

// TestOpenAPIIssueCodesMatchDomainConstants 要求 OpenAPI 示例/说明与实现常量是同一套 code。
func TestOpenAPIIssueCodesMatchDomainConstants(t *testing.T) {
	constants := loadIssueCodeConstants(t)
	spec := loadRealSpec(t)
	schemas := asMap(asMap(spec.Raw["components"])["schemas"])
	validationIssue := asMap(schemas["ValidationIssue"])
	props := asMap(validationIssue["properties"])

	codeProp := asMap(props["code"])
	if codeProp == nil {
		t.Fatal("components.schemas.ValidationIssue 缺少 code 属性")
	}
	if got, want := asString(codeProp["example"]), constants["IssueCodeTypeMismatch"]; got != want {
		t.Errorf("ValidationIssue.code.example = %q，期望实现值 %q", got, want)
	}
	desc := asString(codeProp["description"])
	for _, name := range []string{
		"IssueCodeInputSyntax", "IssueCodeTypeMismatch", "IssueCodeRequired",
		"IssueCodeInputTooLarge", "IssueCodeTooManyRecords", "IssueCodeExportDupKey",
	} {
		value := constants[name]
		if !strings.Contains(desc, "`"+value+"`") {
			t.Errorf("ValidationIssue.code.description 未列出稳定值 %q（%s）", value, name)
		}
	}
	if asMap(props["field"]) == nil {
		t.Error("ValidationIssue 缺少 field 属性：jsonl 字段级 issue 实际会返回 field")
	}

	responses := asMap(asMap(spec.Raw["components"])["responses"])
	badRequest := asMap(responses["BadRequest"])
	example := asMap(asMap(asMap(badRequest["content"])["application/json"])["example"])
	issues := asSlice(asMap(example["detail"])["issues"])
	if len(issues) == 0 {
		t.Fatal("BadRequest 响应示例缺少 detail.issues[]")
	}
	values := issueCodeValues(constants)
	hasTypeMismatch := false
	for _, item := range issues {
		issue := asMap(item)
		code := asString(issue["code"])
		if !values[code] {
			t.Errorf("BadRequest 示例 code=%q 不是 domain.IssueCode* 常量值", code)
		}
		if code == constants["IssueCodeTypeMismatch"] {
			hasTypeMismatch = true
		}
	}
	if !hasTypeMismatch {
		t.Errorf("BadRequest 示例应覆盖 %s", constants["IssueCodeTypeMismatch"])
	}

	raw, err := os.ReadFile(realSpecPath)
	if err != nil {
		t.Fatalf("读取 %s 失败：%v", realSpecPath, err)
	}
	if stale := staleIssueCodes(string(raw), constants); len(stale) > 0 {
		t.Errorf("server/api/openapi.yaml 含实现不存在的 issue code：%v", stale)
	}
}

// TestUserFacingIssueCodeDocsMatchDomainConstants 防止 Agent 文档、设计文档与测试夹具再漂移。
func TestUserFacingIssueCodeDocsMatchDomainConstants(t *testing.T) {
	constants := loadIssueCodeConstants(t)
	docs := []struct {
		name string
		path string
		want []string
	}{
		{
			name: "Agent playbook",
			path: "../../docs/agents/argus-playbook.md",
			want: []string{"INPUT_SYNTAX", "TYPE_MISMATCH", "REQUIRED", "INPUT_TOO_LARGE", "TOO_MANY_RECORDS", "EXPORT_KEY_DUP"},
		},
		{
			name: "API design doc",
			path: "../../design/views/07-api.md",
			want: []string{"INPUT_SYNTAX", "TYPE_MISMATCH", "REQUIRED", "INPUT_TOO_LARGE", "TOO_MANY_RECORDS", "EXPORT_KEY_DUP"},
		},
		{
			name: "llms.txt",
			path: "../../web/public/llms.txt",
			want: []string{"INPUT_SYNTAX", "TYPE_MISMATCH", "REQUIRED", "INPUT_TOO_LARGE", "TOO_MANY_RECORDS", "EXPORT_KEY_DUP"},
		},
		{
			name: "submit-task skill",
			path: "../../skills/argus-submit-task/SKILL.md",
			want: []string{"EXPORT_KEY_DUP", "TOO_MANY_RECORDS"},
		},
		{
			name: "e2e submit fixture",
			path: "../../tools/e2e/e2e_test.go",
			want: []string{"TYPE_MISMATCH"},
		},
	}
	for _, doc := range docs {
		t.Run(doc.name, func(t *testing.T) {
			raw, err := os.ReadFile(doc.path)
			if err != nil {
				t.Fatalf("读取 %s 失败：%v", doc.path, err)
			}
			text := string(raw)
			if stale := staleIssueCodes(text, constants); len(stale) > 0 {
				t.Errorf("%s 含实现不存在的 issue code：%v", doc.path, stale)
			}
			for _, want := range doc.want {
				if !issueCodeTokens.MatchString(want) {
					t.Errorf("测试期望 %q 不是 issue code token", want)
				}
				if !strings.Contains(text, want) {
					t.Errorf("%s 未记录稳定 issue code %q", doc.path, want)
				}
			}
		})
	}
}

// TestIssueCodeDriftGateCanFail 保证漂移检测不是空转。
func TestIssueCodeDriftGateCanFail(t *testing.T) {
	constants := loadIssueCodeConstants(t)
	got := staleIssueCodes("`INPUT_TYPE_MISMATCH` `INPUT_REQUIRED_MISSING` `EXPORT_KEY_CONFLICT`", constants)
	want := []string{"EXPORT_KEY_CONFLICT", "INPUT_REQUIRED_MISSING", "INPUT_TYPE_MISMATCH"}
	sort.Strings(want)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("staleIssueCodes = %v，期望 %v", got, want)
	}
	if stale := staleIssueCodes("`INPUT_SYNTAX` `TYPE_MISMATCH` `REQUIRED`", constants); len(stale) != 0 {
		t.Fatalf("合法常量不应被判 stale：%v", stale)
	}
}
