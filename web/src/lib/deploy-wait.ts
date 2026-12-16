import type { Deploy, DeployPod, DeployQueue } from '@/api/types'
import type { Tone } from '@/lib/status'
import { formatDuration } from '@/lib/utils'

/**
 * #373：把 `deploy-state.json` 的 `phase` / `queue{pending,inqueue,running}` / `waited_seconds`
 * 与 `pods[].node/ready/restarts` 归并成**统一可读的等待阶段**。
 *
 * 设计约束：
 *  - 只用平台已有的事实（`GET /tasks/{id}/deploy` 的 deploy + pods）。旧后端只有水位计数；
 *    新后端的 `queue` 可选带上真实队列名、池类型、status、位次、队列等待、阻塞原因与 conditions，
 *    有真实值就展示，缺失一律不编造（`position>0` 才显示「第 N 位」）；
 *  - 英文原文（PodGroup reason / queue.phase / phase）不再只藏在折叠区：主区显示可读中文（有的话），
 *    否则原样显示「调度器原文（未翻译）」；没有原因时明确说"暂未拿到"，不猜原因；
 *  - 队列阶段术语对齐 Genet：pending=待入队、inqueue=排队中、running=运行中、completed=已完成；
 *  - Pod 节点为空且尚未就绪时才算"尚未调度"，并且只在部署还在创建/排队阶段下判断，
 *    避免旧快照缺 node 时把已调度的 Pod 误报成未调度；
 *  - 不把"尚未调度"说成"采集器没解析到 / 容器没有输出"。
 */

const CJK = /[\u3400-\u9fff]/

export type DeployWaitKind = 'requested' | 'queue' | 'unscheduled' | 'starting' | 'pods-ready' | 'finalizing'

/** 结构化等待阶段。`blocked` 不会由 describeDeployWait 返回（失败结论由调用方负责）。 */
export type DeployWaitStage =
  | 'requested'
  | 'pending'
  | 'inqueue'
  | 'running'
  | 'scheduled'
  | 'starting'
  | 'image-pull'
  | 'container-start'
  | 'not-ready'
  | 'pod-pending'
  | 'pods-ready'
  | 'ready'
  | 'blocked'
  | 'unknown'

/** 顶部徽标的语义语气：等待 / 启动 / 运行或就绪 / 阻塞。 */
export type DeployWaitStatus = 'waiting' | 'starting' | 'running' | 'ready' | 'blocked'

/** 本任务队列状态的归一值（来自新 queue.status，旧后端回退到 queue.phase）。 */
export type DeployWaitQueueStatus = 'queued' | 'pending' | 'blocked' | 'running' | 'completed' | 'unknown'

export interface DeployWaitCondition {
  type: string
  status: string | null
  reason: string | null
  message: string | null
}

/** 步骤条里的六个阶段；`currentStep` 表示当前有事实依据的阶段，其余不冒充已完成。 */
export type DeployWaitStepKey = 'submitted' | 'pending' | 'inqueue' | 'scheduled' | 'starting' | 'ready'

export interface DeployWaitStep {
  key: DeployWaitStepKey
  label: string
  /** current=当前阶段；reached=有事实依据已经历；unknown=仅流程顺序，未确认 */
  state: 'current' | 'reached' | 'unknown'
}

export interface DeployWaitQueue {
  /** 可读的队列阶段（未知/英文未识别时为空） */
  phaseLabel: string | null
  /** 队列阶段原文（例如 `Pending` / `Inqueue`），只用于诊断 */
  phaseRaw: string | null
  pending: number | null
  inqueue: number | null
  running: number | null
  /** 三个计数里至少拿到一个；缺省字段保持 null，由界面显示 — */
  countsAvailable: boolean
  /** 真实队列名（新字段；缺失为 null） */
  name: string | null
  poolType: string | null
  poolLabel: string | null
  /** 本任务队列状态：优先取新 `status`，缺失时回退旧 `phase` */
  status: DeployWaitQueueStatus | null
  statusLabel: string | null
  /** 状态来自新 `status` 字段还是旧 `phase`（旧后端界面要明确"队列状态暂未获取"） */
  statusFrom: 'status' | 'phase' | null
  /** 真实位次，仅 >0 时保留；缺失 / null 一律为 null（绝不伪造「第 N 位」） */
  position: number | null
  waitingSeconds: number | null
  totalQueued: number | null
  blockReason: string | null
  podGroupName: string | null
  conditions: DeployWaitCondition[]
  observedAt: string | null
  source: string | null
  /** 是否包含新结构化字段（名称 / 池类型 / status / 位次 / 队列等待 / 总排队 / 阻塞原因 / conditions 等） */
  structured: boolean
}

/**
 * Pod 级细阶段（#373）。`image-pull` 覆盖拉镜像与容器创建准备（K8s 的
 * ContainerCreating 同时可能在做这两件事，不能断言只拉了镜像）；`container-start`
 * 覆盖 CreateContainerError / StartError / 初始化等容器启动阶段；`not-ready` 表示
 * 容器已运行但服务尚未就绪（可能正在加载模型或等待就绪检查，不能断言具体哪一步）。
 * `pending` = 已调度但 Pod phase=Pending 且没有更具体的等待原因；`scheduled` / `unscheduled`
 * / `unknown` 是旧快照缺 phase / waiting 原因时的粗粒度兜底。
 */
export type DeployWaitPodState =
  | 'ready'
  | 'image-pull'
  | 'container-start'
  | 'not-ready'
  | 'pending'
  | 'scheduled'
  | 'unscheduled'
  | 'unknown'

