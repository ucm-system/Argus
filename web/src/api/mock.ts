/**
 * Mock 数据源 —— 后端未起时把页面填满（`VITE_USE_MOCK=1`，**默认关**）。
 *
 * 规则：
 *  - 实现的是 `Api` 接口，字段形状与 `server/api/openapi.yaml`（schema 2.0）一致；
 *    切真实接口时页面不改一行。
 *  - 数据有状态：提交 Task 会真的出现在列表里，取消走 cancelling → canceled（clean 收口），
 *    事件流（SSE）由 mock 按 runner 管道推进 —— 用来验收「事件流实时追加」这一条。
 *  - v2 形态：Task / attempt / runner 投影（`(task_id, attempt_no, seq)` 定位）、
 *    管道严格串行（service-deploy? → precheck → tests → service-clean?，D-70）、
 *    `result_ref` 可空（产物三选一 D-74）、没有 args / retry / cleanup.policy。
 */
import { parse as parseYaml } from 'yaml'
import { ApiClientError, getCurrentUser } from './client'
import { makeZipBlob } from '@/lib/zip'
import type { Api, LogOptions } from './contract'
import type { UserDirectoryEntry } from './types'
import type {
  AdminCluster,
  AdminSecret,
  ApiToken,
  ApiTokenCreated,
  Artifact,
  ArtifactList,
  Attempt,
  AuditEntry,
  AuditQuery,
  BlockedDiagnosis,
  BlockedItem,
  BlockedStatus,
  CancelResult,
  CleanReplayAccepted,
  Cluster,
  ClusterWrite,
  DashboardStats,
  DeployLogEntry,
  DeployLogGap,
  DeployLogPod,
  DeployLogQuery,
  DeployLogs,
  DeployPod,
  DeploySnapshot,
  DeployUninstall,
  DeployYamlCreateRequest,
  DeployYamlDetail,
  DeployYamlEntry,
  DeployYamlPublishRequest,
  DeployYamlUpdateRequest,
  DeployYamlVersion,
  DeployYamlVersionCreateRequest,
  DryRunResult,
  Endpoint,
  ExecutionProfile,
  Failure,
  Identity,
  LogChunk,
  Meta,
  ObserveSources,
  ObserveSourceState,
  Page,
  PGItem,
  PGSummary,
  PodGroupsStatus,
  PoolStatus,
  NodeAcceleratorHolder,
  NodePodView,
  NodeResourceView,
  PrecheckSpec,
  ProfileWrite,
  QueueStatus,
  Report,
  ReportCounts,
  ReportFailure,
  ReportRunner,
  Result,
  ResultMetric,
  Runner,
  RunnerExecution,
  RunnerPodSnapshot,
  RunnerProgressResponse,
  SkipAccepted,
  RunnerListQuery,
  RunnerRole,
  RunnerSkillRef,
  RunnerStatus,
  RunnerWire,
  SecretWrite,
  ServiceDetail,
  ServiceItem,
  ServicesStatus,
  SharedMount,
  SharedMountPatch,
  SharedMountWrite,
  Skill,
  SkillCreateRequest,
  SkillDeprecateRequest,
  SkillDetail,
  SkillFile,
  SkillFileContent,
  SkillFileInput,
  SkillKind,
  SkillListQuery,
  SkillPublishedDetail,
  SkillPublishRequest,
  SkillRef,
  SkillRefKind,
  SkillStatus,
  SkillUpdateRequest,
  SkillVersion,
  SkillVersionCreateRequest,
  ManifestSnapshot,
  ModelListing,
  ImageTags,
  ImageTree,
  ImageTreeNode,
  InputCardinality,
  SubmitResult,
  Task,
  TaskDetail,
  TaskEvent,
  EventType,
  FacetBucket,
  TaskFacets,
  TaskFacetsQuery,
  TaskListQuery,
  TaskManifest,
  TaskRetryAccepted,
  TaskStatus,
  ValidationIssue,
  WaitingReason,
  WaitingReasonCounts,
  WaitingTask,
} from './types'
import { normalizeRunner } from './normalize'
import { applyIdentity, getAuthState } from './auth'

/* ================================================================ 基础工具 */

const T0 = Date.now()

/** 相对"现在"的 ISO 时间（分钟）。 */
function iso(minutesAgo: number): string {
  return new Date(T0 - minutesAgo * 60_000).toISOString()
}

function nowIso(): string {
  return new Date().toISOString()
}

/** 事件历史单页上限（与真实服务端 / 契约一致：单次 ≤1000 条）。 */
const EVENT_HISTORY_PAGE = 1000

function delay(ms = 180): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 平台保留路径（D-63）：这些目录由平台写入，映射进来会互相踩 */
const RESERVED_MOUNT_PATHS = ['/workspace/output', '/workspace/input', '/tmp', '/runner']

function sharedMountValidation(issues: ValidationIssue[]): ApiClientError {
  return new ApiClientError(400, {
    code: 'VALIDATION_ERROR',
    message: '共享挂载未通过校验',
    detail: { issues },
    retryable: false,
    trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
  })
}

/**
 * 与后端一致的校验（D-65）：名称/路径/PVC 必填、路径必须 `/` 开头且不得命中保留路径、
 * 路径不得与其它挂载重复（`self` 是编辑中的那条，排除自身）。
 */
function validateSharedMount(body: SharedMountWrite, self: string | null): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const name = (body.name ?? '').trim()
  const mountPath = (body.mount_path ?? '').trim()
  const claimName = (body.claim_name ?? '').trim()

  if (!name) issues.push({ path: 'name', code: 'REQUIRED', message: '名称必填' })
  if (name.length > 63) issues.push({ path: 'name', code: 'CONFLICT', message: '名称不得超过 63 字节' })
  if (!mountPath) {
    issues.push({ path: 'mount_path', code: 'REQUIRED', message: 'Pod 内路径必填' })
  } else if (!mountPath.startsWith('/')) {
    issues.push({ path: 'mount_path', code: 'CONFLICT', message: '路径必须以 / 开头（容器内绝对路径）' })
  } else if (RESERVED_MOUNT_PATHS.some((reserved) => mountPath === reserved || mountPath.startsWith(`${reserved}/`))) {
    issues.push({
      path: 'mount_path',
      code: 'CONFLICT',
      message: `路径命中平台保留路径（${RESERVED_MOUNT_PATHS.join(', ')}），请换一个`,
    })
  }
  if (!claimName) issues.push({ path: 'claim_name', code: 'REQUIRED', message: 'PVC 名必填' })

  if (self === null && name && state.sharedMounts.some((mount) => mount.name === name)) {
    issues.push({ path: 'name', code: 'CONFLICT', message: `名称 ${name} 已存在` })
  }
  if (mountPath && mountPath.startsWith('/')) {
    const clash = state.sharedMounts.find((mount) => mount.name !== self && mount.mount_path === mountPath)
    if (clash) {
      issues.push({ path: 'mount_path', code: 'CONFLICT', message: `路径已被 ${clash.name} 占用` })
    }
  }
  return issues
}

function notFound(what: string): never {
  throw new ApiClientError(404, {
    code: 'NOT_FOUND',
    message: `${what} 不存在（mock 数据里没有这一条）`,
    retryable: false,
  })
}

/** 部署 YAML 库的一条（mock）：条目 + 版本列表（版本追加式不可变）。 */
interface MockDeployYaml {
  entry: DeployYamlEntry
  versions: DeployYamlVersion[]
  /** 归档（软删）：列表不再返回、详情 404，但行与版本保留——序号因此**不复用**（与后端同口径）。 */
  archived?: boolean
}

/** mock 用的 sha256 占位：只保证形状（64 位 hex）且随内容变化，真值由服务端算。 */
function mockSha256(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i += 1) {
    h1 = Math.imul(h1 ^ text.charCodeAt(i), 16777619) >>> 0
    h2 = Math.imul(h2 + text.charCodeAt(i), 2654435761) >>> 0
  }
  const hex = (n: number) => n.toString(16).padStart(8, '0')
  return (hex(h1) + hex(h2)).repeat(4)
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

function deployYamlValidation(issues: ValidationIssue[]): ApiClientError {
  return new ApiClientError(400, {
    code: 'VALIDATION_ERROR',
    message: '部署 YAML 未通过校验',
    detail: { issues },
    retryable: false,
    trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
  })
}

/** 与后端同口径的轻量校验：四个元数据字段必填、yaml 非空且 ≤100 KiB、备注 ≤500 字节。 */
function validateDeployYamlWrite(meta: Partial<Record<'model' | 'framework' | 'ucm' | 'machine_type', string>>, yaml: string | null, note: string | null | undefined): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  for (const path of ['model', 'framework', 'ucm', 'machine_type'] as const) {
    const value = (meta[path] ?? '').trim()
    if (!value) issues.push({ path, code: 'REQUIRED', message: `${path} 不能为空` })
    else if (byteLength(value) > 200) issues.push({ path, code: 'TOO_LONG', message: `${path} 不得超过 200 字节` })
  }
  if (yaml !== null) {
    if (!yaml.trim()) {
      issues.push({ path: 'yaml', code: 'REQUIRED', message: 'yaml 不能为空' })
    } else if (byteLength(yaml) > 100 * 1024) {
      issues.push({ path: 'yaml', code: 'INPUT_TOO_LARGE', message: 'yaml 超过 100 KiB 上限' })
    } else {
      // 语法级校验（与服务端 domain.ValidateYAMLInput 同一口径：能解析即可，语义不解析）
      try {
        parseYaml(yaml)
      } catch (e) {
        const line = (e as { linePos?: Array<{ line: number }> }).linePos?.[0]?.line
        issues.push({ path: 'yaml', code: 'INPUT_SYNTAX', message: `yaml 语法错误：${(e as Error).message}`, line })
      }
    }
  }
  if (note && byteLength(note) > 500) issues.push({ path: 'note', code: 'TOO_LONG', message: 'note 不得超过 500 字节' })
  return issues
}

/** mock 初始库：一条示例条目（让页面在 mock 模式下不是空的）。 */
function seedDeployYamls(): MockDeployYaml[] {
  const now = nowIso()
  const yaml = [
    'service:',
    '  role: engine',
    '  type: ClusterIP',
    '  port: 80',
    'roles:',
    '  - name: engine',
    '    http:',
    '      ports: [8000]',
    '',
  ].join('\n')
  const entry: DeployYamlEntry = {
    id: 'dye_mock_0001',
    seq: 1,
    model: 'GLM5.3',
    framework: 'vllm-ascend',
    ucm: 'v0.20.0',
    machine_type: 'A2 双机混部',
    latest_version: 1,
    version_count: 1,
    published_version: 1,
    published_by: 'user:mock',
    published_at: now,
    created_by: 'user:mock',
    created_at: now,
    updated_by: 'user:mock',
    updated_at: now,
  }
  return [
    {
      entry,
      versions: [
        {
          entry_id: entry.id,
          version: 1,
          note: '示例（mock）',
          sha256: mockSha256(yaml),
          size_bytes: byteLength(yaml),
          locked: true,
          created_by: 'user:mock',
          created_at: now,
          yaml,
        },
      ],
    },
  ]
}

/** Skill 库的一条（mock）：条目 + 追加式不可变的版本列表。 */
interface MockSkill {
  skill: Skill
  versions: SkillVersion[]
}

const SKILL_KINDS: SkillKind[] = ['runner', 'deploy', 'test-design', 'troubleshooting']
const SKILL_REF_KINDS: SkillRefKind[] = ['deploy_yaml', 'issue', 'profile', 'dataset', 'url']
const SKILL_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function skillValidation(issues: ValidationIssue[]): ApiClientError {
  return new ApiClientError(400, {
    code: 'VALIDATION_ERROR',
    message: 'Skill 未通过校验',
    detail: { issues },
    retryable: false,
    trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
  })
}

function skillConflict(message: string): ApiClientError {
  return new ApiClientError(409, {
    code: 'CONFLICT',
    message,
    retryable: false,
    trace_id: `mock-${Math.random().toString(16).slice(2, 10)}`,
  })
}

function validateSkillRefs(refs: SkillRef[] | undefined, issues: ValidationIssue[]): SkillRef[] {
  const list = refs ?? []
  if (list.length > 50) issues.push({ path: 'refs', code: 'INPUT_TOO_LARGE', message: 'refs 最多 50 项' })
  return list.map((ref, i) => {
    const base = `refs[${i}]`
    const kind = ref.kind.trim()
    if (!kind) issues.push({ path: `${base}.kind`, code: 'REQUIRED', message: `${base}.kind 不能为空` })
    else if (!SKILL_REF_KINDS.includes(kind as SkillRefKind)) {
      issues.push({ path: `${base}.kind`, code: 'ENUM', message: `${base}.kind 只能是 deploy_yaml|issue|profile|dataset|url` })
    }
    const text = ref.ref.trim()
    if (!text) issues.push({ path: `${base}.ref`, code: 'REQUIRED', message: `${base}.ref 不能为空` })
    else if (byteLength(text) > 500) issues.push({ path: `${base}.ref`, code: 'TOO_LONG', message: `${base}.ref 不得超过 500 字节` })
    const label = ref.label?.trim() || null
    if (label && byteLength(label) > 200) {
      issues.push({ path: `${base}.label`, code: 'TOO_LONG', message: `${base}.label 不得超过 200 字节` })
    }
    return { kind: kind as SkillRefKind, ref: text, label }
  })
}

/** 与后端同口径的 Skill 元数据校验（kind/owner/runners/tags/range/title/summary）。 */
function validateSkillMeta(
  meta: {
    slug?: string
    title: string
    summary: string
    kind: string
    owner: string
    runners: string[]
    tags: string[]
  },
  checkSlug: boolean,
  issues: ValidationIssue[],
): { title: string; summary: string; kind: SkillKind; owner: string; runners: string[]; tags: string[]; slug?: string } {
  const checkText = (path: string, raw: string, max: number) => {
    const v = raw.trim()
    if (!v) issues.push({ path, code: 'REQUIRED', message: `${path} 不能为空` })
    else if (byteLength(v) > max) issues.push({ path, code: 'TOO_LONG', message: `${path} 不得超过 ${max} 字节` })
    return v
  }
  let slug: string | undefined
  if (checkSlug) {
    const v = (meta.slug ?? '').trim()
    if (!v) issues.push({ path: 'slug', code: 'REQUIRED', message: 'slug 不能为空' })
    else if (v.length > 64 || !SKILL_SLUG_RE.test(v)) {
      issues.push({ path: 'slug', code: 'INPUT_SYNTAX', message: 'slug 必须是 1–64 位小写字母/数字，单个连字符分隔，不能以连字符开头/结尾或连续连字符' })
    } else slug = v
  }
  const title = checkText('title', meta.title, 200)
  const summary = checkText('summary', meta.summary, 500)
  const owner = checkText('owner', meta.owner, 200)
  const kind = meta.kind.trim()
  if (!kind) issues.push({ path: 'kind', code: 'REQUIRED', message: 'kind 不能为空' })
  else if (!SKILL_KINDS.includes(kind as SkillKind)) {
    issues.push({ path: 'kind', code: 'ENUM', message: 'kind 只能是 runner|deploy|test-design|troubleshooting' })
  }
  const runners: string[] = []
  if (meta.runners.length > 20) issues.push({ path: 'runners', code: 'INPUT_TOO_LARGE', message: 'runners 最多 20 项' })
  meta.runners.forEach((raw, i) => {
    const name = raw.trim()
    if (!name) issues.push({ path: `runners[${i}]`, code: 'REQUIRED', message: `runners[${i}] 不能为空` })
    else if (!/^[a-z0-9-]{1,63}$/.test(name)) {
      issues.push({ path: `runners[${i}]`, code: 'INPUT_SYNTAX', message: `runners[${i}] 必须是小写字母/数字/连字符，≤63 字符` })
    } else if (!runners.includes(name)) runners.push(name)
  })
  const tags: string[] = []
  if (meta.tags.length > 20) issues.push({ path: 'tags', code: 'INPUT_TOO_LARGE', message: 'tags 最多 20 项' })
  meta.tags.forEach((raw, i) => {
    const tag = raw.trim()
    if (!tag) issues.push({ path: `tags[${i}]`, code: 'REQUIRED', message: `tags[${i}] 不能为空` })
    else if (byteLength(tag) > 50) issues.push({ path: `tags[${i}]`, code: 'TOO_LONG', message: `tags[${i}] 不得超过 50 字节` })
    else if (!tags.includes(tag)) tags.push(tag)
  })
  return {
    title,
    summary,
    kind: (SKILL_KINDS.includes(kind as SkillKind) ? kind : 'runner') as SkillKind,
    owner,
    runners,
    tags,
    slug,
  }
}

/** Agent Skills 规范的 mock 侧轻量实现（D-93）：SKILL.md frontmatter + 附加文本文件。 */
function hasSkillFrontmatter(raw: string): boolean {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const first = normalized.split('\n')[0] ?? ''
  return first.trimEnd() === '---'
}

function buildSkillMarkdown(body: string, slug: string, description: string, owner: string, kind: string): string {
  return [
    '---',
    `name: ${slug}`,
    `description: ${JSON.stringify(description)}`,
    'metadata:',
    `  argus_owner: ${JSON.stringify(owner)}`,
    `  argus_kind: ${JSON.stringify(kind)}`,
    '---',
    '',
    body,
  ].join('\n')
}

function normalizeSkillMarkdown(
  raw: string,
  slug: string,
  summary: string,
  owner: string,
  kind: string,
  issues: ValidationIssue[],
): string {
  let content = raw
  if (!hasSkillFrontmatter(raw)) {
    content = buildSkillMarkdown(raw, slug, summary, owner, kind)
  }
  if (byteLength(content) > 200 * 1024) {
    issues.push({ path: 'content', code: 'INPUT_TOO_LARGE', message: 'SKILL.md（content）超过 200 KiB 上限' })
    return content
  }
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  let end = -1
  for (let i = 1; i < lines.length; i += 1) {
    if ((lines[i] ?? '').trimEnd() === '---') {
      end = i
      break
    }
  }
  if (lines[0]?.trimEnd() !== '---' || end < 0) {
    issues.push({ path: 'content', code: 'INPUT_SYNTAX', message: 'SKILL.md 必须以 YAML frontmatter 开头并以 --- 结束' })
    return content
  }
  let fm: Record<string, unknown>
  try {
    const parsed = parseYaml(lines.slice(1, end).join('\n')) as unknown
    fm = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>
  } catch (e) {
    issues.push({ path: 'content', code: 'INPUT_SYNTAX', message: `SKILL.md frontmatter 不是合法 YAML：${(e as Error).message}` })
    return content
  }
  const name = typeof fm['name'] === 'string' ? fm['name'].trim() : ''
  if (!name) {
    issues.push({ path: 'content.name', code: 'REQUIRED', message: 'SKILL.md frontmatter 缺少必填字段 name' })
  } else if (name.length > 64 || !SKILL_SLUG_RE.test(name)) {
    issues.push({
      path: 'content.name',
      code: 'INPUT_SYNTAX',
      message: 'name 必须为 1–64 位小写字母/数字，用单个连字符分隔，不能以连字符开头或结尾、不能有连续连字符',
    })
  } else if (name !== slug) {
    issues.push({ path: 'content.name', code: 'INPUT_SYNTAX', message: `name 必须等于 Skill 的 slug（${slug}）` })
  }
  const description = typeof fm['description'] === 'string' ? fm['description'].trim() : ''
  if (!description) {
    issues.push({ path: 'content.description', code: 'REQUIRED', message: 'SKILL.md frontmatter 缺少必填字段 description' })
  } else if ([...description].length > 1024) {
    issues.push({ path: 'content.description', code: 'TOO_LONG', message: 'description 不得超过 1024 个字符' })
  }
  const compatibility = fm['compatibility']
  if (typeof compatibility === 'string' && [...compatibility].length > 500) {
    issues.push({ path: 'content.compatibility', code: 'TOO_LONG', message: 'compatibility 不得超过 500 个字符' })
  }
  return content
}

