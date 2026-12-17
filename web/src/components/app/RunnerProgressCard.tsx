import type { RunnerProgress } from '@/api/types'
import { cn } from '@/lib/utils'

/**
 * runner 侧 tqdm 的当前进度（来自独立进度快照，不是从 stdout 日志猜出来的）。
 * 原生进度条负责一眼可读，下面的 rows 保留 AISBench 双行进度条里的统计原文。
 */
export function RunnerProgressCard({
  progress,
  className,
}: {
  progress: RunnerProgress
  className?: string
}) {
  const percent = Math.max(0, Math.min(100, progress.percent))
  const label = progress.label.trim() || '执行进度'
  return (
    <section
      data-testid="runner-progress-card"
      aria-label="当前进度"
      className={cn('rounded-xl border border-border bg-surface px-4 py-3', className)}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span
          aria-hidden
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            progress.done ? 'bg-success' : 'animate-pulse bg-primary',
          )}
        />
        <span data-testid="runner-progress-label" className="truncate text-xs font-medium text-fg">
          {label}
        </span>
        {progress.done ? (
          <span data-testid="runner-progress-done" className="rounded-full bg-surface-2 px-2 py-0.5 text-2xs text-fg-3">
            已结束
          </span>
        ) : null}
        <span data-testid="runner-progress-percent" className="ml-auto font-mono text-xs tabular-nums text-fg-2">
          {percent}%
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={`${label}进度`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-surface-2"
      >
        <div
          data-testid="runner-progress-fill"
          className="h-full rounded-full bg-primary transition-[width] duration-200 ease-out"
          style={{ width: `${percent}%` }}
        />
      </div>
      <div
        data-testid="runner-progress-rows"
        aria-live="off"
        className="mt-2.5 max-h-16 overflow-x-auto overflow-y-hidden whitespace-pre font-mono text-2xs leading-5 text-fg-3"
      >
        {progress.rows.map((row, index) => (
          <div key={index} data-testid="runner-progress-row" className="min-w-max">
            {row}
          </div>
        ))}
      </div>
    </section>
  )
}
