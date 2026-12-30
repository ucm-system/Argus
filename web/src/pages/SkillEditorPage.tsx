import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { ArrowLeft, FolderUp, PackagePlus, Upload } from 'lucide-react'
import { api, toApiError, writeBlockedReason } from '@/api'
import { getCurrentUser } from '@/api/client'
import type { ApiErrorBody, SkillKind, SkillRef } from '@/api/types'
import { useAsync } from '@/hooks/useAsync'
import { useIdentity } from '@/hooks/useIdentity'
import { PageHeader } from '@/components/app/PageHeader'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { TableSkeleton } from '@/components/ui/skeleton'
import { Banner, ErrorState } from '@/components/ui/states'
import { useToast } from '@/components/ui/toast'
import { libraryIssueSummary } from '@/components/app/library/LibraryWorkbench'
import {
  EMPTY_META,
  EMPTY_VERSION,
  SKILL_KINDS,
  SkillMetaFields,
  SkillVersionFields,
  metaFromSkill,
  metaIssues,
  newFileDraft,
  refsToText,
  splitList,
  versionIssues,
  type MetaDraft,
  type VersionDraft,
} from '@/pages/SkillLibraryPage'
import { splitSkillMarkdown } from '@/lib/skills'
import { importSkillFolderFiles, importSkillZip, type ImportedSkillPackage } from '@/lib/skill-zip'
import { MAX_SKILL_ZIP_BYTES } from '@/lib/zip'

/**
 * Skill 全页编辑器（D-100）：新建 / 从 ZIP 或文件夹导入 / 编辑 Skill。
 * - 顶部上传区：拖拽 ZIP 或点击选择 ZIP / 文件夹；读取后自动填充 slug / 摘要 / owner / kind（新建时）
 *   并替换 SKILL.md + 全部附加文件（编辑时只替换内容，不动基础信息）；
 * - 中段基础信息；下段 SKILL.md / 附加文件 / 关联对象 / 变更说明（复用 SkillLibraryPage 的字段组件）；
 * - 编辑已发布（locked）版本时：基础信息照常保存；内容 / 附件 / refs / note 有变化则自动追加为新的未发布草稿版本，
 *   不会改动已发布版本。最新未发布草稿则原地更新（版本号不变）。
 */

function clipUtf8(text: string, maxBytes: number): string {
  const encoder = new TextEncoder()
  if (encoder.encode(text).length <= maxBytes) return text
  let out = ''
  let used = 0
  for (const char of text) {
    const size = encoder.encode(char).length
    if (used + size > maxBytes) break
    out += char
    used += size
  }
  return out
}

function draftFromVersion(version: {
  content?: string
  refs?: SkillRef[]
  note?: string | null
  files?: Array<{ path: string; content?: string; encoding?: 'utf-8' | 'base64' }>
}): VersionDraft {
  return {
    content: version.content ?? '',
    refsText: refsToText(version.refs ?? []),
    note: version.note ?? '',
    files: (version.files ?? []).map((f) => newFileDraft(f.path, f.content ?? '', f.encoding ?? 'utf-8')),
  }
}

function filesSignature(draft: VersionDraft): string {
  return JSON.stringify(draft.files.map((f) => ({ path: f.path.trim(), content: f.content, encoding: f.encoding ?? 'utf-8' })))
}