const SKILL_FILE_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/

function validSkillFilePath(path: string): boolean {
  if (!path || path.length > 255 || !SKILL_FILE_PATH_RE.test(path)) return false
  return path.split('/').every((seg) => seg !== '.' && seg !== '..')
}

function base64ByteLength(b64: string): number {
  const clean = b64.trim()
  if (!clean) return 0
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding)
}

function skillFileBytes(f: { content?: string; encoding?: 'utf-8' | 'base64' }): number {
  const content = f.content ?? ''
  return f.encoding === 'base64' ? base64ByteLength(content) : byteLength(content)
}

/** 校验附加文件（不含 SKILL.md）：路径安全且不重复；文本或 base64 二进制；只受单包 10 MiB 技术上限约束。 */
function validateSkillFiles(inputs: SkillFileInput[] | undefined, issues: ValidationIssue[]): SkillFile[] {
  const list = inputs ?? []
  const seen = new Set<string>()
  const out: SkillFile[] = []
  list.forEach((file, i) => {
    const base = `files[${i}]`
    const path = file.path.trim()
    if (!path) issues.push({ path: `${base}.path`, code: 'REQUIRED', message: `${base}.path 不能为空` })
    else if (path === 'SKILL.md') {
      issues.push({ path: `${base}.path`, code: 'INPUT_SYNTAX', message: 'SKILL.md 是必需的根文件，请写在 content 字段里（不要放进 files）' })
    } else if (!validSkillFilePath(path)) {
      issues.push({
        path: `${base}.path`,
        code: 'INPUT_SYNTAX',
        message: `${base}.path 必须是相对路径（如 scripts/run.sh、references/REFERENCE.md），只含字母数字 . _ - /，不能有 .. 或绝对路径`,
      })
    } else if (seen.has(path)) {
      issues.push({ path: `${base}.path`, code: 'INPUT_SYNTAX', message: `${base}.path 重复：${path}` })
    } else {
      seen.add(path)
    }
    const encoding = file.encoding ?? 'utf-8'
    if (encoding !== 'utf-8' && encoding !== 'base64') {
      issues.push({ path: `${base}.encoding`, code: 'ENUM', message: `${base}.encoding 只能是 utf-8 或 base64` })
    } else if (encoding === 'utf-8' && file.content.includes('\u0000')) {
      issues.push({ path: `${base}.content`, code: 'INPUT_SYNTAX', message: `${base}.content 含 NUL 字节；二进制内容请用 encoding=base64` })
    } else if (encoding === 'base64' && !/^[A-Za-z0-9+/]*={0,2}$/.test(file.content.trim()) && file.content.trim() !== '') {
      issues.push({ path: `${base}.content`, code: 'INPUT_SYNTAX', message: `${base}.content 不是合法的 base64` })
    }
    out.push({
      path,
      size_bytes: skillFileBytes({ content: file.content, encoding }),
      sha256: mockSha256(file.content),
      content: file.content,
      encoding,
    })
  })
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

function skillFileMeta(f: SkillFile): SkillFile {
  return { path: f.path, size_bytes: f.size_bytes, sha256: f.sha256 }
}

/** mock 初始 Skill 库：两份「已发布」试点 + 一份草稿（演示草稿不会出现在已发布面）。 */
function seedSkills(): MockSkill[] {
  const now = nowIso()
  const mk = (
    seq: number,
    slug: string,
    title: string,
    summary: string,
    kind: SkillKind,
    status: SkillStatus,
    runners: string[],
    tags: string[],
    content: string,
    refs: SkillRef[],
    extraFiles: Array<{ path: string; content: string }> = [],
  ): MockSkill => {
    const id = `sk_mock_${String(seq).padStart(4, '0')}`
    const owner = 'Argus 维护组'
    const skillMd = buildSkillMarkdown(content, slug, summary, owner, kind)
    const files: SkillFile[] = extraFiles.map((f) => ({
      path: f.path,
      size_bytes: byteLength(f.content),
      sha256: mockSha256(f.content),
      content: f.content,
    }))
    const version: SkillVersion = {
      skill_id: id,
      version: 1,
      note: '示例（mock）',
      refs,
      files,
      sha256: mockSha256(skillMd),
      size_bytes: byteLength(skillMd),
      locked: status === 'published',
      created_by: 'user:mock',
      created_at: now,
      content: skillMd,
    }
    const skill: Skill = {
      id,
      seq,
      slug,
      title,
      summary,
      kind,
      status,
      owner,
      runners,
      tags,
      latest_version: 1,
      published_version: status === 'published' ? 1 : null,
      published_by: status === 'published' ? 'user:mock' : null,
      published_at: status === 'published' ? now : null,
      deprecated_by: null,
      deprecated_at: null,
      deprecated_note: null,
      created_by: 'user:mock',
      created_at: now,
      updated_by: 'user:mock',
      updated_at: now,
    }
    return { skill, versions: [version] }
  }
  const genetContent = [
    '# genet-deploy 部署指南',
    '',
    '> 示例内容（mock）。强制校验以 `runner.yaml` 与提交校验为准。',
    '',
    '## 提交前检查清单',
    '',
    '- `service.role` 与实际监听的角色一致，`http.ports` 写声明端口。',
    '- 队列排队时间不计入服务就绪时长；`deploy-state.json` 的 `phase=ready` 才是就绪。',
    '- 内存与 `/dev/shm` 的 `sizeLimit` 不超过机型可承受范围。',
    '',
    '## 最小示例',
    '',
    '```yaml',
    'service:',
    '  role: engine',
    'roles:',
    '  - name: engine',
    '    image: <image>',
    '    http:',
    '      ports: [8000]',
    '```',
    '',
    '## 常见失败',
    '',
    '- 长期 pending：先看事件里的调度原因与资源余量。',
    '- CrashLoopBackOff：看容器日志与 `model_path` 是否指向真实权重目录。',
    '',
    '模板见部署 YAML 库的「最小 Genet values」条目。',
    '',
  ].join('\n')
  const aisContent = [
    '# AISBench 精度 / 性能 / SLA 测试设计',
    '',
    '> 示例内容（mock）。参数默认值与校验以 `runner.yaml` 为准。',
    '',
    '## 三者怎么选',
    '',
    '- 精度（aisbench-acc）：先确认模型在数据集上的得分，mock 服务不适合评估精度。',
    '- 性能（aisbench-perf）：固定输入/输出长度与并发，比较吞吐与延迟。',
    '- SLA（aisbench-sla）：给定延迟阈值，搜索满足约束的最大并发。',
    '',
    '## 检查清单',
    '',
    '- 数据集配置目录 `/mnt/private/dataset/aisbench_configs/datasets` 已由共享存储挂载。',
    '- `num_prompts` / `data_num` 足以压满目标并发（`data_num >= 4 × max`）。',
    '- 预算：`max_probes` 与单点超时之和不要超过 Task 超时。',
    '',
    '## 结果有效性',
    '',
    '不要只看退出码：确认 `result.json` 里有目标指标、样本数与 `degraded` 标记；失败原因在 `notes`。',
    '',
  ].join('\n')
  const draftContent = '# evalscope-acc（草稿）\n\n整理中，尚未发布。\n'
  const placeholderScript = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'if [[ $# -ne 1 ]]; then echo "usage: $0 <values.yaml>" >&2; exit 2; fi',
    'if grep -nE "<[^>]+>" "$1"; then echo "ERROR: 仍存在占位符，请替换为当前机型的真实值" >&2; exit 1; fi',
    'echo "ok: 未发现占位符"',
    '',
  ].join('\n')
  return [
    mk(1, 'genet-deploy', 'genet-deploy 部署指南', 'genet-deploy 的提交前检查、排队语义与常见失败排查。', 'deploy', 'published',
      ['genet-deploy'], ['deploy', 'genet', 'troubleshooting'], genetContent,
      [
        { kind: 'deploy_yaml', ref: 'dye_mock_0001', label: '最小 Genet values 示例' },
      ], [{ path: 'scripts/check-placeholders.sh', content: placeholderScript }]),
    mk(2, 'aisbench-acc-perf-sla', 'AISBench 测试设计指南', 'aisbench-acc / perf / sla 的数据集、预算与结果解读。', 'test-design', 'published',
      ['aisbench-acc', 'aisbench-perf', 'aisbench-sla'], ['aisbench', 'accuracy', 'performance', 'sla'], aisContent,
      []),
    mk(3, 'evalscope-acc', 'evalscope-acc 使用指南（草稿）', '等待评审的精度评测操作指南。', 'runner', 'draft',
      ['evalscope-acc'], ['accuracy'], draftContent, []),
  ]
}

function skillVersionMeta(v: SkillVersion): SkillVersion {
  const copy = { ...v, files: (v.files ?? []).map(skillFileMeta) }
  delete copy.content
  return copy
}

/** 已发布详情：带 SKILL.md 全文，但不带附加文件正文（progressive disclosure；按需 getPublishedSkillFile）。 */
function skillVersionPublished(v: SkillVersion): SkillVersion {
  return { ...v, files: (v.files ?? []).map(skillFileMeta) }
}

function skillPackageEntries(version: SkillVersion): Array<{ path: string; content: string; encoding?: 'utf-8' | 'base64' }> {
  return [
    { path: 'SKILL.md', content: version.content ?? '' },
    ...(version.files ?? []).map((f) => ({ path: f.path, content: f.content ?? '', encoding: f.encoding })),
  ]
}

function mockValidateSkillContent(content: string, issues: ValidationIssue[]): void {
  if (!content.trim()) issues.push({ path: 'content', code: 'REQUIRED', message: 'content 不能为空' })
  else if (byteLength(content) > 200 * 1024) {
    issues.push({ path: 'content', code: 'INPUT_TOO_LARGE', message: 'content 超过 200 KiB 上限' })
  }
}

function mockValidateSkillNote(note: string | null | undefined, issues: ValidationIssue[]): void {
  if (note && byteLength(note) > 500) issues.push({ path: 'note', code: 'TOO_LONG', message: 'note 不得超过 500 字节' })
}

/** mock 的 Skill 列表过滤（与后端 List 同口径：AND 组合；ref 过滤命中 published_version 的 refs）。 */
function mockListSkills(query: SkillListQuery | undefined, publishedOnly: boolean): Skill[] {
  const q = query ?? {}
  const issues: ValidationIssue[] = []
  if (!publishedOnly && q.status) {
    const parts = q.status.split(',').map((s) => s.trim()).filter(Boolean)
    if (parts.some((s) => !['draft', 'published', 'deprecated'].includes(s))) {
      issues.push({ path: 'status', code: 'ENUM', message: 'status 只能是 draft|published|deprecated' })
    }
  }
  if (q.kind && !SKILL_KINDS.includes(q.kind)) {
    issues.push({ path: 'kind', code: 'ENUM', message: 'kind 只能是 runner|deploy|test-design|troubleshooting' })
  }
  if ((q.ref_kind === undefined) !== (q.ref === undefined)) {
    issues.push({ path: 'ref', code: 'REQUIRED', message: 'ref_kind 与 ref 必须同时提供' })
  }
  if (issues.length > 0) throw skillValidation(issues)

  const statuses = !publishedOnly && q.status ? q.status.split(',').map((s) => s.trim()).filter(Boolean) : null
  const needle = q.q?.trim().toLowerCase() ?? ''
  return state.skills
    .filter(({ skill, versions }) => {
      if (publishedOnly && skill.status !== 'published') return false
      if (statuses && !statuses.includes(skill.status)) return false
      if (q.kind && skill.kind !== q.kind) return false
      if (q.runner && !skill.runners.includes(q.runner)) return false
      if (q.tag && !skill.tags.includes(q.tag)) return false
      if (needle && ![skill.slug, skill.title, skill.summary, skill.owner].some((s) => s.toLowerCase().includes(needle))) {
        return false
      }
      if (q.ref_kind && q.ref) {
        if (skill.status !== 'published' || skill.published_version == null) return false
        const published = versions.find((v) => v.version === skill.published_version)
        if (!published?.refs.some((r) => r.kind === q.ref_kind && r.ref === q.ref)) return false
      }
      return true
    })
    .map(({ skill }) => withSkillPending(skill))
}

