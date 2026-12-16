package deploystate

import (
	"strings"
	"testing"

	"github.com/ucm-system/testplane/server/internal/deploystate/fixtures"
	"github.com/ucm-system/testplane/server/internal/domain"
)

// parseOrFail 是本文件共用的样例解析入口（坏样例由 TestParseNegatives 单独覆盖）。
func parseOrFail(t *testing.T, raw []byte) *DeployState {
	t.Helper()
	ds, err := Parse(raw)
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	return ds
}

// TestFailureFromState：runner 失败码落库与归档投影共用同一套归类（issue #253/#259）。
// 未失败的快照必须返回 nil——调用方照旧按 outcome 相位归因，不凭空造部署失败码。
func TestFailureFromState(t *testing.T) {
	cases := []struct {
		name        string
		raw         []byte
		wantNil     bool
		wantCode    string
		wantRetry   bool
		wantReason  string
		wantPhase   string
		wantMessage string // 非空时断言子串
	}{
		{name: "ready 不是失败", raw: fixtures.Ready(), wantNil: true},
		{name: "queued 不是失败", raw: fixtures.Queued(), wantNil: true},
		{name: "accepted 不是失败", raw: fixtures.Accepted(), wantNil: true},
		{name: "deploying 不是失败", raw: fixtures.Deploying(), wantNil: true},
		{
			name: "blocked → DEPLOY_BLOCKED（可重试）", raw: fixtures.Blocked(),
			wantCode: domain.CodeDeployBlocked, wantRetry: true,
			wantReason: "blocked", wantPhase: PhaseBlocked,
			wantMessage: "install chart timeout",
		},
		{
			name: "超窗 → DEPLOY_BLOCKED（可重试）", raw: fixtures.BlockedTimeout(),
			wantCode: domain.CodeDeployBlocked, wantRetry: true,
			wantReason: ErrorKindTimeout, wantPhase: PhaseBlocked,
			wantMessage: "deploy window",
		},
		{
			name: "Genet 调用失败 → DEPLOY_FAILED（不可重试）", raw: fixtures.CallFailed(),
			wantCode: domain.CodeDeployFailed, wantRetry: false,
			wantReason: ErrorKindGenetCallFailed, wantPhase: PhaseBlocked,
			wantMessage: "401: invalid api key",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := FailureFromState(parseOrFail(t, tc.raw))
			if tc.wantNil {
				if f != nil {
					t.Fatalf("未失败快照应返回 nil，得到 %+v", f)
				}
				return
			}
			if f == nil {
				t.Fatal("失败快照应归类出 Failure")
			}
			if f.Code != tc.wantCode || f.Retryable != tc.wantRetry {
				t.Errorf("code=%s retryable=%v，期望 %s/%v", f.Code, f.Retryable, tc.wantCode, tc.wantRetry)
			}
			if f.Detail["reason"] != tc.wantReason || f.Detail["deploy_phase"] != tc.wantPhase {
				t.Errorf("detail = %+v，期望 reason=%s deploy_phase=%s", f.Detail, tc.wantReason, tc.wantPhase)
			}
			if tc.wantMessage != "" && !strings.Contains(f.Message, tc.wantMessage) {
				t.Errorf("message = %q，应保留 runner 原文片段 %q", f.Message, tc.wantMessage)
			}
		})
	}

	t.Run("nil 快照", func(t *testing.T) {
		if f := FailureFromState(nil); f != nil {
			t.Fatalf("nil 应返回 nil，得到 %+v", f)
		}
	})

	// phase=blocked 但 runner 没来得及写 failure（崩溃前只改了 phase）→ 仍归 blocked，
	// 口径与 ErrorKind 一致（execution.md §9.3 第 6 步 / D-47）。
	t.Run("blocked 无 failure", func(t *testing.T) {
		f := FailureFromState(parseOrFail(t, []byte(`{"phase":"blocked","reason":"release failed"}`)))
		if f == nil || f.Code != domain.CodeDeployBlocked || !f.Retryable {
			t.Fatalf("phase=blocked 应归 DEPLOY_BLOCKED（可重试），得到 %+v", f)
		}
		if f.Detail["reason"] != ErrorKindBlocked {
			t.Errorf("detail.reason = %v，期望 %s", f.Detail["reason"], ErrorKindBlocked)
		}
	})

	// 未知 code + reason=timeout：按 reason 兜底（timeout 优先），不因码不在枚举就丢归类。
	t.Run("未知 code + reason=timeout", func(t *testing.T) {
		f := FailureFromState(parseOrFail(t, []byte(
			`{"phase":"blocked","failure":{"code":"MY_OWN_CODE","reason":"timeout"}}`)))
		if f == nil || f.Code != domain.CodeDeployBlocked || f.Detail["reason"] != ErrorKindTimeout {
			t.Fatalf("应按 reason 兜底成 DEPLOY_BLOCKED(timeout)，得到 %+v", f)
		}
	})
}

// #360：失败快照新增的 reason_code / next_action（旧 schema 兼容、可缺省）透传到 Failure.detail。
func TestFailureFromStateReadableFieldsForwardCompatible(t *testing.T) {
	withNew := parseOrFail(t, []byte(`{"phase":"blocked","failure":{"code":"DEPLOY_BLOCKED",`+
		`"reason":"blocked","reason_code":"release_failed","message":"部署未完成：Genet 报告部署失败。",`+
		`"next_action":"请检查部署配置后重试任务。"}}`))
	f := FailureFromState(withNew)
	if f == nil {
		t.Fatal("应归类出 Failure")
	}
	if f.Detail["reason_code"] != "release_failed" || f.Detail["next_action"] != "请检查部署配置后重试任务。" {
		t.Fatalf("detail 应透传 reason_code/next_action，得到 %+v", f.Detail)
	}
	if f.Message != "部署未完成：Genet 报告部署失败。" {
		t.Fatalf("message 应为可读结论，得到 %q", f.Message)
	}
	// 旧 runner 不写新字段：照常解析，不因缺字段报错。
	old := parseOrFail(t, []byte(`{"phase":"blocked","failure":{"code":"DEPLOY_BLOCKED","reason":"blocked","message":"legacy"}}`))
	of := FailureFromState(old)
	if of == nil || of.Detail["reason_code"] != nil || of.Detail["next_action"] != nil {
		t.Fatalf("旧快照应兼容（无新字段），得到 %+v", of)
	}
}

