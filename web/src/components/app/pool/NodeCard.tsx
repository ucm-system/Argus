import { cn } from '@/lib/utils'
import { Tag } from '@/components/ui/badge'
import { CardBlocks } from './CardBlocks'
import {
  UNKNOWN_TITLE,
  formatBytes,
  formatResourceValue,
  nodeAccelerators,
  nodeHugepages,
  nodeNuma,
  nodeUtilization,
  num,
  poolTypeLabel,
  resourceGroupOf,
  visiblePoolLabels,
  visibleTaints,
  type NodeAcceleratorView,
  type PoolNode,
} from './model'

/**
 * 节点卡（独占池语义）。
 *
 * 整张卡是一个原生 <button>：键盘 Tab 可达、Enter/Space 打开节点详情抽屉；
 * 卡内不放任何嵌套可交互控件（持有者用原生 title + 内联摘要，完整列表在抽屉里）。
 * 不出现「可分配 / 份额 / Pod 槽位 / 每卡最多 N Pod / 自动调度」等共享池或调度语义。
 *
 * 密度：面向 2xl（≥1536px）一行四列、约 300px 宽的卡片做紧凑排版——
 * 元信息统一 12px/16px 行高；CPU/内存改为两条单行读数；大页改为 inline chips；
 * NUMA 合并到底部一行。所有数值、未知态、title / aria-label 与 data-testid 保持不变。
 */

export interface NodeCardProps {
  node: PoolNode
  /** 池类型（pool.type），用于池标签缺省时的兜底 chip。 */
  poolType?: string
  onOpen: () => void
}

function findResource(node: PoolNode, group: 'cpu' | 'memory') {
  return (node.resources ?? []).find((resource) => resourceGroupOf(resource) === group)
}

function ringTone(ratio: number | null): 'ok' | 'warn' | 'danger' | 'unknown' {
  if (ratio == null) return 'unknown'
  if (ratio >= 0.9) return 'danger'
  if (ratio >= 0.75) return 'warn'
  return 'ok'
}

const RING_TEXT: Record<'ok' | 'warn' | 'danger' | 'unknown', string> = {
  ok: 'text-fg',
  warn: 'text-warn-text',
  danger: 'text-danger-text',
  unknown: 'text-fg-3',
}

/** 利用率环走克制单色：正常态用中性墨色，只有紧张/已满才用低饱和语义色；不再使用渐变。 */
const RING_STROKE: Record<'ok' | 'warn' | 'danger' | 'unknown', string> = {
  ok: 'var(--color-fg-3)',
  warn: 'var(--color-warn-text)',
  danger: 'var(--color-danger-text)',
  unknown: 'var(--color-line-strong)',
}

export function UtilizationRing({ node }: { node: PoolNode }) {
  const util = nodeUtilization(node)
  const tone = ringTone(util.ratio)
  const radius = 20
  const circumference = 2 * Math.PI * radius
  const clamped = util.ratio == null ? 0 : Math.min(Math.max(util.ratio, 0), 1)

  return (
    <span
      role="img"
      aria-label={
        util.ratio == null
          ? `节点 ${node.name} 总体利用率未知`
          : `节点 ${node.name} 总体利用率 ${util.label}，取自 ${util.resourceType} 的已用/总量`
      }
      title={util.detail}
      data-testid={`pool-node-util-${node.name}`}
      data-ratio={util.ratio == null ? undefined : clamped}
      className="relative inline-flex size-11 shrink-0 items-center justify-center"
    >
      <svg viewBox="0 0 48 48" className="size-11 -rotate-90" aria-hidden focusable="false">
        <circle cx="24" cy="24" r={radius} fill="none" stroke="var(--color-surface-3)" strokeWidth="3.5" />
        {util.ratio != null ? (
          <circle
            cx="24"
            cy="24"
            r={radius}
            fill="none"
            stroke={RING_STROKE[tone]}
            strokeWidth="3.5"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={circumference * (1 - clamped)}
          />
        ) : null}
      </svg>
      <span className={cn('absolute inset-0 flex items-center justify-center text-2xs font-semibold leading-none tabular-nums tracking-tight', RING_TEXT[tone])}>
        {util.ratio == null ? '—' : `${util.percent}%`}
      </span>
    </span>
  )
}

/** 单行资源读数：剩余值 + 已用 / 总量；未知值仍为 —，不造 0。 */
function ResourceGauge({ label, resource }: { label: string; resource?: PoolNode['resources'][number] }) {
  if (!resource) {
    return (
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-2xs leading-4">
        <span className="shrink-0 text-fg-3">{label}</span>
        <span className="ml-auto text-fg-3" title={UNKNOWN_TITLE}>
          —
        </span>
      </span>
    )
  }
  const unknown = resource.available < 0
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-2xs leading-4">
      <span className="shrink-0 text-fg-3">{label}</span>
      <span className="ml-auto min-w-0 tabular-nums">
        <span
          className={cn('font-semibold', unknown ? 'text-fg-3' : 'text-fg')}
          title={unknown ? UNKNOWN_TITLE : undefined}
        >
          {formatResourceValue(resource, resource.available)}
        </span>
        <span className="ml-1.5 text-fg-3">
          已用{' '}
          <span className="text-fg-2" title={resource.used < 0 ? UNKNOWN_TITLE : undefined}>
            {formatResourceValue(resource, resource.used)}
          </span>{' '}
          / {formatResourceValue(resource, resource.total)}
        </span>
      </span>
    </span>
  )
}

