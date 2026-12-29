/**
 * mockApi 的「身份、用户目录、PAT、管理台（共享挂载 / 集群 / 密钥 / 审计 / 概览）与队列快照」部分；各域合并成完整的 Api（见 ../mock.ts）。
 */
import type { Api } from '../contract'
import { auditLog, clone, delay, isTerminalTask, mockPodGroups, mockPoolStatus, mockRoleOverride, mockTokens, notFound, nowIso, paginate, sharedMountValidation, state, validateSharedMount } from './core'
import type { AdminCluster, AdminSecret, ApiToken, ApiTokenCreated, AuditEntry, AuditQuery, Cluster, ClusterWrite, DashboardStats, Identity, Meta, Page, PodGroupsStatus, PoolStatus, QueueStatus, SecretWrite, SharedMount, SharedMountPatch, SharedMountWrite, UserDirectoryEntry, WaitingReasonCounts, WaitingTask } from '../types'
import { ApiClientError, getCurrentUser } from '../client'
import { applyIdentity } from '../auth'

export const identityAdminHandlers: Pick<Api,
    | 'getIdentity'
    | 'listUsers'
    | 'listTokens'
    | 'createToken'
    | 'revokeToken'
    | 'getMeta'
    | 'listAdminSharedMounts'
    | 'createAdminSharedMount'
    | 'updateAdminSharedMount'
    | 'deleteAdminSharedMount'
    | 'listAdminClusters'
    | 'createAdminCluster'
    | 'updateAdminCluster'
    | 'deleteAdminCluster'
    | 'listAdminSecrets'
    | 'createAdminSecret'
    | 'listAudit'
    | 'getDashboardStats'
    | 'listClusters'
    | 'getQueueStatus'
    | 'getPool'
    | 'getPodGroups'
  > = {
  async getIdentity(): Promise<Identity> {
    await delay(80)
    // 默认 dev 模式（无 csrf_token → 不跳登录）。
    const override = mockRoleOverride()
    if (override) {
      const identity: Identity = {
        user: `mock-${override}`,
        role: override,
        csrf_token: 'mock-csrf-token',
        groups: [`argus-${override}`],
      }
      applyIdentity(identity)
      return identity
    }
    const identity: Identity = { user: getCurrentUser(), role: 'operator' }
    applyIdentity(identity)
    return identity
  },

  /** 用户展示名目录（issue #322）：mock 种子用户，保证 VITE_USE_MOCK=1 下可验收。 */
  async listUsers(subs?: string[]): Promise<UserDirectoryEntry[]> {
    await delay(60)
    const directory: UserDirectoryEntry[] = [
      { sub: 'u1234567', display_name: '张三' },
      { sub: 'u7654321', display_name: '李四' },
      { sub: 'dev', display_name: '本地开发者' },
    ]
    if (subs && subs.length > 0) {
      const want = new Set(subs)
      return directory.filter((it) => want.has(it.sub))
    }
    return directory
  },

  /* 访问令牌 PAT（D-79）：mock 内存态，用于前端联调（创建 → 明文只回一次 → 吊销） */
  async listTokens(): Promise<ApiToken[]> {
    await delay(60)
    return [...mockTokens].sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
  },
  async createToken(name: string, expiresInDays?: number): Promise<ApiTokenCreated> {
    await delay(80)
    const days = expiresInDays ?? 90
    const created = new Date()
    const expires = new Date(created.getTime() + days * 24 * 3600 * 1000)
    // mock 明文同样只回一次：预览可复算，明文不落地
    const rand = Array.from({ length: 64 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('')
    const token = `ag_pat_${rand}`
    const row: ApiToken = {
      id: `at_${created.getTime()}_${Math.random().toString(16).slice(2, 14)}`,
      name,
      preview: token.slice(0, 12),
      created_at: created.toISOString(),
      last_used_at: null,
      expires_at: expires.toISOString(),
      revoked_at: null,
    }
    mockTokens.push(row)
    return { id: row.id, token, name, created_at: row.created_at, expires_at: row.expires_at }
  },
  async revokeToken(id: string): Promise<ApiToken> {
    await delay(60)
    const row = mockTokens.find((t) => t.id === id)
    if (!row) {
      throw new ApiClientError(404, { code: 'NOT_FOUND', message: '令牌不存在', retryable: false })
    }
    row.revoked_at = new Date().toISOString()
    return { ...row }
  },
  async getMeta(): Promise<Meta> {
    await delay(40)
    return {
      version: 'v0.0.0-mock',
      api_version: 'v1',
      features: {
        dry_run: true,
        events_history: true,
        report_md: true,
        deploy_state: true,
        queue_status: true,
      },
    }
  },
  async listAdminSharedMounts(): Promise<SharedMount[]> {
    await delay(90)
    return clone(state.sharedMounts)
  },
  async createAdminSharedMount(body: SharedMountWrite): Promise<SharedMount> {
    await delay(160)
    const issues = validateSharedMount(body, null)
    if (issues.length > 0) throw sharedMountValidation(issues)
    const mount: SharedMount = {
      name: body.name.trim(),
      mount_path: body.mount_path.trim(),
      alias_paths: (body.alias_paths ?? []).map((p) => p.trim()).filter(Boolean),
      claim_name: body.claim_name.trim(),
      read_only: body.read_only ?? true,
      enabled: body.enabled ?? true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
    state.sharedMounts.push(mount)
    return clone(mount)
  },
  async updateAdminSharedMount(name: string, body: SharedMountPatch): Promise<SharedMount> {
    await delay(160)
    const current = state.sharedMounts.find((mount) => mount.name === name)
    if (!current) notFound(`共享挂载 ${name}`)
    const merged: SharedMountWrite = {
      name,
      mount_path: body.mount_path ?? current.mount_path,
      alias_paths: body.alias_paths ?? current.alias_paths,
      claim_name: body.claim_name ?? current.claim_name,
      read_only: body.read_only ?? current.read_only,
      enabled: body.enabled ?? current.enabled,
    }
    // 校验时把"自己"排除掉，否则改自己会撞自己的路径
    const issues = validateSharedMount(merged, name)
    if (issues.length > 0) throw sharedMountValidation(issues)
    Object.assign(current, {
      mount_path: merged.mount_path.trim(),
      alias_paths: (merged.alias_paths ?? []).map((p) => p.trim()).filter(Boolean),
      claim_name: merged.claim_name.trim(),
      read_only: merged.read_only ?? current.read_only,
      enabled: merged.enabled ?? current.enabled,
      updated_at: new Date().toISOString(),
    })
    return clone(current)
  },
  async deleteAdminSharedMount(name: string): Promise<void> {
    await delay(140)
    const index = state.sharedMounts.findIndex((mount) => mount.name === name)
    // 重复删 404（契约）
    if (index < 0) notFound(`共享挂载 ${name}`)
    state.sharedMounts.splice(index, 1)
  },

  /* ---------------------------------------------------------------- 部署 YAML 库（D-89） */
  async listAdminClusters(): Promise<AdminCluster[]> {
    await delay(90)
    return clone(state.adminClusters)
  },
  async createAdminCluster(body: ClusterWrite): Promise<AdminCluster> {
    await delay(160)
    if (state.adminClusters.some((cluster) => cluster.name === body.name)) {
      throw new ApiClientError(409, { code: 'CONFLICT', message: `集群「${body.name}」已存在`, retryable: false })
    }
    const created: AdminCluster = {
      name: body.name,
      api_server: body.api_server,
      kubeconfig_key: body.kubeconfig_key ?? `${body.name}.kubeconfig`,
      description: body.description ?? null,
      last_check_at: nowIso(),
      last_check_result: 'ok',
    }
    state.adminClusters = [...state.adminClusters, created]
    state.clusters = [...state.clusters, { name: created.name, api_server: created.api_server, description: created.description }]
    auditLog('cluster.create', 'cluster', created.name)
    return clone(created)
  },
  async updateAdminCluster(name: string, body: ClusterWrite): Promise<AdminCluster> {
    await delay(160)
    const index = state.adminClusters.findIndex((cluster) => cluster.name === name)
    if (index < 0) notFound(`集群 ${name}`)
    const updated: AdminCluster = {
      ...(state.adminClusters[index] as AdminCluster),
      ...body,
      name: body.name || name,
    }
    state.adminClusters = state.adminClusters.map((cluster, i) => (i === index ? updated : cluster))
    auditLog('cluster.update', 'cluster', updated.name)
    return clone(updated)
  },
  async deleteAdminCluster(name: string): Promise<void> {
    await delay(160)
    const referenced = state.profiles.filter((profile) => profile.cluster === name)
    if (referenced.length > 0) {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: `集群「${name}」仍被 ${referenced.length} 个 Profile 引用`,
        detail: { profiles: referenced.map((profile) => profile.name) },
        retryable: false,
      })
    }
    state.adminClusters = state.adminClusters.filter((cluster) => cluster.name !== name)
    state.clusters = state.clusters.filter((cluster) => cluster.name !== name)
    auditLog('cluster.delete', 'cluster', name)
  },
  async listAdminSecrets(): Promise<AdminSecret[]> {
    await delay(90)
    return clone(state.secrets)
  },
  async createAdminSecret(body: SecretWrite): Promise<AdminSecret> {
    await delay(160)
    const created: AdminSecret = { ...body, description: body.description ?? null }
    state.secrets = [...state.secrets, created]
    auditLog('secret.register', 'secret', created.name)
    return clone(created)
  },
  async listAudit(query: AuditQuery = {}): Promise<Page<AuditEntry>> {
    await delay(90)
    const filtered = state.audit
      .filter((entry) => (query.action ? entry.action === query.action : true))
      .slice()
      .sort((a, b) => b.at.localeCompare(a.at))
    return paginate(clone(filtered), query.cursor, query.limit ?? 50)
  },
  async getDashboardStats(): Promise<DashboardStats> {
    await delay(120)
    const tasks = Object.values(state.tasks)
    const active = tasks.filter((t) => !isTerminalTask(t.status))
    const terminal = tasks.filter((t) => isTerminalTask(t.status))
    const succeeded = terminal.filter((t) => t.status === 'succeeded').length
    // 口径与 real.ts / 排队条对齐：只数 status=queued 的 runner 行，不含 pending/running
    const queuedRunners = active.reduce((sum, t) => {
      const runners = state.attemptRunners[`${t.id}:${t.current_attempt}`] ?? []
      return sum + runners.filter((r) => r.status === 'queued').length
    }, 0)
    const dayAgo = Date.now() - 24 * 3600 * 1000
    const failed24h = tasks.filter(
      (t) =>
        ['failed', 'service_unavailable'].includes(t.status) &&
        new Date(t.submitted_at).getTime() >= dayAgo,
    ).length
    return {
      active_tasks: active.length,
      queued_runners: queuedRunners,
      failed_24h: failed24h,
      success_rate: terminal.length === 0 ? null : succeeded / terminal.length,
      total_tasks: tasks.length,
      runner_count: state.runners.filter((r) => !r.retired).length,
    }
  },
  async listClusters(): Promise<Cluster[]> {
    await delay(80)
    return clone(state.clusters)
  },
  async getQueueStatus(): Promise<QueueStatus> {
    await delay(90)
    const waitingRunners: WaitingTask[] = []
    for (const task of Object.values(state.tasks)) {
      if (isTerminalTask(task.status)) continue
      for (const runner of state.attemptRunners[`${task.id}:${task.current_attempt}`] ?? []) {
        if (runner.status !== 'queued') continue
        waitingRunners.push({
          task_id: task.id,
          attempt_no: runner.attempt_no,
          seq: runner.seq,
          name: runner.name,
          status: runner.status,
          waiting_reason: runner.waiting_reason ?? 'slot_waiting',
        })
      }
    }
    const byReason: WaitingReasonCounts = {
      slot_waiting: 0,
      global_limit: 0,
      queue_full: 0,
      insufficient_resources: 0,
      gang_pending: 0,
    }
    for (const runner of waitingRunners) byReason[runner.waiting_reason] += 1

    const active = Object.values(state.tasks).filter((t) => t.status === 'running').length
    return {
      generated_at: nowIso(),
      slots: {
        concurrency_max: 20,
        active,
        available: Math.max(0, 20 - active),
        endpoints: [],
      },
      waiting: { total: waitingRunners.length, by_reason: byReason, runners: waitingRunners },
      volcano: {
        available: true,
        stale: false,
        detail: null,
        queues: [
          {
            name: 'npu-batch',
            state: 'Open',
            pending_jobs: 6,
            longest_wait_seconds: 1080,
            // 契约：reason 是 PodGroup conditions[-1].message 原文，平台不翻译
            reason: '0/8 nodes are available: 8 Insufficient nvidia.com/npu.',
          },
          {
            name: 'gpu-shared',
            state: 'Open',
            pending_jobs: 4,
            longest_wait_seconds: 2460,
            reason:
              'PodGroup default/gpu-batch-7g2kd is Pending: minMember 4 > running 0; 0/1 nodes are available: 1 insufficient nvidia.com/gpu.',
          },
        ],
      },
    }
  },
  async getPool(): Promise<PoolStatus> {
    await delay(90)
    return mockPoolStatus()
  },
  async getPodGroups(): Promise<PodGroupsStatus> {
    await delay(90)
    return mockPodGroups()
  },
}
