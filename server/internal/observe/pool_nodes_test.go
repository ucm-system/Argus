package observe

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/genet"
	"github.com/ucm-system/testplane/server/internal/k8s"
)

func findNodeView(items []NodeResourceView, name string) *NodeResourceView {
	for i := range items {
		if items[i].Name == name {
			return &items[i]
		}
	}
	return nil
}

// issue #383：节点卡数据必须按独占池语义提供——整卡计数（空闲/已占用/不可用）、
// 节点级 Pod 持有者、IP/池标签、大页、NUMA 待上报与快照时间；不出现共享池槽位。
func TestPool_NodeCardsExclusiveSemantics(t *testing.T) {
	at := time.Date(2026, 12, 17, 10, 0, 0, 0, time.UTC)
	ks := k8s.ObserveSnapshot{
		Available: true,
		At:        at,
		Selector:  "genet.io/pool-type=exclusive",
		Nodes: []k8s.NodeInfo{
			{
				Name: "npu-1", Ready: true, IP: "10.0.0.11",
				Labels: map[string]string{
					"genet.io/pool-type": "exclusive",
					"genet.io/pool":      "genet-exclusive",
					"pool-hint":          "yes",
					"kubernetes.io/os":   "linux",
				},
				Allocatable: map[string]int64{
					"cpu": 64000, "memory": 128 << 30,
					"huawei.com/Ascend910": 8,
					"hugepages-2Mi":        4 << 30,
					"hugepages-1Gi":        16 << 30,
				},
			},
			{
				Name: "npu-notready", Ready: false, IP: "10.0.0.12",
				Labels:      map[string]string{"genet.io/pool-type": "exclusive"},
				Allocatable: map[string]int64{"cpu": 64000, "memory": 64 << 30, "huawei.com/Ascend910": 8},
			},
			{
				Name: "gpu-1", Ready: true,
				Allocatable: map[string]int64{"cpu": 32000, "nvidia.com/gpu": 4},
			},
		},
		Pods: []k8s.PodInfo{
			{
				Namespace: "genet-xl", Name: "qwen-0", NodeName: "npu-1", Phase: "Running", Release: "qwen",
				Restarts:   1,
				Conditions: []k8s.ConditionInfo{{Type: "Ready", Status: "True"}},
				Requests: map[string]int64{
					"cpu": 20000, "memory": 40 << 30,
					"huawei.com/Ascend910": 3, "hugepages-2Mi": 1 << 30,
				},
			},
			{
				Namespace: "argus", Name: "helper", NodeName: "npu-1", Phase: "Running",
				Conditions: []k8s.ConditionInfo{{Type: "Ready", Status: "False"}},
				Requests:   map[string]int64{"cpu": 1000},
			},
			{
				// 终态 Pod 不占资源，也不出现在节点 Pods 列表里。
				Namespace: "genet-xl", Name: "done", NodeName: "npu-1", Phase: "Succeeded",
				Requests: map[string]int64{"huawei.com/Ascend910": 8},
			},
			{
				Namespace: "genet-xl", Name: "nr-pod", NodeName: "npu-notready", Phase: "Running",
				Requests: map[string]int64{"huawei.com/Ascend910": 2},
			},
		},
		ClusterRequests: map[string]int64{
			"cpu": 21000, "memory": 40 << 30,
			"huawei.com/Ascend910": 5, "nvidia.com/gpu": 0,
			"hugepages-2Mi": 1 << 30,
		},
	}
	now := time.Date(2026, 12, 17, 10, 1, 0, 0, time.UTC)
	pool := BuildPool(genet.Snapshot{}, ks, 0.25, now).Pool
	if pool.Nodes.ObservedAt == nil || !pool.Nodes.ObservedAt.Equal(at) {
		t.Fatalf("pool.nodes.observed_at 应为快照采集时间 %s，得到 %v", at, pool.Nodes.ObservedAt)
	}

	n := findNodeView(pool.Nodes.Items, "npu-1")
	if n == nil {
		t.Fatalf("缺少 npu-1: %+v", pool.Nodes.Items)
	}
	if n.IP != "10.0.0.11" {
		t.Errorf("ip = %q", n.IP)
	}
	for _, key := range []string{"genet.io/pool-type", "genet.io/pool", "pool-hint"} {
		if n.PoolLabels[key] == "" {
			t.Errorf("pool_labels 应包含 %s: %+v", key, n.PoolLabels)
		}
	}
	if _, leaked := n.PoolLabels["kubernetes.io/os"]; leaked {
		t.Errorf("pool_labels 不应搬入无关节点标签: %+v", n.PoolLabels)
	}
	if len(n.Accelerators) != 1 {
		t.Fatalf("accelerators = %+v", n.Accelerators)
	}
	acc := n.Accelerators[0]
	// total 8, allocated 3, reserve=floor(8*0.25)=2 → idle=3, unavailable=2。
	if acc.Type != "huawei.com/Ascend910" || acc.Short != "Ascend910" || acc.Total != 8 ||
		acc.Allocated != 3 || acc.Idle != 3 || acc.Unavailable != 2 {
		t.Errorf("独占卡计数错误: %+v", acc)
	}
	if acc.CardDetailsReported {
		t.Errorf("没有逐卡归属来源时 card_details_reported 必须为 false")
	}
	if len(acc.Holders) != 1 || acc.Holders[0].Namespace != "genet-xl" || acc.Holders[0].Pod != "qwen-0" ||
		acc.Holders[0].Service != "qwen" || acc.Holders[0].Requested != 3 {
		t.Errorf("节点级持有者错误: %+v", acc.Holders)
	}

	if len(n.Hugepages) != 2 {
		t.Fatalf("hugepages = %+v", n.Hugepages)
	}
	if n.Hugepages[0].Size != "2Mi" || n.Hugepages[1].Size != "1Gi" {
		t.Errorf("大页规格应按容量升序: %+v", n.Hugepages)
	}
	hp2 := n.Hugepages[0]
	// 4Gi total − 1Gi used − floor(4Gi*0.25)=1Gi → 2Gi available。
	if hp2.Total != 4<<30 || hp2.Used != 1<<30 || hp2.Available != 2<<30 || hp2.Unit != "bytes" {
		t.Errorf("2Mi 大页水位错误: %+v", hp2)
	}
	hp1 := n.Hugepages[1]
	if hp1.Total != 16<<30 || hp1.Used != 0 || hp1.Available != 12<<30 {
		t.Errorf("1Gi 大页水位错误: %+v", hp1)
	}
	if n.NUMA.Reported || n.NUMA.Zones == nil || len(n.NUMA.Zones) != 0 {
		t.Errorf("NUMA 无数据源时应 reported=false、zones=[]（不得造 0）: %+v", n.NUMA)
	}
	if len(n.Pods) != 2 {
		t.Fatalf("节点 Pods 应排除终态 Pod，得到 %+v", n.Pods)
	}
	// 按 namespace/name 排序：argus/helper 在 genet-xl/qwen-0 之前。
	if n.Pods[0].Namespace != "argus" || n.Pods[0].Name != "helper" || n.Pods[0].Ready {
		t.Errorf("helper Pod 投影错误: %+v", n.Pods[0])
	}
	qwen := n.Pods[1]
	if qwen.Name != "qwen-0" || !qwen.Ready || qwen.Release != "qwen" || qwen.Restarts != 1 ||
		qwen.Requests["huawei.com/Ascend910"] != 3 {
		t.Errorf("qwen Pod 投影错误: %+v", qwen)
	}

	// 未就绪节点：卡不能画成空闲，全部进入不可用（已占用仍按实际 Pod 请求）。
	nr := findNodeView(pool.Nodes.Items, "npu-notready")
	if nr == nil || len(nr.Accelerators) != 1 {
		t.Fatalf("缺少 npu-notready: %+v", nr)
	}
	if nr.Accelerators[0].Allocated != 2 || nr.Accelerators[0].Idle != 0 || nr.Accelerators[0].Unavailable != 6 {
		t.Errorf("未就绪节点卡计数错误: %+v", nr.Accelerators[0])
	}

	// 无 IP / 无大页的节点不伪造。
	gpu := findNodeView(pool.Nodes.Items, "gpu-1")
	if gpu == nil || gpu.IP != "" || len(gpu.Hugepages) != 0 || gpu.NUMA.Reported {
		t.Errorf("gpu-1 缺省字段错误: %+v", gpu)
	}
	if len(gpu.Accelerators) != 1 || gpu.Accelerators[0].Total != 4 ||
		gpu.Accelerators[0].Allocated != 0 || gpu.Accelerators[0].Idle != 3 || gpu.Accelerators[0].Unavailable != 1 {
		t.Errorf("gpu-1 卡计数错误: %+v", gpu.Accelerators)
	}

	// 契约回归：JSON 字段名固定 snake_case，且不存在共享池槽位字段。
	raw, err := json.Marshal(pool.Nodes)
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	for _, want := range []string{
		`"observed_at"`, `"ip":"10.0.0.11"`, `"pool_labels"`, `"accelerators"`,
		`"idle":3`, `"allocated":3`, `"unavailable":2`, `"card_details_reported":false`,
		`"holders"`, `"hugepages"`, `"numa":{"reported":false,"zones":[]}`, `"pods"`,
	} {
		if !strings.Contains(text, want) {
			t.Errorf("pool.nodes JSON 缺少 %s: %s", want, text)
		}
	}
	for _, banned := range []string{"share_slot", "max_share", "pod_slot", "slot_count", "max_pods"} {
		if strings.Contains(text, banned) {
			t.Errorf("独占池响应不应出现共享槽位字段 %q: %s", banned, text)
		}
	}
}

