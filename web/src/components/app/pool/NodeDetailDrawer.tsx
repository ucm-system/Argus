import type { ReactNode } from 'react'
import { Badge, Tag } from '@/components/ui/badge'
import { Drawer } from '@/components/ui/drawer'
import { Table, TableWrap, TBody, TD, TH, THead, TR } from '@/components/ui/table'
import { cn, formatClock } from '@/lib/utils'
import type { PoolStatus, ServicesStatus } from '@/api/types'
import { CardBlocks, CardBlocksLegend } from './CardBlocks'
import {
  KIND_LABEL,
  UNKNOWN_TITLE,
  formatBytes,
  formatResourceValue,
  nodeAccelerators,
  nodeHugepages,
  nodeNuma,
  nodePods,
  nodeUtilization,
  num,
  poolTypeLabel,
  relatedServices,
  requestEntries,
  resourceGroupOf,
  visibleTaints,
  type PoolNode,
} from './model'

/**
 * 节点详情抽屉（点击节点卡打开；Radix Dialog 负责焦点陷阱 / Esc / 焦点归还）。
 *
 * 只展示该节点的客观快照与可追溯的关联：
 *  - 资源明细 / 加速卡（整卡计数 + 持有者，按 Pod 请求汇总）/ 大页 / NUMA / Pods；
 *  - 关联服务按 pod.release / 同名 Pod / Pod 名称前缀匹配，找不到如实说明「未关联」；
 *  - 内部池污点与内部 node-pool 标签不展示；调度队列与阻塞诊断不在此处（阻塞在服务 / Task 详情里）。
 */

function Section({
  title,
  meta,
  testId,
  children,
}: {
  title: string
  meta?: ReactNode
  testId?: string
  children: ReactNode
}) {
  return (
    <section data-testid={testId} className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-fg">{title}</h3>
        {meta ? <div className="text-2xs text-fg-3">{meta}</div> : null}
      </div>
      {children}
    </section>
  )
}

function Unknown({ value, title = UNKNOWN_TITLE }: { value: string; title?: string }) {
  if (value !== '—') return <>{value}</>
  return (
    <span className="text-fg-3" title={title}>
      —
    </span>
  )
}

function Identity({ node, pool, observedAt }: { node: PoolNode; pool: PoolStatus; observedAt?: string }) {
  const taints = visibleTaints(node)
  return (
    <dl data-testid="pool-node-drawer-identity" className="grid gap-x-6 gap-y-2 rounded-lg border border-line-soft bg-surface-2/30 p-4 text-xs sm:grid-cols-2">
      <div className="flex min-w-0 gap-2">
        <dt className="w-20 shrink-0 text-fg-3">节点</dt>
        <dd className="min-w-0 break-all font-mono text-fg">{node.name}</dd>
      </div>
      <div className="flex min-w-0 gap-2">
        <dt className="w-20 shrink-0 text-fg-3">IP</dt>
        <dd className={cn('min-w-0 break-all font-mono', node.ip ? 'text-fg' : 'text-fg-3')}>{node.ip || '—'}</dd>
      </div>
      <div className="flex min-w-0 gap-2">
        <dt className="w-20 shrink-0 text-fg-3">就绪状态</dt>
        <dd className="min-w-0">
          <Badge tone={node.ready ? 'ok' : 'warn'}>{node.ready ? '已就绪' : '未就绪'}</Badge>
        </dd>
      </div>
      <div className="flex min-w-0 gap-2">
        <dt className="w-20 shrink-0 text-fg-3">池类型</dt>
        <dd className="min-w-0 text-fg">{poolTypeLabel(pool.pool.type)}</dd>
      </div>
      {taints.length > 0 ? (
        <div className="flex min-w-0 gap-2 sm:col-span-2">
          <dt className="w-20 shrink-0 text-fg-3">污点</dt>
          <dd className="flex min-w-0 flex-col gap-1">
            {taints.map((taint, index) => (
              <span key={index} className="break-all font-mono text-warn-text">
                {taint}
              </span>
            ))}
          </dd>
        </div>
      ) : null}
      {observedAt ? (
        <div className="flex min-w-0 gap-2">
          <dt className="w-20 shrink-0 text-fg-3">快照时间</dt>
          <dd className="min-w-0 tabular-nums text-fg-2">
            <span title={observedAt}>{formatClock(observedAt)}</span>
          </dd>
        </div>
      ) : null}
    </dl>
  )
}

