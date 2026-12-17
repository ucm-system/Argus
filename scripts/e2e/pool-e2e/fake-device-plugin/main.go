// fake-device-plugin 是 Argus 多节点池 E2E 用的**假加速卡设备插件**。
//
// 它不是任何真实厂商驱动：只实现 kubelet deviceplugin/v1beta1 gRPC，向 kubelet 注册一个
// extended resource，并广告固定数量（默认 8）的健康假设备。Allocate 直接成功返回空响应
// （不挂 /dev、不注入 env），所以请求该资源的 Pod 能被真实 kubelet/调度器当作普通
// 独占设备资源完成分配 —— 用于在没有真实 NPU/GPU 的 kind 集群里验证池容量、调度占用与队列。
//
// 用法（容器内）：
//
//	fake-device-plugin --resource huawei.com/Ascend910 --device-type ascend910 --count 8
//
// 每个节点只运行一个卡型的插件（Deployment/DaemonSet 用 nodeSelector 隔离），否则多个插件
// 广告同名资源会被 kubelet 拒绝。
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	pluginapi "k8s.io/kubelet/pkg/apis/deviceplugin/v1beta1"
)

const (
	devicePluginDir = "/var/lib/kubelet/device-plugins"
	kubeletSocket   = devicePluginDir + "/kubelet.sock"
)

type fakePlugin struct {
	pluginapi.UnimplementedDevicePluginServer
	resource   string
	deviceType string
	count      int
	socket     string
}

func (p *fakePlugin) devices() []*pluginapi.Device {
	out := make([]*pluginapi.Device, 0, p.count)
	for i := 0; i < p.count; i++ {
		out = append(out, &pluginapi.Device{
			ID:     fmt.Sprintf("%s-fake-%d", p.deviceType, i),
			Health: pluginapi.Healthy,
		})
	}
	return out
}

func (p *fakePlugin) GetDevicePluginOptions(context.Context, *pluginapi.Empty) (*pluginapi.DevicePluginOptions, error) {
	return &pluginapi.DevicePluginOptions{
		PreStartRequired:                false,
		GetPreferredAllocationAvailable: true,
	}, nil
}

// ListAndWatch: 第一次立即上报全量设备，之后每 5s 重发一次（等价于设备健康无变化）。
// 健康检查失败的场景不在本假插件范围内。
func (p *fakePlugin) ListAndWatch(_ *pluginapi.Empty, stream pluginapi.DevicePlugin_ListAndWatchServer) error {
	if err := stream.Send(&pluginapi.ListAndWatchResponse{Devices: p.devices()}); err != nil {
		return err
	}
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-stream.Context().Done():
			return nil
		case <-ticker.C:
			if err := stream.Send(&pluginapi.ListAndWatchResponse{Devices: p.devices()}); err != nil {
				return err
			}
		}
	}
}

// Allocate 对每个 ContainerRequest 回一个空 ContainerAllocateResponse（无 mounts/env/annotations）。
func (p *fakePlugin) Allocate(_ context.Context, req *pluginapi.AllocateRequest) (*pluginapi.AllocateResponse, error) {
	resp := &pluginapi.AllocateResponse{
		ContainerResponses: make([]*pluginapi.ContainerAllocateResponse, 0, len(req.ContainerRequests)),
	}
	for _, cr := range req.ContainerRequests {
		log.Printf("Allocate devices=%v", cr.DevicesIDs)
		resp.ContainerResponses = append(resp.ContainerResponses, &pluginapi.ContainerAllocateResponse{})
	}
	return resp, nil
}

func (p *fakePlugin) GetPreferredAllocation(_ context.Context, req *pluginapi.PreferredAllocationRequest) (*pluginapi.PreferredAllocationResponse, error) {
	resp := &pluginapi.PreferredAllocationResponse{}
	available := map[string]bool{}
	for _, d := range p.devices() {
		available[d.ID] = true
	}
	for _, cr := range req.ContainerRequests {
		picked := make([]string, 0, len(cr.MustIncludeDeviceIDs))
		picked = append(picked, cr.MustIncludeDeviceIDs...)
		for _, id := range cr.AvailableDeviceIDs {
			if len(picked) >= int(cr.AllocationSize) {
				break
			}
			if available[id] {
				dup := false
				for _, x := range picked {
					if x == id {
						dup = true
					}
				}
				if !dup {
					picked = append(picked, id)
				}
			}
		}
		resp.ContainerResponses = append(resp.ContainerResponses, &pluginapi.ContainerPreferredAllocationResponse{
			DeviceIDs: picked,
		})
	}
	return resp, nil
}

