import type { DeviceView, NodeResourceValue, PoolStatus } from '@/api/types'
import { cn } from '@/lib/utils'
import { Table, TableWrap, TBody, TD, TH, THead, TR } from '@/components/ui/table'
import { formatResourceValue, resourceGroupOf, resourceUnitOf, visibleTaints, type PoolNode, type ResourceRef } from './model'

/**
 * 节点资源矩阵（#383 保留的第二种视图）。
 *
 * 保留原有 testid：容器 `pool-node-resources`、行 `pool-node-<name>`、单元格 `pool-node-<name>-<type>`；
 * 单元格语义仍是「可用 / 总量」。展示的节点 = 当前筛选/排序结果（与卡片视图一致）。
 */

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
        <span className="text-xs tabular-nums text-fg-3" title="该节点没有上报这类资源">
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
          <span className="text-2xs text-fg-3">
            /{' '}
            {formatResourceValue(
              { ...column, type: resource.type, group: resource.group ?? column.group, unit: resource.unit ?? column.unit },
              total,
            )}
          </span>
        </div>
        <div className="h-1 w-full overflow-hidden rounded-full bg-surface-3" aria-hidden>
          {ratio !== null ? (
            <div
              className={cn('h-full rounded-full', exhausted ? 'bg-danger' : tight ? 'bg-warn' : 'bg-success')}
              style={{ width: `${Math.round(ratio * 100)}%` }}
            />
          ) : null}
        </div>
      </div>
    </TD>
  )
}

export function NodeMatrix({
  pool,
  nodes,
  selectedName,
  onSelect,
}: {
  pool: PoolStatus
  /** 已按筛选/排序处理过的节点（与卡片视图一致）。 */
  nodes: PoolNode[]
  selectedName?: string | null
  onSelect?: (name: string) => void
}) {
  const devices: DeviceView[] = pool.pool.devices
  const columns: NodeResourceColumn[] = devices
    .filter((device) => resourceGroupOf(device) !== 'share')
    .map((device) => ({
      type: device.type,
      label: device.short,
      group: resourceGroupOf(device),
      unit: resourceUnitOf(device),
    }))
  const seen = new Set(columns.map((column) => column.type))
  for (const node of nodes) {
    for (const resource of node.resources ?? []) {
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
    <section
      id="pool-node-resources"
      aria-label="节点资源矩阵"
      data-testid="pool-node-resources"
      className="rounded-lg border border-line-soft bg-surface"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 px-4 pb-3 pt-4">
        <div>
          <h4 className="text-sm font-semibold text-fg">节点资源矩阵</h4>
          <p className="mt-1 text-2xs leading-4 text-fg-3">
            每格：单节点可用 / 总量。单节点同时满足全部资源需求，部署才可能被调度。
          </p>
        </div>
        <span className="text-xs tabular-nums text-fg-3" data-testid="pool-node-count">
          {nodes.length} 个节点
        </span>
      </div>
      {nodes.length === 0 ? null : (
        <div className="border-t border-line-soft px-4 pb-4 pt-2">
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
                {nodes.map((node) => {
                  const byType = new Map((node.resources ?? []).map((resource) => [resource.type, resource]))
                  const taints = visibleTaints(node)
                  return (
                    <TR
                      key={node.name}
                      data-testid={`pool-node-${node.name}`}
                      aria-selected={selectedName === node.name ? true : undefined}
                      className={cn('align-top', selectedName === node.name && 'bg-primary-weak/50')}
                    >
                      <TD className="align-top">
                        <div className="flex min-w-[8rem] flex-col gap-1">
                          {onSelect ? (
                            <button
                              type="button"
                              onClick={() => onSelect(node.name)}
                              aria-label={`查看节点 ${node.name} 详情`}
                              className="w-fit rounded-sm text-left font-mono text-xs text-fg outline-none hover:text-primary-text hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
                            >
                              {node.name}
                            </button>
                          ) : (
                            <span className="font-mono text-xs text-fg">{node.name}</span>
                          )}
                          <span className={cn('inline-flex items-center gap-1.5 text-2xs', node.ready ? 'text-success-text' : 'text-warn-text')}>
                            <span className={cn('size-1.5 shrink-0 rounded-full', node.ready ? 'bg-success' : 'bg-warn')} aria-hidden />
                            {node.ready ? '已就绪' : '未就绪'}
                          </span>
                          <span className={cn('font-mono text-2xs', node.ip ? 'text-fg-3' : 'text-fg-3')}>{node.ip || '—'}</span>
                          {taints.length > 0 ? (
                            <span className="w-fit text-2xs text-warn-text" title={taints.join('\n')}>
                              污点 {taints.length}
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
