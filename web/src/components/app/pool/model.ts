import type {
  BlockedItem,
  DeviceView,
  NodeAcceleratorHolder,
  NodeAcceleratorView,
  NodeHugePageView,
  NodeNumaView,
  NodePodView,
  NodeResourceValue,
  NodeResourceView,
  PGItem,
  PodGroupsStatus,
  PoolStatus,
  ServiceItem,
  ServicesStatus,
} from '@/api/types'

/**
 * 资源池节点卡的数据模型与纯函数（issue #383）。
 *
 * 语义红线：独占池展示的是「整卡」水位与持有者（按 Pod 请求汇总），
 * 不引入共享池的「可分配 / 份额 / Pod 槽位 / 自动调度」概念。
 * 所有未知值（-1 / 缺省）统一渲染 `—` 或「待上报」，绝不冒充 0。
 */

export const UNKNOWN_TITLE = '数据源没有提供这个数字（-1），不代表 0'

export function num(v: number | null | undefined): string {
  if (v == null || v < 0) return '—'
  return String(v)
}

/* ================================================================ 资源分组与格式化 */

export type ResourceGroup = 'cpu' | 'memory' | 'accelerator' | 'share' | 'other'
export type ResourceRef = {
  type: string
  group?: string | null
  unit?: string | null
  is_share?: boolean
}

export function resourceGroupOf(d: ResourceRef): ResourceGroup {
  if (
    d.group === 'cpu' ||
    d.group === 'memory' ||
    d.group === 'accelerator' ||
    d.group === 'share' ||
    d.group === 'other'
  ) {
    return d.group
  }
  if (d.type === 'cpu') return 'cpu'
  if (d.type === 'memory') return 'memory'
  if (d.is_share || d.type.toLowerCase().includes('share-')) return 'share'
  const key = d.type.toLowerCase()
  if (key.includes('gpu') || key.includes('ascend') || key.includes('npu')) return 'accelerator'
  return 'other'
}

export function resourceUnitOf(d: ResourceRef): 'millicores' | 'bytes' | 'count' {
  if (d.unit === 'millicores' || d.unit === 'bytes' || d.unit === 'count') return d.unit
  const group = resourceGroupOf(d)
  return group === 'cpu' ? 'millicores' : group === 'memory' ? 'bytes' : 'count'
}

export function trimDecimal(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, '')
}

export function formatResourceValue(d: ResourceRef, value: number): string {
  if (value < 0) return '—'
  const unit = resourceUnitOf(d)
  if (unit === 'millicores') return `${trimDecimal(value / 1000)} 核`
  if (unit === 'bytes') return formatBytes(value)
  return String(value)
}

/** 字节数 → GiB / MiB（大页规格用）。0 如实显示 0，未知 -1 显示 —。 */
export function formatBytes(value: number): string {
  if (value < 0) return '—'
  if (value === 0) return '0'
  const gib = value / 1024 ** 3
  if (gib >= 1) return `${trimDecimal(gib)} GiB`
  const mib = value / 1024 ** 2
  if (mib >= 1) return `${trimDecimal(mib)} MiB`
  const kib = value / 1024
  if (kib >= 1) return `${trimDecimal(kib)} KiB`
  return `${trimDecimal(value)} B`
}

/** 加速卡资源键 → 展示短名（只做名字裁剪，不改变来源）。 */
export function shortResourceName(type: string): string {
  const idx = type.lastIndexOf('/')
  return idx >= 0 && idx < type.length - 1 ? type.slice(idx + 1) : type
}

/* ================================================================ 池类型 / 队列标签 */

/** Genet 池类型映射；未知非空值原样展示，空值显示 —，不编造。 */
export function poolTypeLabel(type?: string | null): string {
  const key = (type ?? '').trim().toLowerCase()
  if (!key) return '—'
  if (key === 'exclusive') return '独占池'
  if (key === 'shared' || key === 'share') return '共享池'
  return type!.trim()
}

