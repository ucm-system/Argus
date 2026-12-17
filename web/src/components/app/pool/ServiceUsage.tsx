import { Cpu, MemoryStick } from 'lucide-react'
import type { ServiceItem } from '@/api/types'
import { Badge, Tag } from '@/components/ui/badge'
import { Table, TableWrap, TBody, TD, TH, THead, TR } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import {
  formatBytes,
  formatResourceValue,
  type PoolNode,
  poolNodeCapacity,
  requestEntries,
  serviceResourceUsage,
  type ServiceResourceUsage,
} from './model'

/**
 * 服务（Genet 部署 / Helm release）在池节点上的资源占用。
 *
 * 数据来源：池节点 `pods[].requests` —— 按服务名匹配 Pod（pod.release / 同名 Pod / 名称前缀），
 * 汇总 CPU、内存、加速卡与大页请求；**不是**监控里的实际用量（K8s requests 汇总）。
 * 节点上匹配不到 Pod 时显示「未匹配到池节点 Pod」，不造 0；K8s 不可达显示「暂不可用」。
 */

function formatCpuMilli(value: number): string {
  return formatResourceValue({ type: 'cpu', group: 'cpu', unit: 'millicores' }, value)
}

function acceleratorBreakdown(usage: Pick<ServiceResourceUsage, 'accelerators'>): string {
  if (usage.accelerators.length === 0) return '无加速卡请求'
  return usage.accelerators.map((acc) => `${acc.short} ×${acc.count} 卡`).join(' · ')
}

function hugepageBreakdown(usage: Pick<ServiceResourceUsage, 'hugepages'>): string {
  return usage.hugepages.map((hp) => `${hp.size} ${formatBytes(hp.bytes)}`).join(' · ')
}

function usageTooltip(usage: ServiceResourceUsage): string {
  const lines = [
    `池节点上匹配到 ${usage.pods.length} 个 Pod（${usage.readyPods} 个就绪）`,
    `节点：${usage.nodes.join('、') || '—'}`,
    `资源请求：CPU ${formatCpuMilli(usage.cpuMilli)}、内存 ${formatBytes(usage.memoryBytes)}、${acceleratorBreakdown(usage)}`,
  ]
  if (usage.hugepages.length > 0) lines.push(`大页：${hugepageBreakdown(usage)}`)
  lines.push('按 Pod requests 汇总')
  return lines.join('\n')
}

const MAX_CARD_BLOCKS = 40

/**
 * 已占用加速卡色块：每张已请求的卡一块（按 Pod 请求汇总，不是物理卡位映射）。
 * 与节点卡的「已占用」同色（primary）；数量过多时截断并以「+N 张」说明，不画假块。
 */
export function UsedCardBlocks({ count, label }: { count: number; label: string }) {
  const shown = Math.min(Math.max(0, count), MAX_CARD_BLOCKS)
  return (
    <span
      role="img"
      aria-label={`${label} 已占用 ${count} 张`}
      data-testid="pool-service-acc-blocks"
      data-count={count}
      className="flex flex-wrap items-center gap-0.5"
    >
      {Array.from({ length: shown }, (_, index) => (
        <span
          key={index}
          aria-hidden
          title={`已占用卡 ${index + 1}（按 Pod 请求示意，非物理卡位映射）`}
          className="h-2 w-1.5 shrink-0 rounded-[2px] bg-primary/60"
        />
      ))}
      {count > shown ? <span className="ml-0.5 text-2xs tabular-nums text-fg-3">+{count - shown} 张</span> : null}
    </span>
  )
}

