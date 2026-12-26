package api

// issue #446：0.20.1 的 clean 泄漏重放在真实 executor 上必然失败——
// ReplayClean 追加的 service-clean-replay 行 seq=maxSeq+1，不在提交期冻结的
// resolved.runners[] 里；buildJobSpec 按 seq 查不到 runner 定义 → Command 为空，
// 真实 executor 拒绝（command (runner entry) is empty），重放行立即 failed。
//
// 本用例用真 PG + 真编排层 + 校验 Command 的假 executor 走完整流程：
// 终态 Task → POST /tasks/{id}/clean {force:true} → 重放行能创建 Job 且为 running。

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"testing"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/orchestrator"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/store"
)

// commandValidatingExecutor 模拟真实 K8s executor 的 JobSpec 校验（command 为空即拒绝），
// 同时记录每次 Submit 的 spec，供断言重放行拿回了原 clean 的冻结渲染输入。
type commandValidatingExecutor struct {
	stubExecutor
	mu    sync.Mutex
	specs []ports.JobSpec
}

func (e *commandValidatingExecutor) Submit(ctx context.Context, spec ports.JobSpec) (ports.JobHandle, error) {
	if len(spec.Command) == 0 {
		return ports.JobHandle{}, fmt.Errorf("executor: invalid job spec: command (runner entry) is empty")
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
	var replay *store.RunnerRun
	for i := range runs {
		if runs[i].Name == "service-clean-replay" {
			replay = &runs[i]
		}
	}
	if replay == nil {
		t.Fatalf("未找到 service-clean-replay 行: %+v", runs)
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
		t.Fatalf("executor 未收到 seq=%d 的 JobSpec（Submit 可能因空 command 被拒）", replay.Seq)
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
}
