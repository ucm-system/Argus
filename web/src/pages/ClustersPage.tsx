import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { RefreshCw } from 'lucide-react'
import { api } from '@/api'
import type { Cluster, QueueStatus } from '@/api/types'
import { PoolPanel } from '@/components/app/PoolPanel'
import { WaitingReasonTag } from '@/components/app/StatusBadge'
import { runnerStatusMeta } from '@/lib/status'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardHeader } from '@/components/ui/card'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState } from '@/components/ui/states'
import { Table, TBody, TD, TH, THead, TR, TableWrap } from '@/components/ui/table'
import { useAsync } from '@/hooks/useAsync'
import { useInterval } from '@/hooks/useInterval'
import { cn, formatClock, formatRelative } from '@/lib/utils'

/**
 * 集群概览：资源池（池节点 → 服务）在上，集群连通性与平台并发在下。
 *
 * 资源池的调度队列、设备水位与阻塞不再出现在本页（阻塞下沉到服务抽屉 / Task 详情）。
 * 「集群」一张卡内按顺序给出：集群连通性 → 平台并发名额（活跃 / 上限 / 剩余 / 服务占用 + 服务地址）
 * → 排队中的 Runner。调度队列（Volcano）不再展示；queue-status 只用于并发名额与排队 Runner。
 * 整页是水位快照，每 30 秒自动重拉（页面不可见时不打），卡头的「刷新」同时刷新资源池与本卡。
 */

const POLL_MS = 30_000

function UsageBar({ used, total }: { used: number; total: number }) {
  const ratio = total > 0 ? Math.min(1, used / total) : 0
  const tone = ratio >= 1 ? 'bg-danger' : ratio >= 0.75 ? 'bg-warn' : 'bg-success'
  return (
    <span className="flex min-w-[8rem] items-center gap-2">
      <span className="relative h-2 flex-1 overflow-hidden rounded-full bg-surface-3">
        <span className={`absolute inset-y-0 left-0 rounded-full transition-[width] duration-200 ease-out ${tone}`} style={{ width: `${ratio * 100}%` }} />
      </span>
      <span className="w-14 shrink-0 text-right font-mono text-xs tabular-nums text-fg-2">
        {used}/{total}
      </span>
    </span>
  )
}

/** 水位瓦片：标签 + 数字（不再套灰底块——静态数字的底色让它看起来像可点卡片） */
function StatTile({
  label,
  value,
  hint,
  tone,
}: {
  label: string
  value: number | string
  hint?: string
  tone?: 'warn'
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-fg-3">{label}</dt>
      <dd
        className={
          tone === 'warn'
            ? 'mt-1 text-xl font-semibold leading-none tabular-nums text-warn-text'
            : 'mt-1 text-xl font-semibold leading-none tabular-nums text-fg'
        }
      >
        {value}
      </dd>
      {hint ? <dd className="mt-1 text-2xs text-fg-3">{hint}</dd> : null}
    </div>
  )
}

/** `last_check_result` 是后端原文（`ok` / 错误串），前端只做三态映射，不解析语义。 */
function clusterHealth(cluster: Cluster): 'ok' | 'err' | 'muted' {
  const result = (cluster.last_check_result ?? '').toLowerCase()
  if (!result) return 'muted'
  if (['ok', 'ready', 'healthy', 'true'].includes(result)) return 'ok'
  return 'err'
}

