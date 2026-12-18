import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ChevronRight } from 'lucide-react'
import { api, toApiError } from '@/api'
import type {
  Skill,
  SkillFileInput,
  SkillKind,
  SkillRef,
  SkillRefKind,
  SkillStatus,
  SkillVersion,
} from '@/api/types'
import {
  LibraryWorkbench,
  type LibraryWorkbenchAdapter,
} from '@/components/app/library/LibraryWorkbench'
import { AutoGrowTextarea, Field, Input, Select } from '@/components/ui/input'
import { Badge, Tag } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { MarkdownView } from '@/components/ui/markdown-view'
import { useToast } from '@/components/ui/toast'
import {
  SKILL_KIND_LABEL,
  SKILL_REF_KIND_LABEL,
  SKILL_STATUS_LABEL,
  splitSkillMarkdown,
} from '@/lib/skills'
import { copyText, formatDateTime, formatNumber } from '@/lib/utils'
import { importSkillZip } from '@/lib/skill-zip'
import { MAX_SKILL_ZIP_BYTES } from '@/lib/zip'

/**
 * Skill 库（D-91；D-92 发布态；D-93 Agent Skills 多文件包；D-94 共用 LibraryWorkbench；
 * D-95 包预览 / 历史 / ZIP 下载 / 安装 Prompt；D-96 从 ZIP 导入与追加版本填充；
 * D-97 草稿版本原地编辑；D-98 API 上传导入）。
 *
 * 页面只保留 Skill 特有的「表现形式」：元数据字段、SKILL.md + 附加文件编辑器、
 * frontmatter / Markdown / files 渲染与发布 / 废弃文案；列表、抽屉、版本切换、
 * 新建 / 编辑 / 追加版本 / 发布 / 废弃确认流程统一复用 LibraryWorkbench。
 */

export interface MetaDraft {
  slug: string
  title: string
  summary: string
  kind: SkillKind
  owner: string
  runnersText: string
  tagsText: string
}

export interface SkillFileDraft {
  key: number
  path: string
  content: string
  encoding?: 'utf-8' | 'base64'
}

export interface VersionDraft {
  content: string
  refsText: string
  note: string
  files: SkillFileDraft[]
}

export const EMPTY_META: MetaDraft = {
  slug: '',
  title: '',
  summary: '',
  kind: 'runner',
  owner: '',
  runnersText: '',
  tagsText: '',
}
export const EMPTY_VERSION: VersionDraft = { content: '', refsText: '', note: '', files: [] }
let fileDraftSeq = 0
export function newFileDraft(path = '', content = '', encoding: 'utf-8' | 'base64' = 'utf-8'): SkillFileDraft {
  fileDraftSeq += 1
  return { key: fileDraftSeq, path, content, encoding }
}
export const SKILL_KINDS: SkillKind[] = ['runner', 'deploy', 'test-design', 'troubleshooting']
const SKILL_REF_KINDS: SkillRefKind[] = ['deploy_yaml', 'issue', 'profile', 'dataset', 'url']
const STATUS_TONE: Record<SkillStatus, 'info' | 'ok' | 'muted'> = {
  draft: 'info',
  published: 'ok',
  deprecated: 'muted',
}

