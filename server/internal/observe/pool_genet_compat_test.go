package observe

import (
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/genet"
	"github.com/ucm-system/testplane/server/internal/k8s"
)

// 最新 Genet（v3）回归：physicalCapacity.memory 是整数 GiB（"92"），不是 Quantity "92Gi"；
// CPU 是整数核、加速卡是整数张。解析后 physical 必须以 bytes 存；与 K8s 精确 allocatable
// 的对比按 GiB 粒度做容差（Genet 向下取整），不能把截断误报成 mismatch。
func TestPool_LatestGenetPhysicalUnits(t *testing.T) {
	g := fixtureGenet()
	g.Queue.Queue.PhysicalCapacity = genet.QuantityMap{
		"cpu": "168", "memory": "92", "nvidia.com/gpu": "8",
	}
	g.Queue.Queue.Allocated = genet.QuantityMap{
		"cpu": "700m", "memory": "896Mi", "nvidia.com/gpu": "4",
	}
	k := k8s.ObserveSnapshot{
		Available: true,
		Nodes: []k8s.NodeInfo{{
			Name: "worker-1", Ready: true,
			Allocatable: map[string]int64{
				"cpu":            168000,
				"memory":         (92 << 30) + (512 << 20), // 92.5Gi 精确 bytes
				"nvidia.com/gpu": 8,
			},
		}},
		ClusterRequests: map[string]int64{"cpu": 700, "memory": 896 << 20, "nvidia.com/gpu": 4},
	}
	pool := BuildPool(g, k, 0, time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)).Pool
	mem := findDevice(pool.Devices, "memory")
	if mem == nil || mem.Physical != 92<<30 {
		t.Fatalf("Genet physicalCapacity.memory=\"92\" 应解析为 92GiB bytes: %+v", mem)
	}
	if mem.Allocated != 896<<20 {
		t.Fatalf("memory allocated 896Mi 应解析为 bytes: %+v", mem)
	}
	if mem.Mismatch {
		t.Fatalf("92GiB（整数 GiB）与 K8s 92.5GiB 的向下取整差异不应报 mismatch: %+v", mem)
	}
	cpu := findDevice(pool.Devices, "cpu")
	if cpu == nil || cpu.Physical != 168000 || cpu.Mismatch {
		t.Fatalf("CPU physical 168 核应为 168000m、与 168 核一致: %+v", cpu)
	}
	gpu := findDevice(pool.Devices, "nvidia.com/gpu")
	if gpu == nil || gpu.Physical != 8 || gpu.Mismatch {
		t.Fatalf("GPU physical 8 应解析为 8 张且一致: %+v", gpu)
	}

	// 真实差异（差 ≥1GiB）仍要报 mismatch，不能一律吞掉。
	k.Nodes[0].Allocatable["memory"] = 90 << 30
	pool = BuildPool(g, k, 0, time.Now()).Pool
	mem = findDevice(pool.Devices, "memory")
	if mem == nil || !mem.Mismatch || mem.Physical != 92<<30 {
		t.Fatalf("Genet 92GiB vs K8s 90GiB 应报 mismatch 且保留 Genet 物理量: %+v", mem)
	}
}
