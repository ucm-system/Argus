import type { HTMLAttributes, ReactNode } from 'react'
import { cn } from '@/lib/utils'
import type { Tone } from '@/lib/status'

export interface CardHeaderProps {
  title: ReactNode
  sub?: ReactNode
  tone?: Tone
  actions?: ReactNode
  className?: string
  toneClass?: string
  id?: string
  /** 标题前的小图标（可选）：放在低调的圆角底座里，帮扫读这张卡在讲什么。 */
  icon?: ReactNode
}

/**
 * 静置面（卡片）：`rounded-xl`（12px）+ 1px 发丝线 + 极轻的 `shadow-xs`。
 * 不用渐变 / 彩底 / 大阴影——层次来自画布与白纸面的明度差，以及内容本身的排版。
 */
export function Card({ className, ...rest }: HTMLAttributes<HTMLElement>) {
  return (
    <section
      data-argus-glass="card"
      className={cn('min-w-0 overflow-hidden rounded-xl border border-line bg-surface text-fg shadow-xs', className)}
      {...rest}
    />
  )
}

/** 卡头：标题 + 可选说明纵向排列，动作独立在右侧；下缘一条发丝线，不染底。 */
export function CardHeader({ title, sub, actions, className, id, icon }: CardHeaderProps) {
  return (
    <header className={cn('flex flex-wrap items-start gap-x-3 gap-y-2 border-b border-line-soft px-5 py-4', className)}>
      {icon ? (
        <span
          className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg border border-line-soft bg-surface-2 text-fg-2 [&>svg]:size-4"
          aria-hidden
        >
          {icon}
        </span>
      ) : null}
      {/* 不用 flex-1：标题区太窄时应该先把右侧动作折到下一行，而不是把标题挤成两行 */}
      <div className="min-w-0">
        <h2 id={id} className="text-base font-semibold leading-6 tracking-[-0.012em] text-fg">
          {title}
        </h2>
        {sub ? <p className="mt-0.5 text-xs leading-[19px] text-fg-3">{sub}</p> : null}
      </div>
      {actions ? <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  )
}

export function CardBody({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('px-5 py-4', className)} {...rest} />
}
