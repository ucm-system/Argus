// Package observe 是观测层的合并与诊断（观测功能工作包 B3）：
// Genet 快照 + K8s 快照 → 池视图 / PodGroup 视图 / 服务视图 / 阻塞面板。
//
// 纯计算：本包不发 HTTP——数据经 Composer 注入的两个快照出口
// （genet.Snapshooter / k8s.Observer）取得；单测直接喂构造好的快照。
// 响应结构即 openapi 契约（观测指南 §4，字段名逐字 snake_case）。
//
// 红线（§6）：降级互不连坐——Genet 不可用但 K8s 可用时，配额/服务清单不可用，
// 阻塞原因照常给；两列数字**不得**互相顶替；未知一律 -1，绝不冒充 0。
package observe

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/ucm-system/testplane/server/internal/genet"
	"github.com/ucm-system/testplane/server/internal/k8s"
	klabels "k8s.io/apimachinery/pkg/labels"
)

// ErrNotFound 表示观测层确认对象不存在（genet 可用且返回 404、且没有失败记录）。
var ErrNotFound = errors.New("observe: 对象不存在")

// 双源各自的取值来源标签（openapi DeviceSources）。
const (
	SourceGenetQueue  = "genet_queue"
	SourceK8sAlloc    = "k8s_node_allocatable"
	SourceK8sMinusReq = "k8s_node_allocatable_minus_requests"
	SourceK8sRequests = "k8s_node_requests"
	SourceUnknown     = "unknown"
)

// SourceState 是观测双源之一的对外状态（与 genet.SourceState 同形，避免上层
// 直接依赖 genet 的内部结构）。
type SourceState struct {
	Available bool    `json:"available"`
	Detail    *string `json:"detail"`
	Stale     bool    `json:"stale"`
}

// Sources 是响应的公共头：两个源各自的可用性。
type Sources struct {
	Genet SourceState `json:"genet"`
	K8s   SourceState `json:"k8s"`
}

// genetSourceOf 把 genet 快照的状态投影成对外 SourceState。
func genetSourceOf(g genet.Snapshot) SourceState {
	return SourceState{Available: g.Genet.Available, Detail: g.Genet.Detail, Stale: g.Genet.Stale}
}

// k8sSourceOf 把 k8s 快照的状态投影成对外 SourceState。
func k8sSourceOf(s k8s.ObserveSnapshot) SourceState {
	return SourceState{Available: s.Available, Detail: s.Detail, Stale: s.Stale}
}

// ---- 池视图（§4.1）----------------------------------------------------------

type PoolResponse struct {
	GeneratedAt time.Time `json:"generated_at"`
	Sources     Sources   `json:"sources"`
	Pool        Pool      `json:"pool"`
}

type Pool struct {
	Type             string            `json:"type"`
	Queue            string            `json:"queue"`
	QueueState       string            `json:"queue_state"`
	Enabled          bool              `json:"enabled"`
	Scheduler        string            `json:"scheduler"`
	MetricsAvailable bool              `json:"metrics_available"`
	Overused         bool              `json:"overused"`
	QueuePresent     bool              `json:"queue_present"`
	Nodes            PoolNodes         `json:"nodes"`
	Devices          []DeviceView      `json:"devices"`
	DevicesKnown     bool              `json:"devices_known"`
	Workloads        Workloads         `json:"workloads"`
	Allocated        map[string]string `json:"allocated"`
}

type PoolNodes struct {
	Total    int    `json:"total"`
	Ready    int    `json:"ready"`
	Selector string `json:"selector"`
	// SelectorWarning 在未配置池节点 selector（按"带加速卡的节点"自动识别）时给出提示，
	// 已配置则为空。自动识别没有"池"的概念：集群里其它业务、其它卡型的节点一样会被算进来，
	// 物理量与可调度余量随之偏大（现网踩过：8 卡的池显示成 48，还多出一种 GPU）。
	SelectorWarning string   `json:"selector_warning,omitempty"`
	Names           []string `json:"names"` // 最多 10 个（自证 selector 是否圈对了节点）
	// ObservedAt 是节点数据所属 K8s 快照的采集时间（ks.At）。K8s 不可用时缺省；
	// 前端据它展示「节点快照更新于」并配合 sources.k8s.stale 提示非实时。
	ObservedAt *time.Time `json:"observed_at,omitempty"`
	// Items 是每个池节点的分资源水位（CPU/内存/加速卡）；判断单节点能否放下部署
	// 时只看这里的同一行，不能把集群总量当成单节点余量。
	Items []NodeResourceView `json:"items,omitempty"`
}

// NodeResourceView 是一个池节点上各类可调度资源的独立水位与节点卡展示数据。
// 数据源：K8s Node（identity/IP/labels/resources/hugepages）+ K8s Pod（requests/owners/pods），
// 快照时间见 PoolNodes.ObservedAt；NUMA 目前没有采集源，恒为 reported=false（不造 0）。
type NodeResourceView struct {
	Name         string                `json:"name"`
	Ready        bool                  `json:"ready"`
	IP           string                `json:"ip,omitempty"`
	PoolLabels   map[string]string     `json:"pool_labels,omitempty"`
	Taints       []string              `json:"taints,omitempty"`
	Resources    []NodeResourceValue   `json:"resources"`
	Accelerators []NodeAcceleratorView `json:"accelerators"`
	Hugepages    []NodeHugePageView    `json:"hugepages"`
	NUMA         NodeNumaView          `json:"numa"`
	Pods         []NodePodView         `json:"pods,omitempty"`
}

