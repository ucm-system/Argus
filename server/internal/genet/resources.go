package genet

import (
	"sort"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/api/resource"
)

// ResourceCount 是队列里一种**可参与调度**的资源（CPU、内存、加速卡、份额）的容量口径。
// 与 DeviceCount 不同：CPU 用 millicores、内存用 bytes、加速卡/份额用个数，
// 统一用 int64 保存，-1 仍表示未知（红线 #1）。
type ResourceCount struct {
	Type      string
	Short     string
	Group     string // cpu | memory | accelerator | share
	Unit      string // millicores | bytes | count
	IsShare   bool
	Quota     int64
	Physical  int64
	Allocated int64
}

func isResourceKey(k string) bool {
	return strings.EqualFold(k, "cpu") || strings.EqualFold(k, "memory") || IsAcceleratorKey(k) || IsShareKey(k)
}

// ResourceGroup 返回资源分组：CPU / 内存 / 加速卡 / 份额。
func ResourceGroup(k string) string {
	switch {
	case strings.EqualFold(k, "cpu"):
		return "cpu"
	case strings.EqualFold(k, "memory"):
		return "memory"
	case IsShareKey(k):
		return "share"
	case IsAcceleratorKey(k):
		return "accelerator"
	default:
		return "other"
	}
}

// ResourceUnit 返回资源值的规范单位。
func ResourceUnit(k string) string {
	switch ResourceGroup(k) {
	case "cpu":
		return "millicores"
	case "memory":
		return "bytes"
	default:
		return "count"
	}
}

// ResourceShort 是资源展示名：CPU / 内存 / 加速卡短名（Ascend910、GPU） / 份额短名。
func ResourceShort(k string) string {
	switch {
	case strings.EqualFold(k, "cpu"):
		return "CPU"
	case strings.EqualFold(k, "memory"):
		return "内存"
	default:
		return ShortName(k)
	}
}

const (
	maxCPUmilli    = int64(1_000_000_000) // 100 万核，超过视为 Volcano MaxFloat64 兜底值 / 非法
	maxMemoryBytes = int64(1) << 60       // 1 EiB
	maxCount       = int64(1_000_000_000)
)

// ParseResourceQuantity 把 Genet 资源表的原文转换成规范单位；非法/哨兵值返回 false（调用方落 -1）。
//   - cpu：K8s Quantity → millicores（"96" = 96 核 = 96000m）
//   - memory：K8s Quantity → bytes（"384Gi"）
//   - 加速卡/份额：个数（接受 "8" / "8.0"）
func ParseResourceQuantity(key, raw string) (int64, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, false
	}
	group := ResourceGroup(key)
	if group == "share" || group == "accelerator" {
		if n, ok := parseCount64(s); ok && n >= 0 && n <= maxCount {
			return n, true
		}
		return 0, false
	}
	q, err := resource.ParseQuantity(s)
	if err != nil {
		return 0, false
	}
	var v int64
	switch group {
	case "cpu":
		v = q.MilliValue()
		if v < 0 || v > maxCPUmilli {
			return 0, false
		}
	case "memory":
		v = q.Value()
		if v < 0 || v > maxMemoryBytes {
			return 0, false
		}
	default:
		return 0, false
	}
	return v, true
}

// ParsePhysicalResourceQuantity 解析 Genet physicalCapacity 表的值。
//
// 新版本 Genet（v3）的 physicalCapacity.memory 是「整数 GiB」而不是 K8s Quantity
// （见上游 PoolPhysicalCapacities：FormatInt(q.Value()/GiB)），例如 "92" 表示 92 GiB；
// 旧版本则可能是带单位的 Quantity（"1536Gi"）。两种都接受：无单位的内存数字按 GiB 换算为 bytes，
// 带单位/其它资源沿用 ParseResourceQuantity。CPU 的 physicalCapacity 是整数核（ParseResourceQuantity
// 已把 "168" 当 168 核 → 168000m），加速卡是整数张，行为保持不变。
func ParsePhysicalResourceQuantity(key, raw string) (int64, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, false
	}
	if ResourceGroup(key) == "memory" {
		if n, ok := parseCount64(s); ok {
			if n < 0 || n > maxMemoryBytes>>30 {
				return 0, false
			}
			return n << 30, true
		}
	}
	return ParseResourceQuantity(key, raw)
}

func parseCount64(s string) (int64, bool) {
	if n, err := strconv.ParseInt(s, 10, 64); err == nil {
		return n, true
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil && f == float64(int64(f)) {
		return int64(f), true
	}
	return 0, false
}

func parseResourceCount(m map[string]string, key string) int64 {
	if m == nil {
		return -1
	}
	raw, ok := m[key]
	if !ok {
		return -1
	}
	if v, ok := ParseResourceQuantity(key, raw); ok {
		return v
	}
	return -1
}

func resourceGroupRank(group string) int {
	switch group {
	case "cpu":
		return 0
	case "memory":
		return 1
	case "accelerator":
		return 2
	default:
		return 3
	}
}

// SortResources 固定展示顺序：CPU → 内存 → 加速卡 → 份额；同组按资源键。
func SortResources(out []ResourceCount) {
	sort.SliceStable(out, func(i, j int) bool {
		ri, rj := resourceGroupRank(out[i].Group), resourceGroupRank(out[j].Group)
		if ri != rj {
			return ri < rj
		}
		return out[i].Type < out[j].Type
	})
}

// ResourcesFromQueue 从队列的 allocated / physicalCapacity / capability 三张表里
// 汇出所有参与调度的资源（CPU、内存、GPU/NPU、份额）。第二个返回值 = 队列是否给了
// 任何可识别资源的容量口径；队列为 null / 空表返回 false。
func ResourcesFromQueue(q *Queue) ([]ResourceCount, bool) {
	if q == nil {
		return nil, false
	}
	keys := map[string]struct{}{}
	for _, m := range []map[string]string{q.Allocated, q.PhysicalCapacity, q.Capability} {
		for k := range m {
			if isResourceKey(k) {
				keys[k] = struct{}{}
			}
		}
	}
	if len(keys) == 0 {
		return nil, false
	}
	out := make([]ResourceCount, 0, len(keys))
	for k := range keys {
		group := ResourceGroup(k)
		out = append(out, ResourceCount{
			Type:      k,
			Short:     ResourceShort(k),
			Group:     group,
			Unit:      ResourceUnit(k),
			IsShare:   group == "share",
			Quota:     parseResourceCount(q.Capability, k),
			Physical:  parsePhysicalResourceCount(q.PhysicalCapacity, k),
			Allocated: parseResourceCount(q.Allocated, k),
		})
	}
	SortResources(out)
	return out, true
}

func parsePhysicalResourceCount(m map[string]string, key string) int64 {
	if m == nil {
		return -1
	}
	raw, ok := m[key]
	if !ok {
		return -1
	}
	if v, ok := ParsePhysicalResourceQuantity(key, raw); ok {
		return v
	}
	return -1
}
