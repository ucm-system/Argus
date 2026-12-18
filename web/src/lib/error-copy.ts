/**
 * 失败错误码 → 人类可读说明（#366）。
 *
 * 规则：
 *  - 只依据**后端已有的错误类型**（api/types.ts 的 ErrorCode）给出说明，
 *    不猜测"鉴权 / 网络 / 配置就是根因"——后端没给的结论一个字都不编；
 *  - 原始错误码、退出码、trace_id 保留为可复制诊断信息，但不占据结论主体；
 *  - `explain` 与 `next` 是两段独立文案：前者回答"发生了什么"，后者回答"下一步点什么"。
 *  - `explain` / `next` 是**不含句末标点的片段**：调用方用「；」拼接时不会出现「。；」。
 */

export interface ErrorCopy {
  /** 一句话结论（跟随阶段名拼接后进主结论行） */
  stage: string
  /** 发生了什么（不含句末标点；对后续步骤的影响由调用方按 skipped 数拼接） */
  explain: string
  /** 下一步动作（不含句末标点，一句话，指向页面上真实存在的入口） */
  next: string
}

const COPY: Record<string, ErrorCopy> = {
  DEPLOY_FAILED: {
    stage: '服务部署失败',
    explain: '部署失败，服务未就绪，测试未执行',
    next: '查看部署日志，修正部署描述',
  },
  DEPLOY_BLOCKED: {
    stage: '服务未能就绪',
    explain: '服务长时间未就绪，可能仍在排队或被阻塞，测试未执行',
    next: '检查集群资源；不再需要时可取消，避免继续占用资源',
  },
  ENDPOINT_UNREACHABLE: {
    stage: '被测服务无法连接',
    explain: '无法连接被测服务，后续步骤未执行',
    next: '检查服务地址和网络连通性',
  },
  PRECHECK_FAILED: {
    stage: '服务就绪检查未通过',
    explain: '服务未通过可用性检查，测试未执行',
    next: '查看诊断里的 HTTP 状态：503 等待就绪，401/403 检查凭据',
  },
  RUNNER_NONZERO_EXIT: {
    stage: '测试运行失败',
    explain: 'Runner 异常退出，测试未完成',
    next: '先查看 Runner 日志，修正输入或运行环境',
  },
  RUNNER_TIMEOUT: {
    stage: '测试运行超时',
    explain: '执行超过时限，被平台终止，结果不完整',
    next: '调大 runner 超时设置或减少负载',
  },
  RESULT_MISSING: {
    stage: '没有生成结果文件',
    explain: 'Runner 已结束，但没有写出结果文件',
    next: '确认 Runner 会向 /workspace/output 写入结果文件，并检查 Runner 版本',
  },
  RESULT_INVALID: {
    stage: '结果文件格式不符合要求',
    explain: '结果文件不符合平台格式，无法生成报告',
    next: '按结果文件格式说明修正 Runner 输出',
  },
  EXPORT_INVALID: {
    stage: '导出参数无法读取',
    explain: 'Runner 已结束，但导出的环境变量无法读取，后续步骤缺少参数',
    next: '检查 Runner 输出的导出参数格式',
  },
  IMAGE_PULL_FAILED: {
    stage: '镜像拉取失败',
    explain: 'Runner 镜像拉取失败，步骤没有启动',
    next: '确认镜像地址和仓库凭据；持续失败请联系平台管理员',
  },
  MOUNT_UNAVAILABLE: {
    stage: '存储挂载不可用',
    explain: '声明的存储挂载不存在，Runner 无法启动',
    next: '检查执行环境的挂载配置',
  },
  EXECUTOR_UNAVAILABLE: {
    stage: '平台暂时无法执行',
    explain: '平台暂时无法创建或查询执行任务，属于平台侧问题',
    next: '稍后重试；持续出现请把 Task ID 和诊断信息发给管理员',
  },
  EXECUTOR_POD_ERROR: {
    stage: '执行环境异常退出',
    explain: '执行容器在集群侧异常退出（如被驱逐或启动期运行时故障），不是测试本身的问题',
    next: '确认集群侧原因',
  },
  EXECUTOR_OOM_KILLED: {
    stage: '执行容器内存不足',
    explain: '执行容器在运行中内存不足被系统终止（OOMKilled），不是测试本身的问题',
    next: '调大 Runner 的 resources.memory 后重新提交或重试',
  },
  CANCELED: {
    stage: 'Task 已取消',
    explain: 'Task 已被取消，尚未执行的 Runner 不会补跑',
    next: '如需结果，请修改配置后重新提交新 Task',
  },
  INTERNAL_ERROR: {
    stage: '平台处理出错',
    explain: '平台出现了未归类的错误，当前状态以事件记录为准',
    next: '把 Task ID 和诊断信息发给平台管理员',
  },
}

/** `errorCopy` 的可选上下文：失败实例的结构化细节（Failure.detail 原样）。 */
export interface ErrorContext {
  detail?: Record<string, unknown> | null
}

/** 秒数 → 人读形态（10m / 4h / 90s），只用于文案；非法值返回 null。 */
export function humanSeconds(seconds: unknown): string | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null
  if (seconds % 3600 === 0) return `${seconds / 3600}h`
  if (seconds % 60 === 0) return `${seconds / 60}m`
  return `${seconds}s`
}

/**
 * RUNNER_TIMEOUT 的 explain（#160 / #366）：后端在 detail 里给了**到点的时限**与平台上界，
 * 主文案只说事实（到点时限 + 上限）；具体来源与原始诊断留给日志 / 折叠信息。
 * detail 缺失时退回通用句，不编数字。
 */
function timeoutExplain(detail: Record<string, unknown> | null | undefined): string {
  const limit = humanSeconds(detail?.timeout_seconds)
  const max = humanSeconds(detail?.platform_max_seconds)
  if (!limit) return '执行超过时限，被平台终止，结果不完整'
  const maxPart = max ? `（平台上限 ${max}）` : ''
  return `执行达到 ${limit} 时限后被平台终止，结果不完整${maxPart}`
}

/** 兜底：后端出现了映射表之外的码 —— 只说事实，不猜根因。 */
const FALLBACK: ErrorCopy = {
  stage: '执行失败',
  explain: '平台出现未归类的错误，原因见诊断信息和日志',
  next: '可先重试；仍失败请把 Task ID 和诊断信息发给管理员',
}

export function errorCopy(code: string | null | undefined, ctx?: ErrorContext): ErrorCopy {
  if (!code) return FALLBACK
  const base = COPY[code]
  if (!base) return FALLBACK
  if (code === 'RUNNER_TIMEOUT' && ctx?.detail) {
    const next = ctx.detail.source === 'executor'
      ? '可调大 runner 超时后重试；若在等待外部资源，加时无效'
      : base.next
    return { ...base, explain: timeoutExplain(ctx.detail), next }
  }
  return base
}
