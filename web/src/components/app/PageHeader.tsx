import type { ReactNode } from 'react'

/**
 * 页面标题区：**小号眉题（可选）→ 标题 → 说明（可选）→ 元信息（可选）**，页面级动作在右侧。
 *
 * 用 `h2` 而不是 `h1`：全页唯一的 `h1` 是页头面包屑的最后一段（当前页名，见 SiteHeader）——
 * 以前这里是 `h1`，`/submit` 上两个 `h1` 文字还完全一样，读屏用户按标题导航会听到两遍。
 *
 * API 与旧版完全兼容（title / description / actions）；`eyebrow` / `icon` / `meta` 是可选增强，
 * 不传时渲染结果与旧版一致，其他页面可以按需逐步采用，不必一次改完。
 */
export interface PageHeaderProps {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  /** 标题上方的一行小字（栏目 / 分组），可选 */
  eyebrow?: ReactNode
  /** 标题前的图标（放在 36px 的低调底座里），可选 */
  icon?: ReactNode
  /** 标题下方的一行元信息（更新时间、计数等），可选 */
  meta?: ReactNode
}

export function PageHeader({ title, description, actions, eyebrow, icon, meta }: PageHeaderProps) {
  return (
    <div className="flex flex-wrap items-start gap-x-5 gap-y-3 pb-1" data-testid="page-heading">
      <div className="min-w-0 flex-1">
        {eyebrow ? (
          <p className="mb-1.5 text-2xs font-medium leading-4 tracking-[0.04em] text-fg-3">{eyebrow}</p>
        ) : null}
        <div className="flex items-center gap-2.5">
          {icon ? (
            <span
              className="grid size-9 shrink-0 place-items-center rounded-lg border border-line bg-surface text-fg-2 shadow-xs [&_svg]:size-4"
              aria-hidden
            >
              {icon}
            </span>
          ) : null}
          <h2 className="min-w-0 text-2xl font-semibold leading-tight tracking-[-0.022em] text-fg">{title}</h2>
        </div>
        {description ? (
          <p className="mt-1.5 max-w-2xl text-sm leading-[22px] text-fg-3">{description}</p>
        ) : null}
        {meta ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs leading-5 text-fg-3">{meta}</div>
        ) : null}
      </div>
      {actions ? <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  )
}