function AcceleratorRow({ nodeName, acc }: { nodeName: string; acc: NodeAcceleratorView }) {
  const holders = acc.holders ?? []
  const holdersTitle = holders
    .map((h) => `${h.namespace}/${h.pod}${h.service ? `（${h.service}）` : ''} 请求 ${h.requested} 卡`)
    .join('\n')
  return (
    <span
      className="flex min-w-0 flex-col gap-1 rounded-lg border border-line-soft bg-surface-2/30 px-2 py-1.5"
      data-testid={`pool-node-acc-${nodeName}-${acc.type}`}
    >
      <span className="flex min-w-0 items-baseline gap-1.5">
        <span className="min-w-0 truncate text-2xs font-medium leading-4 text-fg" title={acc.type}>
          {acc.short || acc.type}
        </span>
      </span>
      <CardBlocks acc={acc} />
      {holders.length > 0 ? (
        <span
          className="flex min-w-0 flex-col border-t border-line-soft pt-1 text-2xs leading-4 text-fg-2"
          title={holdersTitle}
        >
          <span className="text-fg-3">持有者</span>
          {holders.slice(0, 2).map((holder) => (
            <span
              key={`${holder.namespace}/${holder.pod}`}
              className="flex min-w-0 items-baseline justify-between gap-2 font-mono"
              title={`${holder.namespace}/${holder.pod}${holder.service ? `（${holder.service}）` : ''} 请求 ${holder.requested} 卡`}
            >
              <span className="min-w-0 truncate">{holder.namespace}/{holder.pod}</span>
              <span className="shrink-0 font-sans text-fg-3">×{holder.requested}</span>
            </span>
          ))}
          {holders.length > 2 ? <span className="truncate text-fg-3">等 {holders.length} 个持有者</span> : null}
        </span>
      ) : null}
    </span>
  )
}

/** 大页：紧凑 inline chips（剩余可申请 / 总量并排；0 与未知仍分开表达）。 */
function HugepagesBlock({ node }: { node: PoolNode }) {
  const hugepages = nodeHugepages(node)
  if (hugepages.length === 0) return null
  return (
    <span
      className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-2xs leading-4 tabular-nums"
      data-testid={`pool-node-hugepages-${node.name}`}
    >
      <span className="shrink-0 font-medium text-fg-3">大页</span>
      {hugepages.map((hp) => (
        <span
          key={hp.size}
          className="inline-flex min-w-0 items-baseline gap-1 whitespace-nowrap"
          title={`${hp.size}：剩余可申请 ${formatBytes(hp.available)} / 总量 ${formatBytes(hp.total)}${hp.available < 0 ? `（${UNKNOWN_TITLE}）` : ''}`}
        >
          <span className="font-mono text-fg-3">{hp.size}</span>
          <span
            className={cn('font-medium', hp.available === 0 ? 'text-danger-text' : hp.available < 0 ? 'text-fg-3' : 'text-fg')}
            title={hp.available < 0 ? UNKNOWN_TITLE : undefined}
          >
            {formatBytes(hp.available)}
          </span>
          <span className="text-fg-3"> / {formatBytes(hp.total)}</span>
        </span>
      ))}
    </span>
  )
}

/** NUMA：只有确实上报了 zones 才显示。 */
export function NumaBlock({ node }: { node: PoolNode }) {
  const numa = nodeNuma(node)
  if (!numa.reported || (numa.zones ?? []).length === 0) return null
  return (
    <span
      className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-2xs leading-4 tabular-nums"
      data-testid={`pool-node-numa-${node.name}`}
    >
      <span className="shrink-0 font-medium text-fg-3">NUMA</span>
      {numa.zones.map((zone) => (
        <span key={zone.name} className="inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-fg-3">
          <span className="font-mono text-fg-2">{zone.name}</span>
          {zone.resources.map((resource) => (
            <span key={resource.type}>
              {shortResourceLabel(resource.type)} 可用{' '}
              <span className="text-fg-2">{formatResourceValue(resource, resource.available)}</span>
            </span>
          ))}
        </span>
      ))}
    </span>
  )
}

function shortResourceLabel(type: string): string {
  if (type === 'cpu') return 'CPU'
  if (type === 'memory') return '内存'
  return type
}