// NodeResourceValue 是某节点上一类资源的物理量、已请求量与单节点可用量。
// 数值单位跟 DeviceView 一致：CPU=millicores、内存=bytes、加速卡=count；-1 = 未知。
type NodeResourceValue struct {
	Type      string `json:"type"`
	Group     string `json:"group,omitempty"`
	Unit      string `json:"unit,omitempty"`
	Total     int64  `json:"total"`
	Used      int64  `json:"used"`
	Available int64  `json:"available"`
}

// NodeAcceleratorView 是独占池语义下单个节点上一种加速卡的水位与归属。
// 整卡分配、不共享：total/idle/allocated/unavailable 都是「卡数」，不是 Pod 槽位。
// 逐卡→Pod 归属依赖设备插件或 node agent 上报；当前 K8s 口径拿不到，
// CardDetailsReported 恒为 false（前端必须标注「卡级明细待上报」）；Holders 是
// 节点级持有者（按该节点上仍占资源的 Pod requests 汇总），不是逐卡映射。
type NodeAcceleratorView struct {
	Type                string                  `json:"type"`
	Short               string                  `json:"short"`
	Total               int64                   `json:"total"`
	Idle                int64                   `json:"idle"`
	Allocated           int64                   `json:"allocated"`
	Unavailable         int64                   `json:"unavailable"`
	CardDetailsReported bool                    `json:"card_details_reported"`
	Holders             []NodeAcceleratorHolder `json:"holders,omitempty"`
}

// NodeAcceleratorHolder 是该节点上一张/多张加速卡的持有 Pod（按 requests 请求卡数汇总）。
type NodeAcceleratorHolder struct {
	Namespace string `json:"namespace"`
	Pod       string `json:"pod"`
	Service   string `json:"service,omitempty"` // Pod 的 release 标签（Genet 服务名），没有则缺省
	Requested int64  `json:"requested"`         // 该 Pod 为这类加速卡请求的卡数
}

// NodeHugePageView 是节点上一种大页规格的水位（单位 bytes）。只列节点上报了容量的规格；
// used/available 为 -1 表示 Pod 请求量未知（不冒充 0）。
type NodeHugePageView struct {
	Size      string `json:"size"` // 64Ki / 2Mi / 32Mi / 1Gi / 其它节点上报规格
	Total     int64  `json:"total"`
	Used      int64  `json:"used"`
	Available int64  `json:"available"`
	Unit      string `json:"unit"`
}

// NodeNumaView 是节点 NUMA 余量。Argus 当前没有 NUMA 采集源：Reported=false、Zones 为空数组，
// 前端明确展示「NUMA 余量待上报」，不得渲染成 0。后续接入 node agent 时按 zone 填 resources。
type NodeNumaView struct {
	Reported bool               `json:"reported"`
	Zones    []NodeNumaZoneView `json:"zones"`
}

// NodeNumaZoneView 是一个 NUMA zone 的分资源余量（结构预留，当前无数据源）。
type NodeNumaZoneView struct {
	Name      string              `json:"name"`
	Resources []NodeResourceValue `json:"resources"`
}

// NodePodView 是节点详情里展示的该节点非终态 Pod（K8s Pod 快照投影）。
type NodePodView struct {
	Namespace     string           `json:"namespace"`
	Name          string           `json:"name"`
	Phase         string           `json:"phase"`
	Ready         bool             `json:"ready"`
	Release       string           `json:"release,omitempty"` // app.kubernetes.io/instance / release 标签
	Restarts      int32            `json:"restarts"`
	WaitingReason string           `json:"waiting_reason,omitempty"`
	Requests      map[string]int64 `json:"requests,omitempty"`
}

// PoolSelectorAutoDetectWarning 是未配置 AG_K8S_POOL_NODE_SELECTOR 时 PoolNodes.selector_warning
// 的文案（issue #247：带上自动识别到的节点数——让"池被放大了多少"一眼可见，提示可行动）。
func PoolSelectorAutoDetectWarning(totalNodes int) string {
	return fmt.Sprintf("未配置池节点 selector（AG_K8S_POOL_NODE_SELECTOR）：已按「带加速卡的节点」自动识别 %d 台节点，"+
		"集群里其它业务或其它卡型的节点也被算进池，物理量与可调度余量可能偏高；若只需统计某个 Genet 池，"+
		"请显式配置池节点的 labelSelector（observe.k8s.poolNodeSelector）", totalNodes)
}

type DeviceView struct {
	Type        string        `json:"type"`
	Short       string        `json:"short"`
	Group       string        `json:"group,omitempty"` // cpu | memory | accelerator | share
	Unit        string        `json:"unit,omitempty"`  // millicores | bytes | count
	IsShare     bool          `json:"is_share"`
	Quota       int           `json:"quota"`       // -1 = 未知
	Physical    int           `json:"physical"`    // -1 = 未知
	Allocated   int           `json:"allocated"`   // -1 = 未知
	Schedulable int           `json:"schedulable"` // -1 = 未知 / 池里没有该键
	Overused    bool          `json:"overused"`
	Mismatch    bool          `json:"mismatch"`
	Sources     DeviceSources `json:"sources"`
}

