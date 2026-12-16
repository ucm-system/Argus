package genet

import "testing"

func TestParseResourceQuantityCPUAndMemory(t *testing.T) {
	cases := []struct {
		key  string
		raw  string
		want int64
		ok   bool
	}{
		{"cpu", "96", 96000, true},
		{"cpu", "500m", 500, true},
		{"cpu", "1.5", 1500, true},
		{"memory", "384Gi", 384 << 30, true},
		{"memory", "1Ti", 1 << 40, true},
		{"nvidia.com/gpu", "8", 8, true},
		{"huawei.com/Ascend910", "64", 64, true},
		{"genet.io/share-huawei.com-Ascend910", "32", 32, true},
		{"cpu", "abc", 0, false},
		{"cpu", "", 0, false},
		{"memory", "abc", 0, false},
		{"nvidia.com/gpu", "8x", 0, false},
		{"cpu", "9223372036854775807", 0, false}, // Volcano 未配置配额时的极大兜底值
	}
	for _, c := range cases {
		got, ok := ParseResourceQuantity(c.key, c.raw)
		if ok != c.ok || (ok && got != c.want) {
			t.Errorf("ParseResourceQuantity(%q, %q) = (%d, %v)，期望 (%d, %v)", c.key, c.raw, got, ok, c.want, c.ok)
		}
	}
}

func TestResourcesFromQueueIncludesAllSchedulingResources(t *testing.T) {
	q := &Queue{
		Allocated: QuantityMap{
			"cpu": "96", "memory": "384Gi",
			"huawei.com/Ascend910": "12", "nvidia.com/gpu": "2",
			"genet.io/share-huawei.com-Ascend910": "16",
		},
		Capability: QuantityMap{
			"cpu": "160", "memory": "1536Gi",
			"huawei.com/Ascend910": "64", "nvidia.com/gpu": "8",
			"genet.io/share-huawei.com-Ascend910": "32",
		},
		PhysicalCapacity: QuantityMap{
			"cpu": "160", "memory": "1536Gi",
			"huawei.com/Ascend910": "64", "nvidia.com/gpu": "8",
			"genet.io/share-huawei.com-Ascend910": "32",
		},
	}
	rs, known := ResourcesFromQueue(q)
	if !known || len(rs) != 5 {
		t.Fatalf("ResourcesFromQueue = (%+v, %v)，期望 5 项", rs, known)
	}
	wantOrder := []string{"cpu", "memory", "huawei.com/Ascend910", "nvidia.com/gpu", "genet.io/share-huawei.com-Ascend910"}
	for i, want := range wantOrder {
		if rs[i].Type != want {
			t.Fatalf("资源顺序[%d] = %q，期望 %q（CPU → 内存 → 加速卡 → 份额）", i, rs[i].Type, want)
		}
	}
	cpu := rs[0]
	if cpu.Short != "CPU" || cpu.Group != "cpu" || cpu.Unit != "millicores" || cpu.Quota != 160000 || cpu.Physical != 160000 || cpu.Allocated != 96000 {
		t.Fatalf("CPU 口径错误: %+v", cpu)
	}
	mem := rs[1]
	if mem.Short != "内存" || mem.Group != "memory" || mem.Unit != "bytes" || mem.Quota != 1536<<30 || mem.Physical != 1536<<30 || mem.Allocated != 384<<30 {
		t.Fatalf("内存口径错误: %+v", mem)
	}
	gpu := rs[3]
	if gpu.Short != "gpu" || gpu.Group != "accelerator" || gpu.Unit != "count" || gpu.Allocated != 2 {
		t.Fatalf("GPU 口径错误: %+v", gpu)
	}
	if !rs[4].IsShare || rs[4].Group != "share" {
		t.Fatalf("份额键口径错误: %+v", rs[4])
	}
}

func TestResourcesFromQueueEmptyAndInvalid(t *testing.T) {
	if rs, known := ResourcesFromQueue(nil); known || rs != nil {
		t.Fatalf("nil queue 应为 (nil,false)，得到 (%+v,%v)", rs, known)
	}
	if rs, known := ResourcesFromQueue(&Queue{Allocated: QuantityMap{"ephemeral-storage": "10Gi"}}); known || len(rs) != 0 {
		t.Fatalf("非调度资源键不应进入池资源: (%+v,%v)", rs, known)
	}
	rs, known := ResourcesFromQueue(&Queue{Allocated: QuantityMap{"cpu": "9223372036854775807", "memory": "0"}})
	if !known || len(rs) != 2 {
		t.Fatalf("仅部分非法也应保留资源键: (%+v,%v)", rs, known)
	}
	if rs[0].Allocated != -1 {
		t.Fatalf("非法极大 CPU 值应为未知 -1，得到 %d", rs[0].Allocated)
	}
	if rs[1].Allocated != 0 {
		t.Fatalf("内存 0 是已知 0，得到 %d", rs[1].Allocated)
	}
}

// 其他加速卡型号（昇腾 910C / 950 等）不需要改动枚举：资源键含 ascend/gpu/npu 就会自动进入卡片。
func TestResourcesFromQueueAutoRecognizesAcceleratorModels(t *testing.T) {
	q := &Queue{
		Allocated: QuantityMap{
			"huawei.com/Ascend910C": "3",
			"huawei.com/Ascend950":  "6",
			"nvidia.com/gpu":        "2",
		},
		PhysicalCapacity: QuantityMap{
			"huawei.com/Ascend910C": "8",
			"huawei.com/Ascend950":  "8",
			"nvidia.com/gpu":        "8",
		},
	}
	rs, known := ResourcesFromQueue(q)
	if !known || len(rs) != 3 {
		t.Fatalf("新加速卡型号应自动进入资源列表: (%+v,%v)", rs, known)
	}
	want := map[string]string{"huawei.com/Ascend910C": "Ascend910C", "huawei.com/Ascend950": "Ascend950", "nvidia.com/gpu": "gpu"}
	for _, r := range rs {
		if r.Group != "accelerator" || r.Unit != "count" || want[r.Type] != r.Short || r.IsShare {
			t.Fatalf("新加速卡归类错误: %+v", r)
		}
	}
}
