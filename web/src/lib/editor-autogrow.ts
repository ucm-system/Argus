import { useEffect, useRef, useState } from 'react'

/** 行高（px）：fontSize 12 × lineHeight 1.7 ≈ 21.25 —— 与两个编辑器组件的 rowsHeight 公式一致。 */
const PER_LINE = 1.7 * 12.5

/**
 * 编辑器随内容自动长高（用户 2026-11-13：默认框太低）：
 * 高度 = rows 基准 + 超出部分 × 行高，封顶半屏；封顶后内部滚动，不再自动变高。
 * 用户拖过一次（外层容器的 CSS `resize-y` 把手）就以用户高度为准，自动增长让位。
 *
 * 区分「我们自己设的高度」与「用户拖出来的高度」靠 ResizeObserver：
 * 自己设的会在 lastApplied 里留底（差值 ≤ 边框 2px + 容差），超出容差的才是用户行为。
 *
 * `enabled = false` 是弹窗内的撑满态：不写内联 height、不监听拖拽，高度交给外层
 * `flex-1` / `min-h-0` 布局决定（#391）；行内编辑器保持默认 true 的 autogrow + 50vh 上限。
 */
export function useEditorAutoGrow(
  boxRef: { current: HTMLElement | null },
  autoHeight: number,
  enabled = true,
): number {
  const [userHeight, setUserHeight] = useState<number | null>(null)
  const lastApplied = useRef(0)
  const height = enabled ? (userHeight ?? autoHeight) : autoHeight

  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    if (!enabled) {
      // 清掉可能已写入的内联 height，让弹窗里的 flex 布局接管；内联样式优先级高于 class。
      el.style.removeProperty('height')
      lastApplied.current = 0
      return
    }
    el.style.height = `${Math.round(height)}px`
    lastApplied.current = Math.round(height)
  }, [boxRef, height, enabled])

  useEffect(() => {
    const el = boxRef.current
    if (!el || !enabled || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const observed = entries[0]?.contentRect.height ?? 0
      const cssMin = Number.parseFloat(getComputedStyle(el).minHeight) || 0
      // contentRect 不含边框；CSS min-height 也可能高于我们写入的基准值。
      // 两者都不是用户拖拽，不能把软换行后的自动增长锁在初始高度。
      const expected = Math.max(lastApplied.current, cssMin)
      if (observed > 0 && Math.abs(observed - expected) > 3) setUserHeight(observed)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [boxRef, enabled])

  return height
}

function editorHeightBounds(rows: number): { base: number; cap: number } {
  const base = Math.round(rows * PER_LINE + 16)
  const vh = typeof window === 'undefined' ? 800 : window.innerHeight
  const cap = Math.max(Math.round(vh * 0.5), base + 3 * PER_LINE)
  return { base, cap }
}

/** rows 基准高度 → 随内容行数增长的自动高度（封顶 50vh，且永不小于基准）。 */
export function editorAutoHeight(rows: number, contentLines: number): number {
  const { base, cap } = editorHeightBounds(rows)
  return Math.min(base + Math.max(0, contentLines - rows) * PER_LINE, cap)
}

/** 软换行后的实际内容高度 + 工具栏/页脚高度 → 同一套自动增高边界。 */
export function editorAutoHeightFromContent(rows: number, contentHeight: number, chromeHeight: number): number {
  const { base, cap } = editorHeightBounds(rows)
  return Math.min(Math.max(base, Math.ceil(contentHeight + chromeHeight)), cap)
}

/** 编辑器内容行数（至少 rows 行，保证基准高度）。 */
export function editorContentLines(value: string, rows: number): number {
  return Math.max(rows, value.split('\n').length)
}
