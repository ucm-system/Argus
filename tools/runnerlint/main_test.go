package main

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestLintDescriptionAcceptsUsageText(t *testing.T) {
	good := "这个 Runner 用来压测 OpenAI 兼容服务。\n\n输入为 JSONL，填写 `url`。产物为 result.json。"
	if problems := lintDescription("good", good); len(problems) != 0 {
		t.Fatalf("合法 description 被拒绝：%v", problems)
	}
}

func TestLintDescriptionRejectsInternalReferences(t *testing.T) {
	for _, bad := range []string{
		"这个 Runner 见 issue #365。",
		"这个 Runner 见 D-85。",
		"这个 Runner 见 §5.4。",
		"这个 Runner 见 C-3。",
		"这是一个兜底方案。",
		"变更记录：1.2.7 修了一处问题。",
	} {
		if problems := lintDescription("bad", bad); len(problems) == 0 {
			t.Errorf("应拒绝内部引用/行话，实际通过：%q", bad)
		}
	}
}

func TestLintDescriptionRejectsTooLongOrTooManyParagraphs(t *testing.T) {
	long := strings.Repeat("测", maxDescriptionRunes+1)
	if problems := lintDescription("long", long); len(problems) == 0 {
		t.Error("超长 description 应被拒绝")
	}
	paragraphs := "一。\n\n二。\n\n三。\n\n四。"
	if problems := lintDescription("paragraphs", paragraphs); len(problems) == 0 {
		t.Error("超过 3 段应被拒绝")
	}
}

func TestRepoRunnerDescriptionsPass(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	issues, err := lintRepo(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range issues {
		t.Errorf("%s: %s", item.runner, item.message)
	}
}