export interface DeployWaitPodContainer {
  name: string
  state: string | null
  ready: boolean
  waitingReason: string | null
  waitingMessage: string | null
}

export interface DeployWaitPod {
  name: string
  role: string | null
  node: string | null
  ready: boolean
  restarts: number
  /** K8s Pod phase 原值（采集器活集群快照或 runner deploy-state；旧快照为 null） */
  phase: string | null
  /** 当前 waiting 容器的原因原文（没有为 null） */
  waitingReason: string | null
  /** 当前 waiting 容器的详情原文（没有为 null） */
  waitingMessage: string | null
  /** 容器级事实（旧快照为空数组） */
  containers: DeployWaitPodContainer[]
  /** 是否明确是失败/退避类等待（ImagePullBackOff / CreateContainerError / StartError…） */
  problem: boolean
  /** 已就绪 | 已调度，尚未就绪 | 尚未调度 | 尚未就绪，节点尚未上报 */
  stateLabel: string
  state: DeployWaitPodState
}

export interface DeployWaitPodSummary {
  total: number
  ready: number
  /** 已调度但尚未就绪的总数（粗粒度，包含下面的细阶段） */
  scheduled: number
  unscheduled: number
  unknown: number
  /** 细阶段计数（均为 scheduled 的子集，便于摘要里显示「其中」） */
  imagePull: number
  containerStart: number
  notReady: number
  pending: number
}

export interface DeployWaitDiagnostic {
  label: string
  value: string
}

export interface DeployWaitView {
  kind: DeployWaitKind
  stage: DeployWaitStage
  status: DeployWaitStatus
  /** 顶部徽标的短文字：待入队 / 排队中 / 启动中 / 即将就绪 / 已就绪… */
  statusLabel: string
  tone: Tone
  title: string
  /** 旧版长句（DeployLogsPanel / tooltip 仍在使用）；卡片本身用结构化字段，不重复渲染它 */
  description: string
  next: string
  waitedSeconds: number | null
  queue: DeployWaitQueue | null
  /** 是否在调度队列里排队：true=排队中；false=已知不在排队；null=暂未获取 */
  inQueue: boolean | null
  currentStep: DeployWaitStepKey | null
  steps: DeployWaitStep[]
  pods: DeployWaitPod[]
  podSummary: DeployWaitPodSummary
  /** 可读中文原因（原文含中文时有值） */
  readableReason: string | null
  /** 原因原文：中文、英文、数字都原样保留，不再只藏进折叠区 */
  rawReason: string | null
  diagnostics: DeployWaitDiagnostic[]
}

const QUEUE_PHASE_LABEL: Record<string, string> = {
  pending: '待入队',
  inqueue: '排队中',
  running: '运行中',
  completed: '已完成',
}

/** 新 `queue.status` 的可读状态（兼容旧 phase 值：Pending / Inqueue / Running / Completed）。 */
const QUEUE_STATUS_LABEL: Record<string, string> = {
  queued: '排队中',
  pending: '待入队',
  inqueue: '排队中',
  blocked: '已阻塞',
  running: '运行中',
  completed: '已完成',
  done: '已完成',
  succeeded: '已完成',
  failed: '已阻塞',
}

const QUEUE_STATUS_CANON: Record<string, DeployWaitQueueStatus> = {
  queued: 'queued',
  pending: 'pending',
  inqueue: 'queued',
  blocked: 'blocked',
  running: 'running',
  completed: 'completed',
  done: 'completed',
  succeeded: 'completed',
  failed: 'blocked',
}

const POOL_LABEL: Record<string, string> = {
  exclusive: '独占池',
  shared: '共享池',
  baremetal: '裸金属池',
}

const STEP_LABELS: Record<DeployWaitStepKey, string> = {
  submitted: '已提交',
  pending: '待入队',
  inqueue: '排队中',
  scheduled: '已调度',
  starting: '启动中',
  ready: '就绪',
}

const STEP_ORDER: DeployWaitStepKey[] = ['submitted', 'pending', 'inqueue', 'scheduled', 'starting', 'ready']

