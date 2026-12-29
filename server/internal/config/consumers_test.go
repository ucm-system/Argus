package config

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
)

// unconsumedAllowed 列出有意不设消费方的字段及原因。配置字段默认必须在 config 包之外被读取：
// 暴露一个设置了也不生效的环境变量，比不提供更糟（2026-12 审计 P3-04 发现三个从未接线的字段）。
var unconsumedAllowed = map[string]string{}

// TestEveryConfigFieldHasConsumer 遍历仓库里 config 包之外的非测试 Go 文件，统计对 Config
// 每个导出字段的引用（形如 `cfg.RetentionDays` 的选择子）。按名字匹配是保守的近似：别的类型
// 恰好有同名字段会让一个死字段漏网，但真正有消费方的字段不会被误报。
func TestEveryConfigFieldHasConsumer(t *testing.T) {
	typ := reflect.TypeOf(Config{})
	if typ.Kind() != reflect.Struct {
		t.Fatalf("Config 应为 struct，实际 %s", typ.Kind())
	}
	var fields []string
	for i := 0; i < typ.NumField(); i++ {
		if name := typ.Field(i).Name; ast.IsExported(name) {
			fields = append(fields, name)
		}
	}

	// 仓库根 = 含 server/go.mod 的目录；本测试在 server/internal/config 下运行。
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("找不到 %s/go.mod：%v", root, err)
	}

	used := map[string]bool{}
	fset := token.NewFileSet()
	walk := func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		if filepath.Dir(path) == filepath.Join(root, "internal", "config") {
			return nil
		}
		file, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			return err
		}
		ast.Inspect(file, func(n ast.Node) bool {
			if sel, ok := n.(*ast.SelectorExpr); ok {
				used[sel.Sel.Name] = true
			}
			return true
		})
		return nil
	}
	if err := filepath.WalkDir(root, walk); err != nil {
		t.Fatal(err)
	}

	var dead []string
	for _, name := range fields {
		if used[name] {
			continue
		}
		if _, ok := unconsumedAllowed[name]; ok {
			continue
		}
		dead = append(dead, name)
	}
	sort.Strings(dead)
	if len(dead) > 0 {
		t.Fatalf("以下 Config 字段在 config 包之外没有任何读取方，设置对应环境变量不会生效；"+
			"接线或删除它们，确属有意保留的请登记到 unconsumedAllowed 并写明原因：%v", dead)
	}
}
