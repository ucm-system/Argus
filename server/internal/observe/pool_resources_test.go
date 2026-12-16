package observe

import (
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/genet"
	"github.com/ucm-system/testplane/server/internal/k8s"
)

// 池资源必须覆盖队列里所有参与调度的资源：CPU、内存、GPU/NPU、份额。
func TestPool_AllSchedulingResourcesCPUAndMemory(t *testing.T) {
	enabled := true
	overused := false
	g := genet.Snapshot{
		Genet: genet.SourceState{Available: true},
		Queue: &genet.QueueResponse{
			Enabled: &enabled, MetricsAvailable: &enabled, SchedulerName: "volcano", PoolType: "exclusive", QueueName: "genet-exclusive",
			Queue: &genet.Queue{
				Name: "genet-exclusive", State: "Open", Overused: &overused,
				Allocated:        genet.QuantityMap{"cpu": "96", "memory": "768Gi", "huawei.com/Ascend910": "12", "nvidia.com/gpu": "2"},
				PhysicalCapacity: genet.QuantityMap{"cpu": "160", "memory": "1536Gi", "huawei.com/Ascend910": "64", "nvidia.com/gpu": "8"},
				Capability:       genet.QuantityMap{"cpu": "160", "memory": "1536Gi", "huawei.com/Ascend910": "64", "nvidia.com/gpu": "8"},
				Running:          1, Inqueue: 2, Pending: 0, Unknown: 0, Completed: 5,
			},
		},
		PodGroups: []genet.PodGroupSummary{}, Releases: []genet.Release{},
	}
	k := k8s.ObserveSnapshot{
		Available: true,
		Nodes: []k8s.NodeInfo{
			{Name: "npu-1", Ready: true, Allocatable: map[string]int64{"cpu": 96000, "memory": 1024 << 30, "huawei.com/Ascend910": 8}},
			{Name: "gpu-1", Ready: true, Allocatable: map[string]int64{"cpu": 64000, "memory": 512 << 30, "nvidia.com/gpu": 8}},
		},
		ClusterRequests: map[string]int64{"cpu": 32000, "memory": 256 << 30, "huawei.com/Ascend910": 4, "nvidia.com/gpu": 2},
	}
	pool := BuildPool(g, k, 0, time.Now()).Pool
	if len(pool.Devices) != 4 {
		t.Fatalf("devices 应含 CPU + 内存 + 2 种加速卡，得到 %+v", pool.Devices)
	}
	wantOrder := []string{"cpu", "memory", "huawei.com/Ascend910", "nvidia.com/gpu"}
	for i, want := range wantOrder {
		if pool.Devices[i].Type != want {
			t.Fatalf("devices[%d] = %q，期望 %q（CPU → 内存 → 加速卡）", i, pool.Devices[i].Type, want)
		}
	}
	cpu := findDevice(pool.Devices, "cpu")
	if cpu == nil || cpu.Short != "CPU" || cpu.Group != "cpu" || cpu.Unit != "millicores" || cpu.Quota != 160000 || cpu.Physical != 160000 || cpu.Allocated != 96000 || cpu.Schedulable != 128000 {
		t.Fatalf("CPU 资源水位错误: %+v", cpu)
	}
	if cpu.Sources.Schedulable != SourceK8sMinusReq || cpu.Sources.Allocated != SourceGenetQueue {
		t.Fatalf("CPU 来源错误: %+v", cpu.Sources)
	}
	mem := findDevice(pool.Devices, "memory")
	if mem == nil || mem.Short != "内存" || mem.Group != "memory" || mem.Unit != "bytes" || mem.Quota != 1536<<30 || mem.Physical != 1536<<30 || mem.Allocated != 768<<30 || mem.Schedulable != 1280<<30 {
		t.Fatalf("内存资源水位错误: %+v", mem)
	}
	asc := findDevice(pool.Devices, "huawei.com/Ascend910")
	if asc == nil || asc.Group != "accelerator" || asc.Unit != "count" || asc.Physical != 64 || asc.Allocated != 12 || asc.Schedulable != 4 || !asc.Mismatch {
		t.Fatalf("NPU 资源水位错误: %+v", asc)
	}
	gpu := findDevice(pool.Devices, "nvidia.com/gpu")
	if gpu == nil || gpu.Short != "gpu" || gpu.Physical != 8 || gpu.Allocated != 2 || gpu.Schedulable != 6 || gpu.Mismatch {
		t.Fatalf("GPU 资源水位错误: %+v", gpu)
	}
}

