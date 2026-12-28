import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * 概览 / 列表页顶部的指标卡（quiet precision 版）。
 *
 * 结构固定为四层：**小号标签 → 大号数字 → 一行说明 → 入口动作**。
 *  - 图标放进 32px 的低调底座，tint 只取语义最浅的一档（primary / warn / success / neutral），
 *    不做渐变、光晕、发光 hover；
 *  - 整张卡可点（传 `to`）时是一枚 `<Link>`：hover 只换发丝描边与极浅的面色，
 *    焦点环与全站一致（3px 主色 / 50%）；
 *  - `testId` 挂根节点、`actionTestId` 挂动作行——沿用概览 KPI 既有的 `queue-summary` / `queue-link` / `go-runners`；
 *  - 数字重新挂载时淡入 150ms（`motion-safe`），不做 count-up：刷新后事实只该被念一次。
 *
 * 可选复用：其他页面要做「指标 + 说明 + 入口」的卡片时可以直接用，不强制。
 */
export type MetricTone = 'neutral' | 'primary' | 'warn' | 'success'

const TILE: Record<MetricTone, string> = {
  neutral: 'border-line-soft bg-surface-2 text-fg-2',
  primary: 'border-primary/15 bg-primary-weak text-primary-text',
  warn: 'border-warn/20 bg-warn-weak text-warn-text',
  success: 'border-success/20 bg-success-weak text-success-text',
}

export interface MetricCardProps {
  /** 指标名（小号、弱化） */
  label: string
  /** 指标值（已格式化的字符串；无数据时传「—」） */
  value: string
  /** 数值下的一行辅助说明（超长省略，title 里有全文） */
  hint?: string
  icon: ReactNode
  tone?: MetricTone
  /** 传了就是入口（整张卡 <Link>）；不传是静态指标卡 */
  to?: string
  /** 卡底的动作词（缺省「查看」） */
  actionLabel?: string
  testId?: string
  actionTestId?: string
  className?: string
}

export function MetricCard({
  label,
  value,
  hint,
  icon,
  tone = 'neutral',
  to,
  actionLabel,
  testId,
  actionTestId,
  className,
}: MetricCardProps) {
  const body = (
    <>
      <div className="flex items-start justify-between gap-3">
        <span className="pt-1.5 text-xs font-medium leading-4 text-fg-3">{label}</span>
        <span
          className={cn(
            'grid size-8 shrink-0 place-items-center rounded-lg border transition-colors duration-150 [&_svg]:size-4',
            TILE[tone],
          )}
          aria-hidden
        >
          {icon}
        </span>
      </div>
      <span
        key={value}
        className="mt-2 block text-2xl font-semibold leading-none tracking-[-0.03em] tabular-nums text-fg motion-safe:animate-fade-in sm:text-3xl"
      >
        {value}
      </span>
      {hint ? (
        <span className="mt-2 block truncate text-2xs leading-4 text-fg-3" title={hint}>
          {hint}
        </span>
      ) : null}
      <span
        className={cn(
          /* mt-auto：同排卡片有无说明文字各不相同，入口动作统一贴在卡片底部对齐 */
          'mt-auto inline-flex items-center gap-1 pt-3 text-2xs font-medium leading-5 text-fg-3 transition-colors duration-150',
          to && 'group-hover:text-primary-text',
        )}
        data-testid={actionTestId}
      >
        {actionLabel ?? '查看'}
        <ArrowRight
          className={cn('size-3 transition-transform duration-150', to && 'group-hover:translate-x-0.5')}
          aria-hidden
        />
      </span>
    </>
  )

  const rootClass = cn(
    'group flex min-w-0 flex-col rounded-xl border border-line bg-surface p-4 text-left shadow-xs transition-[border-color,background-color,box-shadow] duration-150 sm:p-5',
    to &&
      'outline-none hover:border-line-strong hover:bg-surface-2/40 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 active:bg-surface-2/70',
    className,
  )

  if (to) {
    return (
      <Link to={to} data-testid={testId} data-argus-glass="card" className={rootClass}>
        {body}
      </Link>
    )
  }
  return (
    <div data-testid={testId} data-argus-glass="card" className={rootClass}>
      {body}
    </div>
  )
}
