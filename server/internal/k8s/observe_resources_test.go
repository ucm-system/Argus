package k8s

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func TestNodeAndPodResourceCanonicalUnits(t *testing.T) {
	n := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: "res-node"},
		Status: corev1.NodeStatus{Allocatable: corev1.ResourceList{
			"cpu":            resource.MustParse("96"),
			"memory":         resource.MustParse("512Gi"),
			"nvidia.com/gpu": resource.MustParse("8"),
		}},
	}
	info := nodeInfo(n)
	if info.Allocatable["cpu"] != 96000 {
		t.Fatalf("CPU allocatable 应为 millicores 96000，得到 %d", info.Allocatable["cpu"])
	}
	if info.Allocatable["memory"] != 512<<30 {
		t.Fatalf("memory allocatable 应为 bytes 512Gi，得到 %d", info.Allocatable["memory"])
	}
	if info.Allocatable["nvidia.com/gpu"] != 8 {
		t.Fatalf("GPU allocatable 应为 8，得到 %d", info.Allocatable["nvidia.com/gpu"])
	}

	p := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "res-pod"},
		Spec: corev1.PodSpec{Containers: []corev1.Container{{
			Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
				"cpu":            resource.MustParse("500m"),
				"memory":         resource.MustParse("1Gi"),
				"nvidia.com/gpu": resource.MustParse("1"),
			}},
		}}},
	}
	req := podRequests(p)
	if req["cpu"] != 500 {
		t.Fatalf("CPU requests 应为 millicores 500，得到 %d", req["cpu"])
	}
	if req["memory"] != 1<<30 {
		t.Fatalf("memory requests 应为 bytes 1Gi，得到 %d", req["memory"])
	}
	if req["nvidia.com/gpu"] != 1 {
		t.Fatalf("GPU requests 应为 1，得到 %d", req["nvidia.com/gpu"])
	}
}

// 节点卡身份信息：InternalIP 优先、ExternalIP 兜底、都没有为空；大页容量进 allocatable，
// Pod 的大页 requests 也保留（用于单节点大页余量，而不是混入 CPU/内存/加速卡 resources）。
func TestNodeIPAndHugePages(t *testing.T) {
	base := func(addrs ...corev1.NodeAddress) *corev1.Node {
		return &corev1.Node{
			ObjectMeta: metav1.ObjectMeta{Name: "huge-node"},
			Status: corev1.NodeStatus{
				Addresses: addrs,
				Allocatable: corev1.ResourceList{
					"hugepages-2Mi": resource.MustParse("4Gi"),
					"hugepages-1Gi": resource.MustParse("16Gi"),
				},
			},
		}
	}
	if ip := nodeInfo(base(
		corev1.NodeAddress{Type: corev1.NodeExternalIP, Address: "203.0.113.9"},
		corev1.NodeAddress{Type: corev1.NodeInternalIP, Address: "10.0.0.11"},
	)).IP; ip != "10.0.0.11" {
		t.Fatalf("应优先取 InternalIP，得到 %q", ip)
	}
	if ip := nodeInfo(base(
		corev1.NodeAddress{Type: corev1.NodeHostName, Address: "huge-node"},
		corev1.NodeAddress{Type: corev1.NodeExternalIP, Address: "203.0.113.9"},
	)).IP; ip != "203.0.113.9" {
		t.Fatalf("没有 InternalIP 时取 ExternalIP，得到 %q", ip)
	}
	if ip := nodeInfo(base(corev1.NodeAddress{Type: corev1.NodeHostName, Address: "huge-node"})).IP; ip != "" {
		t.Fatalf("没有 IP 时不应拿 Hostname 冒充，得到 %q", ip)
	}

	info := nodeInfo(base())
	if info.Allocatable["hugepages-2Mi"] != 4<<30 || info.Allocatable["hugepages-1Gi"] != 16<<30 {
		t.Fatalf("大页 allocatable 应为 bytes: %+v", info.Allocatable)
	}
	p := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "huge-pod"},
		Spec: corev1.PodSpec{Containers: []corev1.Container{{
			Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
				"cpu":            resource.MustParse("2"),
				"hugepages-2Mi":  resource.MustParse("1Gi"),
				"hugepages-64Ki": resource.MustParse("2Mi"),
			}},
		}}},
	}
	req := podRequests(p)
	if req["hugepages-2Mi"] != 1<<30 || req["hugepages-64Ki"] != 2<<20 {
		t.Fatalf("大页 requests 应以 bytes 保留: %+v", req)
	}
	if req["cpu"] != 2000 {
		t.Fatalf("CPU requests 仍应为 millicores: %+v", req)
	}
	if !IsHugePageResourceKey("hugepages-2Mi") || IsSchedulingResourceKey("hugepages-2Mi") {
		t.Fatalf("大页键应独立识别，不并入 CPU/内存/加速卡 resources")
	}
}
