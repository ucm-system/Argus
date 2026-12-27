package orchestrator

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

// issue #446：service-clean-replay 的 seq = maxSeq+1，不在提交期冻结的
// resolved.runners[] 里；渲染 Job 时必须回退到原 clean 行的冻结定义，
// 否则 Entry 为空，真实 executor 会拒绝（command (runner entry) is empty）。
func TestRunnerDefForCleanReplayFallsBackToOriginalCleanRow(t *testing.T) {
	resolved, _ := json.Marshal(map[string]any{
		"schema_version": "2.0",
		"runners": []map[string]any{
			{
				"seq": 1, "name": "genet-deploy", "runner": "genet-deploy", "role": "deploy",
				"entry": []string{"/runner/run.sh"}, "input_format": "yaml",
				"resources": map[string]string{"cpu": "1", "memory": "512Mi"},
			},
			{
				"seq": 2, "name": "precheck", "runner": "endpoint-probe", "role": "pre_check",
				"entry": []string{"/runner/run.sh"},
			},
			{
				"seq": 3, "name": "service-clean", "runner": "genet-clean", "role": "clean",
				"entry": []string{"/runner/clean-entry.sh"}, "input_format": "jsonl",
				"resources": map[string]string{"cpu": "2", "memory": "256Mi"},
				"mounts":    []any{},
				"env_defaults": map[string]string{
					"AG_CLEAN_VERIFY_TIMEOUT": "42",
				},
			},
		},
	})
	tk := &store.Task{Resolved: resolved}
	replay := &store.RunnerRun{
		Seq: 4, Name: "service-clean-replay", RunnerName: "genet-clean", Role: domain.RoleClean,
	}

	def := runnerDefFor(tk, replay)
	if !reflect.DeepEqual(def.Entry, []string{"/runner/clean-entry.sh"}) {
		t.Fatalf("replay Entry = %v，应为原 clean 行冻结的 entry", def.Entry)
	}
	if def.InputFormat != "jsonl" || def.Resources.CPU != "2" || def.Resources.Memory != "256Mi" {
		t.Fatalf("replay 冻结输入未回退到原 clean 行: %+v", def)
	}
	if def.EnvDefaults["AG_CLEAN_VERIFY_TIMEOUT"] != "42" {
		t.Fatalf("replay EnvDefaults = %v，应为原 clean 行的 env_defaults", def.EnvDefaults)
	}

	// 正常 seq 仍按精确行解析，不受回退影响。
	clean := &store.RunnerRun{Seq: 3, RunnerName: "genet-clean", Role: domain.RoleClean}
	if got := runnerDefFor(tk, clean); !reflect.DeepEqual(got.Entry, def.Entry) {
		t.Fatalf("原 clean 行 Entry = %v，应与 replay 回退结果一致", got.Entry)
	}

	// 非 clean 角色缺行时不借 clean 定义（避免掩盖快照缺失）。
	if got := runnerDefFor(tk, &store.RunnerRun{Seq: 9, Role: domain.RoleTest}); len(got.Entry) != 0 {
		t.Fatalf("非 clean 缺行不应回退 clean 定义: %+v", got)
	}

	// renderRunnerEnv 也走同一回退：重放行拿到 clean 的 input_format 与 env_defaults。
	env, _, err := (&Scheduler{}).renderRunnerEnv(context.Background(), tk, replay, "/tmp/input/params.jsonl")
	if err != nil {
		t.Fatalf("renderRunnerEnv(replay): %v", err)
	}
	if env["AG_PARAMS_FILE"] != "/workspace/input/params.jsonl" {
		t.Fatalf("AG_PARAMS_FILE = %q，应使用 clean 的 input_format", env["AG_PARAMS_FILE"])
	}
	if env["AG_CLEAN_VERIFY_TIMEOUT"] != "42" {
		t.Fatalf("replay env 缺原 clean 的 env_defaults: %v", env)
	}
}

// issue #449：重复重放必须换唯一执行名，且重放行的 input_ref 必须与 executor
// 按 artifactName/seq 推导的 input subPath 一致。
func TestCleanReplayNamingAndInputRef(t *testing.T) {
	if got := nextCleanReplayName(nil); got != "service-clean-replay" {
		t.Fatalf("first replay name = %q", got)
	}
	used := []store.RunnerRun{
		{Name: "genet-deploy"}, {Name: "genet-clean"}, {Name: "service-clean-replay"},
	}
	if got := nextCleanReplayName(used); got != "service-clean-replay-2" {
		t.Fatalf("second replay name = %q", got)
	}
	used = append(used, store.RunnerRun{Name: "service-clean-replay-2"})
	if got := nextCleanReplayName(used); got != "service-clean-replay-3" {
		t.Fatalf("third replay name = %q", got)
	}

	if got, want := replayInputRef(1, 5, "input/genet-clean-8ab97b/", "service-clean-replay-2"),
		artifactpath.InputDir("service-clean-replay-2")+"/"; got != want {
		t.Fatalf("readable layout input_ref = %q, want %q", got, want)
	}
	if got := replayInputRef(1, 5, "attempts/1/input/3/", "service-clean-replay"); got != "attempts/1/input/5/" {
		t.Fatalf("legacy attempt=1 input_ref = %q", got)
	}
	if got := replayInputRef(2, 4, "attempts/2/input/3/", "service-clean-replay"); got != "attempts/2/input/4/" {
		t.Fatalf("attempt=2 input_ref = %q", got)
	}
}