/** mock 的 Runner related_skills 摘要（D-91 可发现性增强，口径同后端 applicableRunnerSkills）。 */
function mockRelatedSkills(name: string, _version: string): RunnerSkillRef[] {
  return state.skills
    .filter(
      ({ skill }) =>
        skill.status === 'published' &&
        skill.published_version != null &&
        skill.runners.includes(name),
    )
    .slice(0, 5)
    .map(({ skill }) => ({
      slug: skill.slug,
      title: skill.title,
      kind: skill.kind,
      summary: skill.summary,
      published_version: skill.published_version ?? skill.latest_version,
    }))
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

/** 端点互斥键：`scheme://host:port`（不含路径）。 */
function endpointKeyOf(url: string): string {
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.host}`
  } catch {
    return url
  }
}

function endpointOf(url: string, modelName: string, source: Endpoint['source'], deployRef?: string, modelPath = ''): Endpoint {
  return {
    url,
    key: endpointKeyOf(url),
    source,
    model_name: modelName,
    model_path: modelPath,
    protocol: 'http',
    deploy_ref: deployRef ?? null,
  }
}

/** attempt 上限（`AG_ATTEMPT_MAX`，默认 3，§12.7）：超限 `ATTEMPT_EXHAUSTED`。 */
const ATTEMPT_MAX = 3

/* ================================================================ Runner 目录（附录 C v2） */

/** mock Runner 的 README 原文（name → Markdown）；与后端 `runners.readme` 同口径，空 = 没有 README。 */
const RUNNER_READMES: Record<string, string> = {}

function runnerWire(input: {
  name: string
  version: string
  display_name: string
  description: string
  role: RunnerRole
  on_failure: 'continue' | 'abort_task'
  exclusive: boolean
  input_format: 'jsonl' | 'yaml' | 'text'
  /** JSONL 输入的记录基数声明（仅 jsonl 有意义）；缺省 / 旧数据按 multi */
  input_cardinality?: InputCardinality
  /** YAML runner 的结构化视图声明（D-90）；缺省 = 不挂载 */
  input_view?: 'uc-stack-v3'
  placeholder: string
  parameters: RunnerWire['parameters']
  exports?: string[]
  consumes?: string[]
  /** deploy 角色的配对 clean runner 名（runner.yaml clean_runner）；未声明 = 无 clean 阶段 */
  clean_runner?: string
  /** 可选的 README.md 原文（D-102）：有才渲染文档 / 给详情链接；缺省 = 没有 README */
  readme?: string
}): RunnerWire {
  const readme = input.readme?.trim() ? input.readme : ''
  if (readme) RUNNER_READMES[input.name] = readme
  return {
    name: input.name,
    version: input.version,
    display_name: input.display_name,
    description: input.description,
    role: input.role,
    on_failure: input.on_failure,
    // exec form 数组（D-66）：平台 exec 该数组、argv 恒空
    entry: ['/runner/run.sh'],
    input_format: input.input_format,
    input_cardinality: input.input_cardinality,
    input_view: input.input_view,
    image: `registry.example.internal/argus/${input.name}:${input.version}`,
    resources: { cpu: '4', memory: '16Gi', gpu: { resource: 'nvidia.com/gpu', count: 0 } },
    concurrency: { endpoint_exclusive: input.exclusive },
    mounts: [],
    parameters: input.parameters,
    exports: input.exports ?? [],
    consumes: input.consumes ?? ['AG_SERVED_URL', 'AG_SERVED_MODEL_NAME'],
    env: {
      ENDPOINT_API_KEY: { secret: true, description: 'Bearer token；不提供时按无鉴权探测' },
    },
    clean_runner: input.clean_runner,
    placeholder: input.placeholder,
    content_sha: 'sha256:mock',
    source_file: `runners/${input.name}/runner.yaml`,
    orphaned: false,
    latest: true,
    registered_at: iso(60 * 24 * 7),
    registered_by: 'system',
    has_readme: readme !== '',
    readme_url: readme ? `/api/v1/runners/${input.name}/readme` : null,
  }
}

const RUNNERS: RunnerWire[] = [
  runnerWire({
    name: 'endpoint-probe',
    version: '1.0.0',
    display_name: '服务就绪探测',
    description:
      '对已部署的 LLM 服务执行生成型探活：POST <url>/chat/completions，max_tokens=1、stream=true，首包 token 一到即判定可服务。',
    role: 'pre_check',
    on_failure: 'abort_task',
    exclusive: true,
    input_format: 'jsonl',
    placeholder: '{"wait_timeout_seconds":600,"retry_interval_seconds":15}',
    parameters: [
      { name: 'wait_timeout_seconds', type: 'integer', required: false, default: 600, description: '就绪等待窗口（秒）' },
      { name: 'retry_interval_seconds', type: 'integer', required: false, default: 15, description: '两次探测间隔（秒）' },
      { name: 'max_tokens', type: 'integer', required: false, default: 1, description: '探活请求的 max_tokens，不要调大' },
      { name: 'stream', type: 'boolean', required: false, default: true, description: '流式探活；true 时首 token 到达即通过' },
    ],
    exports: ['AG_PRECHECK_OK'],
    readme: [
      '# endpoint-probe',
      '',
      '对已部署的 LLM 服务做生成型探活：首个 token 到达即判定可服务。',
      '',
      '## 输入',
      '',
      '| 字段 | 说明 |',
      '| --- | --- |',
      '| `wait_timeout_seconds` | 就绪等待窗口（秒） |',
      '| `retry_interval_seconds` | 两次探测间隔（秒） |',
      '',
      '## 输出',
      '',
      '- `AG_PRECHECK_OK`：探活通过后导出',
      '',
      '## 排障',
      '',
      '1. 确认服务地址可达；',
      '2. 查看 runner 日志里的 `endpoint_probe` 输出。',
    ].join('\n'),
  }),
  // deploy 角色的内置 runner（服务来源卡的选项；clean 配对由 clean_runner 声明，解耦裁决）：
  runnerWire({
    name: 'genet-deploy',
    version: '1.0.1',
    display_name: 'Genet 服务部署（内置）',
    description: '读取 Genet 部署描述（语义原样透传），经 Genet OpenAPI 幂等拉起并轮询到就绪，导出四件套。',
    role: 'deploy',
    on_failure: 'abort_task',
    exclusive: false,
    input_format: 'yaml',
    input_view: 'uc-stack-v3',
    // 与真实 runner.yaml 的 placeholder 同口径：一份能跑通的 PD 分离 values（结构化视图的示例值来源）。
    placeholder: [
      "# PD 分离：A2 双机 16 卡，prefill + decode + proxy，UCM v0.11.0rc2。",
      "# prefill / decode 各独占一个节点 8 卡；proxy 不占卡。端口按 local-dp 展开：",
      "# prefill 28281-28282（TP4DP2），decode 28283-28290（DP8TP1），proxy 28291。",
      "# UCM 只在 prefill：/mnt/ucm-cache 走 dynamicPVC 10Ti。",
      "roles:",
      "- name: prefill",
      "  image: registry.example.internal/flash_stor/vllm-ascend:v0.34.0rc1-ucm-0.11.0rc2",
      "  storage:",
      "  - name: shm",
      "    mountPath: /dev/shm",
      "    emptyDir:",
      "      medium: Memory",
      "      sizeLimit: 32Gi",
      "  - name: models",
      "    mountPath: /mnt/model",
      "    nfs:",
      "      server: 192.0.2.6",
      "      path: /public_model",
      "  - name: ucm-cache",
      "    mountPath: /mnt/ucm-cache",
      "    dynamicPVC:",
      "      storageClass: a800-192-168-4-106",
      "      pvcAccessMode:",
      "      - ReadWriteMany",
      "      pvcStorage: 10Ti",
      "  resources:",
      "    requests: {cpu: '180', memory: 512Gi, huawei.com/Ascend910: '8'}",
      "    limits: {cpu: '180', memory: 512Gi, huawei.com/Ascend910: '8'}",
      "  affinity: {}",
      "  replicas: 1",
      "  podsPerInstance: 1",
      "  http:",
      "    ports:",
      "    - 28281",
      "    - 28282",
      "  script: /uc-stack/prefill.sh",
      "  files:",
      "    /uc-stack/prefill.sh: |",
      "      #!/usr/bin/env bash",
      "",
      "      set -euo pipefail",
      "      MODEL_PATH=\"/mnt/model/DeepSeek-V4-Flash-0731-w8a8\"",
      "      export ENABLE_UCM_PATCH=1",
      "",
      "      tp_size=4",
      "      source /etc/uc-stack/local-dp.sh",
      "      local_dp_size=$(vllm_multi_port_size)",
      "      dp_size=$((GROUP_SIZE * local_dp_size))",
      "",
      "      export OMP_PROC_BIND=false",
      "      export OMP_NUM_THREADS=10",
      "      export PYTORCH_NPU_ALLOC_CONF=expandable_segments:True",
      "      export HCCL_BUFFSIZE=512",
      "      export HCCL_OP_EXPANSION_MODE=\"AIV\"",
      "      export HCCL_CONNECT_TIMEOUT=1200",
      "      export VLLM_ENGINE_READY_TIMEOUT_S=36000",
      "      export ASCEND_RT_VISIBLE_DEVICES=\"${ASCEND_RT_VISIBLE_DEVICES:-0,1,2,3,4,5,6,7}\"",
      "",
      "      export HCCL_IF_IP=\"$LOCAL_IP\"",
      "      export GLOO_SOCKET_IFNAME=\"$NIC_NAME\"",
      "      export TP_SOCKET_IFNAME=\"$NIC_NAME\"",
      "      export HCCL_SOCKET_IFNAME=\"$NIC_NAME\"",
      "",
      "      exec vllm serve \"$MODEL_PATH\" \\",
      "        --host 0.0.0.0 \\",
      "        --port \"$PORT\" \\",
      "        --served-model-name dsv4 \\",
      "        --data-parallel-size \"$dp_size\" \\",
      "        --data-parallel-multi-port-external-lb \\",
      "        --data-parallel-size-local \"$local_dp_size\" \\",
      "        --data-parallel-start-rank \"$((NODE_RANK * local_dp_size))\" \\",
      "        --data-parallel-address \"$MASTER_IP\" \\",
      "        --data-parallel-rpc-port 29461 \\",
      "        --tensor-parallel-size \"$tp_size\" \\",
      "        --enable-expert-parallel \\",
      "        --max-model-len 262144 \\",
      "        --max-num-batched-tokens 8192 \\",
      "        --max-num-seqs 32 \\",
      "        --gpu-memory-utilization 0.9 \\",
      "        --tokenizer-mode deepseek_v4 \\",
      "        --tool-call-parser deepseek_v4 \\",
      "        --enable-auto-tool-choice \\",
      "        --reasoning-parser deepseek_v4 \\",
      "        --block-size 32 \\",
      "        --quantization ascend \\",
      "        --enforce-eager \\",
      "        --no-disable-hybrid-kv-cache-manager \\",
      "        --kv-transfer-config '{",
      "          \"kv_connector\": \"MultiConnector\",",
      "          \"kv_role\": \"kv_producer\",",
      "          \"engine_id\": \"0\",",
      "          \"kv_connector_extra_config\": {",
      "            \"connectors\": [",
      "              {",
      "                \"kv_connector\": \"MooncakeHybridConnector\",",
      "                \"kv_role\": \"kv_producer\",",
      "                \"kv_port\": \"29451\",",
      "                \"kv_connector_extra_config\": {",
      "                  \"prefill\": {\"dp_size\": 2, \"tp_size\": 4},",
      "                  \"decode\": {\"dp_size\": 8, \"tp_size\": 1}",
      "                }",
      "              },",
      "              {",
      "                \"kv_connector\": \"UCMConnector\",",
      "                \"kv_connector_module_path\": \"ucm.integration.vllm.ucm_connector\",",
      "                \"kv_role\": \"kv_both\",",
      "                \"kv_connector_extra_config\": {\"UCM_CONFIG_FILE\": \"/uc-stack/ucm.yaml\"}",
      "              }",
      "            ]",
      "          }",
      "        }'",
      "    /uc-stack/ucm.yaml: |",
      "      ucm_connectors:",
      "        - ucm_connector_name: \"UcmPipelineStore\"",
      "          ucm_connector_config:",
      "            store_pipeline: \"Cache|Posix\"",
      "            storage_backends: \"/mnt/ucm-cache\"",
      "            posix_capacity_gb: 10240",
      "            cache_buffer_capacity_gb: 80",
      "            posix_io_engine: \"aio\"",
      "            posix_data_trans_concurrency: 128",
      "- name: decode",
      "  image: registry.example.internal/flash_stor/vllm-ascend:v0.34.0rc1-ucm-0.11.0rc2",
      "  storage:",
      "  - name: shm",
      "    mountPath: /dev/shm",
      "    emptyDir:",
      "      medium: Memory",
      "      sizeLimit: 32Gi",
      "  - name: models",
      "    mountPath: /mnt/model",
      "    nfs:",
      "      server: 192.0.2.6",
      "      path: /public_model",
      "  resources:",
      "    requests: {cpu: '180', memory: 320Gi, huawei.com/Ascend910: '8'}",
      "    limits: {cpu: '180', memory: 320Gi, huawei.com/Ascend910: '8'}",
      "  affinity: {}",
      "  replicas: 1",
      "  podsPerInstance: 1",
      "  http:",
      "    ports:",
      "    - 28283",
      "    - 28284",
      "    - 28285",
      "    - 28286",
      "    - 28287",
      "    - 28288",
      "    - 28289",
      "    - 28290",
      "  script: /uc-stack/decode.sh",
      "  files:",
      "    /uc-stack/decode.sh: |",
      "      #!/usr/bin/env bash",
      "",
      "      set -euo pipefail",
      "      MODEL_PATH=\"/mnt/model/DeepSeek-V4-Flash-0731-w8a8\"",
      "",
      "      tp_size=1",
      "      source /etc/uc-stack/local-dp.sh",
      "      local_dp_size=$(vllm_multi_port_size)",
      "      dp_size=$((GROUP_SIZE * local_dp_size))",
      "",
      "      export OMP_PROC_BIND=false",
      "      export OMP_NUM_THREADS=10",
      "      export PYTORCH_NPU_ALLOC_CONF=expandable_segments:True",
      "      export HCCL_BUFFSIZE=512",
      "      export HCCL_OP_EXPANSION_MODE=\"AIV\"",
      "      export HCCL_CONNECT_TIMEOUT=1200",
      "      export VLLM_ENGINE_READY_TIMEOUT_S=36000",
      "      export ASCEND_RT_VISIBLE_DEVICES=\"${ASCEND_RT_VISIBLE_DEVICES:-0,1,2,3,4,5,6,7}\"",
      "",
      "      export HCCL_IF_IP=\"$LOCAL_IP\"",
      "      export GLOO_SOCKET_IFNAME=\"$NIC_NAME\"",
      "      export TP_SOCKET_IFNAME=\"$NIC_NAME\"",
      "      export HCCL_SOCKET_IFNAME=\"$NIC_NAME\"",
      "",
      "      exec vllm serve \"$MODEL_PATH\" \\",
      "        --host 0.0.0.0 \\",
      "        --port \"$PORT\" \\",
      "        --served-model-name dsv4 \\",
      "        --data-parallel-size \"$dp_size\" \\",
      "        --data-parallel-multi-port-external-lb \\",
      "        --data-parallel-size-local \"$local_dp_size\" \\",
      "        --data-parallel-start-rank \"$((NODE_RANK * local_dp_size))\" \\",
      "        --data-parallel-address \"$MASTER_IP\" \\",
      "        --data-parallel-rpc-port 29462 \\",
      "        --tensor-parallel-size \"$tp_size\" \\",
      "        --enable-expert-parallel \\",
      "        --max-model-len 262144 \\",
      "        --max-num-batched-tokens 400 \\",
      "        --max-num-seqs 32 \\",
      "        --async-scheduling \\",
      "        --gpu-memory-utilization 0.95 \\",
      "        --tokenizer-mode deepseek_v4 \\",
      "        --tool-call-parser deepseek_v4 \\",
      "        --enable-auto-tool-choice \\",
      "        --reasoning-parser deepseek_v4 \\",
      "        --block-size 32 \\",
      "        --quantization ascend \\",
      "        --no-enable-prefix-caching \\",
      "        --compilation-config '{\"cudagraph_mode\": \"FULL_DECODE_ONLY\"}' \\",
      "        --no-disable-hybrid-kv-cache-manager \\",
      "        --kv-transfer-config '{",
      "          \"kv_connector\": \"MooncakeHybridConnector\",",
      "          \"kv_role\": \"kv_consumer\",",
      "          \"kv_port\": \"29452\",",
      "          \"engine_id\": \"1\",",
      "          \"kv_connector_extra_config\": {",
      "            \"prefill\": {\"dp_size\": 2, \"tp_size\": 4},",
      "            \"decode\": {\"dp_size\": 8, \"tp_size\": 1}",
      "          }",
      "        }'",
      "- name: proxy",
      "  image: registry.example.internal/flash_stor/vllm-ascend:v0.34.0rc1-ucm-0.11.0rc2",
      "  storage: []",
      "  resources:",
      "    requests: {cpu: '16', memory: 8Gi, huawei.com/Ascend910: '0'}",
      "    limits: {cpu: '16', memory: 8Gi, huawei.com/Ascend910: '0'}",
      "  affinity: {}",
      "  replicas: 1",
      "  dependencies:",
      "  - prefill",
      "  - decode",
      "  podsPerInstance: 1",
      "  http:",
      "    ports:",
      "    - 28291",
      "  script: /uc-stack/proxy.sh",
      "  files:",
      "    /uc-stack/proxy.sh: |",
      "      #!/usr/bin/env bash",
      "      set -euo pipefail",
      "      exec python3 /vllm-workspace/vllm-ascend/examples/disaggregated_prefill_v1/load_balance_proxy_server_example.py \\",
      "        --host 0.0.0.0 --port \"$PORT\" --workers 8 \\",
      "        --prefiller-hosts ${prefill_hosts:?} \\",
      "        --prefiller-ports ${prefill_ports:?} \\",
      "        --decoder-hosts ${decode_hosts:?} \\",
      "        --decoder-ports ${decode_ports:?}",
      "gang:",
      "- prefill",
      "- decode",
      "service:",
      "  role: proxy",
      "podOverrides:",
      "  proxy:",
      "    readinessProbe:",
      "      exec:",
      "        command:",
      "        - python3",
      "        - /etc/uc-stack/check-proxy-ready.py",
    ].join('\n'),
    parameters: [],
    exports: ['AG_SERVED_URL', 'AG_SERVED_MODEL_NAME', 'AG_MODEL_PATH', 'AG_DEPLOY_REF'],
    consumes: [],
    clean_runner: 'genet-clean',
    readme: [
      '# genet-deploy',
      '',
      '读取 Genet 部署描述（values）并轮询到就绪，导出 `AG_SERVED_URL` 等四件套。',
      '',
      '## 提交前检查',
      '',
      '- `service.role` 指向生成 API Service 的角色；',
      '- `roles[].http.ports` 至少一个端口；',
      '- 资源与镜像写在 `roles[]` 里。',
      '',
      '## 相关文档',
      '',
      '- [aisbench-acc 的 README](../aisbench-acc/README.md)',
    ].join('\n'),
  }),
  runnerWire({
    name: 'exist-deploy',
    version: '1.0.0',
    display_name: '已有服务接入（内置）',
    description:
      '接入一个已存在的 OpenAI 兼容服务：探 /models 校验可达与模型存在，导出四件套；不创建任何集群对象，无 clean 阶段。',
    role: 'deploy',
    on_failure: 'abort_task',
    exclusive: false,
    input_format: 'jsonl',
    input_cardinality: 'single',
    placeholder: '{"url":"http://10.0.0.10:8000/v1","model_name":"Qwen3-32B","model_path":"/models/Qwen3-32B"}',
    parameters: [
      { name: 'url', type: 'string', required: true, description: 'OpenAI 兼容 base URL（scheme://host:port/v1）' },
      { name: 'model_name', type: 'string', required: false, description: '服务端模型名；给了就校验在 /models 列表里，没给取列表首项' },
      {
        name: 'model_path',
        type: 'string',
        required: false,
        enum_source: 'model_catalog',
        description: '容器内模型权重路径；可从 /models 目录列举里选，也可自定义',
      },
      { name: 'ready_timeout_seconds', type: 'integer', required: false, description: '就绪探测窗口（秒），缺省 120' },
    ],
    exports: ['AG_SERVED_URL', 'AG_SERVED_MODEL_NAME', 'AG_MODEL_PATH', 'AG_DEPLOY_REF'],
    consumes: [],
  }),
  runnerWire({
    name: 'mock-deploy',
    version: '1.2.0',
    display_name: 'Mock 服务接入（内置）',
    description:
      'exist-deploy 的预设条目：同一镜像、同一实现，只是预填了平台内置 mock-llm 的地址与模型名——选中即零输入。',
    role: 'deploy',
    on_failure: 'abort_task',
    exclusive: false,
    input_format: 'jsonl',
    input_cardinality: 'single',
    placeholder: '{}',
    parameters: [
      { name: 'url', type: 'string', required: false, description: 'OpenAI 兼容基地址；缺省用 AG_ENDPOINT_URL（chart 内置 mock-llm）' },
      { name: 'model_name', type: 'string', required: false, description: '服务端模型名；缺省 mock-llm' },
      {
        name: 'model_path',
        type: 'string',
        required: false,
        enum_source: 'model_catalog',
        description: '容器内模型权重路径；mock 服务无权重，一般不填',
      },
      { name: 'ready_timeout_seconds', type: 'integer', required: false, description: '就绪探测窗口（秒），缺省 120' },
    ],
    exports: ['AG_SERVED_URL', 'AG_SERVED_MODEL_NAME', 'AG_MODEL_PATH', 'AG_DEPLOY_REF'],
    consumes: [],
  }),
  runnerWire({
    name: 'genet-clean',
    version: '1.0.1',
    display_name: '服务拆除（内置）',
    description: '消费 AG_DEPLOY_REF 调 Genet 卸载 release 并判干净；finally 语义执行。仅由 deploy runner 的 clean_runner 声明注入。',
    role: 'clean',
    on_failure: 'abort_task',
    exclusive: false,
    input_format: 'jsonl',
    input_cardinality: 'single',
    placeholder: '{}',
    parameters: [],
    exports: [],
    consumes: ['AG_DEPLOY_REF'],
  }),
  runnerWire({
    name: 'aisbench-acc',
    version: '1.0.0',
    display_name: '数据集精度评测',
    description: '数据集精度评测，输出逐数据集 accuracy。',
    role: 'test',
    on_failure: 'continue',
    exclusive: false,
    input_format: 'jsonl',
    placeholder: '{"dataset":"/data/gsm8k.jsonl","limit":200}',
    parameters: [
      { name: 'dataset', type: 'string', required: true, description: '数据集在容器内的绝对路径' },
      { name: 'limit', type: 'integer', required: false, description: '最多评测多少条样本' },
    ],
    readme: [
      '# aisbench-acc',
      '',
      '数据集精度评测：输出逐数据集 accuracy。',
      '',
      '## 最小输入',
      '',
      '```json',
      '{"dataset":"/data/gsm8k.jsonl","limit":200}',
      '```',
    ].join('\n'),
  }),
  runnerWire({
    name: 'aisbench-perf',
    version: '1.0.0',
    display_name: '性能压测',
    description: '性能压测，输出 TTFT / TPOT / 吞吐。独占 Endpoint，避免与其它 Task 的 runner 互相干扰。',
    role: 'test',
    on_failure: 'continue',
    exclusive: true,
    input_format: 'jsonl',
    placeholder: '{"input_len":512,"output_len":128,"concurrency":8}',
    parameters: [
      { name: 'input_len', type: 'integer', required: true, description: '输入长度' },
      { name: 'output_len', type: 'integer', required: true, description: '输出长度' },
      { name: 'concurrency', type: 'integer', required: true, description: '并发档位' },
    ],
  }),
  // 票 #60 / D-60：同名多版本 —— 0.2.0 是当前版，0.1.0 已退役（目录里已移除，历史 Task 仍按 name@version 引用）
  runnerWire({
    name: 'aisbench-sla',
    version: '0.2.0',
    display_name: 'SLA 时延评测',
    description: '按目标 SLA 测首包与每 token 时延，输出达标率。',
    role: 'test',
    on_failure: 'continue',
    exclusive: false,
    input_format: 'jsonl',
    placeholder: '{"target_ttft_ms":800,"target_tpot_ms":30,"samples":200}',
    parameters: [
      { name: 'target_ttft_ms', type: 'integer', required: true, description: '首包时延目标（毫秒）' },
      { name: 'target_tpot_ms', type: 'integer', required: false, description: '每 token 时延目标（毫秒）' },
      { name: 'samples', type: 'integer', required: false, description: '采样条数' },
    ],
  }),
  {
    ...runnerWire({
      name: 'aisbench-sla',
      version: '0.1.0',
      display_name: 'SLA 时延评测',
      description: '旧版：只测首包时延，没有 TPOT 目标。',
      role: 'test',
      on_failure: 'continue',
      exclusive: false,
      input_format: 'jsonl',
      placeholder: '{"target_ttft_ms":900}',
      parameters: [
        { name: 'target_ttft_ms', type: 'integer', required: true, description: '首包时延目标（毫秒）' },
      ],
    }),
    // 已退役：默认不出现在目录里，只有 ?include_retired=true 才回
    retired: true,
    latest: false,
  },
  runnerWire({
    name: 'genet-yaml-check',
    version: '1.1.0',
    display_name: '部署描述静态检查',
    description: '对 Genet 部署描述（YAML）做静态体检：必填段、缩进、显存估值。演示 input_format=yaml 的 Runner。',
    role: 'test',
    on_failure: 'continue',
    exclusive: false,
    input_format: 'yaml',
    placeholder: 'model: Qwen3-32B\nreplicas: 1\nresources:\n  gpu: 8',
    parameters: [],
    consumes: [],
  }),
]

/* ================================================================ 内部状态 */

interface MockState {
  tasks: Record<string, TaskDetail>
  /** `${taskId}:${attemptNo}` → 该 attempt 的 runner 执行记录（按 seq 升序） */
  attemptRunners: Record<string, RunnerExecution[]>
  /** `${taskId}:${attemptNo}:${seq}` → runner 日志文本 */
  logs: Record<string, string>
  /** 运行中日志的"新行"计数：模拟服务端 stdout 在两次轮询之间增长 */
  logTicks: Record<string, number>
  /** `${taskId}:${attemptNo}#${pod}` → Deploy 日志行（持久化，轮询时按 offset 追加） */
  deployLogLines: Record<string, string[]>
  deployLogTicks: Record<string, number>
  /** `${taskId}:${attemptNo}` → DeploySnapshot */
  deploys: Record<string, DeploySnapshot>
  events: Record<string, TaskEvent[]>
  seq: Record<string, number>
  runners: RunnerWire[]
  /** `${taskId}` → 提交原文快照（C-8.2 / D-76 重试回填用） */
  manifests: Record<string, TaskManifest>
  clusters: Cluster[]
  /** `/admin/*` 的数据（P1） */
  profiles: ExecutionProfile[]
  adminClusters: AdminCluster[]
  /** 平台级统一共享挂载（D-65）：运行时真源，默认空 */
  sharedMounts: SharedMount[]
  /** 部署 YAML 库（D-89）：条目 + 追加式不可变的多版本 yaml（归档 = 从列表消失） */
  deployYamls: MockDeployYaml[]
  /** Skill 库（D-91）：条目 + 追加式不可变的多版本 Markdown（草稿/已发布/已废弃） */
  skills: MockSkill[]
  secrets: AdminSecret[]
  audit: AuditEntry[]
  /** 被管理员「取消部署」（重放 clean）后的服务名；mock 中从服务清单隐藏 */
  removedServices: string[]
  timers: Map<string, ReturnType<typeof setInterval>>
}

