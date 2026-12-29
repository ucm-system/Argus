package orchestrator

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/dbtest"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/store"
)

// 2026-12 审计 P1-03 回归：clean 行终态必须按真实结果发事件——成功 clean_finished，
// 失败 / 超时 / 取消兜底 cleanup_failed（C-5.7、02 R3/R7、§7.6）。此前事件载荷的 status
// 写死 succeeded，且只在 Task 刚落终态时发：clean 失败被显示成成功，重放失败没有任何事件。

// noopExecutor 让 cancelActiveRunner 的异步删 Job 有地方可调（测试不关心 Job）。
type noopExecutor struct{}

func (noopExecutor) Submit(ctx context.Context, spec ports.JobSpec) (ports.JobHandle, error) {
	return ports.JobHandle{}, nil
}
func (noopExecutor) Watch(ctx context.Context, h ports.JobHandle, obs ports.JobObserver) error {
	return nil
}
func (noopExecutor) Cancel(ctx context.Context, h ports.JobHandle) error { return nil }
func (noopExecutor) Logs(ctx context.Context, h ports.JobHandle) (io.ReadCloser, error) {
	return nil, os.ErrNotExist
}
func (noopExecutor) Delete(ctx context.Context, h ports.JobHandle, policy ports.DeletePolicy) error {
	return nil
}

type cleanOutcomeEnv struct {
	s       *Scheduler
	st      *store.Store
	mach    *store.Machines
	cleaned int
	dsn     string
}

func newCleanOutcomeEnv(t *testing.T) *cleanOutcomeEnv {
	t.Helper()
	dsn, err := dbtest.URL("orchestrator")
	if err != nil {
		t.Fatalf("dbtest.URL: %v", err)
	}
	if dsn == "" {
		t.Skip("AG_TEST_DATABASE_URL 未设置，跳过需要 Postgres 的 clean 结果事件测试")
	}
	ctx := context.Background()
	if _, err := dbtest.ResetSchema(ctx, dsn); err != nil {
		t.Fatalf("reset schema: %v", err)
	}
	st, err := store.New(ctx, dsn, 4)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	t.Cleanup(st.Close)
	for _, r := range []*store.Runner{
		{Name: "mock-deploy-co", Version: "1.0.0", DisplayName: "mock-deploy-co", Role: string(domain.RoleDeploy),
			Builtin: true, OnFailure: domain.OnFailureAbortTask, InputFormat: domain.InputFormatJSONL,
			Image: "img:1", SourceFile: "test", ContentSHA: "sha-deploy", RegisteredBy: "it"},
		{Name: "mock-clean-co", Version: "1.0.0", DisplayName: "mock-clean-co", Role: string(domain.RoleClean),
			Builtin: true, OnFailure: domain.OnFailureContinue, InputFormat: domain.InputFormatJSONL,
			Image: "img:1", SourceFile: "test", ContentSHA: "sha-clean", RegisteredBy: "it"},
	} {
		if err := st.Runners.Upsert(ctx, nil, r); err != nil {
			t.Fatalf("Runners.Upsert: %v", err)
		}
	}
	env := &cleanOutcomeEnv{st: st, mach: store.NewMachines(st, nil), dsn: dsn}
	env.s = &Scheduler{
		st: st, mach: env.mach, exec: noopExecutor{},
		cfg: Config{StorageRoot: t.TempDir(), CancelSettleTimeout: time.Minute,
			MaxGlobalConcurrency: 8, MaxCandidates: 50},
		logf:            func(string, ...any) {},
		clock:           domain.SystemClock,
		onCleanupFailed: func() { env.cleaned++ },
		watches:         make(map[string]context.CancelFunc),
		runnerLogs:      make(map[string]*runnerLogFollower),
	}
	return env
}