type DeviceSources struct {
	Physical    string `json:"physical"`
	Quota       string `json:"quota"`
	Allocated   string `json:"allocated"`
	Schedulable string `json:"schedulable"`
}

type Workloads struct {
	Genet GenetWorkloadCounts `json:"genet"`
	K8s   K8sWorkloadCounts   `json:"k8s"`
}

// GenetWorkloadCounts 是队列整体口径（queue.*，§2.7 两个口径不得合并）。
type GenetWorkloadCounts struct {
	Running   int `json:"running"`
	Pending   int `json:"pending"`
	Inqueue   int `json:"inqueue"`
	Unknown   int `json:"unknown"`
	Completed int `json:"completed"`
}

// K8sWorkloadCounts 是本池 PodGroup 口径（按池队列过滤；池队列未知时全 -1）。
type K8sWorkloadCounts struct {
	Running int `json:"running"`
	Pending int `json:"pending"`
	Inqueue int `json:"inqueue"`
	Unknown int `json:"unknown"`
}

// ---- PodGroup / 服务 / 阻塞的公共结构（§4.2–4.5）------------------------------

type PGSummary struct {
	Running int `json:"running"`
	Inqueue int `json:"inqueue"`
	Pending int `json:"pending"`
	Unknown int `json:"unknown"`
}

type ConditionView struct {
	Type               string  `json:"type"`
	Status             string  `json:"status"`
	Reason             string  `json:"reason"`
	Message            string  `json:"message"`
	LastTransitionTime *string `json:"last_transition_time,omitempty"`
}

// Blocked 是诊断结论（§3.3 证据链对外统一结构）。
type Blocked struct {
	Layer       string     `json:"layer"`
	Kind        string     `json:"kind"`
	Reason      string     `json:"reason"`
	Source      string     `json:"source"`
	Since       *string    `json:"since,omitempty"`
	Hint        string     `json:"hint"`
	Evidence    []Evidence `json:"evidence"`
	Attribution string     `json:"attribution"`
}

// Evidence 是一条证据原文（source + at + text；原文透传，不翻译）。
type Evidence struct {
	Source string  `json:"source"`
	At     *string `json:"at"`
	Text   string  `json:"text"`
}

// 诊断 layer / kind / source / attribution 枚举（§3.3 逐字）。
const (
	LayerGenetDisabled = "genet_disabled"
	LayerGenetPool     = "genet_pool"
	LayerGenetRelease  = "genet_release"
	LayerVolcanoQueue  = "volcano_queue"
	LayerNodeResource  = "node_resource"
	LayerPod           = "pod"
	LayerUnknown       = "unknown"
)

const (
	KindVolcanoDisabled         = "volcano_disabled"
	KindInstallFailed           = "install_failed"
	KindReleaseFailed           = "release_failed"
	KindEndpointBlocked         = "endpoint_blocked"
	KindEndpointNotReady        = "endpoint_not_ready"
	KindImagePull               = "image_pull"
	KindMountFailed             = "mount_failed"
	KindCrashLoop               = "crash_loop"
	KindInsufficientDevice      = "insufficient_device"
	KindInsufficientCPUMem      = "insufficient_cpu_mem"
	KindTaintOrAffinity         = "taint_or_affinity"
	KindQueueClosed             = "queue_closed"
	KindQueueCapabilityExceeded = "queue_capability_exceeded"
	KindQueueNotFound           = "queue_not_found"
	KindPoolEmpty               = "pool_empty"
	KindUnclassified            = "unclassified"
)

// 证据 source（§3.3 枚举 + "pod"：容器 waiting 状态不是事件，但也是 K8s 一手事实；
// 单列出来比谎称 k8s_event 诚实）。
const (
	EvK8sEvent              = "k8s_event"
	EvPod                   = "pod"
	EvPodgroup              = "podgroup"
	EvGenetPodgroup         = "genet_podgroup"
	EvGenetRelease          = "genet_release"
	EvGenetOperationHistory = "genet_operation_history"
	EvGenetQueue            = "genet_queue"
)

// attribution 枚举：关联不精确必须如实标注（红线 #10）。
const (
	AttrRelease       = "release"
	AttrPodgroup      = "podgroup"
	AttrNamespaceOnly = "namespace_only"
	AttrNone          = "none"
)

// blockedLayerRank 是 /blocked 的排序键（§4.5：layer 顺序，同层保持原序）。
func blockedLayerRank(layer string) int {
	switch layer {
	case LayerGenetDisabled:
		return 0
	case LayerGenetPool:
		return 1
	case LayerGenetRelease:
		return 2
	case LayerVolcanoQueue:
		return 3
	case LayerNodeResource:
		return 4
	case LayerPod:
		return 5
	default:
		return 6
	}
}

// ---- Composer ----------------------------------------------------------------

// GenetSnapshooter 是 Genet 快照出口（实现：*genet.Snapshooter）。
type GenetSnapshooter interface {
	Snapshot(ctx context.Context) genet.Snapshot
}

// K8sSnapshooter 是 K8s 快照出口（实现：*k8s.Observer）。
type K8sSnapshooter interface {
	ObserveSnapshot(ctx context.Context) k8s.ObserveSnapshot
}

