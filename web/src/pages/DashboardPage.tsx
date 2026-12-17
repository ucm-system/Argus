import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Activity, Boxes, Hourglass, RefreshCw, Target } from 'lucide-react'
import { api } from '@/api'
import type { QueueStatus } from '@/api/types'
import { MetricCard } from '@/components/app/MetricCard'
import { PageHeader } from '@/components/app/PageHeader'
import { TasksTable } from '@/components/app/TasksTable'
import { Button, buttonClassName } from '@/components/ui/button'
import { KpiSkeleton } from '@/components/ui/skeleton'
import { ErrorState } from '@/components/ui/states'
import { useAsync } from '@/hooks/useAsync'
import { useInterval } from '@/hooks/useInterval'
import { formatClock, formatNumber } from '@/lib/utils'

/**
 * Task 列表（概览）：页头 + 四个指标入口 + 全量 Task 表；集群概览（资源池/队列/服务/阻塞）在 /clusters。
 *
 * 刷新口径（web-and-delivery §2 + §2.4「列表不会自动刷新」）：
 *  - 排队摘要 = 一次 `queue-status`，便宜，每 30 秒自动重拉；
 *  - KPI = `getDashboardStats()`（真实接口下是 tasks ×200 + runners + queue-status 三次请求），每 60 秒；
 *    两者都在页面不可见时不打，出错时停掉等手动刷新；
 *  - Task 表不自动刷新，页头「刷新」一键重拉三路。
 *
 * 自明性（2026-12-01 识图审计）：
 *  - KPI 四卡是**真入口**：点进行中 → 列表筛执行中，点排队 → 集群页（卡内就有 runner 名与「看队列」），
 *    点成功率 → 列表筛全部终态（含已取消），点 Runner 数 → Runner 目录；hover 有发丝描边与浅面，不再"长得像入口却不可点"；
 *  - 排队信息只出现一次（在 KPI 卡里），不再有全宽横幅；
 *  - 没有教用户看界面的话——刷新机制一句话都不解释，更新时间放在标题区的元信息行里。
 *
 * 视觉（2026-12 quiet precision）：与提交页同一套 `PageHeader`（h2 标题，h1 仍是面包屑），
 * KPI 用共享的 `MetricCard`（标签 → 大数字 → 说明 → 入口），不做大渐变 / 光晕 / 发光。
 */
const QUEUE_POLL_MS = 30_000
const STATS_POLL_MS = 60_000

export function DashboardPage() {
  const statsQuery = useAsync(() => api.getDashboardStats(), [])
  const queueQuery = useAsync(() => api.getQueueStatus(), [])
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null)
  /** 传给表格的刷新信号：页头「刷新」时 +1，表格据此重拉列表与列筛选候选值 */
  const [tableRefreshKey, setTableRefreshKey] = useState(0)

  const stats = statsQuery.data
  const queue: QueueStatus | null = queueQuery.data ?? null
  const loading = statsQuery.loading
  const error = statsQuery.error ?? queueQuery.error

  useEffect(() => {
    if (statsQuery.data || queueQuery.data) setUpdatedAt(new Date())
  }, [statsQuery.data, queueQuery.data])

  useInterval(queueQuery.reload, queueQuery.error ? null : QUEUE_POLL_MS)
  useInterval(statsQuery.reload, statsQuery.error ? null : STATS_POLL_MS)

  const refreshAll = () => {
    statsQuery.reload()
    queueQuery.reload()
    setTableRefreshKey((key) => key + 1)
  }

  const waitingRunners = queue?.waiting?.runners ?? []
  const firstWaiting = waitingRunners[0]

  return (
    <>
      <PageHeader
        title="Task 列表"
        meta={
          /* 更新时间始终占住这一行（未加载时是一个不可见占位），数据到达后不会把下面的卡片顶下去 */
          <span data-testid="overview-updated" className="tabular-nums">
            {updatedAt ? `更新于 ${formatClock(updatedAt.toISOString())}` : '\u00a0'}
          </span>
        }
        actions={
          <>
            <Button
              variant="secondary"
              icon={<RefreshCw className="size-4" aria-hidden />}
              data-testid="overview-refresh"
              aria-label="刷新 KPI 与 Task 列表"
              onClick={refreshAll}
            >
              刷新
            </Button>
            {/* 跳转就该是链接：用 buttonClassName 复用按钮外观，保留 data-testid；不再 <Link><Button> 嵌套 */}
            <Link to="/submit" className={buttonClassName({ variant: 'primary' })} data-testid="new-task">
              新建 Task
            </Link>
          </>
        }
      />

      {error ? <ErrorState error={error} onRetry={refreshAll} /> : null}

      <section className="grid grid-cols-2 gap-3 xl:grid-cols-4 xl:gap-4" aria-label="概览指标">
        {loading && !stats ? (
          <>
            <KpiSkeleton />
            <KpiSkeleton />
            <KpiSkeleton />
            <KpiSkeleton />
          </>
        ) : (
          <>
            {/* 没有数据时显示「—」而不是 0：首次加载失败时上面已经有错误条，
                再摆四个 0 会让人以为「真的一个 Task 都没有」（刷新失败会保留旧数据，走不到这里） */}
            <MetricCard
              label="进行中 Task"
              value={stats ? formatNumber(stats.active_tasks) : '—'}
              to="/?status=running,queued,submitted,cancelling"
              icon={<Activity />}
              tone="primary"
            />
            <MetricCard
              label="排队中的 Runner"
              value={stats ? formatNumber(stats.queued_runners) : '—'}
              to="/clusters"
              icon={<Hourglass />}
              tone="warn"
              hint={firstWaiting ? `${firstWaiting.name}${waitingRunners.length > 1 ? ` 等 ${waitingRunners.length} 个` : ''}` : undefined}
              actionLabel="看队列"
              testId="queue-summary"
              actionTestId="queue-link"
            />
            <MetricCard
              label="终态成功率"
              value={stats?.success_rate == null ? '—' : `${Math.round(stats.success_rate * 100)}%`}
              to="/?status=succeeded,failed,service_unavailable,canceled"
              icon={<Target />}
              tone="success"
              hint="成功 / 已结束 Task（含取消）"
            />
            <MetricCard
              label="已注册 Runner"
              value={stats ? formatNumber(stats.runner_count) : '—'}
              to="/runners"
              icon={<Boxes />}
              tone="neutral"
              testId="go-runners"
            />
          </>
        )}
      </section>

      {/* 全量 Task 表（真分页 + 列筛选，条件都在 URL 上） */}
      <TasksTable refreshKey={tableRefreshKey} />
    </>
  )
}
