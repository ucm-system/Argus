// Command runnerlint checks that every runners/*/runner.yaml exposes a readable
// user-facing description. The description is shown in the Runner directory,
// task submission page and GET /api/v1/runners; it must not turn into a
// changelog or leak internal design/issue references.
package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

const (
	maxDescriptionRunes = 1600
	maxDescriptionLines = 30
	minParagraphs       = 1
	maxParagraphs       = 3
)

// internalReference matches issue/design identifiers and working shorthand that
// belongs in CHANGELOG.md or design docs, not in a user-facing description.
var internalReference = regexp.MustCompile(
	`(?i)(D-\d+|§\s*\d+|C-\d+|issue\s*#|#\d+|\bR3\b|` +
		`口径|落档|收口|兜底|裁决|现场|死链|红线|旧平台|旧流水线|旧实现|上游 FAQ|` +
		`变更日志|变更记录|版本历史|故障复盘|翻车)`,
)

type issue struct {
	runner  string
	message string
}

type runnerDoc struct {
	Description string `yaml:"description"`
}

// lintDescription returns quality-gate failures for one description. It is
// shared by the CLI and the Go tests.
func lintDescription(runner, description string) []string {
	var problems []string
	if strings.TrimSpace(description) == "" {
		return []string{"description 不能为空"}
	}

	trimmed := strings.TrimSpace(description)
	runes := utf8.RuneCountInString(trimmed)
	lines := strings.Count(trimmed, "\n") + 1
	if runes > maxDescriptionRunes {
		problems = append(problems, fmt.Sprintf("description 共 %d 字符，超过上限 %d", runes, maxDescriptionRunes))
	}
	if lines > maxDescriptionLines {
		problems = append(problems, fmt.Sprintf("description 共 %d 行，超过上限 %d", lines, maxDescriptionLines))
	}

	paragraphs := 0
	inParagraph := false
	for _, line := range strings.Split(description, "\n") {
		if strings.TrimSpace(line) == "" {
			inParagraph = false
			continue
		}
		if !inParagraph {
			paragraphs++
			inParagraph = true
		}
	}
	if paragraphs < minParagraphs || paragraphs > maxParagraphs {
		problems = append(problems, fmt.Sprintf("description 共 %d 段，要求 %d~%d 段", paragraphs, minParagraphs, maxParagraphs))
	}

	if hits := uniqueMatches(internalReference, description); len(hits) > 0 {
		problems = append(problems, fmt.Sprintf("description 含内部编号/行话：%s", strings.Join(hits, "、")))
	}
	return problems
}

func uniqueMatches(re *regexp.Regexp, text string) []string {
	seen := make(map[string]bool)
	var out []string
	for _, match := range re.FindAllString(text, -1) {
		if !seen[match] {
			seen[match] = true
			out = append(out, match)
		}
	}
	sort.Strings(out)
	return out
}

func listRunners(root string) ([]string, error) {
	paths, err := filepath.Glob(filepath.Join(root, "runners", "*", "runner.yaml"))
	if err != nil {
		return nil, err
	}
	sort.Strings(paths)
	if len(paths) == 0 {
		return nil, fmt.Errorf("在 %s 下没有找到 runners/*/runner.yaml", root)
	}
	return paths, nil
}

func lintFile(path string) []string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return []string{fmt.Sprintf("读取失败：%v", err)}
	}
	var doc runnerDoc
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return []string{fmt.Sprintf("YAML 解析失败：%v", err)}
	}
	name := filepath.Base(filepath.Dir(path))
	return lintDescription(name, doc.Description)
}

func lintRepo(root string) ([]issue, error) {
	paths, err := listRunners(root)
	if err != nil {
		return nil, err
	}
	var issues []issue
	for _, path := range paths {
		name := filepath.Base(filepath.Dir(path))
		for _, problem := range lintFile(path) {
			issues = append(issues, issue{runner: name, message: problem})
		}
	}
	return issues, nil
}

func findRepoRoot(start string) (string, error) {
	dir, err := filepath.Abs(start)
	if err != nil {
		return "", err
	}
	for {
		if info, err := os.Stat(filepath.Join(dir, "runners")); err == nil && info.IsDir() {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("未找到包含 runners/ 的仓库根目录（从 %s 向上查找）", start)
		}
		dir = parent
	}
}

func main() {
	rootFlag := flag.String("root", ".", "仓库根目录；默认从当前目录向上查找 runners/")
	flag.Parse()

	root, err := findRepoRoot(*rootFlag)
	if err != nil {
		fmt.Fprintln(os.Stderr, "runnerlint:", err)
		os.Exit(2)
	}
	paths, err := listRunners(root)
	if err != nil {
		fmt.Fprintln(os.Stderr, "runnerlint:", err)
		os.Exit(2)
	}
	issues, err := lintRepo(root)
	if err != nil {
		fmt.Fprintln(os.Stderr, "runnerlint:", err)
		os.Exit(2)
	}

	for _, path := range paths {
		name := filepath.Base(filepath.Dir(path))
		raw, _ := os.ReadFile(path)
		var doc runnerDoc
		_ = yaml.Unmarshal(raw, &doc)
		desc := strings.TrimSpace(doc.Description)
		fmt.Printf("%-18s %4d 字符 / %2d 行 / %d 段\n", name, utf8.RuneCountInString(desc), strings.Count(desc, "\n")+1, countParagraphs(desc))
	}
	if len(issues) == 0 {
		fmt.Printf("OK：%d 个 Runner 的 description 通过质量门禁（上限 %d 字符 / %d 行 / %d 段）\n",
			len(paths), maxDescriptionRunes, maxDescriptionLines, maxParagraphs)
		return
	}
	fmt.Println()
	for _, item := range issues {
		fmt.Printf("FAIL %s: %s\n", item.runner, item.message)
	}
	os.Exit(1)
}

func countParagraphs(description string) int {
	paragraphs := 0
	inParagraph := false
	for _, line := range strings.Split(description, "\n") {
		if strings.TrimSpace(line) == "" {
			inParagraph = false
			continue
		}
		if !inParagraph {
			paragraphs++
			inParagraph = true
		}
	}
	return paragraphs
}