function UsageBar({
  icon: Icon,
  label,
  used,
  capacity,
  usedText,
  capacityText,
  testId,
}: {
  icon: typeof Cpu
  label: string
  used: number
  capacity: number
  usedText: string
  capacityText: string
  testId: string
}) {
  const known = capacity > 0
  const ratio = known ? Math.min(Math.max(used / capacity, 0), 1) : 0
  const percent = known ? Math.round((used / capacity) * 100) : null
  return (
    <div data-testid={testId} className="flex min-w-0 flex-col gap-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-2xs">
        <span className="inline-flex items-center gap-1 text-fg-3">
          <Icon className="size-3.5 shrink-0" aria-hidden />
          {label}
        </span>
        <span className="tabular-nums text-fg-2">
          <span className="font-semibold text-fg">{usedText}</span>
          <span className="text-fg-3"> / {capacityText}</span>
          {percent != null ? <span className="ml-1 tabular-nums text-fg-3">{percent}%</span> : null}
        </span>
      </div>
      <div
        className="h-1.5 w-full overflow-hidden rounded-full bg-surface-3"
        role="progressbar"
        aria-label={`${label} 占池节点`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        aria-valuetext={percent != null ? `${usedText} / ${capacityText}（${percent}%）` : '容量未知'}
      >
        {known ? (
          <div
            className={cn('h-full rounded-full', percent != null && percent >= 90 ? 'bg-warn/80' : 'bg-primary/55')}
            style={{ width: `${Math.round(ratio * 100)}%` }}
          />
        ) : null}
      </div>
    </div>
  )
}

/**
 * 服务卡片里的资源占用可视化：CPU / 内存进度条（池节点总量为分母）+ 按卡型的已占用卡块。
 */
export function ServiceUsageCard({
  service,
  nodes,
  k8sAvailable,
}: {
  service: ServiceItem
  nodes: PoolNode[]
  k8sAvailable: boolean
}) {
  const testId = `pool-service-usage-${service.name}`
  if (!k8sAvailable) return null
  const usage = serviceResourceUsage(service, nodes)
  if (usage.pods.length === 0) return null
  const poolCapacity = poolNodeCapacity(nodes)
  const MAX_NODE_CHIPS = 4
  const shownNodes = usage.nodes.slice(0, MAX_NODE_CHIPS)
  const hiddenNodes = usage.nodes.length - shownNodes.length

  return (
    <div data-testid={testId} className="flex min-w-0 flex-col gap-2.5" title={usageTooltip(usage)}>
      <div className="grid grid-cols-1 gap-x-5 gap-y-2 sm:grid-cols-2">
        <UsageBar
          icon={Cpu}
          label="CPU"
          used={usage.cpuMilli}
          capacity={poolCapacity.cpuMilli}
          usedText={formatCpuMilli(usage.cpuMilli)}
          capacityText={poolCapacity.cpuMilli > 0 ? formatCpuMilli(poolCapacity.cpuMilli) : '—'}
          testId={`pool-service-cpu-${service.name}`}
        />
        <UsageBar
          icon={MemoryStick}
          label="内存"
          used={usage.memoryBytes}
          capacity={poolCapacity.memoryBytes}
          usedText={formatBytes(usage.memoryBytes)}
          capacityText={poolCapacity.memoryBytes > 0 ? formatBytes(poolCapacity.memoryBytes) : '—'}
          testId={`pool-service-memory-${service.name}`}
        />
      </div>
      <div className="flex flex-wrap items-start gap-x-5 gap-y-2">
        {usage.accelerators.length > 0 ? (
          usage.accelerators.map((acc) => (
            <div
              key={acc.type}
              data-testid={`pool-service-acc-${service.name}-${acc.type}`}
              className="flex min-w-0 flex-col gap-1.5"
              title={acc.type}
            >
              <span className="flex flex-wrap items-baseline gap-x-1.5 text-xs">
                <span className="font-medium text-fg">{acc.short}</span>
                <span className="tabular-nums text-fg-2">×{acc.count} 卡</span>
              </span>
              <UsedCardBlocks count={acc.count} label={acc.short} />
            </div>
          ))
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-2xs text-fg-3">
        <span className="mr-1">节点</span>
        {shownNodes.map((node) => (
          <Tag key={node} mono title={`该服务有 Pod 运行在节点 ${node}`}>
            {node}
          </Tag>
        ))}
        {hiddenNodes > 0 ? (
          <Tag title={`全部节点：${usage.nodes.join('、')}`}>+{hiddenNodes} 个节点</Tag>
        ) : null}
        <span className="ml-auto whitespace-nowrap tabular-nums">
          {usage.pods.length} 个 Pod · {usage.readyPods} 就绪 · {usage.nodes.length} 个节点
        </span>
      </div>
    </div>
  )
}

/** 服务详情抽屉里的「池节点资源占用」：汇总 + 匹配到的 Pod 明细。 */
export function ServiceUsageDetail({
  service,
  nodes,
  k8sAvailable,
}: {
  service: ServiceItem
  nodes: PoolNode[]
  k8sAvailable: boolean
}) {
  const usage = serviceResourceUsage(service, nodes)
  if (!k8sAvailable) return null
  if (usage.pods.length === 0) return null
  return (
    <div data-testid="pool-service-drawer-usage" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="text-xs font-medium text-fg-3">池节点资源占用</h4>
      </div>
      <>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs" title={usageTooltip(usage)}>
            <Tag mono>CPU {formatCpuMilli(usage.cpuMilli)}</Tag>
            <Tag mono>内存 {formatBytes(usage.memoryBytes)}</Tag>
            {usage.accelerators.map((acc) => (
              <Tag key={acc.type} mono title={acc.type}>
                {acc.short} ×{acc.count} 卡
              </Tag>
            ))}
            {usage.hugepages.map((hp) => (
              <Tag key={hp.size} mono>
                大页 {hp.size} {formatBytes(hp.bytes)}
              </Tag>
            ))}
            <span className="text-2xs text-fg-3">
              {usage.pods.length} 个 Pod · {usage.readyPods} 就绪 · {usage.nodes.length} 个节点
            </span>
          </div>
          <TableWrap>
            <Table data-testid="pool-service-drawer-usage-pods">
              <THead>
                <TR className="hover:bg-transparent">
                  <TH>节点</TH>
                  <TH>Pod</TH>
                  <TH>状态</TH>
                  <TH>资源请求</TH>
                </TR>
              </THead>
              <TBody>
                {usage.pods.map((pod) => (
                  <TR key={`${pod.node}/${pod.namespace}/${pod.name}`}>
                    <TD className="whitespace-nowrap font-mono text-2xs text-fg-2">{pod.node}</TD>
                    <TD className="whitespace-nowrap font-mono text-2xs text-fg">
                      {pod.namespace}/{pod.name}
                    </TD>
                    <TD className="whitespace-nowrap">
                      <Badge tone={pod.ready ? 'ok' : 'warn'}>{pod.ready ? '就绪' : pod.waiting_reason || pod.phase || '未就绪'}</Badge>
                    </TD>
                    <TD className="text-2xs leading-5 text-fg-2">
                      {requestEntries(pod.requests)
                        .map((entry) => `${entry.label} ×${entry.value}`)
                        .join(' · ') || '—'}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </TableWrap>
      </>
    </div>
  )
}
