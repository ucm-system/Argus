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

// #415: administrator-managed defaults are injected for test runners too;
// task/runner env wins over admin defaults, admin defaults win over runner.yaml
// defaults, and runner.yaml default is the last fallback. Task authors never
// need to write AG_SWE_BENCH_SERVICE_URL.
func TestRenderRunnerEnvAdminAndRunnerDefaultsForTestRole(t *testing.T) {
	resolved, _ := json.Marshal(map[string]any{
		"runners": []map[string]any{{
			"seq":          1,
			"env_defaults": map[string]string{"AG_SWE_BENCH_SERVICE_URL": "http://runner-default:8080"},
		}},
	})
	tk := &store.Task{Resolved: resolved}
	rr := &store.RunnerRun{Seq: 1, Role: "test"}

	s := &Scheduler{cfg: Config{RunnerEnvDefaults: map[string]string{
		"AG_SWE_BENCH_SERVICE_URL": "http://swe-bench-service.argus-swe.svc:8080",
	}}}
	env, _, err := s.renderRunnerEnv(context.Background(), tk, rr, "")
	if err != nil {
		t.Fatalf("renderRunnerEnv: %v", err)
	}
	if env["AG_SWE_BENCH_SERVICE_URL"] != "http://swe-bench-service.argus-swe.svc:8080" {
		t.Fatalf("管理员默认应覆盖 runner.yaml 默认并注入 test 角色：%v", env)
	}

	// runner.yaml env_defaults 是更低优先级 fallback（平台未配置管理员默认时）。
	env, _, err = (&Scheduler{}).renderRunnerEnv(context.Background(), tk, rr, "")
	if err != nil {
		t.Fatalf("renderRunnerEnv: %v", err)
	}
	if env["AG_SWE_BENCH_SERVICE_URL"] != "http://runner-default:8080" {
		t.Fatalf("runner.yaml 默认应作为 fallback 注入 test 角色：%v", env)
	}

	// Task env 显式覆盖（运维排障）仍高于管理员默认。
	taskEnv, _ := json.Marshal(map[string]string{"AG_SWE_BENCH_SERVICE_URL": "http://task-override:8080"})
	env, _, err = s.renderRunnerEnv(context.Background(), &store.Task{Resolved: resolved, Env: taskEnv}, rr, "")
	if err != nil {
		t.Fatalf("renderRunnerEnv: %v", err)
	}
	if env["AG_SWE_BENCH_SERVICE_URL"] != "http://task-override:8080" {
		t.Fatalf("Task env 显式值应优先：%v", env)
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

// issue #440：release 名平台权威值对 deploy 与 clean 都注入——deploy 被跳过时
// 没有 AG_DEPLOY_REF 导出，clean 必须用同一个冻结名（带提交者片段）拆除。
func TestRenderRunnerEnvDeployReleaseNameForClean(t *testing.T) {
	deployJSON, _ := json.Marshal(map[string]any{"release_name": "arg-abc123-def456-dev"})
	tk := &store.Task{Deploy: deployJSON}
	s := &Scheduler{}

	for _, role := range []string{"deploy", "clean"} {
		env, _, err := s.renderRunnerEnv(context.Background(), tk, &store.RunnerRun{Seq: 1, Role: role}, "")
		if err != nil {
			t.Fatalf("renderRunnerEnv(%s): %v", role, err)
		}
		if env["AG_DEPLOY_RELEASE_NAME"] != "arg-abc123-def456-dev" {
			t.Fatalf("role=%s AG_DEPLOY_RELEASE_NAME = %q（应为平台冻结值）", role, env["AG_DEPLOY_RELEASE_NAME"])
		}
	}

	env, _, err := s.renderRunnerEnv(context.Background(), tk, &store.RunnerRun{Seq: 1, Role: "test"}, "")
	if err != nil {
		t.Fatalf("renderRunnerEnv(test): %v", err)
	}
	if _, ok := env["AG_DEPLOY_RELEASE_NAME"]; ok {
		t.Fatalf("role=test 不应注入 AG_DEPLOY_RELEASE_NAME: %q", env["AG_DEPLOY_RELEASE_NAME"])
	}
}
