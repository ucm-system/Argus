import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Download } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Banner, ErrorState } from '@/components/ui/states'
import { Dialog } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/toast'
import { LogToolbar } from '@/components/app/LogToolbar'
import { LogReaderControls, useLogFilterShortcut, type LogLevelFilter } from '@/components/app/LogReaderControls'
import { AnsiLineContent, AnsiText, LogLineRow, LogNewLinesButton, LogTerminalFrame } from '@/components/app/LogTerminal'
import type { ApiErrorBody } from '@/api/types'
import { useDebouncedValue } from '@/hooks/useDebouncedValue'
import { useFollowScroll } from '@/hooks/useFollowScroll'
import { useVirtualRows } from '@/hooks/useVirtualRows'
import { parseAnsiLines, sliceAnsiSegments } from '@/lib/ansi-log'
import { formatBytes } from '@/lib/download'
import { logMarkerTone } from '@/lib/log-markers'
import { isTqdmProgressLine, countFoldedRevisions } from '@/lib/log-text'
import { useLogViewPrefs } from '@/lib/log-view-prefs'
import { cn, copyText } from '@/lib/utils'

/** 后端 404 的 `detail.reason`：Pod 还没起来 / 还没写日志——不是错误，是「等」（#D）。 */
export function isLogNotReady(error: ApiErrorBody | null | undefined): boolean {
  const reason = (error?.detail as { reason?: string } | undefined)?.reason
  return error?.code === 'NOT_FOUND' && reason === 'log_not_ready'
}

type LineKind = 'plain' | 'time' | 'error' | 'warn' | 'restart' | 'gap' | 'ok'

const TIME_RE = /^(\[?\d{1,2}:\d{2}(?::\d{2})?\]?)\s*/

