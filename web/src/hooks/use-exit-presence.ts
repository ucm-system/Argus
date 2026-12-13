import { useEffect, useState } from 'react'

/**
 * 退出动效时长（ms）——与 `src/index.css` 里 `--animate-*-out` 的 150ms 对齐。
 * 改 CSS 里的时长时这里也要一起改，否则会出现「动画还没播完就卸载」或「播完还挂着」。
 */
export const EXIT_MS = 150

/**
 * 给弹层补「退出动效」用的存在性钩子。
 *
 * Radix 在 `open=false` 时**立刻**卸载内容，所以只有进入动画、没有退出动画（弹层是"啪"地消失的）。
 * 这里让节点多活 `exitMs`：期间 Radix 已经把 `data-state` 置成 `closed`，
 * CSS 侧挂 `data-[state=closed]:animate-*-out`；时间到再真正卸载。
 *
 * 状态在**渲染期**同步（不是 `useEffect`）：open 变 false 的那一帧就决定"再留一会儿"，
 * 否则会先卸载一帧再挂回来，肉眼会闪一下。
 *
 * @returns 节点现在是否应该留在 DOM 里（open 中，或正在退场）
 */
export function useExitPresence(open: boolean, exitMs: number = EXIT_MS): boolean {
  const [wasOpen, setWasOpen] = useState(open)
  const [lingering, setLingering] = useState(false)

  if (wasOpen !== open) {
    setWasOpen(open)
    setLingering(!open)
  }

  useEffect(() => {
    if (open || !lingering) return
    const timer = window.setTimeout(() => setLingering(false), exitMs)
    return () => window.clearTimeout(timer)
  }, [open, lingering, exitMs])

  return open || lingering
}