// mkTask 建一个「deploy 已成功、clean 正在执行」的 Task，并把 clean 行的 job 落库。
func (e *cleanOutcomeEnv) mkTask(t *testing.T, name string) (taskID string, clean domain.RunnerKey) {
	t.Helper()
	ctx := context.Background()
	taskID = store.NewTaskID(time.Now())
	task := &store.Task{
		ID: taskID, Name: name,
		Manifest: []byte(`{"task":{"name":"` + name + `","deploy":{"runner":"mock-deploy-co","version":"1.0.0"},"runners":[]}}`),
		Resolved: []byte(`{"precheck":{"injected":false},"runners":[],"schema_version":"2.0"}`),
		Env:      []byte(`{}`), SecretEnv: []byte(`[]`), SubmittedBy: "it",
	}
	runners := []*store.RunnerRun{
		{Seq: 1, Name: "mock-deploy-co", RunnerName: "mock-deploy-co", RunnerVersion: "1.0.0",
			Role: domain.RoleDeploy, ImageRef: "img:1", Profile: "k8s-npu", InputRef: "attempts/1/input/1",
			OnFailure: domain.OnFailureAbortTask, TimeoutSeconds: 3600, Status: string(domain.RunnerPending)},
		{Seq: 2, Name: "mock-clean-co", RunnerName: "mock-clean-co", RunnerVersion: "1.0.0",
			Role: domain.RoleClean, ImageRef: "img:1", Profile: "k8s-npu", InputRef: "attempts/1/input/2",
			OnFailure: domain.OnFailureContinue, TimeoutSeconds: 3600, Status: string(domain.RunnerPending)},
	}
	if _, _, err := e.st.SubmitTask(ctx, store.SubmitParams{Task: task, Runners: runners, Actor: "it"}); err != nil {
		t.Fatalf("SubmitTask: %v", err)
	}
	deploy := domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 1}
	if _, err := e.mach.Tasks.Enqueue(ctx, taskID, "it"); err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if _, err := e.mach.Tasks.BeginPipeline(ctx, taskID, "it"); err != nil {
		t.Fatalf("BeginPipeline: %v", err)
	}
	toRunning := func(k domain.RunnerKey) {
		t.Helper()
		if _, err := e.mach.Runners.Queue(ctx, k); err != nil {
			t.Fatalf("Queue %v: %v", k, err)
		}
		if _, err := e.mach.Runners.Prepare(ctx, k, store.PrepareParams{JobID: "job-" + k.ID(), JobNamespace: "ns"}); err != nil {
			t.Fatalf("Prepare %v: %v", k, err)
		}
		if _, err := e.mach.Runners.Start(ctx, k); err != nil {
			t.Fatalf("Start %v: %v", k, err)
		}
	}
	// 管道串行（同一时刻只允许一条活动行）：deploy 先走完并直接落 succeeded，再把 clean 推到 running。
	toRunning(deploy)
	if _, err := e.mach.Runners.Succeed(ctx, deploy, store.RunnerResult{}); err != nil {
		t.Fatalf("Succeed deploy: %v", err)
	}
	clean = domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 2}
	toRunning(clean)
	return taskID, clean
}

// eventsOf 返回该 Task 指定类型的事件（按 seq 升序）及其载荷。
func (e *cleanOutcomeEnv) eventsOf(t *testing.T, taskID, typ string) []map[string]any {
	t.Helper()
	evs, err := e.st.Events.AllByTask(context.Background(), nil, taskID)
	if err != nil {
		t.Fatalf("AllByTask: %v", err)
	}
	var out []map[string]any
	for _, ev := range evs {
		if ev.Type != typ {
			continue
		}
		var p map[string]any
		_ = json.Unmarshal(ev.Payload, &p)
		out = append(out, p)
	}
	return out
}

func (e *cleanOutcomeEnv) taskStatus(t *testing.T, taskID string) domain.TaskStatus {
	t.Helper()
	task, err := e.st.Tasks.Get(context.Background(), nil, taskID)
	if err != nil {
		t.Fatalf("Tasks.Get: %v", err)
	}
	return domain.TaskStatus(task.Status)
}

