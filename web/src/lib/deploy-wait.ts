import type { Deploy, DeployPod, DeployQueue } from '@/api/types'
import type { Tone } from '@/lib/status'
import { formatDuration } from '@/lib/utils'

/**
 * #373：把 `deploy-state.json` 的 `phase` / `queue{pending,inqueue,running}` / `waited_seconds`
 * 与 `pods[].node/ready/restarts` 归并成**统一可读的等待阶段**。
 *
 * 设计约束：
 *  - 只用平台已有的事实（`GET /tasks/{id}/deploy` 的 deploy + pods）；队列名不在 deploy-state 里，
 *    因此不展示/不编造队列名与位次（D-46：只有水位计数）；
 *  - 英文原文（PodGroup reason / queue.phase / phase / 计数键名）只进 `diagnostics` 折叠区，
 *    主文案一律中文；没有可读原因时明确说"暂未拿到"，不猜原因；
 *  - Pod 节点为空且尚未就绪时才算"尚未调度"，并且只在部署还在创建/排队阶段下判断，
 *    避免旧快照缺 node 时把已调度的 Pod 误报成未调度；
 *  - 不把"尚未调度"说成"采集器没解析到 / 容器没有输出"。
 */

const CJK = /[\u3400-\u9fff]/

export type DeployWaitKind = 'requested' | 'queue' | 'unscheduled' | 'starting' | 'pods-ready' | 'finalizing'

export interface DeployWaitQueue {
  /** 可读的队列阶段（未知/英文未识别时为空） */
  phaseLabel: string | null
  pending: number | null
  inqueue: number | null
  running: number | null
}

export interface DeployWaitPod {
  name: string
  role: string | null
  node: string | null
  ready: boolean
  restarts: number
  /** 已就绪 | 已调度，尚未就绪 | 尚未调度 | 尚未就绪，节点尚未上报 */
  stateLabel: string
}

export interface DeployWaitDiagnostic {
  label: string
  value: string
}

export interface DeployWaitView {
  kind: DeployWaitKind
  tone: Tone
  title: string
  description: string
  next: string
  waitedSeconds: number | null
  queue: DeployWaitQueue | null
  pods: DeployWaitPod[]
  diagnostics: DeployWaitDiagnostic[]
}

const QUEUE_PHASE_LABEL: Record<string, string> = {
  pending: '待调度',
  inqueue: '排队中',
  running: '运行中',
  completed: '已完成',
}

function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function queueViewOf(queue: DeployQueue | null | undefined): DeployWaitQueue | null {
  if (!queue) return null
  const raw = typeof queue.phase === 'string' ? queue.phase.trim() : ''
  return {
    phaseLabel: raw ? (QUEUE_PHASE_LABEL[raw.toLowerCase()] ?? null) : null,
    pending: numberOf(queue.pending),
    inqueue: numberOf(queue.inqueue),
    running: numberOf(queue.running),
  }
}

/** 队列水位的可读计数（例如「待调度 6 · 排队中 6 · 运行中 0」）；没有计数返回 null。 */
export function deployQueueCountText(queue: DeployWaitQueue | null | undefined): string | null {
  if (!queue) return null
  const parts: string[] = []
  if (queue.pending != null) parts.push(`待调度 ${queue.pending}`)
  if (queue.inqueue != null) parts.push(`排队中 ${queue.inqueue}`)
  if (queue.running != null) parts.push(`运行中 ${queue.running}`)
  return parts.length > 0 ? parts.join(' · ') : null
}

function readableReasonOf(reason: string): string | null {
  if (!CJK.test(reason)) return null
  return reason.replace(/[。；;]+$/, '')
}

function buildDiagnostics(deploy: Deploy, waited: number | null): DeployWaitDiagnostic[] {
  const rows: DeployWaitDiagnostic[] = []
  const rawQueuePhase = typeof deploy.queue?.phase === 'string' ? deploy.queue.phase.trim() : ''
  if (rawQueuePhase) rows.push({ label: '队列阶段原文', value: rawQueuePhase })
  if (deploy.queue) rows.push({ label: '队列名称', value: '暂未获取' })
  const reason = typeof deploy.reason === 'string' ? deploy.reason.trim() : ''
  if (reason) rows.push({ label: '调度原因原文', value: reason })
  if (waited != null) rows.push({ label: '等待秒数', value: String(waited) })
  return rows
}

/**
 * 归并等待阶段。`deploy` 为 null（外接模式）或 phase=blocked（失败结论由调用方给出）返回 null。
 * `waitedSeconds` 可由调用方传入带兜底的已等待时长；缺省取 `deploy.waited_seconds`。
 */
