import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ChevronRight, Search } from 'lucide-react'
import { api, toApiError, writeBlockedReason } from '@/api'
import type {
  ApiErrorBody,
  Skill,
  SkillKind,
  SkillRef,
  SkillRefKind,
  SkillStatus,
  SkillVersion,
} from '@/api/types'
import { useIdentity } from '@/hooks/useIdentity'
import { useAsync } from '@/hooks/useAsync'
import { PageHeader } from '@/components/app/PageHeader'
import { Badge, Tag } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog } from '@/components/ui/dialog'
import { Drawer } from '@/components/ui/drawer'
import { AutoGrowTextarea, Field, Input, Select } from '@/components/ui/input'
import { MarkdownView } from '@/components/ui/markdown-view'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState } from '@/components/ui/states'
import { Table, TBody, TD, TH, THead, TR, TableWrap } from '@/components/ui/table'
import { useToast } from '@/components/ui/toast'
import { SKILL_KIND_LABEL, SKILL_REF_KIND_LABEL, SKILL_STATUS_LABEL } from '@/lib/skills'
import { formatDateTime, formatNumber } from '@/lib/utils'

/**
 * Skill 库（D-91 / 07 §5.10）。
 *
 * Skill 是建议性、可版本化的操作知识（Markdown 正文 + 约束/检查清单/示例/排障 + 关联对象引用），
 * 不是运行时配置，也不替代 runner.yaml / 提交校验里的强制约束。
 *  - 版本追加式不可变：只能「新增版本」，历史版本永远可按版本号取回；
 *  - 生命周期 draft → published → deprecated：追加新版本不会自动上线，发布时才把
 *    published_version 钉到某个版本；废弃保留行与全部版本，可再次发布恢复；
 *  - 读 viewer+、写 operator+：写按钮对 viewer 置灰（权威判定仍是服务端 403）；
 *  - Agent/CLI/MCP 只读已发布面，草稿与未发布的新版本不可见。
 */

type StatusFilter = 'all' | SkillStatus
type KindFilter = 'all' | SkillKind

interface MetaDraft {
  slug: string
  title: string
  summary: string
  kind: SkillKind
  owner: string
  runnersText: string
  range: string
  tagsText: string
}

interface VersionDraft {
  content: string
  refsText: string
  note: string
}

const EMPTY_META: MetaDraft = {
  slug: '',
  title: '',
  summary: '',
  kind: 'runner',
  owner: '',
  runnersText: '',
  range: '',
  tagsText: '',
}
const EMPTY_VERSION: VersionDraft = { content: '', refsText: '', note: '' }
const SKILL_KINDS: SkillKind[] = ['runner', 'deploy', 'test-design', 'troubleshooting']
const SKILL_REF_KINDS: SkillRefKind[] = ['deploy_yaml', 'runner', 'issue', 'profile', 'dataset', 'url']
const STATUS_TONE: Record<SkillStatus, 'info' | 'ok' | 'muted'> = {
  draft: 'info',
  published: 'ok',
  deprecated: 'muted',
}

function splitList(text: string): string[] {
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

function refsToText(refs: SkillRef[]): string {
  return refs.map((ref) => [ref.kind, ref.ref, ref.label ?? ''].filter((part, i) => i < 2 || part).join(' | ')).join('\n')
}

function metaFromSkill(skill: Skill): MetaDraft {
  return {
    slug: skill.slug,
    title: skill.title,
    summary: skill.summary,
    kind: skill.kind,
    owner: skill.owner,
    runnersText: skill.runners.join(', '),
    range: skill.runner_version_range ?? '',
    tagsText: skill.tags.join(', '),
  }
}

function metaIssues(draft: MetaDraft, includeSlug: boolean): Record<string, string> {
  const out: Record<string, string> = {}
  if (includeSlug) {
    if (!draft.slug.trim()) out.slug = '必填'
    else if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(draft.slug.trim())) {
      out.slug = '1–64 位小写字母、数字或连字符，以字母或数字开头'
    }
  }
  if (!draft.title.trim()) out.title = '必填'
  if (!draft.summary.trim()) out.summary = '必填'
  if (!draft.owner.trim()) out.owner = '必填'
  return out
}