export function splitList(text: string): string[] {
  return text
    .split(/[\s,，]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseRefsText(text: string): { refs: SkillRef[]; error: string | null } {
  const refs: SkillRef[] = []
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim()
    if (!line) continue
    const parts = line.split('|').map((s) => s.trim())
    const kind = parts[0] ?? ''
    const ref = parts[1] ?? ''
    if (!SKILL_REF_KINDS.includes(kind as SkillRefKind) || !ref) {
      return {
        refs: [],
        error: `第 ${index + 1} 行格式应为「类型 | 引用 | 标签（可选）」，类型 ∈ ${SKILL_REF_KINDS.join(' / ')}`,
      }
    }
    refs.push({ kind: kind as SkillRefKind, ref, label: parts[2] ? parts[2] : null })
  }
  return { refs, error: null }
}

export function refsToText(refs: SkillRef[]): string {
  return refs
    .map((ref) => [ref.kind, ref.ref, ref.label ?? ''].filter((part, i) => i < 2 || part).join(' | '))
    .join('\n')
}

export function metaFromSkill(skill: Skill): MetaDraft {
  return {
    slug: skill.slug,
    title: skill.title,
    summary: skill.summary,
    kind: skill.kind,
    owner: skill.owner,
    runnersText: skill.runners.join(', '),
    tagsText: skill.tags.join(', '),
  }
}

export function metaIssues(draft: MetaDraft, includeSlug: boolean): Record<string, string> {
  const out: Record<string, string> = {}
  if (includeSlug) {
    if (!draft.slug.trim()) out.slug = '必填'
    else if (draft.slug.trim().length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(draft.slug.trim())) {
      out.slug = '1–64 位小写字母/数字，用单个连字符分隔，不能以连字符开头/结尾或连续连字符'
    }
  }
  if (!draft.title.trim()) out.title = '必填'
  if (!draft.summary.trim()) out.summary = '必填'
  if (!draft.owner.trim()) out.owner = '必填'
  return out
}

const SKILL_FILE_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/

/** 提取版本草稿里的附加文件（忽略整行空白；路径 / 格式做前端预检，权威校验在服务端）。 */
function filesFromDraft(draft: VersionDraft): { files: SkillFileInput[]; errors: Record<string, string> } {
  const files: SkillFileInput[] = []
  const errors: Record<string, string> = {}
  const seen = new Set<string>()
  draft.files.forEach((f, i) => {
    const path = f.path.trim()
    if (!path && !f.content.trim()) return
    if (!path) {
      errors[`file-path-${i}`] = '必填'
      return
    }
    if (path === 'SKILL.md') {
      errors[`file-path-${i}`] = 'SKILL.md 请写在正文（content）里，不要作为附加文件'
      return
    }
    if (!SKILL_FILE_PATH_RE.test(path) || path.length > 255 || path.split('/').some((s) => s === '.' || s === '..')) {
      errors[`file-path-${i}`] = '相对路径，如 scripts/run.sh、references/REFERENCE.md'
      return
    }
    if (seen.has(path)) {
      errors[`file-path-${i}`] = '路径重复'
      return
    }
    seen.add(path)
    if (f.encoding === 'base64') files.push({ path, content: f.content, encoding: 'base64' })
    else files.push({ path, content: f.content })
  })
  return { files, errors }
}

export function versionIssues(draft: VersionDraft): { errors: Record<string, string>; refs: SkillRef[]; files: SkillFileInput[] } {
  const errors: Record<string, string> = {}
  if (!draft.content.trim()) errors.content = '必填'
  const parsed = parseRefsText(draft.refsText)
  if (parsed.error) errors.refs = parsed.error
  const fileCheck = filesFromDraft(draft)
  Object.assign(errors, fileCheck.errors)
  return { errors, refs: parsed.refs, files: fileCheck.files }
}

export function SkillMetaFields({
  draft,
  onChange,
  errors,
  showSlug,
}: {
  draft: MetaDraft
  onChange: (next: MetaDraft) => void
  errors: Record<string, string>
  showSlug: boolean
}) {
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        {showSlug ? (
          <Field
            label="slug"
            required
            error={errors.slug}
            hint="稳定检索键 + Agent Skills 包目录名；创建后不可改，必须等于 SKILL.md frontmatter 的 name"
          >
            <Input
              value={draft.slug}
              placeholder="如 genet-deploy"
              onChange={(e) => onChange({ ...draft, slug: e.target.value })}
              data-testid="skill-create-slug"
            />
          </Field>
        ) : null}
        <Field label="标题" required error={errors.title}>
          <AutoGrowTextarea
            singleLine
            rows={1}
            value={draft.title}
            placeholder="如 genet-deploy 部署指南"
            onChange={(e) => onChange({ ...draft, title: e.target.value })}
            data-testid="skill-title-input"
          />
        </Field>
        <Field label="类型" required error={errors.kind}>
          <Select
            value={draft.kind}
            onChange={(e) => onChange({ ...draft, kind: e.target.value as SkillKind })}
            data-testid="skill-kind"
          >
            {SKILL_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {SKILL_KIND_LABEL[kind]}（{kind}）
              </option>
            ))}
          </Select>
        </Field>
        <Field label="责任人 / 团队" required error={errors.owner}>
          <AutoGrowTextarea
            singleLine
            rows={1}
            value={draft.owner}
            placeholder="如 平台组"
            onChange={(e) => onChange({ ...draft, owner: e.target.value })}
            data-testid="skill-owner"
          />
        </Field>
        <Field
          label="适用 Runner"
          hint="逗号分隔；留空 = 通用（不绑定具体 Runner）。发布后按 Runner 检索靠它命中。"
          error={errors.runners}
        >
          <AutoGrowTextarea
            rows={2}
            value={draft.runnersText}
            placeholder="genet-deploy, aisbench-acc"
            onChange={(e) => onChange({ ...draft, runnersText: e.target.value })}
            data-testid="skill-runners"
          />
        </Field>
        <Field label="标签" hint="逗号分隔的场景 / 主题词" error={errors.tags}>
          <AutoGrowTextarea
            rows={2}
            value={draft.tagsText}
            placeholder="deploy, troubleshooting"
            onChange={(e) => onChange({ ...draft, tagsText: e.target.value })}
            data-testid="skill-tags"
          />
        </Field>
      </div>
      <Field label="摘要" required error={errors.summary} hint="一两句话说明这份指南解决什么问题（≤500 字节）">
        <AutoGrowTextarea
          rows={2}
          value={draft.summary}
          onChange={(e) => onChange({ ...draft, summary: e.target.value })}
          data-testid="skill-summary"
        />
      </Field>
    </div>
  )
}

/** 追加版本时从 ZIP 填充 SKILL.md + 全部附加文件（保留当前变更说明 / 关联对象）。 */
function SkillZipFillButton({
  draft,
  onChange,
}: {
  draft: VersionDraft
  onChange: (next: VersionDraft) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const handleFile = async (file: File) => {
    setBusy(true)
    setError(null)
    try {
      if (file.size > MAX_SKILL_ZIP_BYTES) throw new Error('ZIP 文件超过 11 MiB 上传上限')
      const parsed = await importSkillZip(await file.arrayBuffer())
      onChange({
        ...draft,
        content: parsed.skillMd,
        files: parsed.files.map((f) => newFileDraft(f.path, f.content, f.encoding)),
      })
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取 ZIP 失败')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        ref={inputRef}
        type="file"
        accept=".zip,application/zip"
        className="sr-only"
        aria-label="选择用于填充当前版本的 Skill ZIP 包"
        data-testid="skill-version-import-file"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) void handleFile(file)
        }}
      />
      <Button
        type="button"
        size="sm"
        variant="secondary"
        loading={busy}
        data-testid="skill-version-import-zip"
        onClick={() => inputRef.current?.click()}
      >
        从 ZIP 填充本版本
      </Button>
      <span className="text-2xs text-fg-3">替换为 ZIP 里的 SKILL.md 与全部附加文件；保留当前变更说明 / 关联对象</span>
      {error ? (
        <p role="alert" className="w-full text-2xs text-danger-text">
          {error}
        </p>
      ) : null}
    </div>
  )
}

