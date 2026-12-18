package executor

import (
	"strings"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
)

// TestPodErrorClassification 是票 #22 / #284 的验收：
//   - Evicted / 启动期 runtime 故障 → EXECUTOR_POD_ERROR；运行中 OOMKilled/exit137 → EXECUTOR_OOM_KILLED；
//     K8s 原文原因保留；
//   - Unschedulable **不许**判失败（仍留排队态：classifyOutcome 返回 terminal=false）。
func TestPodErrorClassification(t *testing.T) {
	t.Run("evicted → EXECUTOR_POD_ERROR", func(t *testing.T) {
		pod := &corev1.Pod{Status: corev1.PodStatus{
			Phase:  corev1.PodFailed,
			Reason: "Evicted",
			ContainerStatuses: []corev1.ContainerStatus{{
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 137, Reason: "Evicted", Message: "The node was low on resource: memory.",
				}},
			}},
		}}
		out, terminal := classifyOutcome(nil, pod, time.Unix(1_700_000_000, 0))
		if !terminal {
			t.Fatal("Evicted 必须判终态")
		}
		if code := OutcomeCode(*out); code != CodeExecutorPodError {
			t.Fatalf("code = %q, 期望 %s", code, CodeExecutorPodError)
		}
		if out.K8sReason != "Evicted" {
			t.Fatalf("K8sReason = %q, 期望 Evicted", out.K8sReason)
		}
		if out.Phase != PhaseFailed {
			t.Fatalf("phase = %q, 期望 failed", out.Phase)
		}
	})

	t.Run("oomkilled → EXECUTOR_OOM_KILLED", func(t *testing.T) {
		pod := &corev1.Pod{Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 137, Reason: "OOMKilled",
				}},
			}},
		}}
		out, terminal := classifyOutcome(nil, pod, time.Unix(1_700_000_000, 0))
		if !terminal || OutcomeCode(*out) != CodeExecutorOOMKilled {
			t.Fatalf("out = %+v code=%q", out, OutcomeCode(*out))
		}
		if !strings.Contains(out.Message, "resources") {
			t.Fatalf("OOM message 应提示调大 resources: %q", out.Message)
		}
		if out.K8sReason != "OOMKilled" {
			t.Fatalf("K8sReason = %q", out.K8sReason)
		}
	})

	t.Run("unschedulable 不判失败", func(t *testing.T) {
		pod := &corev1.Pod{Status: corev1.PodStatus{
			Phase: corev1.PodPending,
			Conditions: []corev1.PodCondition{{
				Type:    corev1.PodScheduled,
				Status:  corev1.ConditionFalse,
				Reason:  "Unschedulable",
				Message: "0/3 nodes are available: 3 Insufficient nvidia.com/gpu.",
			}},
		}}
		if out, terminal := classifyOutcome(nil, pod, time.Unix(1_700_000_000, 0)); terminal {
			t.Fatalf("Unschedulable 必须留排队态，却判了终态: %+v", out)
		}
	})

	t.Run("runner 自身非零退出仍归 RUNNER_NONZERO_EXIT", func(t *testing.T) {
		pod := &corev1.Pod{Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 1, Reason: "Error",
				}},
			}},
		}}
		out, terminal := classifyOutcome(nil, pod, time.Unix(1_700_000_000, 0))
		if !terminal || OutcomeCode(*out) != CodeRunnerNonZeroExit {
			t.Fatalf("out = %+v code=%q（不应被 Pod 错误码吞掉）", out, OutcomeCode(*out))
		}
	})
}

