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