export function SkillVersionFields({
  mode,
  draft,
  onChange,
  errors,
}: {
  mode: 'create' | 'append'
  draft: VersionDraft
  onChange: (next: VersionDraft) => void
  errors: Record<string, string>
}) {
  const create = mode === 'create'
  return (
    <div className="flex flex-col gap-4">
      <Field
        label="SKILL.md（YAML frontmatter + Markdown 正文）"
        required
        error={errors.content}
        hint="规范要求 frontmatter 里 name 等于 slug、description 必填（≤1024 字符）；只写 Markdown 正文时服务端会按 slug / 摘要自动补齐 frontmatter。正文原样保存，平台不把它当校验器。"
      >
        <AutoGrowTextarea
          rows={14}
          value={draft.content}
          onChange={(e) => onChange({ ...draft, content: e.target.value })}
          className="max-h-[60vh] font-mono text-xs leading-5"
          placeholder={'---\nname: <slug>\ndescription: <这份 Skill 做什么、何时用>\n---\n\n# 标题\n\n## 检查清单\n- …'}
          data-testid={create ? 'skill-create-content' : 'skill-version-content'}
        />
      </Field>

      {create ? null : <SkillZipFillButton draft={draft} onChange={onChange} />}

          {/* Agent Skills 规范包（D-93 / D-101）：scripts/ / references/ / assets/ 等附加文件，支持文本与二进制。 */}
      <div className="flex flex-col gap-2" data-testid="skill-files-editor">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <p className="text-xs font-medium text-fg-2">附加文件（scripts/ / references/ / assets/ …）</p>
            <p className="text-2xs leading-[16px] text-fg-3">
            Agent Skills 规范包的可选资源：脚本、引用文档、模板、图片等任意文件；文本直接编辑，二进制可通过 ZIP / 文件夹上传替换，按需加载。
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="skill-add-file"
            onClick={() => onChange({ ...draft, files: [...draft.files, newFileDraft()] })}
          >
            添加文件
          </Button>
        </div>
        {draft.files.length === 0 ? (
          <p className="rounded-md border border-line-soft bg-surface-2 px-3 py-2 text-2xs leading-[16px] text-fg-3">
            只有 SKILL.md。可添加脚本（如 scripts/run.sh）、引用文档（references/REFERENCE.md）或模板（assets/…）。
          </p>
        ) : null}
        {draft.files.map((file, index) => (
          <div
            key={file.key}
            className="flex flex-col gap-2 rounded-lg border border-line-soft bg-surface-2/40 p-3"
            data-testid={`skill-file-${index}`}
          >
            <div className="flex items-end gap-2">
              <Field
                className="min-w-0 flex-1"
                label="文件路径"
                error={errors[`file-path-${index}`]}
                hint="相对 Skill 根目录：scripts/run.sh、references/REFERENCE.md、assets/template.yaml（不能是 SKILL.md）"
              >
                <Input
                  value={file.path}
                  placeholder="scripts/run.sh"
                  onChange={(e) =>
                    onChange({
                      ...draft,
                      files: draft.files.map((f, i) => (i === index ? { ...f, path: e.target.value } : f)),
                    })
                  }
                  data-testid={`skill-file-path-${index}`}
                />
              </Field>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={`移除文件 ${index + 1}`}
                data-testid={`skill-file-remove-${index}`}
                onClick={() => onChange({ ...draft, files: draft.files.filter((_, i) => i !== index) })}
              >
                移除
              </Button>
            </div>
            {file.encoding === 'base64' ? (
              <div
                className="rounded-md border border-line-soft bg-surface-2 px-3 py-2 text-2xs leading-5 text-fg-2"
                data-testid={`skill-file-binary-${index}`}
              >
                二进制文件（base64，约{' '}
                {Math.max(
                  0,
                  Math.ceil((file.content.length * 3) / 4) -
                    (file.content.endsWith('==') ? 2 : file.content.endsWith('=') ? 1 : 0),
                )}{' '}
                字节）。此处不直接编辑二进制内容；可通过顶部 ZIP / 文件夹上传替换，或移除。
              </div>
            ) : (
              <Field label="文件内容" hint="UTF-8 文本；脚本请写清用法 / 参数 / 失败退出方式">
                <AutoGrowTextarea
                  rows={4}
                  value={file.content}
                  onChange={(e) =>
                    onChange({
                      ...draft,
                      files: draft.files.map((f, i) => (i === index ? { ...f, content: e.target.value } : f)),
                    })
                  }
                  className="max-h-[40vh] font-mono text-xs leading-5"
                  placeholder={'#!/usr/bin/env bash\nset -euo pipefail\n…'}
                  data-testid={`skill-file-content-${index}`}
                />
              </Field>
            )}
          </div>
        ))}
      </div>

      <Field
        label="关联对象"
        error={errors.refs}
        hint="每行一条：类型 | 引用 | 标签（标签可省略）。类型：deploy_yaml / issue / profile / dataset / url；不校验引用是否存在（Runner 关系请填上方「适用 Runner」）"
      >
        <AutoGrowTextarea
          rows={3}
          value={draft.refsText}
          onChange={(e) => onChange({ ...draft, refsText: e.target.value })}
          className="font-mono text-xs leading-5"
          placeholder={'deploy_yaml | dye_… | 最小 Genet values\nurl | https://example.com | 参考文档'}
          data-testid={create ? 'skill-create-refs' : 'skill-version-refs'}
        />
      </Field>

      <Field label="变更说明" hint="可空；写清这一版改了什么，方便评审与回滚" error={errors.note}>
        <AutoGrowTextarea
          singleLine
          rows={1}
          value={draft.note}
          onChange={(e) => onChange({ ...draft, note: e.target.value })}
          data-testid={create ? 'skill-create-note' : 'skill-version-note'}
        />
      </Field>
    </div>
  )
}

