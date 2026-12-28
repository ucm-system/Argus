import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { ChevronRight, Search, X } from 'lucide-react'
import type { ColumnDef } from '@tanstack/react-table'
import { api } from '@/api'
import { toApiError } from '@/api/client'
import type { ApiErrorBody, Task, TaskFacets } from '@/api/types'
import { TaskStatusDot } from '@/components/app/StatusBadge'
import { useUserNames } from '@/hooks/useUserNames'
import { Button } from '@/components/ui/button'
import { Card, CardHeader } from '@/components/ui/card'
import { DataTable } from '@/components/ui/data-table'
import { FacetFilter } from '@/components/ui/facet-filter'
import { Input } from '@/components/ui/input'
import { PAGE_SIZES, Pagination } from '@/components/ui/pagination'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState } from '@/components/ui/states'
import { describeDeployWait } from '@/lib/deploy-wait'
import { taskStatusMeta } from '@/lib/status'
import { cn, formatDateTime, formatDuration, formatRelative, runDuration } from '@/lib/utils'

/**
 * 概览 Task 列表的紧凑布局（<1280px，覆盖 390/768/1024/1100px）。
 * 默认展开侧栏 + 页面内边距下，1024px 可用宽约 702px、1100px 约 778px，
 * 均小于桌面宽表的最小宽（约 807px）；1280px 起才放得下桌面表格。
 */
function useCompactTaskList(): boolean {
  const [compact, setCompact] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 1279px)').matches,
  )
  useEffect(() => {
    const mql = window.matchMedia('(max-width: 1279px)')
    const onChange = () => setCompact(mql.matches)
    mql.addEventListener('change', onChange)
    onChange()
    return () => mql.removeEventListener('change', onChange)
  }, [])
  return compact
}

/**
 * 全量 Task 表（D-62：从运行列表搬到概览，与 KPI 同页共存）。
 *
 * v2（D-73）：数据来自 `GET /tasks`（Task 投影，计数取 `runner_counts`）；
 * facets 只有 status / submitter / runner 三个维度（`kind` 随占位 Run 概念取消）。
 *
 * D-61：真分页 + Excel 式表头列筛选。
 *  - `GET /tasks?page=&page_size=&status=a,b&submitter=dev,qa&runner=` → 一页 items + `total`
 *  - `GET /tasks/facets?同样过滤` → 表头下拉的候选值与计数（**每次筛选变化都重拉**）
 *
 * 状态全进 URL：`page` / `page_size` / `status` / `submitter` / `runner` / `q`。
 * 改筛选一律**重置到第 1 页**，否则会停在空页上。
 *
 * 搜索语义（#118）：`q` 走服务端 `GET /tasks` / `facets` 的跨分页子串搜索
 * （Task ID / name / submitted_by，不区分大小写），与列筛选/分页正交；改关键字回到第 1 页，
 * 结果计数（total）与 facets 都由服务端按同一条件计算。
 *
 * 交互：
 *  - `refreshKey`（页头「刷新」）变化 → 列表与列筛选候选值一起重拉；表格本身不自动刷新（§2.4）；
 *  - 行可点：点在非交互元素上就进详情（鼠标用户的整行热区）；键盘走名称链接，
 *    刻意不给 `tr` 加 tabIndex——否则每行两个 Tab 站，密集表格里反而更慢；
 *  - `/` 聚焦搜索框（焦点不在输入控件时），Esc 清空。
 */

const DEFAULT_PAGE_SIZE = 20

type FacetKey = 'status' | 'submitter' | 'runner'

const FACET_LABEL: Record<FacetKey, string> = {
  status: '状态',
  submitter: '提交人',
  runner: 'Runner',
}

