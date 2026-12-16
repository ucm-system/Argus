package api

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/config"
)

func int64Ptr(v int64) *int64 { return &v }

func TestReadDeployStateSnapshotFields(t *testing.T) {
	root := t.TempDir()
	taskDir := filepath.Join(root, "t-1")
	if err := os.MkdirAll(taskDir, 0o770); err != nil {
		t.Fatal(err)
	}
	body := `{"phase":"ready","reason":"mock_deploy","pod_count":0,"generated_at":"2026-12-16T08:00:00+08:00","pods":[]}`
	if err := os.WriteFile(filepath.Join(taskDir, "deploy-state.json"), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	state, found := readDeployStateSnapshot(root, "t-1", []string{"deploy-state.json"})
	if !found {
		t.Fatal("应读到归档副本")
	}
	if state.Phase != "ready" || state.Reason != "mock_deploy" {
		t.Fatalf("phase/reason = %q/%q", state.Phase, state.Reason)
	}
	if state.PodCount == nil || *state.PodCount != 0 {
		t.Fatalf("pod_count = %v, want 0", state.PodCount)
	}
	if state.GeneratedAt == nil || !state.GeneratedAt.UTC().Equal(time.Date(2026, 12, 16, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("generated_at = %v", state.GeneratedAt)
	}
}

// issue #358：/deploy 的空 pods_message 按同一套状态分类：
// service 外接 / mock-deploy（ready+pod_count=0）/ 真正尚未写入 / blocked。
func TestDeploySnapshotPodsMessageClassification(t *testing.T) {
	cases := []struct {
		name      string
		hasDeploy bool
		state     deployStateSnapshot
		found     bool
		want      []string
		notWant   []string
	}{
		{
			name:      "service 外接模式无部署",
			hasDeploy: false,
			want:      []string{"外接模式（无部署）", "没有部署 Pod 快照"},
			notWant:   []string{"排队", "尚未创建"},
		},
		{
			name:      "mock-deploy ready 且 pod_count=0",
			hasDeploy: true,
			found:     true,
			state:     deployStateSnapshot{Phase: "ready", PodCount: int64Ptr(0)},
			want:      []string{"部署已就绪", "不创建集群 Pod", "pod_count=0"},
			notWant:   []string{"排队", "尚未创建"},
		},
		{
			name:      "deploy-state 确实尚未写入",
			hasDeploy: true,
			found:     false,
			want:      []string{"尚未写入", "排队"},
			notWant:   []string{"外接模式", "不创建集群 Pod"},
		},
		{
			name:      "phase blocked 按实际状态说明",
			hasDeploy: true,
			found:     true,
			state:     deployStateSnapshot{Phase: "blocked", Reason: "release failed"},
			want:      []string{"blocked", "release failed"},
			notWant:   []string{"排队", "尚未创建"},
		},
		{
			name:      "phase ready 但无 pod_count/pods 也不提示排队",
			hasDeploy: true,
			found:     true,
			state:     deployStateSnapshot{Phase: "ready"},
			want:      []string{"部署已就绪"},
			notWant:   []string{"排队", "尚未创建"},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			msg := deploySnapshotPodsMessage(c.hasDeploy, c.state, c.found)
			for _, w := range c.want {
				if !strings.Contains(msg, w) {
					t.Fatalf("message 缺少 %q：%q", w, msg)
				}
			}
			for _, w := range c.notWant {
				if strings.Contains(msg, w) {
					t.Fatalf("message 不应包含 %q：%q", w, msg)
				}
			}
		})
	}
}

// issue #358：/deploy/logs 0 Pod 时，归档状态为 ready/pod_count=0 必须直接说明
// 不创建集群 Pod，不能落到"排队中或 Pod 已回收"；blocked 要带出真实原因；
// 真正没有归档副本才提示尚未写入/排队。
func TestDeployLogsEmptyMessageByArchivedState(t *testing.T) {
	writeState := func(t *testing.T, body string) *Server {
		t.Helper()
		root := t.TempDir()
		taskDir := filepath.Join(root, "t-1")
		if err := os.MkdirAll(taskDir, 0o770); err != nil {
			t.Fatal(err)
		}
		if body != "" {
			if err := os.WriteFile(filepath.Join(taskDir, "deploy-state.json"), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		return &Server{cfg: &config.Config{StorageRoot: root}}
	}

	mock := writeState(t, `{"phase":"ready","pod_count":0,"pods":[]}`)
	msg := mock.deployLogsEmptyMessage(context.Background(), "t-1", 1, "", nil)
	if msg != "该部署不创建集群 Pod，没有 Deploy Pod 日志" {
		t.Fatalf("mock-deploy 0 Pod 的 message = %q", msg)
	}
	if strings.Contains(msg, "排队") || strings.Contains(msg, "尚未创建") {
		t.Fatalf("mock-deploy 不应提示排队/尚未创建：%q", msg)
	}

	blocked := writeState(t, `{"phase":"blocked","reason":"release failed","pods":[]}`)
	msg = blocked.deployLogsEmptyMessage(context.Background(), "t-1", 1, "", nil)
	if !strings.Contains(msg, "blocked") || !strings.Contains(msg, "release failed") {
		t.Fatalf("blocked 的 message = %q", msg)
	}
	if strings.Contains(msg, "排队") {
		t.Fatalf("blocked 不应提示排队：%q", msg)
	}

	// 真正尚未归档且没有采集器快照：才保留"排队中或 Pod 已回收"的旧文案。
	missing := writeState(t, "")
	msg = missing.deployLogsEmptyMessage(context.Background(), "t-1", 1, "", nil)
	if msg != "当前没有 Deploy Pod（排队中或 Pod 已回收）" {
		t.Fatalf("无归档副本的 message = %q", msg)
	}
}