const state: MockState = {
  sharedMounts: [],
  deployYamls: seedDeployYamls(),
  skills: seedSkills(),
  tasks: {},
  attemptRunners: {},
  logs: {},
  logTicks: {},
  deployLogLines: {},
  deployLogTicks: {},
  deploys: {},
  events: {},
  seq: {},
  runners: clone(RUNNERS),
  manifests: {},
  clusters: [],
  profiles: [],
  adminClusters: [],
  secrets: [],
  audit: [],
  removedServices: [],
  timers: new Map(),
}

/** API 派生字段（与后端同口径）：最新版本未锁定才存在未发布候选；回滚发布后不能只看 latest > published。 */
function withSkillPending(skill: Skill): Skill {
  const row = state.skills.find((item) => item.skill.id === skill.id)
  const latest = row?.versions.find((v) => v.version === skill.latest_version)
  return { ...clone(skill), has_unpublished_candidate: Boolean(latest && !latest.locked) }
}

function withDeployYamlPending(entry: DeployYamlEntry): DeployYamlEntry {
  const row = state.deployYamls.find((item) => item.entry.id === entry.id)
  const latest = row?.versions.find((v) => v.version === entry.latest_version)
  return { ...clone(entry), has_unpublished_candidate: Boolean(latest && !latest.locked) }
}

let nextMockSkillSeq = state.skills.reduce((max, row) => Math.max(max, row.skill.seq), 0)

/** mock 的"长时间运行"runner：状态机不推进它（用来演示 / 验证日志轮询） */
const stickyRunners = new Set<string>()

/* ================================================================ 造数据 */

interface RunnerSeed {
  name: string
  runner: string
  role?: RunnerRole
  status?: RunnerStatus
  input?: string
  waiting?: WaitingReason
  statusReason?: 'upstream_abort' | 'canceled'
  error?: Failure
  errorCode?: string
  startedMinAgo?: number
  durationSec?: number
  sticky?: boolean
  /** 冻结的时限（秒）：提交体 runners[].timeout_seconds 或平台默认 14400（与后端同口径） */
  timeoutSeconds?: number
}

interface TaskSeed {
  id: string
  name: string
  status: TaskStatus
  submittedBy: string
  submittedMinAgo: number
  durationSec?: number
  /** deploy 模式（含 Genet 部署描述原文）；不填则看 service */
  deploySpec?: string
  /** 部署方 runner（默认 genet-deploy；mock-deploy 用于验证 ready 但 pod_count=0） */
  deployRunner?: string
  /** mock 部署成功后回填的模型名 / 模型路径（endpoint 的可见事实） */
  modelName?: string
  modelPath?: string
  deployState?: 'queued' | 'accepted' | 'deploying' | 'ready' | 'blocked'
  waitedSeconds?: number
  pods?: DeployPod[]
  /** #362 / #360 fixture：部署失败归类与可选的人读字段（旧后端没有 message/next_action 时也要可读） */
  deployReason?: string | null
  deployReasonCode?: string | null
  deployMessage?: string | null
  deployNextAction?: string | null
  deployFailure?: Failure | null
  /** 拆除收口覆盖（clean 失败 fixture）；undefined = 按原种子规则（genet 终态即 verified） */
  uninstall?: DeployUninstall | null
  /** 外接模式（service）：直接给已有服务 */
  service?: { url: string; model_name?: string; model_path?: string }
  error?: Failure
  env?: Record<string, string>
  secrets?: Record<string, string>
  runners: RunnerSeed[]
  /** 已跑过的 attempt 数 - 1（历史 attempt 全部 succeeded 略化） */
  extraAttempts?: number
}

/** 注入的内置 runner 行名（D-70：用户不可手动添加）。deploy/clean 行名 = 引用的 runner 名（种子自带）。 */
const INJECTED = { precheck: 'precheck' } as const

function runnerNameOf(seed: RunnerSeed): string {
  if (seed.runner === 'endpoint-probe') return INJECTED.precheck
  return seed.name
}

function runnerLog(seed: RunnerSeed, startedAt: string | null | undefined): string {
  const t = startedAt
    ? new Date(startedAt).toLocaleTimeString('zh-CN', { hour12: false })
    : '--:--:--'
  if (seed.role === 'deploy') {
    return [
      `[${t}] [genet] release arg-mock0001 install --no-wait`,
      `[${t}] [genet] phase=deploying: pulling weights for Qwen3-32B`,
      `[${t}] [genet] phase=ready: endpoint written to exports (AG_SERVED_URL)`,
    ].join('\n')
  }
  if (seed.runner === 'endpoint-probe') {
    return [
      `[${t}] 探活 <AG_SERVED_URL>/chat/completions max_tokens=1 stream=true`,
      `[${t}] 第 1 次探测：未就绪 —— HTTP 503 {"error":"model loading"}`,
      `[${t}] 第 2 次探测：HTTP 200，收到 SSE 数据帧，服务可出 token`,
      `结论：status=succeeded（等待 38s）`,
    ].join('\n')
  }
  if (seed.role === 'clean') {
    return [`[${t}] [genet] uninstall release arg-mock0001`, `[${t}] [genet] GET /releases/arg-mock0001 → 404，判定干净`].join('\n')
  }
  if (seed.status === 'failed') {
    return [
      `[${t}] loading input ${seed.input ?? ''}`,
      `[${t}] ERROR connection reset by peer (attempt=1)`,
      `[${t}] Traceback (most recent call last):`,
      `[${t}] requests.exceptions.ConnectionError: RemoteDisconnected`,
      `结论：status=failed exit=1 code=RUNNER_NONZERO_EXIT`,
    ].join('\n')
  }
  if (seed.runner === 'aisbench-perf') {
    return [
      `[${t}] [sweep] input_len=512 output_len=128 concurrency=1..8`,
      `[${t}] [sweep] 24 combos, 24 ok`,
      `[${t}] ttft p95=143.7ms  tpot mean=21.4ms  throughput=1482.6 tokens/s`,
    ].join('\n')
  }
  return [`[${t}] input ${seed.input ?? ''}`, `[${t}] 200 samples done`, `[${t}] accuracy=0.8421`].join('\n')
}

/** 组装一个 attempt 的 runner 执行记录（严格串行：seq 从 1 递增）。 */
function buildRunners(taskId: string, attemptNo: number, seeds: RunnerSeed[]): RunnerExecution[] {
  return seeds.map((seed, index) => {
    const seq = index + 1
    const wire = state.runners.find((r) => r.name === seed.runner)
    const started = seed.startedMinAgo == null ? null : iso(seed.startedMinAgo)
    const startedAt = started ? new Date(started) : null
    const finishedAt =
      startedAt && seed.durationSec != null ? new Date(startedAt.getTime() + seed.durationSec * 1000).toISOString() : null
    const status = seed.status ?? 'pending'
    const hasResult = ['test', 'pre_check'].includes(seed.role ?? 'test') && status === 'succeeded'
    // 输入快照（E-Q8）：每 runner 一个子目录，真正的输入文件是 params.<ext>（§5.3 约定名）
    const inputFormat = wire?.input_format ?? 'jsonl'
    const inputExt = inputFormat === 'yaml' ? 'yaml' : inputFormat === 'text' ? 'txt' : 'jsonl'
    return {
      task_id: taskId,
      attempt_no: attemptNo,
      seq,
      name: runnerNameOf(seed),
      runner_name: seed.runner,
      runner_version: wire?.version ?? '1.0.0',
      role: seed.role ?? 'test',
      image_ref: wire?.image ?? `registry.example.internal/argus/${seed.runner}:1.0.0`,
      image_digest: `sha256:${taskId.replace(/[^a-z0-9]/gi, '').slice(0, 12)}d1e7`,
      profile: 'k8s-npu',
      input_ref: `attempts/${attemptNo}/input/${seq}/`,
      input_file: `attempts/${attemptNo}/input/${seq}/params.${inputExt}`,
      on_failure: wire?.on_failure ?? 'continue',
      timeout_seconds: seed.timeoutSeconds ?? 14400,
      status,
      status_reason: seed.statusReason ?? null,
      waiting_reason: seed.waiting ?? null,
      endpoint_key: null,
      endpoint_exclusive: wire?.concurrency?.endpoint_exclusive ?? false,
      exit_code: status === 'succeeded' ? 0 : status === 'failed' ? 1 : null,
      error_code: seed.error?.code ?? (seed.errorCode as Failure['code'] | undefined) ?? null,
      error: seed.error ?? null,
      exports_ref: status === 'succeeded' ? `attempts/${attemptNo}/exports/${seq}.exports.env` : null,
      // 产物三选一（D-74）：仅产出 result.json 时指向之；html/csv 或 deploy/clean 为 null
      result_ref: hasResult ? `attempts/${attemptNo}/runners/${seq}/result.json` : null,
      log_ref: `attempts/${attemptNo}/runners/${seq}/logs/stdout.log`,
      started_at: startedAt ? startedAt.toISOString() : null,
      finished_at: finishedAt,
      executor_ref: {
        cluster: 'prod-npu-01',
        namespace: 'argus',
        job: `argus-${taskId}-1-${seq}`,
      },
    } satisfies RunnerExecution
  })
}

function countsOf(runners: RunnerExecution[]): NonNullable<Task['runner_counts']> {
  const counts = { total: runners.length, succeeded: 0, failed: 0, pending: 0, running: 0, skipped: 0, canceled: 0 }
  for (const r of runners) {
    if (r.status === 'succeeded') counts.succeeded += 1
    else if (r.status === 'failed') counts.failed += 1
    else if (r.status === 'skipped') counts.skipped += 1
    else if (r.status === 'canceled') counts.canceled += 1
    else if (['preparing', 'running'].includes(r.status)) counts.running += 1
    else counts.pending += 1
  }
  return counts
}

function isTerminalTask(status: TaskStatus): boolean {
  return ['succeeded', 'failed', 'service_unavailable', 'canceled'].includes(status)
}

function seedTask(seed: TaskSeed): TaskDetail {
  const taskId = seed.id
  const endpoint: Endpoint | null = seed.deploySpec
    ? (seed.deployState ?? 'ready') === 'ready'
      ? endpointOf('http://10.0.1.20:8000/v1', seed.modelName ?? 'Qwen3-32B', 'genet', 'arg-mock0001', seed.modelPath ?? '/models/Qwen3-32B')
      : null
    : seed.service
      ? endpointOf(seed.service.url, seed.service.model_name ?? 'Qwen3-32B', 'service')
      : null

  // 当前 attempt 的序号：有历史 attempt（重试产生的）时，正在跑的这一轮是最后一个。
  // runner / deploy 快照 / 日志 / 事件都挂在**当前** attempt 上——否则状态机按 current_attempt
  // 找不到 runner，会把一条运行中的 Task 在 3.5s 内判成「成功，0 个 runner」。
  const extraAttempts = seed.extraAttempts ?? 0
  const attemptNo = extraAttempts + 1
  const runners = buildRunners(taskId, attemptNo, seed.runners)
  const attempts: Attempt[] = []
  for (let i = 1; i <= extraAttempts; i += 1) {
    attempts.push({
      task_id: taskId,
      attempt_no: i,
      status: 'succeeded',
      trigger: i === 1 ? 'initial' : 'retry',
      input_ref: `attempts/${i}/input/`,
      exports_ref: `attempts/${i}/exports/`,
      deploy_state_ref: seed.deploySpec ? `attempts/${i}/deploy-state.json` : null,
      error: null,
      started_at: iso(seed.submittedMinAgo + 40 * (extraAttempts - i + 1)),
      finished_at: iso(seed.submittedMinAgo + 30 * (extraAttempts - i + 1)),
    })
  }
  attempts.push({
    task_id: taskId,
    attempt_no: attemptNo,
    status: isTerminalTask(seed.status)
      ? seed.status === 'succeeded'
        ? 'succeeded'
        : seed.status === 'canceled'
          ? 'canceled'
          : 'failed'
      : 'running',
    trigger: extraAttempts > 0 ? 'retry' : 'initial',
    input_ref: `attempts/${attemptNo}/input/`,
    exports_ref: `attempts/${attemptNo}/exports/`,
    deploy_state_ref: seed.deploySpec ? `attempts/${attemptNo}/deploy-state.json` : null,
    error: seed.error ?? null,
    started_at: iso(Math.max(0, seed.submittedMinAgo - 0.2)),
    finished_at: isTerminalTask(seed.status) ? iso(Math.max(0, seed.submittedMinAgo - (seed.durationSec ?? 0) / 60)) : null,
  })

  const deploy: DeploySnapshot = {
    task_id: taskId,
    deploy: seed.deploySpec
      ? {
          runner: seed.deployRunner ?? 'genet-deploy',
          version: seed.deployRunner === 'mock-deploy' ? '1.2.0' : '1.0.0',
          input: seed.deploySpec,
          spec_digest: 'sha256:9f2a',
          namespace: 'argus',
          release_name: 'arg-mock0001',
          deploy_state_ref: `attempts/${attemptNo}/deploy-state.json`,
          phase: seed.deployState ?? 'ready',
          genet_status: (seed.deployState ?? 'ready') === 'ready' ? 'deployed' : 'pending-install',
          reason: seed.deployReason !== undefined ? seed.deployReason : seed.deployState === 'blocked' ? 'timeout' : null,
          reason_code: seed.deployReasonCode ?? null,
          message: seed.deployMessage ?? null,
          next_action: seed.deployNextAction ?? null,
          waited_seconds: seed.waitedSeconds ?? null,
          pod_count: seed.pods?.length ?? null,
          label_selector: 'app=genet-qwen3-32b',
          queue:
            seed.deployState === 'queued'
              ? { phase: 'Pending', pending: 6, inqueue: 6, running: 0, position: null }
              : null,
          endpoint,
          queued_at: iso(seed.submittedMinAgo),
          ready_at: seed.deployState === 'ready' ? iso(Math.max(0, seed.submittedMinAgo - 4)) : null,
          cancel_requested_at: null,
          failure: seed.deployFailure ?? null,
          uninstall:
            seed.uninstall !== undefined
              ? seed.uninstall
              : isTerminalTask(seed.status) && seed.deploySpec && seed.deployRunner !== 'mock-deploy'
                ? { state: 'verified', verified_at: iso(1), cleanup_errors: [] }
                : null,
        }
      : null,
    pods: clone(seed.pods ?? []),
    deploy_timeout_seconds: 259200,
  }
  state.deploys[`${taskId}:${attemptNo}`] = deploy

  const detail: TaskDetail = {
    id: taskId,
    name: seed.name,
    status: seed.status,
    submitted_by: seed.submittedBy,
    submitted_at: iso(seed.submittedMinAgo),
    started_at: iso(Math.max(0, seed.submittedMinAgo - 0.2)),
    finished_at: isTerminalTask(seed.status)
      ? iso(Math.max(0, seed.submittedMinAgo - (seed.durationSec ?? 0) / 60))
      : null,
    endpoint,
    deploy: deploy.deploy,
    env: seed.env ?? {},
    secret_env: Object.entries(seed.secrets ?? {}).map(([name, secret_ref]) => ({ name, secret_ref })),
    error: seed.error ?? null,
    retry_of: null,
    current_attempt: extraAttempts + 1,
    runner_counts: countsOf(runners),
    revision: 3,
    attempts,
    runners,
  }
  state.tasks[taskId] = detail
  state.attemptRunners[`${taskId}:${attemptNo}`] = runners
  // 种子任务的提交原文快照（getTaskManifest / 重试回填用）：从 seed 反推一份合理的 manifest
  state.manifests[taskId] = {
    task: {
      name: seed.name,
      ...(seed.deploySpec ? { deploy: { runner: seed.deployRunner ?? 'genet-deploy', version: seed.deployRunner === 'mock-deploy' ? '1.2.0' : '1.0.0', input: seed.deploySpec } } : {}),
      ...(seed.service ? { service: seed.service } : {}),
      precheck: 'auto',
      env: seed.env ?? {},
      secrets: seed.secrets ?? {},
      runners: seed.runners
        // 注入行（precheck / deploy / clean）不进 runners[]：deploy 由提交体 deploy 块表达，D-70
        .filter((r) => r.runner !== 'endpoint-probe' && r.role !== 'deploy' && r.role !== 'clean')
        .map((r) => ({
          name: r.name,
          runner: r.runner,
          version: '1.0.0',
          execution: { profile: 'k8s-npu' },
          ...(r.input ? { input: r.input } : {}),
        })),
    },
  }
  for (const runner of runners) {
    const seedForLog = seed.runners[runner.seq - 1]
    if (seedForLog) state.logs[`${taskId}:${attemptNo}:${runner.seq}`] = runnerLog(seedForLog, runner.started_at)
    if (seedForLog?.sticky) stickyRunners.add(`${taskId}:${attemptNo}:${runner.seq}`)
  }

  // 事件历史：给首屏一条可读的时间线
  let seqNo = 0
  const push = (
    type: EventType,
    from: string | null,
    to: string | null,
    extra?: Partial<TaskEvent>,
  ) => {
    seqNo += 1
    const events = state.events[taskId] ?? []
    events.push({
      seq: seqNo,
      type,
      task_id: taskId,
      attempt_no: extra?.attempt_no ?? attemptNo,
      runner_seq: extra?.runner_seq ?? null,
      at: iso(Math.max(0, seed.submittedMinAgo - seqNo * 0.3)),
      from,
      to,
      reason: extra?.reason ?? null,
      payload: extra?.payload ?? null,
    })
    state.events[taskId] = events
  }
  push('submitted', null, 'submitted', { payload: { runner_count: runners.length } })
  for (const runner of runners) {
    if (runner.status === 'pending' || runner.status === 'skipped') continue
    if (runner.status === 'canceled') {
      push('runner_finished', 'running', 'canceled', { runner_seq: runner.seq, payload: { status: 'canceled' } })
      continue
    }
    if (runner.started_at) push('runner_started', null, 'running', { runner_seq: runner.seq })
    if (runner.finished_at) {
      push('runner_finished', 'running', runner.status, {
        runner_seq: runner.seq,
        payload: { status: runner.status, exit_code: runner.exit_code, error_code: runner.error_code },
      })
      if (runner.status === 'succeeded') push('exports_harvested', null, null, { runner_seq: runner.seq })
    }
  }
  if (isTerminalTask(seed.status)) {
    push('clean_finished', 'running', 'succeeded')
    push('task_finished', 'running', seed.status, { payload: { status: seed.status } })
    push('report.written', null, null)
  }
  state.seq[taskId] = seqNo

  return detail
}

const PODS_SINGLE: DeployPod[] = [
  { name: 'genet-qwen3-32b-0', role: 'main', node: 'npu-01', restarts: 0, ready: true, started_at: iso(30), last_seen_at: iso(0) },
]

