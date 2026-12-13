package orchestrator

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/ucm-system/testplane/server/internal/store"
)

// issue #246：runner 级 env 的优先级——高于 task.env（本行意图更具体），
// 平台 AG_* 的强制覆写在 buildEnv（不在本函数），exports 在其后（先到者胜）。
func TestRenderRunnerEnvRunnerEnvPrecedence(t *testing.T) {
	s := &Scheduler{} // StorageRoot 为空：跳过 exports 读取，直接测合并序
	taskEnv, _ := json.Marshal(map[string]string{
		"COMMON":    "from-task",
		"TASK_ONLY": "task",
	})
	runnerEnv, _ := json.Marshal(map[string]string{
		"COMMON":      "from-runner",
		"RUNNER_ONLY": "runner",
	})
	tk := &store.Task{Env: taskEnv}
	rr := &store.RunnerRun{Seq: 1, Env: runnerEnv}

	env, _, err := s.renderRunnerEnv(context.Background(), tk, rr, "")
	if err != nil {
		t.Fatalf("renderRunnerEnv: %v", err)
	}
	if env["COMMON"] != "from-runner" {
		t.Fatalf("COMMON = %q，runner env 应压过 task env", env["COMMON"])
	}
	if env["RUNNER_ONLY"] != "runner" || env["TASK_ONLY"] != "task" {
		t.Fatalf("两种来源都应保留: %v", env)
	}
}

// issue #310 审计：任务身份 env 恒注入——提交者原文 + 脱敏 label value（K8s label value
// 不含 ':'，脱敏是打标签的前置条件）。空 SubmittedBy 脱敏回落 unknown，不炸注入。
func TestRenderRunnerEnvTaskIdentity(t *testing.T) {
	s := &Scheduler{}
	tk := &store.Task{SubmittedBy: "user:U 1234 567"}
	rr := &store.RunnerRun{Seq: 1}

	env, _, err := s.renderRunnerEnv(context.Background(), tk, rr, "")
	if err != nil {
		t.Fatalf("renderRunnerEnv: %v", err)
	}
	if env["AG_TASK_SUBMITTED_BY"] != "user:U 1234 567" {
		t.Fatalf("AG_TASK_SUBMITTED_BY = %q（应为原文）", env["AG_TASK_SUBMITTED_BY"])
	}
	if env["AG_TASK_USER_LABEL"] != "u-1234-567" {
		t.Fatalf("AG_TASK_USER_LABEL = %q（应为脱敏值）", env["AG_TASK_USER_LABEL"])
	}

	env, _, err = s.renderRunnerEnv(context.Background(), &store.Task{}, rr, "")
	if err != nil {
		t.Fatalf("renderRunnerEnv(empty): %v", err)
	}
	if env["AG_TASK_SUBMITTED_BY"] != "" || env["AG_TASK_USER_LABEL"] != "unknown" {
		t.Fatalf("空提交者：submitted_by=%q user_label=%q（label 应回落 unknown）",
			env["AG_TASK_SUBMITTED_BY"], env["AG_TASK_USER_LABEL"])
	}
}