// Pod 请求量整体未知时，节点卡计数与大页余量必须保持 -1（未知），绝不冒充 0。
func TestPool_NodeCardsUnknownRequests(t *testing.T) {
	ks := k8s.ObserveSnapshot{
		Available: true,
		Nodes: []k8s.NodeInfo{{
			Name: "npu-1", Ready: true, IP: "10.0.0.11",
			Labels: map[string]string{"genet.io/pool-type": "exclusive"},
			Allocatable: map[string]int64{
				"cpu": 64000, "huawei.com/Ascend910": 8, "hugepages-2Mi": 4 << 30,
			},
		}},
		// ClusterRequests=nil：全集群 Pod 请求量未知。
		Pods: []k8s.PodInfo{{
			Namespace: "genet-xl", Name: "qwen-0", NodeName: "npu-1", Phase: "Running",
			Requests: map[string]int64{"huawei.com/Ascend910": 1},
		}},
	}
	pool := BuildPool(genet.Snapshot{}, ks, 0, time.Now()).Pool
	if pool.Nodes.ObservedAt != nil {
		t.Errorf("At 为零时 observed_at 应缺省: %v", pool.Nodes.ObservedAt)
	}
	n := findNodeView(pool.Nodes.Items, "npu-1")
	if n == nil {
		t.Fatal("缺少 npu-1")
	}
	// selector 为空时仍按 genet.io/ 与 pool 关键字给出池标签。
	if n.PoolLabels["genet.io/pool-type"] != "exclusive" {
		t.Errorf("自动识别场景也应带池标签: %+v", n.PoolLabels)
	}
	if len(n.Pods) != 1 {
		t.Errorf("Pod 列表本身可用时应仍展示（不因用量未知而丢弃）: %+v", n.Pods)
	}
	if len(n.Accelerators) != 1 {
		t.Fatalf("accelerators = %+v", n.Accelerators)
	}
	acc := n.Accelerators[0]
	if acc.Total != 8 || acc.Idle != -1 || acc.Allocated != -1 || acc.Unavailable != -1 {
		t.Errorf("请求未知时卡计数应为 -1（total 仍已知）: %+v", acc)
	}
	if len(acc.Holders) != 0 {
		t.Errorf("请求量未知时不应给出持有者: %+v", acc.Holders)
	}
	if len(n.Hugepages) != 1 || n.Hugepages[0].Total != 4<<30 ||
		n.Hugepages[0].Used != -1 || n.Hugepages[0].Available != -1 {
		t.Errorf("请求未知时大页 used/available 应为 -1: %+v", n.Hugepages)
	}
	for _, r := range n.Resources {
		if r.Used != -1 || r.Available != -1 {
			t.Errorf("请求未知时资源 used/available 应为 -1: %+v", r)
		}
	}
}
