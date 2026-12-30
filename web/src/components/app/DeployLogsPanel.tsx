import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Download, Loader2 } from 'lucide-react'
import { api, isApiClientError } from '@/api'
import { toApiError } from '@/api/client'
import type { ApiErrorBody, Deploy, DeployLogEntry, DeployLogPod, DeployLogs, DeployPod } from '@/api/types'
import { LogToolbar } from '@/components/app/LogToolbar'
import { LogReaderControls, useLogFilterShortcut, type LogLevelFilter } from '@/components/app/LogReaderControls'
import { AnsiLineContent, LogLineRow, LogNewLinesButton, LogTerminalFrame } from '@/components/app/LogTerminal'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Banner, EmptyState, ErrorState } from '@/components/ui/states'
import { useDebouncedValue } from '@/hooks/useDebouncedValue'
import { useFollowScroll } from '@/hooks/useFollowScroll'
import { useVirtualRows } from '@/hooks/useVirtualRows'
import { LOG_POLL_INTERVAL_MS } from '@/hooks/useLogTail'
import { formatBytes, saveBlob } from '@/lib/download'
import { deployPodEmptyNotice, describeDeployWait } from '@/lib/deploy-wait'
import { stripErrorCodePrefix } from '@/lib/error-format'
import { emptyAnsiStyle, parseAnsiLines, type AnsiLine } from '@/lib/ansi-log'
import { logMarkerTone } from '@/lib/log-markers'
import { isTqdmProgressLine } from '@/lib/log-text'
import { useLogViewPrefs, type LogViewPrefs } from '@/lib/log-view-prefs'
import { cn } from '@/lib/utils'

/**
 * Deploy Pod 日志面板（契约 v2：`GET /tasks/{id}/deploy/logs`，07 §5.1「部署 Pod 日志在 deploy 节点下按 Pod 分页签」）。
 *
 * `?pod=` 可选：单 Pod 直接服务、多 Pod 必选（缺了 409 `pod_ambiguous`，不存在的 pod 404），
 * `offset` 只作用于该 Pod 的日志流，`tail_lines` 与 `offset` 二选一；
 * `pods[]` / `gaps[]` 每次返回全部 Pod（用来渲染页签）。
 *
 * 三条必须守住的语义：
 *  1. 一个部署可能多个 Pod：**按 Pod 分页签，不合并**；多容器 Pod 再按容器分子页签（一条容器一条日志流）；
 *  2. `gaps[]` 是事实缺口（Pod 重启 / 回收），要在时间轴上**显式插一条**「此处不连续」；
 *  3. `pods=[]` 时**不发日志请求**：排队中就说排队，已回收 / 外接模式就说原因。
 *     Pod 清单从无到有的刷新在上一层（RunnerLogPanel 运行中轮询 `GET /tasks/{id}/deploy`），
 *     本组件只消费 `pods`——别在这里再加一套"0 Pod 也轮询日志端点"的逻辑。
 *
 * 运行中（`live`）按 `offset` 游标轮询、**追加**新 entry；Task 终态后停止轮询并标注
 * 「Task 已结束，日志不再更新」。轮询用递归 `setTimeout`，同一时刻只有一次在飞，
 * 切 Pod / 切页签 / 卸载都会清掉。
 */

function lineLevel(line: string): 'error' | 'warn' | 'ok' | null {
  if (/\b(ERROR|FATAL|panic|OOMKilled)\b/i.test(line)) return 'error'
  if (/\b(WARN|WARNING|restart|timeout|retry)\b/i.test(line)) return 'warn'
  if (/\b(ready|listening|succeeded|recovered)\b/i.test(line)) return 'ok'
  return null
}

/** 深色终端里按行着色：错误红、告警/重启琥珀、成功绿，时间戳稍亮。 */
function lineClass(line: string): string {
  const level = lineLevel(line)
  if (level === 'error') return 'text-log-error'
  if (level === 'warn') return 'text-log-warn'
  if (level === 'ok') return 'text-log-ok'
  if (/^\d{2}:\d{2}:\d{2}/.test(line)) return 'text-log-time'
  return 'text-log-muted'
}

/** gap 的时间戳只显示到秒，省得一行被塞满。 */
function formatGapTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleTimeString('zh-CN', { hour12: false })
}

interface DeployLogRow {
  line: AnsiLine
  /** 该行在 entry 内的下标（key 用） */
  index: number
  /** 终端里的原始行号（1 起；服务端 offset 是 0 起的行偏移） */
  lineNumber: number
}

function LogBlock({
  rows,
  prefs,
  lineNumberWidthCh,
  highlight,
}: {
  rows: DeployLogRow[]
  prefs: LogViewPrefs
  lineNumberWidthCh: number
  highlight?: string
}) {
  return (
    <div>
      {rows.map(({ line, index, lineNumber }) => {
        // 与 LogViewer 同一套语义：标记行是分隔条，不是正文；内容原样保留。
        const markerTone = logMarkerTone(line.plain)
        const level = markerTone ? null : lineLevel(line.plain)
        return (
          <LogLineRow
            key={index}
            testId={markerTone ? 'log-marker' : 'deploy-log-line'}
            markerTone={markerTone}
            rowTone={level === 'error' || level === 'warn' ? level : undefined}
            progress={isTqdmProgressLine(line.plain)}
            showLineNumbers={prefs.lineNumbers}
            lineNumber={lineNumber}
            lineNumberTestId="deploy-log-line-no"
            lineNumberWidthCh={lineNumberWidthCh}
            wrap={markerTone ? true : prefs.wrap}
            className={cn(
              markerTone
                ? undefined
                : lineClass(line.plain),
            )}
            contentClassName={markerTone ? cn(
              // 分隔行：黄/红字 + 上下发丝线；不染底不加圆角（色块像不可点的告警卡）
              'my-1 flex min-w-0 flex-1 items-center gap-3 border-y border-terminal-fg/10 py-0.5 text-center',
              markerTone === 'warn' && 'text-log-warn',
              markerTone === 'danger' && 'text-log-error',
              markerTone === 'neutral' && 'text-log-muted',
            ) : undefined}
          >
            <AnsiLineContent line={line} highlight={highlight} />
          </LogLineRow>
        )
      })}
    </div>
  )
}

/**
 * 一条真实日志段：服务端只在有行时返回 entry（line_count>0 且正文非空）。
 * 空段（旧服务端在 EOF 返回的 line_count=0 占位）不是可消费的日志——它不能占用 offset（#372）。
 */
function isRealEntry(entry: DeployLogEntry): boolean {
  return entry.line_count > 0 && typeof entry.text === 'string' && entry.text.length > 0
}

