package store

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
)

// issue #334：retry 产生新 attempt 时必须同步刷新 tasks.deploy.release_name，
// 否则注入的 AG_DEPLOY_RELEASE_NAME 仍是 attempt 1 的值，runner 会沿用旧 release。
func TestIT_RetryTaskRefreshesDeployReleaseName(t *testing.T) {
	s := newITStore(t)
	ctx := context.Background()
	now := time.Now()
	taskID := NewTaskID(now)
	oldRelease := domain.ReleaseNameWithUser(taskID, 1, "dev@example.com", "user:u1")
	deployDoc, err := json.Marshal(domain.DeployDoc{
		Runner: "genet-deploy", Version: "1.0.0", Input: "values: {}",
		SpecDigest: "digest", ReleaseName: oldRelease,
	})
	if err != nil {
		t.Fatal(err)
	}
	task := &Task{
		ID: taskID, Name: "retry-deploy",
		Manifest:       []byte(`{"task":{"name":"retry-deploy","deploy":{"runner":"genet-deploy","version":"1.0.0"},"runners":[]}}`),
		Resolved:       []byte(`{"precheck":{"injected":false},"runners":[],"schema_version":"2.0"}`),
		Env:            []byte(`{}`),
		SecretEnv:      []byte(`[]`),
		SubmittedBy:    "user:u1",
		SubmittedEmail: "dev@example.com",
		Deploy:         deployDoc,
	}
	runners := []*RunnerRun{
		{Seq: 1, Name: "genet-deploy", RunnerName: "genet-deploy", RunnerVersion: "1.0.0",
			Role: domain.RoleDeploy, ImageRef: "img:1", Profile: "k8s-npu",
			InputRef: "attempts/1/input/1", OnFailure: domain.OnFailureAbortTask,
			TimeoutSeconds: 3600, Status: string(domain.RunnerPending)},
	}
	if _, _, err := s.SubmitTask(ctx, SubmitParams{Task: task, Runners: runners, Actor: "it"}); err != nil {
		t.Fatalf("SubmitTask: %v", err)
	}
	m := NewMachines(s, nil)
	if _, err := m.Tasks.Enqueue(ctx, taskID, "it"); err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := m.Tasks.BeginPipeline(ctx, taskID, "it"); err != nil {
		t.Fatalf("BeginPipeline: %v", err)
	}
	k := domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 1}
	if _, err := m.Runners.Queue(ctx, k); err != nil {
		t.Fatalf("Queue: %v", err)
	}
	if _, err := m.Runners.Prepare(ctx, k, PrepareParams{}); err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	if _, err := m.Runners.Start(ctx, k); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if _, err := s.FinishRunnerRun(ctx, RunnerFinish{
		// finished_at 约束为 >= submitted_at；用当前时间，避免测试的 now 早于提交落库时刻。
		Key: k, Succeeded: true, ExitCode: ptrInt(0), Phase: "succeeded", FinishedAt: time.Now(),
	}); err != nil {
		t.Fatalf("FinishRunnerRun: %v", err)
	}
	tk, err := s.Tasks.Get(ctx, nil, taskID)
	if err != nil {
		t.Fatalf("Tasks.Get: %v", err)
	}
	if !domain.TaskStatus(tk.Status).IsTerminal() {
		t.Fatalf("deploy-only Task 应终态，实际 %s", tk.Status)
	}
	attempt, err := s.RetryTask(ctx, taskID, "it", "operator", 3)
	if err != nil {
		t.Fatalf("RetryTask: %v", err)
	}
	if attempt != 2 {
		t.Fatalf("attempt = %d, want 2", attempt)
	}
	tk2, err := s.Tasks.Get(ctx, nil, taskID)
	if err != nil {
		t.Fatalf("Tasks.Get#2: %v", err)
	}
	var got domain.DeployDoc
	if err := json.Unmarshal(tk2.Deploy, &got); err != nil {
		t.Fatalf("tasks.deploy 不是合法 DeployDoc: %v (%s)", err, tk2.Deploy)
	}
	want := domain.ReleaseNameWithUser(taskID, 2, "dev@example.com", "user:u1")
	if got.ReleaseName != want {
		t.Fatalf("attempt 2 release_name = %q, want %q（不能沿用 attempt 1 的 %q）", got.ReleaseName, want, oldRelease)
	}
	if got.ReleaseName == oldRelease {
		t.Fatalf("retry 后 release_name 仍为旧值 %q", oldRelease)
	}
	if got.Runner != "genet-deploy" || got.Version != "1.0.0" ||
		got.Input != "values: {}" || got.SpecDigest != "digest" {
		t.Fatalf("冻结的 deploy 引用键被重试更新冲掉: %+v", got)
	}
}
