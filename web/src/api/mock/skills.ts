/**
 * mockApi 的「Skill 库（草稿与已发布）」部分；各域合并成完整的 Api（见 ../mock.ts）。
 */
import type { Api } from '../contract'
import { byteLength, clone, delay, mockListSkills, mockSha256, mockValidateSkillContent, mockValidateSkillNote, allocateMockSkillSeq, normalizeSkillMarkdown, notFound, nowIso, skillConflict, skillFileBytes, skillPackageEntries, skillValidation, skillVersionMeta, skillVersionPublished, state, validateSkillFiles, validateSkillMeta, validateSkillRefs, withSkillPending } from './core'
import { ApiClientError, getCurrentUser } from '../client'
import type { Skill, SkillCreateRequest, SkillDeprecateRequest, SkillDetail, SkillFileContent, SkillListQuery, SkillPublishRequest, SkillPublishedDetail, SkillUpdateRequest, SkillVersion, SkillVersionCreateRequest, ValidationIssue } from '../types'
import { makeZipBlob } from '@/lib/zip'

export const skillsHandlers: Pick<Api,
    | 'listSkills'
    | 'getSkill'
    | 'getSkillVersion'
    | 'createSkill'
    | 'updateSkill'
    | 'createSkillVersion'
    | 'updateSkillVersion'
    | 'discardSkillVersion'
    | 'publishSkill'
    | 'deprecateSkill'
    | 'listPublishedSkills'
    | 'getPublishedSkill'
    | 'getSkillFile'
    | 'getPublishedSkillFile'
    | 'getSkillPackageZip'
    | 'getPublishedSkillPackageZip'
  > = {
  async listSkills(query?: SkillListQuery): Promise<Skill[]> {
    await delay(90)
    return mockListSkills(query, false)
  },
  async getSkill(skillId: string): Promise<SkillDetail> {
    await delay(90)
    const item = state.skills.find((row) => row.skill.id === skillId)
    if (!item) notFound(`Skill ${skillId}`)
    return {
      skill: withSkillPending(item.skill),
      versions: item.versions.map(skillVersionMeta),
    }
  },
  async getSkillVersion(skillId: string, version: number): Promise<SkillVersion> {
    await delay(90)
    const item = state.skills.find((row) => row.skill.id === skillId)
    if (!item) notFound(`Skill ${skillId}`)
    const found = item.versions.find((v) => v.version === version)
    if (!found) notFound(`Skill 版本 ${skillId}@${version}`)
    return clone(found)
  },
  async createSkill(body: SkillCreateRequest): Promise<Skill> {
    await delay(160)
    const issues: ValidationIssue[] = []
    const meta = validateSkillMeta(
      {
        slug: body.slug,
        title: body.title,
        summary: body.summary,
        kind: body.kind,
        owner: body.owner,
        runners: body.runners ?? [],
        tags: body.tags ?? [],
      },
      true,
      issues,
    )
    const refs = validateSkillRefs(body.refs, issues)
    const files = validateSkillFiles(body.files, issues)
    mockValidateSkillContent(body.content, issues)
    mockValidateSkillNote(body.note, issues)
    let content = body.content
    if (issues.length === 0) {
      content = normalizeSkillMarkdown(body.content, meta.slug ?? '', meta.summary, meta.owner, meta.kind, issues)
      const total = byteLength(content) + files.reduce((n, f) => n + skillFileBytes(f), 0)
      if (total > 10 * 1024 * 1024) {
        issues.push({ path: 'files', code: 'INPUT_TOO_LARGE', message: 'Skill 包总大小超过 10 MiB 上限（SKILL.md + files）' })
      }
    }
    if (issues.length > 0) throw skillValidation(issues)
    if (state.skills.some((row) => row.skill.slug === meta.slug)) {
      throw skillConflict('slug 已存在')
    }
    const seq = allocateMockSkillSeq()
    const now = nowIso()
    const actor = getCurrentUser()
    const id = `sk_mock_${seq}_${Math.random().toString(16).slice(2, 8)}`
    const version: SkillVersion = {
      skill_id: id,
      version: 1,
      note: body.note ?? null,
      refs,
      files,
      sha256: mockSha256(content),
      size_bytes: byteLength(content),
      locked: false,
      created_by: actor,
      created_at: now,
      content,
    }
    const skill: Skill = {
      id,
      seq,
      slug: meta.slug ?? '',
      title: meta.title,
      summary: meta.summary,
      kind: meta.kind,
      status: 'draft',
      owner: meta.owner,
      runners: meta.runners,
      tags: meta.tags,
      latest_version: 1,
      published_version: null,
      published_by: null,
      published_at: null,
      deprecated_by: null,
      deprecated_at: null,
      deprecated_note: null,
      created_by: actor,
      created_at: now,
      updated_by: actor,
      updated_at: now,
    }
    state.skills.push({ skill, versions: [version] })
    return withSkillPending(skill)
  },
  async updateSkill(skillId: string, body: SkillUpdateRequest): Promise<Skill> {
    await delay(160)
    const item = state.skills.find((row) => row.skill.id === skillId)
    if (!item) notFound(`Skill ${skillId}`)
    const issues: ValidationIssue[] = []
    const meta = validateSkillMeta(
      {
        title: body.title ?? item.skill.title,
        summary: body.summary ?? item.skill.summary,
        kind: body.kind ?? item.skill.kind,
        owner: body.owner ?? item.skill.owner,
        runners: body.runners ?? item.skill.runners,
        tags: body.tags ?? item.skill.tags,
      },
      false,
      issues,
    )
    if (issues.length > 0) throw skillValidation(issues)
    Object.assign(item.skill, {
      title: meta.title,
      summary: meta.summary,
      kind: meta.kind,
      owner: meta.owner,
      runners: meta.runners,
      tags: meta.tags,
      updated_by: getCurrentUser(),
      updated_at: nowIso(),
    })
    return withSkillPending(item.skill)
  },
  async createSkillVersion(skillId: string, body: SkillVersionCreateRequest): Promise<SkillVersion> {
    await delay(160)
    const item = state.skills.find((row) => row.skill.id === skillId)
    if (!item) notFound(`Skill ${skillId}`)
    const issues: ValidationIssue[] = []
    const refs = validateSkillRefs(body.refs, issues)
    const files = validateSkillFiles(body.files, issues)
    mockValidateSkillContent(body.content, issues)
    mockValidateSkillNote(body.note, issues)
    let content = body.content
    if (issues.length === 0) {
      content = normalizeSkillMarkdown(
        body.content,
        item.skill.slug,
        item.skill.summary,
        item.skill.owner,
        item.skill.kind,
        issues,
      )
      const total = byteLength(content) + files.reduce((n, f) => n + skillFileBytes(f), 0)
      if (total > 10 * 1024 * 1024) {
        issues.push({ path: 'files', code: 'INPUT_TOO_LARGE', message: 'Skill 包总大小超过 10 MiB 上限（SKILL.md + files）' })
      }
    }
    if (issues.length > 0) throw skillValidation(issues)
    const now = nowIso()
    const actor = getCurrentUser()
    const version: SkillVersion = {
      skill_id: skillId,
      version: item.skill.latest_version + 1,
      note: body.note ?? null,
      refs,
      files,
      sha256: mockSha256(content),
      size_bytes: byteLength(content),
      locked: false,
      created_by: actor,
      created_at: now,
      content,
    }
    item.versions.push(version)
    item.skill.latest_version = version.version
    item.skill.updated_by = actor
    item.skill.updated_at = now
    return clone(version)
  },
  async updateSkillVersion(skillId: string, version: number, body: SkillVersionCreateRequest): Promise<SkillVersion> {
    await delay(160)
    const item = state.skills.find((row) => row.skill.id === skillId)
    if (!item) notFound(`Skill ${skillId}`)
    const found = item.versions.find((v) => v.version === version)
    if (!found) notFound(`Skill 版本 ${skillId}@${version}`)
    if (version !== item.skill.latest_version || found.locked) {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: found.locked ? '已发布过的版本不可修改；请追加新版本' : '只能修改最新版本；要改历史版本请追加新版本',
        detail: { reason: found.locked ? 'VERSION_LOCKED' : 'NOT_LATEST' },
        retryable: false,
        trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
      })
    }
    const issues: ValidationIssue[] = []
    const refs = validateSkillRefs(body.refs, issues)
    const files = validateSkillFiles(body.files, issues)
    mockValidateSkillContent(body.content, issues)
    mockValidateSkillNote(body.note, issues)
    let content = body.content
    if (issues.length === 0) {
      content = normalizeSkillMarkdown(
        body.content,
        item.skill.slug,
        item.skill.summary,
        item.skill.owner,
        item.skill.kind,
        issues,
      )
      const total = byteLength(content) + files.reduce((n, f) => n + skillFileBytes(f), 0)
      if (total > 10 * 1024 * 1024) {
        issues.push({ path: 'files', code: 'INPUT_TOO_LARGE', message: 'Skill 包总大小超过 10 MiB 上限（SKILL.md + files）' })
      }
    }
    if (issues.length > 0) throw skillValidation(issues)
    const now = nowIso()
    const actor = getCurrentUser()
    Object.assign(found, {
      note: body.note ?? null,
      refs,
      files,
      sha256: mockSha256(content),
      size_bytes: byteLength(content),
      content,
    })
    item.skill.updated_by = actor
    item.skill.updated_at = now
    return clone(found)
  },
  async discardSkillVersion(skillId: string, version: number): Promise<void> {
    await delay(140)
    const item = state.skills.find((row) => row.skill.id === skillId)
    if (!item) notFound(`Skill ${skillId}`)
    const found = item.versions.find((v) => v.version === version)
    if (!found) notFound(`Skill 版本 ${skillId}@${version}`)
    if (version !== item.skill.latest_version || found.locked) {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: found.locked ? '已发布过的版本不可丢弃' : '只能丢弃最新版本；历史版本不可删除',
        detail: { reason: found.locked ? 'VERSION_LOCKED' : 'NOT_LATEST' },
        retryable: false,
        trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
      })
    }
    if (item.skill.latest_version === 1) {
      // 从未发布过的唯一草稿版本：丢弃 = 删除整个草稿 Skill。
      const index = state.skills.indexOf(item)
      if (index >= 0) state.skills.splice(index, 1)
      return
    }
    item.versions = item.versions.filter((v) => v.version !== version)
    item.skill.latest_version = version - 1
    item.skill.updated_by = getCurrentUser()
    item.skill.updated_at = nowIso()
  },
  async publishSkill(skillId: string, body: SkillPublishRequest): Promise<Skill> {
    await delay(140)
    const item = state.skills.find((row) => row.skill.id === skillId)
    if (!item) notFound(`Skill ${skillId}`)
    if (!item.versions.some((v) => v.version === body.version)) notFound(`Skill 版本 ${skillId}@${body.version}`)
    const target = item.versions.find((v) => v.version === body.version)
    if (target) target.locked = true
    const now = nowIso()
    const actor = getCurrentUser()
    Object.assign(item.skill, {
      status: 'published',
      published_version: body.version,
      published_by: actor,
      published_at: now,
      deprecated_by: null,
      deprecated_at: null,
      deprecated_note: null,
      updated_by: actor,
      updated_at: now,
    })
    return withSkillPending(item.skill)
  },
  async deprecateSkill(skillId: string, body: SkillDeprecateRequest): Promise<Skill> {
    await delay(140)
    const item = state.skills.find((row) => row.skill.id === skillId)
    if (!item) notFound(`Skill ${skillId}`)
    if (item.skill.status !== 'published') throw skillConflict('只有已发布的 Skill 可以废弃')
    const issues: ValidationIssue[] = []
    mockValidateSkillNote(body.note, issues)
    if (issues.length > 0) throw skillValidation(issues)
    const now = nowIso()
    const actor = getCurrentUser()
    Object.assign(item.skill, {
      status: 'deprecated',
      deprecated_by: actor,
      deprecated_at: now,
      deprecated_note: body.note ?? null,
      updated_by: actor,
      updated_at: now,
    })
    return withSkillPending(item.skill)
  },
  async listPublishedSkills(query?: SkillListQuery): Promise<Skill[]> {
    await delay(90)
    return mockListSkills(query, true)
  },
  async getPublishedSkill(slug: string): Promise<SkillPublishedDetail> {
    await delay(90)
    const item = state.skills.find((row) => row.skill.slug === slug)
    if (!item || item.skill.status !== 'published' || item.skill.published_version == null) {
      throw new ApiClientError(404, {
        code: 'NOT_FOUND',
        message: '已发布的 Skill 不存在',
        retryable: false,
        trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
      })
    }
    const version = item.versions.find((v) => v.version === item.skill.published_version)
    if (!version) notFound(`Skill 版本 ${slug}@${item.skill.published_version}`)
    return clone({
      source: `skill:${slug}@${version.version}`,
      skill: item.skill,
      version: skillVersionPublished(version),
    })
  },

  /** D-93：管理面按需读取某版本的一个附加文件全文。 */
  async getSkillFile(skillId: string, version: number, path: string): Promise<SkillFileContent> {
    await delay(80)
    const item = state.skills.find((row) => row.skill.id === skillId)
    if (!item) notFound(`Skill ${skillId}`)
    const found = item.versions.find((v) => v.version === version)
    if (!found) notFound(`Skill 版本 ${skillId}@${version}`)
    const file = (found.files ?? []).find((f) => f.path === path)
    if (!file) notFound(`Skill 文件 ${path}`)
    if (path === 'SKILL.md') notFound(`Skill 文件 ${path}`)
    return clone({
      skill_id: skillId,
      version,
      path: file.path,
      content: file.content ?? '',
      encoding: file.encoding ?? 'utf-8',
      size_bytes: file.size_bytes,
      sha256: file.sha256,
    })
  },

  /** D-93：Agent 只读面按需读取 published_version 的一个附加文件全文。 */
  async getPublishedSkillFile(slug: string, path: string): Promise<SkillFileContent> {
    await delay(80)
    const item = state.skills.find((row) => row.skill.slug === slug)
    if (!item || item.skill.status !== 'published' || item.skill.published_version == null) {
      throw new ApiClientError(404, {
        code: 'NOT_FOUND',
        message: '已发布的 Skill 不存在',
        retryable: false,
        trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
      })
    }
    const version = item.versions.find((v) => v.version === item.skill.published_version)
    if (!version) notFound(`Skill 版本 ${slug}@${item.skill.published_version}`)
    const file = (version.files ?? []).find((f) => f.path === path)
    if (!file) {
      throw new ApiClientError(404, {
        code: 'NOT_FOUND',
        message: 'Skill 文件不存在',
        retryable: false,
        trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
      })
    }
    return clone({
      skill_id: item.skill.id,
      version: version.version,
      path: file.path,
      content: file.content ?? '',
      encoding: file.encoding ?? 'utf-8',
      size_bytes: file.size_bytes,
      sha256: file.sha256,
    })
  },

  /** D-95：管理面下载任意版本的完整 Skill 包（SKILL.md + 附加文件按相对路径平铺，mock 用 store 方法 ZIP）。 */
  async getSkillPackageZip(skillId: string, version: number): Promise<Blob> {
    await delay(80)
    const item = state.skills.find((row) => row.skill.id === skillId)
    if (!item) notFound(`Skill ${skillId}`)
    const found = item.versions.find((v) => v.version === version)
    if (!found) notFound(`Skill 版本 ${skillId}@${version}`)
    return makeZipBlob(skillPackageEntries(found))
  },

  /** D-95：Agent 只读面下载 published_version 的完整 Skill 包（草稿 / 未发布候选不可见）。 */
  async getPublishedSkillPackageZip(slug: string): Promise<Blob> {
    await delay(80)
    const item = state.skills.find((row) => row.skill.slug === slug)
    if (!item || item.skill.status !== 'published' || item.skill.published_version == null) {
      throw new ApiClientError(404, {
        code: 'NOT_FOUND',
        message: '已发布的 Skill 不存在',
        retryable: false,
        trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
      })
    }
    const version = item.versions.find((v) => v.version === item.skill.published_version)
    if (!version) notFound(`Skill 版本 ${slug}@${item.skill.published_version}`)
    return makeZipBlob(skillPackageEntries(version))
  },

  /**
   * `GET /models?profile=`：mock 模式返回一份固定列表（完整路径，D-85——与真实 API
   * 同口径），让提交页能渲染下拉框（真环境由探针/本地目录提供）。
   */
}
