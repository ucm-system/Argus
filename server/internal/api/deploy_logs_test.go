package api

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ucm-system/testplane/server/internal/config"
)

// 采集器快照里有、但还没有日志文件的容器也要出现在 pods[].containers（size_bytes=0）：
// 前端据此拼文件名、给容器页签。此前"尚未落盘"的响应 pods 为空，前端按 Pod 角色猜容器名，
// 把单容器 Pod 显示成不存在的 <pod>.main.log。
func TestDeployLogPodsIncludeUnstreamedContainers(t *testing.T) {
	dir := t.TempDir()
	// 单容器 Pod（快照里的容器名是真实容器名，日志流是默认容器 ""）+ 开流失败记录。
	writeFile(t, dir, "pods.json", `{
	  "namespace": "genet-infer",
	  "access_error": "pods/log get forbidden",
	  "pods": [
	    {"name": "pod-single", "ready": true, "containers": [{"name": "vllm", "log_error": "forbidden", "log_error_since": "2026-12-05T12:00:00Z"}]},
	    {"name": "pod-multi", "ready": false, "restarts": 1, "containers": [{"name": "router"}, {"name": "vllm"}]}
	  ]
	}`)
	writeFile(t, dir, "pod-multi.router.log", "router-line\n")

	pods := deployLogPods(taskFSForDirTest(t, dir), []string{"pod-single", "pod-multi"}, dir)
	if len(pods) != 2 {
		t.Fatalf("pods = %v", pods)
	}
	single, _ := pods[0]["containers"].([]map[string]any)
	if len(single) != 1 || single[0]["name"] != "" || single[0]["size_bytes"].(int64) != 0 {
		t.Fatalf("单容器 Pod 尚未落盘时应列出默认容器（size 0）：%v", pods[0]["containers"])
	}
	if single[0]["log_error"] != "forbidden" || single[0]["log_error_since"] != "2026-12-05T12:00:00Z" {
		t.Fatalf("容器的开流失败应随 containers 带出：%v", single[0])
	}
	multi, _ := pods[1]["containers"].([]map[string]any)
	// 有日志文件的 router 在前（按名称排序），没有文件的 vllm 紧随其后。
	if len(multi) != 2 || multi[0]["name"] != "router" || multi[0]["size_bytes"].(int64) != int64(len("router-line\n")) ||
		multi[1]["name"] != "vllm" || multi[1]["size_bytes"].(int64) != 0 {
		t.Fatalf("多容器 Pod 的容器流 = %v", pods[1]["containers"])
	}
	if _, ok := multi[0]["log_error"]; ok {
		t.Fatalf("没有失败的容器不应带 log_error：%v", multi[0])
	}
	if pods[1]["restarts"] != 1 || pods[1]["ready"] != false {
		t.Fatalf("ready/restarts 应取快照：%v", pods[1])
	}
}