// GenetDirect 是服务详情需要的直连出口（不走 20s 快照缓存）。
type GenetDirect interface {
	Release(ctx context.Context, name string) (*genet.Release, error)
	FailedOperationMessage(ctx context.Context, release string) (string, error)
}

// Options 是 Composer 参数。
type Options struct {
	// ReserveRatio 是可调度余量的预留比例（0~0.5，配置层已校验）。
	ReserveRatio float64
	// TaskByRelease 按 release 名反查平台任务（owned_by=argus 判定用）；
	// 反查不到就 external，不要瞎猜（§4.3）。nil = 全部 external。
	TaskByRelease func(ctx context.Context, release string) (string, bool)
	// Now 是时钟（测试注入用）。
	Now func() time.Time
	// BlockedLimit 是 /blocked 的默认返回条数（§4.5 默认 50）。
	BlockedLimit int
}

// Composer 装配两个快照出口并产出四类视图。任一出口为 nil = 该源降级 disabled。
type Composer struct {
	genet  GenetSnapshooter
	k8s    K8sSnapshooter
	direct GenetDirect
	opt    Options
}

func NewComposer(g GenetSnapshooter, k K8sSnapshooter, d GenetDirect, o Options) *Composer {
	if o.Now == nil {
		o.Now = func() time.Time { return time.Now().UTC() }
	}
	if o.BlockedLimit <= 0 {
		o.BlockedLimit = 50
	}
	return &Composer{genet: g, k8s: k, direct: d, opt: o}
}

// genetSnap 取 Genet 快照（未接线 → disabled 快照）。
func (c *Composer) genetSnap(ctx context.Context) genet.Snapshot {
	if c == nil || c.genet == nil {
		var s genet.Snapshot
		s.PodGroups = []genet.PodGroupSummary{}
		s.Releases = []genet.Release{}
		return s
	}
	return c.genet.Snapshot(ctx)
}

// k8sSnap 取 K8s 快照（未接线 → disabled 快照）。
func (c *Composer) k8sSnap(ctx context.Context) k8s.ObserveSnapshot {
	if c == nil || c.k8s == nil {
		return k8s.NewObserver(nil, nil, k8s.ObserveOptions{Enabled: false}).ObserveSnapshot(ctx)
	}
	return c.k8s.ObserveSnapshot(ctx)
}

func (c *Composer) now() time.Time {
	if c == nil || c.opt.Now == nil {
		return time.Now().UTC()
	}
	return c.opt.Now().UTC()
}

// Pool 实现 GET /api/v1/pool 的数据装配。
func (c *Composer) Pool(ctx context.Context) PoolResponse {
	g := c.genetSnap(ctx)
	k := c.k8sSnap(ctx)
	return BuildPool(g, k, c.opt.ReserveRatio, c.now())
}

// PodGroups 实现 GET /api/v1/podgroups。
func (c *Composer) PodGroups(ctx context.Context) PodGroupsResponse {
	g := c.genetSnap(ctx)
	k := c.k8sSnap(ctx)
	return BuildPodGroups(g, k, c.now())
}

// Services 实现 GET /api/v1/services。
func (c *Composer) Services(ctx context.Context) ServicesResponse {
	g := c.genetSnap(ctx)
	k := c.k8sSnap(ctx)
	return BuildServices(g, k, c.opt.TaskByRelease, c.now())
}

// Service 实现 GET /api/v1/services/{release}（对象不存在 → ErrNotFound）。
func (c *Composer) Service(ctx context.Context, name string) (ServiceDetail, error) {
	g := c.genetSnap(ctx)
	k := c.k8sSnap(ctx)
	return c.buildServiceDetail(ctx, g, k, name)
}

// Blocked 实现 GET /api/v1/blocked。
func (c *Composer) Blocked(ctx context.Context, limit int) BlockedResponse {
	g := c.genetSnap(ctx)
	k := c.k8sSnap(ctx)
	return BuildBlocked(g, k, c.opt.TaskByRelease, limit, c.now())
}

// ---- 池视图构建（§3.3 池视图规则）----------------------------------------------