function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function queueViewOf(queue: DeployQueue | null | undefined): DeployWaitQueue | null {
  if (!queue) return null
  const raw = typeof queue.phase === 'string' ? queue.phase.trim() : ''
  const rawStatus = typeof queue.status === 'string' ? queue.status.trim() : ''
  const pending = numberOf(queue.pending)
  const inqueue = numberOf(queue.inqueue)
  const running = numberOf(queue.running)
  const statusKey = (rawStatus || raw).toLowerCase()
  const status = statusKey ? (QUEUE_STATUS_CANON[statusKey] ?? 'unknown') : null
  const statusLabel = rawStatus
    ? (QUEUE_STATUS_LABEL[rawStatus.toLowerCase()] ?? rawStatus)
    : raw
      ? (QUEUE_STATUS_LABEL[raw.toLowerCase()] ?? QUEUE_PHASE_LABEL[raw.toLowerCase()] ?? null)
      : null
  const positionNumber = numberOf(queue.position)
  const name = typeof queue.name === 'string' && queue.name.trim() ? queue.name.trim() : null
  const poolType = typeof queue.pool_type === 'string' && queue.pool_type.trim() ? queue.pool_type.trim() : null
  const waitingSeconds = numberOf(queue.waiting_seconds)
  const totalQueued = numberOf(queue.total_queued)
  const blockReason = typeof queue.block_reason === 'string' && queue.block_reason.trim() ? queue.block_reason.trim() : null
  const podGroupName = typeof queue.pod_group_name === 'string' && queue.pod_group_name.trim() ? queue.pod_group_name.trim() : null
  const observedAt = typeof queue.observed_at === 'string' && queue.observed_at.trim() ? queue.observed_at.trim() : null
  const source = typeof queue.source === 'string' && queue.source.trim() ? queue.source.trim() : null
  const conditions: DeployWaitCondition[] = Array.isArray(queue.conditions)
    ? queue.conditions
        .filter((item): item is NonNullable<typeof item> => typeof item === 'object' && item !== null && typeof item.type === 'string' && item.type.trim().length > 0)
        .map((item) => ({
          type: item.type.trim(),
          status: typeof item.status === 'string' && item.status.trim() ? item.status.trim() : null,
          reason: typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim() : null,
          message: typeof item.message === 'string' && item.message.trim() ? item.message.trim() : null,
        }))
    : []
  const structured =
    rawStatus.length > 0 || name != null || poolType != null || positionNumber != null ||
    waitingSeconds != null || totalQueued != null || blockReason != null || podGroupName != null ||
    conditions.length > 0 || observedAt != null || source != null
  return {
    phaseLabel: raw ? (QUEUE_PHASE_LABEL[raw.toLowerCase()] ?? null) : null,
    phaseRaw: raw || null,
    pending,
    inqueue,
    running,
    countsAvailable: pending != null || inqueue != null || running != null,
    name,
    poolType,
    poolLabel: poolType ? (POOL_LABEL[poolType.toLowerCase()] ?? poolType) : null,
    status,
    statusLabel,
    statusFrom: rawStatus ? 'status' : raw ? 'phase' : null,
    position: positionNumber != null && positionNumber > 0 ? positionNumber : null,
    waitingSeconds,
    totalQueued,
    blockReason,
    podGroupName,
    conditions,
    observedAt,
    source,
    structured,
  }
}

/** 队列水位的可读计数（例如「待入队 6 · 排队中 6 · 运行中 0」）；没有计数返回 null。 */
export function deployQueueCountText(queue: DeployWaitQueue | null | undefined): string | null {
  if (!queue) return null
  const parts: string[] = []
  if (queue.pending != null) parts.push(`待入队 ${queue.pending}`)
  if (queue.inqueue != null) parts.push(`排队中 ${queue.inqueue}`)
  if (queue.running != null) parts.push(`运行中 ${queue.running}`)
  return parts.length > 0 ? parts.join(' · ') : null
}

function readableReasonOf(reason: string): string | null {
  if (!CJK.test(reason)) return null
  return reason.replace(/[。；;]+$/, '')
}

function endSentence(value: string): string {
  return /[。.!?！？；;]$/.test(value) ? value : `${value}。`
}

function optionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function containersOf(pod: DeployPod): DeployWaitPodContainer[] {
  if (!Array.isArray(pod.containers)) return []
  return pod.containers
    .filter((item): item is NonNullable<typeof item> => typeof item === 'object' && item !== null)
    .map((item) => ({
      name: typeof item.name === 'string' ? item.name : '',
      state: optionalText(item.state)?.toLowerCase() ?? null,
      ready: item.ready === true,
      waitingReason: optionalText(item.waiting_reason),
      waitingMessage: optionalText(item.waiting_message),
    }))
}

function waitingReasonOfPod(pod: DeployPod, containers: DeployWaitPodContainer[]): { reason: string | null; message: string | null } {
  const podReason = optionalText(pod.waiting_reason)
  const podMessage = optionalText(pod.waiting_message)
  if (podReason) return { reason: podReason, message: podMessage }
  const waiting = containers.find((item) => item.waitingReason != null)
  return { reason: waiting?.waitingReason ?? null, message: waiting?.waitingMessage ?? podMessage }
}

/**
 * 把 K8s 的等待原因归类成**真实可解释**的细阶段（#373）。只做关键词归类、不猜原因：
 * ContainerCreating 同时覆盖拉镜像与创建容器，文案写「准备容器」；未知原因保留原文并
 * 退回粗粒度状态。
 */
function classifyWaiting(
  reason: string,
  message: string | null,
  hasNode: boolean,
): { state: DeployWaitPodState; label: string; problem: boolean } {
  const key = reason.toLowerCase()
  const msg = (message ?? '').toLowerCase()
  const imageErrors = new Set([
    'imagepullbackoff', 'errimagepull', 'errinvalidimagename', 'invalidimagename',
    'imageinspecterror', 'errimageneverpull', 'registryunavailable', 'pullimageerror',
  ])
  const imageProgress = new Set(['containercreating', 'pullimage', 'pulling', 'pullingimage'])
  const containerErrors = new Set([
    'createcontainererror', 'createcontainerconfigerror', 'starterror', 'runcontainererror',
    'containercannotrun', 'crashloopbackoff',
  ])
  const containerProgress = new Set(['podinitializing'])
  const problem = imageErrors.has(key) || containerErrors.has(key) || /error|fail|backoff|cannot/i.test(reason)

  if (imageErrors.has(key)) {
    if (key === 'imagepullbackoff') {
      return { state: 'image-pull', label: '镜像拉取失败，正在退避重试（ImagePullBackOff）', problem: true }
    }
    const label = key === 'errimagepull'
      ? '镜像拉取失败（ErrImagePull）'
      : `镜像拉取失败（${reason}）`
    return { state: 'image-pull', label, problem: true }
  }
  if (imageProgress.has(key)) {
    if (key === 'containercreating') {
      const pulling = msg.includes('pull') || msg.includes('image')
      return {
        state: 'image-pull',
        label: pulling ? '正在拉取镜像，准备容器（ContainerCreating）' : '正在准备容器（ContainerCreating）',
        problem: false,
      }
    }
    return { state: 'image-pull', label: `正在拉取镜像（${reason}）`, problem: false }
  }
  if (containerErrors.has(key)) {
    const labels: Record<string, string> = {
      createcontainererror: '创建容器失败（CreateContainerError）',
      createcontainerconfigerror: '容器配置错误（CreateContainerConfigError）',
      starterror: '容器启动失败（StartError）',
      runcontainererror: '运行容器失败（RunContainerError）',
      containercannotrun: '容器无法运行（ContainerCannotRun）',
      crashloopbackoff: '容器反复退出（CrashLoopBackOff）',
    }
    return { state: 'container-start', label: labels[key] ?? `容器启动异常（${reason}）`, problem: true }
  }
  if (containerProgress.has(key)) {
    return { state: 'container-start', label: `正在初始化容器（${reason}）`, problem: false }
  }
  // 未识别的等待原因：原文照实展示，不硬塞进拉镜像/启动失败等会误导的类别。
  return {
    state: hasNode ? 'scheduled' : 'unknown',
    label: `尚未就绪（${reason}）`,
    problem: problem || /unknown/i.test(reason),
  }
}