export function queueStateLabel(state?: string | null): string {
  switch (state) {
    case 'Open':
      return '开放'
    case 'Closed':
      return '已关闭'
    case 'Closing':
      return '关闭中'
    default:
      return state || '—'
  }
}

/* ================================================================ 节点视图扩展 */

/**
 * `/pool` 的节点视图。字段已由 `types.ts` 的 `NodeResourceView` 提供；
 * 这里只给缺省集合提供稳定空值，避免 mock / 旧后端缺字段时崩溃。
 */
export type PoolNode = NodeResourceView

export function poolNodes(pool: PoolStatus): PoolNode[] {
  return pool.pool.nodes.items ?? []
}

export function nodesObservedAt(pool: PoolStatus): string | undefined {
  return pool.pool.nodes.observed_at ?? undefined
}

/* ================================================================ 独占池节点筛选 / 内部标记过滤 */

/** 读取池标签：键名大小写不敏感；值 trim 后为空视为未设置。 */
function poolLabelValue(node: PoolNode, key: string): string | undefined {
  const wanted = key.toLowerCase()
  for (const [name, value] of Object.entries(node.pool_labels ?? {})) {
    if (name.trim().toLowerCase() !== wanted) continue
    const text = (value ?? '').trim()
    if (text) return text
  }
  return undefined
}

/**
 * 是否属于独占池节点（仅这些节点在集群概览的池节点区展示）。
 *
 * 规则来自 Genet v3 的资源池语义：
 *  - `genet.io/pool-type` 存在时，只认 `exclusive`（大小写不敏感）；
 *  - 否则看 `genet.io/node-pool`：`non-shared` 与 `exclusive` 都是独占池，`shared` 等隐藏；
 *  - 两个标签都没有时无法判定，保留展示（不误删节点）。
 *
 * 注意：`genet.io/non-shared-pool=true:NoSchedule` 污点是 Genet 给独占池节点打的内部标记
 * （由部署器注入 toleration 后正常调度），**不是**共享池，不能用来过滤节点。
 */
export function isExclusivePoolNode(node: PoolNode): boolean {
  const poolType = poolLabelValue(node, 'genet.io/pool-type')
  if (poolType) return poolType.toLowerCase() === 'exclusive'
  const nodePool = poolLabelValue(node, 'genet.io/node-pool')
  if (nodePool) {
    const value = nodePool.toLowerCase()
    return value === 'non-shared' || value === 'exclusive'
  }
  return true
}

export function exclusivePoolNodes(nodes: PoolNode[]): PoolNode[] {
  return nodes.filter(isExclusivePoolNode)
}

const INTERNAL_POOL_TAINT_KEYS = new Set([
  'genet.io/non-shared-pool',
  'genet.io/bare-metal-pool',
  'genet.io/node-pool',
])

/** 取污点 key（`key[=value]:effect` → key，小写）。 */
function taintKey(taint: string): string {
  return (taint.split(':', 1)[0] ?? '').split('=', 1)[0]?.trim().toLowerCase() ?? ''
}

/**
 * Genet 内部池污点（如 `genet.io/non-shared-pool=true:NoSchedule`、`genet.io/bare-metal-pool`）。
 * 这些污点只表达 Genet 内部的独占池 / 裸金属池归属，部署器会自动加 toleration；
 * 页面不向用户展示，也不参与任何过滤。普通运维污点（如 `node.kubernetes.io/unschedulable`）照常显示。
 */
export function isInternalPoolTaint(taint: string): boolean {
  const key = taintKey(taint)
  if (INTERNAL_POOL_TAINT_KEYS.has(key)) return true
  return key.startsWith('genet.io/') && key.includes('-pool')
}

/** 用户可见的节点污点：过滤掉 Genet 内部池污点（API 原始字段不改）。 */
export function visibleTaints(node: Pick<PoolNode, 'taints'>): string[] {
  return (node.taints ?? []).filter((taint) => !isInternalPoolTaint(taint))
}