const PODS_PD: DeployPod[] = [
  { name: 'genet-qwen3-32b-router-0', role: 'router', node: 'npu-01', restarts: 0, ready: true, started_at: iso(30), last_seen_at: iso(0) },
  { name: 'genet-qwen3-32b-prefill-0', role: 'prefill', node: 'npu-01', restarts: 0, ready: true, started_at: iso(30), last_seen_at: iso(0) },
  { name: 'genet-qwen3-32b-decode-0', role: 'decode', node: 'npu-02', restarts: 1, ready: true, started_at: iso(30), last_seen_at: iso(0) },
  { name: 'genet-qwen3-32b-decode-1', role: 'decode', node: 'npu-03', restarts: 0, ready: true, started_at: iso(30), last_seen_at: iso(0) },
]

function seedAll(): void {
  state.clusters = [
    {
      name: 'prod-npu-01',
      api_server: 'https://10.0.0.2:6443',
      description: '生产 NPU 集群（Volcano 调度）',
      last_check_at: iso(2),
      last_check_result: 'ok',
    },
    {
      name: 'prod-gpu-02',
      api_server: 'https://10.0.0.12:6443',
      description: 'GPU 共享集群',
      last_check_at: iso(5),
      last_check_result: 'ok',
    },
  ]

  // /admin/* 的种子（P1）：Profile 必须有 k8s-npu，提交页与契约都依赖它存在
  state.profiles = [
    {
      name: 'k8s-npu',
      cluster: 'prod-npu-01',
      namespace: 'argus',
      mounts: [{ name: 'dataset', pvc: 'argus-dataset', sub_path: null, kind: 'dataset' }],
      scheduler: 'volcano',
      queue: 'npu-batch',
      image_pull_secrets: ['registry-cred'],
      resource_defaults: { cpu: '4', memory: '16Gi' },
      deploy_timeout_seconds: 259200,
    },
    {
      name: 'k8s-gpu',
      cluster: 'prod-gpu-02',
      namespace: 'argus',
      mounts: [],
      scheduler: 'default',
      queue: null,
      image_pull_secrets: [],
      resource_defaults: { cpu: '2', memory: '8Gi' },
      deploy_timeout_seconds: 86400,
    },
  ]

  state.adminClusters = state.clusters.map((cluster) => ({
    name: cluster.name,
    api_server: cluster.api_server,
    kubeconfig_key: `${cluster.name}.kubeconfig`,
    namespace: 'argus',
    description: cluster.description ?? null,
    last_check_at: cluster.last_check_at ?? null,
    last_check_result: cluster.last_check_result ?? null,
  }))

  state.secrets = [
    {
      name: 'endpoint/prod-qwen',
      namespace: 'argus',
      secret_name: 'endpoint-prod-qwen',
      key: 'api-key',
      description: '生产 Qwen 接入 token',
    },
    {
      name: 'registry/pull-secret',
      namespace: 'argus',
      secret_name: 'registry-cred',
      key: '.dockerconfigjson',
      description: '镜像拉取凭据',
    },
  ]

  state.audit = [
    {
      id: 'a-0001',
      at: iso(180),
      actor: '林知微',
      role: 'operator',
      action: 'task.submit',
      object_type: 'task',
      object_id: 't-20261105-0006',
      detail: { runners: 6 },
    },
    {
      id: 'a-0002',
      at: iso(120),
      actor: 'root',
      role: 'admin',
      action: 'profile.update',
      object_type: 'profile',
      object_id: 'k8s-npu',
      detail: { deploy_timeout_seconds: 259200 },
    },
    {
      id: 'a-0003',
      at: iso(60),
      actor: '陈一鸣',
      role: 'operator',
      action: 'task.cancel',
      object_type: 'task',
      object_id: 't-20261105-0001',
      detail: null,
    },
  ]

  const spec = 'model: Qwen3-32B\nreplicas: 1\nresources:\n  gpu: 8'

  // 1) 成功：runner 管道全绿 + PD 分离 4 Pod
  seedTask({
    id: 't-20261105-0006',
    name: 'qwen3-32b-daily',
    status: 'succeeded',
    submittedBy: '林知微',
    submittedMinAgo: 96,
    durationSec: 1398,
    deploySpec: spec,
    deployState: 'ready',
    pods: PODS_PD,
    env: { LOG_LEVEL: 'info', HTTP_TIMEOUT: '300' },
    secrets: { ENDPOINT_API_KEY: 'endpoint/prod-qwen' },
    runners: [
      { name: 'service-deploy', runner: 'genet-internal', role: 'deploy', status: 'succeeded', startedMinAgo: 95, durationSec: 62 },
      { name: 'precheck', runner: 'endpoint-probe', role: 'pre_check', status: 'succeeded', startedMinAgo: 92, durationSec: 41 },
      { name: 'accuracy-dataset-a', runner: 'aisbench-acc', status: 'succeeded', input: '{"dataset":"/data/gsm8k.jsonl","limit":200}', startedMinAgo: 91, durationSec: 484 },
      { name: 'accuracy-dataset-b', runner: 'aisbench-acc', status: 'succeeded', input: '{"dataset":"/data/mmlu.jsonl","limit":200}', startedMinAgo: 83, durationSec: 411 },
      { name: 'performance-sweep', runner: 'aisbench-perf', status: 'succeeded', input: '{"input_len":512,"output_len":128,"concurrency":8}', startedMinAgo: 75, durationSec: 432 },
      { name: 'service-clean', runner: 'genet-internal', role: 'clean', status: 'succeeded', startedMinAgo: 74, durationSec: 18 },
    ],
  })

  // 2) Deploy 排队中（deploy-state.json phase=queued；D-46：只有计数没有位次，展示 waited_seconds）
  seedTask({
    id: 't-20261105-0005',
    name: 'qwen3-32b-canary',
    status: 'running',
    submittedBy: '陈一鸣',
    submittedMinAgo: 18,
    deploySpec: spec,
    deployState: 'queued',
    waitedSeconds: 1080,
    env: { LOG_LEVEL: 'info' },
    pods: [],
    runners: [
      { name: 'service-deploy', runner: 'genet-internal', role: 'deploy', status: 'running', startedMinAgo: 17 },
      { name: 'precheck', runner: 'endpoint-probe', role: 'pre_check', status: 'pending' },
      { name: 'smoke-acc', runner: 'aisbench-acc', status: 'pending', input: '{"dataset":"/data/gsm8k.jsonl","limit":20}' },
      { name: 'service-clean', runner: 'genet-internal', role: 'clean', status: 'pending' },
    ],
  })

  // 3) 执行中（外接模式，live：mock 会推事件把 runner 一个个跑完）
  seedTask({
    id: 't-20261105-0004',
    name: 'existing-service-smoke',
    status: 'running',
    submittedBy: '林知微',
    submittedMinAgo: 4,
    service: { url: 'http://10.0.0.30:8000/v1', model_name: 'Qwen3-32B' },
    runners: [
      { name: 'precheck', runner: 'endpoint-probe', role: 'pre_check', status: 'succeeded', startedMinAgo: 4, durationSec: 5 },
      { name: 'smoke-acc', runner: 'aisbench-acc', status: 'running', input: '{"dataset":"/data/gsm8k.jsonl","limit":200}', startedMinAgo: 3 },
      { name: 'perf-sweep', runner: 'aisbench-perf', status: 'queued', waiting: 'slot_waiting' },
    ],
  })

  // 3b) 运行中 + 长日志：runner 与 Deploy 日志都会在轮询时"长出新行"（日志面板回归用）
  seedTask({
    id: 't-20261105-0007',
    name: 'live-log-stream',
    status: 'running',
    submittedBy: '林知微',
    submittedMinAgo: 1,
    deploySpec: spec,
    deployState: 'ready',
    pods: PODS_SINGLE,
    runners: [
      { name: 'service-deploy', runner: 'genet-internal', role: 'deploy', status: 'succeeded', startedMinAgo: 2, durationSec: 40 },
      {
        name: 'stream-watch',
        runner: 'aisbench-acc',
        status: 'running',
        startedMinAgo: 1,
        // 状态机不推进这个 runner：Task 保持 running，日志轮询能一直演示下去
        sticky: true,
      },
      { name: 'service-clean', runner: 'genet-internal', role: 'clean', status: 'pending' },
    ],
  })
  // sticky runner 的日志种子：含平台标记行（UI 渲染成分隔条）
  state.logs['t-20261105-0007:1:2'] = [
    ...Array.from(
      { length: 40 },
      (_, i) =>
        `[00:00:${String(i % 60).padStart(2, '0')}] [stream] 第 ${i + 1} 行：input_len=${256 + i * 32} tokens/s=${1200 + i * 7}`,
    ),
    '--- [container restarted #3 at 2026-11-05T06:44:11Z, previous exit: OOMKilled] ---',
    '--- [log gap: 2026-11-05T06:44:12Z – 2026-11-05T06:46:30Z, collector restarted] ---',
    '\u001b[32m 12%|█▎        | 12/100 [00:02<00:10,  8.20it/s]\u001b[0m\r\u001b[32m 48%|████▊     | 48/100 [00:06<00:06,  8.20it/s]\u001b[0m\r\u001b[32m100%|██████████| 100/100 [00:12<00:00,  8.20it/s]\u001b[0m',
  ].join('\n')

  // 4) failed（v2：completed_with_errors 已并入 failed，D-73）
  seedTask({
    id: 't-20261105-0003',
    name: 'qwen3-32b-daily',
    status: 'failed',
    submittedBy: '陈一鸣',
    submittedMinAgo: 240,
    durationSec: 1082,
    deploySpec: spec,
    deployState: 'ready',
    pods: PODS_SINGLE,
    runners: [
      { name: 'service-deploy', runner: 'genet-internal', role: 'deploy', status: 'succeeded', startedMinAgo: 239, durationSec: 58 },
      { name: 'precheck', runner: 'endpoint-probe', role: 'pre_check', status: 'succeeded', startedMinAgo: 238, durationSec: 12 },
      {
        name: 'accuracy-dataset-a',
        runner: 'aisbench-acc',
        status: 'failed',
        input: '{"dataset":"/data/gsm8k.jsonl","limit":200}',
        startedMinAgo: 236,
        durationSec: 460,
        error: { code: 'RUNNER_NONZERO_EXIT', message: 'Runner 退出码 1（连接被对端重置）', retryable: true, detail: { exit_code: 1 } },
      },
      { name: 'accuracy-dataset-b', runner: 'aisbench-acc', status: 'succeeded', input: '{"dataset":"/data/mmlu.jsonl","limit":200}', startedMinAgo: 228, durationSec: 402 },
      { name: 'performance-sweep', runner: 'aisbench-perf', status: 'skipped', statusReason: 'upstream_abort' },
      { name: 'service-clean', runner: 'genet-internal', role: 'clean', status: 'succeeded', startedMinAgo: 221, durationSec: 15 },
    ],
  })

  // 4b) RUNNER_TIMEOUT（#160）：用户自己给了 timeout_seconds=600，到点被 watchdog 终止。
  // detail 带 timeout_seconds / platform_max_seconds / source——结果视图据此说清「到点的是哪个时限」。
  seedTask({
    id: 't-20261105-0009',
    name: 'agentx-cc-traces-trial',
    status: 'failed',
    submittedBy: 'dev',
    submittedMinAgo: 40,
    durationSec: 812,
    service: { url: 'http://10.0.0.20:8000/v1', model_name: 'Qwen3-32B' },
    runners: [
      { name: 'precheck', runner: 'endpoint-probe', role: 'pre_check', status: 'succeeded', startedMinAgo: 39, durationSec: 4 },
      {
        name: 'agentx-sweep',
        runner: 'aisbench-perf',
        status: 'failed',
        input: '{"concurrency":8,"benchmark_duration_seconds":1800}',
        startedMinAgo: 39,
        durationSec: 600,
        error: {
          code: 'RUNNER_TIMEOUT',
          message: 'runner 超过时限 10m 被平台终止（timeout_seconds=600）',
          retryable: true,
          detail: { timeout_seconds: 600, platform_max_seconds: 86400, source: 'watchdog', runner_seq: 2 },
        },
      },
    ],
  })

  // #362：deploy 失败（被阻塞 / 超时）。#360 计划新增的 message / next_action / reason_code 在这里是 fixture：
  // 摘要应优先展示可读 message / next_action；失败码与原始英文只进折叠诊断。
  seedTask({
    id: 't-20261105-0010',
    name: 'qwen3-32b-deploy-timeout',
    status: 'service_unavailable',
    submittedBy: '陈一鸣',
    submittedMinAgo: 48,
    durationSec: 1814,
    deploySpec: spec,
    deployState: 'blocked',
    waitedSeconds: 1800,
    pods: [],
    deployReason: 'timeout',
    deployReasonCode: 'timeout',
    deployMessage: '部署在时限内仍未就绪：集群没有足够的 NPU 资源创建服务 Pod。',
    deployNextAction: '确认 NPU 资源释放后重新提交，或调低服务 Pod 的资源规格。',
    deployFailure: {
      code: 'DEPLOY_BLOCKED',
      message: '部署超过部署窗口仍未就绪（deploy-state 最近快照 phase=deploying）',
      detail: { reason: 'timeout', deploy_phase: 'deploying' },
      retryable: true,
    },
    error: {
      code: 'DEPLOY_BLOCKED',
      message: '部署超过部署窗口仍未就绪（deploy-state 最近快照 phase=deploying）',
      detail: { reason: 'timeout', deploy_phase: 'deploying' },
      retryable: true,
    },
    runners: [
      {
        name: 'service-deploy', runner: 'genet-internal', role: 'deploy', status: 'failed',
        startedMinAgo: 47, durationSec: 1800,
        error: {
          code: 'DEPLOY_BLOCKED',
          message: '部署超过部署窗口仍未就绪（deploy-state 最近快照 phase=deploying）',
          detail: { reason: 'timeout', deploy_phase: 'deploying' },
          retryable: true,
        },
      },
      { name: 'precheck', runner: 'endpoint-probe', role: 'pre_check', status: 'skipped', statusReason: 'upstream_abort' },
      { name: 'accuracy-dataset-a', runner: 'aisbench-acc', status: 'skipped', statusReason: 'upstream_abort' },
      { name: 'service-clean', runner: 'genet-internal', role: 'clean', status: 'succeeded', startedMinAgo: 16, durationSec: 14 },
    ],
    uninstall: { state: 'verified', verified_at: iso(16), cleanup_errors: [] },
  })

  // #362：deploy 失败，只有内部英文 reason（旧后端没有 message / next_action）——主文案按归类给中文，英文进诊断。
  seedTask({
    id: 't-20261105-0011',
    name: 'qwen3-32b-deploy-failed',
    status: 'failed',
    submittedBy: '林知微',
    submittedMinAgo: 72,
    durationSec: 145,
    deploySpec: spec,
    deployState: 'blocked',
    waitedSeconds: 125,
    pods: [],
    deployReason: 'genet call failed: release arg-bad-0001 is not visible (HTTP 500)',
    deployFailure: {
      code: 'DEPLOY_FAILED',
      message: 'genet call failed: /api/open/helm/releases returned 500',
      detail: { reason: 'genet_call_failed', deploy_phase: 'accepted' },
      retryable: false,
    },
    error: {
      code: 'DEPLOY_FAILED',
      message: 'genet call failed: release arg-bad-0001 is not visible (HTTP 500)',
      detail: { reason: 'genet_call_failed', deploy_phase: 'accepted' },
      retryable: false,
    },
    runners: [
      {
        name: 'service-deploy', runner: 'genet-internal', role: 'deploy', status: 'failed',
        startedMinAgo: 71, durationSec: 125,
        error: {
          code: 'DEPLOY_FAILED',
          message: 'genet call failed: release arg-bad-0001 is not visible (HTTP 500)',
          detail: { reason: 'genet_call_failed', deploy_phase: 'accepted' },
          retryable: false,
        },
      },
      { name: 'precheck', runner: 'endpoint-probe', role: 'pre_check', status: 'skipped', statusReason: 'upstream_abort' },
      { name: 'accuracy-dataset-a', runner: 'aisbench-acc', status: 'skipped', statusReason: 'upstream_abort' },
      { name: 'service-clean', runner: 'genet-internal', role: 'clean', status: 'succeeded', startedMinAgo: 57, durationSec: 13 },
    ],
    uninstall: { state: 'verified', verified_at: iso(57), cleanup_errors: [] },
  })

  // #362：测试通过但 clean 失败——清理失败不回溯 Task 终态，但结果页与结论都要说清“资源可能仍有残留”。
  seedTask({
    id: 't-20261105-0012',
    name: 'qwen3-32b-clean-failed',
    status: 'succeeded',
    submittedBy: '林知微',
    submittedMinAgo: 52,
    durationSec: 200,
    deploySpec: spec,
    deployState: 'ready',
    waitedSeconds: 36,
    pods: PODS_SINGLE,
    runners: [
      { name: 'service-deploy', runner: 'genet-internal', role: 'deploy', status: 'succeeded', startedMinAgo: 51, durationSec: 30 },
      { name: 'precheck', runner: 'endpoint-probe', role: 'pre_check', status: 'succeeded', startedMinAgo: 51, durationSec: 5 },
      {
        name: 'accuracy-dataset-a', runner: 'aisbench-acc', status: 'succeeded',
        input: '{"dataset":"/data/gsm8k.jsonl","limit":200}', startedMinAgo: 50, durationSec: 120,
      },
      {
        name: 'service-clean', runner: 'genet-internal', role: 'clean', status: 'failed', startedMinAgo: 47, durationSec: 16,
        error: {
          code: 'CLEANUP_FAILED',
          message: '清理未通过校验：部署资源仍未完全释放',
          detail: { reason: 'cleanup_verify_failed' },
          retryable: true,
        },
      },
    ],
    uninstall: {
      state: 'failed',
      verified_at: null,
      cleanup_errors: [
        'release arg-mock0001 is still visible: GET /releases/arg-mock0001 -> 200',
        'pod genet-qwen3-32b-0 is still running',
      ],
    },
  })

  // #362：mock-deploy 就绪但不创建集群 Pod（pod_count=0）——空 Pod 表要说“无需查看”，不是“还在排队”。
  seedTask({
    id: 't-20261105-0013',
    name: 'mock-llm-smoke',
    status: 'succeeded',
    submittedBy: 'dev',
    submittedMinAgo: 36,
    durationSec: 48,
    deploySpec: '{}',
    deployRunner: 'mock-deploy',
    deployState: 'ready',
    waitedSeconds: 6,
    modelName: 'mock-llm',
    modelPath: '',
    pods: [],
    uninstall: null,
    runners: [
      { name: 'mock-deploy', runner: 'mock-deploy', role: 'deploy', status: 'succeeded', startedMinAgo: 35, durationSec: 6 },
      { name: 'precheck', runner: 'endpoint-probe', role: 'pre_check', status: 'succeeded', startedMinAgo: 35, durationSec: 3 },
      { name: 'smoke-acc', runner: 'aisbench-perf', status: 'succeeded', input: '{"concurrency":8}', startedMinAgo: 35, durationSec: 32 },
    ],
  })

  // 5) 服务不可用（pre_check 失败）
  seedTask({
    id: 't-20261105-0002',
    name: 'qwen3-32b-canary',
    status: 'service_unavailable',
    submittedBy: '林知微',
    submittedMinAgo: 300,
    durationSec: 18060,
    deploySpec: spec,
    deployState: 'ready',
    pods: PODS_SINGLE,
    error: {
      code: 'PRECHECK_FAILED',
      message: 'pre_check 在 18000 秒窗口内未通过：服务持续返回 503',
      retryable: true,
      detail: { http_status: 503 },
    },
    runners: [
      { name: 'service-deploy', runner: 'genet-internal', role: 'deploy', status: 'succeeded', startedMinAgo: 299, durationSec: 55 },
      {
        name: 'precheck',
        runner: 'endpoint-probe',
        role: 'pre_check',
        status: 'failed',
        startedMinAgo: 305,
        durationSec: 18000,
        error: { code: 'PRECHECK_FAILED', message: '等待窗口内服务始终未就绪', retryable: true, detail: { http_status: 503 } },
      },
      { name: 'accuracy-dataset-a', runner: 'aisbench-acc', status: 'skipped', statusReason: 'upstream_abort' },
      { name: 'performance-sweep', runner: 'aisbench-perf', status: 'skipped', statusReason: 'upstream_abort' },
      { name: 'service-clean', runner: 'genet-internal', role: 'clean', status: 'succeeded', startedMinAgo: 5, durationSec: 14 },
    ],
  })

  // 6) 已取消（取消后 clean 收口，clean 完才落 canceled）
  seedTask({
    id: 't-20261105-0001',
    name: 'qwen3-32b-acc-200',
    status: 'canceled',
    submittedBy: '陈一鸣',
    submittedMinAgo: 420,
    durationSec: 753,
    service: { url: 'http://10.0.0.11:8000/v1', model_name: 'Qwen3-32B' },
    runners: [
      { name: 'precheck', runner: 'endpoint-probe', role: 'pre_check', status: 'succeeded', startedMinAgo: 419, durationSec: 4 },
      { name: 'accuracy-dataset-a', runner: 'aisbench-acc', status: 'canceled', input: '{"dataset":"/data/gsm8k.jsonl","limit":200}', startedMinAgo: 418, durationSec: 740 },
      { name: 'performance-sweep', runner: 'aisbench-perf', status: 'skipped', statusReason: 'canceled' },
    ],
  })

  // 7) 重试产生的第二个 attempt（历史 attempt 略化为 succeeded）
  seedTask({
    id: 't-20261105-0008',
    name: 'qwen3-32b-nightly',
    status: 'running',
    submittedBy: '林知微',
    submittedMinAgo: 12,
    deploySpec: spec,
    deployState: 'deploying',
    waitedSeconds: 240,
    pods: PODS_SINGLE,
    extraAttempts: 1,
    runners: [
      { name: 'service-deploy', runner: 'genet-internal', role: 'deploy', status: 'running', startedMinAgo: 11 },
      { name: 'precheck', runner: 'endpoint-probe', role: 'pre_check', status: 'pending' },
      { name: 'accuracy-dataset-a', runner: 'aisbench-acc', status: 'pending', input: '{"dataset":"/data/gsm8k.jsonl","limit":100}' },
      { name: 'service-clean', runner: 'genet-internal', role: 'clean', status: 'pending' },
    ],
  })

  // 8~11) 更早的成功记录（凑分页）
  const older: Array<[string, string, string, number]> = [
    ['t-20261104-0014', 'qwen3-8b-nightly', '林知微', 1400],
    ['t-20261104-0013', 'qwen3-32b-daily', '陈一鸣', 1500],
    ['t-20261104-0012', 'evalscope-mmlu', '林知微', 1620],
    ['t-20261104-0011', 'existing-service-smoke', 'dev', 1740],
  ]
  for (const [id, name, by, minAgo] of older) {
    seedTask({
      id,
      name,
      status: 'succeeded',
      submittedBy: by,
      submittedMinAgo: minAgo,
      durationSec: 900 + ((minAgo * 7) % 600),
      service: { url: 'http://10.0.0.20:8000/v1', model_name: 'Qwen3-32B' },
      runners: [
        { name: 'precheck', runner: 'endpoint-probe', role: 'pre_check', status: 'succeeded', startedMinAgo: minAgo - 1, durationSec: 3 },
        { name: 'accuracy-dataset-a', runner: 'aisbench-acc', status: 'succeeded', input: '{"dataset":"/data/gsm8k.jsonl","limit":200}', startedMinAgo: minAgo - 2, durationSec: 400 },
      ],
    })
  }
}