// BuildPool 纯计算：Genet 设备口径起始，与 K8s 逐键对齐。
func BuildPool(g genet.Snapshot, ks k8s.ObserveSnapshot, reserve float64, now time.Time) PoolResponse {
	pool := Pool{
		Nodes:     PoolNodes{Names: []string{}},
		Devices:   []DeviceView{},
		Allocated: map[string]string{},
		Workloads: Workloads{
			Genet: GenetWorkloadCounts{Running: -1, Pending: -1, Inqueue: -1, Unknown: -1, Completed: -1},
			K8s:   K8sWorkloadCounts{Running: -1, Pending: -1, Inqueue: -1, Unknown: -1},
		},
	}
	resp := PoolResponse{GeneratedAt: now.UTC(), Pool: pool}
	resp.Sources = Sources{Genet: genetSourceOf(g), K8s: k8sSourceOf(ks)}

	// 节点（K8s 池口径；观测层已按 selector / 自动识别过滤）。
	pool.Nodes.Total = len(ks.Nodes)
	pool.Nodes.Selector = ks.Selector
	// 自动识别（selector 为空）不是错误，但必须让人看见它在生效：否则"池"悄悄等于全集群加速卡节点。
	if ks.Selector == "" && ks.Available {
		pool.Nodes.SelectorWarning = PoolSelectorAutoDetectWarning(len(ks.Nodes))
	}
	pool.Nodes.Names = make([]string, 0, min(10, len(ks.Nodes)))
	for i := range ks.Nodes {
		if ks.Nodes[i].Ready {
			pool.Nodes.Ready++
		}
		if len(pool.Nodes.Names) < 10 {
			pool.Nodes.Names = append(pool.Nodes.Names, ks.Nodes[i].Name)
		}
	}
	pool.Nodes.Names = append([]string{}, pool.Nodes.Names...)
	pool.Nodes.Items = buildNodeResourceViews(ks, reserve)
	if !ks.At.IsZero() {
		at := ks.At.UTC()
		pool.Nodes.ObservedAt = &at
	}

	// K8s 侧每个键的物理总量与"是否有节点带该键"。
	k8sPhysical := map[string]int64{}
	k8sHasKey := map[string]bool{}
	for i := range ks.Nodes {
		for key, v := range ks.Nodes[i].Allocatable {
			if !k8s.IsSchedulingResourceKey(key) || k8s.IsShareResourceKey(key) {
				continue
			}
			k8sPhysical[key] += v
			if v > 0 {
				k8sHasKey[key] = true
			}
		}
	}

	overused := false
	if q := g.Queue; q != nil && q.Queue != nil {
		pool.Type = q.PoolType
		if pool.Queue == "" {
			pool.Queue = q.Queue.Name
		}
		pool.QueueState = q.Queue.State
		pool.Overused = q.Queue.Overused != nil && *q.Queue.Overused
		overused = pool.Overused
		pool.QueuePresent = true
	}
	if q := g.Queue; q != nil {
		pool.Queue = firstNonEmpty(pool.Queue, q.QueueName)
		pool.Type = firstNonEmpty(pool.Type, q.PoolType)
		pool.Scheduler = q.SchedulerName
		pool.Enabled = q.Enabled != nil && *q.Enabled
		pool.MetricsAvailable = q.MetricsAvailable != nil && *q.MetricsAvailable
	}

	// devices：现在承载队列里所有可调度资源（CPU / 内存 / GPU / NPU / 份额）。
	// Genet 起始，K8s 对齐（§3.3）；值的规范单位由 unit 标注（CPU millicores、内存 bytes、其余 count）。
	genetResources, genetKnown := genet.ResourcesFromQueue(queueOf(g))
	seen := map[string]int{}
	for _, d := range genetResources {
		dv := DeviceView{
			Type: d.Type, Short: d.Short, Group: d.Group, Unit: d.Unit, IsShare: d.IsShare,
			Quota: int(d.Quota), Physical: int(d.Physical), Allocated: int(d.Allocated),
			Overused: overused,
			Sources: DeviceSources{
				Physical:  sourceOrUnknown(d.Physical >= 0, SourceGenetQueue),
				Quota:     sourceOrUnknown(d.Quota >= 0, SourceGenetQueue),
				Allocated: sourceOrUnknown(d.Allocated >= 0, SourceGenetQueue),
			},
		}
		if dv.Sources.Physical == SourceGenetQueue && k8sHasKey[d.Type] {
			// 两边都有物理口径：不等 → mismatch，两个数都保留（§3.3 / 验收 7.2-6）。
			if !physicalCountsAgree(d.Type, int64(d.Physical), k8sPhysical[d.Type]) {
				dv.Mismatch = true
			}
		}
		if dv.Sources.Physical == SourceUnknown && k8sHasKey[d.Type] {
			// Genet 没给 physical（池空 omitempty，红线 #3）→ 用 K8s 填充并标注来源。
			dv.Physical = int(k8sPhysical[d.Type])
			dv.Sources.Physical = SourceK8sAlloc
		}
		if dv.Sources.Allocated == SourceUnknown && k8sHasKey[d.Type] && ks.ClusterRequests != nil {
			// Genet 的 allocated 表只列**已占用**的键（Volcano CRD 原样透传），池空闲时
			// 加速卡键整个缺席——缺键在这里是 0 不是未知（issue #241：同瓦片上物理/
			// 配额/可调度全已知、唯独已分配未知，且可调度恰由 K8s requests 推得）。
			// 与上面 Physical 的回退对称：用 K8s Σ requests 填充并标注来源；
			// 整张 allocated 表缺失 / queue 为 null 仍是 -1（Genet 降级 ≠ 0，红线 #1）。
			dv.Allocated = int(ks.ClusterRequests[d.Type])
			dv.Sources.Allocated = SourceK8sRequests
		}
		if !d.IsShare {
			fillSchedulable(&dv, k8sPhysical, k8sHasKey, ks.ClusterRequests, reserve)
		} else {
			// 份额键是 Genet 的虚拟资源，K8s 侧没有对应 allocatable——不适用。
			dv.Schedulable = -1
			dv.Sources.Schedulable = SourceUnknown
		}
		seen[d.Type] = len(pool.Devices)
		pool.Devices = append(pool.Devices, dv)
	}

	// K8s 独有的加速卡键也要补进 devices（否则会漏掉 nvidia.com/gpu，§3.3）。
	// 现在同样补 CPU / 内存：Genet 不可用时集群侧依然能给出本池资源水位。
	for _, key := range sortedKeys(k8sHasKey) {
		if _, ok := seen[key]; ok {
			continue
		}
		group := genet.ResourceGroup(key)
		unit := genet.ResourceUnit(key)
		dv := DeviceView{
			Type: key, Short: genet.ResourceShort(key), Group: group, Unit: unit, IsShare: false,
			Quota: -1, Physical: -1, Allocated: -1,
			Sources: DeviceSources{
				Physical:  SourceUnknown,
				Quota:     SourceUnknown,
				Allocated: SourceUnknown,
			},
		}
		fillSchedulable(&dv, k8sPhysical, k8sHasKey, ks.ClusterRequests, reserve)
		// K8s 独有键：物理来自 K8s。
		dv.Physical = int(k8sPhysical[key])
		dv.Sources.Physical = SourceK8sAlloc
		if ks.ClusterRequests != nil {
			dv.Allocated = int(ks.ClusterRequests[key])
			dv.Sources.Allocated = SourceK8sRequests
		}
		pool.Devices = append(pool.Devices, dv)
	}
	sortDeviceViews(pool.Devices)
	pool.DevicesKnown = len(pool.Devices) > 0 || genetKnown

	// workloads：两个口径分开（§2.7 红线 #5/#6）。
	if q := g.Queue; q != nil && q.Queue != nil {
		pool.Workloads.Genet = GenetWorkloadCounts{
			Running: int(q.Queue.Running), Pending: int(q.Queue.Pending),
			Inqueue: int(q.Queue.Inqueue), Unknown: int(q.Queue.Unknown),
			Completed: int(q.Queue.Completed),
		}
	}
	if poolQueue := poolQueueName(g); poolQueue != "" {
		kc := K8sWorkloadCounts{}
		for i := range ks.PodGroups {
			pg := ks.PodGroups[i]
			if pg.Queue == "" || pg.Queue != poolQueue {
				continue // 红线 #6：不按池队列过滤会把集群其它业务算进池负载
			}
			switch pg.Phase {
			case "Running":
				kc.Running++
			case "Inqueue":
				kc.Inqueue++
			case "Pending":
				kc.Pending++
			default:
				kc.Unknown++
			}
		}
		pool.Workloads.K8s = kc
	}

	// allocated 展示（cpu/memory 等非加速卡键，原文透传）。
	if q := g.Queue; q != nil && q.Queue != nil {
		for k, v := range q.Queue.Allocated {
			if !genet.IsAcceleratorKey(k) {
				pool.Allocated[k] = v
			}
		}
	}

	resp.Pool = pool
	return resp
}

