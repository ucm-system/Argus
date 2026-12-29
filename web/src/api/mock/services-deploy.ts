/**
 * mockApi 的「服务与部署 YAML 库」部分；各域合并成完整的 Api（见 ../mock.ts）。
 */
import type { Api } from '../contract'
import { auditLog, byteLength, clone, delay, deployYamlValidation, iso, mockBlocked, mockPodGroups, mockServices, mockSha256, notFound, nowIso, state, validateDeployYamlWrite, withDeployYamlPending } from './core'
import { ApiClientError, getCurrentUser } from '../client'
import type { BlockedStatus, DeployYamlCreateRequest, DeployYamlDetail, DeployYamlEntry, DeployYamlPublishRequest, DeployYamlUpdateRequest, DeployYamlVersion, DeployYamlVersionCreateRequest, ExecutionProfile, ProfileWrite, ServiceDetail, ServicesStatus } from '../types'

export const servicesDeployHandlers: Pick<Api,
    | 'getServices'
    | 'getService'
    | 'getBlocked'
    | 'listDeployYamls'
    | 'getDeployYaml'
    | 'getDeployYamlVersion'
    | 'getPublishedDeployYaml'
    | 'createDeployYaml'
    | 'updateDeployYaml'
    | 'createDeployYamlVersion'
    | 'updateDeployYamlVersion'
    | 'discardDeployYamlVersion'
    | 'publishDeployYaml'
    | 'archiveDeployYaml'
    | 'createProfile'
    | 'updateProfile'
    | 'deleteProfile'
  > = {
  async getServices(): Promise<ServicesStatus> {
    await delay(90)
    return mockServices()
  },
  async getService(name: string): Promise<ServiceDetail> {
    await delay(120)
    const svc = mockServices().items.find((s) => s.name === name)
    if (!svc) throw new ApiClientError(404, { code: 'NOT_FOUND', message: `服务 ${name} 不存在`, retryable: false })
    return {
      ...svc,
      raw: {
        name: svc.name,
        namespace: svc.namespace,
        status: svc.status,
        chart: 'uc-stack-1.2.3',
        chart_version: '1.2.3',
        callInfo: { endpoint: svc.endpoint, model: svc.model ?? '' },
        pods: svc.pods,
      },
      podgroups: mockPodGroups().items.filter((pg) => pg.name.startsWith(svc.name)),
      events:
        svc.blocked == null
          ? []
          : [
              {
                namespace: 'genet-xl',
                reason: 'FailedScheduling',
                message: '0/8 nodes are available: 8 Insufficient huawei.com/Ascend910.',
                kind: 'Pod',
                object: `${svc.name}-engine-0`,
                count: 12,
                last_time: iso(18),
              },
            ],
      failure_message: '',
    }
  },
  async getBlocked(limit?: number): Promise<BlockedStatus> {
    await delay(90)
    const data = mockBlocked()
    const n = limit != null && Number.isFinite(limit) && limit > 0 ? limit : 50
    return { ...data, items: data.items.slice(0, n) }
  },
  async listDeployYamls(): Promise<DeployYamlEntry[]> {
    await delay(90)
    return state.deployYamls.filter((item) => !item.archived).map((item) => withDeployYamlPending(item.entry))
  },
  async getDeployYaml(entryId: string): Promise<DeployYamlDetail> {
    await delay(90)
    const item = state.deployYamls.find((row) => row.entry.id === entryId && !row.archived)
    if (!item) notFound(`部署 YAML 条目 ${entryId}`)
    // 详情只回版本元数据（不含 yaml 正文），与后端同口径
    return {
      entry: withDeployYamlPending(item.entry),
      versions: item.versions.map((v) => ({
        entry_id: v.entry_id,
        version: v.version,
        note: v.note ?? null,
        sha256: v.sha256,
        size_bytes: v.size_bytes,
        locked: v.locked,
        created_by: v.created_by,
        created_at: v.created_at,
      })),
    }
  },
  async getDeployYamlVersion(entryId: string, version: number): Promise<DeployYamlVersion> {
    await delay(90)
    const item = state.deployYamls.find((row) => row.entry.id === entryId && !row.archived)
    if (!item) notFound(`部署 YAML 条目 ${entryId}`)
    const found = item.versions.find((v) => v.version === version)
    if (!found) notFound(`部署 YAML 版本 ${entryId}@${version}`)
    return clone(found)
  },

  /** D-92：只读已发布版本的 yaml 全文（未发布 / 已归档 → 404）。 */
  async getPublishedDeployYaml(entryId: string): Promise<DeployYamlVersion> {
    await delay(90)
    const item = state.deployYamls.find((row) => row.entry.id === entryId && !row.archived)
    if (!item) notFound(`部署 YAML 条目 ${entryId}`)
    if (item.entry.published_version == null) {
      throw new ApiClientError(404, {
        code: 'NOT_FOUND',
        message: '该部署 YAML 条目还没有已发布版本',
        retryable: false,
        trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
      })
    }
    const found = item.versions.find((v) => v.version === item.entry.published_version)
    if (!found) notFound(`部署 YAML 版本 ${entryId}@${item.entry.published_version}`)
    return clone(found)
  },
  async createDeployYaml(body: DeployYamlCreateRequest): Promise<DeployYamlEntry> {
    await delay(160)
    const issues = validateDeployYamlWrite(body, body.yaml ?? '', body.note)
    if (issues.length > 0) throw deployYamlValidation(issues)
    const now = nowIso()
    // 稳定序号：取**全部行**（含已归档）的最大值 +1 —— 归档不重排、不复用（与后端 MAX(seq) 同口径）
    const seq = state.deployYamls.reduce((max, item) => Math.max(max, item.entry.seq), 0) + 1
    const id = `dye_mock_${seq}_${Math.random().toString(16).slice(2, 8)}`
    const actor = getCurrentUser()
    const entry: DeployYamlEntry = {
      id,
      seq,
      model: body.model.trim(),
      framework: body.framework.trim(),
      ucm: body.ucm.trim(),
      machine_type: body.machine_type.trim(),
      latest_version: 1,
      version_count: 1,
      published_version: null,
      published_by: null,
      published_at: null,
      created_by: actor,
      created_at: now,
      updated_by: actor,
      updated_at: now,
    }
    state.deployYamls.push({
      entry,
      versions: [
        {
          entry_id: id,
          version: 1,
          note: body.note ?? null,
          sha256: mockSha256(body.yaml),
          size_bytes: byteLength(body.yaml),
          locked: false,
          created_by: actor,
          created_at: now,
          yaml: body.yaml,
        },
      ],
    })
    return withDeployYamlPending(entry)
  },
  async updateDeployYaml(entryId: string, body: DeployYamlUpdateRequest): Promise<DeployYamlEntry> {
    await delay(160)
    const item = state.deployYamls.find((row) => row.entry.id === entryId && !row.archived)
    if (!item) notFound(`部署 YAML 条目 ${entryId}`)
    const merged = {
      model: body.model ?? item.entry.model,
      framework: body.framework ?? item.entry.framework,
      ucm: body.ucm ?? item.entry.ucm,
      machine_type: body.machine_type ?? item.entry.machine_type,
    }
    const issues = validateDeployYamlWrite(merged, null, null)
    if (issues.length > 0) throw deployYamlValidation(issues)
    Object.assign(item.entry, {
      model: merged.model.trim(),
      framework: merged.framework.trim(),
      ucm: merged.ucm.trim(),
      machine_type: merged.machine_type.trim(),
      updated_by: getCurrentUser(),
      updated_at: nowIso(),
    })
    return withDeployYamlPending(item.entry)
  },
  async createDeployYamlVersion(entryId: string, body: DeployYamlVersionCreateRequest): Promise<DeployYamlVersion> {
    await delay(160)
    const item = state.deployYamls.find((row) => row.entry.id === entryId && !row.archived)
    if (!item) notFound(`部署 YAML 条目 ${entryId}`)
    const issues = validateDeployYamlWrite(item.entry, body.yaml ?? '', body.note)
    if (issues.length > 0) throw deployYamlValidation(issues)
    const now = nowIso()
    // 追加式不可变：只 push，历史版本原样保留
    const version: DeployYamlVersion = {
      entry_id: entryId,
      version: item.entry.latest_version + 1,
      note: body.note ?? null,
      sha256: mockSha256(body.yaml),
      size_bytes: byteLength(body.yaml),
      locked: false,
      created_by: getCurrentUser(),
      created_at: now,
      yaml: body.yaml,
    }
    item.versions.push(version)
    item.entry.latest_version = version.version
    item.entry.version_count = version.version
    item.entry.updated_by = version.created_by
    item.entry.updated_at = now
    return clone(version)
  },

  /** D-99：原地修改最新且未发布过的 yaml 草稿版本；版本号不变。 */
  async updateDeployYamlVersion(entryId: string, version: number, body: DeployYamlVersionCreateRequest): Promise<DeployYamlVersion> {
    await delay(160)
    const item = state.deployYamls.find((row) => row.entry.id === entryId && !row.archived)
    if (!item) notFound(`部署 YAML 条目 ${entryId}`)
    const found = item.versions.find((v) => v.version === version)
    if (!found) notFound(`部署 YAML 版本 ${entryId}@${version}`)
    if (version !== item.entry.latest_version || found.locked) {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: found.locked ? '已发布过的版本不可修改；请追加新版本' : '只能修改最新版本；要改历史版本请追加新版本',
        detail: { reason: found.locked ? 'VERSION_LOCKED' : 'NOT_LATEST' },
        retryable: false,
        trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
      })
    }
    const issues = validateDeployYamlWrite(item.entry, body.yaml ?? '', body.note)
    if (issues.length > 0) throw deployYamlValidation(issues)
    const now = nowIso()
    const actor = getCurrentUser()
    Object.assign(found, {
      note: body.note ?? null,
      sha256: mockSha256(body.yaml),
      size_bytes: byteLength(body.yaml),
      yaml: body.yaml,
    })
    item.entry.updated_by = actor
    item.entry.updated_at = now
    return clone(found)
  },
  async discardDeployYamlVersion(entryId: string, version: number): Promise<void> {
    await delay(140)
    const item = state.deployYamls.find((row) => row.entry.id === entryId && !row.archived)
    if (!item) notFound(`部署 YAML 条目 ${entryId}`)
    const found = item.versions.find((v) => v.version === version)
    if (!found) notFound(`部署 YAML 版本 ${entryId}@${version}`)
    if (version !== item.entry.latest_version || found.locked) {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: found.locked ? '已发布过的版本不可丢弃' : '只能丢弃最新版本；历史版本不可删除',
        detail: { reason: found.locked ? 'VERSION_LOCKED' : 'NOT_LATEST' },
        retryable: false,
        trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
      })
    }
    const now = nowIso()
    const actor = getCurrentUser()
    if (item.entry.latest_version === 1) {
      // 唯一个草稿版本：丢弃 = 归档整个条目（保留行与版本，序号不复用）。
      item.archived = true
      item.entry.updated_by = actor
      item.entry.updated_at = now
      return
    }
    item.versions = item.versions.filter((v) => v.version !== version)
    item.entry.latest_version = version - 1
    item.entry.version_count = version - 1
    item.entry.updated_by = actor
    item.entry.updated_at = now
  },

  /** D-92：发布某个已存在版本（可发布旧版本 / 回滚）；追加版本不会自动发布。 */
  async publishDeployYaml(entryId: string, body: DeployYamlPublishRequest): Promise<DeployYamlEntry> {
    await delay(140)
    const item = state.deployYamls.find((row) => row.entry.id === entryId && !row.archived)
    if (!item) notFound(`部署 YAML 条目 ${entryId}`)
    if (!item.versions.some((v) => v.version === body.version)) {
      notFound(`部署 YAML 版本 ${entryId}@${body.version}`)
    }
    const target = item.versions.find((v) => v.version === body.version)
    if (target) target.locked = true
    const now = nowIso()
    const actor = getCurrentUser()
    Object.assign(item.entry, {
      published_version: body.version,
      published_by: actor,
      published_at: now,
      updated_by: actor,
      updated_at: now,
    })
    return withDeployYamlPending(item.entry)
  },
  async archiveDeployYaml(entryId: string): Promise<void> {
    await delay(140)
    const item = state.deployYamls.find((row) => row.entry.id === entryId && !row.archived)
    // 重复归档 404（契约）；归档是**软删**：行与全部版本留在 state 里，序号因此不复用
    if (!item) notFound(`部署 YAML 条目 ${entryId}`)
    item.archived = true
  },

  /* ---------------------------------------------------------------- Skill 库（D-91） */
  async createProfile(body: ProfileWrite): Promise<ExecutionProfile> {
    await delay(160)
    if (state.profiles.some((profile) => profile.name === body.name)) {
      throw new ApiClientError(409, { code: 'CONFLICT', message: `Profile「${body.name}」已存在`, retryable: false })
    }
    const created: ExecutionProfile = { ...body, mounts: [], image_pull_secrets: [] }
    state.profiles = [...state.profiles, created]
    auditLog('profile.create', 'profile', created.name)
    return clone(created)
  },
  async updateProfile(name: string, body: ProfileWrite): Promise<ExecutionProfile> {
    await delay(160)
    const index = state.profiles.findIndex((profile) => profile.name === name)
    if (index < 0) notFound(`Profile ${name}`)
    const updated: ExecutionProfile = { ...(state.profiles[index] as ExecutionProfile), ...body }
    state.profiles = state.profiles.map((profile, i) => (i === index ? updated : profile))
    auditLog('profile.update', 'profile', updated.name)
    return clone(updated)
  },
  async deleteProfile(name: string): Promise<void> {
    await delay(160)
    state.profiles = state.profiles.filter((profile) => profile.name !== name)
    auditLog('profile.delete', 'profile', name)
  },
}
