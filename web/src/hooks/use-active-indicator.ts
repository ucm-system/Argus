import { useLayoutEffect, useState, type RefObject } from 'react'

export interface IndicatorRect {
  left: number
  width: number
}

/**
 * 选中指示条（页签下划线 / 分段控件的滑块）的位置。
 *
 * 只负责**量**：返回当前选中项相对容器的 `left` / `width`，画由调用方用
 * `transform: translateX()` + `width` 完成——位移走合成层，不触发布局抖动。
 *
 * 容器或子项尺寸变化（ResizeObserver）会重量一次，避免窗口缩放 / 文案变长后指示条错位。
 *
 * @param containerRef 相对定位的容器（指示条是它的绝对定位子元素）
 * @param activeSelector 选中项的选择器，例如 `[role="tab"][aria-selected="true"]`
 * @param activeKey 选中项标识：变了就重新量（一般传当前 value）
 */
export function useActiveIndicator(
  containerRef: RefObject<HTMLElement | null>,
  activeSelector: string,
  activeKey: string,
): IndicatorRect | null {
  const [rect, setRect] = useState<IndicatorRect | null>(null)

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return

    const measure = () => {
      const active = container.querySelector<HTMLElement>(activeSelector)
      setRect(active ? { left: active.offsetLeft, width: active.offsetWidth } : null)
    }

    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    for (const child of Array.from(container.children)) observer.observe(child)
    return () => observer.disconnect()
  }, [containerRef, activeSelector, activeKey])

  return rect
}