const INTERNAL_POOL_LABEL_KEYS = new Set([
  'genet.io/node-pool',
  'genet.io/bare-metal-pool',
])

/** Genet 内部节点池标签：不在卡片 / 详情的标签 chip 中展示，避免把 `non-shared` 误读成共享池。 */
export function isInternalPoolLabel(key: string): boolean {
  return INTERNAL_POOL_LABEL_KEYS.has(key.trim().toLowerCase())
}

/** 用户可见的池标签（仍保留 pool-type / pool 等技术标签）。 */
export function visiblePoolLabels(node: PoolNode): Array<[string, string]> {
  return Object.entries(node.pool_labels ?? {}).filter(([key]) => !isInternalPoolLabel(key))
}

export type { NodeAcceleratorHolder, NodeAcceleratorView, NodeHugePageView, NodeNumaView, NodePodView, NodeResourceValue }

export function nodeAccelerators(node: PoolNode): NodeAcceleratorView[] {
  return node.accelerators ?? []
}

export function nodeHugepages(node: PoolNode): NodeHugePageView[] {
  return node.hugepages ?? []
}

export function nodeNuma(node: PoolNode): NodeNumaView {
  return node.numa ?? { reported: false, zones: [] }
}

export function nodePods(node: PoolNode): NodePodView[] {
  return node.pods ?? []
}

/* ================================================================ 利用率与排序 */

export interface NodeUtilization {
  /** 0..1（可能 >1，若 used > total）；null = 全部未知，不画进度 */
  ratio: number | null
  percent: number | null
  label: string
  /** 稳定说明：最大值来自哪种资源、used/total 各是多少 */
  detail: string
  resourceType?: string
}

/** 总体利用率 = 节点 CPU / 内存 / 各加速卡中 used/total 的最大值。 */
export function nodeUtilization(node: PoolNode): NodeUtilization {
  let best: { ratio: number; resource: NodeResourceValue } | null = null
  for (const resource of node.resources ?? []) {
    const group = resourceGroupOf(resource)
    if (group !== 'cpu' && group !== 'memory' && group !== 'accelerator') continue
    if (!(resource.total > 0) || resource.used < 0) continue
    const ratio = resource.used / resource.total
    if (!best || ratio > best.ratio) best = { ratio, resource }
  }
  if (!best) {
    return {
      ratio: null,
      percent: null,
      label: '—',
      detail: '总体利用率待上报：该节点 CPU、内存与加速卡的用量未上报',
    }
  }
  const percent = Math.round(best.ratio * 100)
  const used = formatResourceValue(best.resource, best.resource.used)
  const total = formatResourceValue(best.resource, best.resource.total)
  return {
    ratio: best.ratio,
    percent,
    label: `${percent}%`,
    detail: `总体利用率取该节点 CPU、内存、各加速卡中 used/total 的最大值：${best.resource.type} 已用 ${used} / ${total}（${percent}%）`,
    resourceType: best.resource.type,
  }
}

/** 某节点空闲加速卡合计；没有加速卡数据或任一未知 → null（排序时放最后）。 */
export function nodeIdleAccelerators(node: PoolNode): number | null {
  const accs = nodeAccelerators(node)
  if (accs.length === 0) return null
  let sum = 0
  for (const acc of accs) {
    if (acc.idle < 0) return null
    sum += acc.idle
  }
  return sum
}

export type ReadinessFilter = 'all' | 'ready' | 'not-ready'
export type NodeSortKey = 'name' | 'util-desc' | 'idle-asc' | 'idle-desc'
export type NodeViewMode = 'cards' | 'matrix'

export const READINESS_OPTIONS: ReadonlyArray<{ value: ReadinessFilter; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'ready', label: '已就绪' },
  { value: 'not-ready', label: '未就绪' },
]

export const SORT_OPTIONS: ReadonlyArray<{ value: NodeSortKey; label: string }> = [
  { value: 'name', label: '名称' },
  { value: 'util-desc', label: '利用率从高到低' },
  { value: 'idle-asc', label: '空闲卡从少到多' },
  { value: 'idle-desc', label: '空闲卡从多到少' },
]

