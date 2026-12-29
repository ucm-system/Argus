/**
 * mockApi 的「Task 列表 / 详情 / 取消 / 跳过 / 重试 / clean 重放 / attempt 与提交、事件历史」部分；各域合并成完整的 Api（见 ../mock.ts）。
 */
import type { Api } from '../contract'
import { ATTEMPT_MAX, EVENT_HISTORY_PAGE, auditLog, buildRunners, clone, countsOf, delay, endpointOf, filterTasks, findRunner, findTask, isTerminalTask, mockServices, nextTaskId, nowIso, paginate, pushEvent, resolveRunnerSeeds, runnerLog, runnerNameOf, runnersOf, startLive, state, summarizeTask, taskAttemptOf, validateManifest } from './core'
import { ApiClientError, getCurrentUser } from '../client'
import type { Attempt, CancelResult, CleanReplayAccepted, DryRunResult, Endpoint, FacetBucket, ManifestSnapshot, Page, RunnerExecution, RunnerStatus, SkipAccepted, SubmitResult, Task, TaskDetail, TaskEvent, TaskFacets, TaskFacetsQuery, TaskListQuery, TaskManifest, TaskRetryAccepted } from '../types'

export const tasksHandlers: Pick<Api,
    | 'listTasks'
    | 'listTaskFacets'
    | 'getTask'
    | 'getTaskManifest'
    | 'cancelTask'
    | 'skipRunner'
    | 'retryTask'
    | 'replayClean'
    | 'listTaskAttempts'
    | 'listTaskRunners'
    | 'getTaskRunner'
    | 'submitTask'
    | 'dryRun'
    | 'getEventsHistory'
  > = {
  async listTasks(query: TaskListQuery = {}): Promise<Page<Task>> {
    await delay()
    const filtered = filterTasks(query).map(summarizeTask)

    // offset 分页（UI）：回 total / page / page_size，next_cursor 恒为 null（D-61）
    if (query.page != null) {
      const pageSize = query.page_size ?? 20
      const page = Math.max(1, query.page)
      const start = (page - 1) * pageSize
      const slice = filtered.slice(start, start + pageSize)
      return {
        items: slice,
        next_cursor: null,
        has_more: start + slice.length < filtered.length,
        total: filtered.length,
        page,
        page_size: pageSize,
      }
    }

    return paginate(filtered, query.cursor, query.limit ?? 50)
  },

  /**
   * 表头列筛选的候选值（D-61 / 07 §5.1）。v2 维度：status / submitter / runner（kind 已取消）。
   * facet 语义：算某一维度的计数时，只应用其它维度的过滤，不应用自己那维。
   */
  async listTaskFacets(query: TaskFacetsQuery = {}): Promise<TaskFacets> {
    await delay(60)
    const count = (
      dimension: keyof TaskFacetsQuery,
      keyOf: (task: TaskDetail) => string[],
    ): FacetBucket[] => {
      const others: TaskFacetsQuery = { ...query }
      delete others[dimension]
      const buckets = new Map<string, number>()
      for (const task of filterTasks(others)) {
        for (const value of keyOf(task)) buckets.set(value, (buckets.get(value) ?? 0) + 1)
      }
      return [...buckets.entries()]
        .map(([value, n]) => ({ value, count: n }))
        .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
    }

    return {
      status: count('status', (task) => [task.status]),
      submitter: count('submitter', (task) => [task.submitted_by]),
      runner: count('runner', (task) =>
        [...new Set((state.attemptRunners[`${task.id}:${task.current_attempt}`] ?? []).map((r) => r.runner_name))].filter(
          Boolean,
        ),
      ),
    }
  },
  async getTask(id: string): Promise<TaskDetail> {
    await delay()
    return clone(findTask(id))
  },

  /** 提交原文快照（C-8.2）：mock 在 submitTask / 种子任务构造时留存一份 */
  async getTaskManifest(id: string): Promise<ManifestSnapshot> {
    await delay()
    const manifest = state.manifests[id]
    if (!manifest) {
      throw new ApiClientError(404, { code: 'NOT_FOUND', message: 'Task 不存在或快照缺失', retryable: false })
    }
    return { task_id: id, manifest: clone(manifest), resolved: null }
  },
  async cancelTask(id: string): Promise<CancelResult> {
    await delay()
    const task = findTask(id)
    if (isTerminalTask(task.status)) {
      throw new ApiClientError(409, { code: 'CONFLICT', message: 'Task 已经是终态，无法取消', retryable: false })
    }
    if (task.status !== 'cancelling') {
      task.status = 'cancelling'
      pushEvent(id, 'state_changed', 'running', 'cancelling', { attempt_no: task.current_attempt })
      // clean 收口后再落 canceled（§7.6）；mock 里 1.2s 后 step() 完成
      setTimeout(() => startLive(id), 300)
    }
    return { task_id: id, status: task.status }
  },

  /**
   * 手动跳过单个 runner（D-84）：pending|queued|preparing|running → skipped(manual_skip)，Task 继续。
   * 已 skipped → 200（applied=false）；其他终态 / Task 终态 → 409；clean → 409 clean_not_skippable。
   * 跳过后若下一条是 pending，mock 里 1s 后把它推进到 running（演示管道照常推进）。
   */
  async skipRunner(id: string, seq: number, opts: { attempt?: number } = {}): Promise<SkipAccepted> {
    await delay()
    const task = findTask(id)
    const attemptNo = taskAttemptOf(task, opts.attempt)
    if (isTerminalTask(task.status)) {
      throw new ApiClientError(409, { code: 'CONFLICT', message: 'Task 已经是终态，无法跳过 runner', retryable: false })
    }
    const runner = findRunner(task, seq, attemptNo)
    if (runner.role === 'clean') {
      throw new ApiClientError(409, {
        code: 'CONFLICT', message: '清理是任务收尾步骤，不能跳过', retryable: false,
        detail: { reason: 'clean_not_skippable', seq },
      })
    }
    if (runner.status === 'skipped' && runner.status_reason === 'manual_skip') {
      return { task_id: id, attempt_no: attemptNo, seq, status: 'skipped', reason: 'manual_skip', applied: false }
    }
    if (['succeeded', 'failed', 'skipped', 'canceled'].includes(runner.status)) {
      throw new ApiClientError(409, { code: 'CONFLICT', message: `runner 已是终态 ${runner.status}，不能跳过`, retryable: false })
    }
    const prev = runner.status
    runner.status = 'skipped'
    runner.status_reason = 'manual_skip'
    runner.waiting_reason = null // kernel 落终态时清 waiting_reason；skipped 节点不该再显示排队原因
    runner.finished_at = nowIso()
    pushEvent(id, 'runner_finished', prev, 'skipped', { attempt_no: attemptNo, runner_seq: seq, reason: 'manual_skip' })
    // 管道推进：下一条 pending → queued → 1s 后 running（与 startLive 的推进节奏一致）
    const next = (state.attemptRunners[`${id}:${attemptNo}`] ?? []).find((r) => r.seq === seq + 1)
    if (next && next.status === 'pending') {
      next.status = 'queued'
      pushEvent(id, 'runner_started', 'pending', 'queued', { attempt_no: attemptNo, runner_seq: next.seq })
      setTimeout(() => {
        if (next.status === 'queued') {
          next.status = 'running'
          next.started_at = nowIso()
          pushEvent(id, 'state_changed', 'queued', 'running', { attempt_no: attemptNo, runner_seq: next.seq })
        }
      }, 1000)
    }
    return { task_id: id, attempt_no: attemptNo, seq, status: 'skipped', reason: 'manual_skip', applied: true }
  },

  /**
   * 整 Task 重试（§7.8 / D-69）：新 attempt 全量重跑含 fresh deploy；历史 attempt 不覆盖。
   * 409 CONFLICT = 仍在执行；409 ATTEMPT_EXHAUSTED = 达上限（AG_ATTEMPT_MAX，默认 3）。
   */
  async retryTask(id: string): Promise<TaskRetryAccepted> {
    await delay(200)
    const task = findTask(id)
    if (!isTerminalTask(task.status)) {
      throw new ApiClientError(409, { code: 'CONFLICT', message: 'Task 还在执行，不能重试（等待终态）', retryable: false })
    }
    if (task.current_attempt >= ATTEMPT_MAX) {
      throw new ApiClientError(409, {
        code: 'ATTEMPT_EXHAUSTED',
        message: `attempt 已达上限（${ATTEMPT_MAX}），不能再重试`,
        retryable: false,
        detail: { attempt_max: ATTEMPT_MAX },
      })
    }
    const attemptNo = task.current_attempt + 1
    // 输入快照原样重用（落档 attempts/<n>/input/）；release 名按 (task_id, attempt_no) 重新派生（fresh deploy）
    const seeds = (state.attemptRunners[`${task.id}:1`] ?? []).map((runner) => ({
      name: runner.name,
      runner: runner.runner_name,
      role: runner.role,
      status: 'pending' as RunnerStatus,
      input: undefined,
      timeoutSeconds: runner.timeout_seconds,
    }))
    const runners = buildRunners(task.id, attemptNo, seeds)
    state.attemptRunners[`${task.id}:${attemptNo}`] = runners

    task.current_attempt = attemptNo
    task.status = 'queued'
    task.started_at = null
    task.finished_at = null
    task.error = null
    task.runner_counts = countsOf(runners)
    task.attempts.push({
      task_id: task.id,
      attempt_no: attemptNo,
      status: 'running',
      trigger: 'retry',
      input_ref: `attempts/${attemptNo}/input/`,
      exports_ref: `attempts/${attemptNo}/exports/`,
      deploy_state_ref: task.deploy ? `attempts/${attemptNo}/deploy-state.json` : null,
      error: null,
      started_at: null,
      finished_at: null,
    })
    if (task.deploy) {
      // fresh deploy：新 release 名、phase 归零
      task.deploy.release_name = `arg-${(task.id + String(attemptNo)).replace(/[^a-z0-9]/gi, '').padEnd(12, '0').slice(0, 12)}`
      task.deploy.phase = 'queued'
      task.deploy.genet_status = 'pending-install'
      task.deploy.waited_seconds = 0
      task.deploy.endpoint = null
      task.deploy.uninstall = null
      task.deploy.queued_at = nowIso()
      task.deploy.ready_at = null
      state.deploys[`${task.id}:${attemptNo}`] = clone({
        task_id: task.id,
        deploy: task.deploy,
        pods: [],
        deploy_timeout_seconds: 259200,
      })
      task.endpoint = null
    }

    for (const runner of runners) {
      state.logs[`${task.id}:${attemptNo}:${runner.seq}`] = runnerLog(
        { name: runner.name, runner: runner.runner_name, role: runner.role, status: 'pending' },
        null,
      )
    }
    pushEvent(task.id, 'submitted', null, 'queued', {
      attempt_no: attemptNo,
      payload: { trigger: 'retry', attempt_no: attemptNo },
    })
    auditLog('task.retry', 'task', task.id, { attempt_no: attemptNo })
    setTimeout(() => startLive(task.id), 600)
    return { task_id: task.id, attempt_no: attemptNo, status: 'queued' }
  },

  /** `POST /tasks/{id}/clean`：重放 service-clean（mock：把该 Task 名下的服务从清单隐藏）。 */
  async replayClean(id: string, opts: { attempt?: number; force?: boolean } = {}): Promise<CleanReplayAccepted> {
    await delay(160)
    const task = findTask(id)
    if (!isTerminalTask(task.status)) {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: 'Task 仍在执行，不能重放清理',
        retryable: false,
        detail: { reason: 'task_running', task_id: id, status: task.status },
      })
    }
    if (!task.deploy) {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: 'Task 没有部署记录，不能重放清理',
        retryable: false,
        detail: { reason: 'no_deploy', task_id: id },
      })
    }
    const attemptNo = taskAttemptOf(task, opts.attempt)
    const runners = runnersOf(task, attemptNo)
    const clean = runners.find((runner) => runner.role === 'clean')
    if (!clean) {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: '该 Task 没有可清理的部署资源',
        retryable: false,
        detail: { reason: 'nothing_to_clean', task_id: id, attempt_no: attemptNo },
      })
    }
    if (clean.status === 'succeeded' && !opts.force) {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: '清理已完成，如需再次清理请显式 force',
        retryable: false,
        detail: { reason: 'clean_already_verified', task_id: id, attempt_no: attemptNo },
      })
    }
    for (const svc of mockServices().items) {
      if (svc.task_id === id && !state.removedServices.includes(svc.name)) state.removedServices.push(svc.name)
    }
    auditLog('task.clean_replay', 'task', id, { attempt_no: attemptNo })
    return {
      task_id: id,
      attempt_no: attemptNo,
      runner: {
        seq: Math.max(0, ...runners.map((runner) => runner.seq)) + 1,
        name: 'service-clean-replay',
        runner_name: clean.runner_name,
        status: 'queued',
      },
    }
  },
  async listTaskAttempts(taskId: string): Promise<Attempt[]> {
    await delay(80)
    return clone(findTask(taskId).attempts.slice().sort((a, b) => a.attempt_no - b.attempt_no))
  },
  async listTaskRunners(taskId: string, query: { attempt?: number } = {}): Promise<RunnerExecution[]> {
    await delay(90)
    return clone(runnersOf(findTask(taskId), query.attempt))
  },
  async getTaskRunner(taskId: string, seq: number, query: { attempt?: number } = {}): Promise<RunnerExecution> {
    await delay(90)
    return clone(findRunner(findTask(taskId), seq, query.attempt))
  },
  async submitTask(manifest: TaskManifest): Promise<SubmitResult> {
    await delay(260)
    const issues = validateManifest(manifest)
    if (issues.length > 0) {
      throw new ApiClientError(400, {
        code: 'VALIDATION_ERROR',
        // 与真后端一致：message 是给人看的一句话，细节在 detail.issues[]，trace_id 供排障
        message: '提交内容未通过校验',
        detail: { issues },
        retryable: false,
        trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
      })
    }

    const body = manifest.task
    const taskId = nextTaskId()
    state.manifests[taskId] = clone(manifest)
    const seeds = resolveRunnerSeeds(manifest)
    const attemptNo = 1
    const runners = buildRunners(taskId, attemptNo, seeds)
    state.attemptRunners[`${taskId}:${attemptNo}`] = runners

    const endpoint: Endpoint | null = body.service
      ? endpointOf(body.service.url, body.service.model_name ?? 'Qwen3-32B', 'service')
      : null

    const detail: TaskDetail = {
      id: taskId,
      // D-78：name 可选——留空时用 Task ID 作默认名（与后端 buildPipeline 同规则）
      name: body.name?.trim() || taskId,
      status: 'submitted',
      submitted_by: getCurrentUser(),
      submitted_at: nowIso(),
      started_at: null,
      finished_at: null,
      endpoint,
      deploy: body.deploy
        ? {
            runner: body.deploy.runner,
            version: body.deploy.version,
            input: body.deploy.input ?? '',
            spec_digest: 'sha256:mock',
            namespace: null,
            release_name: null,
            deploy_state_ref: `attempts/1/deploy-state.json`,
            phase: null, // runner 未启动时为 null（契约）
            genet_status: null,
            reason: null,
            waited_seconds: 0,
            pod_count: null,
            label_selector: null,
            queue: null,
            endpoint: null,
            queued_at: nowIso(),
            ready_at: null,
            cancel_requested_at: null,
            failure: null,
            uninstall: null,
          }
        : null,
      env: body.env ?? {},
      secret_env: Object.entries(body.secrets ?? {}).map(([name, secret_ref]) => ({ name, secret_ref })),
      error: null,
      retry_of: null,
      current_attempt: 0, // 202 时刻为 0（attempt 在进入 running 时创建）
      runner_counts: countsOf(runners),
      revision: 1,
      attempts: [],
      runners,
    }
    state.tasks[taskId] = detail
    state.deploys[`${taskId}:${attemptNo}`] = {
      task_id: taskId,
      deploy: detail.deploy ?? null,
      pods: [],
      deploy_timeout_seconds: 259200,
    }
    for (const runner of runners) {
      state.logs[`${taskId}:${attemptNo}:${runner.seq}`] = runnerLog(
        { name: runner.name, runner: runner.runner_name, role: runner.role, status: 'pending' },
        null,
      )
    }
    pushEvent(taskId, 'submitted', null, 'submitted', { payload: { runner_count: runners.length } })

    // 后台推进：attempt 1 创建 → runner 管道一个个跑（「提交 → 详情页 → 事件流追加」在 mock 下完整演一遍）
    setTimeout(() => {
      const created = state.tasks[taskId]
      if (!created) return
      created.current_attempt = attemptNo
      created.status = 'queued'
      created.attempts = [
        {
          task_id: taskId,
          attempt_no: attemptNo,
          status: 'running',
          trigger: 'initial',
          input_ref: `attempts/${attemptNo}/input/`,
          exports_ref: `attempts/${attemptNo}/exports/`,
          deploy_state_ref: created.deploy ? `attempts/${attemptNo}/deploy-state.json` : null,
          error: null,
          started_at: null,
          finished_at: null,
        },
      ]
      pushEvent(taskId, 'state_changed', 'submitted', 'queued', { attempt_no: attemptNo })
      setTimeout(() => {
        created.status = 'running'
        created.started_at = nowIso()
        pushEvent(taskId, 'state_changed', 'queued', 'running', { attempt_no: attemptNo })
        startLive(taskId)
      }, 1800)
    }, 1200)

    auditLog('task.submit', 'task', taskId, { runners: runners.length })
    return {
      task: { id: taskId, status: detail.status, submitted_at: detail.submitted_at, current_attempt: 0 },
      runners: runners.map((runner) => ({
        seq: runner.seq,
        name: runner.name,
        runner: runner.runner_name,
        role: runner.role,
        status: runner.status,
      })),
    }
  },
  async dryRun(manifest: TaskManifest): Promise<DryRunResult> {
    await delay(220)
    const issues = validateManifest(manifest)
    const body = manifest.task
    const previewRunners = resolveRunnerSeeds(manifest).map((seed, index) => ({
      seq: index + 1,
      name: runnerNameOf(seed),
      runner: seed.runner,
      role: seed.role ?? 'test',
      injected: seed.role === 'deploy' || seed.role === 'clean' || seed.runner === 'endpoint-probe',
    }))
    return {
      valid: issues.length === 0,
      issues,
      resolved_preview: {
        precheck: (body.precheck ?? 'auto') === 'off' ? { injected: false } : { injected: true, runner: 'endpoint-probe', version: '1.0.0' },
        runners: previewRunners,
        schema_version: '2.0',
      },
    }
  },

  /* ---------------------------------------------------------------- 报告（契约内） */
  async getEventsHistory(taskId: string, sinceSeq = 0): Promise<TaskEvent[]> {
    await delay(60)
    // 与真实服务端同一分页规则（单页 1000 条 + next_cursor/has_more），否则 mock 下永远测不到翻页
    //（2026-12 审计 P2-07）。
    const all = clone((state.events[taskId] ?? []).filter((e) => e.seq > sinceSeq).sort((a, b) => a.seq - b.seq))
    const out: TaskEvent[] = []
    let cursor = sinceSeq
    for (let page = 0; page < 50; page++) {
      const items = all.filter((e) => e.seq > cursor).slice(0, EVENT_HISTORY_PAGE)
      out.push(...items)
      const last = items[items.length - 1]
      if (items.length < EVENT_HISTORY_PAGE || !last || last.seq <= cursor) break
      cursor = last.seq
    }
    return out
  },
}