/** 日志空态（Pod 已创建但还没有日志）使用的统一 Pod 阶段说明（#373）。 */
export function deployPodEmptyNotice(pod: DeployWaitPod): { title: string; description: string } | null {
  if (pod.state === 'ready') return null
  if (pod.state === 'unscheduled') {
    return { title: 'Pod 尚未被调度，暂无容器日志', description: '等待调度，Pod 启动后会自动显示日志。' }
  }
  if (pod.state === 'scheduled') {
    return { title: 'Pod 已调度，服务正在启动，暂无容器日志', description: '服务启动后会自动显示日志。' }
  }
  if (pod.state === 'pending') {
    return {
      title: 'Pod 已调度，处于 Pending，暂无容器日志',
      description: '容器尚未启动，进入运行状态后会自动显示日志。',
    }
  }
  if (pod.state === 'image-pull') {
    if (pod.problem) {
      return {
        title: '镜像拉取失败，暂无容器日志',
        description: `${pod.stateLabel}。${pod.waitingMessage ? `${pod.waitingMessage}。` : ''}处理镜像问题并启动容器后会自动显示日志。`,
      }
    }
    return {
      title: 'Pod 正在拉取镜像或准备容器，暂无容器日志',
      description: '镜像拉取并启动容器后会自动显示日志。',
    }
  }
  if (pod.state === 'container-start') {
    if (pod.problem) {
      return {
        title: '容器创建或启动失败，暂无容器日志',
        description: `${pod.stateLabel}。${pod.waitingMessage ? `${pod.waitingMessage}。` : ''}修复容器启动问题后会自动显示日志。`,
      }
    }
    return {
      title: 'Pod 正在初始化或启动容器，暂无容器日志',
      description: '容器启动后会自动显示日志。',
    }
  }
  if (pod.state === 'not-ready') {
    return {
      title: '容器已运行但服务尚未就绪，暂无容器日志',
      description: '可能正在加载模型或等待就绪检查，容器输出后会自动显示日志。',
    }
  }
  return { title: 'Pod 状态暂未确认，暂无容器日志', description: '等待 Pod 阶段上报后会自动显示日志。' }
}

function buildDiagnostics(
  deploy: Deploy,
  waited: number | null,
  queue: DeployWaitQueue | null,
  pods: readonly DeployWaitPod[],
): DeployWaitDiagnostic[] {
  const rows: DeployWaitDiagnostic[] = []
  const rawQueuePhase = typeof deploy.queue?.phase === 'string' ? deploy.queue.phase.trim() : ''
  if (rawQueuePhase) rows.push({ label: '队列阶段原文', value: rawQueuePhase })
  // 队列名 / 位次：有真实值就展示真实值，缺失写"暂未获取"，绝不编造「第 N 位」。
  rows.push({ label: '队列名称', value: queue?.name ?? '暂未获取' })
  rows.push({ label: '队列位次', value: queue?.position != null ? `第 ${queue.position} 位` : '暂未获取' })
  if (queue?.statusFrom === 'status' && queue.statusLabel) rows.push({ label: '队列状态', value: queue.statusLabel })
  else rows.push({ label: '队列状态', value: '暂未获取' })
  if (queue?.poolLabel) rows.push({ label: '队列池类型', value: queue.poolLabel })
  if (queue?.poolType && queue.poolLabel !== queue.poolType) rows.push({ label: '池类型原文', value: queue.poolType })
  if (queue?.waitingSeconds != null) rows.push({ label: '队列等待秒数', value: String(queue.waitingSeconds) })
  if (queue?.totalQueued != null) rows.push({ label: '总排队数', value: String(queue.totalQueued) })
  if (queue?.blockReason) rows.push({ label: '阻塞原因原文', value: queue.blockReason })
  if (queue?.podGroupName) rows.push({ label: 'PodGroup 名称', value: queue.podGroupName })
  queue?.conditions.forEach((condition, index) => {
    const parts = [condition.status, condition.reason, condition.message].filter((part): part is string => Boolean(part))
    rows.push({ label: `队列条件 ${index + 1}：${condition.type}`, value: parts.length > 0 ? parts.join(' · ') : '—' })
  })
  if (queue?.observedAt) rows.push({ label: '队列快照时间', value: queue.observedAt })
  if (queue?.source) rows.push({ label: '队列数据来源', value: queue.source })
  const reason = typeof deploy.reason === 'string' ? deploy.reason.trim() : ''
  if (reason) rows.push({ label: '调度原因原文', value: reason })
  if (waited != null) rows.push({ label: '等待秒数', value: String(waited) })
  // #373：Pod 细阶段依据的原文（phase / waiting reason / message / 容器状态）只放进
  // 可折叠诊断，主区用可读中文表达；旧快照没有这些字段时不伪造。
  for (const pod of pods) {
    if (pod.phase) rows.push({ label: `Pod ${pod.name} 阶段原文`, value: pod.phase })
    if (pod.waitingReason) rows.push({ label: `Pod ${pod.name} 等待原因`, value: pod.waitingReason })
    if (pod.waitingMessage) rows.push({ label: `Pod ${pod.name} 等待详情`, value: pod.waitingMessage })
    for (const container of pod.containers) {
      if (!container.state && !container.waitingReason && !container.waitingMessage && !container.ready) continue
      const parts: string[] = []
      if (container.state) parts.push(container.state)
      if (container.ready) parts.push('ready')
      if (container.waitingReason) parts.push(container.waitingReason)
      if (container.waitingMessage) parts.push(container.waitingMessage)
      rows.push({
        label: `Pod ${pod.name} 容器 ${container.name || '默认'}`,
        value: parts.join(' · '),
      })
    }
  }
  rows.push({ label: '数据来源', value: '部署快照（deploy-state）' })
  return rows
}

