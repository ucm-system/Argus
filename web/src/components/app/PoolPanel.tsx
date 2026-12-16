import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle, Boxes, ChevronRight, Cpu, RefreshCw, Server } from 'lucide-react'
import { api } from '@/api'
import type {
  ApiErrorBody,
  BlockedItem,
  BlockedStatus,
  DeviceView,
  NodeResourceValue,
  ObserveSourceState,
  ObserveSources,
  PGItem,
  PodGroupsStatus,
  PoolStatus,
  ServiceDetail,
  ServicesStatus,
} from '@/api/types'
import { Badge, Tag } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardHeader } from '@/components/ui/card'
import { CopyButton } from '@/components/ui/copy-button'
import { Drawer } from '@/components/ui/drawer'
import { Banner, LoadingBlock } from '@/components/ui/states'
import { Table, TableEmpty, TableWrap, TBody, TD, TH, THead, TR } from '@/components/ui/table'
import { useInterval } from '@/hooks/useInterval'
import { cn, formatClock, truncate } from '@/lib/utils'

/**
 * CodeMirror（约 424KB）只在这个抽屉的「Genet 原始 JSON」里用到，lazy 拆出去——
 * 静态 import 会把它拖进概览页的关键路径（首页每次加载都多背 138KB gz）。
 */
const RawJsonViewer = lazy(() => import('@/components/app/RawJsonViewer'))

/**
 * 资源池面板（观测层前端，概览页「全部 Task」之上的区块）。
 *
 * 数据：/pool /podgroups /services /blocked 四路 30s 轮询（页面不可见自动暂停）；
 * 红线 #14：in-flight 标记——30s 周期内上一轮未完成就跳过，绝不叠请求。
 *
 * 版面（§5 一卡一层）：整块就是**一张卡**——卡头放标题与双源状态，卡内按发丝线分四段
 * （设备 / 队列 / 服务 / 阻塞），不再各段自挂一个带框卡片（那是概览页框中框的最大来源）。
 * 双源状态 = 色点 + 文字；降级说明用左色条 Banner；阻塞条目去嵌套框。
 *
 * 四态（观测指南 §5.3 硬要求）：
 *  - 正常：数字照常；
 *  - 单源降级：只降级对应区块 + 「重试」，另一源数据保持正常并标注「诊断不完整」；
 *  - 陈旧（stale）：卡头「上次快照」角标，数字照常但明确标注非实时；
 *  - 未知值（-1）：渲染 `—`，title 说明来源未提供该口径。
 *
 * 红线：任何降级都**不得**显示 0 卡 /「无服务」/「无阻塞」；空列表区分三种语义
 * （池内无可用节点 / 队列尚未创建 / 当前无服务）分别出文案。
 */

const POOL_POLL_MS = 30_000

/* ================================================================ 降级文案（§5.3 映射，逐字） */

const DEGRADED_TEXT: Record<string, string> = {
  disabled: '未启用观测',
  auth_failed: 'Genet 认证失败（请检查 API Key）',
  tls_error: 'Genet 的证书不受信任（请检查 CA 证书配置）',
  unreachable: 'Genet 不可达',
  schema_error: 'Genet 返回的数据无法识别',
  forbidden: '缺少集群只读权限（请联系管理员开通）',
}

function degradedText(source: ObserveSourceState, which: 'genet' | 'k8s'): string {
  const detail = source.detail ?? 'unreachable'
  if (which === 'k8s' && detail === 'unreachable') return '集群观测不可达'
  if (which === 'k8s' && detail === 'disabled') return '未启用观测'
  return DEGRADED_TEXT[detail] ?? '观测暂不可用，请稍后重试'
}

function num(v: number | null | undefined): string {
  // -1 = 未知（后端契约），渲染 `—`，绝不冒充 0（红线 #1）
  if (v == null || v < 0) return '—'
  return String(v)
}

const UNKNOWN_TITLE = '数据源没有提供这个数字（-1），不代表 0'

/* ================================================================ 诊断的中文标签 */

const LAYER_LABEL: Record<string, string> = {
  genet_disabled: '平台调度未启用',
  genet_pool: '资源池',
  genet_release: '服务部署',
  volcano_queue: 'Volcano 队列',
  node_resource: '节点资源',
  pod: 'Pod（容器实例）',
  unknown: '未分类',
}

