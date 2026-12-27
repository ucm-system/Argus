package api

// issue #446 / #449：clean 泄漏重放的真实编排回归——
// #446：service-clean-replay 的 seq=maxSeq+1 不在提交期冻结的 resolved.runners[] 中，
// 必须回退原 clean 行的冻结 runner 定义（否则 Command 为空）。
// #449：重放行的 input_ref 必须与 executor 按 artifactName/seq 推导的 input subPath
// 一致（否则 invalid storage path）；同一 Task 重复重放必须使用唯一执行名，不能撞
// task_runners_name_uq 变成 500。
//
// 本用例用真 PG + 真编排层 + 调用真实 executor.RenderWithWarnings 校验 JobSpec 的
// 假 executor 走完整流程。

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"testing"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/executor"
	"github.com/ucm-system/testplane/server/internal/orchestrator"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/store"
)

// commandValidatingExecutor 调用真实 executor 的 JobSpec 渲染校验（command 为空、
// 存储路径与推导不一致等都会被拒），同时记录每次 Submit 的 spec。
type commandValidatingExecutor struct {
	stubExecutor
	mu    sync.Mutex
	specs []ports.JobSpec
}

func (e *commandValidatingExecutor) Submit(ctx context.Context, spec ports.JobSpec) (ports.JobHandle, error) {
	if _, _, err := executor.RenderWithWarnings(spec); err != nil {
		return ports.JobHandle{}, err
	}
	e.mu.Lock()
	e.specs = append(e.specs, spec)
	e.mu.Unlock()
	return e.stubExecutor.Submit(ctx, spec)
}

func (e *commandValidatingExecutor) specForSeq(seq int) (ports.JobSpec, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, spec := range e.specs {
		if spec.Seq == seq {
			return spec, true
		}
	}
	return ports.JobSpec{}, false
}

func replayRows(runs []store.RunnerRun) []store.RunnerRun {
	var out []store.RunnerRun
	for i := range runs {
		if runs[i].Role == domain.RoleClean && runs[i].Name != runs[i].RunnerName {
			out = append(out, runs[i])
		}
	}
	return out
}

