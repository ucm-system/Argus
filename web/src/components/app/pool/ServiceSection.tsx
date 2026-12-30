import { useMemo } from 'react'
import { ChevronRight } from 'lucide-react'
import type { PoolStatus, ServiceItem, ServicesStatus } from '@/api/types'
import { Badge } from '@/components/ui/badge'
import { cn, truncate } from '@/lib/utils'
import { LAYER_LABEL, exclusivePoolNodes, type PoolNode } from './model'
import { ServiceUsageCard } from './ServiceUsage'

/**
 * 服务区（Genet 部署 / Helm release）：节点区下方的服务卡片网格。
 *
 * 每个服务一张卡：名称 / 命名空间 / 创建方、状态 / 服务地址 / Pod 就绪、阻塞环节与提示、
 * 以及在池节点上的资源占用可视化（CPU / 内存用量条 + 已占用加速卡卡块 + 节点）。
 * 资源占用来自池节点 `pods[].requests` 汇总（非监控实际用量）；未匹配到 Pod 不造 0。
 */

function endpointLabel(status?: string | null): string {
  if (!status) return '—'
  if (status === 'ready') return '服务地址就绪'
  if (status === 'blocked') return '服务地址受阻'
  return `服务地址 ${status}`
}

function OwnerMark({ owner }: { owner: ServiceItem['owned_by'] }) {
  const argus = owner === 'argus'
  return (
    <span
      className={cn('inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-2xs', argus ? 'text-fg-2' : 'text-fg-3')}
      title={argus ? '由 Argus 创建' : '不是由 Argus 创建的'}
    >
      <span className={cn('size-1.5 shrink-0 rounded-full', argus ? 'bg-primary' : 'bg-fg-3')} aria-hidden />
      {argus ? 'Argus' : '外部'}
    </span>
  )
}

function ServiceCard({
  service,
  nodes,
  k8sAvailable,
  onOpen,
}: {
  service: ServiceItem
  nodes: PoolNode[]
  k8sAvailable: boolean
  onOpen: (name: string) => void
}) {
  const pods = service.pods ?? []
  const readyPods = pods.filter((pod) => pod.ready).length
  const endpoint = service.endpoint
  const endpointReady = endpoint?.status === 'ready'
  const hint = service.blocked?.hint?.trim() || service.blocked?.reason?.trim()

  return (
    <article
      data-testid="pool-service-row"
      data-argus-glass="card"
      onClick={() => onOpen(service.name)}
      className={cn(
        'group relative flex min-w-0 cursor-pointer flex-col gap-3 rounded-xl border border-line bg-surface p-4 text-left text-fg shadow-xs outline-none',
        'transition-colors duration-150 ease-out motion-reduce:transition-none',
        'hover:border-line-strong hover:bg-surface-2/30 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50',
      )}
    >
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            <button
              type="button"
              aria-label={`查看服务 ${service.name} 详情`}
              className="min-h-7 max-w-full truncate rounded-sm font-mono text-sm font-semibold tracking-tight text-fg outline-none hover:text-primary-text hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
              onClick={(event) => {
                event.stopPropagation()
                onOpen(service.name)
              }}
            >
              {truncate(service.name, 36)}
            </button>
            <span className="text-2xs text-fg-3">{service.namespace || '—'}</span>
            <OwnerMark owner={service.owned_by} />
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs">
            <span className="text-fg-2">{service.status || '—'}</span>
            <span className={cn('inline-flex items-center gap-1.5', endpointReady ? 'text-fg-2' : 'text-warn-text')}>
              <span className={cn('size-1.5 shrink-0 rounded-full', endpointReady ? 'bg-success' : 'bg-warn')} aria-hidden />
              {endpointLabel(endpoint?.status)}
            </span>
            <span className="tabular-nums text-fg-2" title="服务清单里的 Pod 就绪数 / 总数">
              Pod {readyPods}/{pods.length}
            </span>
          </div>
        </div>
        <ChevronRight className="mt-1 size-4 shrink-0 text-fg-3 transition-colors group-hover:text-fg-2" aria-hidden />
      </div>

      {endpoint?.url || endpoint?.message ? (
        <p
          className={cn('truncate font-mono text-2xs', endpointReady ? 'text-fg-3' : 'text-warn-text')}
          title={endpoint.url || endpoint.message || undefined}
        >
          {endpoint.url || endpoint.message}
        </p>
      ) : null}

      {service.blocked ? (
        <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
          <Badge tone="warn" data-testid="pool-blocked-badge">
            {LAYER_LABEL[service.blocked.layer] ?? service.blocked.layer}
          </Badge>
          {hint ? (
            <span className="min-w-0 flex-1 basis-40 break-words text-xs leading-5 text-warn-text" title={service.blocked.reason || undefined}>
              {hint}
            </span>
          ) : null}
        </div>
      ) : null}

      <div className="border-t border-line-soft pt-3">
        <ServiceUsageCard service={service} nodes={nodes} k8sAvailable={k8sAvailable} />
      </div>
    </article>
  )
}