export function NodeCard({ node, poolType, onOpen }: NodeCardProps) {
  const util = nodeUtilization(node)
  // 内部 node-pool 标签与 Genet 内部池污点不进入界面（用户不应感知 non-shared-pool）。
  // 卡片只留可读的「独占池」等标签；genet.io/pool=genet-exclusive 属于冗余技术值，仍保留在节点详情里。
  const labels = visiblePoolLabels(node).filter(([key]) => key.trim().toLowerCase() !== 'genet.io/pool')
  const accelerators = nodeAccelerators(node)
  const cpu = findResource(node, 'cpu')
  const memory = findResource(node, 'memory')
  const taints = visibleTaints(node)
  const hasLowerDetails =
    nodeHugepages(node).length > 0 || (nodeNuma(node).reported && (nodeNuma(node).zones ?? []).length > 0)
  const acceleratorSummary = accelerators
    .map((acc) => `${acc.short || acc.type} 空闲 ${num(acc.idle)} / 总 ${num(acc.total)} 卡`)
    .join('，')

  return (
    <button
      type="button"
      data-testid={`pool-node-card-${node.name}`}
      data-argus-glass="card"
      data-ready={node.ready ? 'true' : 'false'}
      data-util={util.ratio == null ? undefined : Math.round(util.ratio * 1000) / 1000}
      aria-label={`查看节点 ${node.name} 详情：${node.ready ? '已就绪' : '未就绪'}${node.ip ? `，IP ${node.ip}` : ''}，总体利用率 ${util.label}${acceleratorSummary ? `，${acceleratorSummary}` : ''}`}
      onClick={onOpen}
      className={cn(
        'group relative flex h-full w-full min-w-0 flex-col gap-2 rounded-xl border border-line bg-surface p-3 text-left text-fg shadow-xs outline-none',
        'transition-colors duration-150 ease-out motion-reduce:transition-none',
        'hover:border-line-strong hover:bg-surface-2/30',
        'focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
      )}
    >
      {/* 头部：节点名 / 状态 / 污点 + IP / 池标签 + 利用率环 */}
      <span className="flex min-w-0 items-start justify-between gap-2">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span className="truncate font-mono text-xs font-semibold leading-4 tracking-tight text-fg">{node.name}</span>
            <span className={cn('inline-flex items-center gap-1 text-2xs font-medium leading-4', node.ready ? 'text-success-text' : 'text-warn-text')}>
              <span className={cn('size-1.5 shrink-0 rounded-full', node.ready ? 'bg-success' : 'bg-warn')} aria-hidden />
              {node.ready ? '已就绪' : '未就绪'}
            </span>
            {taints.length > 0 ? (
              <Tag className="h-[18px] border-warn/30 bg-warn-chip/60 px-1 text-2xs leading-none text-warn-text" title={`节点污点：\n${taints.join('\n')}`}>
                污点 {taints.length}
              </Tag>
            ) : null}
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span
              data-testid={`pool-node-ip-${node.name}`}
              className={cn('font-mono text-2xs leading-4', node.ip ? 'text-fg-2' : 'text-fg-3')}
              title={node.ip ? `节点 IP ${node.ip}` : undefined}
            >
              {node.ip || '—'}
            </span>
            {labels.length > 0 ? (
              labels.map(([key, value]) => {
                // 池类型标签翻成用户可读的「独占池」，其余保留节点标签原值（title 里总能看 key=value）。
                const readable = key.toLowerCase().endsWith('pool-type') ? poolTypeLabel(value) : value
                return (
                  <Tag key={key} mono title={`${key}=${value}`} className="h-[18px] max-w-[10rem] truncate px-1.5 text-2xs leading-none">
                    {readable}
                  </Tag>
                )
              })
            ) : (
              <Tag className="h-[18px] px-1.5 text-2xs leading-none">
                {poolTypeLabel(poolType)}
              </Tag>
            )}
          </span>
        </span>
        <UtilizationRing node={node} />
      </span>

      {/* CPU / 内存剩余：两条单行读数，保证 4 列窄卡里「已用 / 总量」完整可见 */}
      <span className="flex min-w-0 flex-col gap-1 rounded-lg border border-line-soft bg-surface-2/40 px-2 py-1.5">
        <ResourceGauge label="CPU" resource={cpu} />
        <ResourceGauge label="内存" resource={memory} />
      </span>

      {/* 加速卡：每类一行，块 + 计数 + 持有者摘要（图例由节点区统一展示） */}
      {accelerators.length > 0 ? (
        <span className="flex min-w-0 flex-col gap-1.5">
          {accelerators.map((acc) => (
            <AcceleratorRow key={acc.type} nodeName={node.name} acc={acc} />
          ))}
        </span>
      ) : null}

      {/* 大页 inline chips / NUMA 一行：统一收进底部信息区 */}
      {hasLowerDetails ? (
        <span className="flex min-w-0 flex-col gap-0.5 border-t border-line-soft pt-1.5">
          <HugepagesBlock node={node} />
          <NumaBlock node={node} />
        </span>
      ) : null}

    </button>
  )
}