/** 已消费到的行号（下一页 / 下一轮轮询的游标） */
function cursorOf(entries: DeployLogEntry[]): number {
  return entries.reduce((max, entry) => Math.max(max, entry.offset + entry.line_count), 0)
}

/**
 * 把同一 Pod/容器且 offset 连续的相邻段合并成一个日志块（#372）：
 * 轮询拿到的多个小 chunk 不该在终端里反复插"从第 N 行"标题；
 * 只有换 Pod/容器、或 offset 不连续（有缺口）时才保留为独立段。
 */
function mergeEntries(entries: DeployLogEntry[]): DeployLogEntry[] {
  const out: DeployLogEntry[] = []
  for (const entry of entries) {
    if (!isRealEntry(entry)) continue
    const last = out[out.length - 1]
    if (
      last &&
      last.pod === entry.pod &&
      (last.container ?? '') === (entry.container ?? '') &&
      last.offset + last.line_count === entry.offset
    ) {
      out[out.length - 1] = {
        ...last,
        line_count: last.line_count + entry.line_count,
        text: `${last.text}\n${entry.text}`,
      }
    } else {
      out.push({ ...entry })
    }
  }
  return out
}

/** 归一化一次响应：丢掉空段，合并连续段。 */
function normalizeEntries(entries: DeployLogEntry[]): DeployLogEntry[] {
  return mergeEntries(entries)
}

/** 已消费的段是否覆盖了 next 的整段行区间（合并后的段可能覆盖多个原始 offset）。 */
function coversEntry(previous: DeployLogEntry, next: DeployLogEntry): boolean {
  if (previous.pod !== next.pod || (previous.container ?? '') !== (next.container ?? '')) return false
  return next.offset >= previous.offset && next.offset + next.line_count <= previous.offset + previous.line_count
}

/**
 * 追加去重（#372）：
 *  - 空段 / line_count<=0 的占位 entry 不进入结果，也不占用 offset；
 *  - 去重按同一 Pod/容器内"已消费的行区间"判断，不只看起始 offset；
 *  - 同一 Pod/容器且 offset 连续的相邻段合并为一个日志块。
 */
function appendEntries(previous: DeployLogEntry[], next: DeployLogEntry[]): DeployLogEntry[] {
  const kept = normalizeEntries(previous)
  const fresh = normalizeEntries(next).filter((entry) => !kept.some((existing) => coversEntry(existing, entry)))
  return normalizeEntries([...kept, ...fresh])
}

/**
 * 丢掉 fromOffset 起已消费的行（entry 跨过起点时只保留前缀）。
 * 用于 overlap 轮询：先移除旧的尾行，再叠加重拉回来的最新内容。
 */
function trimEntriesFrom(entries: DeployLogEntry[], fromOffset: number): DeployLogEntry[] {
  const out: DeployLogEntry[] = []
  for (const entry of normalizeEntries(entries)) {
    if (entry.offset >= fromOffset) continue
    if (entry.offset + entry.line_count <= fromOffset) {
      out.push(entry)
      continue
    }
    const keep = Math.max(0, fromOffset - entry.offset)
    if (keep <= 0) continue
    const lines = entry.text.split('\n')
    out.push({
      ...entry,
      line_count: keep,
      text: lines.slice(0, keep).join('\n'),
    })
  }
  return out
}

/**
 * overlap 轮询的合并：保留 fromOffset 之前的历史，丢掉旧的尾行，再叠加本次
 * 重新读到的行（服务端从 max(0, cursor-overlap) 返回，已含更新后的尾行）。
 */
function overlayEntries(previous: DeployLogEntry[], next: DeployLogEntry[], fromOffset: number): DeployLogEntry[] {
  return normalizeEntries([...trimEntriesFrom(previous, fromOffset), ...normalizeEntries(next)])
}

function sameEntries(left: DeployLogEntry[], right: DeployLogEntry[]): boolean {
  if (left.length !== right.length) return false
  return left.every((entry, index) => {
    const other = right[index]
    if (!other) return false
    return (
      entry.pod === other.pod &&
      (entry.container ?? '') === (other.container ?? '') &&
      entry.offset === other.offset &&
      entry.line_count === other.line_count &&
      entry.text === other.text
    )
  })
}

interface DeployLogView {
  task_id: string
  entries: DeployLogEntry[]
  gaps: DeployLogs['gaps']
  truncated: boolean
  next_offset: number
  /** 最近一次响应里的 Pod 页签元数据（容器流清单从这里来） */
  pods: DeployLogPod[]
  /** 日志目录（相对 Task 目录）；下载落盘日志用 */
  logDir?: string
  /** 服务端对"这次没有日志行"的说明（尚未落盘等），有就原样展示 */
  message?: string
  /** 采集器的命名空间级错误（典型：没有读取 Pod 日志的权限）——有它就说明日志根本没在采集 */
  collectorError?: string
}

/** `container` 是用户在容器页签上选的流；没选（null）时不带参数，由服务端取该 Pod 的第一条流。 */
function containerParam(container: string | null): { container?: string } {
  return container ? { container } : {}
}

function toView(data: DeployLogs): DeployLogView {
  return {
    task_id: data.task_id,
    entries: normalizeEntries(data.entries),
    gaps: data.gaps,
    truncated: data.truncated,
    next_offset: data.next_offset,
    pods: data.pods ?? [],
    logDir: data.log_dir,
    message: data.message,
    collectorError: data.collector_error,
  }
}

/** 部署 release 名：优先用快照字段，其次从 endpoint.deploy_ref / label_selector 取。 */
function deployReleaseName(deploy: Deploy | null | undefined): string | null {
  if (deploy?.release_name) return deploy.release_name
  const ref = deploy?.endpoint?.deploy_ref
  if (ref && ref.includes('/')) return ref.slice(ref.lastIndexOf('/') + 1) || null
  const selector = deploy?.label_selector ?? ''
  for (const part of selector.split(',')) {
    const trimmed = part.trim()
    if (trimmed.startsWith('helm-release-name=')) return trimmed.slice('helm-release-name='.length) || null
  }
  return null
}

/**
 * Pod 页签显示名：去掉部署 release 前缀（`arg-<hash>[-<用户片段>]-`），只留服务后缀，
 * 例如 `arg-6644baf9dcb1-dev-mock-llm-0` → `mock-llm-0`。完整名字保留在 title / aria-label /
 * data-pod-name，下载仍用完整名字；若短名重复或为空则回退完整名，绝不丢失可辨别性。
 */