function compareNodeName(a: PoolNode, b: PoolNode): number {
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
}

/** 搜索匹配节点名 / IP / 加速卡 short 与 type / 池标签（不区分大小写）。 */
export function nodeMatchesQuery(node: PoolNode, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  if (node.name.toLowerCase().includes(q)) return true
  if ((node.ip ?? '').toLowerCase().includes(q)) return true
  // 只搜用户能看到的池标签（内部 node-pool 标签既不展示也不参与搜索）。
  if (visiblePoolLabels(node).some(([k, v]) => `${k}=${v}`.toLowerCase().includes(q) || v.toLowerCase().includes(q))) {
    return true
  }
  for (const acc of nodeAccelerators(node)) {
    if (acc.short?.toLowerCase().includes(q)) return true
    if (acc.type?.toLowerCase().includes(q)) return true
  }
  // 即使 accelerators 缺失，也允许按 resources 里的加速卡类型搜索
  for (const resource of node.resources ?? []) {
    if (resourceGroupOf(resource) === 'accelerator' && resource.type.toLowerCase().includes(q)) return true
  }
  return false
}

export interface NodeQuery {
  query?: string
  readiness?: ReadinessFilter
  sort?: NodeSortKey
}

/** 过滤 + 排序（不改原数组）。默认按节点名自然排序。 */
export function selectNodes(nodes: PoolNode[], { query = '', readiness = 'all', sort = 'name' }: NodeQuery): PoolNode[] {
  const filtered = nodes.filter((node) => {
    if (readiness === 'ready' && !node.ready) return false
    if (readiness === 'not-ready' && node.ready) return false
    return nodeMatchesQuery(node, query)
  })
  const sorted = [...filtered]
  sorted.sort((a, b) => {
    switch (sort) {
      case 'util-desc': {
        const ua = nodeUtilization(a).ratio
        const ub = nodeUtilization(b).ratio
        if (ua == null && ub == null) return compareNodeName(a, b)
        if (ua == null) return 1
        if (ub == null) return -1
        if (ub !== ua) return ub - ua
        return compareNodeName(a, b)
      }
      case 'idle-asc':
      case 'idle-desc': {
        const ia = nodeIdleAccelerators(a)
        const ib = nodeIdleAccelerators(b)
        if (ia == null && ib == null) return compareNodeName(a, b)
        if (ia == null) return 1
        if (ib == null) return -1
        if (ia !== ib) return sort === 'idle-asc' ? ia - ib : ib - ia
        return compareNodeName(a, b)
      }
      default:
        return compareNodeName(a, b)
    }
  })
  return sorted
}

/* ================================================================ 池级加速卡汇总 */

export interface AcceleratorSummary {
  known: boolean
  total: number
  idle: number
  allocated: number
  unavailable: number
}

/**
 * 由各节点 accelerators 汇总加速卡总量 / 空闲 / 已用。
 * K8s 不可用、没有任何节点上报加速卡、或任一计数为未知 → known=false（界面显示 —，不显示 0）。
 */
export function summarizeAccelerators(nodes: PoolNode[], k8sAvailable: boolean): AcceleratorSummary {
  const unknown: AcceleratorSummary = { known: false, total: -1, idle: -1, allocated: -1, unavailable: -1 }
  if (!k8sAvailable) return unknown
  let seen = false
  let anyUnknown = false
  let total = 0
  let idle = 0
  let allocated = 0
  let unavailable = 0
  for (const node of nodes) {
    for (const acc of nodeAccelerators(node)) {
      seen = true
      if (acc.total < 0 || acc.idle < 0 || acc.allocated < 0 || acc.unavailable < 0) {
        anyUnknown = true
        continue
      }
      total += acc.total
      idle += acc.idle
      allocated += acc.allocated
      unavailable += acc.unavailable
    }
  }
  if (!seen || anyUnknown) return unknown
  return { known: true, total, idle, allocated, unavailable }
}

