package orchestrator

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/deploystate"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/store"
)

// #361：只有明确的超时观测才允许走部署超窗归类；SIGTERM/普通非零退出不是超时。
func TestDeployTimeoutSourceOnlyExplicitTimeout(t *testing.T) {
	rr := &store.RunnerRun{Role: domain.RoleDeploy}
	cases := []struct {
		name string
		out  ports.JobOutcome
		want string
	}{
		{"executor timeout phase", ports.JobOutcome{Phase: "timeout"}, "executor"},
		{"job deadline exceeded", ports.JobOutcome{Phase: "failed", K8sReason: "DeadlineExceeded"}, "executor"},
		{"sigterm exit 143 is not timeout", ports.JobOutcome{Phase: "failed", Message: "RUNNER_NONZERO_EXIT: exit 143"}, ""},
		{"failed with no k8s reason", ports.JobOutcome{Phase: "failed"}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := deployTimeoutSource(rr, tc.out); got != tc.want {
				t.Fatalf("deployTimeoutSource = %q, want %q", got, tc.want)
			}
		})
	}
	if got := deployTimeoutSource(&store.RunnerRun{Role: domain.RoleTest}, ports.JobOutcome{Phase: "timeout"}); got != "" {
		t.Fatalf("non-deploy must not be deploy timeout: %q", got)
	}
}

func overlayTestRun(status string, failure *domain.Failure) *store.RunnerRun {
	started := time.Now().UTC().Add(-240 * time.Second)
	rr := &store.RunnerRun{Role: domain.RoleDeploy, Status: status, StartedAt: &started}
	if failure != nil {
		rr.Error, _ = json.Marshal(failure)
	}
	return rr
}

func overlayNow() time.Time { return time.Now().UTC() }