export function ClustersPage() {
  const data = useAsync(async () => {
    const [clusters, queue] = await Promise.all([api.listClusters(), api.getQueueStatus()])
    return { clusters, queue }
  }, [])
  const [poolRefreshKey, setPoolRefreshKey] = useState(0)
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null)

  useEffect(() => {
    if (data.data) setUpdatedAt(new Date())
  }, [data.data])

  // 水位快照 30s 轮询；出错时停掉，等用户手动刷新
  useInterval(data.reload, data.error ? null : POLL_MS)
  const refreshAll = () => {
    data.reload()
    setPoolRefreshKey((key) => key + 1)
  }

  const clusters: Cluster[] = data.data?.clusters ?? []
  const queue: QueueStatus | null = data.data?.queue ?? null
  const slots = queue?.slots
  const waiting = queue?.waiting

  /* 集群卡里的结论：一句话回答「卡在排队还是卡在并发名额」——不再在页顶重复一遍 */
  const waitingTotal = waiting?.total ?? 0
  const slotsFull = slots != null && slots.available === 0
  const verdictLine =
    waitingTotal > 0
      ? `${waitingTotal} 个 Runner 正在排队${slotsFull ? '（平台并发名额已满）' : slots ? `（并发名额剩余 ${slots.available}/${slots.concurrency_max}）` : ''}`
      : slots
        ? `当前没有排队 · 已使用 ${slots.active}/${slots.concurrency_max} 个平台并发名额`
        : null
  const verdictTone: 'warn' | 'ok' | null = waitingTotal > 0 ? 'warn' : slots ? 'ok' : null
  const waitingRunners = waiting?.runners ?? []

  return (
    <>
      {data.error ? <ErrorState error={data.error} onRetry={data.reload} /> : null}

      {/* 资源池：池节点 → 服务；重组件（节点详情 / 矩阵 / 服务详情）按需懒加载。 */}
      <PoolPanel refreshKey={poolRefreshKey} />

      <Card data-testid="cluster-panel">
        <CardHeader
          title="集群"
          sub={updatedAt ? `更新于 ${formatClock(updatedAt.toISOString())} · ${clusters.length} 个` : `${clusters.length} 个`}
          actions={
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw className="size-3.5" aria-hidden />}
              aria-label="刷新集群与排队"
              data-testid="clusters-refresh"
              onClick={refreshAll}
            >
              刷新
            </Button>
          }
        />

        {data.loading && clusters.length === 0 ? (
          <TableSkeleton rows={2} cols={5} />
        ) : clusters.length === 0 ? (
          /* 首次加载就失败（完全没有数据）时上面已经有 ErrorState：别再谎报「还没有登记集群」。
             已有数据（哪怕是空的）时刷新失败仍要显示空态——否则一次轮询失败会让空态凭空消失。 */
          data.error && !data.data ? null : <EmptyState illustration="ready" title="还没有登记集群" description="由 admin 登记后显示。" />
        ) : (
          <TableWrap>
            <Table>
              <THead>
                <TR className="hover:bg-transparent">
                  <TH>名称</TH>
                  <TH>API Server</TH>
                  <TH>说明</TH>
                  <TH>连通性</TH>
                  <TH>最近检查</TH>
                </TR>
              </THead>
              <TBody>
                {clusters.map((cluster) => {
                  const health = clusterHealth(cluster)
                  return (
                    <TR key={cluster.name}>
                      <TD className="font-mono text-xs text-fg">{cluster.name}</TD>
                      <TD className="break-all font-mono text-xs">{cluster.api_server}</TD>
                      <TD className="text-xs text-fg-3">{cluster.description ?? '—'}</TD>
                      <TD>
                        <Badge tone={health === 'ok' ? 'ok' : health === 'err' ? 'err' : 'muted'}>
                          {cluster.last_check_result ?? '未检查'}
                        </Badge>
                      </TD>
                      <TD className="whitespace-nowrap text-xs text-fg-3">
                        {cluster.last_check_at ? formatRelative(cluster.last_check_at) : '—'}
                      </TD>
                    </TR>
                  )
                })}
              </TBody>
            </Table>
          </TableWrap>
        )}

        {/* 平台并发：与集群连通性同一张卡；Volcano 队列不再展示（queue-status 的 volcano 字段忽略）。 */}
        <section
          aria-label="平台并发"
          data-testid="platform-concurrency"
          className="flex flex-col gap-4 border-t border-line-soft px-5 py-5 sm:px-6"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
            <h3 className="text-sm font-semibold text-fg">平台并发</h3>
            {verdictLine && verdictTone ? (
              <span
                data-testid="queue-verdict"
                className={cn(
                  'inline-flex items-center gap-1.5 text-xs font-medium',
                  verdictTone === 'warn' ? 'text-warn-text' : 'text-success-text',
                )}
              >
                <span className={cn('size-1.5 shrink-0 rounded-full', verdictTone === 'warn' ? 'bg-warn' : 'bg-success')} aria-hidden />
                {verdictLine}
              </span>
            ) : null}
          </div>

          {data.loading && !slots ? (
            <TableSkeleton rows={1} cols={4} />
          ) : slots ? (
            <>
              <dl className="grid grid-cols-2 gap-3 xl:grid-cols-4">
                <StatTile label="活跃" value={slots.active} />
                <StatTile label="并发上限" value={slots.concurrency_max} />
                <StatTile
                  label="剩余名额"
                  value={slots.available}
                  tone={slots.available === 0 ? 'warn' : undefined}
                  hint={slots.available === 0 ? '已满，新 runner 会排队' : undefined}
                />
                <StatTile label="服务占用" value={(slots.endpoints ?? []).length} hint="正在被 Task 使用的服务地址" />
              </dl>
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-xs text-fg-3">活跃 / 上限</span>
                <UsageBar used={slots.active} total={slots.concurrency_max} />
              </div>
            </>
          ) : (
            <p className="text-xs text-fg-3">暂无并发名额数据。</p>
          )}

          {(slots?.endpoints ?? []).length > 0 ? (
            <TableWrap>
              <Table>
                <THead>
                  <TR className="hover:bg-transparent">
                    <TH>服务地址</TH>
                    <TH>使用方式</TH>
                    <TH>使用中的 Task</TH>
                  </TR>
                </THead>
                <TBody>
                  {(slots?.endpoints ?? []).map((slot) => (
                    <TR key={slot.endpoint_key}>
                      <TD className="break-all font-mono text-xs">{slot.endpoint_key}</TD>
                      <TD>{slot.exclusive ? <Badge tone="warn">独占</Badge> : <Badge tone="muted">共享</Badge>}</TD>
                      <TD className="font-mono text-xs text-fg-3">
                        {(slot.holders ?? [])
                          .map((holder) => holder.task_id)
                          .join(', ') || '—'}
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </TableWrap>
          ) : null}
        </section>

        {/* 排队中的 Runner：并入集群卡；不显示 seq，等待原因用统一中文标签。 */}
        <section
          aria-label="排队中的 Runner"
          data-testid="waiting-runners"
          className="flex flex-col gap-3 border-t border-line-soft px-5 py-5 sm:px-6"
        >
          <div className="flex flex-wrap items-baseline gap-2">
            <h3 className="text-sm font-semibold text-fg">排队中的 Runner</h3>
            {waiting ? <span className="text-xs tabular-nums text-fg-3">共 {waiting.total} 个</span> : null}
          </div>
          {data.loading && !waiting ? (
            <TableSkeleton rows={1} cols={4} />
          ) : !waiting ? (
            <p className="text-xs text-fg-3">暂无排队数据。</p>
          ) : waitingRunners.length === 0 ? (
            <p className="text-xs text-fg-3">暂无排队。</p>
          ) : (
            <TableWrap>
              <Table>
                <THead>
                  <TR className="hover:bg-transparent">
                    <TH>Runner</TH>
                    <TH>Task</TH>
                    <TH>状态</TH>
                    <TH>排队原因</TH>
                  </TR>
                </THead>
                <TBody>
                  {waitingRunners.map((runner) => (
                    <TR key={`${runner.task_id}:${runner.attempt_no}:${runner.seq}`}>
                      <TD className="text-fg">{runner.name}</TD>
                      <TD className="font-mono text-xs">
                        <Link to={`/tasks/${runner.task_id}?runner=${encodeURIComponent(runner.name)}`} className="text-primary-text hover:underline">
                          {runner.task_id}
                        </Link>
                      </TD>
                      <TD className="text-xs">{runnerStatusMeta(runner.status).label}</TD>
                      <TD>
                        <WaitingReasonTag reason={runner.waiting_reason} />
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </TableWrap>
          )}
        </section>
      </Card>
    </>
  )
}