// 没有日志时给一句人话；原始权限/开流错误由 collector_error / containers[].log_error 承载。
func TestDeployNotOnDiskMessageReasons(t *testing.T) {
	srv := &Server{cfg: &config.Config{StorageRoot: t.TempDir()}}
	snap := func(body string) *deployPodsSnapshot { return readDeployPodsSnapshotOf(t, body) }

	if msg := srv.deployNotCollectedMessage("pod-a", nil, false); msg != "Pod 日志还没出现，稍后会自动显示。" {
		t.Fatalf("没有快照、Task 运行中：%q", msg)
	}
	if msg := srv.deployNotCollectedMessage("pod-a", nil, true); msg != "任务结束前没有采集到日志，无法补采。" {
		t.Fatalf("没有快照、Task 已结束：%q", msg)
	}
	msg := srv.deployNotCollectedMessage("pod-a", snap(`{"namespace":"genet-infer","pods":[
		{"name":"pod-a","containers":[{"name":"vllm","log_error":"container vllm is waiting to start","log_error_since":"2026-12-05T12:00:00Z"}]}]}`), true)
	if msg != "暂时打不开这个 Pod 的日志流，稍后再试。" {
		t.Fatalf("容器开流失败的用户文案：%q", msg)
	}
	msg = srv.deployNotCollectedMessage("pod-a", snap(`{"namespace":"genet-infer","access_error":"pods \"pod-a\" is forbidden: User cannot get resource \"pods/log\"","pods":[
		{"name":"pod-a","containers":[{"name":"vllm","log_error":"pods \"pod-a\" is forbidden","log_error_since":"2026-12-05T12:00:00Z"}]}]}`), true)
	if msg != "没有读取服务 Pod 日志的权限，请联系管理员授权 pods/log。" {
		t.Fatalf("无权限时的用户文案：%q", msg)
	}
	// 同样的快照，0 Pod 场景（采集器没匹配到 Pod）也给短句权限提示。
	if msg := srv.deployLogsEmptyMessage(context.Background(), "task-x", 1, "", snap(`{"access_error":"forbidden","pods":[]}`)); msg != "没有读取服务 Pod 日志的权限，请联系管理员授权 pods/log。" {
		t.Fatalf("0 Pod 且无权限：%q", msg)
	}
	// 没配存储根：编排层根本不会构造采集器。
	disabled := &Server{cfg: &config.Config{}}
	if msg := disabled.deployNotCollectedMessage("pod-a", nil, false); msg != "未启用日志采集。" {
		t.Fatalf("采集器未启用：%q", msg)
	}
	if msg := disabled.deployLogsEmptyMessage(context.Background(), "task-x", 1, "", nil); msg != "未启用日志采集。" {
		t.Fatalf("采集器未启用（0 Pod）：%q", msg)
	}
}

// 没有落盘文件时，容器是否存在的判断退到采集器快照：快照里的容器 200（尚未落盘），
// 快照里没有的容器 404 container_not_found 并给出可选项。
func TestSnapshotContainerNames(t *testing.T) {
	snap := readDeployPodsSnapshotOf(t, `{"pods":[
		{"name":"pod-single","containers":[{"name":"vllm"}]},
		{"name":"pod-multi","containers":[{"name":"router"},{"name":"vllm"}]}]}`)
	if names := snap.containerNames("pod-single"); len(names) != 1 || names[0] != "" {
		t.Fatalf("单容器 Pod 的日志流是默认容器：%v", names)
	}
	if names := snap.containerNames("pod-multi"); len(names) != 2 || names[0] != "router" || names[1] != "vllm" {
		t.Fatalf("多容器 Pod 逐容器具名：%v", names)
	}
	if names := snap.containerNames("pod-missing"); names != nil {
		t.Fatalf("快照里没有的 Pod 不应给出容器清单：%v", names)
	}
}

func readDeployPodsSnapshotOf(t *testing.T, body string) *deployPodsSnapshot {
	t.Helper()
	dir := t.TempDir()
	writeFile(t, dir, "pods.json", body)
	return readDeployPodsSnapshot(taskFSForDirTest(t, dir), dir)
}

