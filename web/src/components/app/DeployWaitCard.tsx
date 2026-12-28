import { createElement, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Check, ChevronDown, Clock3, Loader2, X } from 'lucide-react'
import type { DeployWaitStatus, DeployWaitView } from '@/lib/deploy-wait'
import { formatClock, formatDuration } from '@/lib/utils'
import { cn } from '@/lib/utils'

/**
 * 部署等待卡（参考 Genet QueueDashboard / PodSchedulingCard 的信息层次，用 Argus 的设计 token 重写）。
 *
 * 只用 deploy-state 里真实存在的字段：queue.phase / queue 三计数 / waited_seconds / reason / pods。
 * 没有队列名、位次、逐节点诊断——就不画；原文照实展示，不翻译成"资源不足"之类的猜测。
 */

const STATUS_PILL: Record<DeployWaitStatus, { icon: typeof Clock3; className: string; spin?: boolean }> = {
  waiting: { icon: Clock3, className: 'border-warn/20 bg-warn-chip text-warn-text' },
  starting: { icon: Loader2, className: 'border-primary/20 bg-primary-chip text-primary-text', spin: true },
  running: { icon: Loader2, className: 'border-success/20 bg-success-chip text-success-text', spin: true },
  ready: { icon: Check, className: 'border-success/20 bg-success-chip text-success-text' },
  blocked: { icon: X, className: 'border-danger/20 bg-danger-chip text-danger-text' },
}

/** 记录一次部署快照的到达时间，用于卡片上的"更新于"；没有到达过就是 null（不伪造时间）。 */
export function useWaitUpdatedAt(value: unknown): Date | null {
  const [at, setAt] = useState<Date | null>(null)
  useEffect(() => {
    if (value != null) setAt(new Date())
  }, [value])
  return at
}

function queueStateText(wait: DeployWaitView): string {
  if (wait.status === 'blocked') return '已阻塞'
  if (wait.inQueue === true) return '正在排队'
  if (wait.inQueue === false) return wait.stage === 'pending' ? '尚未入队' : '不在排队阶段'
  return '暂未获取'
}

function StepNumber({ state }: { state: 'current' | 'reached' | 'unknown' }) {
  if (state === 'reached') {
    return (
      <span className="grid size-3.5 shrink-0 place-items-center rounded-full bg-success-chip text-success-text" aria-hidden>
        <Check className="size-2.5" strokeWidth={2.5} />
      </span>
    )
  }
  if (state === 'current') {
    return <span className="size-2 shrink-0 rounded-full bg-primary" aria-hidden />
  }
  return <span className="size-2 shrink-0 rounded-full border border-line-strong" aria-hidden />
}

export interface DeployWaitCardProps {
  wait: DeployWaitView
  /** full：完整信息（步骤、水位、原因、Pod 列表、下一步）；compact：同一结构，压紧、无 Pod 明细与下一步 */
  variant?: 'full' | 'compact'
  /** 快照到达时间；没有就不显示更新时间 */
  updatedAt?: Date | null
  /** 是否仍在自动刷新（true 时显示"每 N 秒自动刷新"） */
  polling?: boolean
  refreshSeconds?: number
  showSteps?: boolean
  showPods?: boolean
  /** 单独控制 Pod 明细列表（compact 默认不展示明细，只给状态计数） */
  showPodList?: boolean
  showNext?: boolean
  showDiagnostics?: boolean
  showClusterLink?: boolean
  podPreviewLimit?: number
  testId?: string
  titleTestId?: string
  nextTestId?: string
  diagnosticsTestId?: string
  podsTestId?: string
  headingLevel?: 2 | 3 | 4
  className?: string
}