seedAll()

/* ================================================================ 事件推送 */

const listeners = new Map<string, Set<(e: TaskEvent) => void>>()

function emit(taskId: string, event: TaskEvent): void {
  for (const listener of listeners.get(taskId) ?? []) listener(event)
}

function pushEvent(
  taskId: string,
  type: EventType,
  from: string | null,
  to: string | null,
  extra?: Partial<TaskEvent>,
): TaskEvent {
  const seq = (state.seq[taskId] ?? 0) + 1
  state.seq[taskId] = seq
  const event: TaskEvent = {
    seq,
    type,
    task_id: taskId,
    attempt_no: extra?.attempt_no ?? null,
    runner_seq: extra?.runner_seq ?? null,
    at: nowIso(),
    from,
    to,
    reason: extra?.reason ?? null,
    payload: extra?.payload ?? null,
  }
  const events = state.events[taskId] ?? []
  events.push(event)
  state.events[taskId] = events
  emit(taskId, event)
  return event
}

/** 写操作的审计记录（mock 的 /admin/audit 数据源）。 */
function auditLog(
  action: string,
  objectType: string,
  objectId: string,
  detail?: Record<string, unknown>,
): void {
  const auth = getAuthState()
  state.audit = [
    ...state.audit,
    {
      id: `a-${String(state.audit.length + 1).padStart(4, '0')}`,
      at: nowIso(),
      actor: auth.user ?? getCurrentUser(),
      role: auth.role ?? 'operator',
      action,
      object_type: objectType,
      object_id: objectId,
      detail: detail ?? null,
    },
  ]
}

/** 造一段 Deploy 日志（多 Pod、含重启前后的断点素材）。 */
function deployLogSeed(podName: string, taskName: string): string[] {
  const lines: string[] = []
  const t = (m: number) => new Date(Date.now() - (30 - m) * 60_000).toLocaleTimeString('zh-CN', { hour12: false })
  lines.push(`${t(0)} [genet] deploy accepted for ${taskName}, creating pod ${podName}`)
  lines.push(`${t(1)} [kubelet] Successfully pulled image "registry.example.internal/argus/serving:1.0.0"`)
  lines.push(`${t(2)} [main] container started, loading model weights from /models/Qwen3-32B`)
  lines.push(`${t(3)} [main] weights loaded in 42.3s, initializing KV cache (blocks=2048)`)
  lines.push(`${t(4)} [main] WARNING: NPU memory usage 82% — consider reducing max_model_len`)
  lines.push(`${t(5)} [main] server listening on 0.0.0.0:8000 (engine=vllm-ascend)`)
  lines.push(`${t(6)} [main] health endpoint /health ready, endpoint registered`)
  lines.push(`${t(7)} [main] serving request batch size=32, throughput=1280 tok/s`)
  lines.push(`${t(8)} [main] ERROR: transient HCCL timeout, retrying (attempt 1/3)`)
  lines.push(`${t(9)} [main] recovered, HCCL group re-established in 1.2s`)
  // 采集器写的标记行（与后端同一格式；UI 按分隔样式渲染，内容不改）
  lines.push('--- [container restarted #3 at 2026-11-05T06:44:11Z, previous exit: OOMKilled] ---')
  lines.push('--- [log gap: 2026-11-05T06:44:12Z – 2026-11-05T06:46:30Z, collector restarted] ---')
  return lines
}

const RUNNER_FLOW: RunnerStatus[] = ['pending', 'queued', 'preparing', 'running', 'succeeded']
const DEPLOY_PHASE_FLOW: Array<DeploySnapshot['deploy'] extends null ? never : NonNullable<DeploySnapshot['deploy']>['phase']> = [
  'queued',
  'accepted',
  'deploying',
  'ready',
]
type DeployPhase = (typeof DEPLOY_PHASE_FLOW)[number]

/** 当前 attempt 里第一个未终态的 runner（严格串行管道）。 */
function currentRunner(taskId: string, attemptNo: number): RunnerExecution | null {
  const runners = state.attemptRunners[`${taskId}:${attemptNo}`] ?? []
  return (
    runners.find((r) => !['succeeded', 'failed', 'skipped', 'canceled'].includes(r.status)) ?? null
  )
}

/** 推进一档 mock 状态（每 3.5s 一次，直到 Task 终态）。 */
function step(taskId: string): void {
  const task = state.tasks[taskId]
  if (!task || isTerminalTask(task.status)) {
    stopLive(taskId)
    return
  }
  const attemptNo = task.current_attempt
  const runners = state.attemptRunners[`${taskId}:${attemptNo}`] ?? []

  // "长时间运行"的演示 runner：状态机不推进它；Task 因此保持非终态，日志轮询才有增量可拉
  const hasSticky = runners.some(
    (r) => stickyRunners.has(`${taskId}:${attemptNo}:${r.seq}`) && r.status === 'running',
  )
  if (hasSticky) return

  // 取消收口（v2：先终止当前 runner → pending/queued 标 skipped → clean finally → canceled）
  if (task.status === 'cancelling') {
    for (const runner of runners) {
      if (['pending', 'queued'].includes(runner.status)) {
        runner.status = 'skipped'
        runner.status_reason = 'canceled'
      } else if (runner.status === 'running' || runner.status === 'preparing') {
        runner.status = 'canceled'
        runner.finished_at = nowIso()
        pushEvent(taskId, 'runner_finished', 'running', 'canceled', {
          attempt_no: attemptNo,
          runner_seq: runner.seq,
          payload: { status: 'canceled' },
        })
      }
    }
    if (task.deploy) {
      task.deploy.uninstall = { state: 'verified', verified_at: nowIso(), cleanup_errors: [] }
      pushEvent(taskId, 'clean_finished', null, 'verified', { attempt_no: attemptNo })
    }
    task.status = 'canceled'
    task.finished_at = nowIso()
    task.runner_counts = countsOf(runners)
    const attempt = task.attempts.find((a) => a.attempt_no === attemptNo)
    if (attempt) {
      attempt.status = 'canceled'
      attempt.finished_at = nowIso()
    }
    pushEvent(taskId, 'task_finished', 'cancelling', 'canceled', { attempt_no: attemptNo, payload: { status: 'canceled' } })
    stopLive(taskId)
    return
  }

  const runner = currentRunner(taskId, attemptNo)
  if (!runner) {
    // 所有 runner 收口 → 落终态（没有 failed 就 succeeded）
    const failed = runners.some((r) => r.status === 'failed')
    task.status = failed ? 'failed' : 'succeeded'
    task.finished_at = nowIso()
    task.runner_counts = countsOf(runners)
    const attempt = task.attempts.find((a) => a.attempt_no === attemptNo)
    if (attempt) {
      attempt.status = failed ? 'failed' : 'succeeded'
      attempt.finished_at = nowIso()
    }
    pushEvent(taskId, 'task_finished', 'running', task.status, { attempt_no: attemptNo, payload: { status: task.status } })
    pushEvent(taskId, 'report.written', null, null, { attempt_no: attemptNo })
    stopLive(taskId)
    return
  }

  // deploy runner 运行中：推进 deploy-state 的 phase（queued → accepted → deploying → ready）
  if (runner.role === 'deploy' && runner.status === 'running' && task.deploy) {
    const phase = task.deploy.phase ?? 'queued'
    const index = DEPLOY_PHASE_FLOW.indexOf(phase as DeployPhase)
    if (index >= 0 && index < DEPLOY_PHASE_FLOW.length - 1) {
      const next = DEPLOY_PHASE_FLOW[index + 1] ?? 'ready'
      task.deploy.phase = next
      task.deploy.genet_status = next === 'ready' ? 'deployed' : 'pending-install'
      task.deploy.waited_seconds = (task.deploy.waited_seconds ?? 0) + 90
      if (next === 'ready' && task.deploy.endpoint == null) {
        task.deploy.endpoint = endpointOf('http://10.0.1.20:8000/v1', 'Qwen3-32B', 'genet', task.deploy.release_name ?? undefined)
        task.endpoint = task.deploy.endpoint
        const snapshot = state.deploys[`${taskId}:${attemptNo}`]
        if (snapshot && snapshot.pods.length === 0) snapshot.pods = PODS_SINGLE.map((pod) => ({ ...pod, name: `genet-${task.name}-0` }))
        pushEvent(taskId, 'exports_harvested', null, null, { attempt_no: attemptNo, runner_seq: runner.seq })
      }
      return
    }
  }

  const index = RUNNER_FLOW.indexOf(runner.status as RunnerStatus)
  const to = RUNNER_FLOW[Math.min(index + 1, RUNNER_FLOW.length - 1)] ?? 'running'
  runner.status = to
  if (to === 'queued') runner.waiting_reason = null
  if (to === 'running') {
    runner.started_at = nowIso()
    if (task.status === 'queued' || task.status === 'submitted') {
      task.status = 'running'
      task.started_at = nowIso()
      pushEvent(taskId, 'state_changed', 'queued', 'running', { attempt_no: attemptNo })
    }
    pushEvent(taskId, 'runner_started', null, 'running', { attempt_no: attemptNo, runner_seq: runner.seq })
    return
  }
  if (to === 'succeeded') {
    runner.finished_at = nowIso()
    runner.exit_code = 0
    state.logs[`${taskId}:${attemptNo}:${runner.seq}`] =
      `${state.logs[`${taskId}:${attemptNo}:${runner.seq}`] ?? ''}\n结论：status=succeeded`
    pushEvent(taskId, 'runner_finished', 'running', 'succeeded', {
      attempt_no: attemptNo,
      runner_seq: runner.seq,
      payload: { status: 'succeeded', exit_code: 0 },
    })
    pushEvent(taskId, 'exports_harvested', null, null, { attempt_no: attemptNo, runner_seq: runner.seq })
    if (runner.role === 'clean') pushEvent(taskId, 'clean_finished', 'running', 'succeeded', { attempt_no: attemptNo })
    task.runner_counts = countsOf(runners)
    return
  }
  task.runner_counts = countsOf(runners)
}

function startLive(taskId: string): void {
  if (state.timers.has(taskId)) return
  const task = state.tasks[taskId]
  if (!task || isTerminalTask(task.status)) return
  state.timers.set(
    taskId,
    setInterval(() => step(taskId), 3500),
  )
}

function stopLive(taskId: string): void {
  const timer = state.timers.get(taskId)
  if (timer !== undefined) {
    clearInterval(timer)
    state.timers.delete(taskId)
  }
}

/** mock 版事件流：先回放历史，再按状态机持续推送。返回取消函数。 */
export function subscribeMockEvents(
  taskId: string,
  opts: {
    sinceSeq?: number
    onEvent: (event: TaskEvent) => void
    onOpen?: () => void
    onError?: (error: unknown) => void
  },
): () => void {
  const task = state.tasks[taskId]
  if (!task) {
    opts.onError?.(new ApiClientError(404, { code: 'NOT_FOUND', message: 'Task 不存在', retryable: false }))
    return () => {}
  }

  const bucket = listeners.get(taskId) ?? new Set()
  listeners.set(taskId, bucket)
  bucket.add(opts.onEvent)

  const since = opts.sinceSeq ?? 0
  setTimeout(() => {
    opts.onOpen?.()
    for (const event of state.events[taskId] ?? []) {
      if (event.seq > since) opts.onEvent(event)
    }
    startLive(taskId)
  }, 60)

  return () => {
    bucket.delete(opts.onEvent)
    if (bucket.size === 0) {
      listeners.delete(taskId)
      stopLive(taskId)
    }
  }
}

/* ================================================================ Api 实现 */

function paginate<T>(items: T[], cursor: string | null | undefined, limit: number): Page<T> {
  const start = cursor ? Number.parseInt(cursor, 10) || 0 : 0
  const slice = items.slice(start, start + limit)
  const nextIndex = start + slice.length
  const hasMore = nextIndex < items.length
  return { items: slice, next_cursor: hasMore ? String(nextIndex) : null, has_more: hasMore }
}

/**
 * 列表与 facets 共用的过滤：多值用逗号，空值即不过滤。
 * 排序固定为提交时间倒序（07 §6「排序固定」）。
 */
function filterTasks(query: TaskListQuery): TaskDetail[] {
  const statuses = query.status?.split(',').filter(Boolean) ?? []
  const submitters = query.submitter?.split(',').filter(Boolean) ?? []
  const runnerNames = query.runner?.split(',').filter(Boolean) ?? []
  const keyword = query.q?.trim().toLowerCase() ?? ''

  return Object.values(state.tasks)
    .filter((t) => (statuses.length === 0 ? true : statuses.includes(t.status)))
    .filter((t) => (submitters.length === 0 ? true : submitters.includes(t.submitted_by)))
    .filter((t) =>
      !keyword ||
      [t.id, t.name, t.submitted_by].some((value) => value.toLowerCase().includes(keyword)),
    )
    // Runner 过滤：服务端按 runner 执行记录的 runner_name 筛 Task
    .filter((t) =>
      runnerNames.length === 0
        ? true
        : (state.attemptRunners[`${t.id}:${t.current_attempt}`] ?? []).some((r) =>
            runnerNames.includes(r.runner_name),
          ),
    )
    .slice()
    .sort((a, b) => b.submitted_at.localeCompare(a.submitted_at))
}

function summarizeTask(task: TaskDetail): Task {
  const { attempts: _attempts, runners: _runners, ...rest } = task
  void _attempts
  void _runners
  return rest
}

function findTask(id: string): TaskDetail {
  const task = state.tasks[id]
  if (!task) notFound(`Task ${id}`)
  return task
}

function taskAttemptOf(task: TaskDetail, attempt?: number): number {
  const n = attempt ?? task.current_attempt
  if (!task.attempts.some((a) => a.attempt_no === n)) notFound(`Attempt #${n}（Task ${task.id}）`)
  return n
}

function runnersOf(task: TaskDetail, attempt?: number): RunnerExecution[] {
  const n = taskAttemptOf(task, attempt)
  return state.attemptRunners[`${task.id}:${n}`] ?? []
}

function findRunner(task: TaskDetail, seq: number, attempt?: number): RunnerExecution {
  const runners = runnersOf(task, attempt)
  const runner = runners.find((r) => r.seq === seq)
  if (!runner) notFound(`runner seq=${seq}（Task ${task.id}）`)
  return runner
}

let taskCounter = 20
function nextTaskId(): string {
  taskCounter += 1
  const d = new Date()
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
  return `t-${ymd}-${String(taskCounter).padStart(4, '0')}`
}

/**
 * Manifest 校验（C-5.1 的 mock 子集）：形态互斥（deploy XOR service，D-27）、
 * runner 数 0..200（D-77/§12.7）、Runner/Profile 命中（RUNNER_NOT_FOUND / EXECUTION_PROFILE_NOT_FOUND）。
 * D-78：task.name 与 runners[].name 可选（缺省名由平台生成），mock 不再校验它们的存在性。
 */