function currentStepOf(stage: DeployWaitStage): DeployWaitStepKey | null {
  switch (stage) {
    case 'requested':
      return 'submitted'
    case 'pending':
      return 'pending'
    case 'inqueue':
      return 'inqueue'
    case 'running':
    case 'scheduled':
    case 'starting':
    case 'image-pull':
    case 'container-start':
    case 'not-ready':
    case 'pod-pending':
      return 'starting'
    case 'pods-ready':
    case 'ready':
      return 'ready'
    default:
      return null
  }
}

function statusOf(stage: DeployWaitStage): DeployWaitStatus {
  if (stage === 'ready') return 'ready'
  if (stage === 'blocked') return 'blocked'
  if (stage === 'running') return 'running'
  if (stage === 'pods-ready') return 'ready'
  if (
    stage === 'starting' || stage === 'scheduled' || stage === 'image-pull' ||
    stage === 'container-start' || stage === 'not-ready' || stage === 'pod-pending'
  ) return 'starting'
  return 'waiting'
}

function statusLabelOf(stage: DeployWaitStage): string {
  switch (stage) {
    case 'pending': return '待入队'
    case 'inqueue': return '排队中'
    case 'requested': return '等待中'
    case 'running': return '运行中'
    case 'scheduled':
    case 'starting': return '启动中'
    case 'image-pull': return '拉取镜像'
    case 'container-start': return '启动容器'
    case 'not-ready': return '等待就绪'
    case 'pod-pending': return 'Pod Pending'
    case 'pods-ready': return '即将就绪'
    case 'ready': return '已就绪'
    case 'blocked': return '已阻塞'
    default: return '等待调度'
  }
}

