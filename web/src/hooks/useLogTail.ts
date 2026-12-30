import { useCallback, useEffect, useRef, useState } from 'react'
import { toApiError } from '@/api/client'
import type { ApiErrorBody, LogChunk } from '@/api/types'

/** 运行中日志的轮询间隔（design 要求 3~5s；与报告页的 5s 节奏一致但不联动） */
export const LOG_POLL_INTERVAL_MS = 3000

/**
 * 页面内存里最多保留多少字节日志（2 MB）。
 * 超过此大小时：
 *  - 若服务端返回 X-Log-Size 且支持 tail_bytes，直接跳读末尾窗口（如 100 MB 日志直接看最后 512 KiB），
 *    并允许用户按需「加载更早日志」或一键下载原始完整文件；
 *  - 运行中持续增长超过 2 MB 时自动滑动丢弃最旧头部（保留最新 2 MB），不再卡死在开头 2 MB。
 */
export const LOG_PREVIEW_MAX_BYTES = 2 * 1024 * 1024

/** 超大日志首次打开时默认拉取末尾多少字节（512 KiB ≈ 5k~8k 行，足以定位绝大多数报错） */
export const LOG_TAIL_INITIAL_BYTES = 512 * 1024

/** 每次点击「加载更早日志」往前多读多少字节 */
export const LOG_LOAD_EARLIER_BYTES = 256 * 1024

/** 服务端单次返回上限；收到满块说明后面还有，同一次轮询里继续追。 */
const LOG_CHUNK_BYTES = 64 * 1024

/** 终态续读时每累积多少字节刷一次 React state，避免 2 MB 触发 32 次连环全量解析 */
const BATCH_FLUSH_BYTES = 256 * 1024

export interface LogTailOptions {
  /** 流身份（Task + Attempt / Run + Pod）：变了就重置并重新拉首屏 */
  streamKey: string
  /** 只有运行中才轮询；终态只做首屏读取（避免长尾请求） */
  live: boolean
  /** `offset` = 要从哪个游标之后继续读；首屏传 0 */
  load: (offset: number) => Promise<LogChunk>
  /** 可选：支持按 `tail_bytes` 直接跳读超大日志末尾 */
  loadTail?: (tailBytes: number) => Promise<LogChunk>
  /** 可选：支持按 `[offset, offset+limit]` 读取更早片段 */
  loadRange?: (offset: number, limit: number) => Promise<LogChunk>
  intervalMs?: number
}

export interface LogTailState {
  text: string
  loading: boolean
  error: ApiErrorBody | null
  /** 服务端返回的覆盖区间（`X-Log-Coverage`，没有则 null） */
  coverage: string | null
  /** 轮询追加的行数（首屏不计） */
  appended: number
  /** 最后一次成功拿到数据的时间（毫秒时间戳） */
  lastUpdatedAt: number | null
  /** 日志超过 2 MB 或处于末尾窗口模式 */
  truncated: boolean
  /** 服务端报告的日志总字节数（`X-Log-Size`，未知为 null） */
  totalSize: number | null
  /** 当前展示窗口在整份日志中的起始字节偏移（>0 说明正在查看末尾窗口） */
  windowStart: number
  /** 是否正在往前加载更早日志 */
  loadingEarlier: boolean
  /** 是否可继续往前加载更早日志 */
  canLoadEarlier: boolean
  /** 往前多加载一段更早日志 */
  loadEarlier: () => Promise<void>
  reload: () => void
}

function joinChunk(previous: string, delta: string): string {
  if (!previous) return delta
  if (!delta) return previous
  return `${previous}${delta}`
}

/** 保持内存文本不超过 maxBytes：超限时从头部裁掉旧内容并对齐到下一行起点。 */
function trimHeadToLimit(text: string, windowStart: number, maxBytes: number): { text: string; windowStart: number; trimmed: boolean } {
  if (text.length <= maxBytes) return { text, windowStart, trimmed: false }
  const excess = text.length - maxBytes
  const cut = text.indexOf('\n', excess)
  const drop = cut !== -1 && cut + 1 < text.length ? cut + 1 : excess
  return {
    text: text.slice(drop),
    windowStart: windowStart + drop,
    trimmed: true,
  }
}

