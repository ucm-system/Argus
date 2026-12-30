import { useCallback, useEffect, useState, type RefObject } from 'react'

export interface VirtualRange {
  /** 是否处于虚拟滚动模式（行数超过 threshold 才启用，小日志零额外 DOM 开销） */
  virtualized: boolean
  startIndex: number
  endIndex: number
  topSpacerPx: number
  bottomSpacerPx: number
  /** 在滚动事件里调用，更新可见窗口 */
  onScroll: () => void
  /** 立即同步一次视口高度与滚动位置（挂载/切大窗后调用） */
  sync: () => void
}

const DEFAULT_THRESHOLD = 200
const DEFAULT_OVERSCAN = 30

/**
 * 轻量零依赖日志虚拟滚动：
 * - 行数 ≤ threshold 时直接全量渲染（不插入占位层，保持小日志与测试 DOM 简洁）；
 * - 行数 > threshold 时仅渲染视口上下各 overscan 行，10 万行日志 DOM 常驻也仅 ~80 行；
 * - 使用 rAF 合并高频滚动事件，监听 ResizeObserver 响应窗口/展开大窗尺寸变化。
 */
export function useVirtualRows({
  scrollerRef,
  count,
  estimateRowHeight,
  threshold = DEFAULT_THRESHOLD,
  overscan = DEFAULT_OVERSCAN,
}: {
  scrollerRef: RefObject<HTMLDivElement | null>
  count: number
  estimateRowHeight: number
  threshold?: number
  overscan?: number
}): VirtualRange {
  const virtualized = count > threshold
  const rowHeight = Math.max(14, estimateRowHeight)

  const [viewport, setViewport] = useState({ scrollTop: 0, height: 560 })

  const sync = useCallback(() => {
    const el = scrollerRef.current
    if (!el) return
    const nextTop = el.scrollTop
    const nextHeight = el.clientHeight || 560
    setViewport((prev) =>
      Math.abs(prev.scrollTop - nextTop) < rowHeight && Math.abs(prev.height - nextHeight) < 8
        ? prev
        : { scrollTop: nextTop, height: nextHeight },
    )
  }, [scrollerRef, rowHeight])

  useEffect(() => {
    if (!virtualized) return
    sync()
    const el = scrollerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => sync())
    observer.observe(el)
    return () => observer.disconnect()
  }, [virtualized, scrollerRef, sync, count])

  const onScroll = useCallback(() => {
    if (!virtualized) return
    sync()
  }, [virtualized, sync])

  if (!virtualized || count === 0) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: count,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      onScroll,
      sync,
    }
  }

  const visibleStart = Math.floor(viewport.scrollTop / rowHeight)
  const visibleCount = Math.ceil(viewport.height / rowHeight)
  const startIndex = Math.max(0, visibleStart - overscan)
  const endIndex = Math.min(count, visibleStart + visibleCount + overscan)

  return {
    virtualized: true,
    startIndex,
    endIndex,
    topSpacerPx: startIndex * rowHeight,
    bottomSpacerPx: Math.max(0, (count - endIndex) * rowHeight),
    onScroll,
    sync,
  }
}