// buildNodeResourceViews 计算每个节点的分资源水位与节点卡数据：
//   - Total = 节点 allocatable；
//   - Used  = 已调度到该节点、仍占资源的 Pod requests 之和（终态 Pod 不计）；
//   - Available = max(0, Total − Used − floor(Total×reserve))；
//   - 加速卡按独占池语义另给 idle/allocated/unavailable（整卡计数，不含任何共享槽位）；
//   - 大页只列节点上报的规格；NUMA 无采集源，恒 reported=false。
//
// 关键：这里按 node 单独计算，绝不把集群总可用量摊到每个节点。这样即使
// Σ 可用量足够，也能一眼看到「没有任何一个节点同时有足够 CPU + 内存 + 卡」。
// Pod 列表整体采集失败（ClusterRequests=nil）时 Used/Available 与卡计数保持 -1，不伪装 0。
func buildNodeResourceViews(ks k8s.ObserveSnapshot, reserve float64) []NodeResourceView {
	if len(ks.Nodes) == 0 {
		return nil
	}
	requestsKnown := ks.ClusterRequests != nil
	usedByNode := map[string]map[string]int64{}
	holdersByNode := map[string]map[string][]NodeAcceleratorHolder{}
	podsByNode := map[string][]k8s.PodInfo{}
	for i := range ks.Pods {
		p := ks.Pods[i]
		if p.NodeName == "" || p.Phase == "Succeeded" || p.Phase == "Failed" {
			continue
		}
		podsByNode[p.NodeName] = append(podsByNode[p.NodeName], p)
		if !requestsKnown {
			continue
		}
		for key, value := range p.Requests {
			if value <= 0 || k8s.IsShareResourceKey(key) {
				continue
			}
			if !k8s.IsSchedulingResourceKey(key) && !k8s.IsHugePageResourceKey(key) {
				continue
			}
			if usedByNode[p.NodeName] == nil {
				usedByNode[p.NodeName] = map[string]int64{}
			}
			usedByNode[p.NodeName][key] += value
			if k8s.IsAcceleratorResourceKey(key) {
				if holdersByNode[p.NodeName] == nil {
					holdersByNode[p.NodeName] = map[string][]NodeAcceleratorHolder{}
				}
				holdersByNode[p.NodeName][key] = append(holdersByNode[p.NodeName][key], NodeAcceleratorHolder{
					Namespace: p.Namespace,
					Pod:       p.Name,
					Service:   p.Release,
					Requested: value,
				})
			}
		}
	}
	items := make([]NodeResourceView, 0, len(ks.Nodes))
	for i := range ks.Nodes {
		node := ks.Nodes[i]
		view := NodeResourceView{
			Name:         node.Name,
			Ready:        node.Ready,
			IP:           node.IP,
			PoolLabels:   poolLabelsOf(node.Labels, ks.Selector),
			Taints:       append([]string{}, node.Taints...),
			Resources:    []NodeResourceValue{},
			Accelerators: []NodeAcceleratorView{},
			Hugepages:    []NodeHugePageView{},
			// Argus 当前没有 NUMA 采集源：明确 unknown，绝不渲染成 0。
			NUMA: NodeNumaView{Reported: false, Zones: []NodeNumaZoneView{}},
		}
		keys := make([]string, 0, len(node.Allocatable))
		for key, value := range node.Allocatable {
			if value > 0 && k8s.IsSchedulingResourceKey(key) && !k8s.IsShareResourceKey(key) {
				keys = append(keys, key)
			}
		}
		sort.SliceStable(keys, func(i, j int) bool {
			ri, rj := nodeResourceGroupRank(genet.ResourceGroup(keys[i])), nodeResourceGroupRank(genet.ResourceGroup(keys[j]))
			if ri != rj {
				return ri < rj
			}
			return keys[i] < keys[j]
		})
		for _, key := range keys {
			total := node.Allocatable[key]
			used, available := int64(-1), int64(-1)
			if requestsKnown {
				used = 0
				if m := usedByNode[node.Name]; m != nil {
					used = m[key]
				}
				available = availableAfterReserve(total, used, reserve)
			}
			view.Resources = append(view.Resources, NodeResourceValue{
				Type: key, Group: genet.ResourceGroup(key), Unit: genet.ResourceUnit(key),
				Total: total, Used: used, Available: available,
			})
			if !k8s.IsAcceleratorResourceKey(key) {
				continue
			}
			acc := NodeAcceleratorView{
				Type: key, Short: genet.ResourceShort(key), Total: total,
				Idle: -1, Allocated: -1, Unavailable: -1,
				// 逐卡→Pod 归属不在 K8s Node/DevicePlugin 的标准信息里；要等 node agent 或
				// 设备插件上报真实卡位映射后才能置 true（当前不编造）。
				CardDetailsReported: false,
			}
			if requestsKnown {
				allocated := used
				if allocated < 0 {
					allocated = 0
				}
				if allocated > total {
					allocated = total
				}
				idle := available
				if !node.Ready {
					// 未就绪节点上的卡不可用：不能画成空闲。
					idle = 0
				}
				if maxIdle := total - allocated; idle > maxIdle {
					idle = maxIdle
				}
				if idle < 0 {
					idle = 0
				}
				acc.Idle = idle
				acc.Allocated = allocated
				acc.Unavailable = total - allocated - idle
				if acc.Unavailable < 0 {
					acc.Unavailable = 0
				}
				if m := holdersByNode[node.Name]; m != nil {
					acc.Holders = sortedAcceleratorHolders(m[key])
				}
			}
			view.Accelerators = append(view.Accelerators, acc)
		}

		// 大页：K8s Node allocatable 的 hugepages-* 键，单位 bytes；只列节点上报的规格。
		hpKeys := make([]string, 0)
		for key, value := range node.Allocatable {
			if value > 0 && k8s.IsHugePageResourceKey(key) {
				hpKeys = append(hpKeys, key)
			}
		}
		sort.SliceStable(hpKeys, func(i, j int) bool {
			si, sj := hugePageSize(hpKeys[i]), hugePageSize(hpKeys[j])
			ri, rj := hugePageRank(si), hugePageRank(sj)
			if ri != rj {
				return ri < rj
			}
			if node.Allocatable[hpKeys[i]] != node.Allocatable[hpKeys[j]] {
				return node.Allocatable[hpKeys[i]] < node.Allocatable[hpKeys[j]]
			}
			return si < sj
		})
		for _, key := range hpKeys {
			total := node.Allocatable[key]
			used, available := int64(-1), int64(-1)
			if requestsKnown {
				used = 0
				if m := usedByNode[node.Name]; m != nil {
					used = m[key]
				}
				available = availableAfterReserve(total, used, reserve)
			}
			view.Hugepages = append(view.Hugepages, NodeHugePageView{
				Size: hugePageSize(key), Total: total, Used: used, Available: available, Unit: "bytes",
			})
		}

		if pods := podsByNode[node.Name]; len(pods) > 0 {
			view.Pods = buildNodePods(pods)
		}
		items = append(items, view)
	}
	return items
}

