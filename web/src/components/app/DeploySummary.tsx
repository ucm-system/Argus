import { useMemo } from 'react'
import { api } from '@/api'
import type { Deploy, DeployPod, DeploySnapshot, DeployUninstallState, Failure, RunnerExecution, TaskDetail } from '@/api/types'
import { DeployWaitCard, useWaitUpdatedAt } from '@/components/app/DeployWaitCard'
import { DeployStateBadge, RunnerStatusBadge } from '@/components/app/StatusBadge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { KV } from '@/components/ui/input'
import { ErrorState, LoadingBlock } from '@/components/ui/states'
import { Table, TBody, TD, TH, THead, TR, TableWrap } from '@/components/ui/table'
import { useAsync } from '@/hooks/useAsync'
import { useInterval } from '@/hooks/useInterval'
import { describeDeployWait } from '@/lib/deploy-wait'
import type { Tone } from '@/lib/status'
import { cn, formatDuration } from '@/lib/utils'

/**
 * #362：部署 / 清理这类系统步骤的「人读结果」。
 *
 * 方案 2（不改后端、不新增结果文件）：结果页用既有 `GET /tasks/{id}/deploy` 快照
 * + runner 执行记录合成部署摘要；`deploy-state.json` / `exports.env` 仍留作机器与排障用途。
 *
 * 约定：
 *  - runner.status 是“这个步骤现在怎样了”的权威结论；deploy.phase 是部署方的阶段快照，
 *    失败后可能停在 deploying（归档滞后），只作为事实展示，不覆盖失败结论。
 *  - #360 计划在后端增加可选的 `message` / `next_action` / `reason_code`。旧后端没有这些字段：
 *    先读可读中文 message / next_action，读不到再按 reason / failure.code 归类成中文建议；
 *    内部英文原文、错误码、reason、pods_message 等统一折叠进「诊断信息」。
 */

const TERMINAL_RUNNER = ['succeeded', 'failed', 'skipped', 'canceled'] as const
const TERMINAL_TASK = ['succeeded', 'failed', 'service_unavailable', 'canceled'] as const
const CJK = /[\u3400-\u9fff]/

interface Outcome {
  tone: Tone
  title: string
  description: string
  next: string | null
}