/** URL 里逗号分隔的多值 */
function parseList(raw: string | null): string[] {
  return (raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function pickPageSize(raw: string | null): number {
  const value = Number(raw)
  return (PAGE_SIZES as readonly number[]).includes(value) ? value : DEFAULT_PAGE_SIZE
}

/**
 * 进度与结论分列：这里只回答"runner 跑到哪了"——`已结束/总数` 的等宽数字 + 细条，
 * 单行、无修饰；生命周期语义（执行中/成功/失败）归状态列，不在这里重复。
 * 部署排队是例外：runner 还没开始跑，该阶段唯一有意义的信息是已等待时长。
 */
function ProgressCell({ task }: { task: Task }) {
  const counts = task.runner_counts
  const total = counts?.total ?? 0
  const ended = (counts?.succeeded ?? 0) + (counts?.failed ?? 0) + (counts?.skipped ?? 0) + (counts?.canceled ?? 0)
  const percent = total > 0 ? Math.round((ended / total) * 100) : 0
  const deployQueued = task.status === 'running' && task.deploy?.phase === 'queued'

  if (deployQueued) {
    const waited = task.deploy?.waited_seconds != null ? formatDuration(task.deploy.waited_seconds) : '—'
    const deployWait = describeDeployWait(task.deploy ?? null, [], task.deploy?.waited_seconds ?? null)
    // 列表只有摘要，Pod 事实在任务详情里；tooltip 给出当前等待阶段、队列水位与原因，详情页能看到完整卡片。
    const hint = deployWait ? `${deployWait.title}。${deployWait.description}` : '部署排队中：Runner 尚未开始调度'
    const label = deployWait?.statusLabel ?? '排队'
    const toneClass = deployWait?.status === 'blocked'
      ? 'text-danger-text'
      : deployWait && (deployWait.status === 'running' || deployWait.status === 'ready')
        ? 'text-success-text'
        : 'text-warn-text'
    return (
      <span
        className={cn('whitespace-nowrap text-xs tabular-nums', toneClass)}
        data-testid={`task-progress-${task.id}`}
        title={hint}
      >
        {label} · {waited}
      </span>
    )
  }
  if (total === 0) {
    return (
      <span className="text-xs text-fg-3" data-testid={`task-progress-${task.id}`}>
        —
      </span>
    )
  }
  const succeeded = counts?.succeeded ?? 0
  const failed = counts?.failed ?? 0
  const mutedEnded = (counts?.skipped ?? 0) + (counts?.canceled ?? 0)
  const runningSlice = task.status === 'running' || task.status === 'cancelling' ? Math.max(0, total - ended) : 0
  const segments = [
    { key: 'succeeded', count: succeeded, className: 'bg-success' },
    { key: 'failed', count: failed, className: task.status === 'service_unavailable' ? 'bg-warn' : 'bg-danger' },
    { key: 'muted', count: mutedEnded, className: 'bg-fg-4/75' },
    { key: 'active', count: runningSlice > 0 ? Math.min(1, runningSlice) : 0, className: 'bg-primary' },
  ].filter((segment) => segment.count > 0)

  return (
    <div
      className="flex items-center gap-2"
      data-testid={`task-progress-${task.id}`}
      title={`已结束 ${ended}/${total}（成功 ${succeeded}${failed > 0 ? ` · 失败 ${failed}` : ''}${mutedEnded > 0 ? ` · 跳过/取消 ${mutedEnded}` : ''}）`}
    >
      <span className="font-mono text-xs font-medium tabular-nums text-fg">
        {ended}/{total}
      </span>
      <div className="flex h-2 w-20 overflow-hidden rounded-full bg-surface-3 gap-px" aria-hidden>
        {segments.length > 0 ? (
          segments.map((segment) => (
            <div
              key={segment.key}
              className={cn('h-full first:rounded-l-full last:rounded-r-full transition-[width] duration-150 ease-out', segment.className)}
              style={{ width: `${(segment.count / total) * 100}%` }}
            />
          ))
        ) : (
          <div className="h-full rounded-full bg-primary transition-[width] duration-150 ease-out" style={{ width: `${percent}%` }} />
        )}
      </div>
    </div>
  )
}

export function TasksTable({ refreshKey = 0 }: { refreshKey?: number } = {}) {
  const { nameOf } = useUserNames()
  const navigate = useNavigate()
  const compact = useCompactTaskList()
  const [params, setParams] = useSearchParams()
  const searchRef = useRef<HTMLInputElement>(null)

  const page = Math.max(1, Number(params.get('page') ?? 1) || 1)
  const pageSize = pickPageSize(params.get('page_size'))
  const statusRaw = params.get('status')
  const submitterRaw = params.get('submitter')
  const runnerRaw = params.get('runner')
  const search = params.get('q') ?? ''
  const effectiveSearch = search.trim()

  /**
   * 查找框的本地草稿：URL 是真源，但 URL 更新走的是 transition（低优先级），
   * 连续快速打字时中间若有渲染拿到的还是旧值，受控输入会把刚敲的字抹掉（实测 0ms 连打只剩最后一个字符）。
   * 草稿同步提交、URL 异步跟上；URL 被外部改掉（后退 / Esc 清空）时再同步回草稿。
   */
  const [searchDraft, setSearchDraft] = useState(search)
  useEffect(() => {
    setSearchDraft(search)
  }, [search])
  // 连续输入只在停顿后请求服务端（250ms），避免每个按键都打一次列表 + facets。
  const [debouncedSearch, setDebouncedSearch] = useState(search)
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), 250)
    return () => window.clearTimeout(timer)
  }, [search])

  const filters = useMemo(
    () => ({
      status: parseList(statusRaw),
      submitter: parseList(submitterRaw),
      runner: parseList(runnerRaw),
    }),
    [statusRaw, submitterRaw, runnerRaw],
  )

  /** 改 URL；`resetPage` 时把 page 清掉（回到第 1 页） */
  const updateQuery = useCallback(
    (patch: Record<string, string | null | undefined>, options?: { resetPage?: boolean }) => {
      const next = new URLSearchParams(params)
      for (const [key, value] of Object.entries(patch)) {
        if (value == null || value === '') next.delete(key)
        else next.set(key, value)
      }
      if (options?.resetPage) next.delete('page')
      setParams(next, { replace: true })
    },
    [params, setParams],
  )

  /** 多值列的「应用」：写回逗号串并回到第 1 页 */
  const applyFacet = (key: FacetKey, values: string[]) =>
    updateQuery({ [key]: values.length > 0 ? values.join(',') : null }, { resetPage: true })

  const [items, setItems] = useState<Task[]>([])
  const [total, setTotal] = useState(0)
  const [facets, setFacets] = useState<TaskFacets | null>(null)
  const [loading, setLoading] = useState(true)
  const [facetsLoading, setFacetsLoading] = useState(true)
  const [error, setError] = useState<ApiErrorBody | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const requestId = useRef(0)

  const query = useMemo(
    () => ({
      status: filters.status.join(',') || undefined,
      submitter: filters.submitter.join(',') || undefined,
      runner: filters.runner.join(',') || undefined,
      q: debouncedSearch.trim() || undefined,
    }),
    [filters, debouncedSearch],
  )

  // 列表：page / page_size / 过滤条件 / 页头刷新信号任何一个变都重拉
  useEffect(() => {
    const id = ++requestId.current
    setLoading(true)
    setError(null)
    api
      .listTasks({ ...query, page, page_size: pageSize })
      .then((result) => {
        if (id !== requestId.current) return
        setItems(result.items)
        setTotal(result.total ?? result.items.length)
      })
      .catch((e) => {
        if (id !== requestId.current) return
        setError(toApiError(e))
        setItems([])
        setTotal(0)
      })
      .finally(() => {
        if (id === requestId.current) setLoading(false)
      })
  }, [query, page, pageSize, reloadToken, refreshKey])

  // 表头候选值：筛选变化就重拉（计数随其它列变化）
  useEffect(() => {
    let alive = true
    setFacetsLoading(true)
    api
      .listTaskFacets(query)
      .then((result) => {
        if (alive) setFacets(result)
      })
      .catch(() => {
        if (alive) setFacets(null)
      })
      .finally(() => {
        if (alive) setFacetsLoading(false)
      })
    return () => {
      alive = false
    }
  }, [query, reloadToken, refreshKey])

  /* 快捷键：`/` 聚焦搜索框（焦点已在输入控件里时不插手）；搜索框里 Esc 清空 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return
      event.preventDefault()
      searchRef.current?.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const outOfRange = total > 0 && page > totalPages
  const activeChips = (Object.keys(filters) as FacetKey[]).flatMap((key) =>
    filters[key].map((value) => ({ key, value })),
  )
  const anyFilter = activeChips.length > 0 || Boolean(effectiveSearch)

  const columns = useMemo<ColumnDef<Task, unknown>[]>(
    () => [
      {
        id: 'id',
        header: 'Task',
        meta: { className: 'min-w-[12rem]' },
        cell: ({ row }) => (
          <Link
            to={`/tasks/${row.original.id}`}
            className="group block max-w-[18rem] rounded-sm text-fg outline-none transition-colors duration-150 hover:text-primary-text focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <span className="block truncate font-medium leading-5 group-hover:underline" title={row.original.name}>{row.original.name}</span>
            <span className="mt-0.5 block font-mono text-2xs font-normal leading-4 text-fg-3">{row.original.id}</span>
          </Link>
        ),
      },
      {
        id: 'status',
        header: FACET_LABEL.status,
        meta: {
          filter: (
            <FacetFilter
              label={FACET_LABEL.status}
              selected={filters.status}
              buckets={facets?.status ?? []}
              renderValue={(value) => taskStatusMeta(value).label}
              onApply={(values) => applyFacet('status', values)}
            />
          ),
        },
        cell: ({ row }) => <TaskStatusDot status={row.original.status} />,
      },
      {
        id: 'runners',
        header: '执行进度',
        meta: { className: 'whitespace-nowrap' },
        cell: ({ row }) => <ProgressCell task={row.original} />,
      },
      {
        id: 'submitter',
        header: FACET_LABEL.submitter,
        meta: {
          className: 'whitespace-nowrap',
          filter: (
            <FacetFilter
              label={FACET_LABEL.submitter}
              selected={filters.submitter}
              buckets={facets?.submitter ?? []}
              // 下拉显示姓名（value 仍是 user:<工号>，取值契约不变，issue #322）
              renderValue={(value) => {
                const name = nameOf(value)
                const bare = value.replace(/^user:/, '')
                return name === value ? bare : `${name}（${bare}）`
              }}
              onApply={(values) => applyFacet('submitter', values)}
            />
          ),
        },
        cell: ({ row }) => {
          const raw = row.original.submitted_by
          if (!raw) return ''
          const name = nameOf(raw)
          return (
            <span title={raw} className="truncate">
              {name === raw ? raw.replace(/^user:/, '') : name}
            </span>
          )
        },
      },
      {
        id: 'submitted_at',
        header: '时间',
        meta: { className: 'whitespace-nowrap tabular-nums' },
        cell: ({ row }) => (
          <span className="block tabular-nums" title={formatRelative(row.original.submitted_at)}>
            <span className="block leading-5 text-fg-2">{formatDateTime(row.original.submitted_at)}</span>
            <span className="mt-0.5 block text-2xs leading-4 text-fg-3">耗时 {formatDuration(runDuration(row.original))}</span>
          </span>
        ),
      },
      {
        id: 'open',
        header: () => <span className="sr-only">打开</span>,
        meta: { className: 'w-8' },
        cell: () => (
          <span className="text-fg-4 transition-colors duration-150 group-hover:text-fg-2" aria-hidden>
            <ChevronRight className="size-4" />
          </span>
        ),
      },
    ],
    // facets / filters 变了要重建表头（下拉里的计数与勾选态跟着变）
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [facets, filters],
  )

  const emptyNode = (
    <div className="flex flex-col items-center gap-2 py-8" data-testid="tasks-empty">
      <img
        src={anyFilter ? '/illustrations/empty-search.webp' : '/illustrations/empty-ready.webp'}
        alt=""
        aria-hidden
        width={96}
        height={96}
        decoding="async"
        draggable={false}
        className="mb-1 size-24 select-none object-contain"
      />
      {effectiveSearch ? (
        <>
          <span className="text-sm font-medium text-fg-2">没有匹配「{effectiveSearch}」的 Task</span>
          <span className="max-w-md px-4 text-center text-2xs leading-[18px] text-fg-3" data-testid="empty-search-scope">
            已跨全部分页搜索 Task ID、名称与提交人；{activeChips.length > 0 ? '也可放宽列筛选。' : '可换个关键字或清除搜索。'}
          </span>
        </>
      ) : (
        <>
          <span className="text-sm font-medium text-fg-2">
            {anyFilter ? '当前筛选条件下没有 Task' : '还没有 Task'}
          </span>
          <span className="text-2xs text-fg-3">
            {anyFilter ? '放宽列筛选，或者清除全部条件。' : '去「提交 Task」创建第一个 Task。'}
          </span>
        </>
      )}
      {anyFilter ? (
        <Button
          size="sm"
          data-testid="empty-clear-filters"
          onClick={() =>
            updateQuery(
              effectiveSearch ? { q: null } : { status: null, submitter: null, runner: null },
              { resetPage: true },
            )
          }
        >
          {effectiveSearch ? '清除搜索' : '清除过滤'}
        </Button>
      ) : null}
    </div>
  )

  return (
    <>
      <Card>
        <CardHeader
          tone="ok"
          title="全部 Task"
          sub={loading ? '加载中…' : undefined}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <FacetFilter
                label={FACET_LABEL.runner}
                selected={filters.runner}
                buckets={facets?.runner ?? []}
                onApply={(values) => applyFacet('runner', values)}
                labeled
              />
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3"
                  aria-hidden
                />
                <Input
                  ref={searchRef}
                  value={searchDraft}
                  onChange={(event) => {
                    setSearchDraft(event.target.value)
                    updateQuery({ q: event.target.value }, { resetPage: true })
                  }}
                  onKeyDown={(event) => {
                    // Esc 清空：不读闭包里的 search——setSearchParams 是 transition，
                    // 刚打完字的那一刻闭包里还是旧值（实测 guard 会静默失效）；删一个不存在的键无害。
                    if (event.key === 'Escape') {
                      if (searchDraft) setSearchDraft('')
                      updateQuery({ q: null }, { resetPage: true })
                    }
                  }}
                  placeholder="搜索名称 / ID"
                  aria-label="搜索名称 / ID"
                  title="跨分页搜索 Task ID / 名称 / 提交人（按 / 快速聚焦）"
                  className="h-9 w-48 pl-9 pr-8 sm:w-60"
                />
                <kbd
                  aria-hidden
                  className="pointer-events-none absolute right-2 top-1/2 hidden h-5 -translate-y-1/2 items-center rounded-sm border border-line-soft bg-surface-2 px-1.5 font-mono text-2xs leading-none text-fg-3 sm:inline-flex"
                >
                  /
                </kbd>
              </div>
            </div>
          }
        />

        {compact ? (
          <div className="flex flex-wrap items-center gap-2 border-b border-line-soft px-4 py-2.5" data-testid="task-compact-filters">
            <FacetFilter
              label={FACET_LABEL.status}
              selected={filters.status}
              buckets={facets?.status ?? []}
              renderValue={(value) => taskStatusMeta(value).label}
              onApply={(values) => applyFacet('status', values)}
              labeled
            />
            <FacetFilter
              label={FACET_LABEL.submitter}
              selected={filters.submitter}
              buckets={facets?.submitter ?? []}
              renderValue={(value) => {
                const name = nameOf(value)
                const bare = value.replace(/^user:/, '')
                return name === value ? bare : `${name}（${bare}）`
              }}
              onApply={(values) => applyFacet('submitter', values)}
              labeled
            />
          </div>
        ) : null}

        {anyFilter ? (
          <div className="flex flex-wrap items-center gap-2 border-b border-line-soft px-5 py-2 text-xs text-fg-3">
            {activeChips.map((chip) => (
              <button
                key={`${chip.key}-${chip.value}`}
                type="button"
                onClick={() => applyFacet(chip.key, filters[chip.key].filter((value) => value !== chip.value))}
                aria-label={`清除${FACET_LABEL[chip.key]}筛选 ${chip.value}`}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-surface px-2.5 text-xs text-fg-2 shadow-xs transition-colors duration-150 hover:border-line-strong hover:bg-surface-2 hover:text-fg"
              >
                <span>
                  {FACET_LABEL[chip.key]}：{chip.key === 'status' ? taskStatusMeta(chip.value).label : chip.value}
                </span>
                <X className="size-3" aria-hidden />
              </button>
            ))}
            {effectiveSearch ? (
              <button
                type="button"
                onClick={() => updateQuery({ q: null }, { resetPage: true })}
                aria-label="清除搜索"
                className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-surface px-2.5 text-xs text-fg-2 shadow-xs transition-colors duration-150 hover:border-line-strong hover:bg-surface-2 hover:text-fg"
              >
                <span>搜索：{effectiveSearch}</span>
                <X className="size-3" aria-hidden />
              </button>
            ) : null}
            <Button
              size="sm"
              variant="secondary"
              className="ml-auto"
              data-testid="clear-all-filters"
              onClick={() =>
                updateQuery({ status: null, submitter: null, runner: null, q: null }, { resetPage: true })
              }
            >
              清除全部
            </Button>
          </div>
        ) : null}

        {error ? (
          <div className="p-4">
            <ErrorState error={error} onRetry={() => setReloadToken((token) => token + 1)} />
          </div>
        ) : null}

        {loading && items.length === 0 ? (
          <TableSkeleton rows={6} cols={8} />
        ) : outOfRange ? (
          <EmptyState
            data-testid="page-out-of-range"
            title={`第 ${page} 页超出范围（共 ${totalPages} 页）`}
            action={
              <Button size="sm" data-testid="back-to-first" onClick={() => updateQuery({ page: null })}>
                回到第 1 页
              </Button>
            }
          />
        ) : (
          <>
            {compact ? (
              items.length > 0 ? (
                <ul className="divide-y divide-line-soft" data-testid="task-mobile-list">
                  {items.map((task) => {
                    const rawSubmitter = task.submitted_by || ''
                    const submitterName = nameOf(rawSubmitter)
                    return (
                      <li key={task.id} data-testid={`task-mobile-card-${task.id}`}>
                        <Link
                          to={`/tasks/${task.id}`}
                          className="block px-5 py-4 outline-none transition-colors duration-150 hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/50"
                        >
                          <div className="flex items-start gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="break-words font-medium leading-5 text-fg">{task.name}</div>
                              <div className="mt-0.5 break-all font-mono text-2xs leading-4 text-fg-3">{task.id}</div>
                            </div>
                            <ChevronRight className="mt-0.5 size-4 shrink-0 text-fg-4" aria-hidden />
                          </div>
                          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
                            <TaskStatusDot status={task.status} />
                            <ProgressCell task={task} />
                          </div>
                          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-fg-3">
                            {rawSubmitter ? (
                              <span className="min-w-0 break-words" title={rawSubmitter}>
                                {submitterName === rawSubmitter ? rawSubmitter.replace(/^user:/, '') : submitterName}
                              </span>
                            ) : null}
                            <span title={formatRelative(task.submitted_at)}>提交 {formatDateTime(task.submitted_at)}</span>
                            <span>耗时 {formatDuration(runDuration(task))}</span>
                          </div>
                        </Link>
                      </li>
                    )
                  })}
                </ul>
              ) : emptyNode
            ) : (
              <DataTable
                columns={columns}
                data={items}
                rowTestId={(task) => `task-row-${task.id}`}
                /* 整行可点（鼠标）：点在链接 / 按钮上不重复处理；正在拖选文字时也不跳 */
                rowProps={(task) => ({
                  /* group：行 hover 时，名称下划线 + 行尾 › 提亮一档（同一次 hover 只做这两处反馈） */
                  className: 'group cursor-pointer',
                  onClick: (event: MouseEvent<HTMLTableRowElement>) => {
                    const target = event.target as HTMLElement | null
                    if (target?.closest('a, button, input, select, textarea, label, summary, [role="button"], [role="option"]')) return
                    if (window.getSelection()?.toString()) return
                    navigate(`/tasks/${encodeURIComponent(task.id)}`)
                  },
                })}
                empty={emptyNode}
              />
            )}            <Pagination
              total={total}
              page={page}
              pageSize={pageSize}
              disabled={loading}
              onPageChange={(next) => updateQuery({ page: next === 1 ? null : String(next) })}
              onPageSizeChange={(size) =>
                updateQuery({ page_size: size === DEFAULT_PAGE_SIZE ? null : String(size) }, { resetPage: true })
              }
            />
          </>
        )}

        {effectiveSearch && items.length > 0 ? (
          <div className="border-t border-line-soft px-5 py-2 text-2xs text-fg-3" data-testid="search-scope-note">
            搜索「{effectiveSearch}」跨全部分页共命中 {total} 条
          </div>
        ) : null}

        {facetsLoading ? (
          <span className="sr-only" aria-live="polite">
            正在刷新列筛选候选值…
          </span>
        ) : null}
      </Card>
    </>
  )
}