function versionIssues(draft: VersionDraft): { errors: Record<string, string>; refs: SkillRef[] } {
  const errors: Record<string, string> = {}
  if (!draft.content.trim()) errors.content = '必填'
  const parsed = parseRefsText(draft.refsText)
  if (parsed.error) errors.refs = parsed.error
  return { errors, refs: parsed.refs }
}

/** 把后端 VALIDATION_ERROR 的 detail.issues 压成一行可读文本（对话框里放在 ErrorState 上方）。 */
function issueSummary(error: ApiErrorBody | null): string | null {
  if (!error) return null
  const detail = error.detail as { issues?: Array<{ path?: string; message?: string }> } | undefined
  const issues = detail?.issues
  if (!Array.isArray(issues) || issues.length === 0) return null
  return issues.map((issue) => issue.message ?? issue.path ?? '').filter(Boolean).join('；')
}

export function SkillLibraryPage() {
  const toast = useToast()
  const { auth } = useIdentity()
  /** viewer 只读：写按钮置灰 + title（权威判定仍是服务端 403）。 */
  const blocked = writeBlockedReason(auth)

  const [params, setParams] = useSearchParams()
  const openId = params.get('open')
  const setOpenId = (id: string | null) => {
    const next = new URLSearchParams(params)
    if (id) next.set('open', id)
    else next.delete('open')
    setParams(next, { replace: true })
  }

  const skills = useAsync(() => api.listSkills(), [])
  const list: Skill[] = skills.data ?? []
  const [refreshKey, setRefreshKey] = useState(0)

  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [kindFilter, setKindFilter] = useState<KindFilter>('all')

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return list.filter((skill) => {
      if (statusFilter !== 'all' && skill.status !== statusFilter) return false
      if (kindFilter !== 'all' && skill.kind !== kindFilter) return false
      if (!needle) return true
      const haystack = [skill.slug, skill.title, skill.summary, skill.owner, ...skill.runners, ...skill.tags]
        .join(' ')
        .toLowerCase()
      return haystack.includes(needle)
    })
  }, [list, query, statusFilter, kindFilter])

  const reload = () => {
    skills.reload()
    setRefreshKey((n) => n + 1)
  }

  /* ---- 写操作弹窗状态 ---- */
  const [createOpen, setCreateOpen] = useState(false)
  const [createMeta, setCreateMeta] = useState<MetaDraft>(EMPTY_META)
  const [createVersion, setCreateVersion] = useState<VersionDraft>(EMPTY_VERSION)

  const [editing, setEditing] = useState<Skill | null>(null)
  const [editMeta, setEditMeta] = useState<MetaDraft>(EMPTY_META)

  const [appendTarget, setAppendTarget] = useState<Skill | null>(null)
  const [appendVersion, setAppendVersion] = useState<VersionDraft>(EMPTY_VERSION)

  const [publishTarget, setPublishTarget] = useState<{ skill: Skill; version: number } | null>(null)
  const [deprecateTarget, setDeprecateTarget] = useState<Skill | null>(null)
  const [deprecateNote, setDeprecateNote] = useState('')

  const [saving, setSaving] = useState(false)
  const [dialogError, setDialogError] = useState<ApiErrorBody | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})

  const resetDialog = () => {
    setDialogError(null)
    setFieldErrors({})
    setSaving(false)
  }

  const submitCreate = async () => {
    const issues = metaIssues(createMeta, true)
    const versionCheck = versionIssues(createVersion)
    setFieldErrors({ ...issues, ...versionCheck.errors })
    if (Object.keys(issues).length > 0 || Object.keys(versionCheck.errors).length > 0) return
    setSaving(true)
    setDialogError(null)
    try {
      const created = await api.createSkill({
        slug: createMeta.slug.trim(),
        title: createMeta.title.trim(),
        summary: createMeta.summary.trim(),
        kind: createMeta.kind,
        owner: createMeta.owner.trim(),
        runners: splitList(createMeta.runnersText),
        runner_version_range: createMeta.range.trim() || null,
        tags: splitList(createMeta.tagsText),
        content: createVersion.content,
        refs: versionCheck.refs,
        note: createVersion.note.trim() ? createVersion.note : null,
      })
      toast({ title: `已新建 Skill「${created.title}」`, description: '草稿 · 发布后 Agent 才能读到', tone: 'ok' })
      setCreateOpen(false)
      setCreateMeta(EMPTY_META)
      setCreateVersion(EMPTY_VERSION)
      reload()
    } catch (e) {
      setDialogError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const submitEdit = async () => {
    if (!editing) return
    const issues = metaIssues(editMeta, false)
    setFieldErrors(issues)
    if (Object.keys(issues).length > 0) return
    setSaving(true)
    setDialogError(null)
    try {
      await api.updateSkill(editing.id, {
        title: editMeta.title.trim(),
        summary: editMeta.summary.trim(),
        kind: editMeta.kind,
        owner: editMeta.owner.trim(),
        runners: splitList(editMeta.runnersText),
        runner_version_range: editMeta.range.trim(),
        tags: splitList(editMeta.tagsText),
      })
      toast({ title: '已保存元数据', tone: 'ok' })
      setEditing(null)
      reload()
    } catch (e) {
      setDialogError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const submitAppend = async () => {
    if (!appendTarget) return
    const check = versionIssues(appendVersion)
    setFieldErrors(check.errors)
    if (Object.keys(check.errors).length > 0) return
    setSaving(true)
    setDialogError(null)
    try {
      const created = await api.createSkillVersion(appendTarget.id, {
        content: appendVersion.content,
        refs: check.refs,
        note: appendVersion.note.trim() ? appendVersion.note : null,
      })
      toast({
        title: `已追加 v${created.version}`,
        description: '尚未上线；发布后 Agent 才会读到这一版',
        tone: 'ok',
      })
      setAppendTarget(null)
      setAppendVersion(EMPTY_VERSION)
      reload()
    } catch (e) {
      setDialogError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const submitPublish = async () => {
    if (!publishTarget) return
    setSaving(true)
    setDialogError(null)
    try {
      const updated = await api.publishSkill(publishTarget.skill.id, { version: publishTarget.version })
      toast({
        title: `已发布「${updated.title}」v${publishTarget.version}`,
        description: 'Agent 现在会读到这一版',
        tone: 'ok',
      })
      setPublishTarget(null)
      reload()
    } catch (e) {
      setDialogError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const submitDeprecate = async () => {
    if (!deprecateTarget) return
    setSaving(true)
    setDialogError(null)
    try {
      await api.deprecateSkill(deprecateTarget.id, { note: deprecateNote.trim() ? deprecateNote : null })
      toast({ title: `已废弃「${deprecateTarget.title}」`, description: '历史版本仍保留；再次发布会重新启用', tone: 'ok' })
      setDeprecateTarget(null)
      setDeprecateNote('')
      reload()
    } catch (e) {
      setDialogError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const openEdit = (skill: Skill) => {
    resetDialog()
    setEditMeta(metaFromSkill(skill))
    setEditing(skill)
  }

  const openAppend = (skill: Skill, base: SkillVersion | null) => {
    resetDialog()
    setAppendVersion({
      content: base?.content ?? '',
      refsText: refsToText(base?.refs ?? []),
      note: '',
    })
    setAppendTarget(skill)
  }

  const filtersActive = query.trim() !== '' || statusFilter !== 'all' || kindFilter !== 'all'

  return (
    <>
      <PageHeader
        title="Skill 库"
        description={
          list.length === 0
            ? '把常用 Runner 的用法、测试设计规范和排障经验整理成可发布的操作指南。'
            : filtersActive
              ? `${rows.length} 个匹配 · 共 ${list.length} 个 Skill`
              : `${list.length} 个 Skill · 发布后 Agent 可按 Runner 检索`
        }
      />
      <Card>
        <div className="flex flex-col gap-2.5 border-b border-line-soft px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:px-5">
          <div className="relative w-full min-w-0 sm:w-64">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3"
              aria-hidden
            />
            <Input
              aria-label="搜索 Skill"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索标题 / slug / Runner / 标签"
              className="h-9 w-full pl-8"
            />
          </div>
          <Select
            aria-label="按状态筛选"
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value as StatusFilter)}
            className="h-9 w-full sm:w-32"
          >
            <option value="all">全部状态</option>
            {Object.entries(SKILL_STATUS_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
          <Select
            aria-label="按类型筛选"
            value={kindFilter}
            onChange={(event) => setKindFilter(event.target.value as KindFilter)}
            className="h-9 w-full sm:w-36"
          >
            <option value="all">全部类型</option>
            {SKILL_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {SKILL_KIND_LABEL[kind]}
              </option>
            ))}
          </Select>
          <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
            {blocked ? <span className="text-2xs text-fg-3">{blocked}</span> : null}
            <Button
              variant="primary"
              data-testid="skill-create"
              disabled={Boolean(blocked)}
              title={blocked ?? '新建 Skill（含首版正文，初始为草稿）'}
              onClick={() => {
                resetDialog()
                setCreateMeta(EMPTY_META)
                setCreateVersion(EMPTY_VERSION)
                setCreateOpen(true)
              }}
            >
              新建 Skill
            </Button>
          </div>
        </div>
        {skills.error ? (
          <div className="p-4">
            <ErrorState error={skills.error} onRetry={skills.reload} />
          </div>
        ) : null}
        {skills.loading && list.length === 0 ? (
          <TableSkeleton rows={4} cols={7} />
        ) : rows.length === 0 ? (
          skills.error && !skills.data ? null : (
            <EmptyState
              title={filtersActive ? '没有匹配当前条件的 Skill' : '还没有 Skill'}
              description={
                filtersActive
                  ? '换个关键字，或清空状态 / 类型筛选。'
                  : '新建一份操作指南，先存草稿，确认无误后再发布给 Agent 检索。'
              }
            />
          )
        ) : (
          <TableWrap>
            <Table className="min-w-[56rem]">
              <THead>
                <TR className="hover:bg-transparent">
                  <TH>序号</TH>
                  <TH>Skill</TH>
                  <TH>类型</TH>
                  <TH>状态</TH>
                  <TH>适用 Runner</TH>
                  <TH>版本</TH>
                  <TH className="text-right">操作</TH>
                </TR>
              </THead>
              <TBody>
                {rows.map((skill) => (
                  <TR
                    key={skill.id}
                    className="cursor-pointer"
                    data-testid="skill-row"
                    onClick={(event) => {
                      const target = event.target as HTMLElement | null
                      if (target?.closest('button, a, input, label')) return
                      setOpenId(skill.id)
                    }}
                  >
                    <TD className="font-mono text-xs tabular-nums text-fg-3">{skill.seq}</TD>
                    <TD>
                      <button
                        type="button"
                        onClick={() => setOpenId(skill.id)}
                        aria-label={`查看 ${skill.title}`}
                        data-testid="skill-title"
                        className="group flex min-h-8 w-full flex-col items-start rounded-md text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                      >
                        <span className="text-sm font-medium text-fg group-hover:text-primary-text group-hover:underline">
                          {skill.title}
                        </span>
                        <span className="font-mono text-2xs text-fg-3">{skill.slug}</span>
                      </button>
                    </TD>
                    <TD className="text-xs text-fg-2">{SKILL_KIND_LABEL[skill.kind]}</TD>
                    <TD>
                      <Badge tone={STATUS_TONE[skill.status]}>{SKILL_STATUS_LABEL[skill.status]}</Badge>
                      {skill.status === 'published' &&
                      skill.published_version != null &&
                      skill.latest_version > skill.published_version ? (
                        <span className="ml-2 text-2xs text-fg-3" title="最新版本尚未发布，Agent 仍读已发布版本">
                          候选 v{skill.latest_version}
                        </span>
                      ) : null}
                    </TD>
                    <TD className="text-xs text-fg-2">
                      {skill.runners.length > 0 ? (
                        <span className="flex flex-wrap gap-1">
                          {skill.runners.map((runner) => (
                            <Tag key={runner} mono>
                              {runner}
                            </Tag>
                          ))}
                        </span>
                      ) : (
                        <span className="text-fg-3">通用</span>
                      )}
                    </TD>
                    <TD className="whitespace-nowrap font-mono text-2xs text-fg-2">
                      <Tag mono>v{skill.latest_version}</Tag>
                      {skill.published_version != null ? (
                        <span className="ml-2 text-fg-3">已发布 v{skill.published_version}</span>
                      ) : null}
                    </TD>
                    <TD className="text-right">
                      <div className="inline-flex items-center gap-0.5 whitespace-nowrap">
                        <Button
                          size="sm"
                          variant="ghost"
                          data-testid={`skill-edit-${skill.seq}`}
                          disabled={Boolean(blocked)}
                          title={blocked ?? '改元数据（正文请新增版本）'}
                          onClick={() => openEdit(skill)}
                        >
                          编辑
                        </Button>
                        <span className="text-fg-3" aria-hidden>
                          <ChevronRight className="size-4" />
                        </span>
                      </div>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </TableWrap>
        )}
      </Card>

      <SkillDrawer
        key={openId ?? 'closed'}
        skillId={openId}
        refreshKey={refreshKey}
        blocked={blocked}
        onClose={() => setOpenId(null)}
        onEdit={openEdit}
        onAppend={openAppend}
        onPublish={(skill, version) => {
          resetDialog()
          setPublishTarget({ skill, version })
        }}
        onDeprecate={(skill) => {
          resetDialog()
          setDeprecateNote('')
          setDeprecateTarget(skill)
        }}
      />

      {/* 新建 Skill（带首版正文 → v1，状态 draft） */}
      <Dialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="新建 Skill"
        description="首版正文保存为不可变的 v1；发布前只有管理端能看到。"
        size="lg"
        initialFocus="field"
        footer={
          <>
            <Button onClick={() => setCreateOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={saving}
              data-testid="skill-create-save"
              onClick={() => void submitCreate()}
            >
              保存草稿
            </Button>
          </>
        }
      >
        {dialogError ? <ErrorState error={dialogError} compact className="mb-3" /> : null}
        {issueSummary(dialogError) ? (
          <p role="alert" className="mb-3 text-xs leading-5 text-danger-text">
            {issueSummary(dialogError)}
          </p>
        ) : null}
        <MetaFields draft={createMeta} onChange={setCreateMeta} errors={fieldErrors} showSlug />
        <div className="mt-4">
          <Field label="首版正文" required error={fieldErrors.content} hint="Markdown；原样保存并计算 sha256">
            <VersionFields draft={createVersion} onChange={setCreateVersion} errors={fieldErrors} />
          </Field>
        </div>
      </Dialog>

      {/* 编辑元数据 */}
      <Dialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={editing ? `编辑元数据：${editing.slug}` : '编辑元数据'}
        description="只改元数据；正文与引用请新增版本。"
        initialFocus="field"
        footer={
          <>
            <Button onClick={() => setEditing(null)}>取消</Button>
            <Button
              variant="primary"
              loading={saving}
              data-testid="skill-edit-save"
              onClick={() => void submitEdit()}
            >
              保存
            </Button>
          </>
        }
      >
        {dialogError ? <ErrorState error={dialogError} compact className="mb-3" /> : null}
        {issueSummary(dialogError) ? (
          <p role="alert" className="mb-3 text-xs leading-5 text-danger-text">
            {issueSummary(dialogError)}
          </p>
        ) : null}
        <MetaFields draft={editMeta} onChange={setEditMeta} errors={fieldErrors} showSlug={false} />
      </Dialog>

      {/* 追加版本（不自动上线） */}
      <Dialog
        open={appendTarget !== null}
        onClose={() => setAppendTarget(null)}
        title={appendTarget ? `新增版本：${appendTarget.slug}` : '新增版本'}
        description="历史版本不可改；追加后仍需发布，Agent 才会读到新版本。"
        size="lg"
        initialFocus="field"
        footer={
          <>
            <Button onClick={() => setAppendTarget(null)}>取消</Button>
            <Button
              variant="primary"
              loading={saving}
              data-testid="skill-version-save"
              onClick={() => void submitAppend()}
            >
              追加版本
            </Button>
          </>
        }
      >
        {dialogError ? <ErrorState error={dialogError} compact className="mb-3" /> : null}
        {issueSummary(dialogError) ? (
          <p role="alert" className="mb-3 text-xs leading-5 text-danger-text">
            {issueSummary(dialogError)}
          </p>
        ) : null}
        <VersionFields
          draft={appendVersion}
          onChange={setAppendVersion}
          errors={fieldErrors}
          contentTestId="skill-version-content"
          refsTestId="skill-version-refs"
        />
        <div className="mt-4">
          <Field label="变更说明" hint="可空；写清这一版改了什么，方便评审与回滚" error={fieldErrors.note}>
            <AutoGrowTextarea
              singleLine
              rows={1}
              value={appendVersion.note}
              onChange={(e) => setAppendVersion({ ...appendVersion, note: e.target.value })}
              data-testid="skill-version-note"
            />
          </Field>
        </div>
      </Dialog>

      {/* 发布确认 */}
      <Dialog
        open={publishTarget !== null}
        onClose={() => setPublishTarget(null)}
        title={publishTarget ? `发布 v${publishTarget.version}？` : '发布 Skill'}
        description="发布后，Agent 只读面会立即返回这个版本。"
        footer={
          <>
            <Button onClick={() => setPublishTarget(null)}>取消</Button>
            <Button
              variant="primary"
              loading={saving}
              data-testid="skill-publish-confirm"
              onClick={() => void submitPublish()}
            >
              确认发布
            </Button>
          </>
        }
      >
        {dialogError ? <ErrorState error={dialogError} compact className="mb-3" /> : null}
        {publishTarget ? (
          <p className="text-xs leading-5 text-fg-2">
            将发布：<span className="font-mono text-fg">{publishTarget.skill.slug}</span> · v
            {publishTarget.version} · {publishTarget.skill.title}
            {publishTarget.skill.published_version != null &&
            publishTarget.skill.published_version !== publishTarget.version ? (
              <span className="mt-1 block text-fg-3">
                当前已发布 v{publishTarget.skill.published_version}，确认后切换为 v{publishTarget.version}。
              </span>
            ) : null}
          </p>
        ) : null}
      </Dialog>

      {/* 废弃确认 */}
      <Dialog
        open={deprecateTarget !== null}
        onClose={() => setDeprecateTarget(null)}
        title="废弃这个 Skill？"
        description="废弃后 Agent 只读面不再返回它；行与全部版本仍保留，之后可再次发布恢复。"
        footer={
          <>
            <Button onClick={() => setDeprecateTarget(null)}>取消</Button>
            <Button
              variant="danger"
              loading={saving}
              data-testid="skill-deprecate-confirm"
              onClick={() => void submitDeprecate()}
            >
              确认废弃
            </Button>
          </>
        }
      >
        {dialogError ? <ErrorState error={dialogError} compact className="mb-3" /> : null}
        {deprecateTarget ? (
          <div className="flex flex-col gap-3">
            <p className="text-xs text-fg-2">
              将被废弃：<span className="font-mono text-fg">{deprecateTarget.slug}</span> · {deprecateTarget.title}
              {deprecateTarget.published_version != null ? `（已发布 v${deprecateTarget.published_version}）` : ''}
            </p>
            <Field label="废弃说明" hint="可空；建议写明替代指南，方便管理端查阅">
              <Input
                value={deprecateNote}
                onChange={(e) => setDeprecateNote(e.target.value)}
                data-testid="skill-deprecate-note"
              />
            </Field>
          </div>
        ) : null}
      </Dialog>
    </>
  )
}

function MetaFields({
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
            hint="稳定检索键；创建后不可改，Agent 按它取已发布正文"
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
        <Field
          label="Runner 版本范围"
          hint="可空 = 任意版本；如 >=1.0.0 <2.0.0（空格或逗号分隔即 AND，不支持 || / ^ / ~）"
          error={errors.runner_version_range}
        >
          <AutoGrowTextarea
            singleLine
            rows={1}
            value={draft.range}
            placeholder=">=1.0.0 <2.0.0"
            onChange={(e) => onChange({ ...draft, range: e.target.value })}
            data-testid="skill-range"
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

function VersionFields({
  draft,
  onChange,
  errors,
  contentTestId = 'skill-create-content',
  refsTestId = 'skill-create-refs',
}: {
  draft: VersionDraft
  onChange: (next: VersionDraft) => void
  errors: Record<string, string>
  contentTestId?: string
  refsTestId?: string
}) {
  return (
    <div className="flex flex-col gap-4">
      <Field label="正文（Markdown）" required error={errors.content} hint="原样保存；平台不解析正文语义，也不作为校验器">
        <AutoGrowTextarea
          rows={14}
          value={draft.content}
          onChange={(e) => onChange({ ...draft, content: e.target.value })}
          className="max-h-[60vh] font-mono text-xs leading-5"
          placeholder={'# 标题\n\n## 检查清单\n- …'}
          data-testid={contentTestId}
        />
      </Field>
      <Field
        label="关联对象"
        error={errors.refs}
        hint="每行一条：类型 | 引用 | 标签（标签可省略）。类型：deploy_yaml / runner / issue / profile / dataset / url；不校验引用是否存在"
      >
        <AutoGrowTextarea
          rows={3}
          value={draft.refsText}
          onChange={(e) => onChange({ ...draft, refsText: e.target.value })}
          className="font-mono text-xs leading-5"
          placeholder={'deploy_yaml | dye_… | 最小 Genet values\nrunner | genet-deploy | Runner 目录'}
          data-testid={refsTestId}
        />
      </Field>
    </div>
  )
}

/**
 * Skill 详情抽屉：元数据 + 版本选择 + 只读 Markdown + 写操作入口。
 * 抽屉状态在 URL（`?open=<skill_id>`），刷新 / 分享可复现。
 */
function SkillDrawer({
  skillId,
  refreshKey,
  blocked,
  onClose,
  onEdit,
  onAppend,
  onPublish,
  onDeprecate,
}: {
  skillId: string | null
  refreshKey: number
  blocked: string | null
  onClose: () => void
  onEdit: (skill: Skill) => void
  onAppend: (skill: Skill, base: SkillVersion | null) => void
  onPublish: (skill: Skill, version: number) => void
  onDeprecate: (skill: Skill) => void
}) {
  const detail = useAsync(
    () => (skillId ? api.getSkill(skillId) : Promise.resolve(null)),
    [skillId, refreshKey],
  )
  const [version, setVersion] = useState<number | null>(null)
  const [versionData, setVersionData] = useState<SkillVersion | null>(null)
  const [versionError, setVersionError] = useState<ApiErrorBody | null>(null)
  const [loadingVersion, setLoadingVersion] = useState(false)
  const requested = useRef<number | null>(null)
  const requestSeq = useRef(0)

  const versions = detail.data?.versions ?? []
  const skill = detail.data?.skill ?? null

  useEffect(() => {
    setVersion(null)
    setVersionData(null)
    setVersionError(null)
    requested.current = null
    requestSeq.current += 1
  }, [skillId])

  useEffect(() => {
    if (!skill) return
    if (version !== null) return
    if (skill.latest_version >= 1) setVersion(skill.latest_version)
  }, [skill, version])

  useEffect(() => {
    if (!skillId || version === null) return
    if (requested.current === version && refreshKey === 0) return
    requested.current = version
    setVersionData(null)
    setLoadingVersion(true)
    setVersionError(null)
    const token = ++requestSeq.current
    api
      .getSkillVersion(skillId, version)
      .then((v) => {
        if (token === requestSeq.current) setVersionData(v)
      })
      .catch((e: unknown) => {
        if (token === requestSeq.current) setVersionError(toApiError(e))
      })
      .finally(() => {
        if (token === requestSeq.current) setLoadingVersion(false)
      })
  }, [skillId, version, refreshKey])

  // 元数据刷新（如发布后）时，重新拉一次当前选中版本；避免 refreshKey 变化被上面的守卫跳过。
  useEffect(() => {
    if (!skillId || version === null || refreshKey === 0) return
    requested.current = null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey])

  const metaOfVersion = versions.find((v) => v.version === version) ?? null
  const current = versionData && versionData.version === version ? versionData : null
  const isPublishedVersion = skill?.status === 'published' && skill.published_version === version

  return (
    <Drawer
      open={skillId !== null}
      onClose={onClose}
      size="xl"
      title={skill ? skill.title : 'Skill'}
      description={
        skill
          ? `${skill.slug} · ${SKILL_KIND_LABEL[skill.kind]} · ${SKILL_STATUS_LABEL[skill.status]} · owner ${skill.owner}`
          : '加载中…'
      }
    >
      {detail.error ? <ErrorState error={detail.error} onRetry={detail.reload} /> : null}
      {detail.loading && !detail.data ? <TableSkeleton rows={3} cols={2} /> : null}
      {skill ? (
        <div className="flex flex-col gap-4" data-testid="skill-drawer">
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
              skill.latest_version > skill.published_version ? (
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
              {skill.runner_version_range ? (
                <span className="font-mono text-2xs text-fg-3">{skill.runner_version_range}</span>
              ) : null}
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

          <div className="flex flex-wrap items-center gap-2 border-t border-line-soft pt-3">
            <Button
              size="sm"
              variant="ghost"
              data-testid="skill-drawer-edit"
              disabled={Boolean(blocked)}
              title={blocked ?? '改元数据（正文请新增版本）'}
              onClick={() => onEdit(skill)}
            >
              编辑元数据
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-testid="skill-add-version"
              disabled={Boolean(blocked)}
              title={blocked ?? '基于当前选中版本追加一个新版本（不自动上线）'}
              onClick={() => onAppend(skill, current)}
            >
              新增版本
            </Button>
            {isPublishedVersion ? (
              <span className="text-2xs text-fg-3">当前查看的版本已发布</span>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                data-testid="skill-publish"
                disabled={Boolean(blocked) || version === null}
                title={blocked ?? '把这个版本发布给 Agent（立即生效）'}
                onClick={() => {
                  if (version !== null) onPublish(skill, version)
                }}
              >
                发布此版本
              </Button>
            )}
            {skill.status === 'published' ? (
              <Button
                size="sm"
                variant="ghost"
                data-testid="skill-deprecate"
                disabled={Boolean(blocked)}
                title={blocked ?? '废弃后 Agent 不再读到它；版本仍保留，可再次发布恢复'}
                onClick={() => onDeprecate(skill)}
              >
                废弃
              </Button>
            ) : null}
          </div>

          {versions.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <label className="text-xs text-fg-3" htmlFor="skill-version-select">
                版本
              </label>
              <Select
                id="skill-version-select"
                aria-label="选择 Skill 版本"
                data-testid="skill-version-picker"
                value={String(version ?? '')}
                onChange={(event) => setVersion(Number.parseInt(event.target.value, 10))}
                className="h-8 w-40 font-mono text-xs"
              >
                {versions.map((v) => (
                  <option key={v.version} value={String(v.version)}>
                    v{v.version}
                    {v.version === skill.published_version ? '（已发布）' : ''}
                  </option>
                ))}
              </Select>
              {metaOfVersion ? (
                <span className="text-2xs text-fg-3" data-testid="skill-version-meta">
                  {metaOfVersion.note ? `${metaOfVersion.note} · ` : ''}
                  {formatNumber(metaOfVersion.size_bytes)} B · sha256 {metaOfVersion.sha256.slice(0, 12)}… ·{' '}
                  {formatDateTime(metaOfVersion.created_at)} · {metaOfVersion.created_by}
                </span>
              ) : null}
            </div>
          ) : null}

          {current && current.refs.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <h3 className="text-xs font-medium text-fg-2">关联对象</h3>
              <ul className="flex flex-col gap-1">
                {current.refs.map((ref, index) => {
                  const label = ref.label || ref.ref
                  let link: { to: string; external?: boolean } | null = null
                  if (ref.kind === 'deploy_yaml') {
                    link = { to: `/deploy-yamls?open=${encodeURIComponent(ref.ref)}` }
                  } else if (ref.kind === 'runner') {
                    const runnerName = ref.ref.split('@')[0] ?? ref.ref
                    link = { to: `/runners?open=${encodeURIComponent(runnerName)}` }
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
                      {ref.label ? (
                        <span className="break-all font-mono text-2xs text-fg-3">{ref.ref}</span>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            </div>
          ) : null}

          {versionError ? <ErrorState error={versionError} compact /> : null}
          {loadingVersion && !current ? <TableSkeleton rows={6} cols={1} /> : null}
          {current && typeof current.content === 'string' ? (
            <div
              className="rounded-xl border border-line-soft bg-surface px-4 py-2"
              data-testid="skill-version-view"
              data-version={current.version}
            >
              <MarkdownView source={current.content} />
            </div>
          ) : null}
        </div>
      ) : null}
    </Drawer>
  )
}