/** 加速卡资源状态（GPU / NPU / 其他）的判定，供设备卡片使用。 */
export function resourceStatus(d: DeviceView): { tone: 'ok' | 'warn' | 'err' | 'muted'; label: string } {
  const group = resourceGroupOf(d)
  if (d.overused || (d.allocated >= 0 && d.physical > 0 && d.allocated > d.physical)) return { tone: 'err', label: '超用' }
  if (d.physical > 0 && d.schedulable === 0) return { tone: 'err', label: '不足' }
  // 只有 Genet 的已用/物理口径时：已用满也直接提示不足（K8s 未提供该资源键，无法算余量）。
  if (d.physical > 0 && d.schedulable < 0 && d.allocated >= d.physical) return { tone: 'err', label: '不足' }
  if (d.physical > 0) {
    if (d.schedulable >= 0 && d.schedulable / d.physical <= 0.1) return { tone: 'warn', label: '紧张' }
    if (d.allocated >= 0 && d.allocated / d.physical >= 0.85) return { tone: 'warn', label: '紧张' }
  }
  if (group === 'share') return { tone: 'muted', label: '份额' }
  if (d.schedulable < 0) return { tone: 'muted', label: '未知' }
  return { tone: 'ok', label: '充足' }
}

/* ================================================================ 诊断标签（抽屉 / 服务 / 阻塞共用） */

export const LAYER_LABEL: Record<string, string> = {
  genet_disabled: '平台调度未启用',
  genet_pool: '资源池',
  genet_release: '服务部署',
  volcano_queue: 'Volcano 队列',
  node_resource: '节点资源',
  pod: 'Pod（容器实例）',
  unknown: '未分类',
}

export const KIND_LABEL: Record<string, string> = {
  volcano_disabled: 'Volcano 未启用',
  install_failed: '安装失败',
  release_failed: '服务部署失败',
  endpoint_blocked: '端点被阻塞',
  endpoint_not_ready: '端点未就绪',
  image_pull: '镜像拉取失败',
  mount_failed: '挂载失败',
  crash_loop: '反复崩溃',
  insufficient_device: '加速卡不足',
  insufficient_cpu_mem: 'CPU/内存不足',
  taint_or_affinity: '节点调度限制',
  queue_closed: '队列未开放',
  queue_capability_exceeded: '超出队列容量',
  queue_not_found: '队列不存在',
  pool_empty: '池内无可用节点',
  unclassified: '其他原因',
}

/** /blocked 的 layer 排序（与后端 §4.5 同一顺序，前端只做分组展示）。 */
export const LAYER_RANK: Record<string, number> = {
  genet_disabled: 0,
  genet_pool: 1,
  genet_release: 2,
  volcano_queue: 3,
  node_resource: 4,
  pod: 5,
  unknown: 6,
}

/* ================================================================ Pod 请求展示 */

export interface RequestEntry {
  type: string
  label: string
  value: string
  accelerator: boolean
}

/** Pod requests → 可读条目（CPU=millicores、内存/大页=bytes、加速卡=count）。 */
export function requestEntries(requests?: Record<string, number>): RequestEntry[] {
  if (!requests) return []
  const entries: RequestEntry[] = []
  for (const [type, value] of Object.entries(requests)) {
    if (typeof value !== 'number' || value <= 0) continue
    const group = resourceGroupOf({ type })
    if (group === 'accelerator') {
      entries.push({ type, label: shortResourceName(type), value: `${value} 卡`, accelerator: true })
    } else if (group === 'cpu') {
      entries.push({ type, label: 'CPU', value: formatResourceValue({ type, group: 'cpu', unit: 'millicores' }, value), accelerator: false })
    } else if (group === 'memory') {
      entries.push({ type, label: '内存', value: formatResourceValue({ type, group: 'memory', unit: 'bytes' }, value), accelerator: false })
    } else if (type.includes('hugepages')) {
      entries.push({ type, label: shortResourceName(type), value: formatBytes(value), accelerator: false })
    } else {
      entries.push({ type, label: shortResourceName(type), value: String(value), accelerator: false })
    }
  }
  // 加速卡请求排前
  entries.sort((a, b) => Number(b.accelerator) - Number(a.accelerator))
  return entries
}