func writeFile(t *testing.T, dir, name, body string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// listDeployPods 的读取约定（issue #190）：
//  1. pods.json 是权威 Pod 清单（collector 写）；
//  2. 无 pods.json 时按文件名归并，排除平台保留名 deploy/stdout/stderr，
//     多容器文件（<pod>.<container>.log）归并回 pod 名。
func TestListDeployPodsReservedExcluded(t *testing.T) {
	dir := t.TempDir()
	for _, f := range []string{
		"deploy.log",            // runner 自己的部署日志（曾被误判成 Pod）
		"stdout.log",            // 平台采集的 runner stdout（曾被误判成 Pod）
		"stdout.1.log",          // 保留名的滚段也要排除
		"arg-x-mock-llm-aa.log", // 单容器活动段
		"arg-x-mock-llm-aa.1.log",
		"arg-x-mock-llm-aa.2.log",   // 滚段归并回同一 Pod
		"arg-x-router-bb.log",       // 单容器
		"arg-x-engine-cc.proxy.log", // 多容器 <pod>.<container>.log
		"pods.json",
	} {
		if err := os.WriteFile(filepath.Join(dir, f), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	pods := listDeployPods(taskFSForDirTest(t, dir), dir)
	want := "arg-x-engine-cc,arg-x-mock-llm-aa,arg-x-router-bb"
	if got := strings.Join(pods, ","); got != want {
		t.Fatalf("listDeployPods = [%s], want [%s]", got, want)
	}
}

func TestListDeployPodsFromPodsJSON(t *testing.T) {
	dir := t.TempDir()
	// 有 pods.json 时以它为准（文件名扫描不参与）——即使盘上还有保留名文件。
	if err := os.WriteFile(filepath.Join(dir, "deploy.log"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "pods.json"), []byte(
		`{"generated_at":"2026-12-02T00:00:00Z","pods":[{"name":"pod-only"},{"name":"pod-two"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	pods := listDeployPods(taskFSForDirTest(t, dir), dir)
	if len(pods) != 2 || pods[0] != "pod-only" || pods[1] != "pod-two" {
		t.Fatalf("listDeployPods = %v, want [pod-only pod-two]", pods)
	}
}

// deployPodLogSegments 的读取顺序约定：滚段降序在前、活动段最后 = 时间正序。
// collector 的滚段实现（旧段上移、活动段归档为新 1）必须与它互为镜像。
func TestDeployPodLogSegmentsChronological(t *testing.T) {
	dir := t.TempDir()
	// 最老内容在 .2，其次 .1，最新在活动段。
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("pod.2.log", "2026-12-02T06:00:00Z old-1\n2026-12-02T06:00:01Z old-2\n")
	write("pod.1.log", "2026-12-02T06:01:00Z mid-1\n")
	write("pod.log", "2026-12-02T06:02:00Z new-1\n2026-12-02T06:02:01Z new-2\n")

	files := deployPodLogSegments(dir, "pod")
	if len(files) != 3 {
		t.Fatalf("segments = %d, want 3", len(files))
	}
	lines := readAllLines(taskFSForDirTest(t, dir), files)
	// readAllLines 的既有语义：每个文件末尾换行产生一个 "" 行（保留原行为，不改行号坐标系）。
	want := []string{
		"2026-12-02T06:00:00Z old-1",
		"2026-12-02T06:00:01Z old-2",
		"",
		"2026-12-02T06:01:00Z mid-1",
		"",
		"2026-12-02T06:02:00Z new-1",
		"2026-12-02T06:02:01Z new-2",
		"",
	}
	if len(lines) != len(want) {
		t.Fatalf("lines = %v", lines)
	}
	for i := range want {
		if lines[i] != want[i] {
			t.Fatalf("line %d = %q, want %q", i, lines[i], want[i])
		}
	}
}

func TestDeployPodFacts(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "pods.json"), []byte(
		`{"pods":[{"name":"pod-a","ready":true,"restarts":2},{"name":"pod-b"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	facts := deployPodFacts(taskFSForDirTest(t, dir), dir)
	if len(facts) != 2 {
		t.Fatalf("facts = %v", facts)
	}
	if !facts["pod-a"].ready || facts["pod-a"].restarts != 2 {
		t.Fatalf("pod-a facts = %+v", facts["pod-a"])
	}
	if facts["pod-b"].ready || facts["pod-b"].restarts != 0 {
		t.Fatalf("pod-b facts = %+v", facts["pod-b"])
	}
}

// 多容器 Pod 每个容器一条日志流（<pod>.<container>.log）。此前 deployPodLogSegments 只认
// <pod>.log：页签里列得出这个 Pod，点进去却读不到日志。
func TestDeployPodStreamsMultiContainer(t *testing.T) {
	dir := t.TempDir()
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("arg-x-engine.router.1.log", "router-old\n")
	write("arg-x-engine.router.log", "router-line-1\nrouter-line-2\n")
	write("arg-x-engine.decode.log", "decode-line-1\n")
	// 噪声：平台保留名、名字以该 Pod 名开头的另一个 Pod，都不得算进来。
	write("deploy.log", "x")
	write("stdout.log", "x")
	write("arg-x-engine-2.log", "other-pod\n")

	streams := deployPodStreams(dir, "arg-x-engine")
	if len(streams) != 2 || streams[0].container != "decode" || streams[1].container != "router" {
		t.Fatalf("streams = %+v，应为 [decode router]", streams)
	}
	if got := filepath.Base(streams[1].files[0]) + "," + filepath.Base(streams[1].files[1]); got != "arg-x-engine.router.1.log,arg-x-engine.router.log" {
		t.Fatalf("router 流的分段应按时间正序（滚段在前），得到 %v", streams[1].files)
	}
	if names := deployContainerNames(dir, "arg-x-engine"); strings.Join(names, ",") != "decode,router" {
		t.Fatalf("containers = %v", names)
	}
	// 不指定容器取第一条；指定则精确匹配；没有的容器返回 nil。
	if st := pickDeployLogStream(dir, "arg-x-engine", ""); st == nil || st.container != "decode" {
		t.Fatalf("缺省应取第一条流 decode，得到 %+v", st)
	}
	if st := pickDeployLogStream(dir, "arg-x-engine", "router"); st == nil || len(st.files) != 2 {
		t.Fatalf("router 流 = %+v", st)
	}
	if st := pickDeployLogStream(dir, "arg-x-engine", "vllm"); st != nil {
		t.Fatalf("不存在的容器应为 nil，得到 %+v", st)
	}
	if st := pickDeployLogStream(dir, "arg-x-engine-2", ""); st == nil || st.container != "" || len(st.files) != 1 {
		t.Fatalf("另一个 Pod 的默认流 = %+v", st)
	}
}

// 默认容器（<pod>.log）优先于具名容器；deployPodLogSegments 仍只返回默认容器（兼容既有调用）。
func TestDeployPodStreamsDefaultContainerFirst(t *testing.T) {
	dir := t.TempDir()
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("pod.2.log", "old\n")
	write("pod.log", "new\n")
	write("pod.sidecar.log", "side\n")

	streams := deployPodStreams(dir, "pod")
	if len(streams) != 2 || streams[0].container != "" || streams[1].container != "sidecar" {
		t.Fatalf("streams = %+v，默认容器应排第一", streams)
	}
	files := deployPodLogSegments(dir, "pod")
	if len(files) != 2 || filepath.Base(files[0]) != "pod.2.log" || filepath.Base(files[1]) != "pod.log" {
		t.Fatalf("默认容器分段 = %v", files)
	}
	pods := deployLogPods(taskFSForDirTest(t, dir), []string{"pod"}, dir)
	containers, _ := pods[0]["containers"].([]map[string]any)
	if len(containers) != 2 || containers[0]["name"] != "" || containers[1]["name"] != "sidecar" {
		t.Fatalf("pods[].containers = %v", pods[0]["containers"])
	}
}

// issue #367：gaps[] 从采集器快照与日志里的真实标记推导——容器重启、流异常断开、
// 采集中断后又恢复都有区间；正常收尾（collection stopped 之后没有新行）不算缺口。
func TestDeployPodGapsFromCollectorMarkers(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "pods.json", `{
	  "namespace": "genet-infer",
	  "generated_at": "2026-12-05T12:10:00Z",
	  "pods": [
	    {"name": "pod-a", "ready": true, "restarts": 2,
	     "started_at": "2026-12-05T12:00:00Z", "last_seen_at": "2026-12-05T12:10:00Z",
	     "containers": [{"name": "vllm", "restarts": 2, "last_exit": "OOMKilled"}]},
	    {"name": "pod-b", "ready": true}
	  ]
	}`)
	writeFile(t, dir, "pod-a.log", strings.Join([]string{
		"2026-12-05T12:01:00Z first-line",
		"--- [container restarted #1 at 2026-12-05T12:02:00Z, previous exit: OOMKilled] ---",
		"2026-12-05T12:03:00Z second-line",
		"--- [log gap: 2026-12-05T12:03:00Z – 2026-12-05T12:04:00Z, stream error: connection reset by peer] ---",
		"2026-12-05T12:05:00Z third-line",
		"--- [collection stopped: argusd shutting down at 2026-12-05T12:06:00Z] ---",
		"2026-12-05T12:07:00Z fourth-line",
		"--- [collection stopped: clean finished at 2026-12-05T12:08:00Z] ---",
	}, "\n")+"\n")
	snap := readDeployPodsSnapshot(taskFSForDirTest(t, dir), dir)
	if snap == nil {
		t.Fatal("pods.json 应可解析")
	}
	gaps := deployPodGaps(taskFSForDirTest(t, dir), dir, "pod-a", snap)
	if len(gaps) != 3 {
		t.Fatalf("gaps = %+v，应恰好 3 条（重启、流断开、采集中断）", gaps)
	}
	for _, g := range gaps {
		if g.Pod != "pod-a" || g.From == "" || g.To == "" || g.Reason == "" {
			t.Fatalf("gap 字段不全：%+v", g)
		}
	}
	// 重启：from 是重启前最后一行日志、to 是观测到重启标记的时刻；容器字段在单容器
	// Pod 省略（默认容器）。
	if gaps[0].Reason != "pod restarted" || gaps[0].From != "2026-12-05T12:01:00Z" ||
		gaps[0].To != "2026-12-05T12:02:00Z" || gaps[0].Container != "" {
		t.Fatalf("重启 gap = %+v", gaps[0])
	}
	// 流异常断开：区间与原因原文来自采集器的 log gap 标记。
	if gaps[1].Reason != "stream error: connection reset by peer" ||
		gaps[1].From != "2026-12-05T12:03:00Z" || gaps[1].To != "2026-12-05T12:04:00Z" {
		t.Fatalf("流断开 gap = %+v", gaps[1])
	}
	// 采集器中断后又有新行：从停止标记到恢复后的第一行；正常 clean finished 收尾不产生 gap。
	if gaps[2].Reason != "collection stopped: argusd shutting down" ||
		gaps[2].From != "2026-12-05T12:06:00Z" || gaps[2].To != "2026-12-05T12:07:00Z" {
		t.Fatalf("采集中断 gap = %+v", gaps[2])
	}
	// 没有重启/断流事实的 Pod：gaps 为空；当前 Pod 过滤由调用方按 pod 名查询。
	if got := deployPodGaps(taskFSForDirTest(t, dir), dir, "pod-b", snap); len(got) != 0 {
		t.Fatalf("pod-b 不应有 gaps：%+v", got)
	}
	if got := deployPodGaps(taskFSForDirTest(t, dir), dir, "", snap); len(got) != 0 {
		t.Fatalf("无 Pod 时不应有 gaps：%+v", got)
	}
}

// 多容器 Pod：gap 带容器名（日志流名）；只有重启过的那个容器产生重启 gap。
func TestDeployPodGapsContainerScoped(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "pods.json", `{
	  "generated_at": "2026-12-05T12:10:00Z",
	  "pods": [{"name": "pod-multi", "restarts": 1, "containers": [
	    {"name": "router", "restarts": 0}, {"name": "vllm", "restarts": 1, "last_exit": "Error"}
	  ]}]
	}`)
	writeFile(t, dir, "pod-multi.vllm.log", strings.Join([]string{
		"2026-12-05T12:01:00Z before",
		"--- [container restarted #1 at 2026-12-05T12:02:00Z, previous exit: Error] ---",
		"2026-12-05T12:03:00Z after",
	}, "\n")+"\n")
	snap := readDeployPodsSnapshot(taskFSForDirTest(t, dir), dir)
	gaps := deployPodGaps(taskFSForDirTest(t, dir), dir, "pod-multi", snap)
	if len(gaps) != 1 {
		t.Fatalf("gaps = %+v，应恰好一条 vllm 重启缺口", gaps)
	}
	if gaps[0].Container != "vllm" || gaps[0].Reason != "pod restarted" {
		t.Fatalf("gap 应能定位到容器 vllm：%+v", gaps[0])
	}
}

// 标记缺失（老快照 / 滚档丢弃 / 日志尚未落盘）时用快照事实保守回退：
//   - 新快照有 started_at/last_seen_at → 用这两个真实观测时间；
//   - 老快照只有 generated_at → 从/到都钉在快照时间（不编造精确断流时刻）；
//   - 没有任何时间事实 → 不返回非法 date-time 的 gap。
func TestDeployPodGapsFallbackFromSnapshot(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "pods.json", `{
	  "generated_at": "2026-12-05T12:10:00Z",
	  "pods": [
	    {"name": "pod-new", "restarts": 2, "started_at": "2026-12-05T12:00:00Z",
	     "last_seen_at": "2026-12-05T12:10:00Z",
	     "containers": [{"name": "vllm", "restarts": 2}]},
	    {"name": "pod-old", "restarts": 1},
	    {"name": "pod-clean"}
	  ]
	}`)
	snap := readDeployPodsSnapshot(taskFSForDirTest(t, dir), dir)

	gaps := deployPodGaps(taskFSForDirTest(t, dir), dir, "pod-new", snap)
	if len(gaps) != 1 || gaps[0].Reason != "pod restarted" || gaps[0].Container != "" ||
		gaps[0].From != "2026-12-05T12:00:00Z" || gaps[0].To != "2026-12-05T12:10:00Z" {
		t.Fatalf("新快照回退 gap = %+v", gaps)
	}
	gaps = deployPodGaps(taskFSForDirTest(t, dir), dir, "pod-old", snap)
	if len(gaps) != 1 || gaps[0].From != "2026-12-05T12:10:00Z" || gaps[0].To != "2026-12-05T12:10:00Z" {
		t.Fatalf("老快照回退 gap = %+v", gaps)
	}
	if got := deployPodGaps(taskFSForDirTest(t, dir), dir, "pod-clean", snap); len(got) != 0 {
		t.Fatalf("没有重启事实的 Pod 不应有 gap：%+v", got)
	}

	// 没有任何时间事实（无标记、无段、无 generated_at）：不输出非法日期的 gap。
	bare := readDeployPodsSnapshotOf(t, `{"pods":[{"name":"pod-bare","restarts":3}]}`)
	bareDir := t.TempDir()
	if got := deployPodGaps(taskFSForDirTest(t, bareDir), bareDir, "pod-bare", bare); len(got) != 0 {
		t.Fatalf("无时间事实时不应伪造 gap：%+v", got)
	}
}

// 空 entries 的返回路径（带 ?pod= 但日志还没落盘）同样要带该 Pod 的真实 gaps。
func TestDeployLogsWithoutEntriesIncludesGaps(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "pods.json", `{
	  "generated_at": "2026-12-05T12:10:00Z",
	  "pods": [{"name": "pod-a", "restarts": 2, "started_at": "2026-12-05T12:00:00Z",
	    "last_seen_at": "2026-12-05T12:10:00Z", "containers": [{"name": "vllm", "restarts": 2}]}]
	}`)
	snap := readDeployPodsSnapshot(taskFSForDirTest(t, dir), dir)
	srv := &Server{}
	out := srv.deployLogsWithoutEntries(taskFSForDirTest(t, dir), "t-1", 1, "logs", dir, []string{"pod-a"}, snap, "pod-a", "尚未落盘")
	gaps, ok := out["gaps"].([]deployLogGapView)
	if !ok || len(gaps) != 1 || gaps[0].Pod != "pod-a" {
		t.Fatalf("空 entries 路径应返回 gaps：%v", out["gaps"])
	}
	// 0 Pod 路径没有目标 Pod → gaps 字段存在且为空数组。
	out = srv.deployLogsWithoutEntries(taskFSForDirTest(t, dir), "t-1", 1, "logs", dir, nil, snap, "", "排队中")
	if gaps, ok := out["gaps"].([]deployLogGapView); !ok || len(gaps) != 0 {
		t.Fatalf("0 Pod 路径 gaps 应为空切片：%v", out["gaps"])
	}
}

// issue #372：offset 已到 EOF（没有新行）时 entries 必须是空数组，不能构造
// line_count=0 的占位 entry——前端按 offset 去重/推进游标，占位 entry 会让同一 offset
// 稍后追加的真实日志被当作"已消费"而永久丢失。文件追加后同一 offset 必须能读回新行。
func TestDeployLogEntriesEmptyAtEOFThenAppendReadable(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "pod.log")
	if err := os.WriteFile(path, []byte("line-1\nline-2"), 0o644); err != nil {
		t.Fatal(err)
	}
	files := []string{path}

	// offset=2 即 EOF：本次窗口没有行 → entries 为空（不是一条空段）。
	eofLines := linesFromOffset(taskFSForDirTest(t, dir), files, 2, 200)
	if len(eofLines) != 0 {
		t.Fatalf("EOF 时 lines 应为空：%v", eofLines)
	}
	for _, entries := range [][]map[string]any{
		deployLogEntriesFor("pod", "", 2, eofLines),
		deployLogEntriesFor("pod", "vllm", 2, eofLines),
	} {
		if entries == nil || len(entries) != 0 {
			t.Fatalf("EOF 空窗口应返回空 entries 切片（不能是 line_count=0 占位）：%#v", entries)
		}
	}

	// tail 请求确实没有可读行时同样返回空 entries（不破坏窗口字段）。
	if entries := deployLogEntriesFor("pod", "", 0, tailLinesOf(taskFSForDirTest(t, dir), []string{filepath.Join(dir, "missing.log")}, 40)); entries == nil || len(entries) != 0 {
		t.Fatalf("tail 无行时应返回空 entries：%#v", entries)
	}

	// 文件继续追加：同一个 offset 再看，必须拿到真实的新行。
	if err := os.WriteFile(path, []byte("line-1\nline-2\nline-3"), 0o644); err != nil {
		t.Fatal(err)
	}
	nextLines := linesFromOffset(taskFSForDirTest(t, dir), files, 2, 200)
	entries := deployLogEntriesFor("pod", "", 2, nextLines)
	if len(entries) != 1 {
		t.Fatalf("追加后同 offset 应得到一条真实段：%#v", entries)
	}
	entry := entries[0]
	if entry["offset"] != 2 || entry["line_count"] != 1 || entry["text"] != "line-3" || entry["pod"] != "pod" || entry["container"] != "" {
		t.Fatalf("追加后的 entry 字段不符：%#v", entry)
	}

	// 行数足够时 full 窗口仍是一条连续段（window=full 既有契约）。
	all := deployLogEntriesFor("pod", "", 0, linesFromOffset(taskFSForDirTest(t, dir), files, 0, 200))
	if len(all) != 1 || all[0]["line_count"] != 3 || all[0]["offset"] != 0 {
		t.Fatalf("正常窗口应恰一条：%#v", all)
	}
	// tail 窗口有行时也是一条（offset 基准是本次窗口，不续页）。
	tail := deployLogEntriesFor("pod", "", 0, tailLinesOf(taskFSForDirTest(t, dir), files, 2))
	if len(tail) != 1 || tail[0]["line_count"] != 2 || !strings.Contains(tail[0]["text"].(string), "line-3") {
		t.Fatalf("tail 窗口有行时应恰一条末段：%#v", tail)
	}
}