// Genet 不可用时，CPU / 内存 / 加速卡仍可由 K8s 节点与全集群 requests 给出物理量、已用与可调度余量。
func TestPool_ResourcesFromK8sWhenGenetDown(t *testing.T) {
	k := k8s.ObserveSnapshot{
		Available: true,
		Nodes: []k8s.NodeInfo{{Name: "node-1", Ready: true, Allocatable: map[string]int64{
			"cpu": 64000, "memory": 512 << 30, "nvidia.com/gpu": 8,
		}}},
		ClusterRequests: map[string]int64{"cpu": 8000, "memory": 64 << 30, "nvidia.com/gpu": 2},
	}
	pool := BuildPool(genet.Snapshot{}, k, 0, time.Now()).Pool
	if !pool.DevicesKnown || len(pool.Devices) != 3 {
		t.Fatalf("K8s 可用时应列出 CPU/内存/GPU: known=%v devices=%+v", pool.DevicesKnown, pool.Devices)
	}
	cpu := findDevice(pool.Devices, "cpu")
	if cpu == nil || cpu.Physical != 64000 || cpu.Allocated != 8000 || cpu.Schedulable != 56000 || cpu.Quota != -1 {
		t.Fatalf("K8s CPU 水位错误: %+v", cpu)
	}
	if cpu.Sources.Physical != SourceK8sAlloc || cpu.Sources.Allocated != SourceK8sRequests || cpu.Sources.Schedulable != SourceK8sMinusReq {
		t.Fatalf("K8s CPU 来源错误: %+v", cpu.Sources)
	}
	mem := findDevice(pool.Devices, "memory")
	if mem == nil || mem.Physical != 512<<30 || mem.Allocated != 64<<30 || mem.Schedulable != 448<<30 {
		t.Fatalf("K8s 内存水位错误: %+v", mem)
	}
	gpu := findDevice(pool.Devices, "nvidia.com/gpu")
	if gpu == nil || gpu.Physical != 8 || gpu.Allocated != 2 || gpu.Schedulable != 6 {
		t.Fatalf("K8s GPU 水位错误: %+v", gpu)
	}
}

// 配额里 CPU/内存的 Volcano 极大兜底值不进入展示，落 -1（未知），不影响物理量来自 K8s 的正常显示。
func TestPool_IgnoresSentinelCPUQuota(t *testing.T) {
	g := fixtureGenet()
	g.Queue.Queue.Capability["cpu"] = "9223372036854775807"
	g.Queue.Queue.Allocated["memory"] = "512Gi"
	k := fixtureK8s()
	k.Nodes[0].Allocatable["cpu"] = 96000
	k.Nodes[0].Allocatable["memory"] = 512 << 30
	k.Nodes[1].Allocatable["cpu"] = 96000
	k.ClusterRequests["cpu"] = 16000
	pool := BuildPool(g, k, 0, time.Now()).Pool
	cpu := findDevice(pool.Devices, "cpu")
	if cpu == nil || cpu.Quota != -1 {
		t.Fatalf("哨兵 CPU 配额应为未知 -1: %+v", cpu)
	}
	if cpu.Physical != 192000 || cpu.Schedulable != 176000 {
		t.Fatalf("CPU 物理/可用应来自 K8s: %+v", cpu)
	}
	mem := findDevice(pool.Devices, "memory")
	if mem == nil || mem.Allocated != 512<<30 || mem.Physical != 512<<30 {
		t.Fatalf("内存水位错误: %+v", mem)
	}
}

// 后端/K8s 出现新的加速卡资源键时，无需白名单或改前端枚举，BuildPool 自动加入对应卡片。
func TestPool_AutoRecognizesAscend910CAnd950(t *testing.T) {
	g := fixtureGenet()
	g.Queue.Queue.PhysicalCapacity["huawei.com/Ascend910C"] = "8"
	g.Queue.Queue.Capability["huawei.com/Ascend910C"] = "8"
	g.Queue.Queue.Allocated["huawei.com/Ascend910C"] = "3"
	g.Queue.Queue.PhysicalCapacity["huawei.com/Ascend950"] = "8"
	g.Queue.Queue.Capability["huawei.com/Ascend950"] = "8"
	g.Queue.Queue.Allocated["huawei.com/Ascend950"] = "6"
	k := fixtureK8s()
	k.Nodes[0].Allocatable["huawei.com/Ascend910C"] = 8
	k.Nodes[0].Allocatable["huawei.com/Ascend950"] = 8
	k.ClusterRequests["huawei.com/Ascend910C"] = 3
	k.ClusterRequests["huawei.com/Ascend950"] = 6
	pool := BuildPool(g, k, 0, time.Now()).Pool
	for _, key := range []string{"huawei.com/Ascend910C", "huawei.com/Ascend950"} {
		d := findDevice(pool.Devices, key)
		if d == nil {
			t.Fatalf("缺少自动识别的资源卡 %s: %+v", key, pool.Devices)
		}
		if d.Group != "accelerator" || d.Unit != "count" || d.Physical != 8 {
			t.Fatalf("%s 资源归类/物理量错误: %+v", key, d)
		}
	}
	c := findDevice(pool.Devices, "huawei.com/Ascend910C")
	if c.Short != "Ascend910C" || c.Allocated != 3 || c.Schedulable != 5 {
		t.Fatalf("Ascend910C 资源水位错误: %+v", c)
	}
	n := findDevice(pool.Devices, "huawei.com/Ascend950")
	if n.Short != "Ascend950" || n.Allocated != 6 || n.Schedulable != 2 {
		t.Fatalf("Ascend950 资源水位错误: %+v", n)
	}
}