/* ================================================================ 节点 → 服务 / 阻塞 / PodGroup 关联 */

export interface ServiceMatch {
  service: ServiceItem
  /** 匹配依据（展示给用户，不夸大精确度） */
  via: string
}

/**
 * 一个节点 Pod 是否属于某个 Genet 服务（Helm release）。
 * 依次按 pod.release、服务清单里的同名 Pod、Pod 名称前缀（release + '-'）匹配；
 * 前缀兜底只用于补全，展示时必须说明匹配依据（不夸大精确度）。
 */
export function serviceMatchVia(
  pod: NodePodView,
  service: Pick<ServiceItem, 'name' | 'namespace' | 'pods'>,
): string | null {
  if (pod.release && pod.release === service.name && (!service.namespace || pod.namespace === service.namespace)) {
    return '按 pod.release 匹配'
  }
  if ((service.pods ?? []).some((sp) => sp.name === pod.name && (sp.namespace ?? service.namespace) === pod.namespace)) {
    return '按节点上的同名 Pod 匹配'
  }
  if (pod.namespace === service.namespace && pod.name.startsWith(`${service.name}-`)) {
    return '按 Pod 名称前缀匹配'
  }
  return null
}

/** 用节点上的 Pod 匹配 /services：优先 pod.release，其次同名同命名空间 Pod。 */
export function relatedServices(node: PoolNode, svcs: ServicesStatus | null): ServiceMatch[] {
  const pods = nodePods(node)
  if (!svcs) return []
  const matches: ServiceMatch[] = []
  for (const service of svcs.items ?? []) {
    let via: string | null = null
    for (const pod of pods) {
      via = serviceMatchVia(pod, service)
      if (via) break
    }
    if (via) matches.push({ service, via })
  }
  return matches
}

/* ================================================================ 服务（Genet 部署）的节点资源占用 */

export interface ServicePodUsage extends NodePodView {
  /** 该 Pod 所在池节点名 */
  node: string
}

export interface AcceleratorCount {
  type: string
  short: string
  count: number
}

export interface HugepageUsage {
  size: string
  bytes: number
}

export interface ServiceResourceUsage {
  pods: ServicePodUsage[]
  nodes: string[]
  readyPods: number
  cpuMilli: number
  memoryBytes: number
  accelerators: AcceleratorCount[]
  hugepages: HugepageUsage[]
}

export interface ServiceUsageSummary {
  cpuMilli: number
  memoryBytes: number
  accelerators: AcceleratorCount[]
  hugepages: HugepageUsage[]
  podCount: number
  readyPodCount: number
  nodes: string[]
  matchedServices: number
  totalServices: number
}

interface PodRequestParts {
  cpuMilli: number
  memoryBytes: number
  accelerators: Record<string, number>
  hugepages: Record<string, number>
}

function podRequestParts(pod: NodePodView): PodRequestParts {
  const parts: PodRequestParts = { cpuMilli: 0, memoryBytes: 0, accelerators: {}, hugepages: {} }
  for (const [type, raw] of Object.entries(pod.requests ?? {})) {
    if (typeof raw !== 'number' || raw <= 0) continue
    if (type === 'cpu') {
      parts.cpuMilli += raw
      continue
    }
    if (type === 'memory') {
      parts.memoryBytes += raw
      continue
    }
    if (type.toLowerCase().startsWith('hugepages-')) {
      const size = type.slice('hugepages-'.length)
      parts.hugepages[size] = (parts.hugepages[size] ?? 0) + raw
      continue
    }
    if (resourceGroupOf({ type }) === 'accelerator') {
      parts.accelerators[type] = (parts.accelerators[type] ?? 0) + raw
    }
  }
  return parts
}

