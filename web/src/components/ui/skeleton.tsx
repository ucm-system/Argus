import { cn } from '@/lib/utils'

/** 骨架屏（对齐 shadcn Skeleton）：纯灰脉冲 + `rounded-md`，不做扫光渐变。 */
export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('skeleton h-4 w-full rounded-md', className)} aria-hidden />
}

/** 表格加载态：n 行 × 若干列的灰条；行间留发丝线，读起来像一张真表而不是一排进度条。 */
export function TableSkeleton({ rows = 5, cols = 4 }: { rows?: number; cols?: number }) {
  return (
    <div className="flex flex-col" aria-busy="true" aria-label="加载中">
      <div className="flex h-10 items-center gap-4 border-b border-line px-5">
        {Array.from({ length: cols }).map((_, colIndex) => (
          <Skeleton key={colIndex} className={cn('h-3', colIndex === 0 ? 'w-14' : 'flex-1')} />
        ))}
      </div>
      {Array.from({ length: rows }).map((_, rowIndex) => (
        <div key={rowIndex} className="flex h-11 items-center gap-4 border-b border-line-soft px-5 last:border-0">
          {Array.from({ length: cols }).map((__, colIndex) => (
            <Skeleton key={colIndex} className={cn('h-3.5', colIndex === 0 ? 'w-28' : 'flex-1')} />
          ))}
        </div>
      ))}
    </div>
  )
}

/** 指标卡加载态（与 MetricCard 同款外框与行高，骨架 → 内容不跳动）。 */
export function KpiSkeleton({ className }: { className?: string }) {
  return (
    <div className={cn('rounded-xl border border-line bg-surface p-4 shadow-xs sm:p-5', className)} aria-hidden>
      <div className="flex items-start justify-between gap-3">
        <Skeleton className="mt-1.5 h-3 w-20" />
        <Skeleton className="size-8 rounded-lg" />
      </div>
      <Skeleton className="mt-2.5 h-7 w-16" />
      <Skeleton className="mt-3 h-3 w-28" />
      <Skeleton className="mt-4 h-3 w-12" />
    </div>
  )
}
