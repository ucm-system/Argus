import { useEffect, useState } from 'react'
import { api } from '@/api'
import type { RunnerProgress } from '@/api/types'

/** Live tqdm/progress snapshot cadence. The runner adapter throttles to 4 Hz on its side. */
export const RUNNER_PROGRESS_POLL_INTERVAL_MS = 500

/**
 * 读 runner 的进度侧通道（独立于日志字节流）。挂载时先取一次（终态 Task 也能看到最后一帧），
 * 仅 runner 仍运行时每 500ms 轮询。失败完全静默：进度是锦上添花，日志主路径继续工作。
 */
export function useRunnerProgress({
  taskId,
  seq,
  live,
}: {
  taskId: string
  seq: number
  live: boolean
}): RunnerProgress | null {
  const [progress, setProgress] = useState<RunnerProgress | null>(null)

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null
    let inFlight = false

    const schedule = () => {
      if (alive && live && timer === null) {
        timer = setTimeout(() => {
          timer = null
          void tick()
        }, RUNNER_PROGRESS_POLL_INTERVAL_MS)
      }
    }

    const tick = async () => {
      if (!alive || inFlight) return
      inFlight = true
      try {
        const result = await api.getRunnerProgress(taskId, seq)
        if (alive) setProgress(result.progress)
      } catch {
        // 进度遥测不可用不是错误：不覆盖已有快照，也不打扰日志面板。
      } finally {
        inFlight = false
        schedule()
      }
    }

    setProgress(null)
    void tick()
    return () => {
      alive = false
      if (timer !== null) clearTimeout(timer)
    }
  }, [taskId, seq, live])

  return progress
}
