import type { HTMLAttributes, ReactNode } from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import type { ApiErrorBody } from '@/api/types'
import { detailToText } from '@/lib/utils'
import { cn } from '@/lib/utils'
import { Badge } from './badge'
import { Button } from './button'

/* ---------------------------------------------------------------- 空态 */

export type EmptyIllustration = 'default' | 'ready' | 'search' | 'waiting'

const EMPTY_ILLUSTRATION_SRC: Record<EmptyIllustration, string> = {
  default: '/argus-assistant.webp',
  ready: '/illustrations/empty-ready.webp',
  search: '/illustrations/empty-search.webp',
  waiting: '/illustrations/empty-waiting.webp',
}

export interface EmptyStateProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  icon?: ReactNode
  illustration?: EmptyIllustration
  className?: string
}

export function EmptyState({
  title,
  description,
  action,
  icon,
  illustration = 'default',
  className,
  ...rest
}: EmptyStateProps) {
  return (
    <div className={cn('flex flex-col items-center justify-center gap-2 px-6 py-12 text-center', className)} {...rest}>
      {icon ? (
        <span
          className="mb-1 grid size-10 place-items-center rounded-xl border border-line-soft bg-surface-2 text-fg-3 [&_svg]:size-5"
          aria-hidden
        >
          {icon}
        </span>
      ) : (
        <img
          src={EMPTY_ILLUSTRATION_SRC[illustration]}
          alt=""
          aria-hidden
          width={96}
          height={96}
          decoding="async"
          className="mb-1 size-24 select-none object-contain"
          draggable={false}
        />
      )}
      <p className="text-sm font-medium text-fg-2">{title}</p>
      {description ? <p className="max-w-md text-xs leading-[19px] text-fg-3">{description}</p> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  )
}

/* ---------------------------------------------------------------- 错误提示 */

export interface ErrorStateProps {
  error: ApiErrorBody
  onRetry?: () => void
  className?: string
  compact?: boolean
}

/**
 * 错误展示：**code + message 必须都在**，detail 折叠成可读文本，retryable=true 才给「重试」。
 *
 * 403 / `FORBIDDEN` 是权限问题，不是网络问题：显示成「无权限：<message>」，**不给重试**（重试也没用）。
 * 401 由 `api/client.ts` 直接跳登录，不会走到这里。
 */
export function ErrorState({ error, onRetry, className, compact = false }: ErrorStateProps) {
  const detail = detailToText(error.detail)
  const forbidden = error.code === 'FORBIDDEN'
  const message = forbidden ? `无权限：${error.message}` : error.message
  const retry = forbidden ? undefined : onRetry
  return (
    <div
      role="alert"
      className={cn(
        'flex flex-col gap-2 rounded-xl border px-4 py-3',
        forbidden ? 'border-warn/30 bg-warn-weak' : 'border-danger/25 bg-danger-weak',
        compact ? 'text-xs' : 'text-sm',
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <AlertTriangle className={cn('size-4 shrink-0', forbidden ? 'text-warn-text' : 'text-danger-text')} aria-hidden />
        <Badge tone={forbidden ? 'warn' : 'err'} className="font-mono">
          {error.code}
        </Badge>
        <span className="min-w-0 flex-1 text-fg">{message}</span>
        {/* 可重试 / 无权限 是属性不是状态，不做胶囊（胶囊像按钮） */}
        {forbidden ? (
          <span className="text-xs text-warn-text">无权限</span>
        ) : error.retryable ? (
          <span className="text-xs text-fg-3">可重试</span>
        ) : (
          <span className="text-xs text-fg-3">不可重试</span>
        )}
        {retry ? (
          <Button size="sm" variant="secondary" icon={<RefreshCw className="size-4" aria-hidden />} onClick={retry}>
            重试
          </Button>
        ) : null}
      </div>
      {error.trace_id ? <p className="font-mono text-2xs text-fg-3">trace_id: {error.trace_id}</p> : null}
      {detail && !compact ? (
        <details className="group">
          <summary className="cursor-pointer text-xs text-fg-3 hover:text-fg-2">查看 detail</summary>
          <pre className="mt-1.5 max-h-48 overflow-auto rounded-md border border-line-soft bg-surface px-2.5 py-2 font-mono text-2xs leading-[18px] text-fg-2">
            {detail}
          </pre>
        </details>
      ) : null}
    </div>
  )
}

/* ---------------------------------------------------------------- 横幅 */

export interface BannerProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  tone?: 'err' | 'warn' | 'info'
  /** 错误类横幅传 `alert`（断言式播报）；纯提示用默认 `status` */
  role?: 'status' | 'alert'
  title: ReactNode
  children?: ReactNode
  actions?: ReactNode
  className?: string
}

/**
 * 横幅 = 左侧 3px 语义色条 + 文字，**不染底、不描边、不圆角**。
 * 卡片里再套一个带框带底的块就是"卡中卡"（识图审计里被两位审阅者同时点名的脏源）；
 * 一条色条足以把"这句话需要注意"说清，还不会像一张可点的告警卡。
 */
const BAR: Record<'err' | 'warn' | 'info', { bar: string; title: string }> = {
  err: { bar: 'border-danger', title: 'text-danger-text' },
  warn: { bar: 'border-warn', title: 'text-warn-text' },
  info: { bar: 'border-primary', title: 'text-primary-text' },
}

export function Banner({ tone = 'warn', role = 'status', title, children, actions, className, ...rest }: BannerProps) {
  return (
    <div
      role={role}
      /* 横幅是"出现"的那一下最该有反馈的元素（提交失败 / 实时降级 / 权限提示）：
         淡入 150ms，不位移——它往往出现在页面中部，位移会把下面的内容带着抖一下。 */
      className={cn(
        'flex flex-wrap items-start gap-x-3 gap-y-1 border-l-[3px] py-0.5 pl-3 motion-safe:animate-fade-in',
        BAR[tone].bar,
        className,
      )}
      {...rest}
    >
      <div className="min-w-0 flex-1">
        <p className={cn('text-sm font-medium', BAR[tone].title)}>{title}</p>
        {children ? <p className="mt-1 text-xs leading-[18px] text-fg-2">{children}</p> : null}
      </div>
      {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
    </div>
  )
}

/* ---------------------------------------------------------------- 加载 */

export function LoadingBlock({ label = '加载中…' }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 px-4 py-10 text-xs text-fg-3" role="status">
      <RefreshCw className="size-4 animate-spin" aria-hidden />
      {label}
    </div>
  )
}