function SkillDrawerMeta({ skill }: { skill: Skill }) {
  return (
    <div className="flex flex-col gap-3" data-testid="skill-meta">
      <p className="text-xs leading-5 text-fg-2">{skill.summary}</p>
      <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
        <dt className="text-fg-3">状态</dt>
        <dd className="flex flex-wrap items-center gap-2">
          <Badge tone={STATUS_TONE[skill.status]}>{SKILL_STATUS_LABEL[skill.status]}</Badge>
          {skill.published_version != null ? (
            <span className="text-fg-2">已发布 v{skill.published_version}</span>
          ) : (
            <span className="text-fg-3">尚未发布，Agent 不可见</span>
          )}
          {skill.status === 'published' &&
          skill.published_version != null &&
          skill.has_unpublished_candidate === true ? (
            <Tag data-testid="skill-pending-version">最新 v{skill.latest_version} 未发布</Tag>
          ) : null}
        </dd>
        <dt className="text-fg-3">责任人</dt>
        <dd className="text-fg-2">{skill.owner}</dd>
        <dt className="text-fg-3">适用 Runner</dt>
        <dd className="flex flex-wrap gap-1">
          {skill.runners.length > 0 ? (
            skill.runners.map((runner) => (
              <Tag key={runner} mono>
                {runner}
              </Tag>
            ))
          ) : (
            <span className="text-fg-3">通用</span>
          )}
        </dd>
        {skill.tags.length > 0 ? (
          <>
            <dt className="text-fg-3">标签</dt>
            <dd className="flex flex-wrap gap-1">
              {skill.tags.map((tag) => (
                <Tag key={tag}>{tag}</Tag>
              ))}
            </dd>
          </>
        ) : null}
        {skill.status === 'deprecated' ? (
          <>
            <dt className="text-fg-3">废弃说明</dt>
            <dd className="text-fg-2">
              {skill.deprecated_note || '—'}
              {skill.deprecated_at ? (
                <span className="ml-1.5 text-2xs text-fg-3">（{formatDateTime(skill.deprecated_at)}）</span>
              ) : null}
            </dd>
          </>
        ) : null}
        <dt className="text-fg-3">更新</dt>
        <dd className="text-2xs text-fg-3">
          {formatDateTime(skill.updated_at)} · {skill.updated_by}
        </dd>
      </dl>
    </div>
  )
}