function podShortLabels(podNames: readonly string[], releaseName: string | null): Map<string, string> {
  const names = [...new Set(podNames)]
  const labels = new Map<string, string>()
  const releasePrefix = releaseName ? `${releaseName}-` : ''
  const allMatchRelease = releasePrefix && names.every((name) => name.startsWith(releasePrefix))
  for (const name of names) {
    let label = name
    if (allMatchRelease) {
      label = name.slice(releasePrefix.length)
    } else {
      // 快照没有 release_name 时的退路：至少去掉 `arg-<随机串>-`；用户名片段保持不动。
      const match = /^arg-[a-z0-9]{6,}-(.+)$/i.exec(name)
      if (match?.[1]) label = match[1]
    }
    labels.set(name, label)
  }
  const counts = new Map<string, number>()
  for (const label of labels.values()) counts.set(label, (counts.get(label) ?? 0) + 1)
  for (const [full, label] of labels) {
    if (!label || (counts.get(label) ?? 0) > 1) labels.set(full, full)
  }
  return labels
}

/** 这次响应有没有带来日志行（"最后更新"只跟真正的日志行走，空响应不算刷新） */
function hasLogLines(entries: DeployLogEntry[]): boolean {
  return entries.some(isRealEntry)
}

export interface DeployLogsPanelProps {
  taskId: string
  /** attempt 序号；缺省取最新 attempt（`?attempt=`） */
  attempt?: number
  /** `GET /tasks/{id}/deploy` 的 `deploy.phase`：pods 为空时用它判断"排队中"还是"已回收" */
  deployState: string | null
  /** `GET /tasks/{id}/deploy` 的 pods：有 Pod 才请求日志端点 */
  pods: DeployPod[]
  /** `/deploy` 的 deploy 摘要（phase / queue 水位 / waited_seconds）：等待阶段与空态用 */
  deploy?: Deploy | null
  /** `GET /tasks/{id}/deploy` 的 `pods_message`：pods 为空时服务端给出的原因 */
  podsMessage?: string | null
  /** Task 是否仍在运行：运行中才轮询（终态停止，避免长尾请求） */
  live?: boolean
  /** 受控的当前 Pod（Pod 拓扑表点某一行时由外部切换） */
  pod?: string | null
  /** 切 Pod 时通知外部（表格高亮 / 滚动定位） */
  onPodChange?: (name: string) => void
}