function ResourceTable({ node }: { node: PoolNode }) {
  const order = { cpu: 0, memory: 1, accelerator: 2, share: 3, other: 4 } as const
  const resources = [...(node.resources ?? [])].sort((a, b) => order[resourceGroupOf(a)] - order[resourceGroupOf(b)])
  if (resources.length === 0) return null
  return (
    <div data-testid="pool-node-drawer-resources">
      <TableWrap>
          <Table>
            <THead>
              <TR className="hover:bg-transparent">
                <TH>资源</TH>
                <TH className="text-right">已用</TH>
                <TH className="text-right">总量</TH>
                <TH className="text-right">可用</TH>
                <TH className="text-right">利用率</TH>
              </TR>
            </THead>
            <TBody>
              {resources.map((resource) => {
                const known = resource.used >= 0 && resource.total > 0
                const ratio = known ? Math.round((resource.used / resource.total) * 100) : null
                return (
                  <TR key={resource.type}>
                    <TD>
                      <div className="flex min-w-0 flex-col">
                        <span className="font-mono text-xs text-fg">{resource.type}</span>
                        <span className="text-2xs text-fg-3">{resourceGroupOf(resource) === 'cpu' ? 'CPU' : resourceGroupOf(resource) === 'memory' ? '内存' : resourceGroupOf(resource) === 'accelerator' ? '加速卡' : '其他'}</span>
                      </div>
                    </TD>
                    <TD className="text-right tabular-nums">
                      <Unknown value={formatResourceValue(resource, resource.used)} />
                    </TD>
                    <TD className="text-right tabular-nums">
                      <Unknown value={formatResourceValue(resource, resource.total)} />
                    </TD>
                    <TD className="text-right tabular-nums">
                      <Unknown value={formatResourceValue(resource, resource.available)} />
                    </TD>
                    <TD className="text-right tabular-nums text-fg-2">{ratio == null ? <span className="text-fg-3" title={UNKNOWN_TITLE}>—</span> : `${ratio}%`}</TD>
                  </TR>
                )
              })}
            </TBody>
          </Table>
      </TableWrap>
    </div>
  )
}