func (p *fakePlugin) PreStartContainer(context.Context, *pluginapi.PreStartContainerRequest) (*pluginapi.PreStartContainerResponse, error) {
	return &pluginapi.PreStartContainerResponse{}, nil
}

func (p *fakePlugin) register(ctx context.Context) error {
	log.Printf("dialing kubelet socket %s", kubeletSocket)
	conn, err := grpc.DialContext(ctx, kubeletSocket,
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithBlock(),
		// 忽略 resolver 传入的 addr，固定拨 kubelet 的 unix socket（kubelet.sock）。
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", kubeletSocket)
		}),
	)
	if err != nil {
		return fmt.Errorf("dial kubelet %s: %w", kubeletSocket, err)
	}
	defer conn.Close()
	client := pluginapi.NewRegistrationClient(conn)
	log.Printf("connected to kubelet, registering %s (endpoint=%s)", p.resource, filepath.Base(p.socket))
	if _, err := client.Register(ctx, &pluginapi.RegisterRequest{
		Version:      pluginapi.Version,
		Endpoint:     filepath.Base(p.socket),
		ResourceName: p.resource,
		Options: &pluginapi.DevicePluginOptions{
			PreStartRequired:                false,
			GetPreferredAllocationAvailable: true,
		},
	}); err != nil {
		return fmt.Errorf("register %s with kubelet: %w", p.resource, err)
	}
	log.Printf("registered %s with kubelet (endpoint=%s, devices=%d)", p.resource, filepath.Base(p.socket), p.count)
	return nil
}

func (p *fakePlugin) Start() error {
	_ = os.Remove(p.socket)
	lis, err := net.Listen("unix", p.socket)
	if err != nil {
		return fmt.Errorf("listen %s: %w", p.socket, err)
	}
	log.Printf("device plugin gRPC listening on %s", p.socket)
	server := grpc.NewServer()
	pluginapi.RegisterDevicePluginServer(server, p)
	go func() {
		if err := server.Serve(lis); err != nil {
			log.Printf("grpc serve stopped: %v", err)
		}
	}()
	return nil
}

// registerWithRetry 持续重试注册（kubelet 重启/短暂不可达时插件不退出，保持 Running 便于观测）。
func (p *fakePlugin) registerWithRetry() {
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		err := p.register(ctx)
		cancel()
		if err == nil {
			return
		}
		log.Printf("registration failed (will retry in 3s): %v", err)
		time.Sleep(3 * time.Second)
	}
}

func main() {
	resource := flag.String("resource", "huawei.com/Ascend910", "extended resource name to advertise")
	deviceType := flag.String("device-type", "ascend910", "device id prefix")
	count := flag.Int("count", 8, "number of fake devices per node")
	flag.Parse()
	if *count <= 0 || *resource == "" {
		log.Fatal("--count must be > 0 and --resource must not be empty")
	}
	p := &fakePlugin{
		resource:   *resource,
		deviceType: *deviceType,
		count:      *count,
		socket:     filepath.Join(devicePluginDir, fmt.Sprintf("%s-%s.sock", *deviceType, strings.ReplaceAll(*resource, "/", "_"))),
	}
	// kubelet 重启后会重新扫描 socket 目录并再次注册；这里注册一次并保持进程常驻，
	// 若启动时 kubelet 短暂不可达则重试；运维可 rollout restart DaemonSet 重新注册。
	if err := p.Start(); err != nil {
		log.Fatalf("start fake device plugin: %v", err)
	}
	p.registerWithRetry()
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	log.Printf("fake device plugin shutting down")
}
