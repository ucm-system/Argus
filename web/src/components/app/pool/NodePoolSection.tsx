import { lazy, Suspense, useMemo, useState, type ReactNode } from 'react'
import { AlertTriangle, LayoutGrid, Rows3, Search, SlidersHorizontal, X } from 'lucide-react'
import type { PoolStatus, ServicesStatus } from '@/api/types'
import { Badge, Tag } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input, Label, Select } from '@/components/ui/input'
import { Segmented } from '@/components/ui/segmented'
import { LoadingBlock } from '@/components/ui/states'
import { NodeCard } from './NodeCard'
import { CardBlocksLegend } from './CardBlocks'
import { LazyDrawerFallback } from './LazyFallback'
import {
  READINESS_OPTIONS,
  SORT_OPTIONS,
  exclusivePoolNodes,
  nodesObservedAt,
  poolNodes,
  poolTypeLabel,
  selectNodes,
  type NodeSortKey,
  type NodeViewMode,
  type PoolNode,
  type ReadinessFilter,
} from './model'

/**
 * 节点详情抽屉与矩阵是重组件：只有真正打开 / 切换过去时才下载对应 chunk，
 * 首屏只加载节点卡片。两者都保持具名导出，用 `.then` 适配 React.lazy。
 */
const NodeDetailDrawer = lazy(() => import('./NodeDetailDrawer').then((m) => ({ default: m.NodeDetailDrawer })))
const NodeMatrix = lazy(() => import('./NodeMatrix').then((m) => ({ default: m.NodeMatrix })))

/**
 * 节点池区块：默认节点卡网格，可切矩阵。
 *
 * 只展示独占池节点（由节点池标签判定；共享池节点隐藏，无法判定的保留）。
 * 筛选/排序对两种视图同时生效（切换视图后节点集合与顺序一致）。
 * 空态区分：集群观测不可达 / 池内没有节点 / 仅有共享池节点 / 没有符合筛选条件的节点。
 */

function NodeEmptyState({
  testId,
  illustration,
  title,
  description,
  action,
}: {
  testId: string
  illustration: 'ready' | 'search' | 'waiting'
  title: string
  description?: ReactNode
  action?: ReactNode
}) {
  return (
    <div
      data-testid={testId}
      role="status"
      className="flex flex-col items-center justify-center gap-2 rounded-xl border border-line-soft bg-surface-2/35 px-6 py-10 text-center"
    >
      <img
        src={`/illustrations/empty-${illustration}.webp`}
        alt=""
        aria-hidden
        width={80}
        height={80}
        decoding="async"
        draggable={false}
        className="mb-1 size-20 select-none object-contain"
      />
      <p className="text-sm font-medium text-fg-2">{title}</p>
      {description ? <p className="max-w-md text-xs leading-5 text-fg-3">{description}</p> : null}
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  )
}

export interface NodePoolSectionProps {
  pool: PoolStatus
  svcs: ServicesStatus | null
}