const TONE_BAR: Record<Tone, string> = {
  ok: 'border-success',
  info: 'border-primary',
  err: 'border-danger',
  warn: 'border-warn',
  muted: 'border-fg-3',
  primary: 'border-primary',
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/** 只有人读中文才当主文案；英文原文/字段片段留给折叠诊断（#366 / #362）。 */
function readable(value: unknown): string | null {
  const value_ = text(value)
  return value_ && CJK.test(value_) ? value_ : null
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function isTerminalRunner(status: string): boolean {
  return (TERMINAL_RUNNER as readonly string[]).includes(status)
}

function elapsedSeconds(runner: RunnerExecution): number | null {
  if (!runner.started_at) return null
  const start = new Date(runner.started_at).getTime()
  if (Number.isNaN(start)) return null
  const end = runner.finished_at ? new Date(runner.finished_at).getTime() : Date.now()
  if (Number.isNaN(end)) return null
  return Math.max(0, Math.round((end - start) / 1000))
}

/** 等待时长：优先用后端给的 waited_seconds；没有时按 queued_at → ready_at/现在 兜底。 */
function waitedSecondsOf(deploy: Deploy | null, active: boolean, runner: RunnerExecution): number | null {
  if (deploy?.waited_seconds != null) return deploy.waited_seconds
  const from = deploy?.queued_at ?? runner.started_at
  if (!from) return null
  const to = deploy?.ready_at ?? (active ? null : runner.finished_at)
  const start = new Date(from).getTime()
  const end = to ? new Date(to).getTime() : Date.now()
  if (Number.isNaN(start) || Number.isNaN(end)) return null
  return Math.max(0, Math.round((end - start) / 1000))
}

/** 已知归类 token → 人读原因。未知 token / 内部英文不进主文案，只进诊断。 */
const REASON_TEXT: Record<string, string> = {
  timeout: '部署等待超时，服务未在时限内就绪，本次测试没有执行。',
  blocked: '部署未能继续推进到就绪状态，本次测试没有执行。',
  genet_call_failed: '部署请求失败，服务没有创建，本次测试没有执行。',
  superseded: '部署被更新的发布替换，没有继续完成。',
  uninstalling: '部署正在被清理，没有就绪。',
  uninstalled: '部署已被清理，没有就绪。',
  endpoint_not_ready: '服务地址已经生成，但服务还没有就绪。',
  endpoint_pending: '服务地址已经生成，但服务还没有就绪。',
  endpoint_blocked: '服务端点被部署方标记为阻塞，没有就绪。',
  release_not_visible: '部署记录暂时不可见，无法确认服务状态。',
}

/** 已知归类 token → 可执行建议；后端给了 next_action 时永远优先用后端的。 */
const NEXT_ACTION: Record<string, string> = {
  timeout: '确认集群资源与部署配置后重新提交；若资源紧张，可调整部署规格或稍后再试。',
  blocked: '查看部署日志确认阻塞原因；修复部署配置或资源后重新提交。',
  genet_call_failed: '查看部署日志中的失败原因；修正部署配置或环境后重新提交。',
  superseded: '重新提交任务以创建新的部署。',
  uninstalling: '等待清理结束后重新提交任务。',
  uninstalled: '重新提交任务以创建新的部署。',
  endpoint_not_ready: '查看部署日志确认 Pod 与模型加载状态；服务就绪后重新提交。',
  endpoint_pending: '查看部署日志确认 Pod 与模型加载状态；服务就绪后重新提交。',
  endpoint_blocked: '查看部署日志确认阻塞原因；修复部署配置或资源后重新提交。',
  release_not_visible: '查看部署日志确认发布记录；持续不可见时联系平台管理员。',
}

const UNINSTALL_META: Record<DeployUninstallState, { label: string; tone: Tone }> = {
  pending: { label: '等待清理', tone: 'muted' },
  running: { label: '清理中', tone: 'info' },
  verified: { label: '已清理干净', tone: 'ok' },
  skipped: { label: '无需清理', tone: 'muted' },
  failed: { label: '清理失败', tone: 'err' },
}

interface FailureContext {
  message: string | null
  nextAction: string | null
  reasonToken: string | null
  rawReason: string | null
  errorCode: string | null
  failure: Failure | null
  detailReason: string | null
}

/** 汇总 #360 新字段（message/next_action/reason_code）与既有 failure/reason 的读取优先级。 */
function failureContextOf(deploy: Deploy | null, snapshot: DeploySnapshot | null, runner: RunnerExecution): FailureContext {
  const failure = deploy?.failure ?? runner.error ?? null
  const failureDetail = recordOf(failure?.detail)
  const runnerDetail = recordOf(runner.error?.detail)
  const errorCode = text(failure?.code) ?? text(runner.error_code) ?? null

  const rawReason =
    text(deploy?.reason) ??
    text(failureDetail?.reason) ??
    text(failureDetail?.reason_code) ??
    text(runnerDetail?.reason) ??
    text(runnerDetail?.reason_code) ??
    null
  const reasonCandidates = [
    text(deploy?.reason_code),
    text(snapshot?.reason_code),
    text(failureDetail?.reason_code),
    text(failureDetail?.reason),
    text(runnerDetail?.reason_code),
    text(runnerDetail?.reason),
    text(deploy?.reason),
    errorCode,
  ]
  let reasonToken: string | null = null
  for (const candidate of reasonCandidates) {
    const key = candidate?.toLowerCase()
    if (key && key in REASON_TEXT) {
      reasonToken = key
      break
    }
  }

  // #360 新增字段优先（后端给的即人读文案）；旧后端的 failure.message 只在是中文时才当主文案。
  const message =
    text(deploy?.message) ??
    text(snapshot?.message) ??
    readable(failure?.message) ??
    readable(failureDetail?.message) ??
    readable(runner.error?.message) ??
    readable(runnerDetail?.message) ??
    null
  const nextAction =
    text(deploy?.next_action) ??
    text(snapshot?.next_action) ??
    text(failure?.next_action) ??
    text(failureDetail?.next_action) ??
    text(runner.error?.next_action) ??
    text(runnerDetail?.next_action) ??
    text(failureDetail?.suggestion) ??
    text(runnerDetail?.suggestion) ??
    null

  return { message, nextAction, reasonToken, rawReason, errorCode, failure, detailReason: text(failureDetail?.reason) }
}

function deployOutcome(
  deploy: Deploy | null,
  snapshot: DeploySnapshot | null,
  runner: RunnerExecution,
  pods: DeployPod[],
  waited: number | null,
): Outcome {
  const ctx = failureContextOf(deploy, snapshot, runner)
  const phase = deploy?.phase ?? null

  if (runner.status === 'succeeded') {
    const phaseSuffix = phase && phase !== 'ready' && phase !== 'blocked' ? `最近记录的部署阶段是「${phaseLabel(phase)}」。` : ''
    return {
      tone: 'ok',
      title: deploy ? '部署完成，服务地址已生成' : '服务接入完成',
      description: deploy
        ? `部署步骤已成功结束，服务地址与模型信息已传给后续步骤。${phaseSuffix}服务能否响应请求，以就绪检查的结果为准。`
        : '服务接入步骤已成功结束，后续测试可以使用该服务。',
      next: '在左侧查看后续步骤的结果；服务输出可在「日志」中查看。',
    }
  }
  if (runner.status === 'canceled') {
    return {
      tone: 'muted',
      title: '部署已取消',
      description: '任务取消后部署步骤已停止，部署资源会在后续清理步骤中处理。',
      next: '需要服务时，请修改配置后重新提交。',
    }
  }
  if (runner.status === 'skipped') {
    return {
      tone: 'muted',
      title: '部署未执行',
      description: '前序步骤失败或任务被取消，部署没有运行。',
      next: '修复前序问题后重新提交任务。',
    }
  }

  const failed = runner.status === 'failed' || phase === 'blocked' || Boolean(deploy?.failure)
  if (failed) {
    const token = ctx.reasonToken
    // D-47 把 Genet 失败也折叠进 phase=blocked；DEPLOY_FAILED / genet_call_failed 应读作“部署失败”，不是“被阻塞”。
    const explicitFailed = ctx.errorCode === 'DEPLOY_FAILED' || token === 'genet_call_failed'
    const blocked =
      !explicitFailed && (
        token === 'timeout' || token === 'blocked' || token === 'endpoint_not_ready' || token === 'endpoint_pending' ||
        token === 'endpoint_blocked' || token === 'release_not_visible' || ctx.errorCode === 'DEPLOY_BLOCKED' || phase === 'blocked'
      )
    const timedOut = token === 'timeout' || ctx.errorCode === 'RUNNER_TIMEOUT'
    const title = timedOut ? '部署等待超时，服务未就绪' : blocked ? '部署未就绪，服务暂时不可用' : '服务部署失败'
    const fallback =
      (token && REASON_TEXT[token]) ??
      (ctx.errorCode === 'DEPLOY_FAILED' ? '部署请求失败，服务没有创建，本次测试没有执行。' : '部署步骤没有成功结束，服务未就绪，本次测试没有执行。')
    return {
      tone: 'err',
      title,
      description: ctx.message ?? fallback,
      next:
        ctx.nextAction ??
        (token && NEXT_ACTION[token]) ??
        (timedOut ? NEXT_ACTION.timeout! : '查看部署日志中的失败原因；修正部署配置后重新提交。'),
    }
  }

  // 还在进行：用 phase / queue 水位 / pods 事实归并成统一等待阶段（#373）；
  // runner.status 可能是 pending/queued/preparing/running。
  const wait = describeDeployWait(deploy, pods, waited)
  if (wait) return { tone: wait.tone, title: wait.title, description: wait.description, next: wait.next }
  const base = { next: '可先查看部署日志了解进度；无需重复提交。' }
  switch (phase) {
    case 'queued':
      return { tone: 'info', title: '部署排队中', description: '正在等待集群资源调度，服务尚未开始创建。', ...base }
    case 'accepted':
      return { tone: 'info', title: '部署申请已受理，等待创建服务', description: '部署方已经受理，正在创建服务并等待 Pod 就绪。', ...base }
    case 'deploying':
      return { tone: 'info', title: '服务正在部署', description: '服务正在启动，Pod 和模型就绪后本页会自动更新。', ...base }
    case 'ready':
      return { tone: 'info', title: '服务地址已生成，正在完成部署收尾', description: '服务地址已经生成，部署步骤正在结束，本页会自动更新。', ...base }
    default:
      return { tone: 'info', title: '等待部署开始', description: '部署步骤还没有上报阶段，稍后会自动更新。', ...base }
  }
}

function cleanOutcome(deploy: Deploy | null, snapshot: DeploySnapshot | null, runner: RunnerExecution): Outcome {
  const ctx = failureContextOf(deploy, snapshot, runner)
  const uninstall = deploy?.uninstall ?? null
  const cleanupErrors = uninstall?.cleanup_errors ?? []

  const failed = uninstall?.state === 'failed' || runner.status === 'failed'
  if (failed) {
    return {
      tone: 'err',
      title: '服务清理失败',
      description:
        ctx.message ??
        readable(cleanupErrors[0]) ??
        '清理步骤未能完成，部署资源可能仍有残留。',
      next: ctx.nextAction ?? '重新提交任务或联系平台管理员继续清理；具体错误可在诊断信息中查看。',
    }
  }
  if (runner.status === 'succeeded' || uninstall?.state === 'verified') {
    return {
      tone: 'ok',
      title: uninstall?.state === 'verified' ? '服务清理完成，资源已释放' : '服务清理步骤已完成',
      description: uninstall?.state === 'verified' ? '清理结果已确认：部署资源已释放。' : '清理步骤已成功结束，部署资源不再被本任务占用。',
      next: '无需进一步操作；测试结果和日志仍保留在本页。',
    }
  }
  if (runner.status === 'canceled') {
    return {
      tone: 'muted',
      title: '服务清理已取消',
      description: '清理没有完成，部署资源可能仍有残留。',
      next: '如需释放资源，请重新提交任务或联系平台管理员处理。',
    }
  }
  if (runner.status === 'skipped') {
    return {
      tone: 'muted',
      title: '服务清理未执行',
      description: '前序步骤没有走到清理，或任务在清理前已经结束。',
      next: '如确认仍有部署资源，请联系平台管理员处理。',
    }
  }
  return {
    tone: 'info',
    title: uninstall?.state === 'pending' ? '等待清理服务' : '正在清理服务',
    description: '正在释放部署资源，完成后本页会自动更新。',
    next: '可先查看清理日志了解进度。',
  }
}

function phaseLabel(phase: string): string {
  switch (phase) {
    case 'queued': return '排队中'
    case 'accepted': return '已受理'
    case 'deploying': return '部署中'
    case 'ready': return '就绪'
    case 'blocked': return '被阻塞'
    default: return phase
  }
}

function podsEmptyMessage(
  deploy: Deploy | null,
  runner: RunnerExecution,
  phase: string | null,
  wait: ReturnType<typeof describeDeployWait>,
): string {
  if (!deploy) return '该步骤没有集群 Pod 信息。'
  if (runner.status === 'skipped') return '部署没有执行，因此没有 Pod。'
  if (runner.status === 'canceled') return '部署已取消，没有可用的 Pod 状态。'
  if (wait && wait.pods.length === 0) {
    if (wait.kind === 'queue') {
      return wait.stage === 'pending' ? 'Pod 尚未创建：部署正在等待入队。' : 'Pod 尚未创建：正在队列等待调度。'
    }
    if (wait.kind === 'requested') return 'Pod 尚未创建：已提交部署申请，等待 Genet 创建资源。'
    if (wait.kind === 'finalizing' && deploy.pod_count !== 0) return '部署已就绪，当前快照里还没有 Pod 明细。'
  }
  if (phase === 'queued') return '部署排队中，Pod 尚未创建。'
  if (phase === 'accepted' || phase === 'deploying') return 'Pod 尚未创建或还没有上报状态。'
  if (deploy.pod_count === 0) return runner.status === 'failed' || phase === 'blocked'
    ? '这次部署没有创建集群 Pod。'
    : '本次部署不创建集群 Pod，无需查看 Pod 状态。'
  if (phase === 'ready') return '部署已就绪，但当前快照里还没有 Pod 明细。'
  if (phase === 'blocked' || runner.status === 'failed') return '部署没有就绪，没有可用的 Pod 状态记录。'
  return '暂无 Pod 状态记录。'
}

export interface DeploySummaryProps {
  task: TaskDetail
  runner: RunnerExecution
  /** 事件版本：变化时重拉部署快照（SSE 推送 / task 详情刷新都会带上）。 */
  version?: number
  /** 切到当前步骤的「日志」页签（下一步动作）。 */
  onViewLogs?: () => void
}

export function DeploySummary({ task, runner, version = 0, onViewLogs }: DeploySummaryProps) {
  const snapshot = useAsync(() => api.getTaskDeploy(task.id), [task.id, runner.attempt_no, version])
  const active = !isTerminalRunner(runner.status) && !(TERMINAL_TASK as readonly string[]).includes(task.status)
  // 运行中每 5s 刷新一次快照：没有新事件时，等待时长与 phase 也会更新。
  useInterval(() => snapshot.reload(), active ? 5000 : null)

  const data = snapshot.data
  const deploy = data?.deploy ?? task.deploy ?? null
  const pods = useMemo<DeployPod[]>(() => data?.pods ?? [], [data])
  const endpoint = deploy?.endpoint ?? task.endpoint ?? null
  const elapsed = elapsedSeconds(runner)
  const waited = waitedSecondsOf(deploy, active, runner)
  /** #373：等待阶段（Pod 行状态 / 空态文案与结论共用同一套事实映射）。 */
  const wait = useMemo(
    () => (runner.role === 'deploy' ? describeDeployWait(deploy, pods, waited) : null),
    [runner.role, deploy, pods, waited],
  )
  const waitUpdatedAt = useWaitUpdatedAt(snapshot.data)
  /** 只有步骤仍在进行、且失败结论尚未成立时才用等待卡；blocked/failed 仍走失败摘要。 */
  const showWaitCard =
    runner.role === 'deploy' && wait != null && !isTerminalRunner(runner.status) &&
    !deploy?.failure && deploy?.phase !== 'blocked'
  const outcome = runner.role === 'clean'
    ? cleanOutcome(deploy, data ?? null, runner)
    : deployOutcome(deploy, data ?? null, runner, pods, waited)

  const release = text(deploy?.release_name)
  const namespace = text(deploy?.namespace)
  const modelName = text(endpoint?.model_name) ?? text(deploy?.served_model_name) ?? text(data?.served_model_name)
  const modelPath = text(endpoint?.model_path) || text(deploy?.model_path) || text(data?.model_path)
  const uninstall = deploy?.uninstall ?? null
  const uninstallMeta = uninstall ? UNINSTALL_META[uninstall.state] : null
  const cleanupErrors = uninstall?.cleanup_errors ?? []
  const readyPods = pods.filter((pod) => pod.ready).length
  const phase = deploy?.phase ?? null
  const statusIsStale = runner.role === 'deploy' && isTerminalRunner(runner.status) &&
    runner.status !== 'succeeded' && ['queued', 'accepted', 'deploying'].includes(phase ?? '')

  const failure = deploy?.failure ?? runner.error ?? null
  const failureDetail = recordOf(failure?.detail)
  const diagRows = useMemo(() => {
    const rows: Array<{ label: string; value: string }> = []
    const seen = new Set<string>()
    const add = (label: string, value: unknown) => {
      const v = text(value)
      if (!v) return
      const key = `${label}\u0000${v}`
      if (seen.has(key)) return
      seen.add(key)
      rows.push({ label, value: v })
    }
    add('步骤错误码', failure?.code ?? runner.error_code)
    add('步骤错误信息', failure?.message)
    add('失败归类', failureDetail?.reason ?? failureDetail?.reason_code)
    add('部署阶段', deploy?.phase)
    add('队列阶段原文', deploy?.queue?.phase)
    add('队列名称', deploy?.queue ? (deploy.queue.name ?? '暂未获取') : undefined)
    add('部署状态原文', deploy?.genet_status)
    add('原因原文', deploy?.reason)
    add('原因代码', deploy?.reason_code)
    add('失败明细', deploy?.failure?.message)
    if (runner.exit_code != null && runner.exit_code !== 0) add('退出码', String(runner.exit_code))
    if (cleanupErrors.length > 0) add('清理错误', cleanupErrors.join('\n'))
    add('Pod 快照说明', data?.pods_message)
    return rows
  }, [
    cleanupErrors,
    data?.pods_message,
    deploy?.failure?.message,
    deploy?.genet_status,
    deploy?.phase,
    deploy?.queue?.name,
    deploy?.queue?.phase,
    deploy?.reason,
    deploy?.reason_code,
    failure?.code,
    failure?.message,
    failureDetail?.reason,
    failureDetail?.reason_code,
    runner.error_code,
    runner.exit_code,
  ])

  if (snapshot.loading && !data && !deploy) return <LoadingBlock label="加载部署摘要…" />

  return (
    <div data-testid="deploy-summary" data-role={runner.role} className="flex flex-col gap-5">
      {snapshot.error ? <ErrorState error={snapshot.error} onRetry={snapshot.reload} compact /> : null}

      {showWaitCard && wait ? (
        <div className="flex flex-col gap-2" data-testid="deploy-summary-conclusion">
          <DeployWaitCard
            wait={wait}
            variant="full"
            updatedAt={waitUpdatedAt}
            polling={active}
            showPods={false}
            testId="deploy-summary-wait"
            titleTestId="deploy-summary-title"
            nextTestId="deploy-summary-next"
          />
          {onViewLogs ? (
            <div>
              <Button size="sm" variant="secondary" data-testid="deploy-summary-view-logs" onClick={onViewLogs}>
                查看部署日志
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className={cn('border-l-[3px] pl-3', TONE_BAR[outcome.tone])} data-testid="deploy-summary-conclusion">
          <p className="mb-1 text-2xs text-fg-3" data-testid="deploy-summary-eyebrow">
            {runner.role === 'clean' ? '清理摘要' : '部署摘要'}
          </p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <h3 className="text-base font-semibold" data-testid="deploy-summary-title">{outcome.title}</h3>
            <RunnerStatusBadge status={runner.status} />
            {deploy && uninstallMeta ? <Badge tone={uninstallMeta.tone}>{uninstallMeta.label}</Badge> : null}
          </div>
          <p className="mt-1 max-w-3xl text-xs leading-[18px] text-fg-2" data-testid="deploy-summary-message">{outcome.description}</p>
          {outcome.next ? (
            <p className="mt-1 max-w-3xl text-xs leading-[18px] text-fg-2" data-testid="deploy-summary-next">
              <span className="font-medium text-fg">下一步：</span>{outcome.next}
            </p>
          ) : null}
          {onViewLogs ? (
            <div className="mt-2">
              <Button size="sm" variant="secondary" data-testid="deploy-summary-view-logs" onClick={onViewLogs}>
                {runner.role === 'clean' ? '查看清理日志' : '查看部署日志'}
              </Button>
            </div>
          ) : null}
        </div>
      )}

      <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2 xl:grid-cols-3" aria-label={runner.role === 'clean' ? '清理摘要' : '部署摘要'}>
        <KV label={runner.role === 'clean' ? '清理状态' : '部署阶段'}>
          <span data-testid="deploy-summary-status" className="inline-flex flex-wrap items-center gap-2">
            {runner.role === 'clean'
              ? uninstallMeta
                ? <Badge tone={uninstallMeta.tone}>{uninstallMeta.label}</Badge>
                : <RunnerStatusBadge status={runner.status} />
              : <DeployStateBadge state={deploy?.phase} />}
            {statusIsStale ? <span className="text-2xs text-fg-3">结束前的最后记录</span> : null}
          </span>
        </KV>
        <KV label="Release">
          <span data-testid="deploy-summary-release" className="break-all font-mono text-xs">
            {release ?? '—'}
          </span>
          {namespace ? <span className="ml-2 text-2xs text-fg-3">命名空间 {namespace}</span> : null}
        </KV>
        <KV label="服务地址">
          <span data-testid="deploy-summary-endpoint" className="break-all font-mono text-xs">{endpoint?.url ?? '—'}</span>
        </KV>
        <KV label="模型名称">
          <span data-testid="deploy-summary-model-name" className="break-all text-xs">{modelName ?? '—'}</span>
        </KV>
        <KV label="模型路径">
          <span data-testid="deploy-summary-model-path" className="break-all font-mono text-xs">{modelPath ?? '—'}</span>
        </KV>
        <KV label="耗时">
          <span data-testid="deploy-summary-duration" className="tabular-nums">
            {elapsed == null ? '—' : active ? `已运行 ${formatDuration(elapsed)}` : formatDuration(elapsed)}
          </span>
        </KV>
        <KV label="已等待">
          <span data-testid="deploy-summary-waited" className="tabular-nums">{waited == null ? '—' : formatDuration(waited)}</span>
        </KV>
      </dl>

      {runner.role === 'deploy' ? (
        <section data-testid="deploy-summary-pods" className="flex flex-col gap-2">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <h4 className="text-sm font-medium">服务 Pod</h4>
            {pods.length > 0 ? (
              <span className="text-xs text-fg-3" data-testid="deploy-summary-pods-count">
                {readyPods}/{pods.length} 个已就绪
              </span>
            ) : null}
          </div>
          {pods.length > 0 ? (
            <TableWrap>
              <Table>
                <THead>
                  <TR className="hover:bg-transparent">
                    <TH>Pod</TH><TH>角色</TH><TH>状态</TH><TH>重启</TH><TH>节点</TH>
                  </TR>
                </THead>
                <TBody>
                  {pods.map((pod) => (
                    <TR key={pod.name} data-testid="deploy-summary-pod-row">
                      <TD className="break-all font-mono text-xs">{pod.name}</TD>
                      <TD>{pod.role ?? '—'}</TD>
                      <TD>{wait?.pods.find((item) => item.name === pod.name)?.stateLabel ?? (pod.ready ? '已就绪' : '未就绪')}</TD>
                      <TD>
                        <span data-tone={(pod.restarts ?? 0) > 0 ? 'warn' : undefined}>
                          {pod.restarts ?? 0}{(pod.restarts ?? 0) > 0 ? ' 次' : ''}
                        </span>
                      </TD>
                      <TD>{pod.node || '—'}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </TableWrap>
          ) : (
            <p className="text-xs text-fg-3" data-testid="deploy-summary-pods-empty">
              {podsEmptyMessage(deploy, runner, phase, wait)}
            </p>
          )}
        </section>
      ) : null}

      {runner.role === 'clean' && cleanupErrors.length > 0 && outcome.tone === 'err' ? (
        <p className="text-xs leading-[18px] text-fg-2" data-testid="deploy-summary-cleanup-hint">
          清理错误原文已折叠到诊断信息，展开即可查看。
        </p>
      ) : null}

      {diagRows.length > 0 ? (
        <details data-testid="deploy-summary-diagnostics">
          <summary className="flex min-h-8 w-fit cursor-pointer items-center text-xs text-fg-3 hover:text-fg-2">
            查看诊断信息
          </summary>
          <dl className="mt-1 flex max-w-4xl flex-col gap-1.5 border-t border-line-soft pt-2">
            {diagRows.map((row) => (
              <div key={`${row.label}-${row.value}`} className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:gap-3">
                <dt className="w-28 shrink-0 text-2xs text-fg-3">{row.label}</dt>
                <dd className="min-w-0 break-all whitespace-pre-wrap font-mono text-2xs leading-[18px] text-fg-3">{row.value}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}

      {runner.role === 'deploy' && runner.exports_ref ? (
        <p className="text-2xs text-fg-3">
          供后续步骤使用的导出文件（exports.env）保留在「文件」中，机器读取的变量不在这里展开。
        </p>
      ) : null}
    </div>
  )
}