function SkillRefs({ refs }: { refs: SkillRef[] }) {
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="text-xs font-medium text-fg-2">关联对象</h3>
      <ul className="flex flex-col gap-1">
        {refs.map((ref, index) => {
          const label = ref.label || ref.ref
          let link: { to: string; external?: boolean } | null = null
          if (ref.kind === 'deploy_yaml') {
            link = { to: `/deploy-yamls?open=${encodeURIComponent(ref.ref)}` }
          } else if (ref.kind === 'url' && /^https?:\/\//.test(ref.ref)) {
            link = { to: ref.ref, external: true }
          }
          return (
            <li key={`${ref.kind}-${ref.ref}-${index}`} className="flex flex-wrap items-center gap-1.5 text-xs">
              <Tag>{SKILL_REF_KIND_LABEL[ref.kind]}</Tag>
              {link?.external ? (
                <a
                  href={link.to}
                  target="_blank"
                  rel="noreferrer"
                  className="break-all font-mono text-2xs text-primary-text underline underline-offset-2"
                >
                  {label}
                </a>
              ) : link ? (
                <Link
                  to={link.to}
                  className="break-all font-mono text-2xs text-primary-text underline underline-offset-2"
                >
                  {label}
                </Link>
              ) : (
                <span className="break-all font-mono text-2xs text-fg-2">{label}</span>
              )}
              {ref.label ? <span className="break-all font-mono text-2xs text-fg-3">{ref.ref}</span> : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/** SKILL.md 的规范展示：先渲染 frontmatter（name / description / 可选字段），再渲染 Markdown 正文。 */
function SkillDocument({ source }: { source: string }) {
  const { frontmatter, body } = splitSkillMarkdown(source)
  const optional = frontmatter
    ? [
        ['license', frontmatter['license']],
        ['compatibility', frontmatter['compatibility']],
        ['allowed-tools', frontmatter['allowed-tools']],
      ].filter(([, v]) => typeof v === 'string' && v !== '')
    : []
  const metadata =
    frontmatter && frontmatter['metadata'] && typeof frontmatter['metadata'] === 'object'
      ? Object.entries(frontmatter['metadata'] as Record<string, unknown>)
      : []
  return (
    <>
      {frontmatter ? (
        <div
          data-testid="skill-frontmatter"
          className="mb-3 rounded-lg border border-line-soft bg-surface-2 px-3 py-2 text-2xs"
        >
          <p className="mb-1 font-medium text-fg-2">SKILL.md frontmatter</p>
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
            <dt className="text-fg-3">name</dt>
            <dd className="break-all font-mono text-fg-2">{String(frontmatter['name'] ?? '—')}</dd>
            <dt className="text-fg-3">description</dt>
            <dd className="whitespace-pre-wrap text-fg-2">{String(frontmatter['description'] ?? '—')}</dd>
            {optional.map(([key, value]) => (
              <div key={String(key)} className="contents">
                <dt className="text-fg-3">{String(key)}</dt>
                <dd className="break-all font-mono text-fg-2">{String(value)}</dd>
              </div>
            ))}
            {metadata.map(([key, value]) => (
              <div key={`meta-${key}`} className="contents">
                <dt className="text-fg-3">metadata.{key}</dt>
                <dd className="break-all font-mono text-fg-2">{String(value)}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}
      <MarkdownView source={body} />
    </>
  )
}

type SkillViewTab = 'preview' | 'files' | 'versions'

function SkillVersionView({
  version,
  versions,
  publishedVersion,
  onSelectVersion,
}: {
  version: SkillVersion
  versions: SkillVersion[]
  publishedVersion: number | null | undefined
  onSelectVersion: (version: number) => void
}): ReactNode {
  const [tab, setTab] = useState<SkillViewTab>('preview')
  const [selectedPath, setSelectedPath] = useState('SKILL.md')
  useEffect(() => {
    setTab('preview')
    setSelectedPath('SKILL.md')
  }, [version.version])

  const files = version.files ?? []
  const entries = [
    { path: 'SKILL.md', content: version.content ?? '', size: version.size_bytes, sha256: version.sha256, encoding: 'utf-8' as const },
    ...files.map((f) => ({
      path: f.path,
      content: f.content ?? '',
      size: f.size_bytes,
      sha256: f.sha256,
      encoding: f.encoding ?? 'utf-8',
    })),
  ]
  const selected = entries.find((entry) => entry.path === selectedPath) ?? entries[0]
  const orderedVersions = [...versions].sort((a, b) => b.version - a.version)
  const tabs: Array<{ key: SkillViewTab; label: string; testId: string }> = [
    { key: 'preview', label: '预览', testId: 'skill-tab-preview' },
    { key: 'files', label: `文件（${entries.length}）`, testId: 'skill-tab-files' },
    { key: 'versions', label: `版本历史（${versions.length}）`, testId: 'skill-tab-versions' },
  ]
  return (
    <div className="flex flex-col gap-3">
      <div
        role="tablist"
        aria-label="Skill 包视图"
        className="flex flex-wrap items-center gap-1 border-b border-line-soft"
      >
        {tabs.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            data-testid={item.testId}
            onClick={() => setTab(item.key)}
            className={`-mb-px border-b-2 px-2.5 py-2 text-xs transition-colors duration-150 ${
              tab === item.key
                ? 'border-primary font-medium text-fg'
                : 'border-transparent text-fg-3 hover:text-fg-2'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'preview' ? (
        <div className="flex flex-col gap-3" data-testid="skill-preview-panel">
          {typeof version.content === 'string' ? (
            <div
              className="rounded-xl border border-line-soft bg-surface px-4 py-2"
              data-testid="skill-version-view"
              data-version={version.version}
            >
              <SkillDocument source={version.content} />
            </div>
          ) : null}
          {version.refs.length > 0 ? <SkillRefs refs={version.refs} /> : null}
        </div>
      ) : null}

      {tab === 'files' ? (
        <div className="grid gap-3 sm:grid-cols-[18rem_minmax(0,1fr)]" data-testid="skill-files-panel">
          <div className="flex flex-col gap-1" data-testid="skill-files">
            {entries.map((entry, index) => (
              <button
                key={entry.path}
                type="button"
                onClick={() => setSelectedPath(entry.path)}
                aria-pressed={selectedPath === entry.path}
                data-testid={`skill-file-item-${index}`}
                data-path={entry.path}
                title={entry.path}
                className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left transition-colors ${
                  selectedPath === entry.path
                    ? 'border-primary/40 bg-primary-weak text-fg'
                    : 'border-line-soft bg-surface-2/40 text-fg-2 hover:border-line-strong'
                }`}
              >
                <span className="truncate font-mono text-xs">{entry.path}</span>
                <span className="shrink-0 text-2xs text-fg-3">{formatNumber(entry.size)} B</span>
              </button>
            ))}
          </div>
          {selected ? (
            <div
              className="flex min-w-0 flex-col rounded-lg border border-line-soft bg-surface"
              data-testid="skill-file-preview-panel"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft px-3 py-2">
                <span
                  className="break-all font-mono text-xs text-fg-2"
                  data-testid="skill-file-preview-path"
                >
                  {selected.path}
                </span>
                <span className="font-mono text-2xs text-fg-3" title={selected.sha256}>
                  sha256 {selected.sha256.slice(0, 12)}… · {formatNumber(selected.size)} B
                </span>
              </div>
              {selected.encoding === 'base64' ? (
                <div className="flex flex-col gap-2 p-3 text-xs leading-5 text-fg-2" data-testid="skill-file-preview">
                  <p className="font-medium text-fg">二进制文件</p>
                  <p>
                    大小 {formatNumber(selected.size)} B。平台已完整保存原始字节（base64 传输）；二进制内容不在浏览器里按文本预览，请下载 Skill ZIP 后查看或使用。
                  </p>
                  <p className="break-all font-mono text-2xs text-fg-3">sha256 {selected.sha256}</p>
                </div>
              ) : (
                <pre
                  className="max-h-[28rem] overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-2xs leading-[18px] text-fg-2"
                  data-testid="skill-file-preview"
                >
                  {selected.content || '（空文件）'}
                </pre>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {tab === 'versions' ? (
        <div className="flex flex-col gap-2" data-testid="skill-version-history">
          {orderedVersions.map((v) => {
            const isCurrent = v.version === version.version
            const isPublishedVersion = v.version === publishedVersion
            return (
              <button
                key={v.version}
                type="button"
                data-testid={`skill-history-item-${v.version}`}
                aria-current={isCurrent ? 'true' : undefined}
                onClick={() => onSelectVersion(v.version)}
                className={`flex flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                  isCurrent
                    ? 'border-primary/40 bg-primary-weak'
                    : 'border-line-soft bg-surface-2/40 hover:border-line-strong'
                }`}
              >
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs font-medium text-fg">v{v.version}</span>
                  {isPublishedVersion ? <Badge tone="ok">已发布</Badge> : <Tag>历史版本</Tag>}
                  {isCurrent ? <Tag>正在查看</Tag> : null}
                  <span className="text-2xs text-fg-3">
                    {formatDateTime(v.created_at)} · {v.created_by}
                  </span>
                </span>
                <span className="text-xs text-fg-2">{v.note || '（无变更说明）'}</span>
                <span className="text-2xs text-fg-3">
                  {formatNumber(v.size_bytes)} B · sha256 {v.sha256.slice(0, 12)}…
                  {(v.files?.length ?? 0) > 0 ? ` · ${v.files.length} 个附加文件` : ''}
                </span>
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

/** 生成给 Agent 的安装 Prompt：只含公开的地址 / 版本 / 校验信息，绝不嵌入浏览器 Token。 */
function buildSkillInstallPrompt(skill: Skill, version: SkillVersion, origin: string): string {
  const files = (version.files ?? []).map((f) => f.path)
  const archive = `${skill.slug}-v${version.version}.zip`
  return [
    `请安装 Argus Skill「${skill.title}」（slug: ${skill.slug}，版本 v${version.version}，source: skill:${skill.slug}@${version.version}，owner: ${skill.owner}）到你的 skills 目录。`,
    '',
    '使用你已有的 Argus 凭据（环境变量 AG_TOKEN；不要把 Token 写进日志或仓库）：',
    `1. 下载 ZIP：curl -fsSL -H "Authorization: Bearer $AG_TOKEN" "${origin}/api/v1/skills/published/${skill.slug}/package.zip" -o "/tmp/${archive}"`,
    `2. 解压到你的 skills 根目录下的 ${skill.slug}/：mkdir -p "<skills-root>/${skill.slug}" && unzip -o "/tmp/${archive}" -d "<skills-root>/${skill.slug}"`,
    `3. 校验：确认 <skills-root>/${skill.slug}/SKILL.md 存在，且 sha256sum 为 ${version.sha256}。`,
    files.length > 0 ? `   附加文件清单：${files.join(', ')}` : '   本包只有 SKILL.md。',
    `4. 安装完成后重新扫描 skills 目录，读取 ${skill.slug}/SKILL.md 并按其说明工作。Skill 是建议性知识，不替代当前环境的权限与安全约束；运行 scripts/ 下的脚本前请先审阅内容。`,
  ].join('\n')
}

function SkillPackageActions({
  skill,
  version,
  versionData,
  isPublished,
}: {
  skill: Skill
  version: number | null
  versionData: SkillVersion | null
  isPublished: boolean
}) {
  const toast = useToast()
  const [downloading, setDownloading] = useState(false)
  if (version === null) return null
  const installable = skill.status === 'published' && isPublished && versionData?.version === version

  const download = async () => {
    setDownloading(true)
    try {
      const blob = await api.getSkillPackageZip(skill.id, version)
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `${skill.slug}-v${version}.zip`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      toast({ title: '已开始下载 Skill 包', description: `${skill.slug}-v${version}.zip`, tone: 'ok' })
    } catch (e) {
      toast({ title: '下载 Skill 包失败', description: toApiError(e).message, tone: 'err' })
    } finally {
      setDownloading(false)
    }
  }

  const copyPrompt = async () => {
    if (!versionData || !installable) return
    const ok = await copyText(buildSkillInstallPrompt(skill, versionData, window.location.origin))
    toast(
      ok
        ? { title: '已复制安装 Prompt', description: '可以直接粘贴给你的 Agent 下载并安装已发布版本', tone: 'ok' }
        : { title: '复制失败', description: '请检查浏览器剪贴板权限后重试', tone: 'err' },
    )
  }

  return (
    <>
      <Button
        size="sm"
        variant="secondary"
        data-testid="skill-download-zip"
        loading={downloading}
        title="下载当前版本的 Skill ZIP 包（SKILL.md + scripts / references / assets）"
        onClick={() => void download()}
      >
        下载 ZIP
      </Button>
      <Button
        size="sm"
        variant="secondary"
        data-testid="skill-copy-prompt"
        disabled={!installable || !versionData}
        title={
          installable
            ? '复制安装 Prompt：让 Agent 下载并安装已发布版本'
            : '先发布此版本，Agent 才能从已发布面安装'
        }
        onClick={() => void copyPrompt()}
      >
        复制安装 Prompt
      </Button>
    </>
  )
}

function SkillNewButton({ blocked }: { blocked: string | null }) {
  const navigate = useNavigate()
  return (
    <Button
      variant="primary"
      data-testid="skill-create"
      disabled={Boolean(blocked)}
      title={blocked ?? '新建 / 导入 Skill'}
      onClick={() => navigate('/skills/new')}
    >
      新建 Skill
    </Button>
  )
}

function SkillEditButton({
  skill,
  blocked,
  testId,
  label,
  variant = 'ghost',
  draftMode = false,
}: {
  skill: Skill
  blocked: string | null
  testId: string
  label: string
  variant?: 'ghost' | 'secondary'
  draftMode?: boolean
}) {
  const navigate = useNavigate()
  return (
    <Button
      size="sm"
      variant={variant}
      data-testid={testId}
      disabled={Boolean(blocked)}
      title={blocked ?? label}
      onClick={() => navigate(`/skills/${encodeURIComponent(skill.id)}/edit${draftMode ? '?draft=1' : ''}`)}
    >
      {label}
    </Button>
  )
}

const skillAdapter: LibraryWorkbenchAdapter<
  Skill,
  SkillVersion,
  SkillVersion,
  MetaDraft,
  VersionDraft
> = {
  testIdPrefix: 'skill',
  title: 'Skill 库',
  pageDescription: ({ total, shown, filtered }) =>
    total === 0
      ? '把常用 Runner 的用法、测试设计规范和排障经验整理成可发布的操作指南。'
      : filtered
        ? `${shown} 个匹配 · 共 ${total} 个 Skill`
        : `${total} 个 Skill · 发布后 Agent 可按 Runner 检索`,
  searchLabel: '搜索 Skill',
  searchPlaceholder: '搜索标题 / slug / Runner / 标签',
  searchText: (skill) =>
    [skill.slug, skill.title, skill.summary, skill.owner, ...skill.runners, ...skill.tags].join(' '),
  filters: [
    {
      key: 'status',
      label: '按状态筛选',
      allLabel: '全部状态',
      options: Object.entries(SKILL_STATUS_LABEL).map(([value, label]) => ({ value, label })),
      match: (skill, value) => skill.status === value,
    },
    {
      key: 'kind',
      label: '按类型筛选',
      allLabel: '全部类型',
      options: SKILL_KINDS.map((kind) => ({ value: kind, label: SKILL_KIND_LABEL[kind] })),
      match: (skill, value) => skill.kind === value,
    },
  ],
  tableClassName: 'min-w-[56rem]',
  empty: {
    initialTitle: '还没有 Skill',
    initialDescription: '新建一份操作指南，先存草稿，确认无误后再发布给 Agent 检索。',
    filteredTitle: () => '没有匹配当前条件的 Skill',
    filteredDescription: '换个关键字，或清空状态 / 类型筛选。',
  },
  createLabel: '新建 Skill',
  renderToolbarActions: ({ blocked }) => <SkillNewButton blocked={blocked} />,
  rowEditLabel: '编辑',
  rowEditTitle: '改元数据（正文请新增版本）',
  rowActions: ({ item, blocked }) => (
    <div className="inline-flex items-center gap-0.5 whitespace-nowrap">
      <SkillEditButton skill={item} blocked={blocked} testId={`skill-edit-${item.seq}`} label="编辑" />
      <span className="text-fg-3" aria-hidden>
        <ChevronRight className="size-4" />
      </span>
    </div>
  ),
  columns: [
    {
      key: 'title',
      header: 'Skill',
      cell: (skill, ctx) => (
        <button
          type="button"
          onClick={ctx.open}
          aria-label={`查看 ${skill.title}`}
          data-testid="skill-title"
          className="group flex min-h-8 w-full flex-col items-start rounded-md text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <span className="text-sm font-medium text-fg group-hover:text-primary-text group-hover:underline">
            {skill.title}
          </span>
          <span className="font-mono text-2xs text-fg-3">{skill.slug}</span>
        </button>
      ),
    },
    {
      key: 'kind',
      header: '类型',
      cell: (skill) => <span className="text-xs text-fg-2">{SKILL_KIND_LABEL[skill.kind]}</span>,
    },
    {
      key: 'status',
      header: '状态',
      cell: (skill) => (
        <>
          <Badge tone={STATUS_TONE[skill.status]}>{SKILL_STATUS_LABEL[skill.status]}</Badge>
          {skill.status === 'published' &&
          skill.published_version != null &&
          skill.has_unpublished_candidate === true ? (
            <span className="ml-2 text-2xs text-fg-3" title="最新版本尚未发布，Agent 仍读已发布版本">
              候选 v{skill.latest_version}
            </span>
          ) : null}
        </>
      ),
    },
    {
      key: 'runners',
      header: '适用 Runner',
      cell: (skill) =>
        skill.runners.length > 0 ? (
          <span className="flex flex-wrap gap-1">
            {skill.runners.map((runner) => (
              <Tag key={runner} mono>
                {runner}
              </Tag>
            ))}
          </span>
        ) : (
          <span className="text-fg-3">通用</span>
        ),
    },
    {
      key: 'versions',
      header: '版本',
      className: 'whitespace-nowrap font-mono text-2xs text-fg-2',
      cell: (skill) => (
        <>
          <Tag mono>v{skill.latest_version}</Tag>
          {skill.published_version != null ? (
            <span className="ml-2 text-fg-3">已发布 v{skill.published_version}</span>
          ) : null}
        </>
      ),
    },
  ],
  list: () => api.listSkills(),
  get: async (id) => {
    const detail = await api.getSkill(id)
    return { item: detail.skill, versions: detail.versions }
  },
  getVersion: (id, version) => api.getSkillVersion(id, version),
  createVersion: (skill, draft) => {
    const parsed = versionIssues(draft)
    return api.createSkillVersion(skill.id, {
      content: draft.content,
      refs: parsed.refs,
      files: parsed.files,
      note: draft.note.trim() ? draft.note : null,
    })
  },
  publish: (skill, version) => api.publishSkill(skill.id, { version }),
  discardVersion: (skill, version) => api.discardSkillVersion(skill.id, version),
  close: {
    key: 'deprecate',
    label: '废弃',
    visible: (skill) => skill.status === 'published',
    confirmTitle: () => '废弃这个 Skill？',
    confirmDescription: '废弃后 Agent 只读面不再返回它；行与全部版本仍保留，之后可再次发布恢复。',
    confirmLabel: '确认废弃',
    renderBody: (skill) => (
      <p className="text-xs text-fg-2">
        将被废弃：<span className="font-mono text-fg">{skill.slug}</span> · {skill.title}
        {skill.published_version != null ? `（已发布 v${skill.published_version}）` : ''}
      </p>
    ),
    renderNote: (note, setNote) => (
      <Field label="废弃说明" hint="可空；建议写明替代指南，方便管理端查阅">
        <Input value={note} onChange={(e) => setNote(e.target.value)} data-testid="skill-deprecate-note" />
      </Field>
    ),
    mutate: (skill, note) => api.deprecateSkill(skill.id, { note: note.trim() ? note : null }),
    successToast: (skill) => ({
      title: `已废弃「${skill.title}」`,
      description: '历史版本仍保留；再次发布会重新启用',
    }),
  },
  emptyMetaDraft: () => ({ ...EMPTY_META }),
  metaFromItem: (skill) => metaFromSkill(skill),
  metaIssues: (draft, mode) => metaIssues(draft, mode === 'create'),
  renderMetaFields: ({ draft, onChange, errors, mode }) => (
    <SkillMetaFields draft={draft} onChange={onChange} errors={errors} showSlug={mode === 'create'} />
  ),
  emptyVersionDraft: () => ({ ...EMPTY_VERSION, files: [] }),
  versionDraftFrom: (_skill, version) => ({
    content: version?.content ?? '',
    refsText: refsToText(version?.refs ?? []),
    note: '',
    files: (version?.files ?? []).map((f) => newFileDraft(f.path, f.content ?? '', f.encoding ?? 'utf-8')),
  }),
  versionEditDraftFrom: (_skill, version) => ({
    content: version.content ?? '',
    refsText: refsToText(version.refs ?? []),
    note: version.note ?? '',
    files: (version.files ?? []).map((f) => newFileDraft(f.path, f.content ?? '', f.encoding ?? 'utf-8')),
  }),
  versionIssues: (draft) => versionIssues(draft).errors,
  renderVersionFields: ({ mode, draft, onChange, errors }) => (
    <SkillVersionFields mode={mode} draft={draft} onChange={onChange} errors={errors} />
  ),
  loadingTitle: 'Skill',
  drawerTitle: (skill) => skill.title,
  drawerDescription: (skill) =>
    `${skill.slug} · ${SKILL_KIND_LABEL[skill.kind]} · ${SKILL_STATUS_LABEL[skill.status]} · owner ${skill.owner}`,
  renderDrawerMeta: ({ item }) => <SkillDrawerMeta skill={item} />,
  renderVersion: (version, item, ctx) => (
    <SkillVersionView
      version={version}
      versions={ctx.versions}
      publishedVersion={item.published_version}
      onSelectVersion={ctx.selectVersion}
    />
  ),
  renderDrawerActions: ({ item, version, versionData, isPublished, blocked }) => (
    <>
      <SkillEditButton skill={item} blocked={blocked} testId="skill-drawer-edit" label="编辑 Skill" />
      {version !== null && version === item.latest_version && versionData && !versionData.locked ? (
        <SkillEditButton
          skill={item}
          blocked={blocked}
          testId="skill-edit-version"
          label="编辑草稿版本"
          variant="secondary"
          draftMode
        />
      ) : null}
      <SkillPackageActions skill={item} version={version} versionData={versionData} isPublished={isPublished} />
    </>
  ),
  createDialog: {
    title: '新建 Skill',
    description: '首版包保存为不可变的 v1；包含 SKILL.md 与可选附加文件，发布前只有管理端能看到。',
    submitLabel: '保存草稿',
  },
  editDialog: {
    title: (skill) => `编辑元数据：${skill.slug}`,
    description: '只改元数据；正文与引用请新增版本。',
  },
  appendDialog: {
    title: (skill) => `新增版本：${skill.slug}`,
    description: '历史版本不可改；追加后仍需发布，Agent 才会读到新版本。',
    submitLabel: '追加版本',
  },
  draftEditDialog: {
    title: (_skill, version) => `编辑草稿版本：v${version}`,
    description: '只允许修改最新且从未发布过的版本；保存后版本号不变，发布后永久锁定。',
    submitLabel: '保存草稿版本',
  },
  discardDialog: {
    title: (_skill, version, onlyVersion) => (onlyVersion ? '丢弃草稿 Skill？' : `丢弃草稿版本 v${version}？`),
    description: (_skill, version, onlyVersion) =>
      onlyVersion
        ? '这是从未发布过的唯一草稿版本；丢弃会删除整个草稿 Skill（不会影响任何已发布内容）。'
        : `丢弃后最新版本回到 v${version - 1}；该候选快照不保留。已发布版本不受影响。`,
    confirmLabel: '确认丢弃',
  },
  publishDialog: {
    title: (_skill, version) => `发布 v${version}？`,
    description: '发布后，Agent 只读面会立即返回这个版本。',
    renderBody: (skill, version) => (
      <p className="text-xs leading-5 text-fg-2">
        将发布：<span className="font-mono text-fg">{skill.slug}</span> · v{version} · {skill.title}
        {skill.published_version != null && skill.published_version !== version ? (
          <span className="mt-1 block text-fg-3">
            当前已发布 v{skill.published_version}，确认后切换为 v{version}。
          </span>
        ) : null}
      </p>
    ),
  },
  toast: {
    created: (skill) => ({ title: `已新建 Skill「${skill.title}」`, description: '草稿 · 发布后 Agent 才能读到' }),
    updated: () => ({ title: '已保存元数据' }),
    versionAdded: (version) => ({
      title: `已追加 v${version.version}`,
      description: '尚未上线；发布后 Agent 才会读到这一版',
    }),
    published: (skill, version) => ({
      title: `已发布「${skill.title}」v${version}`,
      description: 'Agent 现在会读到这一版',
    }),
    versionUpdated: (_skill, version) => ({
      title: `已保存草稿版本 v${version}`,
      description: 'SKILL.md / 附加文件 / 关联对象已更新；版本号不变',
    }),
    versionDiscarded: (skill, version, onlyVersion) =>
      onlyVersion
        ? { title: `已丢弃草稿 Skill「${skill.title}」`, description: '从未发布过的草稿已删除' }
        : { title: `已丢弃草稿版本 v${version}`, description: `最新版本回到 v${version - 1}` },
  },
}

export function SkillLibraryPage() {
  return <LibraryWorkbench adapter={skillAdapter} />
}