// #377：Genet 对资源池策略/配额的非鉴权 403 由 runner 记为
// DEPLOY_FAILED / reason=genet_rejected（不是 genet_auth_failed）。平台归类必须
// 保留可读原文与 next_action（检查队列/节点/策略），不得把用户引去检查 API Key。
func TestFailureFromStatePolicy403IsNotAuth(t *testing.T) {
	raw := []byte(`{"phase":"blocked","failure":{"code":"DEPLOY_FAILED",` +
		`"reason":"genet_rejected","reason_code":"genet_rejected",` +
		`"message":"Genet 拒绝了部署申请（HTTP 403）：fullPool policy has no effective nodes in pool exclusive。",` +
		`"next_action":"请检查 Genet 队列、节点资源与资源池策略（队列/节点是否可用、配额是否充足）后重试任务。"}}`)
	f := FailureFromState(parseOrFail(t, raw))
	if f == nil {
		t.Fatal("应归类出 Failure")
	}
	if f.Code != domain.CodeDeployFailed || f.Retryable {
		t.Fatalf("code=%s retryable=%v，期望 DEPLOY_FAILED/不可重试", f.Code, f.Retryable)
	}
	if f.Detail["reason"] != "genet_rejected" || f.Detail["reason_code"] != "genet_rejected" {
		t.Fatalf("detail 应保留 genet_rejected（非鉴权），得到 %+v", f.Detail)
	}
	if f.Detail["reason"] == "genet_auth_failed" {
		t.Fatal("策略/资源 403 不得归 genet_auth_failed")
	}
	if !strings.Contains(f.Message, "fullPool policy has no effective nodes in pool exclusive") {
		t.Fatalf("message 应保留 Genet 可读原因，得到 %q", f.Message)
	}
	next, _ := f.Detail["next_action"].(string)
	for _, want := range []string{"队列", "节点", "策略"} {
		if !strings.Contains(next, want) {
			t.Errorf("next_action 应提示检查%s，得到 %q", want, next)
		}
	}
	if strings.Contains(f.Message, "API Key") || strings.Contains(next, "API Key") {
		t.Fatalf("非鉴权 403 不得提示检查 API Key：message=%q next_action=%q", f.Message, next)
	}
}

// TestTimeoutFailureFromState：部署超窗由平台收口（execution.md §9.3「超窗」/
// ARCHITECTURE §7.4）——runner 自己不判超时，平台按最近快照归类 DEPLOY_BLOCKED(reason=timeout)。
func TestTimeoutFailureFromState(t *testing.T) {
	// 快照还在推进（queued/accepted/deploying）→ 超窗 = blocked(timeout)，可重试。
	for name, raw := range map[string][]byte{
		"queued":    fixtures.Queued(),
		"accepted":  fixtures.Accepted(),
		"deploying": fixtures.Deploying(),
	} {
		t.Run(name+" → DEPLOY_BLOCKED(timeout)", func(t *testing.T) {
			f := TimeoutFailureFromState(parseOrFail(t, raw))
			if f == nil || f.Code != domain.CodeDeployBlocked || !f.Retryable {
				t.Fatalf("超窗应归 DEPLOY_BLOCKED（可重试），得到 %+v", f)
			}
			if f.Detail["reason"] != ErrorKindTimeout || f.Detail["deploy_phase"] != name {
				t.Errorf("detail = %+v，期望 reason=timeout deploy_phase=%s", f.Detail, name)
			}
		})
	}

	// 快照已带明确 failure（runner 死前自报）→ 采纳它，不被超窗口径覆盖。
	t.Run("快照已自报 DEPLOY_FAILED 优先", func(t *testing.T) {
		f := TimeoutFailureFromState(parseOrFail(t, fixtures.CallFailed()))
		if f == nil || f.Code != domain.CodeDeployFailed || f.Retryable {
			t.Fatalf("应采纳快照自报的 DEPLOY_FAILED（不可重试），得到 %+v", f)
		}
	})
	t.Run("快照已自报 DEPLOY_BLOCKED 优先", func(t *testing.T) {
		f := TimeoutFailureFromState(parseOrFail(t, fixtures.Blocked()))
		if f == nil || f.Code != domain.CodeDeployBlocked || f.Detail["reason"] != "blocked" {
			t.Fatalf("应保留快照自报的 reason=blocked，得到 %+v", f)
		}
	})

	// 部署其实已 ready、只是 runner 没来得及退出 → 不误判成"服务不可用"，回退 RUNNER_TIMEOUT。
	t.Run("phase=ready 回退 nil", func(t *testing.T) {
		if f := TimeoutFailureFromState(parseOrFail(t, fixtures.Ready())); f != nil {
			t.Fatalf("ready 快照不应归类成部署失败，得到 %+v", f)
		}
	})
	t.Run("nil 快照", func(t *testing.T) {
		if f := TimeoutFailureFromState(nil); f != nil {
			t.Fatalf("nil 应返回 nil，得到 %+v", f)
		}
	})
}