function acceleratorShortLookup(nodes: PoolNode[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const node of nodes) {
    for (const acc of nodeAccelerators(node)) {
      if (acc.type && !map.has(acc.type)) map.set(acc.type, acc.short || shortResourceName(acc.type))
    }
  }
  return map
}

function sortedAcceleratorCounts(counts: Record<string, number>, lookup: Map<string, string>): AcceleratorCount[] {
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([type, count]) => ({ type, short: lookup.get(type) ?? shortResourceName(type), count }))
    .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type))
}

const HUGEPAGE_ORDER: Record<string, number> = { '64Ki': 0, '2Mi': 1, '32Mi': 2, '1Gi': 3 }

function sortedHugepageUsage(counts: Record<string, number>): HugepageUsage[] {
  return Object.entries(counts)
    .filter(([, bytes]) => bytes > 0)
    .map(([size, bytes]) => ({ size, bytes }))
    .sort((a, b) => (HUGEPAGE_ORDER[a.size] ?? 99) - (HUGEPAGE_ORDER[b.size] ?? 99) || a.size.localeCompare(b.size))
}

/**
 * 汇总某个 Genet 服务在池节点上匹配到的 Pod 资源请求（CPU=millicores、内存/大页=bytes、加速卡=count）。
 * 只认节点快照里真实存在的 Pod；匹配不到返回空 pods + 0（调用方应展示「未匹配到池节点 Pod」而不是 0）。
 */
