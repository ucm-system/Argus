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
    explain: '部署步骤失败退出，服务没有进入可用状态，本次测试没有执行',
    next: '查看部署日志中的失败原因，修正部署描述后重新提交',
  },
  DEPLOY_BLOCKED: {
    stage: '服务未能就绪',
    explain: '平台等待了较长时间，服务仍未就绪（可能仍在排队或被阻塞），本次测试没有执行',
    next: '确认集群资源是否足够后重新提交；不再需要这次 Task 时可取消，避免继续占用资源',
  },
  ENDPOINT_UNREACHABLE: {
    stage: '被测服务无法连接',
    explain: '在等待时限内一直无法连接被测服务，后续步骤没有执行',
    next: '检查服务地址和网络连通性后重新提交',
  },
  PRECHECK_FAILED: {
    stage: '服务就绪检查未通过',
    explain: '服务没有通过可用性检查，测试步骤没有执行；可根据诊断中的 HTTP 状态判断是服务尚未就绪，还是配置有误',
    next: '503 或超时：等服务就绪后重新提交；401 或 403：检查凭据引用和鉴权配置',
  },
  RUNNER_NONZERO_EXIT: {
    stage: '测试运行失败',
    explain: 'Runner 进程以非零状态退出，测试没有正常完成',
    next: '先查看 Runner 日志并修正输入或运行环境，然后重新提交',
  },
  RUNNER_TIMEOUT: {
    stage: '测试运行超时',
    explain: '执行超过时限，被平台终止，结果不完整',
    next: '调大提交时的超时时间（timeout_seconds）或减少负载后重新提交',
  },
  RESULT_MISSING: {
    stage: '没有生成结果文件',
    explain: 'Runner 正常结束，但没有写出结果文件，无法生成报告',
    next: '确认 Runner 会向 /workspace/output 写入结果文件，并检查 Runner 版本后重新提交',
  },
  RESULT_INVALID: {
    stage: '结果文件格式不符合要求',
    explain: 'Runner 写出了结果文件，但内容不符合平台的格式要求，无法用于生成报告',
    next: '按结果文件格式说明修正 Runner 输出后重新提交',
  },
  EXPORT_INVALID: {
    stage: '导出参数无法读取',
    explain: 'Runner 正常结束（退出码为 0），但平台无法读取它导出的环境变量，后续步骤缺少所需参数',
    next: '检查 Runner 输出的导出参数格式后重新提交',
  },
  IMAGE_PULL_FAILED: {
    stage: '镜像拉取失败',
    explain: '执行环境无法拉取 Runner 镜像，这个 Runner 没有启动',
    next: '确认镜像地址和仓库凭据后重新提交；持续失败请联系平台管理员',
  },
  MOUNT_UNAVAILABLE: {
    stage: '存储挂载不可用',
    explain: '执行环境声明的存储挂载不存在，Runner 无法启动',
    next: '检查执行环境（Profile）的挂载配置，修正后重新提交',
  },
  EXECUTOR_UNAVAILABLE: {
    stage: '平台暂时无法执行',
    explain: '平台暂时无法在集群上创建或查询执行任务，这是平台侧问题，不是测试失败',
    next: '稍后重试；如果持续出现，请把 Task ID 和原始诊断信息发给平台管理员',
  },
  EXECUTOR_POD_ERROR: {
    stage: '执行环境异常退出',
    explain: '运行 Runner 的容器在集群侧异常退出（例如被驱逐或内存不足），不是测试用例本身的问题',
    next: '确认集群侧原因后重新提交',
  },
  CANCELED: {
    stage: 'Task 已取消',
    explain: 'Task 已被取消，尚未执行的 Runner 不会补跑',
    next: '如需结果，请用「修改并重新提交」生成新的 Task',
  },
  INTERNAL_ERROR: {
    stage: '平台处理出错',
    explain: '平台出现了未归类的错误，当前状态以事件记录为准',
    next: '把 Task ID 和原始诊断信息发给平台管理员排查',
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
 * 文案把两个数都说出来——用户看到「10m 到点」能立刻分清是自己提交的 timeout_seconds
 * 还是平台默认，而不是以为平台偷偷加了限制。detail 缺失时退回通用句，不编数字。
 */
function timeoutExplain(detail: Record<string, unknown> | null | undefined): string {
  const limit = humanSeconds(detail?.timeout_seconds)
  const max = humanSeconds(detail?.platform_max_seconds)
  if (!limit) return '执行超过时限，被平台终止，结果不完整'
  const maxPart = max ? `，平台允许的最长时限为 ${max}` : ''
  return `执行达到 ${limit} 时限后被平台终止，结果不完整；该时限来自提交时的超时设置（timeout_seconds）或平台默认值${maxPart}`
}

/** 兜底：后端出现了映射表之外的码 —— 只说事实，不猜根因。 */
const FALLBACK: ErrorCopy = {
  stage: '执行失败',
  explain: '执行过程中出现平台未能归类的错误，具体原因见诊断信息和日志',
  next: '可先重试；如果仍然失败，请把 Task ID 和原始诊断信息发给平台管理员',
}

export function errorCopy(code: string | null | undefined, ctx?: ErrorContext): ErrorCopy {
  if (!code) return FALLBACK
  const base = COPY[code]
  if (!base) return FALLBACK
  if (code === 'RUNNER_TIMEOUT' && ctx?.detail) {
    const next = ctx.detail.source === 'executor'
      ? '调大提交时的超时时间（timeout_seconds）后重新提交；如果 Runner 在等待外部资源（例如指标上报），加长时限只会延长等待'
      : base.next
    return { ...base, explain: timeoutExplain(ctx.detail), next }
  }
  return base
}