func TestIT_CleanReplayBuildsValidJobSpec(t *testing.T) {
	srv, st, src, root := newCollectEnv(t)
	cat := srv.catalog.(*fakeCatalog)
	cleanSpec := cat.specs["service-clean@1.0.0"]
	cleanSpec.Entry = []string{"/runner/clean-custom.sh"}
	cleanSpec.Resources = domain.ResourceRequest{CPU: "2", Memory: "256Mi"}
	cat.specs["service-clean@1.0.0"] = cleanSpec

	exec := &commandValidatingExecutor{}
	orch, _ := newCollectScheduler(t, st, src, root, exec, func(c *orchestrator.Config) {
		// 共享测试库里的幽灵 running 行可能占预算；重放走事务内 claim，不受常规调度影响。
		c.MaxGlobalConcurrency = 100000
	})
	srv.replay = orch
	ctx := context.Background()

	rec := srv.do(t, http.MethodPost, "/api/v1/tasks", collectManifest)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("提交应 202: %d %s", rec.Code, rec.Body.String())
	}
	taskID, _ := decodeBody(t, rec)["task"].(map[string]any)["id"].(string)

	// 原管道跑完：deploy → precheck → clean 全部 succeeded，Task 落终态。
	runAndFinish := func(role string) {
		t.Helper()
		if err := orch.DispatchOnce(ctx); err != nil {
			t.Fatalf("DispatchOnce(%s): %v", role, err)
		}
		rr := collectRun(t, st, taskID, role)
		if rr.Status != string(domain.RunnerRunning) {
			t.Fatalf("%s 行 = %s，应为 running", role, rr.Status)
		}
		if err := orch.JobFinished(ctx, collectOutcome(rr.JobID, 0)); err != nil {
			t.Fatalf("JobFinished(%s): %v", role, err)
		}
	}
	runAndFinish(domain.RoleDeploy)
	runAndFinish(domain.RolePreCheck)
	runAndFinish(domain.RoleClean)

	tk, err := st.Tasks.Get(ctx, nil, taskID)
	if err != nil {
		t.Fatalf("Tasks.Get: %v", err)
	}
	if !domain.TaskStatus(tk.Status).IsTerminal() {
		t.Fatalf("Task 状态 = %s，原 clean 完成后应已终态", tk.Status)
	}
	var deployDoc struct {
		ReleaseName string `json:"release_name"`
	}
	_ = json.Unmarshal(tk.Deploy, &deployDoc)

	// 原 clean 已 succeeded：force=true 重放（与管理员「取消部署」同路径）。
	rec = srv.do(t, http.MethodPost, "/api/v1/tasks/"+taskID+"/clean", `{"force": true}`)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("clean 重放应 202: %d %s", rec.Code, rec.Body.String())
	}

	runs, err := st.RunnerRuns.ListByAttempt(ctx, nil, taskID, 1)
	if err != nil {
		t.Fatalf("ListByAttempt: %v", err)
	}
	replays := replayRows(runs)
	if len(replays) != 1 {
		t.Fatalf("第一次重放后应有 1 条 replay 行: %+v", runs)
	}
	replay := replays[0]
	if replay.Name != "service-clean-replay" {
		t.Fatalf("首次重放名 = %q，应为 service-clean-replay", replay.Name)
	}
	if replay.Status != string(domain.RunnerRunning) {
		errMsg := ""
		if len(replay.Error) > 0 {
			errMsg = string(replay.Error)
		}
		t.Fatalf("重放行 status=%s（error_code=%v error=%s），应成功创建 Job 并进入 running",
			replay.Status, replay.ErrorCode, errMsg)
	}

	spec, ok := exec.specForSeq(replay.Seq)
	if !ok {
		t.Fatalf("executor 未收到 seq=%d 的 JobSpec（Submit 可能被真实渲染校验拒绝）", replay.Seq)
	}
	if len(spec.Command) == 0 || spec.Command[0] != "/runner/clean-custom.sh" {
		t.Fatalf("重放 JobSpec.Command = %v，应回退到原 clean 行的冻结 entry", spec.Command)
	}
	if spec.Resources.CPU != "2" || spec.Resources.Memory != "256Mi" {
		t.Fatalf("重放 JobSpec.Resources = %+v，应回退到原 clean 行的冻结资源", spec.Resources)
	}
	if got := spec.Env["AG_DEPLOY_RELEASE_NAME"]; got != deployDoc.ReleaseName {
		t.Fatalf("重放 JobSpec AG_DEPLOY_RELEASE_NAME = %q，应为 tasks.deploy.release_name %q",
			got, deployDoc.ReleaseName)
	}
	// #449：input_ref 必须与 executor 按 artifactName 推导的 InputSubPath 一致。
	inSub, err := executor.InputSubPath(spec.TaskID, spec.AttemptNo, spec.Seq, spec.ArtifactName)
	if err != nil {
		t.Fatalf("InputSubPath: %v", err)
	}
	if want := "/" + inSub; len(spec.InputDir) < len(want) || spec.InputDir[len(spec.InputDir)-len(want):] != want {
		t.Fatalf("重放 InputDir = %q，应以 /%s 结尾（issue #449）", spec.InputDir, inSub)
	}

	// 结束第一次重放，再次 force 重放：必须换唯一执行名（service-clean-replay-2），
	// 不能撞 task_runners_name_uq 返回 500（issue #449）。
	if err := orch.JobFinished(ctx, collectOutcome(replay.JobID, 0)); err != nil {
		t.Fatalf("JobFinished(replay#1): %v", err)
	}
	rec = srv.do(t, http.MethodPost, "/api/v1/tasks/"+taskID+"/clean", `{"force": true}`)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("第二次 clean 重放应 202: %d %s", rec.Code, rec.Body.String())
	}
	runs, err = st.RunnerRuns.ListByAttempt(ctx, nil, taskID, 1)
	if err != nil {
		t.Fatalf("ListByAttempt(2): %v", err)
	}
	replays = replayRows(runs)
	if len(replays) != 2 {
		t.Fatalf("第二次重放后应有 2 条 replay 行: %+v", runs)
	}
	second := replays[1]
	if second.Name != "service-clean-replay-2" || second.Seq != replay.Seq+1 {
		t.Fatalf("第二次重放 = name %q seq %d，应为 service-clean-replay-2 seq %d",
			second.Name, second.Seq, replay.Seq+1)
	}
	if second.Status != string(domain.RunnerRunning) {
		t.Fatalf("第二次重放 status=%s（error=%s），应为 running", second.Status, string(second.Error))
	}
	if _, ok := exec.specForSeq(second.Seq); !ok {
		t.Fatalf("executor 未收到第二次重放 seq=%d 的 JobSpec", second.Seq)
	}
}