// issue #284 评审：exit=137 fallback、LastTerminationState、以及启动期/非 OOM reason 的边界。
func TestPodOOMKilledFallbackAndLastTerminationState(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	for _, reason := range []string{"", "Error"} {
		t.Run("exit137 fallback reason="+reason, func(t *testing.T) {
			pod := &corev1.Pod{Status: corev1.PodStatus{
				ContainerStatuses: []corev1.ContainerStatus{{
					State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: 137, Reason: reason,
					}},
				}},
			}}
			out, terminal := classifyOutcome(nil, pod, now)
			if !terminal || OutcomeCode(*out) != CodeExecutorOOMKilled || out.K8sReason != "OOMKilled" {
				t.Fatalf("exit=137 reason=%q 应归 OOM: terminal=%v out=%+v code=%q", reason, terminal, out, OutcomeCode(*out))
			}
			if !strings.Contains(out.Message, "resources.memory") {
				t.Fatalf("OOM message 应提示调大 resources.memory: %q", out.Message)
			}
		})
	}

	t.Run("OOMKilled with exit!=137 stays pod error", func(t *testing.T) {
		pod := &corev1.Pod{Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 1, Reason: "OOMKilled",
				}},
			}},
		}}
		out, terminal := classifyOutcome(nil, pod, now)
		if !terminal || OutcomeCode(*out) != CodeExecutorPodError || out.K8sReason != "OOMKilled" {
			t.Fatalf("OOMKilled + exit=1 不应归 OOM: %+v code=%q", out, OutcomeCode(*out))
		}
	})

	t.Run("Evicted with exit137 stays pod error", func(t *testing.T) {
		pod := &corev1.Pod{Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 137, Reason: "Evicted",
				}},
			}},
		}}
		out, terminal := classifyOutcome(nil, pod, now)
		if !terminal || OutcomeCode(*out) != CodeExecutorPodError || out.K8sReason != "Evicted" {
			t.Fatalf("Evicted 不应归 OOM: %+v code=%q", out, OutcomeCode(*out))
		}
	})

	failedJob := &batchv1.Job{Status: batchv1.JobStatus{Conditions: []batchv1.JobCondition{{
		Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "BackoffLimitExceeded",
	}}}}
	crashLoop := &corev1.Pod{Status: corev1.PodStatus{
		ContainerStatuses: []corev1.ContainerStatus{{
			RestartCount: 1,
			State:        corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}},
			LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
				ExitCode: 137, Reason: "OOMKilled",
			}},
		}},
	}}
	t.Run("lastState OOMKilled with Job failed", func(t *testing.T) {
		out, terminal := classifyOutcome(failedJob, crashLoop, now)
		if !terminal || OutcomeCode(*out) != CodeExecutorOOMKilled || out.K8sReason != "OOMKilled" {
			t.Fatalf("LastTerminationState OOMKilled 应归 OOM: terminal=%v out=%+v code=%q", terminal, out, OutcomeCode(*out))
		}
		if !strings.Contains(out.Message, "resources.memory") {
			t.Fatalf("OOM message 应提示 resources.memory: %q", out.Message)
		}
		if out.ExitCode == nil || *out.ExitCode != 137 {
			t.Fatalf("LastTerminationState OOM 应回填 ExitCode=137，实际 %v", out.ExitCode)
		}
	})
	t.Run("lastState OOMKilled but Job still active is not terminal", func(t *testing.T) {
		if out, terminal := classifyOutcome(&batchv1.Job{}, crashLoop, now); terminal {
			t.Fatalf("Job 未终态时不能凭 LastTerminationState 提前判失败: %+v", out)
		}
	})
}

// issue #284 二轮评审：exit=137 fallback 不能覆盖 Pod 级 Evicted 或 Job DeadlineExceeded。
func TestPodOOMFallbackRespectsEvictedAndJobDeadline(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	for _, containerReason := range []string{"", "Error"} {
		t.Run("pod Evicted with container exit137 reason="+containerReason, func(t *testing.T) {
			pod := &corev1.Pod{Status: corev1.PodStatus{
				Phase: corev1.PodFailed, Reason: "Evicted",
				ContainerStatuses: []corev1.ContainerStatus{{
					State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: 137, Reason: containerReason, Message: "The node was low on resource: memory.",
					}},
				}},
			}}
			out, terminal := classifyOutcome(nil, pod, now)
			if !terminal || OutcomeCode(*out) != CodeExecutorPodError {
				t.Fatalf("Pod 级 Evicted 不应被 exit137 fallback 归 OOM: terminal=%v out=%+v code=%q", terminal, out, OutcomeCode(*out))
			}
			if out.K8sReason != "Evicted" {
				t.Fatalf("K8sReason=%q want Evicted", out.K8sReason)
			}
		})
		t.Run("Job DeadlineExceeded with pod exit137 reason="+containerReason, func(t *testing.T) {
			job := &batchv1.Job{Status: batchv1.JobStatus{Conditions: []batchv1.JobCondition{{
				Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "DeadlineExceeded",
				Message: "Job was active longer than specified deadline",
			}}}}
			pod := &corev1.Pod{Status: corev1.PodStatus{
				Phase: corev1.PodFailed,
				ContainerStatuses: []corev1.ContainerStatus{{
					State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: 137, Reason: containerReason,
					}},
				}},
			}}
			out, terminal := classifyOutcome(job, pod, now)
			if !terminal || out.Phase != PhaseTimeout || OutcomeCode(*out) != CodeRunnerTimeout {
				t.Fatalf("Job DeadlineExceeded 不应被 exit137 fallback 归 OOM: terminal=%v out=%+v code=%q", terminal, out, OutcomeCode(*out))
			}
			if out.K8sReason == "OOMKilled" {
				t.Fatalf("DeadlineExceeded 不应标记 OOMKilled: %+v", out)
			}
		})
	}
}