export function DeployWaitCard({
  wait,
  variant = 'full',
  updatedAt = null,
  polling = false,
  refreshSeconds = 5,
  showSteps = true,
  showPods = true,
  showPodList = variant === 'full',
  showNext = variant === 'full',
  showDiagnostics = true,
  showClusterLink = variant === 'full',
  podPreviewLimit = 3,
  testId = 'deploy-wait-card',
  titleTestId,
  nextTestId,
  diagnosticsTestId,
  podsTestId,
  headingLevel = 3,
  className,
}: DeployWaitCardProps) {
  const [expanded, setExpanded] = useState(false)

  const pill = STATUS_PILL[wait.status]
  const PillIcon = pill.icon
  const headingTag = headingLevel === 2 ? 'h2' : headingLevel === 4 ? 'h4' : 'h3'
  const heading = createElement(
    headingTag,
    {
      className: cn('min-w-0 break-words font-semibold text-fg', variant === 'full' ? 'text-base' : 'text-sm'),
      'data-testid': titleTestId ?? 'deploy-wait-title',
    },
    wait.title,
  )
  const updatedParts: string[] = []
  if (updatedAt) updatedParts.push(`更新于 ${formatClock(updatedAt.toISOString())}`)
  if (polling) updatedParts.push(`每 ${refreshSeconds} 秒自动刷新`)
  const updatedText = updatedParts.join(' · ')
  const currentStepLabel = wait.steps.find((step) => step.state === 'current')?.label ?? null
  const queue = wait.queue
  const pods = wait.pods
  const visiblePods = expanded ? pods : pods.slice(0, podPreviewLimit)
  const summary = wait.podSummary
  const fineParts: string[] = []
  if (summary.imagePull > 0) fineParts.push(`拉镜像/准备容器 ${summary.imagePull}`)
  if (summary.containerStart > 0) fineParts.push(`容器启动 ${summary.containerStart}`)
  if (summary.notReady > 0) fineParts.push(`等待就绪 ${summary.notReady}`)
  if (summary.pending > 0) fineParts.push(`Pod Pending ${summary.pending}`)
  const podSummaryText = summary.total === 0
    ? '当前快照暂无 Pod'
    : `共 ${summary.total} 个 · 已就绪 ${summary.ready} · 已调度未就绪 ${summary.scheduled}` +
      (fineParts.length > 0 ? `（${fineParts.join(' · ')}）` : '') +
      ` · 尚未调度 ${summary.unscheduled} · 节点未知 ${summary.unknown}`

  return (
    <section
      data-testid={testId}
      data-variant={variant}
      data-stage={wait.stage}
      data-status={wait.status}
      aria-label="调度等待状态"
      className={cn(
        'min-w-0',
        variant === 'full'
          ? 'flex flex-col gap-4 rounded-xl border border-line-soft bg-surface-2/35 px-4 py-4'
          : 'flex flex-col gap-2.5',
        className,
      )}
    >
      <header className="flex flex-wrap items-start gap-x-4 gap-y-1.5">
        <div className="min-w-0 flex-1 basis-60">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
            <span
              data-testid="deploy-wait-status"
              data-status={wait.status}
              className={cn(
                'inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 text-xs font-medium leading-none',
                pill.className,
              )}
            >
              <PillIcon className={cn('size-3', pill.spin && 'motion-safe:animate-spin')} aria-hidden />
              {wait.statusLabel}
            </span>
            {heading}
          </div>
          {updatedText ? (
            <p className="mt-1 text-2xs tabular-nums text-fg-3" data-testid="deploy-wait-updated">
              {updatedText}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-baseline gap-1.5 text-xs text-fg-2">
          <span>已等待</span>
          <span data-testid="deploy-wait-waited" className="font-mono text-sm font-medium tabular-nums text-fg">
            {wait.waitedSeconds == null ? '—' : formatDuration(wait.waitedSeconds)}
          </span>
        </div>
      </header>

      {showSteps ? (
        <div data-testid="deploy-wait-steps" className="min-w-0">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <span className="text-2xs text-fg-3">调度阶段</span>
            <span className="text-2xs text-fg-3" data-testid="deploy-wait-current-stage">
              当前阶段：{currentStepLabel ?? '暂未确认'}
            </span>
          </div>
          <ol aria-label="调度阶段（只高亮当前已知阶段）" className="mt-2 flex flex-wrap items-center gap-x-1 gap-y-1.5">
            {wait.steps.map((step, index) => (
              <li
                key={step.key}
                data-step={step.key}
                data-state={step.state}
                aria-current={step.state === 'current' ? 'step' : undefined}
                className="flex items-center gap-1"
              >
                {index > 0 ? (
                  <span
                    className={cn(
                      'h-0.5 w-3 shrink-0 rounded-full sm:w-5',
                      step.state === 'reached' || step.state === 'current' ? 'bg-primary/50' : 'bg-line-strong/70',
                    )}
                    aria-hidden
                  />
                ) : null}
                <span
                  title={step.state === 'unknown' ? '流程顺序，当前快照尚未确认这一步' : undefined}
                  className={cn(
                    'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-2xs leading-4',
                    step.state === 'current'
                      ? 'border border-primary/25 bg-primary-weak font-medium text-primary-text'
                      : step.state === 'reached'
                        ? 'text-fg-2'
                        : 'text-fg-3',
                  )}
                >
                  <StepNumber state={step.state} />
                  {step.label}
                </span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      <section
        data-testid="deploy-wait-queue"
        className={cn(
          'min-w-0',
          variant === 'full' && 'border-t border-line-soft pt-3.5',
        )}
      >
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h4 className="text-xs font-medium text-fg">任务队列</h4>
          <span className="text-2xs text-fg-2" data-testid="deploy-wait-queue-state">
            排队状态：{queueStateText(wait)}
          </span>
          {queue?.phaseLabel ? (
            <span className="text-2xs text-fg-3" data-testid="deploy-wait-queue-phase">
              队列阶段：{queue.phaseLabel}
            </span>
          ) : null}
        </div>
        {queue ? (
          <>
            <dl
              data-testid="deploy-wait-queue-meta"
              className="mt-2 flex flex-wrap gap-x-5 gap-y-1.5 text-2xs"
            >
              <div className="flex min-w-0 items-baseline gap-1.5" data-testid="deploy-wait-queue-name">
                <dt className="shrink-0 text-fg-3">队列名称</dt>
                <dd className={cn('break-all', queue.name ? 'font-mono text-fg' : 'text-fg-3')}>
                  {queue.name ?? '暂未获取'}
                </dd>
              </div>
              <div className="flex min-w-0 items-baseline gap-1.5" data-testid="deploy-wait-queue-pool">
                <dt className="shrink-0 text-fg-3">池类型</dt>
                <dd className={queue.poolLabel ? 'text-fg' : 'text-fg-3'}>{queue.poolLabel ?? '暂未获取'}</dd>
              </div>
              <div className="flex min-w-0 items-baseline gap-1.5" data-testid="deploy-wait-queue-status">
                <dt className="shrink-0 text-fg-3">队列状态</dt>
                <dd className={queue.statusFrom === 'status' && queue.statusLabel ? 'text-fg' : 'text-fg-3'}>
                  {queue.statusFrom === 'status' && queue.statusLabel ? queue.statusLabel : '暂未获取'}
                </dd>
              </div>
              <div className="flex min-w-0 items-baseline gap-1.5" data-testid="deploy-wait-queue-position">
                <dt className="shrink-0 text-fg-3">队列位次</dt>
                <dd className={queue.position != null ? 'text-fg' : 'text-fg-3'}>
                  {queue.position != null ? `第 ${queue.position} 位` : '暂未获取'}
                </dd>
              </div>
              <div className="flex min-w-0 items-baseline gap-1.5" data-testid="deploy-wait-queue-waiting">
                <dt className="shrink-0 text-fg-3">队列已等待</dt>
                <dd className="tabular-nums text-fg">
                  {queue.waitingSeconds != null ? formatDuration(queue.waitingSeconds) : '—'}
                </dd>
              </div>
              <div className="flex min-w-0 items-baseline gap-1.5" data-testid="deploy-wait-queue-total">
                <dt className="shrink-0 text-fg-3">总排队</dt>
                <dd className="tabular-nums text-fg">{queue.totalQueued != null ? queue.totalQueued : '—'}</dd>
              </div>
            </dl>
            {!queue.structured ? (
              <p className="mt-1.5 text-2xs text-fg-3" data-testid="deploy-wait-queue-source-note">
                当前快照只有队列水位，任务队列的状态、名称、位次与等待时长暂未获取。
              </p>
            ) : null}
            <div className="mt-2 flex flex-wrap items-baseline gap-x-2">
              <h5 className="text-2xs font-medium text-fg-2">队列水位</h5>
              <span className="text-2xs text-fg-3">来自部署快照</span>
            </div>
            <dl
              data-testid="deploy-wait-queue-counts"
              className={cn('grid grid-cols-3', variant === 'full' ? 'mt-1.5 gap-4' : 'mt-1 gap-2')}
            >
              <div data-testid="deploy-wait-queue-pending" className="min-w-0">
                <dt className="text-2xs text-fg-3">待入队</dt>
                <dd
                  className={cn(
                    'font-semibold leading-none tabular-nums text-fg',
                    variant === 'full' ? 'mt-1.5 text-xl' : 'mt-1 text-base',
                  )}
                >
                  {queue.pending ?? '—'}
                </dd>
              </div>
              <div data-testid="deploy-wait-queue-inqueue" className="min-w-0">
                <dt className="text-2xs text-fg-3">排队中</dt>
                <dd
                  className={cn(
                    'font-semibold leading-none tabular-nums text-fg',
                    variant === 'full' ? 'mt-1.5 text-xl' : 'mt-1 text-base',
                  )}
                >
                  {queue.inqueue ?? '—'}
                </dd>
              </div>
              <div data-testid="deploy-wait-queue-running" className="min-w-0">
                <dt className="text-2xs text-fg-3">运行中</dt>
                <dd
                  className={cn(
                    'font-semibold leading-none tabular-nums text-fg',
                    variant === 'full' ? 'mt-1.5 text-xl' : 'mt-1 text-base',
                  )}
                >
                  {queue.running ?? '—'}
                </dd>
              </div>
            </dl>
          </>
        ) : (
          <p className="mt-1.5 text-2xs text-fg-3" data-testid="deploy-wait-queue-empty">
            队列状态与队列水位暂未获取，继续自动刷新。
          </p>
        )}
      </section>

      <section data-testid="deploy-wait-reason" className="flex min-w-0 flex-col gap-1">
        {queue?.blockReason ? (
          <>
            <h4 className="text-xs font-medium text-danger-text">阻塞原因原文</h4>
            <p
              className="break-all whitespace-pre-wrap font-mono text-2xs leading-[18px] text-fg"
              data-testid="deploy-wait-block-reason"
            >
              {queue.blockReason}
            </p>
          </>
        ) : null}
        {wait.readableReason ? (
          <>
            <h4 className="text-xs font-medium text-fg">调度原因</h4>
            <p className="break-words text-xs leading-5 text-fg" data-testid="deploy-wait-reason-readable">
              {wait.readableReason}
            </p>
          </>
        ) : wait.rawReason ? (
          <>
            <h4 className="text-xs font-medium text-fg">调度器原文（未翻译）</h4>
            <p
              className="break-all whitespace-pre-wrap font-mono text-2xs leading-[18px] text-fg-2"
              data-testid="deploy-wait-reason-raw"
            >
              {wait.rawReason}
            </p>
          </>
        ) : (
          <p className="text-xs leading-5 text-fg-3" data-testid="deploy-wait-reason-unknown">
            暂未拿到调度原因，继续自动刷新。
          </p>
        )}
      </section>

      {showPods ? (
        <section data-testid={podsTestId ?? 'deploy-wait-pods'} className="flex min-w-0 flex-col gap-1.5">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h4 className="text-xs font-medium text-fg">服务 Pod</h4>
            <span className="tabular-nums text-2xs text-fg-3" data-testid="deploy-wait-pod-summary">
              {podSummaryText}
            </span>
          </div>
          {showPodList && pods.length > 0 ? (
            <>
              <ul
                className="flex flex-col divide-y divide-line-soft rounded-sm border border-line-soft bg-surface-2/40"
                data-testid="deploy-wait-pod-list"
              >
                {visiblePods.map((pod) => (
                  <li
                    key={pod.name}
                    data-testid="deploy-wait-pod-row"
                    data-pod-state={pod.state}
                    className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-2.5 py-1.5"
                  >
                    <span className="break-all font-mono text-2xs text-fg">{pod.name}</span>
                    <span className="text-2xs text-fg-2">{pod.stateLabel}</span>
                    {pod.node ? <span className="font-mono text-2xs text-fg-3">节点 {pod.node}</span> : null}
                    {pod.restarts > 0 ? (
                      <span className="text-2xs text-warn-text">已重启 {pod.restarts} 次</span>
                    ) : null}
                  </li>
                ))}
              </ul>
              {pods.length > podPreviewLimit ? (
                <button
                  type="button"
                  data-testid="deploy-wait-pods-toggle"
                  aria-expanded={expanded}
                  onClick={() => setExpanded((value) => !value)}
                  className="inline-flex h-8 w-fit items-center gap-1 rounded-md px-1.5 text-xs text-fg-3 outline-none hover:bg-line-soft hover:text-fg-2 focus-visible:ring-[3px] focus-visible:ring-ring/50"
                >
                  {expanded ? '收起 Pod 列表' : `展开全部 ${pods.length} 个 Pod`}
                  <ChevronDown
                    className={cn('size-3.5 transition-transform duration-150', expanded && 'rotate-180')}
                    aria-hidden
                  />
                </button>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}

      {showNext && wait.next ? (
        <p className="max-w-4xl text-xs leading-[18px] text-fg-2" data-testid={nextTestId ?? 'deploy-wait-next'}>
          <span className="font-medium text-fg">下一步：</span>
          {wait.next}
        </p>
      ) : null}

      {showDiagnostics && wait.diagnostics.length > 0 ? (
        <details data-testid={diagnosticsTestId ?? 'deploy-wait-diagnostics'}>
          <summary className="flex min-h-8 w-fit cursor-pointer items-center text-xs text-fg-3 hover:text-fg-2">
            查看调度诊断
          </summary>
          <dl className="mt-1 flex max-w-4xl flex-col gap-1.5 border-t border-line-soft pt-2">
            {wait.diagnostics.map((row) => (
              <div key={`${row.label}-${row.value}`} className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:gap-3">
                <dt className="w-28 shrink-0 text-2xs text-fg-3">{row.label}</dt>
                <dd className="min-w-0 break-all whitespace-pre-wrap font-mono text-2xs leading-[18px] text-fg-3">{row.value}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}

      {showClusterLink ? (
        <p className="text-2xs leading-[18px] text-fg-3">
          可查看
          <Link
            to="/clusters"
            data-testid="deploy-wait-cluster-link"
            className="mx-0.5 text-primary-text hover:underline"
          >
            集群整体队列快照
          </Link>
          （集群整体情况，不代表本任务的归属队列）。
        </p>
      ) : null}
    </section>
  )
}