export function ServiceSection({
  svcs,
  pool,
  onOpen,
}: {
  svcs: ServicesStatus | null
  pool: PoolStatus
  onOpen: (name: string) => void
}) {
  const genetDown = !pool.sources.genet.available
  const k8sAvailable = pool.sources.k8s.available
  const items = svcs?.items ?? []
  const rawNodes = pool.pool.nodes.items ?? []
  const nodes = useMemo(() => exclusivePoolNodes(rawNodes), [rawNodes])

  const summary = svcs?.summary
  const summaryText = genetDown
    ? '服务列表来自 Genet，暂不可用'
    : !svcs
      ? '数据暂不可用'
      : summary && summary.total === 0
        ? '当前无服务'
        : summary && summary.total >= 0
          ? `共 ${summary.total} 个 · 就绪 ${summary.ready} · 阻塞 ${summary.blocked}${summary.unknown > 0 ? ` · 未知 ${summary.unknown}` : ''}`
          : '数据暂不可用'

  let emptyText: string
  if (genetDown) emptyText = 'Genet 不可用，暂时无法读取服务清单；恢复后会自动刷新。'
  else if (!svcs) emptyText = '暂时无法读取服务清单，稍后重试。'
  else if (summary?.total === 0) emptyText = '当前无服务（Genet 清单为空）'
  else if (items.length === 0) emptyText = '服务清单暂不可用，请稍后重试。'
  else emptyText = ''

  return (
    <section aria-label="服务" data-testid="pool-services" className="flex flex-col gap-3 border-t border-line-soft px-5 py-5 sm:px-6">
      <div data-testid="pool-services-heading" className="flex min-h-6 flex-wrap items-center gap-2.5 text-sm">
        <h3 className="font-semibold text-fg">服务</h3>
        <span className="ml-auto text-xs tabular-nums text-fg-3">{summaryText}</span>
      </div>

      {items.length === 0 || emptyText ? (
        <div
          data-testid="pool-services-empty"
          className="flex flex-col items-center justify-center gap-2 rounded-xl border border-line-soft bg-surface-2/35 px-4 py-8 text-center text-xs leading-5 text-fg-3"
        >
          <img
            src={genetDown || !svcs ? '/illustrations/empty-waiting.webp' : '/illustrations/empty-ready.webp'}
            alt=""
            aria-hidden
            width={72}
            height={72}
            decoding="async"
            draggable={false}
            className="size-[72px] select-none object-contain"
          />
          <p>{emptyText}</p>
        </div>
      ) : (
        <div data-testid="pool-service-grid" className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          {items.map((service) => (
            <ServiceCard key={service.name} service={service} nodes={nodes} k8sAvailable={k8sAvailable} onOpen={onOpen} />
          ))}
        </div>
      )}
    </section>
  )
}