export function describeDeployWait(
  deploy: Deploy | null | undefined,
  pods: readonly DeployPod[] | null | undefined,
  waitedSeconds?: number | null,
): DeployWaitView | null {
  if (!deploy) return null
  const phase = deploy.phase ?? null
  if (phase === 'blocked') return null

  const podList = (pods ?? []).filter((pod) => typeof pod?.name === 'string' && pod.name.length > 0)
  const queue = queueViewOf(deploy.queue)
  const rawQueuePhase = typeof deploy.queue?.phase === 'string' ? deploy.queue.phase.trim() : ''
  const queuePhase = rawQueuePhase.toLowerCase()
  const queueWaiting = queuePhase === 'pending' || queuePhase === 'inqueue'
  const queueRunning = queuePhase === 'running'
  const waited = waitedSeconds !== undefined ? waitedSeconds : numberOf(deploy.waited_seconds)
  const waitedText = waited != null ? `已等待 ${formatDuration(waited)}。` : ''
  const reason = typeof deploy.reason === 'string' ? deploy.reason.trim() : ''
  const readableReason = readableReasonOf(reason)
  const unknownReasonText = '暂未拿到可读的调度原因，稍后会自动更新。'
  const reasonText = readableReason ? `调度原因：${readableReason}。` : unknownReasonText
  const queueCounts = deployQueueCountText(queue)
  const queueText = queueCounts ? `队列水位：${queueCounts}。` : ''
  const queuePhaseText = queue?.phaseLabel ? `队列阶段：${queue.phaseLabel}。` : ''
  const awaitingSchedule = phase === 'queued' || phase === 'accepted' || queueWaiting

  const podViews: DeployWaitPod[] = podList.map((pod) => {
    const node = typeof pod.node === 'string' && pod.node.trim() ? pod.node.trim() : null
    const ready = Boolean(pod.ready)
    let stateLabel: string
    if (ready) stateLabel = '已就绪'
    else if (node) stateLabel = '已调度，尚未就绪'
    else if (awaitingSchedule) stateLabel = '尚未调度'
    else stateLabel = '尚未就绪，节点尚未上报'
    return {
      name: pod.name,
      role: pod.role ?? null,
      node,
      ready,
      restarts: pod.restarts ?? 0,
      stateLabel,
    }
  })

  const podText = podViews
    .map((pod) => {
      const nodeText = pod.node
        ? `节点 ${pod.node}`
        : pod.stateLabel === '尚未调度'
          ? '节点未分配'
          : '节点未上报'
      const restartText = pod.restarts > 0 ? `，已重启 ${pod.restarts} 次` : ''
      return `${pod.name}（${nodeText}，${pod.stateLabel}${restartText}）`
    })
    .join('；')
  const podStateText = podViews.length > 0 ? `Pod 状态：${podText}。` : ''
  const notReady = podViews.filter((pod) => !pod.ready)
  const allReady = podViews.length > 0 && notReady.length === 0
  const anyScheduled = podViews.some((pod) => pod.node !== null)

  const base = {
    tone: 'info' as Tone,
    waitedSeconds: waited,
    queue,
    pods: podViews,
    diagnostics: buildDiagnostics(deploy, waited),
  }
  const make = (
    kind: DeployWaitKind,
    title: string,
    description: string,
    next: string,
  ): DeployWaitView => ({ ...base, kind, title, description, next })

  if (phase === 'ready') {
    return make(
      'finalizing',
      '服务已就绪，正在完成部署收尾',
      `服务地址已经生成，部署步骤正在结束，本页会自动更新。${waitedText}${podStateText}`,
      '无需重复提交，可直接查看部署日志或等待后续步骤开始。',
    )
  }

  if (podViews.length > 0) {
    if (allReady) {
      return make(
        'pods-ready',
        'Pod 已就绪，等待服务可用',
        `${waitedText}共 ${podViews.length} 个 Pod，均已就绪，正在等待服务地址与就绪检查完成。${podStateText}`,
        '无需重复提交；服务就绪后会自动进入后续步骤。',
      )
    }
    if (anyScheduled) {
      const title = notReady.some((pod) => pod.node === null)
        ? '部分 Pod 已调度，服务正在启动'
        : 'Pod 已调度，服务正在启动'
      return make(
        'starting',
        title,
        `${waitedText}共 ${podViews.length} 个 Pod，其中 ${podViews.length - notReady.length} 个已就绪、${notReady.length} 个尚未就绪。` +
          `可能正在拉取镜像、启动容器或加载模型，当前快照没有细分到具体一步。${queueText}${queuePhaseText}${podStateText}`,
        '无需重复提交；Pod 就绪后本页会自动更新，可查看服务 Pod 日志了解输出。',
      )
    }
    const queuedTitle = queue && (queueWaiting || queueRunning) ? 'Pod 已创建，正在队列等待调度' : 'Pod 已创建，等待调度'
    return make(
      'unscheduled',
      queuedTitle,
      `${waitedText}已创建 ${podViews.length} 个 Pod，尚未被调度到节点。${queueText}${queuePhaseText}${reasonText}${podStateText}`,
      '无需重复提交；Pod 被调度并开始输出后，服务 Pod 日志会自动出现。',
    )
  }

  // 还没有 Pod：先看平台是否拿到队列水位；有水位说明 Genet 已进入排队。
  if (queue && queueWaiting) {
    return make(
      'queue',
      '正在队列等待调度',
      `${waitedText}${queueText}${queuePhaseText}${reasonText}调度完成后 Pod 的创建与启动进度会自动显示。`,
      '无需重复提交，等待调度期间可以先查看 Runner 日志了解进度。',
    )
  }
  if (queue && queueRunning) {
    return make(
      'requested',
      '部署正在启动，等待 Pod 状态上报',
      `${waitedText}${queueText}${queuePhaseText}Pod 创建后会自动显示。`,
      '无需重复提交，Pod 出现后本页会自动更新。',
    )
  }
  if (phase === 'accepted') {
    return make(
      'requested',
      '部署申请已受理，等待 Genet 创建资源',
      `Genet 已受理部署申请，正在创建服务资源。${waitedText}暂未拿到队列水位与调度原因，收到后会自动更新。`,
      '无需重复提交，Pod 创建后本页会自动更新。',
    )
  }
  if (phase === 'deploying') {
    return make(
      'requested',
      '部署已进入启动阶段，等待 Pod 状态上报',
      `服务正在启动，Pod 清单出现后本页会自动更新。${waitedText}`,
      '无需重复提交，可以查看 Runner 日志了解进度。',
    )
  }
  return make(
    'requested',
    '已提交部署申请，等待 Genet 创建资源',
    `部署申请已提交，当前还在等待 Genet 创建资源。${waitedText}暂未拿到队列水位与调度原因，收到后会自动更新。`,
    '无需重复提交，等待期间可以先查看 Runner 日志了解进度。',
  )
}