function classify(line: string): LineKind {
  if (/^---\s*\[container restarted/.test(line)) return 'restart'
  if (/^---\s*\[log gap:/.test(line)) return 'gap'
  if (/ERROR|Traceback|OOMKilled|error=|FAILED/.test(line)) return 'error'
  if (/\b(WARN|WARNING)\b/i.test(line)) return 'warn'
  if (/结论：status=succeeded|accuracy=/.test(line)) return 'ok'
  if (TIME_RE.test(line)) return 'time'
  return 'plain'
}

const LINE_CLASS: Record<LineKind, string> = {
  plain: 'text-log-time',
  time: 'text-log-time',
  error: 'text-log-error',
  warn: 'text-log-warn',
  restart: 'text-log-warn',
  gap: 'text-log-error',
  ok: 'text-log-ok',
}

/**
 * 日志面板（原型深色终端风，底 #0b1220，design web-and-delivery §4.3）：
 * 行首时间变暗；`--- [container restarted` 琥珀；`--- [log gap:` 红虚线；ERROR/Traceback 红。
 *
 * 运行中的面板由调用方的 `useLogTail` 按游标**追加**文本（不是整块替换）；
 * 这里只负责：工具条（见 `LogToolbar`）、跟随最新 / 上滚暂停、以及终端本体。
 * 不在这里做虚拟滚动（P0 单次 ≤64KiB）；10k 行以上再上 Virtualizer。
 *
 * 「展开」不再把内嵌面板拉高（那样只是把整页撑长，宽度还是原来那一列），
 * 而是换成产物文件同款 `Dialog size="xl"`：固定视口大窗 + 窗内独立滚动（#203）。
 * `stretch` 留给本来就位于弹窗里的调用方（产物文本预览），不渲染展开钮。
 */
export function LogViewer({
  text,
  loading = false,
  error = null,
  coverage,
  live = false,
  ended = false,
  lastUpdatedAt = null,
  appended = 0,
  onRetry,
  source,
  className,
  /** 整页查看器用：滚动区吃满可用高度（44rem 上限只在嵌入形态保留） */
  stretch = false,
  testIdPrefix = 'log',
  /** 日志超过 2 MB，只加载了前 2 MB（见 useLogTail）；给完整文件入口，不静默截断 */
  truncated = false,
  totalSize = null,
  windowStart = 0,
  canLoadEarlier = false,
  loadingEarlier = false,
  onLoadEarlier,
  onDownload,
  downloading = false,
  pending = null,
  expandTitle,
  expandDescription,
  endedLabel,
}: {
  text: string
  loading?: boolean
  error?: ApiErrorBody | null
  coverage?: string | null
  /** 正在追加（attempt / Task 都还没结束） */
  live?: boolean
  /** Task 已到终态：明确告诉用户日志不再更新 */
  ended?: boolean
  /** 「不再更新」的措辞：缺省说 Task；只有当前 Runner 结束时由调用方换成 Runner 口径 */
  endedLabel?: string
  lastUpdatedAt?: number | null
  appended?: number
  onRetry?: () => void
  /** 日志文件（显示名 + 查看器链接）；不再用一长串路径当灰字 hint */
  source?: { label: string; href?: string | null; testId?: string }
  className?: string
  stretch?: boolean
  /** 同页可能有多个日志面板（Deploy / Attempt），测试钩子用前缀区分 */
  testIdPrefix?: string
  /** 等待 Pod 就绪的说明（标题 + 可选的 Pod 定位信息行 + 最近事件） */
  pending?: { title: string; lines?: string[]; events?: string[] } | null
  /** 日志超过 2 MB 或处于末尾窗口模式 */
  truncated?: boolean
  /** 完整日志总字节数（用于大日志提示） */
  totalSize?: number | null
  /** 当前展示窗口的起始字节偏移（>0 表示末尾窗口） */
  windowStart?: number
  canLoadEarlier?: boolean
  loadingEarlier?: boolean
  onLoadEarlier?: () => void
  onDownload?: () => void
  downloading?: boolean
  /** 展开弹窗的标题；缺省用日志文件名（多 Runner 时调用方补上 Runner 名） */
  expandTitle?: ReactNode
  /** 展开弹窗的说明（覆盖区间 / 实时状态）；缺省按 coverage + live/ended 拼一句 */
  expandDescription?: ReactNode
}) {
  const toast = useToast()
  const [prefs] = useLogViewPrefs()
  const [filter, setFilter] = useState('')
  const debouncedFilter = useDebouncedValue(filter, 120)
  const [levelFilter, setLevelFilter] = useState<LogLevelFilter>('all')
  const filterRef = useRef<HTMLInputElement>(null)
  const parsed = useMemo(() => parseAnsiLines(text), [text])
  const lines = parsed.lines
  const foldedRevisions = useMemo(() => countFoldedRevisions(text), [text])
  const classifiedLines = useMemo(
    () => lines.map((line, index) => ({ line, index, kind: classify(line.plain), markerTone: logMarkerTone(line.plain) })),
    [lines],
  )
  const levelCounts = useMemo(() => {
    let errorCount = 0
    let warnCount = 0
    for (const item of classifiedLines) {
      if (item.markerTone) continue
      if (item.kind === 'error' || item.kind === 'gap') errorCount += 1
      else if (item.kind === 'warn' || item.kind === 'restart') warnCount += 1
    }
    return { error: errorCount, warn: warnCount }
  }, [classifiedLines])
  // 筛选 / 级别 / 字号 / 换行 / 行号变化或新日志到达时，跟随中的面板都重新贴底；暂停时不动视口。
  const follow = useFollowScroll(
    `${debouncedFilter}\u0000${levelFilter}\u0000${prefs.fontSize}\u0000${prefs.wrap}\u0000${prefs.lineNumbers}\u0000${text.length}`,
    lines.length > 0,
    appended,
  )
  const hasFilter = debouncedFilter !== ''
  const query = debouncedFilter.toLowerCase()
  const visibleLines = useMemo(() => {
    return classifiedLines.filter(({ line, kind, markerTone }) => {
      if (levelFilter === 'error' && (markerTone || (kind !== 'error' && kind !== 'gap'))) return false
      if (levelFilter === 'warn' && (markerTone || (kind !== 'warn' && kind !== 'restart'))) return false
      if (hasFilter && !line.plain.toLowerCase().includes(query)) return false
      return true
    })
  }, [classifiedLines, levelFilter, hasFilter, query])
  const totalLines = lines.length
  const visibleCount = visibleLines.length
  const lineNumberWidthCh = Math.max(2, String(totalLines).length)
  const notReady = isLogNotReady(error)
  const virtual = useVirtualRows({
    scrollerRef: follow.ref,
    count: visibleCount,
    estimateRowHeight: Math.round(prefs.fontSize * 1.65),
  })
  const renderedLines = virtual.virtualized
    ? visibleLines.slice(virtual.startIndex, virtual.endIndex)
    : visibleLines
  const [expanded, setExpanded] = useState(false)
  const dialogOpen = expanded && !stretch

  const attachScroller = useCallback((node: HTMLDivElement | null) => {
    follow.ref.current = node
    if (node) {
      node.scrollTop = node.scrollHeight
      virtual.sync()
    }
  }, [follow.ref, virtual.sync])

  const scrollToTop = useCallback(() => {
    const node = follow.ref.current
    if (!node) return
    follow.setFollowing(false)
    node.scrollTop = 0
    virtual.sync()
  }, [follow, virtual])

  const scrollToBottom = useCallback(() => {
    const node = follow.ref.current
    if (!node) return
    node.scrollTop = node.scrollHeight
    if (live) follow.resume()
    virtual.sync()
  }, [follow, live, virtual])

  /**
   * 关闭弹窗时展开按钮是重新挂载的（内嵌面板在展开态被卸载），Dialog 的「焦点还给触发元素」
   * 因此找不到目标；这里等内嵌面板挂回去后自己把焦点还给展开按钮，键盘用户不会掉到 body。
   */
  const panelRef = useRef<HTMLDivElement>(null)
  useLogFilterShortcut(panelRef, filterRef)
  const closeDialog = () => {
    setExpanded(false)
    requestAnimationFrame(() => {
      panelRef.current
        ?.querySelector<HTMLButtonElement>(`[data-testid="${testIdPrefix}-expand"]`)
        ?.focus({ preventScroll: true })
    })
  }

  const copyAll = async () => {
    const ok = await copyText(parsed.lines.map((line) => line.plain).join('\n'))
    toast({ title: ok ? '已复制日志' : '复制失败，请手动选择文本', tone: ok ? 'ok' : 'err' })
  }

  const dialogDescription = expandDescription ?? ([
    coverage ? `覆盖 ${coverage}` : null,
    live ? '实时追加中' : ended ? (endedLabel ?? 'Task 已结束，日志不再更新') : null,
  ].filter(Boolean).join(' · ') || undefined)

  const panel = (
    <div
      ref={panelRef}
      data-log-panel=""
      className={cn('flex min-w-0 flex-col gap-2', (stretch || dialogOpen) && 'min-h-0 flex-1', className)}
    >
      {truncated ? (
        <Banner
          tone="warn"
          data-testid={`${testIdPrefix}-truncated`}
          title={
            windowStart > 0
              ? `日志较大${totalSize ? `（共 ${formatBytes(totalSize)}）` : ''}，当前展示末尾 ${formatBytes(text.length)}`
              : '日志较大，这里只加载了前 2 MB'
          }
          actions={
            <div className="flex flex-wrap items-center gap-2">
              {canLoadEarlier && onLoadEarlier ? (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={loadingEarlier}
                  data-testid={`${testIdPrefix}-load-earlier`}
                  onClick={onLoadEarlier}
                >
                  加载更早日志
                </Button>
              ) : null}
              {onDownload ? (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={downloading}
                  icon={<Download className="size-3.5" aria-hidden />}
                  data-testid={`${testIdPrefix}-download`}
                  onClick={onDownload}
                >
                  下载完整日志
                </Button>
              ) : source?.href ? (
                <Link to={source.href} className="text-xs font-medium text-primary-text hover:underline">
                  打开完整日志
                </Link>
              ) : null}
            </div>
          }
        >
          {windowStart > 0
            ? '已自动定位到末尾便于排查最新输出，支持继续往前翻看或下载原始完整文件。'
            : `完整原文请查看 ${source?.label ?? '日志文件'}。`}
        </Banner>
      ) : null}

      {error && lines.length === 0 ? (
        <>
          <LogToolbar
            testIdPrefix={testIdPrefix}
            source={source}
            live={live}
            ended={ended}
            endedLabel={endedLabel}
            coverage={coverage}
            lastUpdatedAt={lastUpdatedAt}
            appended={appended}
            following={live && lines.length > 0 ? follow.following : undefined}
            onPause={() => follow.setFollowing(false)}
            onResume={follow.resume}
            onCopy={text ? () => void copyAll() : undefined}
            expanded={expanded}
            onToggleExpand={stretch ? undefined : dialogOpen ? closeDialog : () => setExpanded(true)}
          />
          {notReady ? (
            <div data-testid={`${testIdPrefix}-pending`} role="status" className={cn(dialogOpen && 'min-h-0 flex-1 overflow-auto')}>
              <Banner tone="warn" title={pending?.title ?? '等待 Pod 就绪，暂无日志'}>
                <span className="block">
                  Pod 尚未就绪或还没有写入日志，面板会自动刷新。
                </span>
                {pending?.lines?.length ? (
                  <dl className="mt-2 grid gap-x-6 gap-y-1 font-mono text-2xs sm:grid-cols-2">
                    {pending.lines.map((line) => {
                      const [k, ...rest] = line.split('=')
                      return (
                        <div key={line} className="flex gap-2">
                          <dt className="shrink-0 text-fg-3">{k}</dt>
                          <dd className="min-w-0 break-all text-fg">{rest.join('=')}</dd>
                        </div>
                      )
                    })}
                  </dl>
                ) : null}
                {pending?.events?.length ? (
                  <ul className="mt-2 space-y-0.5 text-2xs text-fg-2" data-testid={`${testIdPrefix}-pending-events`}>
                    {pending.events.map((e) => (
                      <li key={e} className="break-all">
                        <span className="text-fg-3" aria-hidden>· </span>
                        {e}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </Banner>
            </div>
          ) : (
            <ErrorState error={error} onRetry={onRetry} compact />
          )}
        </>
      ) : (
        <>
          {error ? (
            <p role="alert" className="text-xs text-danger-text">
              {error.code}：{error.message}（已收到的日志保留，稍后自动重试）
            </p>
          ) : null}
          <div
            className={cn(
              'flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-popover shadow-xs',
              (stretch || dialogOpen) && 'min-h-0 flex-1',
            )}
          >
            <div className="flex flex-col gap-2 border-b border-line-soft bg-surface-2/60 px-3.5 py-2.5">
              <LogToolbar
                testIdPrefix={testIdPrefix}
                source={source}
                live={live}
                ended={ended}
                endedLabel={endedLabel}
                coverage={coverage}
                lastUpdatedAt={lastUpdatedAt}
                appended={appended}
                following={live && lines.length > 0 ? follow.following : undefined}
                onPause={() => follow.setFollowing(false)}
                onResume={follow.resume}
                onCopy={text ? () => void copyAll() : undefined}
                expanded={expanded}
                onToggleExpand={stretch ? undefined : dialogOpen ? closeDialog : () => setExpanded(true)}
              >
                {onDownload && !truncated ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={downloading}
                    icon={<Download className="size-3.5" aria-hidden />}
                    data-testid={`${testIdPrefix}-download`}
                    onClick={onDownload}
                  >
                    下载 .log
                  </Button>
                ) : null}
              </LogToolbar>

              <LogReaderControls
                testIdPrefix={testIdPrefix}
                query={filter}
                onQueryChange={setFilter}
                total={totalLines}
                visible={visibleCount}
                levelFilter={levelFilter}
                onLevelFilterChange={setLevelFilter}
                levelCounts={levelCounts}
                inputRef={filterRef}
                onScrollTop={scrollToTop}
                onScrollBottom={scrollToBottom}
              />
            </div>

            <LogTerminalFrame
              prefs={prefs}
              className={cn(
                'relative min-w-0 overflow-hidden',
                (stretch || dialogOpen) && 'flex min-h-0 flex-1 flex-col',
              )}
            >
              {loading && lines.length === 0 ? (
                <div className="flex flex-col gap-2 p-4">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <Skeleton key={i} className="h-3 bg-terminal-fg/10" />
                  ))}
                </div>
              ) : lines.length === 0 ? (
                <p className="px-4 py-6 text-center text-xs text-log-muted">还没有日志</p>
              ) : visibleCount === 0 ? (
                <div
                  data-testid={`${testIdPrefix}-filter-empty`}
                  role="status"
                  className="flex flex-col items-center gap-2 px-4 py-8 text-center text-xs text-log-muted"
                >
                  <p className="break-all">
                    {hasFilter ? `没有匹配“${filter}”的日志行` : '当前级别筛选下没有日志行'}
                  </p>
                  <button
                    type="button"
                    data-testid={`${testIdPrefix}-filter-empty-clear`}
                    onClick={() => {
                      setFilter('')
                      setLevelFilter('all')
                      filterRef.current?.focus()
                    }}
                    className="inline-flex h-8 items-center rounded-md border border-line bg-surface px-3 text-xs font-medium text-fg-2 outline-none transition-colors hover:bg-line-soft hover:text-fg focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  >
                    清空筛选
                  </button>
                </div>
              ) : (
                <div
                  ref={attachScroller}
                  onScroll={() => {
                    follow.onScroll()
                    virtual.onScroll()
                  }}
                  data-testid={`${testIdPrefix}-scroller`}
                  data-virtualized={virtual.virtualized ? 'true' : 'false'}
                  className={cn(
                    'overflow-auto px-4 py-3',
                    stretch || dialogOpen
                      ? 'min-h-0 flex-1'
                      : live
                        ? 'max-h-[28rem]'
                        : 'max-h-[36rem]',
                  )}
                  role="log"
                  aria-live="off"
                >
                  {virtual.topSpacerPx > 0 ? <div style={{ height: virtual.topSpacerPx }} aria-hidden /> : null}
                  {renderedLines.map(({ line, index, kind, markerTone }) => {
                    const lineNumber = index + 1
                    const lineNumberTestId = `${testIdPrefix}-line-no`
                    if (markerTone) {
                      return (
                        <LogLineRow
                          key={index}
                          testId="log-marker"
                          markerTone={markerTone}
                          showLineNumbers={prefs.lineNumbers}
                          lineNumber={lineNumber}
                          lineNumberTestId={lineNumberTestId}
                          lineNumberWidthCh={lineNumberWidthCh}
                          wrap
                          className={cn(
                            'my-1 text-center',
                            markerTone === 'warn' && 'text-log-warn',
                            markerTone === 'danger' && 'text-log-error',
                            markerTone === 'neutral' && 'text-log-muted',
                          )}
                          contentClassName="flex min-w-0 flex-1 items-center gap-3 text-center"
                        >
                          <span className="h-px flex-1 bg-terminal-fg/10" aria-hidden />
                          <span className="whitespace-pre-wrap break-all">
                            <AnsiLineContent line={line} highlight={debouncedFilter} />
                          </span>
                          <span className="h-px flex-1 bg-terminal-fg/10" aria-hidden />
                        </LogLineRow>
                      )
                    }
                    const match = TIME_RE.exec(line.plain)
                    const progress = isTqdmProgressLine(line.plain)
                    const rowTone = kind === 'error' || kind === 'gap' ? 'error' : kind === 'warn' || kind === 'restart' ? 'warn' : undefined
                    return (
                      <LogLineRow
                        key={index}
                        testId={`${testIdPrefix}-line`}
                        progress={progress}
                        rowTone={rowTone}
                        showLineNumbers={prefs.lineNumbers}
                        lineNumber={lineNumber}
                        lineNumberTestId={lineNumberTestId}
                        lineNumberWidthCh={lineNumberWidthCh}
                        wrap={prefs.wrap}
                        className={cn(
                          LINE_CLASS[kind],
                          progress && 'text-log-ok',
                        )}
                      >
                        {match ? (
                          <>
                            <span className="mr-2 text-log-muted">{match[0].trim()}</span>
                            <AnsiText segments={sliceAnsiSegments(line.segments, match[0].length)} highlight={debouncedFilter} />
                          </>
                        ) : (
                          <AnsiLineContent line={line} highlight={debouncedFilter} />
                        )}
                      </LogLineRow>
                    )
                  })}
                  {virtual.bottomSpacerPx > 0 ? <div style={{ height: virtual.bottomSpacerPx }} aria-hidden /> : null}
                </div>
              )}
              {follow.unread > 0 ? (
                <LogNewLinesButton
                  count={follow.unread}
                  onResume={follow.resume}
                  testId={`${testIdPrefix}-new-logs`}
                />
              ) : null}
            </LogTerminalFrame>
          </div>
          {foldedRevisions > 0 ? (
            <p data-testid={`${testIdPrefix}-folded`} className="text-2xs leading-4 text-fg-3">
              已折叠 {foldedRevisions} 次进度刷新（\r）；下载仍是原始文件。
            </p>
          ) : null}
        </>
      )}
    </div>
  )

  if (!dialogOpen) return panel

  return (
    <Dialog
      open
      onClose={closeDialog}
      size="xl"
      title={expandTitle ?? (source?.label ? <span className="break-all font-mono text-sm">{source.label}</span> : '日志')}
      description={dialogDescription}
    >
      {panel}
    </Dialog>
  )
}