export function DeployLogsPanel({
  taskId,
  attempt,
  deployState,
  pods,
  deploy = null,
  podsMessage = null,
  live = false,
  pod: podProp = null,
  onPodChange,
}: DeployLogsPanelProps) {
  const [pod, setPod] = useState<string | null>(null)
  const [tailLatest, setTailLatest] = useState(false)
  const [data, setData] = useState<DeployLogView | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<ApiErrorBody | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)
  const [appended, setAppended] = useState(0)
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  /** 多容器 Pod 的容器页签：用户选中的日志流（落盘文件名 `<pod>.<container>.log`）；null = 服务端缺省的第一条流 */
  const [container, setContainer] = useState<string | null>(null)
  const [downloading, setDownloading] = useState(false)
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null)
  const [downloadError, setDownloadError] = useState<ApiErrorBody | null>(null)
  /** 展开为大窗（#203）：在固定视口弹窗里看，日志在窗内独立滚动，不把整页撑长 */
  const [expanded, setExpanded] = useState(false)
  /** 终端筛选（大小写不敏感）、级别快筛与共享阅读偏好；筛选只影响展示，下载始终走原始落盘文件。 */
  const [filter, setFilter] = useState('')
  const [levelFilter, setLevelFilter] = useState<LogLevelFilter>('all')
  const filterRef = useRef<HTMLInputElement>(null)
  const [prefs] = useLogViewPrefs()
  /**
   * 切 Pod 不闪（issue #190 讨论反馈）：data 归属的 Pod + stale-while-revalidate——
   * 切页签时**保留旧 Pod 的内容降透明度展示**，新 Pod 首页到达后再整体替换；
   * 只在完全没有内容（首屏）时才走骨架屏。ref 镜像供 effect 内读取（不进依赖）。
   */
  const [switching, setSwitching] = useState(false)
  const dataRef = useRef<DeployLogView | null>(null)
  /** data 归属的完整流键（task/attempt/pod）——跨 Task 导航时不误用旧 Task 的内容 */
  const dataStreamRef = useRef<string | null>(null)
  const putData = (next: DeployLogView | null, pod: string | null) => {
    dataRef.current = next
    dataStreamRef.current = pod == null ? null : `${taskId}/${attempt ?? 1}/${pod}`
    setData(next)
  }

  const cursorRef = useRef(0)

  /**
   * Pod 页签的权威元数据（issue #368）：`/deploy/logs` 每次响应的 `pods[]` 来自采集器最新
   * 事实（restarts / ready / containers），`/deploy` 的快照只是还没收到日志响应时的兜底。
   * 合并而不是整体替换：旧服务端可能只给 `pods: []`（见“尚未落盘且没给容器清单”的响应），
   * 此时保留 `/deploy` 的列表；logs 响应里新发现的 Pod 追加进页签，同名项以 logs 为准。
   */
  const tabPods = useMemo(() => {
    const meta = data?.pods ?? []
    if (meta.length === 0) return pods
    const byName = new Map<string, DeployPod | DeployLogPod>()
    for (const item of pods) byName.set(item.name, item)
    for (const item of meta) byName.set(item.name, { ...byName.get(item.name), ...item })
    return [...byName.values()]
  }, [pods, data])

  const releaseName = useMemo(() => deployReleaseName(deploy), [deploy])
  const podLabels = useMemo(() => podShortLabels(tabPods.map((item) => item.name), releaseName), [tabPods, releaseName])
  const podLabel = useCallback((name: string) => podLabels.get(name) ?? name, [podLabels])

  // 页签默认选第一个 Pod；`pods` 变了就回落到第一个。外部传入的 `pod` 优先（Pod 拓扑表点击）。
  const selectedPod = useMemo(() => {
    if (tabPods.length === 0) return null
    const wanted = podProp ?? pod
    return tabPods.some((item) => item.name === wanted) ? (wanted as string) : (tabPods[0]?.name ?? null)
  }, [tabPods, pod, podProp])

  /**
   * 当前流键的**最新值镜像**。异步回调里读不到重渲染后的值，「加载更多」要靠它判断
   * "我这次请求回来时，用户是不是已经切走了"。
   *
   * 键必须覆盖首屏 effect 的**全部** deps（task/attempt/pod/container/tailLatest）：它们任一变化都会
   * 把 `cursorRef` 重置为 0。只带 task/attempt/pod 的话——在容器 A 点「加载更多」、切到容器 B、
   * A 的响应才回来——守卫会放行，于是把 B 的游标推到没拉过的行后面（永久丢行），还会把 A 的
   * entry 追加进 B 的流（`appendEntries` 只按 pod:offset 去重，分不出来）。
   */
  const streamKeyRef = useRef<string | null>(null)
  streamKeyRef.current =
    selectedPod == null ? null : `${taskId}/${attempt ?? 1}/${selectedPod}/${container ?? ''}/${tailLatest ? 'tail' : 'full'}`

  /**
   * 当前 Pod 的容器日志流。权威来源是 `/deploy/logs` 的 `pods[].containers`（服务端按落盘文件与
   * 采集器快照给出，默认容器 `name: ''` 排第一；日志尚未落盘的容器也在内）。
   * 响应还没到或服务端没给时，退回已返回 entry 的 container；都没有就按默认容器（`<pod>.log`）
   * 显示。**不按 Pod 角色猜容器名**——曾把单容器 Pod 显示成不存在的 `<pod>.main.log`，
   * 让人以为文件名约定出了问题。
   */
  const containerNames = useMemo(() => {
    const meta = tabPods.find((item) => item.name === selectedPod)
    // 服务端给了清单就以它为准（单容器 Pod 是 ['']：默认容器，没有页签）；空名不丢弃，
    // 否则会落回下面的推断，把不存在的容器名拼进文件名。
    if (meta?.containers && meta.containers.length > 0) return meta.containers.map((item) => item.name)
    const names = new Set<string>()
    for (const entry of data?.entries ?? []) {
      if (entry.pod === selectedPod && entry.container) names.add(entry.container)
    }
    return names.size > 0 ? [...names] : ['']
  }, [data, selectedPod, tabPods])

  /** 当前展示的容器页签（第一条流的下标即服务端不带 `container` 时取的那一条） */
  const selectedContainer = container && containerNames.includes(container) ? container : (containerNames[0] ?? null)

  /** 部署等待阶段（#373）：无 Pod 的空态、Pod 尚未调度时的说明与摘要页共用同一套映射。 */
  const deployDoc = useMemo(
    () => deploy ?? (deployState ? ({ phase: deployState as Deploy['phase'] }) : null),
    [deploy, deployState],
  )
  const wait = useMemo(() => describeDeployWait(deployDoc, pods), [deployDoc, pods])

  // 切 Pod 时容器选择回到该 Pod 的第一个
  useEffect(() => {
    setContainer(null)
    setDownloadNotice(null)
    setDownloadError(null)
  }, [selectedPod])

  /**
   * 按 entry 顺序解析 ANSI 并把 SGR 状态带到下一段（跨 entry 延续）。
   * 行号按服务端 offset（0 起）还原成原始 1 起行号；筛选后仍显示原行号。
   */
  const parsedEntries = useMemo(() => {
    let state = emptyAnsiStyle()
    return (data?.entries ?? []).map((entry) => {
      const parsed = parseAnsiLines(entry.text, state)
      state = parsed.finalState
      return { entry, lines: parsed.lines }
    })
  }, [data?.entries])
  const lineCount = data?.entries.reduce((sum, entry) => sum + entry.line_count, 0) ?? 0
  const totalLines = parsedEntries.reduce((sum, item) => sum + item.lines.length, 0)
  const levelCounts = useMemo(() => {
    let errorCount = 0
    let warnCount = 0
    for (const { lines } of parsedEntries) {
      for (const line of lines) {
        if (logMarkerTone(line.plain)) continue
        const level = lineLevel(line.plain)
        if (level === 'error') errorCount += 1
        else if (level === 'warn') warnCount += 1
      }
    }
    return { error: errorCount, warn: warnCount }
  }, [parsedEntries])
  const debouncedFilter = useDebouncedValue(filter, 120)
  const hasFilter = debouncedFilter !== ''
  const query = debouncedFilter.toLowerCase()
  const visibleEntries = useMemo(() => {
    return parsedEntries.flatMap(({ entry, lines }) => {
      const rows: DeployLogRow[] = lines.flatMap((line, index) => {
        if (levelFilter !== 'all') {
          if (logMarkerTone(line.plain)) return []
          if (lineLevel(line.plain) !== levelFilter) return []
        }
        if (hasFilter && !line.plain.toLowerCase().includes(query)) return []
        return [{ line, index, lineNumber: entry.offset + index + 1 }]
      })
      return rows.length > 0 ? [{ entry, rows }] : []
    })
  }, [parsedEntries, levelFilter, hasFilter, query])
  const visibleCount = visibleEntries.reduce((sum, item) => sum + item.rows.length, 0)
  const lineNumberWidthCh = Math.max(2, String(totalLines).length)
  // 新日志到达 / 筛选 / 级别 / 偏好变化时，跟随中的终端重新贴底；暂停时不动视口。
  const follow = useFollowScroll(
    `${lineCount}\u0000${totalLines}\u0000${debouncedFilter}\u0000${levelFilter}\u0000${prefs.fontSize}\u0000${prefs.wrap}\u0000${prefs.lineNumbers}`,
    lineCount > 0,
    appended,
  )
  const flatItems = useMemo(() => {
    type FlatItem =
      | { kind: 'header'; key: string; label: string }
      | { kind: 'row'; key: string; row: DeployLogRow }
    const out: FlatItem[] = []
    visibleEntries.forEach(({ entry, rows }, entryIdx) => {
      const previous = entryIdx > 0 ? visibleEntries[entryIdx - 1]?.entry : null
      const discontinuous =
        previous != null &&
        (previous.pod !== entry.pod ||
          (previous.container ?? '') !== (entry.container ?? '') ||
          previous.offset + previous.line_count !== entry.offset)
      if (discontinuous) {
        out.push({
          kind: 'header',
          key: `hdr-${entry.pod}-${entry.container ?? ''}-${entry.offset}`,
          label: `── ${podLabel(entry.pod)}${entry.container ? ` · ${entry.container}` : ''} · 从第 ${entry.offset} 行 ──`,
        })
      }
      for (const row of rows) {
        out.push({
          kind: 'row',
          key: `row-${entry.pod}-${entry.container ?? ''}-${entry.offset}-${row.index}`,
          row,
        })
      }
    })
    return out
  }, [visibleEntries, podLabel])
  const virtual = useVirtualRows({
    scrollerRef: follow.ref,
    count: flatItems.length,
    estimateRowHeight: Math.round(prefs.fontSize * 1.65),
  })
  const renderedItems = virtual.virtualized ? flatItems.slice(virtual.startIndex, virtual.endIndex) : flatItems

  /**
   * 弹窗内容在 Radix Portal 的第二次 commit 才挂上，父组件 effect 拿 ref 时为 null；
   * 用回调 ref 在滚动容器挂载那一刻贴底（展开大窗 / 关闭回内嵌都从最新一行开始）。
   */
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
    if (live && !tailLatest) follow.resume()
    virtual.sync()
  }, [follow, live, tailLatest, virtual])

  /** 关闭弹窗后把焦点还给重新挂载的展开按钮（同 LogViewer：#203）。 */
  const panelRef = useRef<HTMLDivElement>(null)
  useLogFilterShortcut(panelRef, filterRef)
  const closeDialog = () => {
    setExpanded(false)
    requestAnimationFrame(() => {
      panelRef.current
        ?.querySelector<HTMLButtonElement>('[data-testid="deploy-log-expand"]')
        ?.focus({ preventScroll: true })
    })
  }

  // Pod 全部回收（或切到没有 Pod 的 Task）时数据源已经没了：收起大窗，别留下一个悬空的弹窗。
  useEffect(() => {
    if (tabPods.length === 0) setExpanded(false)
  }, [tabPods.length])

  /* ------------------------------------------------------ 首屏：全量（或 tail） */
  useEffect(() => {
    if (!selectedPod) {
      putData(null, null)
      setLoading(false)
      setError(null)
      setAppended(0)
      setLastUpdatedAt(null)
      setSwitching(false)
      return
    }
    let alive = true
    cursorRef.current = 0
    setError(null)
    setMoreError(null)
    setAppended(0)
    // stale-while-revalidate：手里已有**别的流**（task/attempt/pod 任一不同）的内容 →
    // 先保留展示（降透明度），新 Pod 首页到达后整体替换；没有内容（首屏/清空后）才走骨架屏。
    const wantStream = `${taskId}/${attempt ?? 1}/${selectedPod}`
    const stale = dataRef.current != null && dataStreamRef.current !== wantStream
    setSwitching(stale)
    if (stale) {
      setLoading(false)
    } else {
      putData(null, null)
      setLoading(true)
    }
    api
      .getTaskDeployLogs(taskId, {
        attempt,
        pod: selectedPod,
        ...containerParam(container),
        // tail_lines 与 offset 二选一：要看最新就不带 offset
        ...(tailLatest ? { tail_lines: 40 } : { offset: 0 }),
      })
      .then(
        (next) => {
          if (!alive) return
          // 游标只按真实返回行推进（空段 / line_count<=0 不算消费）。
          cursorRef.current = cursorOf(normalizeEntries(next.entries))
          putData(toView(next), selectedPod)
          setSwitching(false)
          setLoading(false)
          // "最后更新"只跟真正的日志走：尚未落盘的空响应不是一次刷新，不能显示成"刚刚更新过"。
          if (hasLogLines(next.entries)) setLastUpdatedAt(Date.now())
        },
        (e: unknown) => {
          if (!alive) return
          setError(toApiError(e))
          setSwitching(false)
          setLoading(false)
        },
      )
    return () => {
      alive = false
    }
    // container 只在用户点页签时变化；服务端缺省取的就是第一条流，首屏不必等容器清单到达再重取。
  }, [taskId, attempt, selectedPod, tailLatest, reloadToken, container])

  /* ------------------------------------------------------ 轮询：按游标追加 */
  useEffect(() => {
    if (!live || !selectedPod || tailLatest) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null

    const tick = async () => {
      try {
        const previousCursor = cursorRef.current
        const overlap = previousCursor > 0 ? 1 : 0
        const next = await api.getTaskDeployLogs(taskId, {
          attempt, pod: selectedPod, ...containerParam(container), offset: previousCursor,
          ...(overlap > 0 ? { overlap } : {}),
        })
        if (!alive) return
        const realEntries = normalizeEntries(next.entries)
        const nextCursor = Math.max(previousCursor, cursorOf(realEntries))
        cursorRef.current = nextCursor
        const previous = dataRef.current
        const fromOffset = Math.max(0, previousCursor - overlap)
        // 兼容不识别 overlap 的旧服务端/桩：它仍从 offset 开始返回，这时绝不能
        // 把已消费的最后一行先裁掉（那会丢历史），退回原有的追加语义。
        const overlapHonored =
          overlap > 0 && realEntries.length > 0 && (realEntries[0]?.offset ?? previousCursor) <= fromOffset
        const merged = previous
          ? {
              ...previous,
              entries: overlapHonored
                ? overlayEntries(previous.entries, next.entries, fromOffset)
                : appendEntries(previous.entries, next.entries),
              gaps: next.gaps,
              truncated: next.truncated,
              next_offset: next.next_offset,
              // "尚未落盘"这类空响应带的 pods 可能只有采集器快照里的拓扑：别用它清掉已有的容器流清单。
              pods: next.pods?.length ? next.pods : previous.pods,
              logDir: next.log_dir ?? previous.logDir,
              // 新日志行到达后，之前"尚未落盘"的说明就不该再挂着。
              message: next.message ?? (realEntries.length > 0 ? undefined : previous.message),
              // 采集器的错误以最新一次响应为准：授权修好后它消失，横幅随之收起。
              collectorError: next.collector_error,
            }
          : toView(next)
        putData(merged, selectedPod)
        // overlap 会重复返回上一行，不能按响应行数累加「新增」；只计游标净增长。
        setAppended((count) => count + Math.max(0, nextCursor - previousCursor))
        if (
          hasLogLines(realEntries) &&
          (nextCursor > previousCursor || !previous || !sameEntries(normalizeEntries(previous.entries), merged.entries))
        ) {
          setLastUpdatedAt(Date.now())
        }
        setError(null)
      } catch (e) {
        if (!alive) return
        setError(toApiError(e))
      } finally {
        if (alive) timer = setTimeout(() => void tick(), LOG_POLL_INTERVAL_MS)
      }
    }

    timer = setTimeout(() => void tick(), LOG_POLL_INTERVAL_MS)
    return () => {
      alive = false
      if (timer !== null) clearTimeout(timer)
    }
  }, [taskId, attempt, selectedPod, tailLatest, live, reloadToken, container])

  const switchPod = (next: string) => {
    setPod(next)
    onPodChange?.(next)
  }

  const selectedPodLabel = selectedPod ? podLabel(selectedPod) : null
  const logFileName = `${selectedPodLabel ?? 'pod'}${selectedContainer ? `.${selectedContainer}` : ''}.log`

  /**
   * 下载**当前 Pod（与容器）**的落盘日志（D-59：`deploy/logs/<pod>[.<container>].log`）。
   *
   * 必须走带鉴权的 fetch → Blob（`saveBlob`），不能裸 `<a href>`：
   * dev 是 Bearer、OIDC 是 Cookie，裸链会 401。
   * 单容器 Pod 落盘是 `<pod>.log`，多容器是 `<pod>.<container>.log`（execution.md §7.2）。
   * 目录用服务端给的 `log_dir`（相对 Task 目录；可读布局是 `runners/<deploy_runner>/logs/`）——
   * 前端自己拼路径拼错过一次（写死 `attempts/<n>/runners/<seq>/`）。服务端没给时才按旧布局逐个 seq 试。
   */
  const downloadDeployLog = async () => {
    if (!selectedPod) return
    setDownloading(true)
    setDownloadNotice(null)
    setDownloadError(null)

    const fileName = `${selectedPod}${selectedContainer ? `.${selectedContainer}` : ''}.log`
    const candidates = data?.logDir
      ? [`${data.logDir}/${fileName}`]
      : ['1', '2'].map((seq) => `attempts/${attempt ?? 1}/runners/${seq}/logs/${fileName}`)

    let lastError: unknown = null
    for (const candidate of candidates) {
      try {
        const blob = await api.downloadFile(taskId, candidate)
        saveBlob(blob, fileName)
        setDownloadNotice(`${formatBytes(blob.size)} · 已开始下载`)
        setDownloading(false)
        return
      } catch (e) {
        lastError = e
      }
    }

    setDownloading(false)
    if (isApiClientError(lastError) && lastError.status === 404) {
      // 盘上还没有这份日志（Pod 刚创建 / 容器还没输出）：是事实，不是错误，不弹红色。
      setDownloadNotice('该 Pod 的日志还没写入磁盘（可能刚创建）')
      return
    }
    setDownloadError(toApiError(lastError))
  }

  const loadMore = async () => {
    if (!selectedPod) return
    const pod = selectedPod
    const streamAtStart = `${taskId}/${attempt ?? 1}/${pod}/${container ?? ''}/${tailLatest ? 'tail' : 'full'}`
    setLoadingMore(true)
    setMoreError(null)
    try {
      const next = await api.getTaskDeployLogs(taskId, {
        attempt, pod, ...containerParam(container), offset: cursorRef.current,
      })
      // 期间切了 Pod / Task：这次「加载更多」属于旧流，丢弃——否则会把旧 Pod 的内容写回新流
      if (streamKeyRef.current !== streamAtStart) return
      cursorRef.current = Math.max(cursorRef.current, cursorOf(normalizeEntries(next.entries)))
      // 与轮询**同一条提交路径**（putData）：只 setData 不更新 dataRef 的话，下一拍轮询会用
      // 旧快照重建 data，刚加载的行被冲掉——而 cursor 已经前进，不会再拉回来（丢日志）。
      const previous = dataRef.current
      putData(
        previous
          ? {
              ...previous,
              entries: appendEntries(previous.entries, next.entries),
              gaps: next.gaps,
              truncated: next.truncated,
              next_offset: next.next_offset,
            }
          : toView(next),
        pod,
      )
    } catch (e) {
      // 成功路径有流键守卫，失败路径同样要有：否则旧流的错误会写到新流的「加载更多」那一行
      if (streamKeyRef.current !== streamAtStart) return
      const err = toApiError(e)
      setMoreError(`${err.code}：${err.message}`)
    } finally {
      setLoadingMore(false)
    }
  }

  /* 没有 Pod：不发请求，按统一等待阶段说清楚为什么没有日志（#373） */
  if (tabPods.length === 0) {
    // 运行中的等待阶段用统一映射；原始英文原因 / 字段只进折叠诊断。
    if (live && wait) {
      if (wait.kind === 'finalizing' && deploy?.pod_count === 0) {
        return (
          <div className="px-5 py-4" data-testid="deploy-log-empty">
            <Banner tone="info" title="部署已就绪，不创建集群 Pod" data-testid="deploy-log-wait">
            </Banner>
          </div>
        )
      }
      const rows = [
        ...wait.diagnostics,
        ...(podsMessage ? [{ label: 'Pod 快照说明', value: podsMessage }] : []),
      ]
      return (
        <div className="px-5 py-4" data-testid="deploy-log-empty">
          <Banner tone="info" title={wait.title} data-testid="deploy-log-wait">
            {wait.description}
          </Banner>
          {rows.length > 0 ? (
            <details className="mt-2" data-testid="deploy-log-wait-diagnostics">
              <summary className="flex min-h-8 w-fit cursor-pointer items-center text-xs text-fg-3 hover:text-fg-2">查看诊断信息</summary>
              <dl className="mt-1 flex max-w-4xl flex-col gap-1.5 border-t border-line-soft pt-2">
                {rows.map((row) => (
                  <div key={`${row.label}-${row.value}`} className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:gap-3">
                    <dt className="w-28 shrink-0 text-2xs text-fg-3">{row.label}</dt>
                    <dd className="min-w-0 break-all whitespace-pre-wrap font-mono text-2xs leading-[18px] text-fg-3">{row.value}</dd>
                  </div>
                ))}
              </dl>
            </details>
          ) : null}
        </div>
      )
    }
    const unfinished = deployState === 'queued' || deployState === 'accepted' || deployState === 'deploying'
    if (!live && unfinished) {
      return (
        <div className="px-5 py-4" data-testid="deploy-log-empty">
          <Banner tone="warn" title="部署已结束，没有可查看的服务 Pod">
            {podsMessage ?? '本次部署没有产出可查看的服务 Pod。'}
          </Banner>
        </div>
      )
    }
    return (
      <div className="px-5 py-4" data-testid="deploy-log-empty">
        {live ? (
          // 部署已被受理但还没有可看的 Pod：原因由服务端给出（快照未归档 / 尚未产出 Pod），运行中会自动刷新。
          <Banner tone="warn" title="还没有可查看的服务 Pod">
            {podsMessage ?? 'Pod 出现后会自动显示。'}
          </Banner>
        ) : (
          <EmptyState title="Pod 已回收" description={podsMessage ?? '历史日志可在产物区下载。'} />
        )}
      </div>
    )
  }

  if (error && !data) return <ErrorState error={error} onRetry={() => setReloadToken((token) => token + 1)} compact />
  if (loading && !data) {
    return (
      <p className="flex items-center gap-2 px-5 py-4 text-xs text-fg-3">
        <Loader2 className="size-3.5 animate-spin" aria-hidden />
        加载 Deploy 日志…
      </p>
    )
  }
  if (!data) return null

  const gaps = data.gaps.filter((gap) => gap.pod === selectedPod)
  /**
   * Pod 已创建但还没有容器日志时，先按 /deploy 的 Pod 事实说准确原因（#373）：
   * 尚未调度 ≠ 采集器没解析到 ≠ 容器没有输出。只有运行中才用这套判断，
   * 已结束任务的 data.message（采集已停止、无权限等）仍是权威说明。
   */
  const waitPod = live ? (wait?.pods.find((pod) => pod.name === selectedPod) ?? null) : null
  const pendingPodNotice =
    data.entries.length === 0 && !data.collectorError && waitPod
      ? deployPodEmptyNotice(waitPod)
      : null
  // 采集器报出的错误（没有读取 Pod 日志的权限等）用横幅说明：日志根本没在采集，不是"容器还没输出"，
  // 不能只在终端里留一行灰字。Task 已结束却一行都没有，同样值得一条明确说明。
  const collectorNotice = pendingPodNotice
    ? null
    : data.collectorError
      ? { tone: 'warn' as const, title: '无法读取服务 Pod 日志', testId: 'deploy-log-collector-error' }
      : !live && lineCount === 0 && data.message
        ? { tone: 'info' as const, title: '没有 Pod 日志', testId: 'deploy-log-no-log' }
        : null
  const collectorDiagnostics = collectorNotice
    ? [
        ...(data.collectorError ? [{ label: '采集错误', value: data.collectorError }] : []),
        ...tabPods
          .filter((item) => item.name === selectedPod)
          .flatMap((item) =>
            (item.containers ?? [])
              .filter((c) => c.log_error)
              .map((c) => ({
                label: `容器 ${c.name || '默认'}`,
                value: `${c.log_error}${c.log_error_since ? ` · ${c.log_error_since}` : ''}`,
              })),
          ),
      ]
    : []

  const panel = (
    <div
      ref={panelRef}
      data-log-panel=""
      className={cn('flex flex-col gap-2', expanded ? 'min-h-0 flex-1' : 'px-5 py-4')}
    >
      {error ? (
        <p role="alert" className="text-xs text-danger-text">
          {error.code}：{stripErrorCodePrefix(error.code, error.message)}（日志已保留，下一轮自动重试）
        </p>
      ) : null}
      {downloadNotice ? (
        <p data-testid="deploy-log-download-notice" role="status" className="text-xs text-fg-2">
          {downloadNotice}
        </p>
      ) : null}
      {downloadError ? (
        <p data-testid="deploy-log-download-error" role="alert" className="text-xs text-danger-text">
          {downloadError.code}：{downloadError.message}
        </p>
      ) : null}
      {collectorNotice ? (
        <>
          <Banner tone={collectorNotice.tone} title={collectorNotice.title} data-testid={collectorNotice.testId}>
            {data.message ?? '没有采集到日志。'}
          </Banner>
          {collectorDiagnostics.length > 0 ? (
            <details className="text-2xs text-fg-3" data-testid="deploy-log-error-diagnostics">
              <summary className="w-fit cursor-pointer hover:text-fg-2">查看诊断信息</summary>
              <dl className="mt-1 flex flex-col gap-1 border-t border-line-soft pt-2">
                {collectorDiagnostics.map((row) => (
                  <div key={`${row.label}-${row.value}`} className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:gap-3">
                    <dt className="shrink-0">{row.label}</dt>
                    <dd className="min-w-0 break-all font-mono">{row.value}</dd>
                  </div>
                ))}
              </dl>
            </details>
          ) : null}
        </>
      ) : null}
      {/* Pod 页签（多 Pod 不合并，切页签 = 换 ?pod=）+ 容器页签 + 面板特有动作；状态与复制/下载在下一行工具条 */}
      <div className="flex flex-wrap items-center gap-2">
        <div role="tablist" aria-label="Pod 页签" className="flex flex-wrap items-center gap-1">
          {tabPods.map((item) => (
            <button
              key={item.name}
              type="button"
              role="tab"
              aria-label={item.name}
              aria-selected={selectedPod === item.name}
              data-testid="deploy-log-pod-tab"
              data-pod-name={item.name}
              data-pod-label={podLabel(item.name)}
              onClick={() => switchPod(item.name)}
              className={cn(
                'inline-flex h-8 items-center gap-1.5 rounded-sm px-2.5 font-mono text-xs transition-colors duration-150',
                'outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
                selectedPod === item.name
                  ? 'bg-primary-chip font-medium text-primary-text'
                  : 'text-fg-2 hover:bg-surface-2 hover:text-fg',
              )}
              title={`${item.name}${(item.restarts ?? 0) > 0 ? ` · 重启 ${item.restarts} 次` : ''}`}
            >
              {podLabel(item.name)}
              {(item.restarts ?? 0) > 0 ? <Badge tone="warn">重启 {item.restarts}</Badge> : null}
            </button>
          ))}
        </div>

        {/* 多容器 Pod：落盘文件名是 <pod>.<container>.log，下载按当前容器走 */}
        {containerNames.length > 1 ? (
          <div role="tablist" aria-label="容器页签" className="flex flex-wrap items-center gap-1">
            {containerNames.map((name) => (
              <button
                key={name}
                type="button"
                role="tab"
                aria-selected={selectedContainer === name}
                data-testid="deploy-log-container-tab"
                onClick={() => setContainer(name)}
                className={cn(
                  'h-8 rounded-sm px-2 font-mono text-xs transition-colors duration-150',
                  'outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
                  selectedContainer === name
                    ? 'bg-primary-chip text-primary-text'
                    : 'text-fg-3 hover:bg-surface-2 hover:text-fg',
                )}
              >
                {name || '默认容器'}
              </button>
            ))}
          </div>
        ) : null}

        <label className="ml-auto flex h-8 cursor-pointer items-center gap-1.5 text-xs text-fg-2">
          <input
            type="checkbox"
            checked={tailLatest}
            onChange={(e) => {
              setTailLatest(e.target.checked)
            }}
            className="size-3.5 accent-primary"
          />
          {/* tail 是一次性快照：勾上就暂停自动刷新，取消勾选恢复跟随 */}
          先看最新 40 行
        </label>
      </div>

      <div className={cn('flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-popover shadow-xs', expanded && 'min-h-0 flex-1')}>
        <div className="flex flex-col gap-2 border-b border-line-soft bg-surface-2/60 px-3.5 py-2.5">
          <LogToolbar
            testIdPrefix="deploy-log"
            source={{ label: logFileName }}
            live={live && lineCount > 0 && !tailLatest}
            ended={!live}
            lastUpdatedAt={lastUpdatedAt}
            appended={appended}
            following={live && lineCount > 0 && !tailLatest ? follow.following : undefined}
            onPause={() => follow.setFollowing(false)}
            onResume={follow.resume}
            expanded={expanded}
            onToggleExpand={expanded ? closeDialog : () => setExpanded(true)}
          >
            <span className="mr-1 text-xs tabular-nums text-fg-3">
              {lineCount} 行{data.truncated ? ' · 还有更多' : ''}
            </span>
            <Button
              size="sm"
              variant="secondary"
              data-testid="download-deploy-log"
              icon={<Download className="size-3.5" aria-hidden />}
              loading={downloading}
              onClick={() => void downloadDeployLog()}
              title="下载该 Pod 的日志文件"
            >
              下载 .log
            </Button>
          </LogToolbar>

          <LogReaderControls
            testIdPrefix="deploy-log"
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
          className={cn('relative overflow-hidden', expanded && 'flex min-h-0 flex-1 flex-col')}
        >
          <div
            ref={attachScroller}
            onScroll={() => {
              follow.onScroll()
              virtual.onScroll()
            }}
            data-testid="deploy-log-scroller"
            data-virtualized={virtual.virtualized ? 'true' : 'false'}
            className={cn(
              'overflow-auto px-3 py-2 pb-3 transition-opacity',
              expanded ? 'min-h-0 flex-1' : 'max-h-[24rem]',
              switching && 'opacity-60',
            )}
          >
            {data.entries.length === 0 && pendingPodNotice ? (
              <div className="py-6 text-center font-mono text-xs text-log-muted" data-testid="deploy-log-empty-entries">
                <p className="text-terminal-fg">{pendingPodNotice.title}</p>
                <p className="mt-1">{pendingPodNotice.description}</p>
                {data.message || (wait?.diagnostics.length ?? 0) > 0 ? (
                  <details className="mt-2 text-left">
                    <summary className="cursor-pointer text-log-muted hover:text-terminal-fg">查看诊断信息</summary>
                    <div className="mt-1 whitespace-pre-wrap break-all text-2xs">
                      {wait?.diagnostics.map((row) => (
                        <p key={`${row.label}-${row.value}`}>{row.label}：{row.value}</p>
                      ))}
                      {data.message ? <p>日志接口说明：{data.message}</p> : null}
                    </div>
                  </details>
                ) : null}
              </div>
            ) : data.entries.length === 0 ? (
              <p className="py-6 text-center font-mono text-xs text-log-muted" data-testid="deploy-log-empty-entries">
                {data.message && !collectorNotice ? `（${data.message}）` : '（没有可显示的日志行）'}
              </p>
            ) : (hasFilter || levelFilter !== 'all') && visibleCount === 0 ? (
              <div
                data-testid="deploy-log-filter-empty"
                role="status"
                className="flex flex-col items-center gap-2 px-4 py-8 text-center text-xs text-log-muted"
              >
                <p className="break-all">
                  {hasFilter ? `没有匹配“${filter}”的日志行` : '当前级别筛选下没有日志行'}
                </p>
                <button
                  type="button"
                  data-testid="deploy-log-filter-empty-clear"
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
            ) : virtual.virtualized ? (
              <>
                {virtual.topSpacerPx > 0 ? <div style={{ height: virtual.topSpacerPx }} aria-hidden /> : null}
                {renderedItems.map((item) =>
                  item.kind === 'header' ? (
                    <p key={item.key} className="mb-1 font-mono text-2xs text-log-muted" data-testid="deploy-log-segment-header">
                      {item.label}
                    </p>
                  ) : (
                    <LogBlock
                      key={item.key}
                      rows={[item.row]}
                      prefs={prefs}
                      lineNumberWidthCh={lineNumberWidthCh}
                      highlight={debouncedFilter}
                    />
                  ),
                )}
                {virtual.bottomSpacerPx > 0 ? <div style={{ height: virtual.bottomSpacerPx }} aria-hidden /> : null}
              </>
            ) : (
              visibleEntries.map(({ entry, rows }, index) => {
                const previous = index > 0 ? visibleEntries[index - 1]?.entry : null
                const discontinuous =
                  previous != null &&
                  (previous.pod !== entry.pod ||
                    (previous.container ?? '') !== (entry.container ?? '') ||
                    previous.offset + previous.line_count !== entry.offset)
                return (
                  <div key={`${entry.pod}-${entry.container ?? ''}-${entry.offset}`}>
                    {discontinuous ? (
                      <p className="mb-1 font-mono text-2xs text-log-muted" data-testid="deploy-log-segment-header">
                        ── {podLabel(entry.pod)}{entry.container ? ` · ${entry.container}` : ''} · 从第 {entry.offset} 行 ──
                      </p>
                    ) : null}
                    <LogBlock rows={rows} prefs={prefs} lineNumberWidthCh={lineNumberWidthCh} highlight={debouncedFilter} />
                  </div>
                )
              })
            )}
            {(hasFilter || levelFilter !== 'all') && totalLines > 0 && visibleCount === 0 ? null : gaps.map((gap, index) => (
              <p
                key={`${gap.pod}-${gap.container ?? ''}-${gap.from}-${gap.to}-${index}`}
                className="my-1 flex items-center gap-3 text-center font-mono text-xs text-log-warn"
                data-testid="deploy-log-gap"
              >
                <span className="h-px flex-1 bg-terminal-fg/10" aria-hidden />
                <span>
                  ⚠ 此处不连续：{gap.reason}（{formatGapTime(gap.from)} → {formatGapTime(gap.to)}，Pod {podLabel(gap.pod)}
                  {gap.container ? ` · 容器 ${gap.container}` : ''}）
                </span>
                <span className="h-px flex-1 bg-terminal-fg/10" aria-hidden />
              </p>
            ))}
          </div>

          {data.truncated ? (
            <div className="flex items-center justify-end gap-2 border-t border-terminal-fg/10 px-3 py-2">
              {moreError ? <span className="mr-auto text-xs text-log-error">{moreError}</span> : null}
              <Button
                size="sm"
                variant="ghost"
                data-testid="deploy-log-load-more"
                className="text-log-time hover:bg-terminal-fg/10 hover:text-terminal-fg"
                loading={loadingMore}
                onClick={() => void loadMore()}
              >
                加载更多 <ChevronDown className="size-3" aria-hidden />
              </Button>
            </div>
          ) : null}
          {follow.unread > 0 ? (
            <LogNewLinesButton
              count={follow.unread}
              onResume={follow.resume}
              testId="deploy-log-new-logs"
              className={data.truncated ? 'bottom-14' : undefined}
            />
          ) : null}
        </LogTerminalFrame>
      </div>
    </div>
  )

  if (!expanded) return panel

  return (
    <Dialog
      open
      onClose={closeDialog}
      size="xl"
      title="服务 Pod 日志"
      description={selectedPod ? (
        <span className="break-all font-mono text-xs" title={selectedPod}>
          {selectedPodLabel}{selectedContainer ? ` / ${selectedContainer}` : ''}
        </span>
      ) : undefined}
    >
      {panel}
    </Dialog>
  )
}
