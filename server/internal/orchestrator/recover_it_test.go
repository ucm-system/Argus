package orchestrator

import (
	"context"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

// 2026-12 审计 P2-03 回归：提交后 enqueue 失败的 Task 停在 submitted；对账必须把它补推到
// queued 并接上管道，而不是永远停在 submitted。
func TestIT_AdvanceOnceRecoversSubmittedTask(t *testing.T) {
	env := newCleanOutcomeEnv(t)
	ctx := context.Background()
	taskID := store.NewTaskID(time.Now())
	task := &store.Task{
		ID: taskID, Name: "submitted-recovery",
		Manifest: []byte(`{"task":{"name":"submitted-recovery","deploy":{"runner":"mock-deploy-co","version":"1.0.0"},"runners":[]}}`),
		Resolved: []byte(`{"precheck":{"injected":false},"runners":[],"schema_version":"2.0"}`),
		Env:      []byte(`{}`), SecretEnv: []byte(`[]`), SubmittedBy: "it",
	}
	runners := []*store.RunnerRun{{
		Seq: 1, Name: "mock-deploy-co", RunnerName: "mock-deploy-co", RunnerVersion: "1.0.0",
		Role: domain.RoleDeploy, ImageRef: "img:1", Profile: "k8s-npu", InputRef: "attempts/1/input/1",
		OnFailure: domain.OnFailureAbortTask, TimeoutSeconds: 3600, Status: string(domain.RunnerPending),
	}}
	if _, _, err := env.st.SubmitTask(ctx, store.SubmitParams{Task: task, Runners: runners, Actor: "it"}); err != nil {
		t.Fatalf("SubmitTask: %v", err)
	}
	// 模拟提交接口在 enqueue 之前失败：不做 Enqueue，Task 留在 submitted。
	if st := env.taskStatus(t, taskID); st != domain.TaskSubmitted {
		t.Fatalf("前置：Task 应为 submitted，实际 %s", st)
	}

	if err := env.s.AdvanceOnce(ctx); err != nil {
		t.Fatalf("AdvanceOnce: %v", err)
	}
	if st := env.taskStatus(t, taskID); st != domain.TaskRunning {
		t.Fatalf("对账后 Task = %s，应为 running（submitted → queued → running）", st)
	}
	rr := env.runner(t, domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 1})
	if rr.Status != string(domain.RunnerQueued) {
		t.Fatalf("管道入口 runner = %s，应为 queued", rr.Status)
	}

	// 幂等：再推一轮不报错、不改变状态。
	if err := env.s.AdvanceOnce(ctx); err != nil {
		t.Fatalf("AdvanceOnce(2): %v", err)
	}
	if st := env.taskStatus(t, taskID); st != domain.TaskRunning {
		t.Fatalf("第二轮后 Task = %s，应仍为 running", st)
	}
}
