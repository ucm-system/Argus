/**
 * mockApi 的「Runner 产物、日志、进度、Pod 快照、deploy 日志、报告与下载」部分；各域合并成完整的 Api（见 ../mock.ts）。
 */
import type { Api } from '../contract'
import { clone, delay, deployLogSeed, findRunner, findTask, isTerminalTask, iso, state, taskAttemptOf } from './core'
import { ApiClientError } from '../client'
import type { Artifact, ArtifactList, DeployLogEntry, DeployLogGap, DeployLogPod, DeployLogQuery, DeployLogs, DeploySnapshot, LogChunk, Report, ReportCounts, ReportFailure, ReportRunner, Result, ResultMetric, RunnerPodSnapshot, RunnerProgressResponse } from '../types'
import type { LogOptions } from '../contract'

export const artifactsHandlers: Pick<Api,
    | 'listRunnerArtifacts'
    | 'listTaskArtifacts'
    | 'downloadBundle'
    | 'downloadFile'
    | 'getRunnerResult'
    | 'getRunnerLogs'
    | 'getRunnerProgress'
    | 'getRunnerPod'
    | 'getTaskDeploy'
    | 'getTaskDeployLogs'
    | 'getTaskReport'
    | 'getTaskReportMd'
  > = {
  async listRunnerArtifacts(
    taskId: string,
    seq: number,
    query: { attempt?: number } = {},
  ): Promise<ArtifactList> {
    await delay(90)
    const task = findTask(taskId)
    const runner = findRunner(task, seq, query.attempt)
    const items: Artifact[] = [
      {
        path: `attempts/${runner.attempt_no}/runners/${runner.seq}/logs/stdout.log`,
        kind: 'log',
        size_bytes: 9_216,
        sha256: null,
        attempt_no: runner.attempt_no,
        runner_seq: runner.seq,
      },
    ]
    if (runner.result_ref) {
      items.push({
        path: runner.result_ref,
        kind: 'result',
        size_bytes: 2_048,
        sha256: null,
        attempt_no: runner.attempt_no,
        runner_seq: runner.seq,
      })
    }
    if (runner.exports_ref) {
      items.push({
        path: runner.exports_ref,
        kind: 'export',
        size_bytes: 512,
        sha256: null,
        attempt_no: runner.attempt_no,
        runner_seq: runner.seq,
      })
    }
    if (task.id === 't-20261105-0006' && runner.seq === 3 && runner.attempt_no === 1) {
      for (const extension of ['html', 'csv'] as const) {
        items.push({
          path: `attempts/1/runners/3/result.${extension}`,
          kind: 'result', size_bytes: extension === 'html' ? 1_024 : 486, sha256: null,
          attempt_no: 1, runner_seq: 3,
        })
      }
    }
    return { items, total_size_bytes: items.reduce((sum, item) => sum + item.size_bytes, 0) }
  },
  async listTaskArtifacts(taskId: string): Promise<ArtifactList> {
    await delay(110)
    const task = findTask(taskId)
    const items: Artifact[] = [
      { path: 'report.json', kind: 'report', size_bytes: 18_432, sha256: null, attempt_no: null, runner_seq: null },
      { path: 'report.md', kind: 'report', size_bytes: 6_208, sha256: null, attempt_no: null, runner_seq: null },
      { path: 'metadata.json', kind: 'other', size_bytes: 3_914, sha256: null, attempt_no: null, runner_seq: null },
      { path: 'events.jsonl', kind: 'raw', size_bytes: 42_106, sha256: null, attempt_no: null, runner_seq: null },
    ]
    for (const attempt of task.attempts) {
      for (const runner of state.attemptRunners[`${task.id}:${attempt.attempt_no}`] ?? []) {
        items.push({
          path: `attempts/${attempt.attempt_no}/runners/${runner.seq}/logs/stdout.log`,
          kind: 'log',
          size_bytes: 9_216,
          sha256: null,
          attempt_no: attempt.attempt_no,
          runner_seq: runner.seq,
        })
        // 输入快照（§5.7）：路径在 attempts/<n>/input/<seq>/ 下，owner 只解析到 attempt（与后端 classifyArtifact 同口径）
        if (runner.input_file) {
          items.push({
            path: runner.input_file,
            kind: 'other',
            size_bytes: 1_024,
            sha256: null,
            attempt_no: attempt.attempt_no,
            runner_seq: null,
          })
        }
        if (runner.result_ref) {
          items.push({
            path: runner.result_ref,
            kind: 'result',
            size_bytes: 2_048,
            sha256: null,
            attempt_no: attempt.attempt_no,
            runner_seq: runner.seq,
          })
        }
        if (runner.exports_ref) {
          items.push({
            path: runner.exports_ref,
            kind: 'export',
            size_bytes: 512,
            sha256: null,
            attempt_no: attempt.attempt_no,
            runner_seq: runner.seq,
          })
        }
        if (task.id === 't-20261105-0006' && runner.seq === 3 && attempt.attempt_no === 1) {
          for (const extension of ['html', 'csv'] as const) {
            items.push({
              path: `attempts/1/runners/3/result.${extension}`,
              kind: 'result', size_bytes: extension === 'html' ? 1_024 : 486, sha256: null,
              attempt_no: 1, runner_seq: 3,
            })
          }
        }
        // 产物查看器的代表性 fixture（挂在 Task 0006 的三个 runner 下，§8.1 目录约定）：
        // csv（通用表格）/ html（sandbox）/ 二进制（仅下载）/ 文本超 2MB（仅下载），另每 runner 一份 raw
        if (task.id === 't-20261105-0006' && attempt.attempt_no === 1) {
          const rawExtras: Array<{ suffix: string; kind: Artifact['kind']; size: number; seq: number }> = [
            { suffix: 'raw/results.csv', kind: 'raw', size: 486, seq: 3 },
            { suffix: 'raw/report.html', kind: 'result', size: 1_024, seq: 3 },
            { suffix: 'raw/perf_summary.xlsx', kind: 'raw', size: 27, seq: 5 },
            { suffix: 'raw/raw_dump.log', kind: 'log', size: 3_145_728, seq: 3 },
          ]
          for (const extra of rawExtras) {
            if (extra.seq !== runner.seq) continue
            items.push({
              path: `attempts/${attempt.attempt_no}/runners/${runner.seq}/${extra.suffix}`,
              kind: extra.kind,
              size_bytes: extra.size,
              sha256: null,
              attempt_no: attempt.attempt_no,
              runner_seq: runner.seq,
            })
          }
        }
      }
      if (task.deploy) {
        for (const pod of state.deploys[`${task.id}:${attempt.attempt_no}`]?.pods ?? []) {
          items.push({
            path: `attempts/${attempt.attempt_no}/runners/1/logs/${pod.name}.log`,
            kind: 'log',
            size_bytes: 12_880,
            sha256: null,
            attempt_no: attempt.attempt_no,
            runner_seq: 1,
          })
        }
      }
    }
    return { items, total_size_bytes: items.reduce((sum, item) => sum + item.size_bytes, 0) }
  },

  /** 整包下载（mock）：最小 zip 字节流，够让 UI/用例验"是 application/zip 且真的触发下载" */
  async downloadBundle(taskId: string): Promise<Blob> {
    await delay(150)
    findTask(taskId)
    return new Blob([`PK\u0003\u0004 argus mock bundle for ${taskId}`], { type: 'application/zip' })
  },

  /** 单文件下载（mock）：按后缀给合理 content-type 与代表性 fixture（csv / html / 二进制 / 超 2MB 文本）。 */
  async downloadFile(taskId: string, path: string): Promise<Blob> {
    await delay(80)
    findTask(taskId)
    if (/(attempts\/\d+\/runners\/\d+|runners\/[a-z0-9-]+)\/logs\/.+\.(log|out)/.test(path)) {
      // 产物查看器的"文本超限"fixture：raw_dump.log ≈ 3MB（60000 行 × ~52 字节）
      if (path.includes('raw_dump')) {
        const lines: string[] = []
        for (let i = 0; i < 60000; i += 1) {
          lines.push(`[2026-11-05T0${Math.floor(i / 3600) % 10}:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z] [stream] row ${i + 1} of 60000: input_len=${256 + (i % 64) * 32} tokens/s=${1200 + (i % 97) * 7} latency_ms=${(i % 89) * 3.5}`)
        }
        return new Blob([lines.join('\n')], { type: 'text/plain' })
      }
      return new Blob([`mock log of ${path}`], { type: 'text/plain' })
    }
    if (path.endsWith('.csv')) {
      // RFC4180 fixture：含引号转义与带逗号的字段
      const csv = [
        'case,dataset,score,latency_p95_ms,note',
        '1,gsm8k,0.8421,182.4,"baseline, seed=42"',
        '2,mmlu,0.7355,201.9,full sweep',
        '3,bbh,"0.61""quoted""",240.1,"多行\nnote inside quotes"',
        '4,humaneval,0.5830,311.7,partial',
      ].join('\n')
      return new Blob([csv], { type: 'text/csv' })
    }
    if (path.endsWith('.html') || path.endsWith('.htm')) {
      const html = [
        '<!doctype html>',
        '<html lang="zh-CN">',
        '  <head><meta charset="utf-8"><title>mock result.html</title></head>',
        '  <body>',
        '    <h1>Qwen3-32B · accuracy-dataset-a</h1>',
        '    <p>Runner 产出的 result.html：沙箱渲染、脚本禁用。</p>',
        '    <table border="1"><tr><th>dataset</th><th>accuracy</th></tr><tr><td>gsm8k</td><td>0.8421</td></tr></table>',
        '  </body>',
        '</html>',
      ].join('\n')
      return new Blob([html], { type: 'text/html' })
    }
    // 二进制 fixture（xlsx）：PK zip 头 + 乱序字节，前端应只提供下载、不预览
    if (path.endsWith('.xlsx')) {
      const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0x08, 0x00, 0x00, 0x00, 0x21, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05])
      return new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    }
    const type = path.endsWith('.md')
      ? 'text/markdown'
      : path.endsWith('.jsonl') || path.endsWith('.env')
        ? 'text/plain'
        : path.endsWith('.json')
          ? 'application/json'
          : 'text/plain'
    return new Blob([`mock content of ${path}`], { type })
  },

  /**
   * mock 的 `result.json`：形状照 `Result` schema（附录 A **schema 2.0**）。
   * 只有 test / pre_check 且 succeeded 的 runner 有 result；deploy / clean 无产物（404）。
   */
  async getRunnerResult(taskId: string, seq: number, query: { attempt?: number } = {}): Promise<Result> {
    await delay(90)
    const task = findTask(taskId)
    const runner = findRunner(task, seq, query.attempt)
    if (!['test', 'pre_check'].includes(runner.role)) {
      throw new ApiClientError(404, {
        code: 'NOT_FOUND',
        message: `deploy / clean 角色没有 result.json（seq=${seq}）`,
        detail: { produced: [] },
        retryable: false,
      })
    }
    if (runner.status !== 'succeeded' && runner.status !== 'failed') {
      throw new ApiClientError(404, {
        code: 'RESULT_MISSING',
        message: '该 runner 还没有产物（未跑到或被跳过）',
        detail: { produced: [] },
        retryable: false,
      })
    }
    const started = runner.started_at ? new Date(runner.started_at).getTime() : null
    const finished = runner.finished_at ? new Date(runner.finished_at).getTime() : null
    const base = {
      schema_version: '2.0',
      task_id: task.id,
      attempt_no: runner.attempt_no,
      runner_seq: runner.seq,
      runner: { name: runner.runner_name, version: runner.runner_version, image_ref: runner.image_ref },
      status: runner.status === 'failed' ? ('failed' as const) : ('succeeded' as const),
      started_at: runner.started_at ?? undefined,
      finished_at: runner.finished_at ?? undefined,
      duration_ms: started != null && finished != null ? finished - started : undefined,
      workload: { model_name: 'Qwen3-32B', dataset: 'gsm8k', input_len: 512, output_len: 128, concurrency: 8 },
      artifacts: [{ name: 'raw_results', path: 'raw/results.json', size_bytes: 2_048 }],
      error: runner.error ?? null,
    }

    if (runner.runner_name === 'endpoint-probe') {
      return { ...base, metrics: [], notes: '探活只回答服务能否出 token，不产出指标。' }
    }

    if (runner.runner_name === 'aisbench-perf') {
      const metrics: ResultMetric[] = []
      for (const [inputLen, concurrency] of [
        [512, 1],
        [4096, 8],
      ] as const) {
        const labels = { input_len: inputLen, output_len: 128, concurrency }
        metrics.push(
          { name: 'ttft', value: inputLen === 512 ? 82.4 : 143.7, unit: 'ms', statistic: 'p95', sample_size: 64, labels },
          { name: 'tpot', value: inputLen === 512 ? 18.6 : 21.4, unit: 'ms', statistic: 'mean', sample_size: 64, labels },
          {
            name: 'throughput',
            value: inputLen === 512 ? 1482.6 : 1290.2,
            unit: 'tokens_per_s',
            statistic: 'mean',
            sample_size: 64,
            labels,
          },
        )
      }
      return { ...base, metrics, notes: '压测组合：input_len × concurrency；同一组参数靠 labels 区分。' }
    }

    const metrics: ResultMetric[] = [
      { name: 'accuracy', value: 0.8421, unit: 'score', statistic: 'mean', sample_size: 200, labels: { dataset: 'gsm8k', limit: 200 } },
      { name: 'accuracy', value: 0.7355, unit: 'score', statistic: 'mean', sample_size: 200, labels: { dataset: 'mmlu', limit: 200 } },
      { name: 'latency', value: 412.8, unit: 'ms', statistic: 'p95', sample_size: 200, labels: { dataset: 'gsm8k', limit: 200 } },
      { name: 'sample_count', value: 200, unit: 'count', statistic: 'count', sample_size: 200, labels: { dataset: 'gsm8k', limit: 200 } },
    ]
    return { ...base, metrics, notes: '逐数据集 accuracy；指标名不编码维度，维度在 labels 里。' }
  },
  async getRunnerLogs(taskId: string, seq: number, opts: LogOptions = {}): Promise<LogChunk> {
    await delay(90)
    const task = findTask(taskId)
    const attemptNo = taskAttemptOf(task, opts.attempt)
    const runner = findRunner(task, seq, attemptNo)
    const key = `${taskId}:${attemptNo}:${seq}`
    // 与后端同口径（#178）：Pod 还没起来（pending/queued）→ 404 + reason=log_not_ready + retryable，
    // 前端渲染成「等待 Pod 就绪」的黄色态而不是红叉
    if (runner.status === 'pending' || runner.status === 'queued') {
      throw new ApiClientError(404, {
        code: 'NOT_FOUND',
        message: '日志尚未产出',
        detail: { reason: 'log_not_ready', task_id: taskId, attempt_no: attemptNo, runner_seq: seq, stream: 'stdout' },
        retryable: true,
      })
    }
    let text = state.logs[key] ?? '（该 runner 还没有日志）'
    const offset = Math.max(0, opts.offset ?? 0)

    if (runner.status === 'running' && offset > 0) {
      const tick = (state.logTicks[key] ?? 0) + 1
      state.logTicks[key] = tick
      const clock = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      text = `${text}\n[${clock}] [mock] stdout 新行 #${tick}（运行中，轮询追加）`
      state.logs[key] = text
    }

    const totalSize = text.length
    let start = Math.min(offset, totalSize)
    if (opts.tail_bytes && opts.tail_bytes > 0) {
      start = Math.max(0, totalSize - opts.tail_bytes)
      if (start > 0) {
        const nl = text.indexOf('\n', start)
        if (nl !== -1 && nl + 1 < totalSize) start = nl + 1
      }
    }
    const maxLen = opts.limit && opts.limit > 0 ? Math.min(opts.limit, 65536) : 65536
    const end = Math.min(totalSize, start + maxLen)
    const chunk = text.slice(start, end)
    return { text: chunk, start, offset: end, totalSize, coverage: null }
  },
  async getRunnerProgress(taskId: string, seq: number, query: { attempt?: number } = {}): Promise<RunnerProgressResponse> {
    await delay(50)
    const task = findTask(taskId)
    const attemptNo = taskAttemptOf(task, query.attempt)
    findRunner(task, seq, attemptNo)
    return { task_id: taskId, attempt_no: attemptNo, runner_seq: seq, progress: null }
  },

  /** #178：runner Pod 快照（mock）。pending → Pending Pod（按状态给 blocking 原因）；终态 → 无 Pod。 */
  async getRunnerPod(taskId: string, seq: number, opts: { attempt?: number } = {}): Promise<RunnerPodSnapshot> {
    await delay(60)
    const task = findTask(taskId)
    const attemptNo = taskAttemptOf(task, opts.attempt)
    const runner = findRunner(task, seq, attemptNo)
    if (runner.status === 'pending') {
      return {
        available: true,
        phase: '',
        blocking: 'job_not_submitted_or_pod_not_created',
        events: [],
      }
    }
    if (runner.status === 'queued') {
      const created = runner.started_at ? new Date(runner.started_at) : new Date()
      return {
        available: true,
        phase: 'Pending',
        blocking: 'unscheduled: Unschedulable',
        pod: {
          name: `argus-${taskId.toLowerCase()}-${attemptNo}-${seq}-mock`,
          namespace: 'argus',
          node: null,
          ready: false,
          created_at: created.toISOString(),
          queued_for_seconds: Math.max(1, Math.round((Date.now() - created.getTime()) / 1000)),
          containers: [{ name: 'runner', ready: false, reason: 'ContainerCreating', restart_count: 0 }],
        },
        events: [
          { at: new Date().toISOString(), reason: 'FailedScheduling', message: '0/1 nodes are available: 1 Insufficient nvidia.com/gpu. preemption: 0/1 nodes are available', count: 3, type: 'Warning' },
          { at: new Date().toISOString(), reason: 'Scheduled', message: 'Successfully assigned argus/argus-mock to node-1', count: 1, type: 'Normal' },
        ],
      }
    }
    if (runner.status === 'running') {
      return {
        available: true,
        phase: 'Running',
        pod: {
          name: `argus-${taskId.toLowerCase()}-${attemptNo}-${seq}-mock`,
          namespace: 'argus',
          node: 'node-1',
          ready: true,
          created_at: runner.started_at ?? null,
          queued_for_seconds: 12,
          containers: [{ name: 'runner', ready: true, restart_count: 0 }],
        },
        events: [],
      }
    }
    return { available: true, phase: '', events: [] }
  },
  async getTaskDeploy(taskId: string): Promise<DeploySnapshot> {
    await delay(90)
    const task = findTask(taskId)
    const attemptNo = task.current_attempt
    return clone(
      state.deploys[`${taskId}:${attemptNo}`] ?? { task_id: taskId, deploy: task.deploy ?? null, pods: [] },
    )
  },

  /**
   * Deploy 日志（契约 v2）：`?pod=` 可选 —— 0 个 Pod 返回 200 + 空列表 + message（排队中 / 外接模式）；
   * 1 个 Pod 直接服务；≥2 个不传 pod → 409 `pod_ambiguous`（不默默取第一个）；
   * pod 不存在 → 404 `pod_not_found`（附 `available_pods[]`）。`pods[]` 始终返回全部 Pod（页签渲染用）。
   */
  async getTaskDeployLogs(taskId: string, query: DeployLogQuery = {}): Promise<DeployLogs> {
    await delay(110)
    const task = findTask(taskId)
    const attemptNo = taskAttemptOf(task, query.attempt)
    const snapshot = state.deploys[`${taskId}:${attemptNo}`]
    const pods: DeployLogPod[] = (snapshot?.pods ?? []).map((pod, index, all) => ({
      name: pod.name,
      ready: pod.ready ?? false,
      // 故意让最后一个 Pod 重启过：这样 gap（此处不连续）在 UI 上一定看得到
      restarts: index === all.length - 1 ? 2 : (pod.restarts ?? 0),
      ...(pod.phase ? { phase: pod.phase } : {}),
      ...(pod.waiting_reason ? { waiting_reason: pod.waiting_reason } : {}),
      ...(pod.waiting_message ? { waiting_message: pod.waiting_message } : {}),
      started_at: pod.started_at ?? iso(30),
      last_seen_at: iso(0),
      // 与真实服务端同口径：单容器 Pod 的日志流是默认容器（name 为空串，文件 <pod>.log）
      containers: [{ name: '', size_bytes: 4096 }],
    }))
    const gaps: DeployLogGap[] = pods
      .filter((pod) => pod.restarts > 0)
      .map((pod) => ({ pod: pod.name, from: iso(24), to: iso(22), reason: 'pod restarted' }))

    const phase = task.deploy?.phase ?? null
    if (pods.length === 0) {
      const deploying = phase === 'queued' || phase === 'accepted' || phase === 'deploying'
      return {
        task_id: taskId,
        attempt_no: attemptNo,
        pods: [],
        entries: [],
        gaps: [],
        window: 'full',
        truncated: false,
        next_offset: 0,
        message: deploying
          ? 'Pod 还没创建，稍后会自动刷新。'
          : task.deploy
            ? 'Pod 已回收，没有可查看的日志。'
            : '外接模式，没有部署 Pod 日志。',
      }
    }

    if (pods.length >= 2 && !query.pod) {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: '请选择一个 Pod 查看日志。',
        detail: { reason: 'pod_ambiguous', available_pods: pods.map((pod) => pod.name) },
        retryable: false,
      })
    }
    const target = pods.find((pod) => pod.name === query.pod) ?? (pods.length === 1 ? pods[0] : undefined)
    if (!target) {
      throw new ApiClientError(404, {
        code: 'NOT_FOUND',
        message: `没有名为 ${query.pod} 的 Pod`,
        detail: { reason: 'pod_not_found', available_pods: pods.map((pod) => pod.name) },
        retryable: false,
      })
    }

    // 日志行按 (task, attempt, pod) 持久化：游标 offset 才有稳定的行号语义；运行中轮询时追加新行
    const streamKey = `${taskId}:${attemptNo}#${target.name}`
    const lines = state.deployLogLines[streamKey] ?? deployLogSeed(target.name, task.name)
    state.deployLogLines[streamKey] = lines
    const offset = query.tail_lines ? 0 : (query.offset ?? 0)
    if (!isTerminalTask(task.status) && !query.tail_lines && offset > 0) {
      const tick = (state.deployLogTicks[streamKey] ?? 0) + 1
      state.deployLogTicks[streamKey] = tick
      const clock = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      lines.push(`${clock} [main] [mock] 新日志行 #${tick}（运行中，轮询追加）`)
    }
    const tail = query.tail_lines && query.tail_lines > 0 ? lines.slice(-query.tail_lines) : lines
    const overlap = !query.tail_lines && query.overlap
      ? Math.max(0, Math.min(10, query.overlap))
      : 0
    const start = query.tail_lines ? 0 : Math.max(0, offset - overlap)
    const limit = query.limit ?? 200
    const slice = tail.slice(start, start + limit)
    const next = start + slice.length
    const entries: DeployLogEntry[] =
      slice.length > 0
        ? [
            {
              pod: target.name,
              container: '',
              offset: start,
              line_count: slice.length,
              text: slice.join('\n'),
            },
          ]
        : []

    return {
      task_id: taskId,
      attempt_no: attemptNo,
      pods,
      entries,
      gaps,
      window: query.tail_lines && query.tail_lines > 0 ? 'tail' : 'full',
      truncated: next < tail.length,
      next_offset: next < tail.length ? next : 0,
      // 可读布局下 deploy runner 的日志目录（与真实服务端同一形态）
      log_dir: 'runners/service-deploy-1a2b3c/logs',
    }
  },
  async getTaskReport(taskId: string): Promise<Report> {
    await delay(120)
    const task = findTask(taskId)
    const attemptNo = task.current_attempt
    // 契约：报告在 task_finished 之后异步生成；未终态时 404 + Retry-After（C-7.2）。
    if (!isTerminalTask(task.status)) {
      throw new ApiClientError(404, {
        code: 'NOT_FOUND',
        message: `报告尚未生成：Task 当前是 ${task.status}，终态后才会写出 report.json`,
        detail: { retry_after_seconds: 5 },
        retryable: true,
      })
    }
    const runners = state.attemptRunners[`${taskId}:${attemptNo}`] ?? []
    const rows: ReportRunner[] = runners.map((runner) => ({
      seq: runner.seq,
      name: runner.name,
      role: runner.role,
      status: runner.status,
      exports_ref: runner.exports_ref ?? null,
      result_ref: runner.result_ref ?? null,
      duration_ms:
        runner.started_at && runner.finished_at
          ? new Date(runner.finished_at).getTime() - new Date(runner.started_at).getTime()
          : null,
    }))
    const counts: ReportCounts = {
      total: rows.length,
      succeeded: rows.filter((r) => r.status === 'succeeded').length,
      failed: rows.filter((r) => r.status === 'failed').length,
      skipped: rows.filter((r) => r.status === 'skipped').length,
      canceled: rows.filter((r) => r.status === 'canceled').length,
    }
    const failures: ReportFailure[] = runners
      .filter((runner) => runner.status === 'failed' && runner.error)
      .map((runner) => ({
        seq: runner.seq,
        name: runner.name,
        error_code: runner.error?.code ?? 'RUNNER_NONZERO_EXIT',
        reason: runner.error?.message ?? 'runner 失败',
      }))
    return {
      task_id: task.id,
      attempt_no: attemptNo,
      status: task.status,
      counts,
      runners: rows,
      failures,
      cleanup_failed: false,
      truncated: false,
    }
  },
  async getTaskReportMd(taskId: string): Promise<string> {
    await delay(100)
    const task = findTask(taskId)
    // 同域方法直接调用；对象在调用时已初始化，`!` 只是绕过 Partial 的可选标记。
    const report = await artifactsHandlers.getTaskReport!(taskId)
    const lines = [
      `# ${task.id} · ${task.name}`,
      '',
      `- 状态：${task.status}`,
      `- 提交人：${task.submitted_by}`,
      `- attempt：#${report.attempt_no}`,
      '',
      '## runner 统计',
      '',
      `| 总数 | 成功 | 失败 | 跳过 | 取消 |`,
      `| --- | --- | --- | --- | --- |`,
      `| ${report.counts.total} | ${report.counts.succeeded} | ${report.counts.failed} | ${report.counts.skipped} | ${report.counts.canceled} |`,
      '',
      '## 失败',
      '',
      ...(report.failures.length === 0
        ? ['无。']
        : report.failures.map((f) => `- seq ${f.seq} ${f.name}：${f.reason}（${f.error_code}）`)),
    ]
    return lines.join('\n')
  },

  /* ---------------------------------------------------------------- Execution Profile */
}
