import { Check } from 'lucide-react'
import type { RunnerProgress } from '@/api/types'
import { cn } from '@/lib/utils'

/**
 * runner 侧 tqdm 的当前进度（来自独立进度快照，不是从 stdout 日志猜出来的）。
 * 原生进度条负责一眼可读（运行中带柔和流光、完成后切成功绿），下面的 rows 保留
 * AISBench 双行进度条里的统计原文。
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
      data-argus-glass="card"
      aria-label="当前进度"
      className={cn('rounded-xl border border-border bg-surface px-4 py-3.5 shadow-xs', className)}
    >
      <div className="flex min-w-0 items-center gap-2">
        {progress.done ? (
          <span
            aria-hidden
            className="grid size-4 shrink-0 place-items-center rounded-full bg-success-chip text-success-text"
          >
            <Check className="size-2.5" strokeWidth={2.5} />
          </span>
        ) : (
          <span aria-hidden className="live-dot shrink-0" />
        )}
        <span data-testid="runner-progress-label" className="truncate text-xs font-medium text-fg">
          {label}
        </span>
        {progress.done ? (
          <span
            data-testid="runner-progress-done"
            className="rounded-full bg-success-weak px-2 py-0.5 text-2xs font-medium text-success-text"
          >
            已结束
          </span>
        ) : null}
        <span
          data-testid="runner-progress-percent"
          className={cn(
            'ml-auto font-mono text-sm font-semibold tabular-nums',
            progress.done ? 'text-success-text' : 'text-primary-text',
          )}
        >
          {percent}%
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={`${label}进度`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="mt-2.5 h-2 overflow-hidden rounded-full bg-surface-3"
      >
        <div
          data-testid="runner-progress-fill"
          className={cn(
            'h-full rounded-full transition-[width,background-color] duration-200 ease-out',
            progress.done ? 'bg-success' : 'bg-primary motion-safe:progress-shimmer',
          )}
          style={{ width: `${percent}%` }}
        />
      </div>
      {progress.rows.length > 0 ? (
        <div
          data-testid="runner-progress-rows"
          aria-live="off"
          className="mt-2.5 max-h-16 overflow-x-auto overflow-y-hidden whitespace-pre rounded-lg border border-line-soft bg-surface-2/60 px-3 py-1.5 font-mono text-2xs leading-5 text-fg-2"
        >
          {progress.rows.map((row, index) => (
            <div key={index} data-testid="runner-progress-row" className="min-w-max">
              {row}
            </div>
          ))}
        </div>
      ) : null}
    </section>
  )
}