// 原始 clean 失败（退出码非 0）：发 cleanup_failed，载荷带真实状态与错误码；Task 终态不受影响。
func TestIT_CleanFailureEmitsCleanupFailed(t *testing.T) {
	env := newCleanOutcomeEnv(t)
	ctx := context.Background()
	taskID, clean := env.mkTask(t, "clean-fail")
	f := domain.Failure{Code: domain.CodeRunnerNonzeroExit, Message: "genet uninstall failed", Retryable: false}
	if err := env.s.finishFailed(ctx, clean, f, intPtr(1)); err != nil {
		t.Fatalf("finishFailed: %v", err)
	}

	if got := env.eventsOf(t, taskID, domain.EventCleanFinished); len(got) != 0 {
		t.Errorf("clean 失败不得发 clean_finished：%+v", got)
	}
	failed := env.eventsOf(t, taskID, domain.EventCleanupFailed)
	if len(failed) != 1 {
		t.Fatalf("cleanup_failed 事件数 = %d，应为 1", len(failed))
	}
	p := failed[0]
	if p["status"] != string(domain.RunnerFailed) || p["error_code"] != domain.CodeRunnerNonzeroExit {
		t.Errorf("cleanup_failed 载荷 = %+v，应带 status=failed 与 error_code=%s", p, domain.CodeRunnerNonzeroExit)
	}
	if p["attempt_no"] != float64(1) || p["runner_seq"] != float64(2) {
		t.Errorf("cleanup_failed 载荷应定位到 clean 行：%+v", p)
	}
	if errTxt, _ := p["error"].(map[string]any); errTxt == nil || errTxt["message"] != "genet uninstall failed" {
		t.Errorf("cleanup_failed 载荷应带错误详情：%+v", p)
	}
	if st := env.taskStatus(t, taskID); st != domain.TaskSucceeded {
		t.Errorf("clean 失败不改变 Task 终态：status = %s，应为 succeeded", st)
	}
	if env.cleaned != 1 {
		t.Errorf("OnCleanupFailed 回调次数 = %d，应为 1", env.cleaned)
	}
}

// clean 成功：仍是 clean_finished + status=succeeded，不回调失败计数。
func TestIT_CleanSuccessEmitsCleanFinished(t *testing.T) {
	env := newCleanOutcomeEnv(t)
	ctx := context.Background()
	taskID, clean := env.mkTask(t, "clean-ok")
	rr, err := env.st.RunnerRuns.Get(ctx, nil, clean)
	if err != nil {
		t.Fatal(err)
	}
	if err := env.s.finishSucceeded(ctx, rr, ports.JobOutcome{Phase: "succeeded", Handle: ports.JobHandle{JobName: "job-" + clean.ID()}}, intPtr(0)); err != nil {
		t.Fatalf("finishSucceeded: %v", err)
	}

	done := env.eventsOf(t, taskID, domain.EventCleanFinished)
	if len(done) != 1 || done[0]["status"] != string(domain.RunnerSucceeded) {
		t.Errorf("clean_finished 事件 = %+v，应为 1 条 status=succeeded", done)
	}
	if got := env.eventsOf(t, taskID, domain.EventCleanupFailed); len(got) != 0 {
		t.Errorf("clean 成功不得发 cleanup_failed：%+v", got)
	}
	if st := env.taskStatus(t, taskID); st != domain.TaskSucceeded {
		t.Errorf("Task status = %s，应为 succeeded", st)
	}
	if env.cleaned != 0 {
		t.Errorf("clean 成功不应回调 OnCleanupFailed（次数 %d）", env.cleaned)
	}
}