// issue #284 三轮评审：Pod 级 NodeLost/Shutdown/Terminated 等节点/终止原因
// 必须保留为 EXECUTOR_POD_ERROR + K8sReason，不能被容器 exit=137 fallback 归 OOM。
func TestPodOOMFallbackRespectsPodLevelNodeAndShutdown(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	cases := []struct {
		podReason, containerReason string
	}{
		{"NodeLost", ""},
		{"NodeLost", "Error"},
		{"Shutdown", "Error"},
		{"Shutdown", ""},
		{"Terminated", ""},
		{"Terminated", "Error"},
		{"Unknown", ""},
		{"Unknown", "Error"},
	}
	for _, tc := range cases {
		t.Run(tc.podReason+"/"+tc.containerReason, func(t *testing.T) {
			pod := &corev1.Pod{Status: corev1.PodStatus{
				Phase: corev1.PodFailed, Reason: tc.podReason,
				ContainerStatuses: []corev1.ContainerStatus{{
					State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: 137, Reason: tc.containerReason,
					}},
				}},
			}}
			out, terminal := classifyOutcome(nil, pod, now)
			if !terminal || OutcomeCode(*out) != CodeExecutorPodError {
				t.Fatalf("Pod 级 %s 不应被 exit137 fallback 归 OOM: terminal=%v out=%+v code=%q", tc.podReason, terminal, out, OutcomeCode(*out))
			}
			if out.K8sReason != tc.podReason {
				t.Fatalf("K8sReason=%q want %q", out.K8sReason, tc.podReason)
			}
			if out.Phase != PhaseFailed {
				t.Fatalf("phase=%q want failed", out.Phase)
			}
		})
	}
}

// issue #284 四轮评审：Pod 级 Unknown（无法获取 Pod 状态/节点通信失败）必须归异常；
// Unschedulable / SchedulingGated 是良性排队原因，不能归异常（否则会被误判失败）。
func TestIsPodAbnormalReasonClassification(t *testing.T) {
	for _, reason := range []string{
		"Evicted", "OOMKilled", "NodeShutdown", "NodeAffinity", "UnexpectedAdmissionError",
		"ContainerStatusUnknown", "DeadlineExceeded", "Preempted", "StartError",
		"CreateContainerError", "RunContainerError", "NodeLost", "Shutdown", "Terminated",
		"Unknown", "NodeNotReady", "SomeFutureNodeReason",
	} {
		if !isPodAbnormalReason(reason) {
			t.Errorf("isPodAbnormalReason(%q) = false, want true", reason)
		}
	}
	for _, reason := range []string{
		"", "Running", "Succeeded", "Completed", "Pending", "ContainerCreating",
		"PodInitializing", "Error", "Unschedulable", "SchedulingGated",
	} {
		if isPodAbnormalReason(reason) {
			t.Errorf("isPodAbnormalReason(%q) = true, want false（良性/非终止原因）", reason)
		}
	}
}