// 每个节点单独计算水位：总量够但任意单节点都凑不齐 CPU/内存/卡时，节点矩阵能直接看出来。
func TestPool_PerNodeResourceMatrix(t *testing.T) {
	k := k8s.ObserveSnapshot{
		Available: true,
		Nodes: []k8s.NodeInfo{
			{Name: "node-a", Ready: true, Allocatable: map[string]int64{
				"cpu": 8000, "memory": 64 << 30, "nvidia.com/gpu": 8, "huawei.com/Ascend910C": 4,
			}},
			{Name: "node-b", Ready: true, Allocatable: map[string]int64{
				"cpu": 16000, "memory": 128 << 30, "nvidia.com/gpu": 0,
			}},
		},
		Pods: []k8s.PodInfo{
			// node-a 的 8 张 GPU 已被占满，但 CPU/内存还有余量。
			{Namespace: "argus-mock", Name: "pod-a-gpu", NodeName: "node-a", Phase: "Running",
				Requests: map[string]int64{"cpu": 7000, "memory": 50 << 30, "nvidia.com/gpu": 8}},
			{Namespace: "argus-mock", Name: "pod-a-small", NodeName: "node-a", Phase: "Running",
				Requests: map[string]int64{"cpu": 1000, "memory": 1 << 30}},
			{Namespace: "argus-mock", Name: "pod-b", NodeName: "node-b", Phase: "Running",
				Requests: map[string]int64{"cpu": 2000, "memory": 20 << 30}},
			// 已结束的 Pod 不占节点资源，不能计入 Used。
			{Namespace: "argus-mock", Name: "pod-a-done", NodeName: "node-a", Phase: "Succeeded",
				Requests: map[string]int64{"cpu": 8000, "memory": 64 << 30}},
		},
		ClusterRequests: map[string]int64{
			"cpu": 10000, "memory": 71 << 30, "nvidia.com/gpu": 8, "huawei.com/Ascend910C": 0,
		},
	}
	pool := BuildPool(genet.Snapshot{}, k, 0, time.Now()).Pool
	if len(pool.Nodes.Items) != 2 {
		t.Fatalf("每节点应有 2 条 NodeResourceView，得到 %+v", pool.Nodes.Items)
	}
	findNode := func(name string) *NodeResourceView {
		for i := range pool.Nodes.Items {
			if pool.Nodes.Items[i].Name == name {
				return &pool.Nodes.Items[i]
			}
		}
		return nil
	}
	findRes := func(node *NodeResourceView, key string) *NodeResourceValue {
		for i := range node.Resources {
			if node.Resources[i].Type == key {
				return &node.Resources[i]
			}
		}
		return nil
	}
	a := findNode("node-a")
	if a == nil || len(a.Resources) != 4 {
		t.Fatalf("node-a 应有 CPU/内存/GPU/Ascend910C 4 项资源: %+v", a)
	}
	if gpu := findRes(a, "nvidia.com/gpu"); gpu == nil || gpu.Total != 8 || gpu.Used != 8 || gpu.Available != 0 {
		t.Fatalf("node-a GPU 应为 8 total / 8 used / 0 available: %+v", gpu)
	}
	if cpu := findRes(a, "cpu"); cpu == nil || cpu.Total != 8000 || cpu.Used != 8000 || cpu.Available != 0 {
		t.Fatalf("node-a CPU 应为 8000 total / 8000 used / 0 available: %+v", cpu)
	}
	if mem := findRes(a, "memory"); mem == nil || mem.Total != 64<<30 || mem.Used != 51<<30 || mem.Available != 13<<30 {
		t.Fatalf("node-a 内存水位错误: %+v", mem)
	}
	if c := findRes(a, "huawei.com/Ascend910C"); c == nil || c.Total != 4 || c.Used != 0 || c.Available != 4 || c.Group != "accelerator" || c.Unit != "count" {
		t.Fatalf("node-a Ascend910C 水位错误: %+v", c)
	}
	b := findNode("node-b")
	if b == nil || findRes(b, "nvidia.com/gpu") != nil {
		t.Fatalf("node-b 没有 GPU 不应伪造 GPU 资源: %+v", b)
	}
	if cpu := findRes(b, "cpu"); cpu == nil || cpu.Total != 16000 || cpu.Used != 2000 || cpu.Available != 14000 {
		t.Fatalf("node-b CPU 水位错误: %+v", cpu)
	}
	if mem := findRes(b, "memory"); mem == nil || mem.Total != 128<<30 || mem.Used != 20<<30 || mem.Available != 108<<30 {
		t.Fatalf("node-b 内存水位错误: %+v", mem)
	}

	// ClusterRequests=nil（Pod 列表整体采集失败）→ Used/Available 保持未知 -1，不冒充 0。
	k.ClusterRequests = nil
	pool = BuildPool(genet.Snapshot{}, k, 0, time.Now()).Pool
	for _, node := range pool.Nodes.Items {
		for _, res := range node.Resources {
			if res.Used != -1 || res.Available != -1 {
				t.Fatalf("Pod 请求未知时节点水位应保持 -1: %+v", res)
			}
		}
	}
}