export function SkillEditorPage() {
  const navigate = useNavigate()
  const toast = useToast()
  const { skillId } = useParams()
  const [params] = useSearchParams()
  const isEdit = Boolean(skillId)
  const draftMode = params.get('draft') === '1'
  const { auth } = useIdentity()
  const blocked = writeBlockedReason(auth)

  const loaded = useAsync(async () => {
    if (!skillId) return null
    const detail = await api.getSkill(skillId)
    const target = detail.versions.find((v) => v.version === detail.skill.latest_version) ?? detail.versions[detail.versions.length - 1]
    if (!target) throw new Error('Skill 还没有任何版本')
    const version = await api.getSkillVersion(skillId, target.version)
    return { skill: detail.skill, versions: detail.versions, version }
  }, [skillId])

  const [meta, setMeta] = useState<MetaDraft>(() => ({ ...EMPTY_META }))
  const [versionDraft, setVersionDraft] = useState<VersionDraft>(() => ({ ...EMPTY_VERSION, files: [] }))
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [saveError, setSaveError] = useState<ApiErrorBody | null>(null)
  const [saving, setSaving] = useState(false)
  const [initialized, setInitialized] = useState(false)
  const baseRef = useRef<{
    skill: NonNullable<typeof loaded.data>['skill']
    version: NonNullable<typeof loaded.data>['version']
    meta: MetaDraft
    draft: VersionDraft
  } | null>(null)

  const [uploadBusy, setUploadBusy] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [uploadStatus, setUploadStatus] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const zipInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!skillId) {
      setInitialized(true)
      return
    }
    const data = loaded.data
    if (!data) return
    const m = metaFromSkill(data.skill)
    const d = draftFromVersion(data.version)
    setMeta(m)
    setVersionDraft(d)
    baseRef.current = { skill: data.skill, version: data.version, meta: m, draft: d }
    setFieldErrors({})
    setSaveError(null)
    setUploadError(null)
    setUploadStatus(null)
    setInitialized(true)
  }, [loaded.data, skillId])

  const canEditInPlace = Boolean(
    isEdit && loaded.data && loaded.data.version.version === loaded.data.skill.latest_version && !loaded.data.version.locked,
  )
  const saveTestId = !isEdit ? 'skill-create-save' : draftMode ? 'skill-edit-version-save' : 'skill-edit-save'
  const saveLabel = !isEdit ? '保存草稿' : canEditInPlace ? '保存草稿版本' : '保存'

  const applyUploadedPackage = (pkg: ImportedSkillPackage) => {
    const { frontmatter } = splitSkillMarkdown(pkg.skillMd)
    let statusName = 'Skill'
    if (!isEdit) {
      if (!frontmatter) throw new Error('SKILL.md 缺少 YAML frontmatter（--- ... ---）')
      const name = typeof frontmatter['name'] === 'string' ? frontmatter['name'].trim() : ''
      if (!name) throw new Error('SKILL.md frontmatter 缺少必填字段 name')
      if (name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
        throw new Error('SKILL.md 的 name 不合法：必须是 1–64 位小写字母/数字，用单个连字符分隔，不能以连字符开头/结尾或连续连字符')
      }
      const description = typeof frontmatter['description'] === 'string' ? frontmatter['description'].trim() : ''
      if (!description) throw new Error('SKILL.md frontmatter 缺少必填字段 description')
      if ([...description].length > 1024) throw new Error('SKILL.md 的 description 超过 1024 个字符上限')
      const rawMeta =
        frontmatter['metadata'] && typeof frontmatter['metadata'] === 'object'
          ? (frontmatter['metadata'] as Record<string, unknown>)
          : {}
      const ownerMeta = typeof rawMeta['argus_owner'] === 'string' ? rawMeta['argus_owner'].trim() : ''
      const kindMeta = typeof rawMeta['argus_kind'] === 'string' ? rawMeta['argus_kind'].trim() : ''
      const kind = SKILL_KINDS.includes(kindMeta as SkillKind) ? (kindMeta as SkillKind) : 'runner'
      setMeta({
        slug: name,
        title: name,
        summary: clipUtf8(description, 500),
        kind,
        owner: ownerMeta || getCurrentUser(),
        runnersText: '',
        tagsText: '',
      })
      statusName = name
    } else if (typeof frontmatter?.['name'] === 'string') {
      statusName = frontmatter['name']
      setMeta((prev) => prev)
    }
    setVersionDraft((prev) => ({
      ...prev,
      content: pkg.skillMd,
      files: pkg.files.map((f) => newFileDraft(f.path, f.content, f.encoding)),
    }))
    setFieldErrors({})
    setSaveError(null)
    setUploadError(null)
    setUploadStatus(`已读取「${statusName}」：SKILL.md + ${pkg.files.length} 个附加文件`)
  }

  const handleZipFile = async (file: File) => {
    if (blocked) return
    setUploadBusy(true)
    setUploadError(null)
    setUploadStatus(null)
    try {
      if (file.size > MAX_SKILL_ZIP_BYTES) throw new Error('ZIP 文件超过 11 MiB 上传上限')
      applyUploadedPackage(await importSkillZip(await file.arrayBuffer()))
    } catch (e) {
      setUploadStatus(null)
      setUploadError(e instanceof Error ? e.message : '读取 ZIP 失败')
    } finally {
      setUploadBusy(false)
      if (zipInputRef.current) zipInputRef.current.value = ''
    }
  }

  const handleFolderFiles = async (fileList: FileList | null) => {
    if (blocked) return
    const files = Array.from(fileList ?? [])
    if (files.length === 0) return
    setUploadBusy(true)
    setUploadError(null)
    setUploadStatus(null)
    try {
      applyUploadedPackage(await importSkillFolderFiles(files))
    } catch (e) {
      setUploadStatus(null)
      setUploadError(e instanceof Error ? e.message : '读取文件夹失败')
    } finally {
      setUploadBusy(false)
      if (folderInputRef.current) folderInputRef.current.value = ''
    }
  }

  const save = async () => {
    const metaErrors = metaIssues(meta, !isEdit)
    const checked = versionIssues(versionDraft)
    const errors = { ...metaErrors, ...checked.errors }
    setFieldErrors(errors)
    setSaveError(null)
    if (Object.keys(errors).length > 0) return
    setSaving(true)
    try {
      if (!isEdit) {
        const created = await api.createSkill({
          slug: meta.slug.trim(),
          title: meta.title.trim(),
          summary: meta.summary.trim(),
          kind: meta.kind,
          owner: meta.owner.trim(),
          runners: splitList(meta.runnersText),
          tags: splitList(meta.tagsText),
          content: versionDraft.content,
          refs: checked.refs,
          files: checked.files,
          note: versionDraft.note.trim() ? versionDraft.note : null,
        })
        toast({ title: `已新建 Skill「${created.title}」`, description: '草稿 · 发布后 Agent 才能读到', tone: 'ok' })
        navigate('/skills')
        return
      }
      const base = baseRef.current
      if (!base) return
      const skillIdValue = base.skill.id
      const metaChanged =
        meta.title.trim() !== base.meta.title.trim() ||
        meta.summary.trim() !== base.meta.summary.trim() ||
        meta.kind !== base.meta.kind ||
        meta.owner.trim() !== base.meta.owner.trim() ||
        splitList(meta.runnersText).join(',') !== splitList(base.meta.runnersText).join(',') ||
        splitList(meta.tagsText).join(',') !== splitList(base.meta.tagsText).join(',')
      const versionChanged =
        versionDraft.content !== base.draft.content ||
        versionDraft.refsText !== base.draft.refsText ||
        versionDraft.note.trim() !== base.draft.note.trim() ||
        filesSignature(versionDraft) !== filesSignature(base.draft)
      let openedVersion = base.version.version
      if (metaChanged) {
        await api.updateSkill(skillIdValue, {
          title: meta.title.trim(),
          summary: meta.summary.trim(),
          kind: meta.kind,
          owner: meta.owner.trim(),
          runners: splitList(meta.runnersText),
          tags: splitList(meta.tagsText),
        })
      }
      if (canEditInPlace) {
        if (versionChanged) {
          await api.updateSkillVersion(skillIdValue, base.version.version, {
            content: versionDraft.content,
            refs: checked.refs,
            files: checked.files,
            note: versionDraft.note.trim() ? versionDraft.note : null,
          })
          toast({
            title: `已保存草稿版本 v${base.version.version}`,
            description: 'SKILL.md / 附加文件 / 关联对象已更新；版本号不变',
            tone: 'ok',
          })
        } else if (metaChanged) {
          toast({ title: '已保存 Skill', description: '基础信息已更新', tone: 'ok' })
        }
      } else if (versionChanged) {
        const createdVersion = await api.createSkillVersion(skillIdValue, {
          content: versionDraft.content,
          refs: checked.refs,
          files: checked.files,
          note: versionDraft.note.trim() ? versionDraft.note : null,
        })
        openedVersion = createdVersion.version
        toast({
          title: `已保存为新的草稿版本 v${createdVersion.version}`,
          description: '未发布候选；发布后 Agent 才会读到新版本',
          tone: 'ok',
        })
      } else if (metaChanged) {
        toast({ title: '已保存 Skill', description: '基础信息已更新；已发布内容未被修改', tone: 'ok' })
      } else {
        toast({ title: '没有检测到修改', tone: 'muted' })
      }
      navigate(`/skills?open=${encodeURIComponent(skillIdValue)}&version=${openedVersion}`)
    } catch (e) {
      setSaveError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const title = !isEdit ? '新建 Skill' : draftMode ? '编辑草稿版本' : '编辑 Skill'
  const description =
    !isEdit
      ? '上传标准 Agent Skills ZIP / 文件夹快速导入，或直接手动填写。保存后为草稿，发布后 Agent 才能读到。'
      : canEditInPlace
        ? `当前最新版本 v${loaded.data?.version.version ?? ''} 尚未发布：保存会原地更新该草稿版本（版本号不变）。`
        : '最新版本已发布并永久锁定：基础信息可正常修改；SKILL.md / 附件 / 关联对象有变化时会保存为新的未发布草稿版本，不影响已发布版本。'
  const issueSummary = libraryIssueSummary(saveError)

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 pb-6">
      <div>
        <Button variant="ghost" size="sm" data-testid="skill-editor-back" onClick={() => navigate('/skills')}>
          <ArrowLeft className="size-3.5" aria-hidden />
          返回 Skill 库
        </Button>
      </div>
      <PageHeader title={title} description={description} />

      {isEdit && loaded.error ? (
        <ErrorState error={loaded.error} onRetry={loaded.reload} />
      ) : isEdit && !initialized ? (
        <Card>
          <TableSkeleton rows={6} cols={2} />
        </Card>
      ) : (
        <>
          {blocked ? <Banner tone="warn" title="当前账号只读，不能保存修改" /> : null}
          {saveError ? (
            <div className="rounded-xl border border-danger/30 bg-danger-weak px-3.5 py-2.5">
              <ErrorState error={saveError} compact />
              {issueSummary ? (
                <p role="alert" className="mt-1 text-xs leading-5 text-danger-text">
                  {issueSummary}
                </p>
              ) : null}
            </div>
          ) : null}

          <Card>
            <div
              className={`transition-colors ${
                isEdit
                  ? `flex flex-wrap items-center gap-3 rounded-xl border border-dashed px-5 py-3.5 ${
                      dragOver ? 'border-primary bg-primary-weak' : 'border-line bg-surface-2/40'
                    }`
                  : `flex flex-col items-center gap-2 rounded-xl border border-dashed px-5 py-6 text-center ${
                      dragOver ? 'border-primary bg-primary-weak' : 'border-line-strong bg-surface-2/40'
                    }`
              }`}
              data-testid="skill-editor-dropzone"
              onDragOver={(event) => {
                event.preventDefault()
                setDragOver(true)
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(event) => {
                event.preventDefault()
                setDragOver(false)
                const files = Array.from(event.dataTransfer.files)
                if (files.length === 1 && files[0] && /\.zip$/i.test(files[0].name)) {
                  void handleZipFile(files[0])
                } else if (files.length > 0) {
                  setUploadError('请拖拽单个 .zip 包，或点击下方按钮选择 ZIP / 文件夹')
                }
              }}
            >
              <input
                ref={zipInputRef}
                type="file"
                accept=".zip,application/zip"
                className="sr-only"
                aria-label="选择 Skill ZIP 文件"
                data-testid="skill-editor-zip-input"
                disabled={Boolean(blocked) || uploadBusy}
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  if (file) void handleZipFile(file)
                }}
              />
              <input
                ref={(node) => {
                  folderInputRef.current = node
                  if (node) node.setAttribute('webkitdirectory', '')
                }}
                type="file"
                multiple
                className="sr-only"
                aria-label="选择 Skill 文件夹"
                data-testid="skill-editor-folder-input"
                disabled={Boolean(blocked) || uploadBusy}
                onChange={(event) => void handleFolderFiles(event.target.files)}
              />

              {isEdit ? (
                <>
                  <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-line bg-popover text-fg-2 shadow-xs">
                    <Upload className="size-4" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-fg">从本地 ZIP / 文件夹覆盖导入内容</p>
                    <p className="text-2xs text-fg-3">拖拽 .zip 到此处或选择本地包；仅替换 SKILL.md 与附加文件，保留上方基本信息。</p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      loading={uploadBusy}
                      disabled={Boolean(blocked)}
                      icon={<PackagePlus className="size-3.5" aria-hidden />}
                      data-testid="skill-editor-pick-zip"
                      onClick={() => zipInputRef.current?.click()}
                    >
                      选择 ZIP 文件
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={Boolean(blocked) || uploadBusy}
                      icon={<FolderUp className="size-3.5" aria-hidden />}
                      data-testid="skill-editor-pick-folder"
                      onClick={() => folderInputRef.current?.click()}
                    >
                      选择文件夹
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <span className="flex size-10 items-center justify-center rounded-xl border border-line bg-popover text-fg-2 shadow-xs">
                    <Upload className="size-4" aria-hidden />
                  </span>
                  <p className="text-sm font-medium text-fg">拖拽 Skill ZIP 包到此处快速导入</p>
                  <p className="text-2xs leading-5 text-fg-3">
                    包内需包含 SKILL.md，自动解析元数据、正文与全部附件（上限 10 MiB）
                  </p>
                  <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      loading={uploadBusy}
                      disabled={Boolean(blocked)}
                      icon={<PackagePlus className="size-3.5" aria-hidden />}
                      data-testid="skill-editor-pick-zip"
                      onClick={() => zipInputRef.current?.click()}
                    >
                      选择 ZIP 文件
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={Boolean(blocked) || uploadBusy}
                      icon={<FolderUp className="size-3.5" aria-hidden />}
                      data-testid="skill-editor-pick-folder"
                      onClick={() => folderInputRef.current?.click()}
                    >
                      选择文件夹
                    </Button>
                  </div>
                </>
              )}

              {uploadStatus ? (
                <p
                  className={`${isEdit ? 'w-full' : 'mt-1'} text-xs font-medium text-success-text`}
                  data-testid="skill-editor-upload-status"
                >
                  {uploadStatus}
                </p>
              ) : null}
              {uploadError ? (
                <p
                  role="alert"
                  className={`${isEdit ? 'w-full' : 'mt-1'} text-xs text-danger-text`}
                  data-testid="skill-editor-upload-error"
                >
                  {uploadError}
                </p>
              ) : null}
            </div>
          </Card>

          <Card>
            <div className="border-b border-line-soft px-5 py-3">
              <h2 className="text-sm font-semibold text-fg">基本信息</h2>
            </div>
            <div className="p-5">
              <SkillMetaFields draft={meta} onChange={setMeta} errors={fieldErrors} showSlug={!isEdit} />
            </div>
          </Card>

          {isEdit && !canEditInPlace ? (
            <Banner tone="info" title={`最新版本 v${loaded.data?.version.version ?? ''} 已发布并锁定`}>
              修改 SKILL.md、附件、关联对象或变更说明后保存，将自动追加为<strong>新的未发布草稿版本</strong>，不影响已发布版本；如只改基本信息，保持下方内容不变即可。
            </Banner>
          ) : null}

          <Card>
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line-soft px-5 py-3">
              <h2 className="text-sm font-semibold text-fg">Skill 内容</h2>
            </div>
            <div className="p-5">
              <SkillVersionFields
                mode={isEdit ? 'append' : 'create'}
                draft={versionDraft}
                onChange={setVersionDraft}
                errors={fieldErrors}
              />
            </div>
          </Card>

          <div
            data-argus-glass="overlay"
            className="sticky bottom-3 z-10 flex flex-wrap items-center justify-end gap-2 rounded-xl border border-line bg-popover/95 px-5 py-3 shadow-overlay backdrop-blur"
          >
            <Button
              variant="ghost"
              data-testid="skill-editor-cancel"
              onClick={() => navigate('/skills')}
            >
              取消
            </Button>
            <Button
              variant="primary"
              loading={saving}
              disabled={Boolean(blocked) || uploadBusy}
              data-testid={saveTestId}
              onClick={() => void save()}
            >
              {saveLabel}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