// #361：平台收口时把仍停在 deploying 的快照覆盖成终态（保留其余字段）。
func TestTerminalDeployStateOverlay(t *testing.T) {
	deploying := []byte(`{"release_name":"arg-x","namespace":"ns","phase":"deploying",` +
		`"genet_status":"pending-install","waited_seconds":5,"pods":[{"name":"p-0","ready":false}],` +
		`"model_path":"/models/m","custom":"keep-me"}`)

	t.Run("external termination exit 143", func(t *testing.T) {
		rr := overlayTestRun(string(domain.RunnerFailed), &domain.Failure{
			Code: domain.CodeRunnerNonzeroExit, Message: "exit 143",
			Detail: map[string]any{"exit_code": 143, "phase": "failed"},
		})
		out := terminalDeployStateOverlay(deploying, rr, overlayNow())
		ds, err := deploystate.Parse(out)
		if err != nil {
			t.Fatalf("overlay must stay parseable: %v (%s)", err, out)
		}
		if ds.Phase != deploystate.PhaseBlocked || ds.Failure == nil {
			t.Fatalf("应覆盖为 blocked + failure，得到 %s", out)
		}
		if ds.Failure.Code != "DEPLOY_BLOCKED" || ds.Failure.ReasonCode != "terminated" {
			t.Fatalf("failure = %+v，不得伪造 timeout/超窗", ds.Failure)
		}
		if !strings.Contains(ds.Failure.Message, "终止") || ds.Failure.NextAction == "" {
			t.Fatalf("message/next_action 应可读：%+v", ds.Failure)
		}
		if ds.WaitedSeconds < 240 {
			t.Fatalf("waited_seconds 应按 started_at 补足实际等待，得到 %d", ds.WaitedSeconds)
		}
		var raw map[string]any
		if err := json.Unmarshal(out, &raw); err != nil || raw["custom"] != "keep-me" {
			t.Fatalf("其余字段应保留: %s", out)
		}
	})

	t.Run("platform timeout keeps timeout reason", func(t *testing.T) {
		rr := overlayTestRun(string(domain.RunnerFailed), &domain.Failure{
			Code:   domain.CodeDeployBlocked,
			Detail: map[string]any{"reason": "timeout", "reason_code": "deploy_timeout"},
		})
		out := terminalDeployStateOverlay(deploying, rr, overlayNow())
		ds, _ := deploystate.Parse(out)
		if ds == nil || ds.Failure == nil || ds.Failure.Reason != "timeout" || ds.Failure.ReasonCode != "deploy_timeout" {
			t.Fatalf("超窗应保留 reason=timeout: %s", out)
		}
	})

	t.Run("oom killed is distinguished", func(t *testing.T) {
		rr := overlayTestRun(string(domain.RunnerFailed), &domain.Failure{
			Code:   domain.CodeExecutorPodError,
			Detail: map[string]any{"reason": "timeout", "k8s_reason": "OOMKilled"},
		})
		ds, _ := deploystate.Parse(terminalDeployStateOverlay(deploying, rr, overlayNow()))
		if ds == nil || ds.Failure == nil || ds.Failure.ReasonCode != "oom_killed" {
			t.Fatalf("OOMKilled 应归 oom_killed（不能因 detail.reason=timeout 误归超窗）: %+v", ds)
		}
	})
	t.Run("executor OOM code keeps oom_killed and memory hint", func(t *testing.T) {
		rr := overlayTestRun(string(domain.RunnerFailed), &domain.Failure{
			Code:   domain.CodeExecutorOOMKilled,
			Detail: map[string]any{"k8s_reason": "OOMKilled", "exit_code": 137},
		})
		ds, _ := deploystate.Parse(terminalDeployStateOverlay(deploying, rr, overlayNow()))
		if ds == nil || ds.Failure == nil || ds.Failure.ReasonCode != "oom_killed" ||
			!strings.Contains(ds.Failure.Message, "内存不足") || !strings.Contains(ds.Failure.NextAction, "resources.memory") {
			t.Fatalf("EXECUTOR_OOM_KILLED 应保留 oom_killed 与内存提示: %+v", ds)
		}
	})

	for _, tc := range []struct {
		status, wantReason string
	}{
		{string(domain.RunnerCanceled), "canceled"},
		{string(domain.RunnerSkipped), "manual_skip"},
	} {
		t.Run(tc.status, func(t *testing.T) {
			ds, _ := deploystate.Parse(terminalDeployStateOverlay(deploying, overlayTestRun(tc.status, nil), overlayNow()))
			if ds == nil || ds.Phase != deploystate.PhaseBlocked || ds.Failure == nil || ds.Failure.ReasonCode != tc.wantReason {
				t.Fatalf("%s 终态覆盖错误: %+v", tc.status, ds)
			}
		})
	}

	t.Run("terminal snapshot is preserved", func(t *testing.T) {
		blocked := []byte(`{"phase":"blocked","reason":"runner reported","failure":{"code":"DEPLOY_BLOCKED","reason":"blocked","message":"keep"}}`)
		out := terminalDeployStateOverlay(blocked, overlayTestRun(string(domain.RunnerFailed), nil), overlayNow())
		if string(out) != string(blocked) {
			t.Fatalf("已有终态快照不应被覆盖: %s", out)
		}
		ready := []byte(`{"phase":"ready"}`)
		if got := terminalDeployStateOverlay(ready, overlayTestRun(string(domain.RunnerFailed), nil), overlayNow()); string(got) != string(ready) {
			t.Fatalf("ready 快照不应被覆盖: %s", got)
		}
		bad := []byte(`{"phase":"running"}`)
		if got := terminalDeployStateOverlay(bad, overlayTestRun(string(domain.RunnerFailed), nil), overlayNow()); string(got) != string(bad) {
			t.Fatalf("坏快照应原样保留: %s", got)
		}
	})

	t.Run("explicit cancel overrides generic blocked snapshot", func(t *testing.T) {
		blocked := []byte(`{"phase":"blocked","reason":"部署已终止（收到终止信号）","genet_status":"pending-install","waited_seconds":1,` +
			`"failure":{"code":"DEPLOY_BLOCKED","reason":"blocked","message":"收到终止信号","reason_code":"terminated"}}`)
		out := terminalDeployStateOverlay(blocked, overlayTestRun(string(domain.RunnerCanceled), nil), overlayNow())
		ds, err := deploystate.Parse(out)
		if err != nil || ds == nil || ds.Failure == nil {
			t.Fatalf("cancel overlay must stay parseable: %v (%s)", err, out)
		}
		if ds.Phase != deploystate.PhaseBlocked || ds.Failure.ReasonCode != "canceled" || ds.Failure.Reason != "canceled" ||
			!strings.Contains(ds.Reason, "取消") || !strings.Contains(ds.Failure.Message, "取消") {
			t.Fatalf("用户取消应覆盖 runner 的通用 SIGTERM 快照: %+v (%s)", ds, out)
		}
		if ds.GenetStatus != "pending-install" || ds.WaitedSeconds < 240 {
			t.Fatalf("覆盖归因时应保留/补足其余事实: %+v", ds)
		}
		// 显式 skip 同理。ready 快照仍不得被 canceled 盖住。
		dsSkip, _ := deploystate.Parse(terminalDeployStateOverlay(blocked, overlayTestRun(string(domain.RunnerSkipped), nil), overlayNow()))
		if dsSkip == nil || dsSkip.Failure == nil || dsSkip.Failure.ReasonCode != "manual_skip" {
			t.Fatalf("手动跳过应覆盖 runner 的通用 SIGTERM 快照: %+v", dsSkip)
		}
		ready := []byte(`{"phase":"ready","genet_status":"deployed"}`)
		if got := terminalDeployStateOverlay(ready, overlayTestRun(string(domain.RunnerCanceled), nil), overlayNow()); string(got) != string(ready) {
			t.Fatalf("ready 快照不应被取消覆盖: %s", got)
		}
	})
}