func availableAfterReserve(total, used int64, reserve float64) int64 {
	available := total - used - int64(float64(total)*reserve)
	if available < 0 {
		return 0
	}
	return available
}

// hugePageSize / hugePageRank 用于大页规格的展示与排序。
func hugePageSize(key string) string {
	const prefix = "hugepages-"
	if len(key) > len(prefix) && strings.EqualFold(key[:len(prefix)], prefix) {
		return key[len(prefix):]
	}
	return key
}

func hugePageRank(size string) int {
	switch size {
	case "64Ki":
		return 0
	case "2Mi":
		return 1
	case "32Mi":
		return 2
	case "1Gi":
		return 3
	default:
		return 4
	}
}

func sortedAcceleratorHolders(in []NodeAcceleratorHolder) []NodeAcceleratorHolder {
	if len(in) == 0 {
		return nil
	}
	out := append([]NodeAcceleratorHolder{}, in...)
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Namespace != out[j].Namespace {
			return out[i].Namespace < out[j].Namespace
		}
		return out[i].Pod < out[j].Pod
	})
	return out
}

func buildNodePods(pods []k8s.PodInfo) []NodePodView {
	out := make([]NodePodView, 0, len(pods))
	for i := range pods {
		p := pods[i]
		view := NodePodView{
			Namespace:     p.Namespace,
			Name:          p.Name,
			Phase:         p.Phase,
			Ready:         podReady(p),
			Release:       p.Release,
			Restarts:      p.Restarts,
			WaitingReason: p.WaitingReason,
		}
		if len(p.Requests) > 0 {
			view.Requests = make(map[string]int64, len(p.Requests))
			for k, v := range p.Requests {
				view.Requests[k] = v
			}
		}
		out = append(out, view)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Namespace != out[j].Namespace {
			return out[i].Namespace < out[j].Namespace
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func podReady(p k8s.PodInfo) bool {
	for i := range p.Conditions {
		if p.Conditions[i].Type == "Ready" {
			return p.Conditions[i].Status == "True"
		}
	}
	return false
}

// poolLabelsOf 只保留与池身份相关的节点标签，避免把整张 K8s 标签表搬进响应：
//   - 显式 pool selector 引用的键（例如 genet.io/pool-type）；
//   - 键名包含 pool 的标签（节点池/池类型）；
//   - genet.io/ 域下的标签（Genet 管理的池相关标记）。
func poolLabelsOf(nodeLabels map[string]string, selector string) map[string]string {
	if len(nodeLabels) == 0 {
		return nil
	}
	out := map[string]string{}
	if sel := strings.TrimSpace(selector); sel != "" {
		if parsed, err := klabels.Parse(sel); err == nil {
			if reqs, ok := parsed.Requirements(); ok {
				for _, req := range reqs {
					if v, exists := nodeLabels[req.Key()]; exists {
						out[req.Key()] = v
					}
				}
			}
		}
	}
	for k, v := range nodeLabels {
		lk := strings.ToLower(k)
		if strings.Contains(lk, "pool") || strings.HasPrefix(lk, "genet.io/") {
			out[k] = v
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func nodeResourceGroupRank(group string) int {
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

// fillSchedulable 计算可调度余量：allocatable − 全集群请求 − floor(allocatable×reserve)，
// 下限 0；池里（K8s 节点）没有该键 → -1；全集群请求量未知（requests=nil，
// 全集群 Pod list 失败）→ -1——绝不拿"只统计观测 ns"的数算余量（红线 #7）。
func fillSchedulable(dv *DeviceView, k8sPhysical map[string]int64, k8sHasKey map[string]bool,
	requests map[string]int64, reserve float64) {
	if !k8sHasKey[dv.Type] || requests == nil {
		dv.Schedulable = -1
		dv.Sources.Schedulable = SourceUnknown
		return
	}
	alloc := k8sPhysical[dv.Type]
	sched := alloc - requests[dv.Type] - int64(float64(alloc)*reserve)
	if sched < 0 {
		sched = 0
	}
	dv.Schedulable = int(sched)
	dv.Sources.Schedulable = SourceK8sMinusReq
}

func sourceOrUnknown(ok bool, src string) string {
	if ok {
		return src
	}
	return SourceUnknown
}

// physicalCountsAgree 比较 Genet physicalCapacity 与 K8s Σ allocatable。
// 新版 Genet 的 physicalCapacity.memory 是整数 GiB（向下取整，见
// genet.ParsePhysicalResourceQuantity），K8s allocatable 是精确 bytes；按 GiB 粒度比较，
// 避免把「源头只给整 GiB」误报成来源不一致。其它资源仍要求精确相等。
func physicalCountsAgree(resourceType string, genetValue, k8sValue int64) bool {
	if strings.EqualFold(resourceType, "memory") {
		return genetValue>>30 == k8sValue>>30
	}
	return genetValue == k8sValue
}

func queueOf(g genet.Snapshot) *genet.Queue {
	if g.Queue == nil {
		return nil
	}
	return g.Queue.Queue
}

// poolQueueName 是"池队列名"（Genet 的 queueName；queue 对象未创建时也给——
// PodGroup 过滤需要它）。Genet 不可用返回 ""。
func poolQueueName(g genet.Snapshot) string {
	if g.Queue == nil {
		return ""
	}
	name := g.Queue.QueueName
	if g.Queue.Queue != nil {
		name = firstNonEmpty(name, g.Queue.Queue.Name)
	}
	return strings.TrimSpace(name)
}

// sortDeviceViews 固定资源展示顺序：CPU → 内存 → 加速卡（GPU/NPU）→ 份额；
// 同组按 type 字典序。份额永远最后（§3.1 红线 #4）。
func sortDeviceViews(ds []DeviceView) {
	rank := map[string]int{"cpu": 0, "memory": 1, "accelerator": 2, "share": 3}
	groupOf := func(d DeviceView) string {
		if d.Group != "" {
			return d.Group
		}
		return genet.ResourceGroup(d.Type)
	}
	sort.SliceStable(ds, func(i, j int) bool {
		gi, gj := groupOf(ds[i]), groupOf(ds[j])
		if gi != gj {
			ri, ok := rank[gi]
			if !ok {
				ri = 3
			}
			rj, ok := rank[gj]
			if !ok {
				rj = 3
			}
			return ri < rj
		}
		return ds[i].Type < ds[j].Type
	})
}

func sortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