function AcceleratorDetail({ node }: { node: PoolNode }) {
  const accelerators = nodeAccelerators(node)
  if (accelerators.length === 0) return null
  return (
    <div data-testid="pool-node-drawer-accelerators" className="flex flex-col gap-3">
      {accelerators.map((acc) => (
        <div key={acc.type} data-testid={`pool-node-drawer-acc-${acc.type}`} className="flex flex-col gap-2.5 rounded-lg border border-line-soft bg-surface-2/30 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="text-sm font-medium text-fg" title={acc.type}>{acc.short || acc.type}</span>
            </div>
          </div>
          <CardBlocks acc={acc} />
          <CardBlocksLegend />
          {(acc.holders ?? []).length > 0 ? (
          <div className="border-t border-line-soft pt-2">
            <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-2xs font-medium text-fg-3">持有者</span>
            </div>
            <TableWrap>
                <Table>
                  <THead>
                    <TR className="hover:bg-transparent">
                      <TH>命名空间 / Pod</TH>
                      <TH>服务</TH>
                      <TH className="text-right">请求卡数</TH>
                    </TR>
                  </THead>
                  <TBody>
                    {(acc.holders ?? []).map((holder) => (
                      <TR key={`${holder.namespace}/${holder.pod}`}>
                        <TD className="whitespace-nowrap font-mono text-xs text-fg">
                          {holder.namespace}/{holder.pod}
                        </TD>
                        <TD className="text-xs text-fg-2">{holder.service || '—'}</TD>
                        <TD className="text-right tabular-nums text-fg">{holder.requested}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
            </TableWrap>
          </div>
          ) : null}
        </div>
      ))}
    </div>
  )
}

function HugepagesDetail({ node }: { node: PoolNode }) {
  const hugepages = nodeHugepages(node)
  if (hugepages.length === 0) return null
  return (
    <div data-testid="pool-node-drawer-hugepages">
      <TableWrap>
        <Table>
          <THead>
            <TR className="hover:bg-transparent">
              <TH>规格</TH>
              <TH className="text-right">总量</TH>
              <TH className="text-right">已用</TH>
              <TH className="text-right">剩余可申请</TH>
            </TR>
          </THead>
          <TBody>
            {hugepages.map((hp) => (
              <TR key={hp.size}>
                <TD>
                  <Tag mono>{hp.size}</Tag>
                </TD>
                <TD className="text-right tabular-nums text-fg-2">{formatBytes(hp.total)}</TD>
                <TD className="text-right tabular-nums">
                  <Unknown value={formatBytes(hp.used)} />
                </TD>
                <TD className="text-right tabular-nums">
                  <span className={cn('font-medium', hp.available === 0 ? 'text-danger-text' : hp.available < 0 ? 'text-fg-3' : 'text-fg')} title={hp.available < 0 ? UNKNOWN_TITLE : undefined}>
                    {formatBytes(hp.available)}
                  </span>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </TableWrap>
    </div>
  )
}

function NumaDetail({ node }: { node: PoolNode }) {
  const numa = nodeNuma(node)
  if (!numa.reported || (numa.zones ?? []).length === 0) return null
  return (
    <div data-testid="pool-node-drawer-numa" className="flex flex-col gap-2">
      {numa.zones.map((zone) => (
        <div key={zone.name} className="rounded-lg border border-line-soft bg-surface-2/30 p-3">
          <div className="mb-1.5 font-mono text-xs text-fg">{zone.name}</div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-2xs tabular-nums">
            {zone.resources.map((resource) => (
              <span key={resource.type} className="text-fg-3">
                {resource.type === 'cpu' ? 'CPU' : resource.type === 'memory' ? '内存' : resource.type} 可用{' '}
                <span className="text-fg-2">{formatResourceValue(resource, resource.available)}</span> / {formatResourceValue(resource, resource.total)}
              </span>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

function PodsDetail({ node }: { node: PoolNode }) {
  const pods = nodePods(node)
  return (
    <div data-testid="pool-node-drawer-pods">
      {pods.length === 0 ? (
        <p className="rounded-md border border-dashed border-line bg-surface-2/30 px-3 py-3 text-xs text-fg-3">
          暂无 Pod
        </p>
      ) : (
        <TableWrap>
          <Table>
            <THead>
              <TR className="hover:bg-transparent">
                <TH>命名空间</TH>
                <TH>Pod</TH>
                <TH>阶段</TH>
                <TH>就绪</TH>
                <TH>Release</TH>
                <TH>重启</TH>
                <TH>等待原因</TH>
                <TH>请求</TH>
              </TR>
            </THead>
            <TBody>
              {pods.map((pod) => {
                const requests = requestEntries(pod.requests)
                return (
                  <TR key={`${pod.namespace}/${pod.name}`} data-testid="pool-node-pod-row">
                    <TD className="text-xs text-fg-2">{pod.namespace || '—'}</TD>
                    <TD className="whitespace-nowrap font-mono text-xs text-fg">{pod.name}</TD>
                    <TD className="text-xs text-fg-2">{pod.phase || '—'}</TD>
                    <TD>
                      <Badge tone={pod.ready ? 'ok' : 'warn'}>{pod.ready ? '就绪' : '未就绪'}</Badge>
                    </TD>
                    <TD className="font-mono text-2xs text-fg-2">{pod.release || '—'}</TD>
                    <TD className="text-right tabular-nums text-xs text-fg-2">{num(pod.restarts)}</TD>
                    <TD className="text-xs text-warn-text">{pod.waiting_reason || '—'}</TD>
                    <TD>
                      {requests.length === 0 ? (
                        <span className="text-xs text-fg-3">—</span>
                      ) : (
                        <span className="flex flex-wrap items-center gap-1">
                          {requests.map((req) => (
                            <Tag
                              key={req.type}
                              mono={!req.accelerator}
                              title={`${req.type} 请求 ${req.value}`}
                              className={cn(req.accelerator && 'border-primary/25 bg-primary-chip text-primary-text')}
                            >
                              {req.label} ×{req.value}
                            </Tag>
                          ))}
                        </span>
                      )}
                    </TD>
                  </TR>
                )
              })}
            </TBody>
          </Table>
        </TableWrap>
      )}
    </div>
  )
}

export interface NodeDetailDrawerProps {
  node: PoolNode
  pool: PoolStatus
  svcs: ServicesStatus | null
  observedAt?: string
  onClose: () => void
}

export function NodeDetailDrawer({ node, pool, svcs, observedAt, onClose }: NodeDetailDrawerProps) {
  const util = nodeUtilization(node)
  const services = relatedServices(node, svcs)
  const sources = pool.sources
  const servicesKnown = svcs != null && sources.genet.available

  return (
    <Drawer
      open
      onClose={onClose}
      size="xl"
      title={<span className="font-mono">{node.name}</span>}
      description={
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>{node.ip || '—'}</span>
          <span className="inline-flex items-center gap-1.5">
            <span className={cn('size-1.5 shrink-0 rounded-full', node.ready ? 'bg-success' : 'bg-warn')} aria-hidden />
            {node.ready ? '已就绪' : '未就绪'}
          </span>
          <span>{poolTypeLabel(pool.pool.type)}</span>
          <span className="tabular-nums">总体利用率 {util.label}</span>
        </span>
      }
    >
      <div data-testid="pool-node-drawer" className="flex flex-col gap-6">
        <Identity node={node} pool={pool} observedAt={observedAt} />

        {(node.resources ?? []).length > 0 ? (
          <Section title="资源明细">
            <ResourceTable node={node} />
          </Section>
        ) : null}

        {nodeAccelerators(node).length > 0 ? (
          <Section title="加速卡">
            <AcceleratorDetail node={node} />
          </Section>
        ) : null}

        {nodeHugepages(node).length > 0 ? (
          <Section title="大页">
            <HugepagesDetail node={node} />
          </Section>
        ) : null}

        {nodeNuma(node).reported && (nodeNuma(node).zones ?? []).length > 0 ? (
          <Section title="NUMA">
            <NumaDetail node={node} />
          </Section>
        ) : null}

        <Section title="Pods">
          <PodsDetail node={node} />
        </Section>

        <Section title="关联服务" testId="pool-node-drawer-services">
          {!servicesKnown ? (
            <p className="rounded-md border border-dashed border-line bg-surface-2/30 px-3 py-3 text-xs text-fg-3">服务数据暂不可用，暂无法判断关联。</p>
          ) : services.length === 0 ? (
            <p className="rounded-md border border-dashed border-line bg-surface-2/30 px-3 py-3 text-xs text-fg-3">未关联到服务。</p>
          ) : (
            <div className="flex flex-col gap-2">
              {services.map(({ service, via }) => (
                <div key={service.name} data-testid="pool-node-drawer-service" className="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-lg border border-line-soft bg-surface-2/30 px-3 py-2.5 text-xs">
                  <span className="font-mono font-medium text-fg">{service.name}</span>
                  <span className="text-fg-3">{service.namespace || '—'}</span>
                  <span className="text-fg-2">{service.status || '—'}</span>
                  <span className="text-2xs text-fg-3">端点 {service.endpoint?.status || '—'}</span>
                  {service.blocked ? <Badge tone="warn">{KIND_LABEL[service.blocked.kind] ?? service.blocked.kind}</Badge> : null}
                  <span className="sr-only">{via}</span>
                </div>
              ))}
            </div>
          )}
        </Section>
      </div>
    </Drawer>
  )
}