export function NodePoolSection({ pool, svcs }: NodePoolSectionProps) {
  const [query, setQuery] = useState('')
  const [readiness, setReadiness] = useState<ReadinessFilter>('all')
  const [sort, setSort] = useState<NodeSortKey>('name')
  const [view, setView] = useState<NodeViewMode>('cards')
  const [selected, setSelected] = useState<string | null>(null)

  const p = pool.pool
  const k8sDown = !pool.sources.k8s.available
  const rawNodes = useMemo(() => poolNodes(pool), [pool])
  const nodes = useMemo(() => exclusivePoolNodes(rawNodes), [rawNodes])
  const observedAt = nodesObservedAt(pool)
  const nodesInfo = useMemo(() => selectNodes(nodes, { query, readiness, sort }), [nodes, query, readiness, sort])
  const selectedNode = selected ? nodes.find((node) => node.name === selected) ?? null : null

  const filtering = query.trim() !== '' || readiness !== 'all'
  const resetFilters = () => {
    setQuery('')
    setReadiness('all')
  }

  let content: ReactNode
  if (k8sDown) {
    content = (
      <NodeEmptyState
        testId="pool-nodes-k8s-down"
        illustration="waiting"
        title="集群观测不可达，节点数据暂不可用"
        description="恢复后自动刷新。"
      />
    )
  } else if (rawNodes.length === 0) {
    content =
      p.nodes.total === 0 ? (
        <NodeEmptyState
          testId="pool-nodes-empty"
          illustration="ready"
          title="池内没有可用节点"
          description={`节点选择规则「${p.nodes.selector || '自动识别'}」没有匹配到节点。`}
        />
      ) : (
        <NodeEmptyState
          testId="pool-nodes-no-detail"
          illustration="waiting"
          title="节点明细不可用"
          description={`池内登记了 ${p.nodes.total} 个节点。`}
        />
      )
  } else if (nodes.length === 0) {
    content = (
      <NodeEmptyState
        testId="pool-nodes-no-exclusive"
        illustration="ready"
        title="没有独占池节点"
        description="当前池登记的节点都不是独占池节点。"
      />
    )
  } else if (nodesInfo.length === 0) {
    content = (
      <NodeEmptyState
        testId="pool-nodes-filter-empty"
        illustration="search"
        title="没有符合筛选条件的节点"
        description={`在 ${nodes.length} 个节点中没有匹配项。`}
        action={
          <Button size="sm" variant="secondary" icon={<X className="size-3.5" aria-hidden />} onClick={resetFilters} data-testid="pool-nodes-clear-filter">
            清除筛选条件
          </Button>
        }
      />
    )
  } else if (view === 'matrix') {
    content = (
      <Suspense fallback={<LoadingBlock label="加载节点矩阵…" />}>
        <NodeMatrix pool={pool} nodes={nodesInfo} selectedName={selected} onSelect={setSelected} />
      </Suspense>
    )
  } else {
    // 2xl（≥1536px，覆盖 1600 与 2K 视口）一行 4 张；xl 仍 3 列，手机单列。
    content = (
      <div data-testid="pool-node-grid" className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
        {nodesInfo.map((node: PoolNode) => (
          <NodeCard key={node.name} node={node} poolType={p.type} onOpen={() => setSelected(node.name)} />
        ))}
      </div>
    )
  }

  return (
    <section
      aria-label="池节点"
      data-testid="pool-nodes"
      className="flex flex-col gap-3 border-t border-line-soft px-5 py-5 sm:px-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-fg">池节点</h3>
            {p.type ? <Tag title={`Genet 池类型：${p.type}`}>{poolTypeLabel(p.type)}</Tag> : null}
            {!k8sDown && nodes.length > 0 ? (
              <Badge tone="muted" className="tabular-nums">
                {nodes.filter((node) => node.ready).length}/{nodes.length} 就绪
              </Badge>
            ) : null}
          </div>
        </div>
        {nodes.length > 0 && !k8sDown ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Segmented<NodeViewMode>
              value={view}
              onChange={setView}
              ariaLabel="节点视图"
              testId="pool-view-toggle"
              options={[
                {
                  value: 'cards',
                  label: (
                    <span className="inline-flex items-center gap-1.5">
                      <LayoutGrid className="size-3.5" aria-hidden />
                      卡片
                    </span>
                  ),
                },
                {
                  value: 'matrix',
                  label: (
                    <span className="inline-flex items-center gap-1.5">
                      <Rows3 className="size-3.5" aria-hidden />
                      矩阵
                    </span>
                  ),
                },
              ]}
            />
          </div>
        ) : null}
      </div>

      {p.nodes.selector_warning ? (
        <div
          data-testid="pool-selector-warning"
          className="flex items-start gap-2 rounded-lg border border-warn/25 bg-warn-chip/35 px-3 py-2 text-xs leading-5 text-fg-2"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warn-text" aria-hidden />
          <span>
            <span className="font-medium text-fg">自动识别池节点：</span>
            {p.nodes.selector_warning}
          </span>
        </div>
      ) : null}

      {nodes.length > 0 && !k8sDown ? (
        <div
          role="search"
          aria-label="节点筛选与排序"
          data-testid="pool-node-toolbar"
          className="flex flex-wrap items-end gap-x-3 gap-y-2 rounded-lg border border-line-soft bg-surface-2/40 p-3"
        >
          <div className="flex min-w-[13rem] flex-1 basis-60 flex-col gap-1">
            <Label htmlFor="pool-node-search">搜索节点</Label>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3" aria-hidden />
              <Input
                id="pool-node-search"
                type="search"
                data-testid="pool-node-search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="节点名 / IP / 设备类型（如 Ascend910、gpu）"
                className="pl-8"
                autoComplete="off"
                spellCheck={false}
              />
            </div>
          </div>
          <div className="flex min-w-[8rem] flex-col gap-1">
            <Label htmlFor="pool-node-ready-filter">就绪状态</Label>
            <Select
              id="pool-node-ready-filter"
              data-testid="pool-node-ready-filter"
              value={readiness}
              onChange={(event) => setReadiness(event.target.value as ReadinessFilter)}
            >
              {READINESS_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          </div>
          <div className="flex min-w-[10.5rem] flex-col gap-1">
            <Label htmlFor="pool-node-sort">
              <span className="inline-flex items-center gap-1">
                <SlidersHorizontal className="size-3" aria-hidden />
                排序
              </span>
            </Label>
            <Select
              id="pool-node-sort"
              data-testid="pool-node-sort"
              value={sort}
              onChange={(event) => setSort(event.target.value as NodeSortKey)}
            >
              {SORT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          </div>
          <div className="flex min-h-9 items-center gap-2 pb-0.5">
            <span className="whitespace-nowrap text-xs tabular-nums text-fg-3" data-testid="pool-node-filter-count" aria-live="polite">
              显示 <span className="font-medium text-fg-2">{nodesInfo.length}</span> / {nodes.length} 个节点
            </span>
            {filtering ? (
              <Button size="sm" variant="ghost" onClick={resetFilters} data-testid="pool-nodes-clear-filter-inline">
                清除筛选
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {view === 'cards' && nodesInfo.length > 0 && !k8sDown ? <CardBlocksLegend /> : null}

      {content}

      {selectedNode ? (
        <Suspense fallback={<LazyDrawerFallback label="加载节点详情…" />}>
          <NodeDetailDrawer
            node={selectedNode}
            pool={pool}
            svcs={svcs}
            observedAt={observedAt}
            onClose={() => setSelected(null)}
          />
        </Suspense>
      ) : null}
    </section>
  )
}