export function serviceResourceUsage(service: ServiceItem, nodes: PoolNode[]): ServiceResourceUsage {
  const pods: ServicePodUsage[] = []
  for (const node of nodes) {
    for (const pod of nodePods(node)) {
      if (!serviceMatchVia(pod, service)) continue
      pods.push({ ...pod, node: node.name })
    }
  }
  const lookup = acceleratorShortLookup(nodes)
  let cpuMilli = 0
  let memoryBytes = 0
  let readyPods = 0
  const accelerators: Record<string, number> = {}
  const hugepages: Record<string, number> = {}
  for (const pod of pods) {
    if (pod.ready) readyPods += 1
    const parts = podRequestParts(pod)
    cpuMilli += parts.cpuMilli
    memoryBytes += parts.memoryBytes
    for (const [type, count] of Object.entries(parts.accelerators)) {
      accelerators[type] = (accelerators[type] ?? 0) + count
    }
    for (const [size, bytes] of Object.entries(parts.hugepages)) {
      hugepages[size] = (hugepages[size] ?? 0) + bytes
    }
  }
  return {
    pods: pods.sort((a, b) => a.node.localeCompare(b.node, undefined, { numeric: true }) || a.name.localeCompare(b.name)),
    nodes: [...new Set(pods.map((pod) => pod.node))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    readyPods,
    cpuMilli,
    memoryBytes,
    accelerators: sortedAcceleratorCounts(accelerators, lookup),
    hugepages: sortedHugepageUsage(hugepages),
  }
}

/** 汇总服务清单里各服务在池节点上的 Pod 占用（按节点/namespace/name 去重，避免一个 Pod 被多个服务重复计入）。 */
export function summarizeServiceUsage(services: ServiceItem[], nodes: PoolNode[]): ServiceUsageSummary {
  const lookup = acceleratorShortLookup(nodes)
  const podByKey = new Map<string, ServicePodUsage>()
  const matchedServices = new Set<string>()
  for (const service of services) {
    for (const node of nodes) {
      for (const pod of nodePods(node)) {
        if (!serviceMatchVia(pod, service)) continue
        matchedServices.add(service.name)
        const key = `${node.name}/${pod.namespace}/${pod.name}`
        if (!podByKey.has(key)) podByKey.set(key, { ...pod, node: node.name })
      }
    }
  }
  let cpuMilli = 0
  let memoryBytes = 0
  let readyPodCount = 0
  const accelerators: Record<string, number> = {}
  const hugepages: Record<string, number> = {}
  for (const pod of podByKey.values()) {
    if (pod.ready) readyPodCount += 1
    const parts = podRequestParts(pod)
    cpuMilli += parts.cpuMilli
    memoryBytes += parts.memoryBytes
    for (const [type, count] of Object.entries(parts.accelerators)) {
      accelerators[type] = (accelerators[type] ?? 0) + count
    }
    for (const [size, bytes] of Object.entries(parts.hugepages)) {
      hugepages[size] = (hugepages[size] ?? 0) + bytes
    }
  }
  const podList = [...podByKey.values()]
  return {
    cpuMilli,
    memoryBytes,
    accelerators: sortedAcceleratorCounts(accelerators, lookup),
    hugepages: sortedHugepageUsage(hugepages),
    podCount: podList.length,
    readyPodCount,
    nodes: [...new Set(podList.map((pod) => pod.node))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    matchedServices: matchedServices.size,
    totalServices: services.length,
  }
}

export interface PoolNodeCapacity {
  cpuMilli: number
  memoryBytes: number
  cards: number
}

/** 池节点 allocatable 合计（CPU=millicores、内存=bytes、加速卡=count）；用于算服务占池节点的比例。 */
export function poolNodeCapacity(nodes: PoolNode[]): PoolNodeCapacity {
  let cpuMilli = 0
  let memoryBytes = 0
  let cards = 0
  for (const node of nodes) {
    for (const resource of node.resources ?? []) {
      const group = resourceGroupOf(resource)
      if (group === 'cpu') cpuMilli += Math.max(0, resource.total)
      else if (group === 'memory') memoryBytes += Math.max(0, resource.total)
    }
    for (const acc of nodeAccelerators(node)) cards += Math.max(0, acc.total)
  }
  return { cpuMilli, memoryBytes, cards }
}

export interface BlockedMatch {
  item: BlockedItem
  via: string
}

/** 用节点 Pod 的 release / Pod 名（阻塞 subject = release 名 / PodGroup 名）匹配 /blocked。 */
export function relatedBlocked(node: PoolNode, blocked: { items: BlockedItem[] } | null, groups?: PGItem[]): BlockedMatch[] {
  if (!blocked) return []
  const pods = nodePods(node)
  const groupNames = new Set((groups ?? []).map((pg) => pg.name))
  const matches: BlockedMatch[] = []
  for (const item of blocked.items ?? []) {
    if (!item.subject) continue // 池级阻塞不属于某一个节点
    let via: string | null = null
    for (const pod of pods) {
      if (pod.release && pod.release === item.subject) {
        via = '按 pod.release 匹配'
        break
      }
      if (item.namespace && item.namespace === pod.namespace && pod.name.startsWith(`${item.subject}-`)) {
        via = '按阻塞 subject 与 Pod 名前缀匹配'
        break
      }
    }
    if (!via && groupNames.has(item.subject)) via = '按 PodGroup 名称匹配'
    if (via) matches.push({ item, via })
  }
  return matches
}

function pgBaseName(name: string): string {
  return name.replace(/-pg$/i, '')
}

/** 用 namespace + Pod 名 / release 前缀匹配池级 PodGroup 调度记录（只做关联展示，不合并口径）。 */
export function relatedPodGroups(node: PoolNode, pgs: PodGroupsStatus | null): PGItem[] {
  if (!pgs) return []
  const pods = nodePods(node)
  const matched: PGItem[] = []
  for (const pg of pgs.items ?? []) {
    const base = pgBaseName(pg.name)
    const hit = pods.some((pod) => {
      if ((pod.namespace ?? '') !== (pg.namespace ?? '')) return false
      if (pod.release && (pod.release === base || pod.release === pg.name || pg.name.startsWith(`${pod.release}-`) || pod.release.startsWith(`${base}-`))) {
        return true
      }
      return base.length > 0 && pod.name.startsWith(`${base}-`)
    })
    if (hit) matched.push(pg)
  }
  return matched
}