function validateManifest(manifest: TaskManifest): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const body = manifest.task
  if (!body) {
    issues.push({ path: 'task', code: 'VALIDATION_ERROR', message: '缺少 task 段' })
    return issues
  }
  if (body.deploy && body.service) {
    issues.push({ path: 'task', code: 'VALIDATION_ERROR', message: 'deploy 与 service 二选一，不能都给' })
  }
  if (!body.deploy && !body.service) {
    issues.push({ path: 'task', code: 'VALIDATION_ERROR', message: 'deploy 与 service 必须给其一' })
  }
  if (body.deploy) {
    // deploy 块 = runner 引用（与 runners[] 同构；clean 配对由 runner.yaml clean_runner 声明）
    if (!body.deploy.runner?.trim()) {
      issues.push({ path: 'task.deploy.runner', code: 'VALIDATION_ERROR', message: 'deploy.runner 必填（runner 引用与 runners[] 同构）' })
    }
    if (!body.deploy.version?.trim()) {
      issues.push({ path: 'task.deploy.version', code: 'VALIDATION_ERROR', message: 'deploy.version 必填' })
    }
    const deployRunner = body.deploy.runner
      ? state.runners.find((r) => r.name === body.deploy!.runner && !r.retired)
      : undefined
    if (body.deploy.runner?.trim() && (!deployRunner || deployRunner.role !== 'deploy')) {
      issues.push({
        path: 'task.deploy.runner',
        code: 'RUNNER_NOT_FOUND',
        message: `目录里没有 role=deploy 的 Runner「${body.deploy.runner}」`,
      })
    } else if (deployRunner && body.deploy.version?.trim() && body.deploy.version !== deployRunner.version) {
      issues.push({
        path: 'task.deploy.version',
        code: 'RUNNER_VERSION_PINNED',
        message: `Runner ${deployRunner.name} 只有版本 ${deployRunner.version}`,
      })
    }
  }
  if (body.service && !body.service.url?.trim()) {
    issues.push({ path: 'task.service.url', code: 'VALIDATION_ERROR', message: 'service.url 必填' })
  }
  if ((body.runners?.length ?? 0) > 200) {
    issues.push({ path: 'task.runners', code: 'TASK_TOO_LARGE', message: '单个 Task 最多 200 个 Runner' })
  }
  body.runners?.forEach((spec, index) => {
    if (!spec.runner) {
      issues.push({ path: `task.runners[${index}].runner`, code: 'VALIDATION_ERROR', message: '必须选择 Runner' })
      return
    }
    const runner = state.runners.find((r) => r.name === spec.runner && !r.retired)
    if (!runner) {
      issues.push({ path: `task.runners[${index}].runner`, code: 'RUNNER_NOT_FOUND', message: `目录里没有 Runner「${spec.runner}」` })
    } else if (spec.version && spec.version !== runner.version) {
      issues.push({
        path: `task.runners[${index}].version`,
        code: 'RUNNER_VERSION_PINNED',
        message: `Runner ${spec.runner} 只有版本 ${runner.version}`,
      })
    }
    if (!spec.execution?.profile) {
      issues.push({
        path: `task.runners[${index}].execution.profile`,
        code: 'EXECUTION_PROFILE_NOT_FOUND',
        message: '必须指定 execution.profile',
      })
    }
  })
  return issues
}

/**
 * D-78：未命名 runner 的执行行名派生（与后端 orchestrator.defaultRunnerRowName 同规则）：
 * 基名 = 注册表 Runner 名，被占用（显式名 / 注入行名 / 已派生名）时追加序号 `-2`、`-3`…。
 * 调用方负责把返回值加回 used，保证后续派生不撞车。
 */
