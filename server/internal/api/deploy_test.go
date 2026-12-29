package api

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// readDeployStatePods 的读取约定（0.9.0 现场：归档落在 Task 根目录，读取端仍拼
// attempts/<n>/ → 盘上明明有 pods[]，接口却恒返回空）：
//  1. 落库引用指向哪就读哪（可读布局的归档在 Task 根目录）；
//  2. 引用指向的文件不在时，依次兜底到约定位置；
//  3. 候选只接受 Task 目录内的相对路径；
//  4. 都没有时 found=false（由 handler 给出 pods_message）。
func TestReadDeployStatePodsFollowsRef(t *testing.T) {
	root := t.TempDir()
	taskDir := filepath.Join(root, "t-1")
	write := func(rel, body string) {
		t.Helper()
		full := filepath.Join(taskDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o770); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// 两个位置内容不同：读到哪个名字，就说明按哪个位置读的。
	write("deploy-state.json", `{"pods":[{"name":"readable-pod","ready":true}],"generated_at":"2026-12-05T08:00:00+08:00"}`)
	write("attempts/1/deploy-state.json", `{"pods":[{"name":"legacy-pod"}]}`)

	pods, at, ok := readDeployStatePods(root, "t-1", []string{"deploy-state.json"})
	if !ok || len(pods) != 1 {
		t.Fatalf("按引用读 Task 根目录副本：ok=%v pods=%v", ok, pods)
	}
	if name := pods[0].(map[string]any)["name"]; name != "readable-pod" {
		t.Fatalf("pods[0].name = %v，应为 readable-pod", name)
	}
	if at == nil || !at.UTC().Equal(time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("pods_generated_at = %v，应为归档时间（UTC）", at)
	}

	// 引用指向的文件不在 → 兜底到约定位置（旧 attempt 布局）。
	pods, _, ok = readDeployStatePods(root, "t-1", []string{"runners/gone/deploy-state.json", "attempts/1/deploy-state.json"})
	if !ok || len(pods) != 1 {
		t.Fatalf("兜底读旧布局副本：ok=%v pods=%v", ok, pods)
	}
	if name := pods[0].(map[string]any)["name"]; name != "legacy-pod" {
		t.Fatalf("pods[0].name = %v，应为 legacy-pod", name)
	}

	// 越界引用不读：..、绝对路径都不行，哪怕文件真的存在。
	outside := filepath.Join(root, "outside.json")
	if err := os.WriteFile(outside, []byte(`{"pods":[{"name":"outside"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if pods, _, ok := readDeployStatePods(root, "t-1", []string{"../outside.json", outside}); ok {
		t.Fatalf("越界引用不得读取：ok=%v pods=%v", ok, pods)
	}

	// 都没有 → found=false。
	if _, _, ok := readDeployStatePods(root, "t-404", []string{"deploy-state.json"}); ok {
		t.Fatal("没有归档副本时应 found=false")
	}
}

// issue #368：/deploy 的 pods[] 必须合并采集器 pods.json 的最新事实——
//   - deploy-state 的旧 restarts/ready 被采集器覆盖，role/phase 等字段与顺序保留；
//   - 采集器已发现但 deploy-state 尚未刷新的 Pod 也要出现；
//   - containers 与 /deploy/logs 的 pods[].containers 使用同一投影；
//   - 没有采集器快照时原样返回 deploy-state 的 pods[]。
func TestDeployPodsWithCollectorMerge(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "pods.json", `{
	  "namespace": "genet-infer",
	  "generated_at": "2026-12-05T12:10:00Z",
	  "pods": [
	    {"name": "pod-a", "ready": true, "restarts": 2, "role": "main",
	     "started_at": "2026-12-05T12:00:00Z", "last_seen_at": "2026-12-05T12:10:00Z",
	     "containers": [{"name": "vllm", "restarts": 2, "last_exit": "Error"}]},
	    {"name": "pod-new", "ready": true, "restarts": 1, "role": "engine", "node": "node-new",
	     "containers": [{"name": "engine", "restarts": 1, "last_exit": "Error"}]}
	  ]
	}`)
	statePods := []any{
		map[string]any{"name": "pod-a", "role": "main", "phase": "Running", "node": "node-old",
			"restarts": 0, "ready": false, "logs": []any{map[string]any{"file": "logs/pod-a.log"}}},
		map[string]any{"name": "pod-stale", "role": "router", "restarts": 0, "ready": false, "phase": "Pending"},
	}
	merged := deployPodsWithCollector(taskFSForDirTest(t, dir), statePods, dir)
	if len(merged) != 3 {
		t.Fatalf("merged = %v，应保留两个 deploy-state Pod 并追加采集器新发现的 pod-new", merged)
	}
	a := merged[0].(map[string]any)
	if a["role"] != "main" || a["phase"] != "Running" {
		t.Fatalf("deploy-state 的 role/phase 应保留：%v", a)
	}
	if a["restarts"] != 2 || a["ready"] != true {
		t.Fatalf("同名 Pod 的 restarts/ready 应以采集器为准：%v", a)
	}
	if a["node"] != "node-old" {
		t.Fatalf("采集器没给 node 时应保留 deploy-state 的节点：%v", a)
	}
	if a["started_at"] != "2026-12-05T12:00:00Z" || a["last_seen_at"] != "2026-12-05T12:10:00Z" {
		t.Fatalf("采集器的 started_at/last_seen_at 应带出：%v", a)
	}
	containers, _ := a["containers"].([]map[string]any)
	if len(containers) != 1 || containers[0]["name"] != "" {
		t.Fatalf("单容器 Pod 的 containers 应与 /deploy/logs 同投影（默认容器空名）：%v", a["containers"])
	}
	if logs, ok := a["logs"].([]any); !ok || len(logs) != 1 {
		t.Fatalf("deploy-state 的其它字段应保留：%v", a)
	}
	if stale := merged[1].(map[string]any); stale["name"] != "pod-stale" || stale["restarts"] != 0 {
		t.Fatalf("采集器快照里没有的 deploy-state Pod 应原样保留：%v", stale)
	}
	fresh := merged[2].(map[string]any)
	if fresh["name"] != "pod-new" || fresh["ready"] != true || fresh["restarts"] != 1 ||
		fresh["role"] != "engine" || fresh["node"] != "node-new" || fresh["namespace"] != "genet-infer" {
		t.Fatalf("采集器新发现的 Pod 应出现并带采集器事实：%v", fresh)
	}

	// 没有 pods.json：原样返回。
	empty := t.TempDir()
	plain := deployPodsWithCollector(taskFSForDirTest(t, empty), statePods, empty)
	if len(plain) != 2 {
		t.Fatalf("没有采集器快照时应原样返回：%v", plain)
	}
	if plain[0].(map[string]any)["restarts"] != 0 {
		t.Fatalf("没有采集器快照时不应改动 deploy-state 事实：%v", plain[0])
	}
}

// issue #373：/deploy 的 pods[] 需要带上采集器观测到的 Pod 阶段事实（phase /
// waiting_reason / waiting_message / 容器 state），等待卡才能细分拉镜像、创建容器、
// 容器启动失败、运行未就绪等阶段；旧采集器快照没有 phase 时不能冲掉 runner 的字段。
func TestDeployPodsWithCollectorPodStageFacts(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "pods.json", `{
	  "namespace": "genet-infer",
	  "generated_at": "2026-12-16T10:00:00Z",
	  "pods": [
	    {"name": "pod-image", "ready": false, "phase": "Pending",
	     "waiting_reason": "ImagePullBackOff", "waiting_message": "Back-off pulling image \"registry/app:1\"",
	     "containers": [{"name": "main", "state": "waiting", "waiting_reason": "ImagePullBackOff",
	                     "waiting_message": "Back-off pulling image \"registry/app:1\""}]},
	    {"name": "pod-running", "ready": false, "phase": "Running", "node": "node-2",
	     "containers": [{"name": "main", "state": "running", "ready": false}]}
	  ]
	}`)
	statePods := []any{
		map[string]any{"name": "pod-image", "role": "engine", "phase": "Pending", "node": "node-1",
			"ready": false, "restarts": 0, "waiting_reason": "ContainerCreating", "waiting_message": "stale"},
		map[string]any{"name": "pod-running", "role": "engine", "phase": "Pending", "node": "node-2",
			"ready": false, "restarts": 0, "waiting_reason": "ContainerCreating", "waiting_message": "stale"},
	}
	merged := deployPodsWithCollector(taskFSForDirTest(t, dir), statePods, dir)
	if len(merged) != 2 {
		t.Fatalf("merged = %v，应保留两个 Pod", merged)
	}
	image := merged[0].(map[string]any)
	if image["phase"] != "Pending" || image["waiting_reason"] != "ImagePullBackOff" ||
		image["waiting_message"] != "Back-off pulling image \"registry/app:1\"" {
		t.Fatalf("采集器的 waiting 事实应覆盖 deploy-state 旧值：%v", image)
	}
	imageContainers, _ := image["containers"].([]map[string]any)
	if len(imageContainers) != 1 || imageContainers[0]["state"] != "waiting" ||
		imageContainers[0]["waiting_reason"] != "ImagePullBackOff" ||
		imageContainers[0]["waiting_message"] != "Back-off pulling image \"registry/app:1\"" {
		t.Fatalf("容器的 waiting 事实应带出：%v", image["containers"])
	}
	running := merged[1].(map[string]any)
	if running["phase"] != "Running" {
		t.Fatalf("采集器的 phase 应覆盖 deploy-state 旧值：%v", running)
	}
	if _, exists := running["waiting_reason"]; exists {
		t.Fatalf("容器已不再 waiting 时应清掉旧 waiting_reason：%v", running)
	}
	if _, exists := running["waiting_message"]; exists {
		t.Fatalf("容器已不再 waiting 时应清掉旧 waiting_message：%v", running)
	}
	runningContainers, _ := running["containers"].([]map[string]any)
	if len(runningContainers) != 1 || runningContainers[0]["state"] != "running" {
		t.Fatalf("运行中容器的 state 应带出：%v", running["containers"])
	}

	// 旧采集器快照（没有 phase）时保留 runner 写的 Pod phase，不拿空值覆盖。
	oldDir := t.TempDir()
	writeFile(t, oldDir, "pods.json", `{"pods":[{"name":"pod-running","ready":false,"restarts":0,"containers":[{"name":"main"}]}]}`)
	old := deployPodsWithCollector(taskFSForDirTest(t, oldDir), []any{
		map[string]any{"name": "pod-running", "phase": "Pending", "ready": false},
	}, oldDir)
	if old[0].(map[string]any)["phase"] != "Pending" {
		t.Fatalf("旧采集器快照不应覆盖 deploy-state 的 Pod phase：%v", old[0])
	}
}