function countLines(chunk: string): number {
  return chunk.split('\n').filter((line) => line.length > 0).length
}

function nextOffsetOf(chunk: LogChunk, start: number): number {
  return typeof chunk.offset === 'number' ? chunk.offset : start + chunk.text.length
}

export function useLogTail({
  streamKey,
  live,
  load,
  loadTail,
  loadRange,
  intervalMs = LOG_POLL_INTERVAL_MS,
}: LogTailOptions): LogTailState {
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(Boolean(streamKey))
  const [error, setError] = useState<ApiErrorBody | null>(null)
  const [coverage, setCoverage] = useState<string | null>(null)
  const [appended, setAppended] = useState(0)
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [totalSize, setTotalSize] = useState<number | null>(null)
  const [windowStart, setWindowStart] = useState(0)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [ready, setReady] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)

  const offsetRef = useRef(0)
  const windowStartRef = useRef(0)
  const textRef = useRef('')
  const loaderRef = useRef(load)
  loaderRef.current = load
  const loadTailRef = useRef(loadTail)
  loadTailRef.current = loadTail
  const loadRangeRef = useRef(loadRange)
  loadRangeRef.current = loadRange
  const liveRef = useRef(live)
  liveRef.current = live
  const liveKeyRef = useRef<string | null>(null)
  const streamKeyRef = useRef(streamKey)
  streamKeyRef.current = streamKey

  const commitText = useCallback((nextText: string, nextWindowStart = windowStartRef.current) => {
    textRef.current = nextText
    windowStartRef.current = nextWindowStart
    setText(nextText)
    setWindowStart(nextWindowStart)
  }, [])

  /** 从 `start` 连续读到 EOF（最多读取 `maxBytes` 字节），按批次刷 state 降低重解析次数。 */
  const readToEnd = useCallback(
    async (
      start: number,
      maxBytes: number,
      onBatch?: (accumulated: string) => void,
    ) => {
      let offset = start
      let acc = ''
      let sinceFlush = 0
      let cov: string | null = null
      let size: number | null = null
      let hitLimit = false
      for (;;) {
        const chunk = await loaderRef.current(offset)
        const next = nextOffsetOf(chunk, offset)
        const advanced = next > offset
        if (chunk.coverage) cov = chunk.coverage
        if (typeof chunk.totalSize === 'number') size = chunk.totalSize
        if (chunk.text && advanced) {
          acc += chunk.text
          sinceFlush += chunk.text.length
          if (sinceFlush >= BATCH_FLUSH_BYTES) {
            sinceFlush = 0
            onBatch?.(acc)
          }
        }
        offset = next
        if (!chunk.text || !advanced) break
        if (acc.length >= maxBytes) {
          hitLimit = true
          break
        }
      }
      if (sinceFlush > 0) onBatch?.(acc)
      return { text: acc, offset, coverage: cov, totalSize: size, truncated: hitLimit }
    },
    [],
  )

  /* ---------------------------------------------------------- 首屏 */
  useEffect(() => {
    if (!streamKey) {
      commitText('', 0)
      setLoading(false)
      setError(null)
      setCoverage(null)
      setAppended(0)
      setLastUpdatedAt(null)
      setTruncated(false)
      setTotalSize(null)
      setLoadingEarlier(false)
      setReady(false)
      return
    }
    let alive = true
    offsetRef.current = 0
    commitText('', 0)
    setLoading(true)
    setError(null)
    setCoverage(null)
    setAppended(0)
    setTruncated(false)
    setTotalSize(null)
    setLoadingEarlier(false)
    setReady(false)

    void (async () => {
      try {
        const first = await loaderRef.current(0)
        if (!alive) return

        const knownTotal = typeof first.totalSize === 'number' ? first.totalSize : null
        if (knownTotal !== null) setTotalSize(knownTotal)

        // 超大日志（如 100 MB）：直接跳到末尾窗口，而不是卡死在开头 2 MB
        if (knownTotal !== null && knownTotal > LOG_PREVIEW_MAX_BYTES && loadTailRef.current) {
          const tailFirst = await loadTailRef.current(LOG_TAIL_INITIAL_BYTES)
          if (!alive) return
          const tailStart = typeof tailFirst.start === 'number' ? tailFirst.start : Math.max(0, knownTotal - LOG_TAIL_INITIAL_BYTES)
          const tailNext = nextOffsetOf(tailFirst, tailStart)
          if (typeof tailFirst.totalSize === 'number') setTotalSize(tailFirst.totalSize)
          if (tailFirst.coverage) setCoverage(tailFirst.coverage)

          let acc = tailFirst.text
          offsetRef.current = tailNext
          commitText(acc, tailStart)
          setTruncated(true)

          // 继续读完末尾窗口到 EOF（≤ LOG_PREVIEW_MAX_BYTES）
          if (tailFirst.text && tailNext > tailStart) {
            const rest = await readToEnd(tailNext, Math.max(0, LOG_PREVIEW_MAX_BYTES - acc.length), (delta) => {
              if (!alive) return
              commitText(joinChunk(acc, delta), tailStart)
            })
            if (!alive) return
            acc = joinChunk(acc, rest.text)
            offsetRef.current = rest.offset
            commitText(acc, tailStart)
            if (rest.coverage) setCoverage(rest.coverage)
            if (rest.totalSize !== null) setTotalSize(rest.totalSize)
          }
          setLoading(false)
          setLastUpdatedAt(Date.now())
          setReady(true)
          return
        }

        const firstNext = nextOffsetOf(first, 0)
        offsetRef.current = firstNext
        commitText(first.text, 0)
        setCoverage(first.coverage ?? null)

        if (!liveRef.current && first.text && firstNext > 0) {
          const rest = await readToEnd(firstNext, Math.max(0, LOG_PREVIEW_MAX_BYTES - first.text.length), (delta) => {
            if (!alive) return
            commitText(joinChunk(first.text, delta), 0)
          })
          if (!alive) return
          const full = joinChunk(first.text, rest.text)
          offsetRef.current = rest.offset
          commitText(full, 0)
          if (rest.coverage) setCoverage(rest.coverage)
          if (rest.totalSize !== null) setTotalSize(rest.totalSize)
          setTruncated(rest.truncated || (rest.totalSize !== null && rest.offset < rest.totalSize))
        }

        setLoading(false)
        setLastUpdatedAt(Date.now())
        setReady(true)
      } catch (e) {
        if (!alive) return
        setError(toApiError(e))
        setLoading(false)
        setReady(true)
      }
    })()

    return () => {
      alive = false
    }
  }, [streamKey, reloadToken, readToEnd, commitText])

  /* ---------------------------------------------------------- live → 终态：补读尾块 */
  useEffect(() => {
    if (!streamKey) return
    if (live) {
      liveKeyRef.current = streamKey
      return
    }
    if (liveKeyRef.current !== streamKey) return
    if (!ready) return
    liveKeyRef.current = null

    let alive = true
    void (async () => {
      try {
        const result = await readToEnd(offsetRef.current, LOG_PREVIEW_MAX_BYTES)
        if (!alive) return
        offsetRef.current = result.offset
        if (result.text) {
          const combined = joinChunk(textRef.current, result.text)
          const bounded = trimHeadToLimit(combined, windowStartRef.current, LOG_PREVIEW_MAX_BYTES)
          commitText(bounded.text, bounded.windowStart)
          setAppended((count) => count + countLines(result.text))
          if (bounded.trimmed) setTruncated(true)
        }
        if (result.coverage) setCoverage(result.coverage)
        if (result.totalSize !== null) setTotalSize(result.totalSize)
        if (result.truncated) setTruncated(true)
        setLastUpdatedAt(Date.now())
        setError(null)
      } catch (e) {
        if (alive) setError(toApiError(e))
      }
    })()

    return () => {
      alive = false
    }
  }, [live, ready, streamKey, readToEnd, commitText])

  /* ---------------------------------------------------------- 轮询（增量 + 滑动窗口） */
  useEffect(() => {
    if (!streamKey || !live || !ready) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null

    const tick = async () => {
      let offset = offsetRef.current
      let batchDelta = ''
      let batchLines = 0
      try {
        for (let round = 0; round < 8 && alive; round += 1) {
          const chunk = await loaderRef.current(offset)
          if (!alive) return
          const next = nextOffsetOf(chunk, offset)
          const received = next - offset
          if (typeof chunk.totalSize === 'number') setTotalSize(chunk.totalSize)
          if (chunk.coverage) setCoverage(chunk.coverage)
          if (chunk.text && received > 0) {
            batchDelta += chunk.text
            batchLines += countLines(chunk.text)
          }
          offset = next
          offsetRef.current = next
          setError(null)
          setLastUpdatedAt(Date.now())
          if (!chunk.text || received <= 0 || received < LOG_CHUNK_BYTES) break
        }
        if (alive && batchDelta) {
          const combined = joinChunk(textRef.current, batchDelta)
          const bounded = trimHeadToLimit(combined, windowStartRef.current, LOG_PREVIEW_MAX_BYTES)
          commitText(bounded.text, bounded.windowStart)
          setAppended((count) => count + batchLines)
          if (bounded.trimmed) setTruncated(true)
        }
      } catch (e) {
        if (!alive) return
        setError(toApiError(e))
      } finally {
        if (alive) timer = setTimeout(() => void tick(), intervalMs)
      }
    }

    timer = setTimeout(() => void tick(), intervalMs)
    return () => {
      alive = false
      if (timer !== null) clearTimeout(timer)
    }
  }, [streamKey, live, ready, intervalMs, reloadToken, commitText])

  /* ---------------------------------------------------------- 加载更早日志 */
  const loadEarlier = useCallback(async () => {
    const startNow = windowStartRef.current
    const rangeLoader = loadRangeRef.current
    if (loadingEarlier || startNow <= 0 || !rangeLoader) return
    const keyAtStart = streamKeyRef.current
    const targetStart = Math.max(0, startNow - LOG_LOAD_EARLIER_BYTES)
    const wantBytes = startNow - targetStart
    if (wantBytes <= 0) return

    setLoadingEarlier(true)
    try {
      let cursor = targetStart
      let prefix = ''
      while (cursor < startNow) {
        const chunkLimit = Math.min(LOG_CHUNK_BYTES, startNow - cursor)
        const chunk = await rangeLoader(cursor, chunkLimit)
        if (streamKeyRef.current !== keyAtStart) return
        const next = nextOffsetOf(chunk, cursor)
        if (!chunk.text || next <= cursor) break
        prefix += chunk.text
        cursor = next
      }
      if (streamKeyRef.current !== keyAtStart || !prefix) return
      let actualStart = targetStart
      if (targetStart > 0) {
        const nl = prefix.indexOf('\n')
        if (nl !== -1 && nl + 1 < prefix.length) {
          prefix = prefix.slice(nl + 1)
          actualStart = targetStart + nl + 1
        }
      }
      commitText(joinChunk(prefix, textRef.current), actualStart)
      if (actualStart === 0 && (totalSize === null || offsetRef.current >= totalSize)) {
        setTruncated(false)
      }
    } catch (e) {
      if (streamKeyRef.current === keyAtStart) setError(toApiError(e))
    } finally {
      if (streamKeyRef.current === keyAtStart) setLoadingEarlier(false)
    }
  }, [loadingEarlier, commitText, totalSize])

  const reload = useCallback(() => setReloadToken((token) => token + 1), [])
  const canLoadEarlier = Boolean(loadRange && windowStart > 0 && text.length < LOG_PREVIEW_MAX_BYTES)

  return {
    text,
    loading,
    error,
    coverage,
    appended,
    lastUpdatedAt,
    truncated,
    totalSize,
    windowStart,
    loadingEarlier,
    canLoadEarlier,
    loadEarlier,
    reload,
  }
}