function defaultRunnerRowName(base: string, used: Set<string>): string {
  if (!used.has(base)) return base
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`
    if (!used.has(candidate)) return candidate
  }
}

/** 提交体 → 最终执行序（service-deploy? → precheck? → tests → service-clean?，D-70）。 */
function resolveRunnerSeeds(manifest: TaskManifest): RunnerSeed[] {
  const body = manifest.task
  const seeds: RunnerSeed[] = []
  const deployRunner = body.deploy?.runner
    ? state.runners.find((r) => r.name === body.deploy!.runner && !r.retired)
    : undefined
  // D-78：先收集全部行名占用（注入行名 + 用户显式名），再给未命名 runner 派生默认行名，
  // 派生名与显式名 / 注入行名 / 先派生的名字天然不撞车。
  const usedNames = new Set<string>()
  if (body.deploy) usedNames.add(body.deploy.runner)
  const precheck: 'auto' | 'off' | PrecheckSpec = body.precheck ?? 'auto'
  if (precheck !== 'off') usedNames.add(INJECTED.precheck)
  if (body.deploy && deployRunner?.clean_runner) usedNames.add(deployRunner.clean_runner)
  for (const spec of body.runners ?? []) {
    if (spec.name?.trim()) usedNames.add(spec.name.trim())
  }
  if (body.deploy) {
    // deploy 行 = 提交体引用的 runner 本尊；clean 行按该 runner 的 clean_runner 声明注入
    seeds.push({
      name: body.deploy.runner,
      runner: body.deploy.runner,
      role: 'deploy',
      status: 'pending',
      input: body.deploy.input,
    })
  }
  if (precheck !== 'off') {
    const runner = precheck === 'auto' ? (state.runners.find((r) => r.role === 'pre_check')?.name ?? 'endpoint-probe') : precheck.runner
    seeds.push({
      name: INJECTED.precheck,
      runner,
      role: 'pre_check',
      status: 'pending',
      input: precheck === 'auto' ? undefined : precheck.input,
    })
  }
  for (const spec of body.runners ?? []) {
    // D-78：name 可选——未命名 runner 按注册表 Runner 名派生行名（重名追加序号）
    const rowName = spec.name?.trim() || defaultRunnerRowName(spec.runner, usedNames)
    usedNames.add(rowName)
    // timeout_seconds 冻结进执行记录（#160）：与后端 assemble 同口径，没给就是平台默认
    seeds.push({
      name: rowName,
      runner: spec.runner,
      status: 'pending',
      input: spec.input,
      ...(spec.timeout_seconds != null ? { timeoutSeconds: spec.timeout_seconds } : {}),
    })
  }
  if (body.deploy && deployRunner?.clean_runner) {
    seeds.push({ name: deployRunner.clean_runner, runner: deployRunner.clean_runner, role: 'clean', status: 'pending' })
  }
  return seeds
}

/* ---------------------------------------------------------------- 测试钩子 */

/**
 * mock 的角色注入（只用于本地验收 / Playwright）：
 * `localStorage['argus:mock-role'] = 'viewer' | 'operator' | 'admin'`，或 URL 上 `?mock_role=viewer`。
 * 注入后会带一个假的 `csrf_token`，让前端按 OIDC 会话处理（viewer 的写按钮才会置灰）。
 * 旧键 `testplane:mock-role` 保留兼容（历史脚本）。
 */
function mockRoleOverride(): string | null {
  const pick = (value: string | null): string | null =>
    value === 'viewer' || value === 'operator' || value === 'admin' ? value : null
  try {
    const stored = pick(localStorage.getItem('argus:mock-role') ?? localStorage.getItem('testplane:mock-role'))
    if (stored) return stored
  } catch {
    /* 隐私模式忽略 */
  }
  try {
    return pick(new URLSearchParams(window.location.search).get('mock_role'))
  } catch {
    /* ignore */
  }
  return null
}

/* PAT mock 内存态（D-79）：刷新页面即清空，仅用于前端联调 */
const mockTokens: ApiToken[] = []
/* ================================================================ 观测层（资源池 / 服务 / 阻塞诊断） */

/**
 * mock 场景开关（与 mockRoleOverride 同一套约定，只用于本地验收 / Playwright）：
 * `localStorage['argus:mock-pool']` 或 URL `?mock_pool=`，取值
 *   - `blocked`（默认）：有阻塞——双源可用，服务表两条（一条 blocked + 一条 deployed）
 *   - `empty`：空池——devices=[]、devices_known=false、池节点 0（红线：不得渲染成「0 卡」）
 *   - `tls_error`：Genet 源降级（tls_error），K8s 源正常（红线：只降级 Genet 区块）
 */
function mockPoolScenario(): 'blocked' | 'empty' | 'tls_error' {
  const pick = (value: string | null): 'blocked' | 'empty' | 'tls_error' | null =>
    value === 'blocked' || value === 'empty' || value === 'tls_error' ? value : null
  try {
    const stored = pick(localStorage.getItem('argus:mock-pool'))
    if (stored) return stored
  } catch {
    /* 隐私模式忽略 */
  }
  try {
    const fromUrl = pick(new URLSearchParams(window.location.search).get('mock_pool'))
    if (fromUrl) return fromUrl
  } catch {
    /* ignore */
  }
  return 'blocked'
}

function observeSourceState(
  scenario: 'blocked' | 'empty' | 'tls_error',
  which: 'genet' | 'k8s',
): ObserveSourceState {
  if (scenario === 'tls_error' && which === 'genet') {
    return { available: false, detail: 'tls_error', stale: false }
  }
  return { available: true, detail: null, stale: false }
}

function observeSources(scenario: 'blocked' | 'empty' | 'tls_error'): ObserveSources {
  return { genet: observeSourceState(scenario, 'genet'), k8s: observeSourceState(scenario, 'k8s') }
}

/** blocked 场景的诊断结论（evidence 三条：k8s_event → podgroup → genet_podgroup，§2.8 取值链）。 */
function blockedDiagnosis(subject: string): BlockedDiagnosis {
  return {
    layer: 'node_resource',
    kind: 'insufficient_device',
    reason: '0/8 nodes are available: 8 Insufficient huawei.com/Ascend910.',
    source: 'k8s_event',
    since: iso(18),
    hint: '需要 8 张 Ascend910，当前 8 个节点都无法提供',
    evidence: [
      {
        source: 'k8s_event',
        at: iso(18),
        text: `0/8 nodes are available: 8 Insufficient huawei.com/Ascend910. (pod ${subject}-engine-0)`,
      },
      { source: 'podgroup', at: iso(22), text: 'Unschedulable: 0/8 nodes are available: 8 Insufficient huawei.com/Ascend910.' },
      { source: 'genet_podgroup', at: null, text: 'phase=Inqueue，等待 Volcano 调度反馈' },
    ],
    attribution: 'podgroup',
  }
}

function mockPoolStatus(): PoolStatus {
  const scenario = mockPoolScenario()
  const genetDown = scenario === 'tls_error'
  const GiB = 1024 ** 3
  let devices: PoolStatus['pool']['devices'] = []
  if (scenario === 'blocked') {
    devices = [
      {
        type: 'cpu',
        short: 'CPU',
        group: 'cpu',
        unit: 'millicores',
        is_share: false,
        quota: 640_000,
        physical: 576_000,
        allocated: 192_000,
        schedulable: 384_000,
        overused: false,
        mismatch: false,
        sources: {
          physical: 'genet_queue',
          quota: 'genet_queue',
          allocated: 'genet_queue',
          schedulable: 'k8s_node_allocatable_minus_requests',
        },
      },
      {
        type: 'memory',
        short: '内存',
        group: 'memory',
        unit: 'bytes',
        is_share: false,
        quota: 1280 * GiB,
        physical: 1152 * GiB,
        allocated: 420 * GiB,
        schedulable: 732 * GiB,
        overused: false,
        mismatch: false,
        sources: {
          physical: 'genet_queue',
          quota: 'genet_queue',
          allocated: 'genet_queue',
          schedulable: 'k8s_node_allocatable_minus_requests',
        },
      },
      {
        type: 'huawei.com/Ascend910',
        short: 'Ascend910',
        group: 'accelerator',
        unit: 'count',
        is_share: false,
        quota: -1,
        physical: 64,
        allocated: -1,
        schedulable: 56,
        overused: false,
        mismatch: false,
        sources: {
          physical: 'k8s_node_allocatable',
          quota: 'unknown',
          allocated: 'unknown',
          schedulable: 'k8s_node_allocatable_minus_requests',
        },
      },
      {
        type: 'nvidia.com/gpu',
        short: 'gpu',
        group: 'accelerator',
        unit: 'count',
        is_share: false,
        quota: 8,
        physical: 8,
        allocated: 8,
        schedulable: 0,
        overused: false,
        mismatch: false,
        sources: {
          physical: 'genet_queue',
          quota: 'genet_queue',
          allocated: 'genet_queue',
          schedulable: 'k8s_node_allocatable_minus_requests',
        },
      },
      {
        type: 'huawei.com/Ascend910C',
        short: 'Ascend910C',
        group: 'accelerator',
        unit: 'count',
        is_share: false,
        quota: 8,
        physical: 8,
        allocated: 3,
        schedulable: 5,
        overused: false,
        mismatch: false,
        sources: {
          physical: 'genet_queue',
          quota: 'genet_queue',
          allocated: 'genet_queue',
          schedulable: 'k8s_node_allocatable_minus_requests',
        },
      },
      {
        type: 'huawei.com/Ascend950',
        short: 'Ascend950',
        group: 'accelerator',
        unit: 'count',
        is_share: false,
        quota: 8,
        physical: 8,
        allocated: 6,
        schedulable: 2,
        overused: false,
        mismatch: false,
        sources: {
          physical: 'genet_queue',
          quota: 'genet_queue',
          allocated: 'genet_queue',
          schedulable: 'k8s_node_allocatable_minus_requests',
        },
      },
      {
        type: 'genet.io/share-huawei.com-Ascend910',
        short: 'share-Ascend910',
        group: 'share',
        unit: 'count',
        is_share: true,
        quota: 32,
        physical: 32,
        allocated: 12,
        schedulable: -1,
        overused: false,
        mismatch: false,
        sources: { physical: 'genet_queue', quota: 'genet_queue', allocated: 'genet_queue', schedulable: 'unknown' },
      },
    ]
  } else if (genetDown) {
    // Genet 降级但 K8s 可用（红线：只降级 Genet 区块，K8s 数字仍在）——
    // 与后端 BuildPool 的行为一致：设备口径来自 K8s 节点 allocatable。
    devices = [
      {
        type: 'cpu',
        short: 'CPU',
        group: 'cpu',
        unit: 'millicores',
        is_share: false,
        quota: -1,
        physical: 576_000,
        allocated: 192_000,
        schedulable: 384_000,
        overused: false,
        mismatch: false,
        sources: {
          physical: 'k8s_node_allocatable',
          quota: 'unknown',
          allocated: 'k8s_node_requests',
          schedulable: 'k8s_node_allocatable_minus_requests',
        },
      },
      {
        type: 'memory',
        short: '内存',
        group: 'memory',
        unit: 'bytes',
        is_share: false,
        quota: -1,
        physical: 1152 * GiB,
        allocated: 420 * GiB,
        schedulable: 732 * GiB,
        overused: false,
        mismatch: false,
        sources: {
          physical: 'k8s_node_allocatable',
          quota: 'unknown',
          allocated: 'k8s_node_requests',
          schedulable: 'k8s_node_allocatable_minus_requests',
        },
      },
      {
        type: 'huawei.com/Ascend910',
        short: 'Ascend910',
        group: 'accelerator',
        unit: 'count',
        is_share: false,
        quota: -1,
        physical: 64,
        allocated: 8,
        schedulable: 56,
        overused: false,
        mismatch: false,
        sources: {
          physical: 'k8s_node_allocatable',
          quota: 'unknown',
          allocated: 'k8s_node_requests',
          schedulable: 'k8s_node_allocatable_minus_requests',
        },
      },
      {
        type: 'huawei.com/Ascend910C',
        short: 'Ascend910C',
        group: 'accelerator',
        unit: 'count',
        is_share: false,
        quota: -1,
        physical: 8,
        allocated: 3,
        schedulable: 5,
        overused: false,
        mismatch: false,
        sources: {
          physical: 'k8s_node_allocatable',
          quota: 'unknown',
          allocated: 'k8s_node_requests',
          schedulable: 'k8s_node_allocatable_minus_requests',
        },
      },
      {
        type: 'huawei.com/Ascend950',
        short: 'Ascend950',
        group: 'accelerator',
        unit: 'count',
        is_share: false,
        quota: -1,
        physical: 8,
        allocated: 6,
        schedulable: 2,
        overused: false,
        mismatch: false,
        sources: {
          physical: 'k8s_node_allocatable',
          quota: 'unknown',
          allocated: 'k8s_node_requests',
          schedulable: 'k8s_node_allocatable_minus_requests',
        },
      },
      {
        type: 'nvidia.com/gpu',
        short: 'gpu',
        group: 'accelerator',
        unit: 'count',
        is_share: false,
        quota: -1,
        physical: 8,
        allocated: 8,
        schedulable: 0,
        overused: false,
        mismatch: false,
        sources: {
          physical: 'k8s_node_allocatable',
          quota: 'unknown',
          allocated: 'k8s_node_requests',
          schedulable: 'k8s_node_allocatable_minus_requests',
        },
      },
    ]
  } // empty → devices 保持 []
  // 每个节点只有一种加速卡（真实机器不会混插多种计算卡）：gpu-1 = NVIDIA GPU；
  // npu-1 = Ascend910C；npu-2 = Ascend950；npu-3..10 = Ascend910（8 台 × 8 = 64）。
  // 每个部署也只落到一种卡型上：llm-train→gpu-1；deepseek-c→npu-1；glm→npu-2；
  // qwen3-32b→npu-3..10（未出现在服务清单中的 release 也能在节点上看到）。
  // 池级总量保持 88 张（空闲 63 / 已用 25）。节点卡数据（IP/池标签/独占卡计数/节点级持有者/
  // 大页/NUMA 待上报/Pods）与 resources 同源，Pods 的 requests 之和与 used 对齐：
  //   gpu-1    CPU 32k、内存 96GiB、GPU 8（1 Pod）
  //   npu-1    CPU 44k、内存 76.5GiB、Ascend910C 3（deepseek-c-0/1/2 各 1 卡）
  //   npu-2    CPU 52k、内存 80.5GiB、Ascend950 6（glm-0 2 + glm-1 3 + glm-2 1）
  //   npu-3..10 CPU 20k、内存 40.5GiB、Ascend910 1。npu-8 带 taint 且未上报大页规格。
  const MiB = 1024 ** 2
  const huge = (size: string, total: number, used: number): NodeResourceView['hugepages'][number] => ({
    size,
    total,
    used,
    available: total - used,
    unit: 'bytes',
  })
  const hugepagesFor = (name: string): NodeResourceView['hugepages'] => {
    if (name === 'npu-8') return [] // 未上报大页规格 → 前端显示「未上报大页规格」，不造 0
    if (name === 'npu-1') {
      return [
        huge('64Ki', 256 * MiB, 64 * MiB),
        huge('2Mi', 4 * GiB, 512 * MiB),
        huge('32Mi', 8 * GiB, 2 * GiB),
        huge('1Gi', 16 * GiB, 3 * GiB),
      ]
    }
    if (name === 'gpu-1') return [huge('2Mi', 4 * GiB, 256 * MiB)]
    if (name === 'npu-2') return [huge('2Mi', 4 * GiB, 512 * MiB), huge('1Gi', 16 * GiB, 3 * GiB)]
    return [huge('2Mi', 4 * GiB, 512 * MiB), huge('1Gi', 16 * GiB, 1 * GiB)]
  }
  const baseNpuPod = (index: number, acceleratorType: string): NodePodView => ({
    namespace: 'genet-xl',
    name: `qwen3-32b-prod-pod-${index}`,
    phase: 'Running',
    ready: true,
    release: 'qwen3-32b-prod',
    restarts: 0,
    requests: {
      cpu: 20_000,
      memory: 40.5 * GiB,
      [acceleratorType]: 1,
      'hugepages-2Mi': 512 * MiB,
      'hugepages-1Gi': GiB,
    },
  })
  const nodeItems: NonNullable<PoolStatus['pool']['nodes']['items']> =
    scenario === 'empty'
      ? []
      : Array.from({ length: 11 }, (_, index): NodeResourceView => {
          const name = index === 0 ? 'gpu-1' : `npu-${index}`
          const ip = index === 0 ? '10.0.0.10' : `10.0.0.${10 + index}`
          // 独占池节点：既是 pool-type=exclusive，也带 node-pool=non-shared（Genet v3 语义）；
          // 同时都会被 Genet 打上内部污点 genet.io/non-shared-pool=true:NoSchedule（部署器自动容忍）。
          // 页面只展示「独占池」，内部 node-pool 标签与内部污点不暴露给用户。
          const pool_labels = {
            'genet.io/pool-type': 'exclusive',
            'genet.io/node-pool': 'non-shared',
            'genet.io/pool': 'genet-exclusive',
          }
          const exclusiveTaint = 'genet.io/non-shared-pool=true:NoSchedule'
          const numa = { reported: false, zones: [] }
          if (name === 'gpu-1') {
            return {
              name,
              ready: true,
              ip,
              pool_labels,
              taints: [exclusiveTaint],
              resources: [
                { type: 'cpu', group: 'cpu', unit: 'millicores', total: 64_000, used: 32_000, available: 32_000 },
                { type: 'memory', group: 'memory', unit: 'bytes', total: 128 * GiB, used: 96 * GiB, available: 32 * GiB },
                { type: 'nvidia.com/gpu', group: 'accelerator', unit: 'count', total: 8, used: 8, available: 0 },
              ],
              accelerators: [
                {
                  type: 'nvidia.com/gpu',
                  short: 'gpu',
                  total: 8,
                  idle: 0,
                  allocated: 8,
                  unavailable: 0,
                  card_details_reported: false,
                  holders: [{ namespace: 'ai-training', pod: 'llm-train-0', service: 'llm-train', requested: 8 }],
                },
              ],
              hugepages: hugepagesFor(name),
              numa,
              pods: [
                {
                  namespace: 'ai-training',
                  name: 'llm-train-0',
                  phase: 'Running',
                  ready: true,
                  release: 'llm-train',
                  restarts: 0,
                  requests: {
                    cpu: 32_000,
                    memory: 96 * GiB,
                    'nvidia.com/gpu': 8,
                    'hugepages-2Mi': 256 * MiB,
                  },
                },
              ],
            }
          }
          const isNpu1 = name === 'npu-1'
          const isNpu2 = name === 'npu-2'
          const acceleratorType = isNpu1 ? 'huawei.com/Ascend910C' : isNpu2 ? 'huawei.com/Ascend950' : 'huawei.com/Ascend910'
          const acceleratorShort = isNpu1 ? 'Ascend910C' : isNpu2 ? 'Ascend950' : 'Ascend910'
          const allocated = isNpu1 ? 3 : isNpu2 ? 6 : 1
          const idle = 8 - allocated
          const cpuUsed = isNpu1 ? 44_000 : isNpu2 ? 52_000 : 20_000
          const memUsed = isNpu1 ? 76.5 * GiB : isNpu2 ? 80.5 * GiB : 40.5 * GiB
          const pods: NodePodView[] = []
          const holders: NodeAcceleratorHolder[] = []
          if (isNpu1) {
            pods.push(
              {
                namespace: 'genet-xl',
                name: 'deepseek-c-0',
                phase: 'Running',
                ready: true,
                release: 'deepseek-c',
                restarts: 0,
                requests: { cpu: 16_000, memory: 24 * GiB, 'huawei.com/Ascend910C': 1, 'hugepages-1Gi': GiB },
              },
              {
                namespace: 'genet-xl',
                name: 'deepseek-c-1',
                phase: 'Pending',
                ready: false,
                release: 'deepseek-c',
                restarts: 0,
                waiting_reason: 'ContainerCreating',
                requests: { cpu: 8_000, memory: 12 * GiB, 'huawei.com/Ascend910C': 1, 'hugepages-1Gi': GiB },
              },
              { ...baseNpuPod(index, acceleratorType), name: 'deepseek-c-2', release: 'deepseek-c' },
            )
            holders.push(
              { namespace: 'genet-xl', pod: 'deepseek-c-0', service: 'deepseek-c', requested: 1 },
              { namespace: 'genet-xl', pod: 'deepseek-c-1', service: 'deepseek-c', requested: 1 },
              { namespace: 'genet-xl', pod: 'deepseek-c-2', service: 'deepseek-c', requested: 1 },
            )
          }
          else if (isNpu2) {
            pods.push(
              {
                namespace: 'genet-xl',
                name: 'glm-0',
                phase: 'Running',
                ready: true,
                release: 'glm',
                restarts: 0,
                requests: { cpu: 16_000, memory: 20 * GiB, 'huawei.com/Ascend950': 2, 'hugepages-1Gi': GiB },
              },
              {
                namespace: 'genet-xl',
                name: 'glm-1',
                phase: 'Running',
                ready: true,
                release: 'glm',
                restarts: 1,
                requests: { cpu: 16_000, memory: 20 * GiB, 'huawei.com/Ascend950': 3, 'hugepages-1Gi': GiB },
              },
              { ...baseNpuPod(index, acceleratorType), name: 'glm-2', release: 'glm' },
            )
            holders.push(
              { namespace: 'genet-xl', pod: 'glm-0', service: 'glm', requested: 2 },
              { namespace: 'genet-xl', pod: 'glm-1', service: 'glm', requested: 3 },
              { namespace: 'genet-xl', pod: 'glm-2', service: 'glm', requested: 1 },
            )
          }
          else {
            // qwen3-32b-prod 只落到 Ascend910 节点（npu-3..10），不跨卡型。
            pods.push(baseNpuPod(index, acceleratorType))
            holders.push({ namespace: 'genet-xl', pod: `qwen3-32b-prod-pod-${index}`, service: 'qwen3-32b-prod', requested: 1 })
          }
          return {
            name,
            ready: true,
            ip,
            pool_labels,
            // npu-8 另有一条普通运维污点（仍应展示「污点 1」）；内部独占池污点在 UI 上过滤。
            taints: name === 'npu-8' ? ['node.kubernetes.io/unschedulable:NoSchedule', exclusiveTaint] : [exclusiveTaint],
            resources: [
              { type: 'cpu', group: 'cpu', unit: 'millicores', total: 64_000, used: cpuUsed, available: 64_000 - cpuUsed },
              { type: 'memory', group: 'memory', unit: 'bytes', total: 128 * GiB, used: memUsed, available: 128 * GiB - memUsed },
              { type: acceleratorType, group: 'accelerator', unit: 'count', total: 8, used: allocated, available: idle },
            ],
            accelerators: [
              {
                type: acceleratorType,
                short: acceleratorShort,
                total: 8,
                idle,
                allocated,
                unavailable: 0,
                card_details_reported: false,
                holders,
              },
            ],
            hugepages: hugepagesFor(name),
            numa,
            pods,
          }
        })
  const genetCounts = genetDown
    ? { running: -1, pending: -1, inqueue: -1, unknown: -1, completed: -1 }
    : { running: 1, pending: 0, inqueue: 2, unknown: 0, completed: 5 }
  return {
    generated_at: nowIso(),
    sources: observeSources(scenario),
    pool: {
      type: 'exclusive',
      queue: genetDown ? '' : 'genet-exclusive',
      queue_state: genetDown ? '' : 'Open',
      enabled: !genetDown,
      scheduler: genetDown ? '' : 'volcano',
      metrics_available: !genetDown,
      overused: false,
      queue_present: !genetDown,
      nodes:
        scenario === 'empty'
          ? { total: 0, ready: 0, selector: '', names: [], items: [] }
          : {
              total: 11,
              ready: 11,
              selector: '',
              names: ['gpu-1', 'npu-1', 'npu-2', 'npu-3', 'npu-4', 'npu-5', 'npu-6', 'npu-7', 'npu-8', 'npu-9'],
              observed_at: nowIso(),
              items: nodeItems,
            },
      devices,
      devices_known: devices.length > 0,
      workloads: {
        genet: genetCounts,
        // Genet 降级 → 池队列未知 → K8s 口径 -1（不给假 0，红线 #6 的推论）
        k8s: genetDown ? { running: -1, pending: -1, inqueue: -1, unknown: -1 } : { running: 1, pending: 0, inqueue: 2, unknown: 0 },
      },
      allocated: genetDown ? {} : { cpu: '96', memory: '384Gi' },
    },
  }
}

function mockPodGroups(): PodGroupsStatus {
  const scenario = mockPoolScenario()
  const genetDown = scenario === 'tls_error'
  const items: PGItem[] =
    scenario === 'empty' || genetDown
      ? []
      : [
          {
            name: 'qwen3-32b-abc12-pg',
            namespace: 'genet-xl',
            phase: 'Inqueue',
            queue: 'genet-exclusive',
            reason: '0/8 nodes are available: 8 Insufficient huawei.com/Ascend910.',
            since: iso(22),
            blocked: blockedDiagnosis('qwen3-32b-abc12'),
            conditions: [
              {
                type: 'Unschedulable',
                status: 'True',
                reason: 'Unschedulable',
                message: '0/8 nodes are available: 8 Insufficient huawei.com/Ascend910.',
                last_transition_time: iso(22),
              },
            ],
            genet_reason: 'phase=Inqueue，等待 Volcano 调度反馈',
            in_k8s: true,
            in_genet: true,
            attribution: 'podgroup',
          },
        ]
  const summary: PGSummary = genetDown
    ? { running: -1, inqueue: -1, pending: -1, unknown: -1 }
    : { running: 1, inqueue: 1, pending: 0, unknown: 0 }
  return {
    generated_at: nowIso(),
    sources: observeSources(scenario),
    queue: genetDown ? '' : 'genet-exclusive',
    pool_type: 'exclusive',
    summary,
    items,
  }
}

function mockServices(): ServicesStatus {
  const scenario = mockPoolScenario()
  const genetDown = scenario === 'tls_error'
  const qwenProdPods: ServiceItem['pods'] = Array.from({ length: 8 }, (_, offset) => {
    const index = offset + 3
    return {
      name: `qwen3-32b-prod-pod-${index}`,
      namespace: 'genet-xl',
      node: `npu-${index}`,
      ready: true,
      phase: 'Running',
      restarts: 0,
      scheduled: true,
    }
  })
  const items: ServiceItem[] =
    scenario === 'empty' || genetDown
      ? []
      : [
          {
            name: 'qwen3-32b-abc12',
            namespace: 'genet-xl',
            status: 'deployed',
            model: 'qwen3-32b',
            description: '',
            endpoint: { status: 'blocked', url: '', message: 'waiting for gpu' },
            pods: [
              {
                name: 'qwen3-32b-abc12-engine-0',
                namespace: 'genet-xl',
                node: '',
                ready: false,
                phase: 'Pending',
                restarts: 0,
                waiting_reason: 'ContainerCreating',
                scheduled: false,
              },
            ],
            scheduled: false,
            owned_by: 'external',
            task_id: '',
            blocked: blockedDiagnosis('qwen3-32b-abc12'),
            attribution: 'podgroup',
          },
          {
            name: 'deepseek-c',
            namespace: 'genet-xl',
            status: 'deployed',
            model: 'deepseek-c',
            description: '',
            endpoint: { status: 'ready', url: 'http://10.0.1.21:8000/v1', message: '' },
            pods: [
              {
                name: 'deepseek-c-0',
                namespace: 'genet-xl',
                node: 'npu-1',
                ready: true,
                phase: 'Running',
                restarts: 0,
                scheduled: true,
              },
              {
                name: 'deepseek-c-1',
                namespace: 'genet-xl',
                node: 'npu-1',
                ready: false,
                phase: 'Pending',
                restarts: 0,
                waiting_reason: 'ContainerCreating',
                scheduled: true,
              },
              {
                name: 'deepseek-c-2',
                namespace: 'genet-xl',
                node: 'npu-1',
                ready: true,
                phase: 'Running',
                restarts: 0,
                scheduled: true,
              },
            ],
            scheduled: true,
            owned_by: 'argus',
            task_id: 't-20261105-0006',
            blocked: null,
            attribution: 'none',
          },
          {
            name: 'glm',
            namespace: 'genet-xl',
            status: 'deployed',
            model: 'glm',
            description: '',
            endpoint: { status: 'ready', url: 'http://10.0.1.23:8000/v1', message: '' },
            pods: [
              {
                name: 'glm-0',
                namespace: 'genet-xl',
                node: 'npu-2',
                ready: true,
                phase: 'Running',
                restarts: 0,
                scheduled: true,
              },
              {
                name: 'glm-1',
                namespace: 'genet-xl',
                node: 'npu-2',
                ready: true,
                phase: 'Running',
                restarts: 1,
                scheduled: true,
              },
              {
                name: 'glm-2',
                namespace: 'genet-xl',
                node: 'npu-2',
                ready: true,
                phase: 'Running',
                restarts: 0,
                scheduled: true,
              },
            ],
            scheduled: true,
            owned_by: 'external',
            task_id: '',
            blocked: null,
            attribution: 'none',
          },
          {
            name: 'qwen3-32b-prod',
            namespace: 'genet-xl',
            status: 'deployed',
            model: 'qwen3-32b',
            description: '',
            endpoint: { status: 'ready', url: 'http://10.0.1.22:8000/v1', message: '' },
            pods: qwenProdPods,
            scheduled: true,
            owned_by: 'external',
            task_id: '',
            blocked: null,
            attribution: 'none',
          },
        ]
  const visible = items.filter((s) => !state.removedServices.includes(s.name))
  return {
    generated_at: nowIso(),
    sources: observeSources(scenario),
    items: visible,
    summary: genetDown
      ? { total: -1, ready: -1, blocked: -1, unknown: -1 }
      : {
          total: visible.length,
          ready: visible.filter((s) => s.status === 'deployed').length,
          blocked: visible.filter((s) => s.blocked != null).length,
          unknown: 0,
        },
  }
}

function mockBlocked(): BlockedStatus {
  const scenario = mockPoolScenario()
  const items: BlockedItem[] = scenario === 'empty' || scenario === 'tls_error' ? [] : [
    {
      layer: 'genet_release',
      kind: 'endpoint_blocked',
      subject: 'qwen3-32b-abc12',
      namespace: 'genet-xl',
      task_id: '',
      blocked: {
        layer: 'genet_release',
        kind: 'endpoint_blocked',
        reason: 'waiting for gpu',
        source: 'genet_release',
        since: iso(15),
        hint: '服务端点暂时不可用，Genet 仍在为其等待资源',
        evidence: [{ source: 'genet_release', at: iso(15), text: 'callInfo.endpoint.status=blocked: waiting for gpu' }],
        attribution: 'release',
      },
    },
    {
      layer: 'node_resource',
      kind: 'insufficient_device',
      subject: 'qwen3-32b-abc12',
      namespace: 'genet-xl',
      task_id: '',
      blocked: blockedDiagnosis('qwen3-32b-abc12'),
    },
    {
      // Task 详情阻塞 fixture：t-20261105-0005（qwen3-32b-canary）的 release 名为 arg-mock0001。
      // 只有该 Task 命中 owner（task_id 优先于 release）；不再进入 /clusters 的 UI。
      layer: 'node_resource',
      kind: 'insufficient_device',
      subject: 'arg-mock0001',
      namespace: 'argus',
      task_id: 't-20261105-0005',
      blocked: {
        layer: 'node_resource',
        kind: 'insufficient_device',
        reason: '0/11 nodes are available: 11 Insufficient huawei.com/Ascend910.',
        source: 'k8s_event',
        since: iso(16),
        hint: '需要 8 张 Ascend910，当前没有节点能一次提供 8 张空闲卡',
        evidence: [
          {
            source: 'k8s_event',
            at: iso(16),
            text: '0/11 nodes are available: 11 Insufficient huawei.com/Ascend910. (pod arg-mock0001-engine-0)',
          },
          {
            source: 'podgroup',
            at: iso(16),
            text: 'Unschedulable: 0/11 nodes are available: 11 Insufficient huawei.com/Ascend910.',
          },
          { source: 'genet_release', at: iso(16), text: 'deploy-state phase=queued，等待调度反馈' },
        ],
        attribution: 'podgroup',
      },
    },
  ]
  // 排序口径与后端一致：layer 排名 genet_release(2) < node_resource(4)，同层保持原序
  return { generated_at: nowIso(), sources: observeSources(scenario), items }
}

export const mockApi: Api = {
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

    const chunk = text.slice(Math.min(offset, text.length))
    return { text: chunk, offset: text.length, coverage: null }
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

  async listRunners(query: RunnerListQuery = {}): Promise<Runner[]> {
    await delay(90)
    const visible = state.runners.filter((r) =>
      query.include_retired || query.orphaned ? true : !r.retired,
    )
    return visible
      .filter((r) => (query.role ? r.role === query.role : true))
      .filter((r) => (query.orphaned === undefined ? true : Boolean(r.orphaned) === query.orphaned))
      .map((r) => {
        const normalized = normalizeRunner(r)
        return { ...normalized, related_skills: mockRelatedSkills(normalized.name, normalized.version) }
      })
  },

  async getRunner(name: string): Promise<Runner> {
    await delay(80)
    const runner = state.runners.find((r) => r.name === name)
    if (!runner) notFound(`Runner ${name}`)
    const normalized = normalizeRunner(runner)
    return { ...normalized, related_skills: mockRelatedSkills(normalized.name, normalized.version) }
  },

  async getRunnerReadme(name: string): Promise<string> {
    await delay(80)
    const runner = state.runners.find((r) => r.name === name)
    if (!runner) notFound(`Runner ${name}`)
    const readme = normalizeRunner(runner).has_readme ? RUNNER_READMES[name] : undefined
    if (!readme) {
      throw new ApiClientError(404, {
        code: 'NOT_FOUND',
        message: `Runner ${name} 没有 README`,
        retryable: false,
      })
    }
    return readme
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
    const report = await mockApi.getTaskReport(taskId)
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

  async listProfiles(): Promise<ExecutionProfile[]> {
    await delay(80)
    return clone(state.profiles)
  },

  /* ---------------------------------------------------------------- 共享挂载（D-65） */

  /** viewer+ 只读视图：只回启用中的行 */
  async listSharedMounts(): Promise<SharedMount[]> {
    await delay(90)
    return clone(state.sharedMounts.filter((mount) => mount.enabled))
  },

  /** admin 视图：含停用行 */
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
    nextMockSkillSeq += 1
    const seq = nextMockSkillSeq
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
  async listModels(profile: string): Promise<ModelListing> {
    await delay(120)
    return {
      available: true,
      source: 'local',
      profile,
      namespace: 'argus',
      claim_name: 'argus-models',
      mount_path: '/models',
      models: ['/models/Qwen3-32B', '/models/Qwen3-0.6B', '/models/Qwen2.5-7B-Instruct'],
      probed_at: new Date().toISOString(),
    }
  },

  /**
   * `GET /images`：mock 模式给一份固定仓库树（与真实 API 同口径），让结构化视图的镜像选择器
   * 能走通。真环境未配置 Harbor 时回 `available:false`，前端退回手填（D-90）。
   */
  async listImages(keyword?: string, limit?: number): Promise<ImageTree> {
    await delay(120)
    const kw = (keyword ?? '').trim().toLowerCase()
    const all = [
      { key: 'flash_stor/vllm-ascend', title: 'vllm-ascend', image: 'flash_stor/vllm-ascend' },
      { key: 'flash_stor/vllm-ascend-cpu', title: 'vllm-ascend-cpu', image: 'flash_stor/vllm-ascend-cpu' },
      { key: 'team/base/cuda', title: 'cuda', image: 'team/base/cuda' },
    ]
    const matched = kw ? all.filter((item) => item.key.toLowerCase().includes(kw)) : all
    const capped = limit && limit > 0 ? matched.slice(0, limit) : matched
    const byPrefix = new Map<string, ImageTreeNode>()
    for (const item of capped) {
      const segments = item.key.split('/')
      const project = segments[0] ?? ''
      const group: ImageTreeNode = byPrefix.get(project) ?? {
        key: project,
        title: project,
        type: 'namespace',
        is_leaf: false,
        children: [],
      }
      group.children?.push({ key: item.key, title: item.title, type: 'image', image: item.image, is_leaf: true })
      byPrefix.set(project, group)
    }
    return {
      available: true,
      registry: 'https://harbor.example.com',
      nodes: [...byPrefix.values()],
      total: capped.length,
      limit: limit ?? 200,
      truncated: false,
      probed_at: new Date().toISOString(),
    }
  },

  /** `GET /images/tags`：mock 模式给固定标签（第一页满页时带 `next_page`，验证懒加载）。 */
  async listImageTags(image: string, page = 1): Promise<ImageTags> {
    await delay(120)
    return {
      available: true,
      registry: 'https://harbor.example.com',
      image,
      page,
      tags: page === 1 ? ['v0.30.0-ucm-0.9.1', 'latest'] : ['v0.29.0'],
      next_page: page === 1 ? 2 : undefined,
      probed_at: new Date().toISOString(),
    }
  },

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
}