// 重放失败：Task 早已终态（out.TaskTerminal=false），也必须发 cleanup_failed。
func TestIT_CleanReplayFailureEmitsCleanupFailed(t *testing.T) {
	env := newCleanOutcomeEnv(t)
	ctx := context.Background()
	taskID, clean := env.mkTask(t, "clean-replay")
	if err := env.s.finishFailed(ctx, clean, domain.Failure{Code: domain.CodeRunnerNonzeroExit, Message: "first"}, intPtr(1)); err != nil {
		t.Fatalf("finishFailed: %v", err)
	}
	if env.taskStatus(t, taskID) != domain.TaskSucceeded {
		t.Fatal("前置：Task 应已终态")
	}

	replay := &store.RunnerRun{
		TaskID: taskID, AttemptNo: 1, Seq: 3, Name: "service-clean-replay", RunnerName: "mock-clean-co", RunnerVersion: "1.0.0",
		Role: domain.RoleClean, ImageRef: "img:1", Profile: "k8s-npu", InputRef: "attempts/1/input/2",
		OnFailure: domain.OnFailureContinue, TimeoutSeconds: 3600, Status: string(domain.RunnerPending),
	}
	if err := env.st.RunnerRuns.Insert(ctx, nil, replay); err != nil {
		t.Fatalf("Insert replay: %v", err)
	}
	k := domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 3}
	if _, err := env.mach.Runners.Queue(ctx, k); err != nil {
		t.Fatalf("Queue: %v", err)
	}
	if _, err := env.mach.Runners.Prepare(ctx, k, store.PrepareParams{JobID: "job-replay", JobNamespace: "ns"}); err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	if _, err := env.mach.Runners.Start(ctx, k); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if err := env.s.finishFailed(ctx, k, domain.Failure{Code: domain.CodeCleanupFailed, Message: "replay failed"}, intPtr(2)); err != nil {
		t.Fatalf("finishFailed(replay): %v", err)
	}

	failed := env.eventsOf(t, taskID, domain.EventCleanupFailed)
	if len(failed) != 2 {
		t.Fatalf("cleanup_failed 事件数 = %d，应为 2（原始 clean + 重放）：%+v", len(failed), failed)
	}
	if failed[1]["runner_seq"] != float64(3) || failed[1]["status"] != string(domain.RunnerFailed) {
		t.Errorf("重放失败的 cleanup_failed 载荷 = %+v", failed[1])
	}
	if env.cleaned != 2 {
		t.Errorf("OnCleanupFailed 回调次数 = %d，应为 2", env.cleaned)
	}
}

// 取消兜底（02 R7）：cancelling 超时后不再等 clean，clean 行被落 canceled 时必须发
// cleanup_failed（reason=cancel_settle_timeout），否则泄漏的服务在时间线上没有任何痕迹。
func TestIT_CancelSettleTimeoutEmitsCleanupFailed(t *testing.T) {
	env := newCleanOutcomeEnv(t)
	ctx := context.Background()
	taskID, clean := env.mkTask(t, "clean-cancel-timeout")
	env.s.cancelActiveRunner(ctx, clean)

	rr, err := env.st.RunnerRuns.Get(ctx, nil, clean)
	if err != nil {
		t.Fatal(err)
	}
	if rr.Status != string(domain.RunnerCanceled) {
		t.Fatalf("clean 行 status = %s，应为 canceled", rr.Status)
	}
	failed := env.eventsOf(t, taskID, domain.EventCleanupFailed)
	if len(failed) != 1 || failed[0]["status"] != string(domain.RunnerCanceled) ||
		failed[0]["reason"] != "cancel_settle_timeout" {
		t.Errorf("cleanup_failed 事件 = %+v，应为 1 条 status=canceled reason=cancel_settle_timeout", failed)
	}
	if env.cleaned != 1 {
		t.Errorf("OnCleanupFailed 回调次数 = %d，应为 1", env.cleaned)
	}

	// 看门狗晚到的 canceled 回调：CAS 冲突（行已终态），不得再发第二条。
	if err := env.s.JobFinished(ctx, ports.JobOutcome{Phase: "canceled", Handle: ports.JobHandle{JobName: "job-" + clean.ID()}}); err != nil {
		t.Fatalf("JobFinished(canceled): %v", err)
	}
	if got := env.eventsOf(t, taskID, domain.EventCleanupFailed); len(got) != 1 {
		t.Errorf("晚到的 canceled 回调不得重复发 cleanup_failed：%+v", got)
	}
}

func intPtr(i int) *int { return &i }