const KIND_LABEL: Record<string, string> = {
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
const LAYER_RANK: Record<string, number> = {
  genet_disabled: 0,
  genet_pool: 1,
  genet_release: 2,
  volcano_queue: 3,
  node_resource: 4,
  pod: 5,
  unknown: 6,
}

/* ================================================================ 数据装配 */

interface PoolData {
  pool: PoolStatus
  pgs: PodGroupsStatus | null
  svcs: ServicesStatus | null
  blocked: BlockedStatus | null
}

function usePoolData(refreshKey: number) {
  const [data, setData] = useState<PoolData | null>(null)
  const [error, setError] = useState<ApiErrorBody | null>(null)
  const [loading, setLoading] = useState(true)
  const inflight = useRef(false)
  const [nonce, setNonce] = useState(0)
  const lastRefreshKey = useRef(refreshKey)

  const load = useCallback(() => {
    // 红线 #14：30s 周期内上一轮未完成就跳过（不用 AbortController 叠请求）
    if (inflight.current) return
    inflight.current = true
    setLoading(true)
    void Promise.allSettled([
      api.getPool(),
      api.getPodGroups().catch(() => null),
      api.getServices().catch(() => null),
      api.getBlocked().catch(() => null),
    ]).then(([pool, pgs, svcs, blocked]) => {
      inflight.current = false
      if (pool.status === 'rejected') {
        setError(pool.reason as ApiErrorBody)
        setData(null)
        setLoading(false)
        return
      }
      setError(null)
      setData({ pool: pool.value, pgs: pgs.status === 'fulfilled' ? pgs.value : null, svcs: svcs.status === 'fulfilled' ? svcs.value : null, blocked: blocked.status === 'fulfilled' ? blocked.value : null })
      setLoading(false)
    })
  }, [])

  useEffect(() => {
    load()
  }, [load, nonce])

  // 页头「刷新」带过来的信号：变化才重拉（挂载时 0 → 0 不重复请求）
  useEffect(() => {
    if (refreshKey !== lastRefreshKey.current) {
      lastRefreshKey.current = refreshKey
      setNonce((n) => n + 1)
    }
  }, [refreshKey])

  // 30s 轮询：useInterval 在页面不可见时不发；出错后停掉等手动刷新（与概览页口径一致）
  useInterval(load, error ? null : POOL_POLL_MS)

  return { data, error, loading, reload: () => setNonce((n) => n + 1) }
}

/* ================================================================ 面板 */

export function PoolPanel({ refreshKey = 0 }: { refreshKey?: number }) {
  const { data, error, loading, reload } = usePoolData(refreshKey)
  const [drawer, setDrawer] = useState<string | null>(null)

  if (loading && !data) {
    return (
      <Card aria-label="资源池" data-testid="pool-panel">
        <LoadingBlock label="加载资源池…" />
      </Card>
    )
  }
  if (error) {
    return (
      <Card aria-label="资源池" data-testid="pool-panel">
        <CardBody className="flex flex-wrap items-center gap-2 text-sm text-fg-2">
          <span>暂时无法读取资源池：{error.message}</span>
          <Button size="sm" variant="secondary" icon={<RefreshCw className="size-4" aria-hidden />} onClick={reload}>
            重试
          </Button>
        </CardBody>
      </Card>
    )
  }
  if (!data) return null

  const { pool, svcs, blocked } = data
  const sources = pool.sources
  const genetDown = !sources.genet.available
  const k8sDown = !sources.k8s.available
  const stale = sources.genet.stale || sources.k8s.stale

  return (
    <Card aria-label="资源池" data-testid="pool-panel" className="overflow-hidden">
      {/* 卡头：标题 + 双源状态（色点+文字）+ stale 角标 / 重试 */}
      <CardHeader
        title="资源池"
        sub={
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1" data-testid="pool-sources">
            <SourceState name="Genet" state={sources.genet} which="genet" />
            <SourceState name="集群" state={sources.k8s} which="k8s" />
          </span>
        }
        actions={
          <>
            {pool.generated_at ? (
              <span
                className="text-xs tabular-nums text-fg-3"
                data-testid={stale ? 'pool-stale' : undefined}
                title={stale ? '页面显示的是上一次成功获取的数据，可能不是最新状态' : undefined}
              >
                {stale ? `上次获取 ${formatClock(pool.generated_at)}（不是最新）` : `更新于 ${formatClock(pool.generated_at)}`}
              </span>
            ) : null}
            {genetDown || k8sDown ? (
              <Button size="sm" variant="secondary" icon={<RefreshCw className="size-3.5" aria-hidden />} onClick={reload}>
                重试
              </Button>
            ) : null}
          </>
        }
      />

      <CardBody className="flex flex-col gap-0 p-0">
        <PoolOverview pool={pool} svcs={svcs} blocked={blocked} />

        <div className="grid items-stretch gap-5 px-5 py-5 sm:px-6 lg:grid-cols-2">
          <DeviceSection
            devices={pool.pool.devices}
            devicesKnown={pool.pool.devices_known}
            genetAvailable={sources.genet.available}
            selectorWarning={pool.pool.nodes?.selector_warning}
          />
          <QueueSection pool={pool} />
        </div>

        <div className="border-t border-line-soft px-5 py-5 sm:px-6">
          <NodeResourcesSection pool={pool} />
        </div>

        <div className="flex flex-col gap-3 border-t border-line-soft px-5 py-4 sm:px-6">
          <ServiceSection svcs={svcs} pool={pool} onOpen={setDrawer} />
          <BlockedSection blocked={blocked} sources={sources} />
        </div>
      </CardBody>

      {drawer ? <ServiceDrawer name={drawer} onClose={() => setDrawer(null)} /> : null}
    </Card>
  )
}

/* ================================================================ 双源状态与降级横幅 */

/** 双源状态 = 色点 + 文字（源可用性是状态，不是徽章；长文本进胶囊会变成一行大色块） */
function SourceState({ name, state, which }: { name: string; state: ObserveSourceState; which: 'genet' | 'k8s' }) {
  const ok = state.available
  const detailTitle = state.detail ? ` · 诊断代码：${state.detail}` : ''
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-fg-2" title={ok ? undefined : `${degradedText(state, which)}${detailTitle}`}>
      <span className={cn('size-1.5 shrink-0 rounded-full', ok ? 'bg-success' : 'bg-warn')} aria-hidden />
      {name}
      {ok ? '正常' : '不可用'}
    </span>
  )
}

type OverviewTone = 'ok' | 'warn' | 'err' | 'muted'

const OVERVIEW_TONE: Record<OverviewTone, { icon: string; value: string }> = {
  ok: { icon: 'bg-success-chip text-success-text', value: 'text-fg' },
  warn: { icon: 'bg-warn-chip text-warn-text', value: 'text-fg' },
  err: { icon: 'bg-danger-chip text-danger-text', value: 'text-fg' },
  muted: { icon: 'bg-surface-2 text-fg-3', value: 'text-fg-3' },
}

function OverviewTile({
  icon: Icon,
  label,
  value,
  detail,
  tone,
  testId,
}: {
  icon: typeof Server
  label: string
  value: string
  detail: string
  tone: OverviewTone
  testId: string
}) {
  return (
    <div data-testid={testId} className="flex min-w-0 items-start gap-3 rounded-lg border border-line-soft bg-surface p-4">
      <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-md', OVERVIEW_TONE[tone].icon)} aria-hidden>
        <Icon className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-2xs font-medium text-fg-3">{label}</div>
        <div className={cn('mt-1 truncate text-xl font-semibold leading-7 tabular-nums tracking-tight', OVERVIEW_TONE[tone].value)}>{value}</div>
        <div className="mt-0.5 truncate text-2xs text-fg-3" title={detail}>
          {detail}
        </div>
      </div>
    </div>
  )
}