function buildSteps(current: DeployWaitStepKey | null, reached: ReadonlySet<DeployWaitStepKey>): DeployWaitStep[] {
  return STEP_ORDER.map((key) => ({
    key,
    label: STEP_LABELS[key],
    state: key === current ? 'current' : reached.has(key) ? 'reached' : 'unknown',
  }))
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
  /** 新 `queue.status` 字段明确给出时以它为准；旧后端回退到 queue.phase 的取值。 */
  const queueStatusKnown = queue?.statusFrom === 'status' ? queue.status : null
  const pendingStage = queueStatusKnown ? queueStatusKnown === 'pending' : queuePhase === 'pending'
  const inqueueStage = queueStatusKnown ? queueStatusKnown === 'queued' : queuePhase === 'inqueue'
  const queueRunning = queueStatusKnown ? queueStatusKnown === 'running' : queuePhase === 'running'
  const queueBlocked = queueStatusKnown === 'blocked'
  const queueCompleted = queueStatusKnown === 'completed'
  const queueWaiting = pendingStage || inqueueStage
  const waited = waitedSeconds !== undefined ? waitedSeconds : numberOf(deploy.waited_seconds)
  const waitedText = waited != null ? `已等待 ${formatDuration(waited)}。` : ''
  const reason = typeof deploy.reason === 'string' ? deploy.reason.trim() : ''
  const readableReason = reason ? readableReasonOf(reason) : null
  const rawReason = reason || null
  const reasonText = readableReason
    ? `调度原因：${readableReason}。`
    : rawReason
      ? `调度器原文（未翻译）：${endSentence(rawReason)}`
      : '暂未拿到调度原因，继续自动刷新。'
  const queueCounts = deployQueueCountText(queue)
  const queueText = queueCounts ? `队列水位：${queueCounts}。` : ''
  const queuePhaseText = queue?.phaseLabel ? `队列阶段：${queue.phaseLabel}。` : ''
  const queueMetaParts: string[] = []
  if (queue?.name) queueMetaParts.push(`名称 ${queue.name}`)
  if (queue?.poolLabel) queueMetaParts.push(queue.poolLabel)
  if (queue?.statusFrom === 'status' && queue.statusLabel) queueMetaParts.push(`状态 ${queue.statusLabel}`)
  if (queue?.position != null) queueMetaParts.push(`第 ${queue.position} 位`)
  if (queue?.waitingSeconds != null) queueMetaParts.push(`队列已等待 ${formatDuration(queue.waitingSeconds)}`)
  if (queue?.totalQueued != null) queueMetaParts.push(`总排队 ${queue.totalQueued}`)
  const queueMetaText = queueMetaParts.length > 0 ? `任务队列：${queueMetaParts.join('，')}。` : ''
  const blockReasonText = queue?.blockReason ? `阻塞原因：${endSentence(queue.blockReason)}` : ''
  const awaitingSchedule = phase === 'queued' || phase === 'accepted' || queueWaiting || queueBlocked

  const podViews: DeployWaitPod[] = podList.map((pod) => {
    const node = typeof pod.node === 'string' && pod.node.trim() ? pod.node.trim() : null
    const ready = Boolean(pod.ready)
    const phase = optionalText(pod.phase)
    const containers = containersOf(pod)
    const waiting = waitingReasonOfPod(pod, containers)
    const phaseKey = (phase ?? '').toUpperCase()
    let state: DeployWaitPodState
    let stateLabel: string
    let problem = false
    if (ready) {
      state = 'ready'
      stateLabel = '已就绪'
    } else if (waiting.reason) {
      const fine = classifyWaiting(waiting.reason, waiting.message, node !== null)
      state = fine.state
      stateLabel = fine.label
      problem = fine.problem
    } else if (phaseKey === 'RUNNING' || containers.some((item) => item.state === 'running')) {
      // 容器已运行但 Pod 还不是 Ready：只能确定「尚未就绪」，具体是模型加载、
      // 权重初始化还是就绪探针失败无法从快照区分，文案保留可能性而非断言。
      state = 'not-ready'
      stateLabel = '容器已运行，服务尚未就绪'
    } else if (phaseKey === 'PENDING') {
      if (node) {
        state = 'pending'
        stateLabel = '已调度，Pod 处于 Pending'
      } else if (awaitingSchedule) {
        state = 'unscheduled'
        stateLabel = '尚未调度（Pending）'
      } else {
        state = 'unknown'
        stateLabel = 'Pod 处于 Pending，节点尚未上报'
      }
    } else if (phaseKey === 'FAILED') {
      state = 'not-ready'
      stateLabel = 'Pod 已失败（Failed）'
      problem = true
    } else if (phaseKey === 'SUCCEEDED') {
      state = 'not-ready'
      stateLabel = 'Pod 已结束（Succeeded），但尚未就绪'
    } else if (node) {
      state = 'scheduled'
      stateLabel = '已调度，尚未就绪'
    } else if (awaitingSchedule) {
      state = 'unscheduled'
      stateLabel = '尚未调度'
    } else {
      state = 'unknown'
      stateLabel = '尚未就绪，节点尚未上报'
    }
    return {
      name: pod.name,
      role: pod.role ?? null,
      node,
      ready,
      restarts: pod.restarts ?? 0,
      phase,
      waitingReason: waiting.reason,
      waitingMessage: waiting.message,
      containers,
      problem,
      stateLabel,
      state,
    }
  })

  const podSummary: DeployWaitPodSummary = {
    total: podViews.length,
    ready: podViews.filter((pod) => pod.state === 'ready').length,
    // 粗粒度「已调度未就绪」保留原语义：有节点且未就绪；细阶段计数是它的子集。
    scheduled: podViews.filter((pod) => !pod.ready && pod.node !== null).length,
    unscheduled: podViews.filter((pod) => pod.state === 'unscheduled').length,
    unknown: podViews.filter((pod) => pod.state === 'unknown').length,
    imagePull: podViews.filter((pod) => pod.state === 'image-pull').length,
    containerStart: podViews.filter((pod) => pod.state === 'container-start').length,
    notReady: podViews.filter((pod) => pod.state === 'not-ready').length,
    pending: podViews.filter((pod) => pod.state === 'pending').length,
  }

  const podText = podViews
    .map((pod) => {
      const nodeText = pod.node
        ? `节点 ${pod.node}`
        : pod.state === 'unscheduled'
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

  const make = (
    kind: DeployWaitKind,
    stage: DeployWaitStage,
    title: string,
    description: string,
    next: string,
    override?: { status?: DeployWaitStatus; statusLabel?: string; currentStep?: DeployWaitStepKey | null },
  ): DeployWaitView => {
    const currentStep = override?.currentStep !== undefined ? override.currentStep : currentStepOf(stage)
    const reached = new Set<DeployWaitStepKey>(['submitted'])
    if (anyScheduled || queueRunning) reached.add('scheduled')
    if (anyScheduled || queueRunning || stage === 'pods-ready') reached.add('starting')
    let inQueue: boolean | null
    if (queueStatusKnown === 'queued') inQueue = true
    else if (queueStatusKnown === 'pending' || queueStatusKnown === 'blocked' || queueStatusKnown === 'running' || queueStatusKnown === 'completed') inQueue = false
    else if (queueStatusKnown === 'unknown') inQueue = null
    else if (queuePhase === 'inqueue') inQueue = true
    else if (queuePhase === 'pending' || queuePhase === 'running' || queuePhase === 'completed') inQueue = false
    else if (
      stage === 'starting' || stage === 'scheduled' || stage === 'pods-ready' || stage === 'ready' ||
      stage === 'running' || stage === 'image-pull' || stage === 'container-start' ||
      stage === 'not-ready' || stage === 'pod-pending'
    ) inQueue = false
    else inQueue = null
    return {
      kind,
      stage,
      status: override?.status ?? statusOf(stage),
      statusLabel: override?.statusLabel ?? statusLabelOf(stage),
      tone: 'info',
      title,
      description,
      next,
      waitedSeconds: waited,
      queue,
      inQueue,
      currentStep,
      steps: buildSteps(currentStep, reached),
      pods: podViews,
      podSummary,
      readableReason,
      rawReason,
      diagnostics: buildDiagnostics(deploy, waited, queue, podViews),
    }
  }

  if (phase === 'ready') {
    return make(
      'finalizing',
      'ready',
      '服务已就绪，正在完成部署收尾',
      `服务地址已经生成，部署步骤正在结束，本页会自动更新。${waitedText}${podStateText}`,
      '无需重复提交，可直接查看部署日志或等待后续步骤开始。',
    )
  }

  if (queueBlocked) {
    return make(
      'queue',
      'blocked',
      '调度队列已阻塞，等待处理',
      `${waitedText}${queueMetaText}${blockReasonText}${queueCounts ? `队列水位：${queueCounts}。` : ''}${queuePhaseText}${rawReason && rawReason !== queue?.blockReason ? `调度原因：${readableReason ?? rawReason}。` : ''}队列恢复后本页会自动更新。`,
      '查看阻塞原因原文并检查部署配置；无需重复提交，队列恢复后本页会自动更新。',
    )
  }

  if (podViews.length > 0) {
    if (allReady) {
      return make(
        'pods-ready',
        'pods-ready',
        'Pod 已就绪，等待服务可用',
        `${waitedText}共 ${podViews.length} 个 Pod，均已就绪，正在等待服务地址与就绪检查完成。${podStateText}`,
        '无需重复提交；服务就绪后会自动进入后续步骤。',
      )
    }
    // #373：有真实 Pod phase / waiting reason / 容器状态时，结论细化到具体阶段；
    // 旧快照（只有 node/ready）继续走下面的粗粒度「已调度，服务正在启动」。
    const fineStates = new Set<DeployWaitPodState>(['image-pull', 'container-start', 'not-ready', 'pending'])
    const finePods = podViews.filter((pod) => fineStates.has(pod.state))
    if (finePods.length > 0) {
      const sameStage = (state: DeployWaitPodState): boolean => finePods.every((pod) => pod.state === state)
      const troubled = finePods.filter((pod) => pod.problem)
      const progressing = finePods.filter((pod) => !pod.problem)
      const namesOf = (items: DeployWaitPod[]): string =>
        items.map((pod) => `${pod.name}（${pod.stateLabel}）`).join('；')
      let stage: DeployWaitStage = 'starting'
      let title = 'Pod 正在启动，各阶段状态不一致'
      let fineText = ''
      let next = '无需重复提交；Pod 阶段变化后本页会自动更新，可查看服务 Pod 日志了解进度。'

      if (sameStage('image-pull')) {
        stage = 'image-pull'
        if (troubled.length > 0) {
          title = '镜像拉取失败，服务尚未就绪'
          fineText = `镜像拉取失败：${namesOf(troubled)}。`
          if (progressing.length > 0) fineText += `另有 Pod 正在准备容器或拉取镜像：${namesOf(progressing)}。`
          next = '查看下方 Pod 等待原因以及镜像地址、拉取凭据；修复后本页会自动更新，无需重复提交。'
        } else {
          title = 'Pod 正在拉取镜像或准备容器'
          fineText = `正在拉取镜像 / 准备容器：${namesOf(finePods)}。`
          next = '无需重复提交；镜像准备好并开始启动容器后本页会自动更新。'
        }
      } else if (sameStage('container-start')) {
        stage = 'container-start'
        if (troubled.length > 0) {
          title = '容器创建或启动失败，服务尚未就绪'
          fineText = `容器创建 / 启动异常：${namesOf(troubled)}。`
          if (progressing.length > 0) fineText += `另有 Pod 正在初始化容器：${namesOf(progressing)}。`
          next = '查看下方 Pod 等待原因与容器事件；修复后本页会自动更新，无需重复提交。'
        } else {
          title = 'Pod 正在初始化或启动容器'
          fineText = `容器启动中：${namesOf(finePods)}。`
          next = '无需重复提交；容器启动后本页会自动更新。'
        }
      } else if (sameStage('not-ready')) {
        stage = 'not-ready'
        if (troubled.length > 0) {
          title = 'Pod 处于失败或未就绪状态，服务尚未就绪'
          fineText = `Pod 状态异常：${namesOf(troubled)}。`
          next = '查看下方 Pod 阶段与等待详情以及容器日志，确认容器退出或就绪检查失败原因。'
        } else {
          title = '容器已运行，服务正在加载模型或等待就绪'
          fineText = '容器已运行，服务尚未就绪；可能正在加载模型或等待就绪检查，当前快照无法区分具体一步。'
          next = '无需重复提交；服务加载模型并通过就绪检查后会自动更新，可查看服务 Pod 日志了解进度。'
        }
      } else if (sameStage('pending')) {
        stage = 'pod-pending'
        title = 'Pod 已调度，处于 Pending，正在等待启动'
        fineText = `Pod 仍处于 Pending：${namesOf(finePods)}。`
        next = '无需重复提交；Pod 进入运行状态后本页会自动更新，可查看下方 Pod 等待原因。'
      } else {
        // 多个 Pod 处在不同细阶段（例如一个拉镜像、一个等待就绪）：不拿其中某一个
        // 代表全部，主标题保持中性，逐 Pod 的真实阶段在下面列出。
        fineText = troubled.length > 0
          ? `处于异常等待的 Pod：${namesOf(troubled)}。`
          : '各 Pod 当前启动阶段不同。'
      }
      return make(
        'starting',
        stage,
        title,
        `${waitedText}共 ${podViews.length} 个 Pod，其中 ${podViews.length - notReady.length} 个已就绪、${notReady.length} 个尚未就绪。${fineText}${queueText}${queuePhaseText}${podStateText}`,
        next,
      )
    }
    if (anyScheduled) {
      const title = notReady.some((pod) => pod.node === null)
        ? '部分 Pod 已调度，服务正在启动'
        : 'Pod 已调度，服务正在启动'
      return make(
        'starting',
        queueRunning ? 'running' : 'starting',
        title,
        `${waitedText}共 ${podViews.length} 个 Pod，其中 ${podViews.length - notReady.length} 个已就绪、${notReady.length} 个尚未就绪。` +
          `可能正在拉取镜像、启动容器或加载模型，当前快照没有细分到具体一步。${queueText}${queuePhaseText}${podStateText}`,
        '无需重复提交；Pod 就绪后本页会自动更新，可查看服务 Pod 日志了解输出。',
      )
    }
    if (queueRunning) {
      return make(
        'unscheduled',
        'running',
        '队列已标记运行中，等待 Pod 状态上报',
        `${waitedText}队列任务已处于运行中，但当前 Pod 快照还没有节点记录。${queueText}${queuePhaseText}${podStateText}`,
        '无需重复提交；Pod 节点与就绪状态上报后本页会自动更新。',
      )
    }
    if (pendingStage) {
      return make(
        'unscheduled',
        'pending',
        'Pod 已创建，等待进入队列',
        `${waitedText}已创建 ${podViews.length} 个 Pod，尚未被调度到节点。当前队列阶段为待入队，尚未进入调度队列。${queueText}${queuePhaseText}${reasonText}${podStateText}`,
        '无需重复提交；进入队列并完成调度后，Pod 状态会自动更新。',
      )
    }
    if (inqueueStage) {
      return make(
        'unscheduled',
        'inqueue',
        'Pod 已创建，正在队列等待调度',
        `${waitedText}已创建 ${podViews.length} 个 Pod，尚未被调度到节点。${queueText}${queuePhaseText}${reasonText}${podStateText}`,
        '无需重复提交；Pod 被调度并开始输出后，服务 Pod 日志会自动出现。',
      )
    }
    return make(
      'unscheduled',
      'unknown',
      'Pod 已创建，等待调度',
      `${waitedText}已创建 ${podViews.length} 个 Pod，当前快照没有节点记录。${queueText}${queuePhaseText}${reasonText}${podStateText}`,
      '无需重复提交；Pod 被调度并开始输出后，服务 Pod 日志会自动出现。',
    )
  }

  // 还没有 Pod：先看平台是否拿到队列水位；有水位说明 Genet 已进入排队。
  if (queue && queueWaiting) {
    if (pendingStage) {
      return make(
        'queue',
        'pending',
        '部署等待入队，尚未进入调度队列',
        `${waitedText}${queueText}${queuePhaseText}${reasonText}进入队列并完成调度后，Pod 的创建与启动进度会自动显示。`,
        '无需重复提交，等待调度期间可以先查看 Runner 日志了解进度。',
      )
    }
    return make(
      'queue',
      'inqueue',
      '正在队列等待调度',
      `${waitedText}${queueText}${queuePhaseText}${reasonText}调度完成后 Pod 的创建与启动进度会自动显示。`,
      '无需重复提交，等待调度期间可以先查看 Runner 日志了解进度。',
    )
  }
  if (queue && queueRunning) {
    return make(
      'requested',
      'running',
      '调度队列运行中，等待 Pod 状态上报',
      `${waitedText}${queueMetaText}${queueText}${queuePhaseText}Pod 创建后会自动显示。`,
      '无需重复提交，Pod 出现后本页会自动更新。',
    )
  }
  if (queueCompleted) {
    return make(
      'requested',
      'unknown',
      '调度队列已完成，等待部署阶段更新',
      `${waitedText}${queueMetaText}${queueText}${queuePhaseText}服务是否就绪以部署快照为准，本页会自动更新。`,
      '无需重复提交，Pod 出现后本页会自动显示。',
      { status: 'ready', statusLabel: '队列已完成', currentStep: null },
    )
  }
  if (phase === 'accepted') {
    return make(
      'requested',
      'requested',
      '部署申请已受理，等待 Genet 创建资源',
      `Genet 已受理部署申请，正在创建服务资源。${waitedText}暂未拿到队列水位与调度原因，收到后会自动更新。`,
      '无需重复提交，Pod 创建后本页会自动更新。',
    )
  }
  if (phase === 'deploying') {
    return make(
      'requested',
      'requested',
      '部署已进入启动阶段，等待 Pod 状态上报',
      `服务正在启动，Pod 清单出现后本页会自动更新。${waitedText}`,
      '无需重复提交，可以查看 Runner 日志了解进度。',
    )
  }
  return make(
    'requested',
    'requested',
    '已提交部署申请，等待 Genet 创建资源',
    `部署申请已提交，当前还在等待 Genet 创建资源。${waitedText}暂未拿到队列水位与调度原因，收到后会自动更新。`,
    '无需重复提交，等待期间可以先查看 Runner 日志了解进度。',
  )
}