// issue #284 三轮评审：Job BackoffLimitExceeded 且当前容器 Waiting 时，若 Pod 级原因
// 是 Evicted/NodeLost/Shutdown/Terminated，不能被 LastTerminationState 的 OOM 记录覆盖。
func TestLastTerminationStateRespectsPodLevelReason(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	job := &batchv1.Job{Status: batchv1.JobStatus{Conditions: []batchv1.JobCondition{{
		Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "BackoffLimitExceeded",
	}}}}
	for _, podReason := range []string{"Evicted", "NodeLost", "Shutdown", "Terminated"} {
		t.Run(podReason, func(t *testing.T) {
			pod := &corev1.Pod{Status: corev1.PodStatus{
				Phase: corev1.PodFailed, Reason: podReason,
				ContainerStatuses: []corev1.ContainerStatus{{
					RestartCount: 1,
					State:        corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}},
					LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: 137, Reason: "OOMKilled",
					}},
				}},
			}}
			out, terminal := classifyOutcome(job, pod, now)
			if !terminal || OutcomeCode(*out) != CodeExecutorPodError {
				t.Fatalf("Pod 级 %s 不应被 LastTerminationState 归 OOM: terminal=%v out=%+v code=%q", podReason, terminal, out, OutcomeCode(*out))
			}
			if out.K8sReason != podReason {
				t.Fatalf("K8sReason=%q want %q", out.K8sReason, podReason)
			}
		})
	}
}

// 显式容器 OOMKilled + exit=137 比 Job DeadlineExceeded 更具体：仍归 OOM。
func TestJobDeadlineExplicitOOMKilledStaysOOM(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	job := &batchv1.Job{Status: batchv1.JobStatus{Conditions: []batchv1.JobCondition{{
		Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "DeadlineExceeded",
	}}}}
	pod := &corev1.Pod{Status: corev1.PodStatus{
		Phase: corev1.PodFailed,
		ContainerStatuses: []corev1.ContainerStatus{{
			State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
				ExitCode: 137, Reason: "OOMKilled",
			}},
		}},
	}}
	out, terminal := classifyOutcome(job, pod, now)
	if !terminal || OutcomeCode(*out) != CodeExecutorOOMKilled || out.K8sReason != "OOMKilled" {
		t.Fatalf("显式 OOMKilled 应保留独立码: terminal=%v out=%+v code=%q", terminal, out, OutcomeCode(*out))
	}
}

// issue #256：容器从未启动（节点侧 containerd 故障）→ EXECUTOR_POD_ERROR（可重试），
// 不再按非零退出码误归 RUNNER_NONZERO_EXIT（不可重试、引去查 runner）。
func TestPodErrorNeverStarted(t *testing.T) {
	t.Run("starterror → EXECUTOR_POD_ERROR", func(t *testing.T) {
		pod := &corev1.Pod{Status: corev1.PodStatus{
			Phase: corev1.PodFailed,
			ContainerStatuses: []corev1.ContainerStatus{{
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 128, Reason: "StartError",
					Message: "failed to create containerd task: OCI runtime create failed: unable to freeze: unknown",
				}},
			}},
		}}
		out, terminal := classifyOutcome(nil, pod, time.Unix(1_700_000_000, 0))
		if !terminal {
			t.Fatal("StartError 必须判终态")
		}
		if code := OutcomeCode(*out); code != CodeExecutorPodError {
			t.Fatalf("code = %q, 期望 %s（不可误归 RUNNER_NONZERO_EXIT）", code, CodeExecutorPodError)
		}
		if out.K8sReason != "StartError" {
			t.Fatalf("K8sReason = %q", out.K8sReason)
		}
		if !strings.Contains(out.Message, "unable to freeze") {
			t.Fatalf("message 应保留 runtime 原文: %q", out.Message)
		}
	})

	t.Run("createContainerError / runContainerError → EXECUTOR_POD_ERROR", func(t *testing.T) {
		for _, reason := range []string{"CreateContainerError", "RunContainerError"} {
			pod := &corev1.Pod{Status: corev1.PodStatus{
				ContainerStatuses: []corev1.ContainerStatus{{
					State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: 128, Reason: reason,
					}},
				}},
			}}
			out, terminal := classifyOutcome(nil, pod, time.Unix(1_700_000_000, 0))
			if !terminal || OutcomeCode(*out) != CodeExecutorPodError {
				t.Fatalf("%s: out = %+v code=%q", reason, out, OutcomeCode(*out))
			}
		}
	})
}