function PoolOverview({ pool, svcs, blocked }: { pool: PoolStatus; svcs: ServicesStatus | null; blocked: BlockedStatus | null }) {
  const sources = pool.sources
  const genetDown = !sources.genet.available
  const k8sDown = !sources.k8s.available
  const p = pool.pool
  const genetText = degradedText(sources.genet, 'genet')
  const k8sText = degradedText(sources.k8s, 'k8s')
  const anyDown = genetDown || k8sDown

  const trackedResources = p.devices.filter((device) => resourceGroupOf(device) !== 'share')
  const trackable = p.devices_known && trackedResources.length > 0
  const shortageCount = trackedResources.filter((device) => {
    const tone = resourceStatus(device).tone
    return tone === 'warn' || tone === 'err'
  }).length

  const serviceKnown = !genetDown && svcs != null && svcs.summary.total >= 0
  const blockedKnown = !anyDown && blocked != null

  const nodesTone: OverviewTone = k8sDown ? 'muted' : p.nodes.total === 0 || p.nodes.ready < p.nodes.total ? 'warn' : 'ok'
  const nodesDetail = k8sDown
    ? '数据暂不可用'
    : p.nodes.total === 0
      ? '没有可用节点'
      : p.nodes.ready < p.nodes.total
        ? '部分节点未就绪'
        : '节点已就绪'

  return (
    <div className="flex flex-col gap-4 px-5 pb-5 pt-4 sm:px-6">
      {anyDown ? (
        <div
          role="status"
          data-testid="pool-degraded"
          className={cn(
            'flex items-start gap-3 rounded-lg border px-4 py-3',
            genetDown && k8sDown ? 'border-danger/25 bg-danger-chip/60' : 'border-warn/25 bg-warn-chip/50',
          )}
        >
          <AlertTriangle className={cn('mt-0.5 size-4 shrink-0', genetDown && k8sDown ? 'text-danger-text' : 'text-warn-text')} aria-hidden />
          <div className="min-w-0">
            <p className="text-sm font-medium text-fg">{genetDown && k8sDown ? '观测暂不可用' : genetDown ? 'Genet 暂不可用' : '集群数据暂不可用'}</p>
            <p className="mt-0.5 break-words text-xs leading-5 text-fg-2">
              {genetDown && k8sDown
                ? `${genetText}；${k8sText}。未知值不代表 0。`
                : genetDown
                  ? `${genetText}。配额、服务与阻塞暂无法确认；集群数据仍可用。`
                  : `${k8sText}。可用数量与阻塞原因暂无法确认；Genet 数据仍可用。`}
            </p>
          </div>
        </div>
      ) : null}

      {!k8sDown && p.nodes.total === 0 ? (
        <div
          data-testid="pool-empty-nodes"
          className={cn(
            'flex items-start gap-3 rounded-lg border px-4 py-3',
            anyDown ? 'border-line-soft bg-surface-2/40' : 'border-warn/25 bg-warn-chip/40',
          )}
        >
          <AlertTriangle className={cn('mt-0.5 size-4 shrink-0', anyDown ? 'text-fg-3' : 'text-warn-text')} aria-hidden />
          <div className="min-w-0">
            <p className="text-sm font-medium text-fg">池内没有可用节点</p>
            <p className="mt-0.5 break-words text-xs leading-5 text-fg-2">
              节点选择规则「{p.nodes.selector || '自动识别'}」没有匹配到节点；设备与负载暂不可用。
            </p>
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="资源池概览">
        <OverviewTile
          icon={Server}
          label="池节点"
          value={k8sDown ? '—' : `${num(p.nodes.ready)}/${num(p.nodes.total)}`}
          detail={nodesDetail}
          tone={nodesTone}
          testId="pool-stat-nodes"
        />
        <OverviewTile
          icon={Cpu}
          label="资源状态"
          value={trackable ? (shortageCount > 0 ? `${shortageCount} 项不足` : '全部充足') : '—'}
          detail={trackable ? `共 ${trackedResources.length} 类调度资源` : '数据暂不可用'}
          tone={trackable ? (shortageCount > 0 ? 'warn' : 'ok') : 'muted'}
          testId="pool-stat-devices"
        />
        <OverviewTile
          icon={Boxes}
          label="服务"
          value={serviceKnown ? String(svcs.summary.total) : '—'}
          detail={serviceKnown ? (svcs.summary.total === 0 ? '当前无服务' : `就绪 ${svcs.summary.ready} · 阻塞 ${svcs.summary.blocked}`) : '数据暂不可用'}
          tone={serviceKnown ? (svcs.summary.blocked > 0 ? 'warn' : 'ok') : 'muted'}
          testId="pool-stat-services"
        />
        <OverviewTile
          icon={AlertTriangle}
          label="阻塞"
          value={blockedKnown ? String(blocked.items.length) : '—'}
          detail={blockedKnown ? (blocked.items.length > 0 ? '需要关注' : '当前没有阻塞') : '暂无法判断'}
          tone={blockedKnown ? (blocked.items.length > 0 ? 'warn' : 'ok') : 'muted'}
          testId="pool-stat-blocked"
        />
      </div>
    </div>
  )
}

/* ================================================================ 调度资源（CPU / 内存 / 加速卡） */

function SectionHeading({ title, meta }: { title: string; meta?: ReactNode }) {
  return (
    <div className="flex min-h-6 items-center justify-between gap-3">
      <h3 className="text-sm font-semibold text-fg">{title}</h3>
      {meta ? <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">{meta}</div> : null}
    </div>
  )
}

type ResourceGroup = 'cpu' | 'memory' | 'accelerator' | 'share' | 'other'
type ResourceRef = Pick<DeviceView, 'type' | 'group' | 'unit'> & { is_share?: boolean }

function resourceGroupOf(d: ResourceRef): ResourceGroup {
  if (d.group) return d.group
  if (d.type === 'cpu') return 'cpu'
  if (d.type === 'memory') return 'memory'
  if (d.is_share || d.type.toLowerCase().includes('share-')) return 'share'
  const key = d.type.toLowerCase()
  if (key.includes('gpu') || key.includes('ascend') || key.includes('npu')) return 'accelerator'
  return 'other'
}

function resourceUnitOf(d: ResourceRef): 'millicores' | 'bytes' | 'count' {
  if (d.unit) return d.unit
  const group = resourceGroupOf(d)
  return group === 'cpu' ? 'millicores' : group === 'memory' ? 'bytes' : 'count'
}

function trimDecimal(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, '')
}

function formatResourceValue(d: ResourceRef, value: number): string {
  if (value < 0) return '—'
  const unit = resourceUnitOf(d)
  if (unit === 'millicores') return `${trimDecimal(value / 1000)} 核`
  if (unit === 'bytes') {
    const gib = value / 1024 ** 3
    if (gib >= 1) return `${trimDecimal(gib)} GiB`
    const mib = value / 1024 ** 2
    return `${trimDecimal(mib)} MiB`
  }
  return String(value)
}

function resourceStatus(d: DeviceView): { tone: 'ok' | 'warn' | 'err' | 'muted'; label: string } {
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

function DeviceSection({
  devices,
  devicesKnown,
  genetAvailable,
  selectorWarning,
}: {
  devices: DeviceView[]
  devicesKnown: boolean
  genetAvailable: boolean
  /** 未配置池节点 selector（自动识别在生效）时的提示。 */
  selectorWarning?: string
}) {
  if (!devicesKnown) {
    // 红线：不出现「0 卡」。资源数据未就绪时给空态，不编造 0。
    return (
      <section className="flex h-full min-w-0 flex-col gap-3 rounded-lg border border-line-soft bg-surface-2/25 p-4" aria-label="设备">
        <SectionHeading title="设备" meta={<span className="text-xs text-fg-3">数据暂不可用</span>} />
        <div
          data-testid="pool-devices-empty"
          className="flex flex-1 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-line bg-surface px-4 py-6 text-center"
        >
          <span className="flex size-9 items-center justify-center rounded-full bg-surface-2 text-fg-3" aria-hidden>
            <Cpu className="size-4" />
          </span>
          <p className="text-sm font-medium text-fg-2">{genetAvailable ? '池内暂无设备数据' : '设备数据暂不可用'}</p>
          <p className="text-xs text-fg-3">{genetAvailable ? '资源池为空，或队列尚未创建' : 'Genet 不可用，等待集群数据'}</p>
        </div>
      </section>
    )
  }
  return (
    <section className="flex h-full min-w-0 flex-col gap-3 rounded-lg border border-line-soft bg-surface-2/25 p-4" aria-label="设备">
      <SectionHeading
        title="设备"
        meta={<span className="text-xs tabular-nums text-fg-3">{devices.length} 类资源</span>}
      />
      {selectorWarning ? (
        <div
          data-testid="pool-selector-warning"
          className="flex items-start gap-2 rounded-md border border-warn/25 bg-warn-chip/40 px-3 py-2 text-xs leading-5 text-fg-2"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warn-text" aria-hidden />
          <span>
            <span className="font-medium text-fg">自动识别池节点：</span>
            {selectorWarning}
          </span>
        </div>
      ) : null}
      <div className="grid flex-1 content-start gap-2.5 sm:grid-cols-2" aria-label="设备数量">
        {devices.map((d) => (
          <DeviceTile key={d.type} device={d} />
        ))}
      </div>
    </section>
  )
}

function DeviceTile({ device: d }: { device: DeviceView }) {
  const status = resourceStatus(d)
  const mismatchTip = d.mismatch
    ? `Genet 记录的物理数量与集群节点上报的数量不一致；两个来源的数据都保留，不自动判断哪个正确`
    : undefined
  const ratio = d.allocated >= 0 && d.physical > 0 ? Math.min(d.allocated / d.physical, 1) : null
  const over = d.overused || (d.allocated >= 0 && d.physical > 0 && d.allocated > d.physical)
  const barTone = over || status.tone === 'err' ? 'bg-danger' : status.tone === 'warn' ? 'bg-warn' : 'bg-success'
  return (
    <div data-testid={`pool-device-${d.short}`} className="flex min-w-0 flex-col gap-2 rounded-md border border-line-soft bg-surface p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="min-w-0 truncate text-sm font-medium text-fg">{d.short}</span>
          {d.is_share ? <Tag mono>份额</Tag> : null}
        </div>
        <Badge tone={status.tone}>{status.label}</Badge>
      </div>
      {d.mismatch ? (
        <p title={mismatchTip} className="text-2xs leading-4 text-warn-text" data-testid="pool-mismatch">
          数据来源不一致
        </p>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
        <span
          className={cn(
            'text-xl font-semibold leading-7 tabular-nums tracking-tight',
            status.tone === 'err' ? 'text-danger-text' : status.tone === 'warn' ? 'text-warn-text' : 'text-fg',
          )}
          title={d.schedulable < 0 ? UNKNOWN_TITLE : undefined}
        >
          {formatResourceValue(d, d.schedulable)}
        </span>
        <span className="text-2xs text-fg-3">可用</span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-2xs tabular-nums text-fg-3">
        <span>
          已用{' '}
          <span className="text-fg-2" title={d.allocated < 0 ? UNKNOWN_TITLE : undefined}>
            {formatResourceValue(d, d.allocated)}
          </span>{' '}
          / {formatResourceValue(d, d.physical)}
        </span>
        <span title={d.quota < 0 ? UNKNOWN_TITLE : undefined}>配额 {formatResourceValue(d, d.quota)}</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-3" aria-hidden>
        {ratio !== null ? <div className={cn('h-full rounded-full', barTone)} style={{ width: `${Math.round(ratio * 100)}%` }} /> : null}
      </div>
    </div>
  )
}


/* ================================================================ 队列（两个口径分列，§2.7） */

function QueueSection({ pool }: { pool: PoolStatus }) {
  const p = pool.pool
  const genetDown = !pool.sources.genet.available
  const k8sDown = !pool.sources.k8s.available
  const counts = [
    { label: '运行中', genet: p.workloads.genet.running, k8s: p.workloads.k8s.running, title: undefined },
    { label: '排队中', genet: p.workloads.genet.inqueue, k8s: p.workloads.k8s.inqueue, title: '已进入队列，等待调度' },
    { label: '等待入队', genet: p.workloads.genet.pending, k8s: p.workloads.k8s.pending, title: '尚未进入队列，等待排队' },
    { label: '未知', genet: p.workloads.genet.unknown, k8s: p.workloads.k8s.unknown, title: undefined },
  ]
  const diff = p.workloads.genet.inqueue + p.workloads.genet.pending - (p.workloads.k8s.inqueue + p.workloads.k8s.pending)
  const known = genetDown || k8sDown ? false : p.workloads.genet.inqueue >= 0 && p.workloads.k8s.inqueue >= 0
  const stateZh = p.queue_state === 'Open' ? '开放' : p.queue_state === 'Closed' ? '已关闭' : p.queue_state === 'Closing' ? '关闭中' : p.queue_state || ''
  const queueName = genetDown ? '—' : p.queue_present === false ? `${p.queue || '—'}` : p.queue || '—'

  return (
    <section
      data-testid="pool-queue"
      className="flex h-full min-w-0 flex-col gap-3 rounded-lg border border-line-soft bg-surface-2/25 p-4"
      aria-label="队列"
    >
      <SectionHeading
        title="队列"
        meta={
          <>
            {p.overused ? <Badge tone="err">超用</Badge> : null}
            <span className="text-xs tabular-nums text-fg-3">{p.type || '—'}</span>
          </>
        }
      />
      <div className="flex min-w-0 flex-1 flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-2xs text-fg-3">队列名称</div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <Tag mono data-testid="pool-queue-name" className="h-6 max-w-full truncate px-2 text-xs text-fg">
                {queueName}
              </Tag>
              {genetDown ? (
                <Badge tone="warn">暂不可用</Badge>
              ) : p.queue_present === false ? (
                <Badge tone="warn">尚未创建</Badge>
              ) : (
                <Badge tone={p.queue_state === 'Open' ? 'ok' : 'warn'}>{stateZh || '—'}</Badge>
              )}
            </div>
          </div>
          <dl className="grid shrink-0 grid-cols-2 gap-x-6 gap-y-1 text-right">
            <div>
              <dt className="text-2xs text-fg-3">调度器</dt>
              <dd className="mt-0.5 text-xs text-fg-2">{k8sDown ? '—' : p.scheduler || '—'}</dd>
            </div>
            <div>
              <dt className="text-2xs text-fg-3">池节点</dt>
              <dd className="mt-0.5 text-xs tabular-nums text-fg-2">
                {num(p.nodes.ready)}/{num(p.nodes.total)}
              </dd>
            </div>
          </dl>
        </div>

        {!genetDown && p.queue_present === false ? (
          <p className="rounded-md bg-warn-chip/40 px-3 py-2 text-xs leading-5 text-fg-2">
            资源池 {p.type || '—'} 尚未创建队列 {p.queue || '—'}，这不代表队列空闲。
          </p>
        ) : null}

        <div className="text-xs" role="table" aria-label="任务数量（两个数据源）">
          <div className="grid grid-cols-[minmax(0,1fr)_4rem_4rem] items-center gap-x-2 text-2xs text-fg-3" role="row">
            <span role="columnheader" className="py-1" title="Genet 统计整个队列；集群只统计本资源池、按池队列过滤后的任务。两个数不能相加。">
              任务数量
            </span>
            <span role="columnheader" className="py-1 text-right" title="Genet：整个 Volcano 队列的任务数">
              Genet
            </span>
            <span role="columnheader" className="py-1 text-right" title="集群：本资源池内、按池队列过滤后的任务数">
              集群
            </span>
          </div>
          {counts.map((c) => (
            <div key={c.label} className="grid grid-cols-[minmax(0,1fr)_4rem_4rem] items-center gap-x-2 border-t border-line-soft/70 py-2 tabular-nums" role="row">
              <span role="cell" className="text-fg-2" title={c.title}>
                {c.label}
              </span>
              <span role="cell" className="text-right font-medium text-fg" title={c.genet < 0 ? UNKNOWN_TITLE : undefined}>
                {num(c.genet)}
              </span>
              <span role="cell" className="text-right font-medium text-fg" title={c.k8s < 0 ? UNKNOWN_TITLE : undefined}>
                {num(c.k8s)}
              </span>
            </div>
          ))}
        </div>
        {known && diff !== 0 ? (
          <p className="-mt-1 text-2xs text-fg-3" data-testid="pool-workload-diff">
            两个来源相差 {Math.abs(diff)}（统计范围不同）。
          </p>
        ) : null}
        {!k8sDown && p.nodes.names?.length ? (
          <details className="group text-xs text-fg-3">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 hover:text-fg-2 [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" aria-hidden />
              节点名单（{p.nodes.names.length}）
            </summary>
            <p className="mt-1.5 break-all font-mono text-2xs leading-5">{p.nodes.names.join(', ')}</p>
          </details>
        ) : null}
      </div>
    </section>
  )
}

/* ================================================================ 节点资源矩阵 */

interface NodeResourceColumn extends ResourceRef {
  label: string
}

function NodeResourceCell({
  nodeName,
  column,
  resource,
}: {
  nodeName: string
  column: NodeResourceColumn
  resource: NodeResourceValue | undefined
}) {
  const total = resource?.total ?? 0
  if (!resource || total <= 0) {
    return (
      <TD className="align-top">
        <span className="text-xs tabular-nums text-fg-3" title="该节点没有这类资源">
          0
        </span>
      </TD>
    )
  }
  const available = resource.available
  const used = resource.used
  const exhausted = available === 0 || (used >= 0 && used >= total)
  const tight = available > 0 && available / total <= 0.1
  const ratio = used >= 0 ? Math.min(used / total, 1) : null
  return (
    <TD className="align-top" data-testid={`pool-node-${nodeName}-${column.type}`}>
      <div className="flex min-w-[6.5rem] flex-col gap-1.5">
        <div
          className="flex items-baseline gap-1 whitespace-nowrap tabular-nums"
          title={`可用 ${available < 0 ? '—' : formatResourceValue(resource, available)}，已用 ${used < 0 ? '—' : formatResourceValue(resource, used)}，总量 ${formatResourceValue(resource, total)}`}
        >
          <span className={cn('text-xs font-medium', available < 0 ? 'text-fg-3' : exhausted ? 'text-danger-text' : tight ? 'text-warn-text' : 'text-fg')}>
            {formatResourceValue(resource, available)}
          </span>
          <span className="text-2xs text-fg-3">/ {formatResourceValue({ ...column, type: resource.type, group: resource.group ?? column.group, unit: resource.unit ?? column.unit }, total)}</span>
        </div>
        <div className="h-1 w-full overflow-hidden rounded-full bg-surface-3" aria-hidden>
          {ratio !== null ? (
            <div className={cn('h-full rounded-full', exhausted ? 'bg-danger' : tight ? 'bg-warn' : 'bg-success')} style={{ width: `${Math.round(ratio * 100)}%` }} />
          ) : null}
        </div>
      </div>
    </TD>
  )
}

function NodeResourcesSection({ pool }: { pool: PoolStatus }) {
  const p = pool.pool
  const k8sDown = !pool.sources.k8s.available
  const items = p.nodes.items ?? []
  const columns: NodeResourceColumn[] = p.devices
    .filter((device) => resourceGroupOf(device) !== 'share')
    .map((device) => ({
      type: device.type,
      label: device.short,
      group: resourceGroupOf(device),
      unit: resourceUnitOf(device),
    }))
  const seen = new Set(columns.map((column) => column.type))
  for (const node of items) {
    for (const resource of node.resources) {
      if (seen.has(resource.type)) continue
      seen.add(resource.type)
      columns.push({
        type: resource.type,
        label: resource.type,
        group: resource.group ?? resourceGroupOf(resource),
        unit: resource.unit ?? resourceUnitOf(resource),
      })
    }
  }

  return (
    <section className="rounded-lg border border-line-soft bg-surface p-4" aria-label="节点资源" data-testid="pool-node-resources">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-fg">节点资源</h3>
          <p className="mt-1 text-2xs leading-4 text-fg-3">
            每格：单节点可用 / 总量。单节点同时满足全部资源需求，部署才可能被调度。
          </p>
        </div>
        <span className="text-xs tabular-nums text-fg-3">{items.length} 个节点</span>
      </div>
      {items.length === 0 ? (
        <p className="mt-4 rounded-md border border-dashed border-line bg-surface-2/30 px-3 py-4 text-xs text-fg-3">
          {k8sDown ? '集群观测暂不可用，暂无节点资源。' : '当前没有池节点资源数据。'}
        </p>
      ) : (
        <div className="mt-3">
          <TableWrap>
            <Table>
              <THead>
                <TR className="hover:bg-transparent">
                  <TH className="whitespace-nowrap">节点</TH>
                  {columns.map((column) => (
                    <TH key={column.type} className="whitespace-nowrap" title={column.type}>
                      {column.label}
                    </TH>
                  ))}
                </TR>
              </THead>
              <TBody>
                {items.map((node) => {
                  const byType = new Map(node.resources.map((resource) => [resource.type, resource]))
                  return (
                    <TR key={node.name} data-testid={`pool-node-${node.name}`}>
                      <TD className="align-top">
                        <div className="flex min-w-[8rem] flex-col gap-1">
                          <span className="font-mono text-xs text-fg">{node.name}</span>
                          <span className={cn('inline-flex items-center gap-1.5 text-2xs', node.ready ? 'text-success-text' : 'text-warn-text')}>
                            <span className={cn('size-1.5 shrink-0 rounded-full', node.ready ? 'bg-success' : 'bg-warn')} aria-hidden />
                            {node.ready ? '就绪' : '未就绪'}
                          </span>
                          {node.taints?.length ? (
                            <span className="w-fit text-2xs text-warn-text" title={node.taints.join('\n')}>
                              污点 {node.taints.length}
                            </span>
                          ) : null}
                        </div>
                      </TD>
                      {columns.map((column) => (
                        <NodeResourceCell key={column.type} nodeName={node.name} column={column} resource={byType.get(column.type)} />
                      ))}
                    </TR>
                  )
                })}
              </TBody>
            </Table>
          </TableWrap>
        </div>
      )}
    </section>
  )
}

/* ================================================================ 服务表 */

function ServiceSection({
  svcs,
  pool,
  onOpen,
}: {
  svcs: ServicesStatus | null
  pool: PoolStatus
  onOpen: (name: string) => void
}) {
  const genetDown = !pool.sources.genet.available
  const items = svcs?.items ?? []

  return (
    <div data-testid="pool-services" className="rounded-lg border border-line-soft bg-surface">
      <div data-testid="pool-services-heading" className="flex min-h-12 flex-wrap items-center gap-2.5 px-4 py-3 text-sm">
          <span className="font-semibold text-fg">服务</span>
          {genetDown ? (
            <span className="ml-auto text-xs text-fg-3">服务列表来自 Genet，暂不可用</span>
          ) : svcs && svcs.summary.total === 0 ? (
            <span className="ml-auto text-xs text-fg-3">当前无服务</span>
          ) : svcs && svcs.summary.total >= 0 ? (
            <span className="ml-auto text-xs tabular-nums text-fg-3">
              共 {svcs.summary.total} · 就绪 {svcs.summary.ready} · 阻塞 {svcs.summary.blocked}
              {svcs.summary.unknown > 0 ? ` · 未知 ${svcs.summary.unknown}` : ''}
            </span>
          ) : (
            <span className="ml-auto text-xs text-fg-3">数据暂不可用</span>
          )}
        </div>
        <div className="border-t border-line-soft p-4">
          <TableWrap>
          <Table>
            <THead>
              <TR className="hover:bg-transparent">
                <TH>名称</TH>
                <TH>命名空间</TH>
                <TH>状态</TH>
                <TH>服务地址</TH>
                <TH>Pod（就绪/总数）</TH>
                <TH>阻塞环节</TH>
                <TH>阻塞原因</TH>
                <TH>创建方</TH>
                <TH>
                  <span className="sr-only">打开</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {items.length === 0 ? (
                <TableEmpty colSpan={9}>
                  {svcs && svcs.summary.total === 0 ? '当前无服务（Genet 清单为空）' : '服务清单不可用'}
                </TableEmpty>
              ) : (
                items.map((s) => (
                  <TR
                    key={s.name}
                    data-testid="pool-service-row"
                    className="cursor-pointer"
                    /* 行只是鼠标热区：键盘 / 读屏入口是名称格里的按钮（规格：tr 不加 tabIndex，
                       否则每行多一个 Tab 站，而且读屏会把整行念成"可点"却不知道点了会怎样） */
                    onClick={() => onOpen(s.name)}
                  >
                    <TD className="font-mono text-fg">
                      <button
                        type="button"
                        aria-label={`查看服务 ${s.name} 详情`}
                        className="flex min-h-8 w-full items-center truncate text-left outline-none hover:text-primary-text hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
                        onClick={(event) => {
                          event.stopPropagation()
                          onOpen(s.name)
                        }}
                      >
                        {truncate(s.name, 28)}
                      </button>
                    </TD>
                    <TD>{s.namespace || '—'}</TD>
                    <TD>
                      <span className="text-xs text-fg-2">{s.status || '—'}</span>
                    </TD>
                    <TD>
                      <span
                        className={cn('text-xs', s.endpoint?.status === 'ready' ? 'text-fg-2' : 'text-warn-text')}
                        title={s.endpoint?.message || s.endpoint?.url || ''}
                      >
                        {s.endpoint?.status || '—'}
                      </span>
                    </TD>
                    <TD className="tabular-nums">
                      {s.pods.filter((p) => p.ready).length}/{s.pods.length}
                    </TD>
                    <TD>
                      {s.blocked ? (
                        <Badge tone="warn" data-testid="pool-blocked-badge">
                          {LAYER_LABEL[s.blocked.layer] ?? s.blocked.layer}
                        </Badge>
                      ) : (
                        <span className="text-xs text-fg-3">—</span>
                      )}
                    </TD>
                    <TD className="max-w-56">
                      <span className="block truncate text-xs text-fg-2" title={s.blocked?.hint || s.blocked?.reason || ''}>
                        {s.blocked?.hint || s.blocked?.reason || '—'}
                      </span>
                    </TD>
                    <TD>
                      {s.owned_by === 'argus' ? (
                        <span className="inline-flex items-center gap-1.5 text-xs text-fg-2" title="由 Argus 创建">
                          <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden />
                          Argus
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-xs text-fg-3" title="不是由 Argus 创建的">
                          <span className="size-1.5 shrink-0 rounded-full bg-fg-3" aria-hidden />
                          外部
                        </span>
                      )}
                    </TD>
                    <TD className="text-fg-3">
                      <ChevronRight className="size-4" aria-hidden />
                    </TD>
                  </TR>
                ))
              )}
            </TBody>
          </Table>
        </TableWrap>
        </div>
    </div>
  )
}

/* ================================================================ 阻塞面板 */

function BlockedSection({ blocked, sources }: { blocked: BlockedStatus | null; sources: ObserveSources }) {
  const items = blocked?.items ?? []
  const groups = new Map<string, BlockedItem[]>()
  for (const item of items) {
    const list = groups.get(item.layer) ?? []
    list.push(item)
    groups.set(item.layer, list)
  }
  const ordered = [...groups.entries()].sort((a, b) => (LAYER_RANK[a[0]] ?? 99) - (LAYER_RANK[b[0]] ?? 99))
  const anyDown = !sources.genet.available || !sources.k8s.available

  return (
    <div data-testid="pool-blocked" className="rounded-lg border border-line-soft bg-surface">
      <div data-testid="pool-blocked-heading" className="flex min-h-12 flex-wrap items-center gap-2.5 px-4 py-3 text-sm">
          <span className="font-semibold text-fg">阻塞原因</span>
          {anyDown ? (
            <span className="ml-auto text-xs text-fg-3">暂无法判断（不代表没有阻塞）</span>
          ) : items.length > 0 ? (
            <span className="ml-auto text-xs tabular-nums text-fg-3">{items.length} 条阻塞 · 可展开查看原始信息</span>
          ) : (
            <span className="ml-auto text-xs text-fg-3">当前没有发现阻塞</span>
          )}
      </div>
      <div className="flex flex-col gap-4 border-t border-line-soft p-4">
          {items.length === 0 ? (
            <p className="text-xs text-fg-3">{anyDown ? '数据源不可用，暂无法判断。' : '当前没有发现阻塞。'}</p>
          ) : ordered.map(([layer, list]) => (
            <div key={layer} className="flex flex-col gap-2">
              <div className="flex items-center gap-2 text-2xs text-fg-3">
                <span className="font-medium">{LAYER_LABEL[layer] ?? layer}</span>
                <span className="rounded-full bg-surface-2 px-1.5 py-0.5 tabular-nums text-fg-2">{list.length}</span>
              </div>
              <div className="flex flex-col gap-2">
                {list.map((item) => (
                  <BlockedRow key={`${item.subject}/${item.kind}/${item.namespace ?? ''}`} item={item} />
                ))}
              </div>
            </div>
          ))}
      </div>
    </div>
  )
}

function BlockedRow({ item }: { item: BlockedItem }) {
  const hint = item.blocked.hint?.trim()
  return (
    // 注意态用柔和底色 + 图标徽标表达，不再靠彩色左竖条
    <div data-testid="pool-blocked-item" className="rounded-lg border border-warn/20 bg-warn-chip/25 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="warn">{KIND_LABEL[item.kind] ?? item.kind}</Badge>
        {item.subject ? <span className="font-mono text-xs text-fg">{item.subject}</span> : <span className="text-xs text-fg-3">（池级）</span>}
        {item.namespace ? <span className="text-xs text-fg-3">{item.namespace}</span> : null}
        <span className="ml-auto">
          <CopyButton value={JSON.stringify(item.blocked, null, 2)} label="复制诊断 JSON" copiedLabel="已复制诊断 JSON" />
        </span>
      </div>
      {hint ? <p className="mt-1 text-xs leading-5 text-fg-2">{hint}</p> : null}
      {item.blocked.reason || item.blocked.evidence.length > 0 ? (
        <details className="group mt-1.5">
          <summary
            className="inline-flex h-8 cursor-pointer list-none items-center gap-1 text-xs text-fg-3 hover:text-fg-2 [&::-webkit-details-marker]:hidden"
            data-testid="pool-evidence-toggle"
          >
            <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" aria-hidden />
            查看原始诊断（原因{item.blocked.evidence.length > 0 ? `与 ${item.blocked.evidence.length} 条证据` : ''}）
          </summary>
          <div className="mt-1 flex flex-col gap-1.5">
            <p className="break-all font-mono text-xs leading-5 text-fg-3">
              <span className="text-fg-2">原因原文：</span>
              {item.blocked.reason || '（无原文）'}
            </p>
            {item.blocked.evidence.length > 0 ? (
              <ul className="flex flex-col gap-1" data-testid="pool-evidence">
                {item.blocked.evidence.map((e, i) => (
                  <li key={i} className="font-mono text-xs leading-5 text-fg-3">
                    <span className="text-fg-2">[{e.source}]</span>
                    {e.at ? <span className="ml-1.5">{formatClock(e.at)}</span> : null}
                    <span className="ml-1.5 break-all">{e.text}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </details>
      ) : null}
    </div>
  )
}

/* ================================================================ 服务详情抽屉 */

function ServiceDrawer({ name, onClose }: { name: string; onClose: () => void }) {
  const [detail, setDetail] = useState<ServiceDetail | null>(null)
  const [error, setError] = useState<ApiErrorBody | null>(null)
  const [loading, setLoading] = useState(true)
  /** 「Genet 原始 JSON」是否展开：展开才挂 lazy 的 CodeMirror */
  const [rawOpen, setRawOpen] = useState(false)

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    api
      .getService(name)
      .then(
        (d) => {
          if (alive) {
            setDetail(d)
            setLoading(false)
          }
        },
        (err: unknown) => {
          if (alive) {
            setError(err as ApiErrorBody)
            setLoading(false)
          }
        },
      )
    return () => {
      alive = false
    }
  }, [name])

  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={<span className="font-mono">{name}</span>}
      description={detail ? `${detail.namespace} · ${detail.status || '—'} · ${detail.model || ''}` : undefined}
    >
      {loading ? <LoadingBlock /> : null}
      {!loading && error ? (
        <Banner tone="err" role="alert" title={error.code === 'NOT_FOUND' ? '服务不存在' : '详情加载失败'}>
          {error.message}
        </Banner>
      ) : null}
      {detail ? (
        <div className="flex flex-col gap-4" data-testid="pool-drawer">
          {detail.blocked ? (
            <div>
              <h4 className="mb-1 text-xs font-medium text-fg-3">为什么阻塞</h4>
              <BlockedRow item={{ layer: detail.blocked.layer, kind: detail.blocked.kind, subject: detail.name, namespace: detail.namespace, task_id: detail.task_id ?? '', blocked: detail.blocked }} />
            </div>
          ) : null}

          {detail.pods.length > 0 ? (
            <div>
              <h4 className="mb-1 text-xs font-medium text-fg-3">
                Pod（就绪/总数 {detail.pods.filter((p) => p.ready).length}/{detail.pods.length}）
              </h4>
              <TableWrap>
                <Table>
                  <THead>
                    <TR className="hover:bg-transparent">
                      <TH>名称</TH>
                      <TH>节点</TH>
                      <TH>运行阶段</TH>
                      <TH>等待原因</TH>
                    </TR>
                  </THead>
                  <TBody>
                    {detail.pods.map((p) => (
                      <TR key={p.name}>
                        <TD className="font-mono text-xs">{truncate(p.name, 32)}</TD>
                        <TD className="text-xs">{p.node || '未调度'}</TD>
                        <TD className="text-xs">{p.phase || '—'}</TD>
                        <TD className="text-xs">{p.waiting_reason || '—'}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              </TableWrap>
            </div>
          ) : null}

          {detail.podgroups.length > 0 ? (
            <div>
              <h4 className="mb-1 text-xs font-medium text-fg-3">调度状态（原始记录）</h4>
              <TableWrap>
                <Table>
                  <THead>
                    <TR className="hover:bg-transparent">
                      <TH>类型</TH>
                      <TH>状态</TH>
                      <TH>说明</TH>
                      <TH>时间</TH>
                    </TR>
                  </THead>
                  <TBody>
                    {detail.podgroups.flatMap((pg: PGItem) =>
                      (pg.conditions ?? []).map((c, i) => (
                        <TR key={`${pg.name}/${i}`}>
                          <TD className="text-xs">{c.type}</TD>
                          <TD className="text-xs">{c.status}</TD>
                          <TD className="max-w-72 break-all font-mono text-xs leading-5 text-fg-2">{c.message || c.reason || '—'}</TD>
                          <TD className="whitespace-nowrap text-xs text-fg-3">{c.last_transition_time ? formatClock(c.last_transition_time) : '—'}</TD>
                        </TR>
                      )),
                    )}
                  </TBody>
                </Table>
              </TableWrap>
            </div>
          ) : null}

          {detail.events.length > 0 ? (
            <div>
              <h4 className="mb-1 text-xs font-medium text-fg-3">集群事件（原始信息）</h4>
              <ul className="flex flex-col divide-y divide-line-soft">
                {detail.events.map((e, i) => (
                  <li key={i} className="border-l-[3px] border-warn py-1 pl-3">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-fg-3">
                      <Badge tone="warn">{e.reason}</Badge>
                      <span className="font-mono">{e.object}</span>
                      {e.count ? <span>×{e.count}</span> : null}
                      {e.last_time ? <span>{formatClock(e.last_time)}</span> : null}
                    </div>
                    <p className="mt-0.5 break-all font-mono text-xs leading-5 text-fg-2">{e.message}</p>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {detail.failure_message ? (
            <div>
              <h4 className="mb-1 text-xs font-medium text-fg-3">安装失败原因（Genet 返回的原始信息）</h4>
              <pre className="max-h-48 overflow-auto rounded-md bg-surface-2 px-3 py-2 font-mono text-xs leading-5 text-fg-2">
                {detail.failure_message}
              </pre>
            </div>
          ) : null}

          {detail.raw != null ? (
            /* 展开时才挂 CodeMirror（lazy chunk）：抽屉打开本身不该触发 424KB 的下载 */
            <details onToggle={(event) => setRawOpen(event.currentTarget.open)}>
              <summary className="inline-flex h-8 cursor-pointer list-none items-center gap-1 text-xs text-fg-3 hover:text-fg-2 [&::-webkit-details-marker]:hidden">
                <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" aria-hidden />
                查看原始数据（JSON）
              </summary>
              {rawOpen ? (
                <div className="mt-2 overflow-hidden rounded-md" data-testid="pool-drawer-raw">
                  <Suspense
                    fallback={
                      <pre className="max-h-48 overflow-auto rounded-md bg-surface-2 px-3 py-2 font-mono text-xs leading-5 text-fg-2">
                        {JSON.stringify(detail.raw, null, 2)}
                      </pre>
                    }
                  >
                    <RawJsonViewer value={JSON.stringify(detail.raw, null, 2)} />
                  </Suspense>
                </div>
              ) : null}
            </details>
          ) : null}
        </div>
      ) : null}
    </Drawer>
  )
}
