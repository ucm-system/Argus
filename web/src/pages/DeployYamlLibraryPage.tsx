import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ChevronRight, Search } from 'lucide-react'
import { parse as parseYaml } from 'yaml'
import { api, toApiError, writeBlockedReason } from '@/api'
import type { ApiErrorBody, DeployYamlEntry, DeployYamlVersion } from '@/api/types'
import { RelatedSkills } from '@/components/app/RelatedSkills'
import { useIdentity } from '@/hooks/useIdentity'
import { useAsync } from '@/hooks/useAsync'
import { PageHeader } from '@/components/app/PageHeader'
import { Badge, Tag } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog } from '@/components/ui/dialog'
import { Drawer } from '@/components/ui/drawer'
import { AutoGrowTextarea, Field, Input } from '@/components/ui/input'
import { Segmented } from '@/components/ui/segmented'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState } from '@/components/ui/states'
import { Table, TBody, TD, TH, THead, TR, TableWrap } from '@/components/ui/table'
import { useToast } from '@/components/ui/toast'
import { YamlEditor, type YamlEditorError } from '@/components/ui/yaml-editor'
import { formatDateTime, formatNumber } from '@/lib/utils'

/**
 * 部署 YAML 库（D-89 / 07 §5.8）。
 *
 * 一条条目 = 序号 / 模型 / 框架 / UCM / 机型 + **多版本** yaml：
 *  - 版本追加式不可变（只能「新增版本」，历史版本永远可按版本号取回）；
 *  - 条目删除 = 归档（软删，行与全部版本保留）；
 *  - 读 viewer+、写 operator+：写按钮对 viewer 置灰 + title 提示（权威判定仍是服务端 403）；
 *  - 「用此 YAML 提交 Task」跳 `/submit?deploy_yaml_entry=…&deploy_yaml_version=…` 预填 deploy.input。
 */

interface MetaDraft {
  model: string
  framework: string
  ucm: string
  machine_type: string
}

const EMPTY_META: MetaDraft = { model: '', framework: '', ucm: '', machine_type: '' }

/** 元数据字段的中文标签 + 原始键名（检索与契约里用的仍是键名，标签让人一眼看懂该填什么）。 */
const META_FIELDS: Array<{ key: keyof MetaDraft; label: string; placeholder: string }> = [
  { key: 'model', label: '模型', placeholder: '如 GLM5.3' },
  { key: 'framework', label: '框架', placeholder: '如 vllm-ascend' },
  { key: 'ucm', label: 'UCM', placeholder: '如 v0.20.0' },
  { key: 'machine_type', label: '机型', placeholder: '如 A2 双机混部' },
]

/** yaml 语法校验（与提交页同一口径：只保证能解析，语义归 Runner）。 */
function checkYaml(text: string): { error: string | null; pos: YamlEditorError | null } {
  if (!text.trim()) return { error: 'yaml 不能为空', pos: null }
  try {
    parseYaml(text)
    return { error: null, pos: null }
  } catch (e) {
    const first = (e as { linePos?: Array<{ line: number; col: number }> }).linePos?.[0]
    return {
      error: `YAML 语法错误：${(e as Error).message}`,
      pos: first ? { line: first.line, col: first.col } : { line: 1, col: 1 },
    }
  }
}

function metaIssues(meta: MetaDraft): Partial<Record<keyof MetaDraft, string>> {
  const out: Partial<Record<keyof MetaDraft, string>> = {}
  for (const key of ['model', 'framework', 'ucm', 'machine_type'] as const) {
    if (!meta[key].trim()) out[key] = '必填'
  }
  return out
}

export function DeployYamlLibraryPage() {
  const navigate = useNavigate()
  const toast = useToast()
  const { auth } = useIdentity()
  /** viewer 只读：写按钮置灰 + title（不靠后端 403 兜底） */
  const blocked = writeBlockedReason(auth)

  const [params, setParams] = useSearchParams()
  const openId = params.get('open')
  const setOpenId = (id: string | null) => {
    const next = new URLSearchParams(params)
    if (id) next.set('open', id)
    else next.delete('open')
    setParams(next, { replace: true })
  }

  const [query, setQuery] = useState('')
  const entries = useAsync(() => api.listDeployYamls(), [])
  /** 写操作后同时刷新抽屉详情（发布 / 追加版本不刷新列表就看不到最新状态）。 */
  const [refreshKey, setRefreshKey] = useState(0)
  const reload = () => {
    entries.reload()
    setRefreshKey((n) => n + 1)
  }
  const list: DeployYamlEntry[] = entries.data ?? []
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return list
    return list.filter((entry) =>
      `${entry.model} ${entry.framework} ${entry.ucm} ${entry.machine_type}`.toLowerCase().includes(needle),
    )
  }, [list, query])

  /* ---- 写操作弹窗状态 ---- */
  const [createOpen, setCreateOpen] = useState(false)
  const [createMeta, setCreateMeta] = useState<MetaDraft>(EMPTY_META)
  const [createYaml, setCreateYaml] = useState('')
  const [createNote, setCreateNote] = useState('')

  const [editing, setEditing] = useState<DeployYamlEntry | null>(null)
  const [editMeta, setEditMeta] = useState<MetaDraft>(EMPTY_META)

  const [versionTarget, setVersionTarget] = useState<DeployYamlEntry | null>(null)
  const [versionYaml, setVersionYaml] = useState('')
  const [versionNote, setVersionNote] = useState('')

  const [archiveTarget, setArchiveTarget] = useState<DeployYamlEntry | null>(null)
  const [publishTarget, setPublishTarget] = useState<{ entry: DeployYamlEntry; version: number } | null>(null)

  const [saving, setSaving] = useState(false)
  const [dialogError, setDialogError] = useState<ApiErrorBody | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [yamlError, setYamlError] = useState<{ error: string | null; pos: YamlEditorError | null }>({
    error: null,
    pos: null,
  })

  const resetDialog = () => {
    setDialogError(null)
    setFieldErrors({})
    setYamlError({ error: null, pos: null })
    setSaving(false)
  }

  const submitCreate = async () => {
    const issues = metaIssues(createMeta)
    const yamlCheck = checkYaml(createYaml)
    setFieldErrors(issues)
    setYamlError(yamlCheck)
    if (Object.keys(issues).length > 0 || yamlCheck.error) return
    setSaving(true)
    setDialogError(null)
    try {
      const created = await api.createDeployYaml({
        ...createMeta,
        yaml: createYaml,
        note: createNote.trim() ? createNote : null,
      })
      toast({ title: `已新建条目 #${created.seq}`, description: `${created.model} · v1（未发布）`, tone: 'ok' })
      setCreateOpen(false)
      setCreateMeta(EMPTY_META)
      setCreateYaml('')
      setCreateNote('')
      reload()
    } catch (e) {
      setDialogError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const submitEdit = async () => {
    if (!editing) return
    const issues = metaIssues(editMeta)
    setFieldErrors(issues)
    if (Object.keys(issues).length > 0) return
    setSaving(true)
    setDialogError(null)
    try {
      await api.updateDeployYaml(editing.id, editMeta)
      toast({ title: '已保存元数据', tone: 'ok' })
      setEditing(null)
      reload()
    } catch (e) {
      setDialogError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const submitVersion = async () => {
    if (!versionTarget) return
    const yamlCheck = checkYaml(versionYaml)
    setYamlError(yamlCheck)
    if (yamlCheck.error) return
    setSaving(true)
    setDialogError(null)
    try {
      const created = await api.createDeployYamlVersion(versionTarget.id, {
        yaml: versionYaml,
        note: versionNote.trim() ? versionNote : null,
      })
      toast({
        title: `已追加 v${created.version}`,
        description: '未发布候选；发布后 Agent 与提交页才会读取它',
        tone: 'ok',
      })
      setVersionTarget(null)
      setVersionYaml('')
      setVersionNote('')
      reload()
    } catch (e) {
      setDialogError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const submitArchive = async () => {
    if (!archiveTarget) return
    setSaving(true)
    setDialogError(null)
    try {
      await api.archiveDeployYaml(archiveTarget.id)
      toast({ title: `已归档 #${archiveTarget.seq}`, description: '行与全部版本仍保留在库里', tone: 'ok' })
      if (openId === archiveTarget.id) setOpenId(null)
      setArchiveTarget(null)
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
      const updated = await api.publishDeployYaml(publishTarget.entry.id, { version: publishTarget.version })
      toast({
        title: `已发布 v${publishTarget.version}`,
        description: `${updated.model} · Agent 与提交页会读取这一版`,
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

  const openEdit = (entry: DeployYamlEntry) => {
    resetDialog()
    setEditMeta({
      model: entry.model,
      framework: entry.framework,
      ucm: entry.ucm,
      machine_type: entry.machine_type,
    })
    setEditing(entry)
  }

  const openVersion = (entry: DeployYamlEntry) => {
    resetDialog()
    setVersionYaml('')
    setVersionNote('')
    setVersionTarget(entry)
  }

  return (
    <>
      <PageHeader
        title="部署 YAML 库"
        description={
          query.trim()
            ? `${rows.length} 个匹配 · 共 ${list.length} 条条目`
            : `${list.length} 条条目`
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
              aria-label="搜索部署 YAML 条目"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索模型 / 框架 / UCM / 机型"
              className="h-9 w-full pl-8"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
            {/* 禁用时 title 读不到：把原因显示出来 */}
            {blocked ? <span className="text-2xs text-fg-3">{blocked}</span> : null}
            <Button
              variant="primary"
              data-testid="deploy-yaml-create"
              disabled={Boolean(blocked)}
              title={blocked ?? '新建条目（含首版 yaml）'}
              onClick={() => {
                resetDialog()
                setCreateMeta(EMPTY_META)
                setCreateYaml('')
                setCreateNote('')
                setCreateOpen(true)
              }}
            >
              新建条目
            </Button>
          </div>
        </div>
        {entries.error ? (
          <div className="p-4">
            <ErrorState error={entries.error} onRetry={entries.reload} />
          </div>
        ) : null}
        {entries.loading && list.length === 0 ? (
          <TableSkeleton rows={4} cols={7} />
        ) : rows.length === 0 ? (
          entries.error && !entries.data ? null : (
            <EmptyState
              title={query ? `没有匹配「${query}」的条目` : '库里还没有条目'}
              description="新增一份已跑通的部署 YAML；之后每次修改都会追加新版本。"
            />
          )
        ) : (
          <TableWrap>
            <Table className="min-w-[48rem]">
              <THead>
                <TR className="hover:bg-transparent">
                  <TH>序号</TH>
                  <TH>模型</TH>
                  <TH>框架</TH>
                  <TH>UCM</TH>
                  <TH>机型</TH>
                  <TH>部署 yaml</TH>
                  <TH className="text-right">操作</TH>
                </TR>
              </THead>
              <TBody>
                {rows.map((entry) => (
                  <TR
                    key={entry.id}
                    className="cursor-pointer"
                    data-testid="deploy-yaml-row"
                    onClick={(event) => {
                      const target = event.target as HTMLElement | null
                      if (target?.closest('button, a, input, label')) return
                      setOpenId(entry.id)
                    }}
                  >
                    <TD className="font-mono text-xs tabular-nums text-fg-3">{entry.seq}</TD>
                    <TD>
                      <button
                        type="button"
                        onClick={() => setOpenId(entry.id)}
                        aria-label={`查看 ${entry.model} 的部署 yaml`}
                        className="group flex min-h-8 w-full items-center rounded-md text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                      >
                        <span className="text-sm font-medium text-fg group-hover:text-primary-text group-hover:underline">
                          {entry.model}
                        </span>
                      </button>
                    </TD>
                    <TD className="text-xs text-fg-2">{entry.framework}</TD>
                    <TD className="font-mono text-xs text-fg-2">{entry.ucm}</TD>
                    <TD className="text-xs text-fg-2">{entry.machine_type}</TD>
                    <TD>
                      <Tag mono data-testid="deploy-yaml-version" className="text-fg-2">
                        v{entry.latest_version}
                      </Tag>
                      {entry.published_version != null ? (
                        <span className="ml-2 text-2xs text-fg-3" data-testid="deploy-yaml-published-version">
                          已发布 v{entry.published_version}
                        </span>
                      ) : (
                        <Badge tone="warn" className="ml-2" data-testid="deploy-yaml-unpublished">
                          未发布
                        </Badge>
                      )}
                      {entry.published_version != null && entry.latest_version > entry.published_version ? (
                        <span className="ml-2 text-2xs text-fg-3">有未发布候选</span>
                      ) : null}
                      {entry.version_count > 1 ? (
                        <span className="ml-2 text-2xs text-fg-3">共 {entry.version_count} 版</span>
                      ) : null}
                    </TD>
                    <TD className="text-right">
                      <div className="inline-flex items-center gap-0.5 whitespace-nowrap">
                        <Button
                          size="sm"
                          variant="ghost"
                          data-testid={`deploy-yaml-add-version-${entry.seq}`}
                          disabled={Boolean(blocked)}
                          title={blocked ?? '追加一个不可变的新版本'}
                          onClick={() => openVersion(entry)}
                        >
                          新增版本
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          data-testid={`deploy-yaml-edit-${entry.seq}`}
                          disabled={Boolean(blocked)}
                          title={blocked ?? '改元数据（yaml 不可改）'}
                          onClick={() => openEdit(entry)}
                        >
                          编辑
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          data-testid={`deploy-yaml-archive-${entry.seq}`}
                          disabled={Boolean(blocked)}
                          title={blocked ?? '归档（软删，行与版本保留）'}
                          onClick={() => {
                            resetDialog()
                            setArchiveTarget(entry)
                          }}
                        >
                          归档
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

      {/* key 随条目换：useAsync 换 deps 时会保留上一条的 data，直接改 URL 的 ?open=A→B
          会拿 A 的 latest_version 去请求 B 的版本（404 且不再重选）——换 key 强制重挂。 */}
      <DeployYamlDrawer
        key={openId ?? 'closed'}
        entryId={openId}
        refreshKey={refreshKey}
        blocked={blocked}
        onClose={() => setOpenId(null)}
        onPublish={(entry, version) => {
          resetDialog()
          setPublishTarget({ entry, version })
        }}
        onSubmitTask={(entryId, version) =>
          navigate(`/submit?deploy_yaml_entry=${encodeURIComponent(entryId)}&deploy_yaml_version=${version}`)
        }
      />

      {/* 新建条目（必须带首版 yaml） */}
      <Dialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="新建部署 YAML 条目"
        description="元数据用于检索；YAML 保存后只能追加新版本。"
        size="lg"
        initialFocus="field"
        footer={
          <>
            <Button onClick={() => setCreateOpen(false)}>取消</Button>
            <Button variant="primary" loading={saving} data-testid="deploy-yaml-create-save" onClick={() => void submitCreate()}>
              保存
            </Button>
          </>
        }
      >
        {dialogError ? <ErrorState error={dialogError} compact className="mb-3" /> : null}
        <div className="grid gap-4 sm:grid-cols-2">
          {META_FIELDS.map((field) => (
            <Field
              key={field.key}
              label={
                <span className="inline-flex items-baseline gap-1.5">
                  {field.label}
                  <code className="font-mono text-2xs font-normal text-fg-3">{field.key}</code>
                </span>
              }
              required
              error={fieldErrors[field.key]}
            >
              <AutoGrowTextarea
                singleLine
                rows={1}
                value={createMeta[field.key]}
                placeholder={field.placeholder}
                onChange={(e) => setCreateMeta({ ...createMeta, [field.key]: e.target.value })}
                data-testid={`deploy-yaml-create-${field.key}`}
              />
            </Field>
          ))}
        </div>
        <div className="mt-4">
          <Field label="版本备注" hint="可空；只增不改的版本历史里，方便认出这一版">
            <AutoGrowTextarea
              singleLine
              rows={1}
              value={createNote}
              onChange={(e) => setCreateNote(e.target.value)}
              data-testid="deploy-yaml-create-note"
            />
          </Field>
        </div>
        <div className="mt-4">
          <YamlEditor
            value={createYaml}
            onChange={setCreateYaml}
            aria-label="首版部署 yaml"
            title="values.yaml（v1）"
            rows={12}
            error={yamlError.pos}
            hint="只做语法校验；语义由 runner 与 Genet 判定"
            testId="deploy-yaml-create-yaml"
          />
          {yamlError.error ? (
            <p role="alert" className="mt-1 text-2xs text-danger-text">
              {yamlError.error}
            </p>
          ) : null}
        </div>
      </Dialog>

      {/* 改元数据 */}
      <Dialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={editing ? `编辑元数据：#${editing.seq}` : '编辑元数据'}
        description="只改元数据；要换 YAML 请新增版本。"
        initialFocus="field"
        footer={
          <>
            <Button onClick={() => setEditing(null)}>取消</Button>
            <Button variant="primary" loading={saving} data-testid="deploy-yaml-edit-save" onClick={() => void submitEdit()}>
              保存
            </Button>
          </>
        }
      >
        {dialogError ? <ErrorState error={dialogError} compact className="mb-3" /> : null}
        <div className="grid gap-4 sm:grid-cols-2">
          {META_FIELDS.map((field) => (
            <Field
              key={field.key}
              label={
                <span className="inline-flex items-baseline gap-1.5">
                  {field.label}
                  <code className="font-mono text-2xs font-normal text-fg-3">{field.key}</code>
                </span>
              }
              required
              error={fieldErrors[field.key]}
            >
              <AutoGrowTextarea
                singleLine
                rows={1}
                value={editMeta[field.key]}
                placeholder={field.placeholder}
                onChange={(e) => setEditMeta({ ...editMeta, [field.key]: e.target.value })}
                data-testid={`deploy-yaml-edit-${field.key}`}
              />
            </Field>
          ))}
        </div>
      </Dialog>

      {/* 追加版本 */}
      <Dialog
        open={versionTarget !== null}
        onClose={() => setVersionTarget(null)}
        title={versionTarget ? `新增版本：#${versionTarget.seq} ${versionTarget.model}` : '新增版本'}
        description="版本不可修改；历史版本会一直保留。"
        size="lg"
        initialFocus="field"
        footer={
          <>
            <Button onClick={() => setVersionTarget(null)}>取消</Button>
            <Button variant="primary" loading={saving} data-testid="deploy-yaml-version-save" onClick={() => void submitVersion()}>
              追加版本
            </Button>
          </>
        }
      >
        {dialogError ? <ErrorState error={dialogError} compact className="mb-3" /> : null}
        <Field label="版本备注" hint="这一版改了什么（可空）">
          <AutoGrowTextarea
            singleLine
            rows={1}
            value={versionNote}
            onChange={(e) => setVersionNote(e.target.value)}
            data-testid="deploy-yaml-version-note"
          />
        </Field>
        <div className="mt-4">
          <YamlEditor
            value={versionYaml}
            onChange={setVersionYaml}
            aria-label="新版部署 yaml"
            title="values.yaml（新版本）"
            rows={12}
            error={yamlError.pos}
            hint="只做语法校验；语义由 runner 与 Genet 判定"
            testId="deploy-yaml-version-yaml"
          />
          {yamlError.error ? (
            <p role="alert" className="mt-1 text-2xs text-danger-text">
              {yamlError.error}
            </p>
          ) : null}
        </div>
      </Dialog>

      {/* 归档确认 */}
      <Dialog
        open={archiveTarget !== null}
        onClose={() => setArchiveTarget(null)}
        title="归档这个条目？"
        description="归档后列表不再显示它；记录仍保留（不可恢复）。"
        footer={
          <>
            <Button onClick={() => setArchiveTarget(null)}>取消</Button>
            <Button
              variant="danger"
              loading={saving}
              data-testid="deploy-yaml-archive-confirm"
              onClick={() => void submitArchive()}
            >
              确认归档
            </Button>
          </>
        }
      >
        {dialogError ? <ErrorState error={dialogError} compact className="mb-3" /> : null}
        {archiveTarget ? (
          <p className="text-xs text-fg-2">
            将被归档：<span className="font-mono text-fg">#{archiveTarget.seq}</span> · {archiveTarget.model} ·{' '}
            {archiveTarget.framework} · {archiveTarget.ucm} · {archiveTarget.machine_type}（共 {archiveTarget.version_count} 版）
          </p>
        ) : null}
      </Dialog>

      {/* 发布确认（D-92：追加版本不会自动上线，显式发布后才对 Agent / 提交页生效） */}
      <Dialog
        open={publishTarget !== null}
        onClose={() => setPublishTarget(null)}
        title={publishTarget ? `发布 v${publishTarget.version}？` : '发布部署 YAML 版本'}
        description="发布后，Agent 与提交页会默认读取这个版本；版本内容本身不变。"
        footer={
          <>
            <Button onClick={() => setPublishTarget(null)}>取消</Button>
            <Button
              variant="primary"
              loading={saving}
              data-testid="deploy-yaml-publish-confirm"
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
            将发布：<span className="font-mono text-fg">#{publishTarget.entry.seq}</span> ·{' '}
            {publishTarget.entry.model} · v{publishTarget.version}
            {publishTarget.entry.published_version != null &&
            publishTarget.entry.published_version !== publishTarget.version ? (
              <span className="mt-1 block text-fg-3">
                当前已发布 v{publishTarget.entry.published_version}，确认后切换为 v{publishTarget.version}。
              </span>
            ) : null}
          </p>
        ) : null}
      </Dialog>
    </>
  )
}

/**
 * 条目详情抽屉：版本选择 + 只读 yaml + 「用此 YAML 提交 Task」。
 * 抽屉状态在 URL（`?open=<entry_id>`），刷新 / 分享可复现。
 */
function DeployYamlDrawer({
  entryId,
  refreshKey,
  blocked,
  onClose,
  onPublish,
  onSubmitTask,
}: {
  entryId: string | null
  refreshKey: number
  blocked: string | null
  onClose: () => void
  onPublish: (entry: DeployYamlEntry, version: number) => void
  onSubmitTask: (entryId: string, version: number) => void
}) {
  const detail = useAsync(() => (entryId ? api.getDeployYaml(entryId) : Promise.resolve(null)), [entryId, refreshKey])
  const [version, setVersion] = useState<number | null>(null)
  const [versionData, setVersionData] = useState<DeployYamlVersion | null>(null)
  const [versionError, setVersionError] = useState<ApiErrorBody | null>(null)
  const [loadingVersion, setLoadingVersion] = useState(false)
  const requested = useRef<number | null>(null)
  /** 请求序号：只认最后一次版本请求的响应（防乱序）。 */
  const requestSeq = useRef(0)

  const versions = detail.data?.versions ?? []
  const entry = detail.data?.entry ?? null

  // 目录到达后默认看已发布版本（没有已发布则看最新候选）；条目换了就重新选。
  useEffect(() => {
    setVersion(null)
    setVersionData(null)
    setVersionError(null)
    requested.current = null
    requestSeq.current += 1 // 让上一个条目还在飞的响应作废
  }, [entryId])

  useEffect(() => {
    if (!entry) return
    if (version !== null) return
    const initial = entry.published_version ?? entry.latest_version
    if (initial >= 1) setVersion(initial)
  }, [entry, version])

  useEffect(() => {
    if (!entryId || version === null) return
    if (requested.current === version) return
    requested.current = version
    // 换版本就把旧原文清掉：否则切版本期间会显示**上一个版本**的 yaml（标题却写着新版本号）。
    setVersionData(null)
    setLoadingVersion(true)
    setVersionError(null)
    const token = ++requestSeq.current
    api
      .getDeployYamlVersion(entryId, version)
      .then((v) => {
        // 连点 v1 → v2 → v1 时响应可能乱序：只认最后一次请求。
        if (token === requestSeq.current) setVersionData(v)
      })
      .catch((e: unknown) => {
        if (token === requestSeq.current) setVersionError(toApiError(e))
      })
      .finally(() => {
        if (token === requestSeq.current) setLoadingVersion(false)
      })
  }, [entryId, version])

  const versionOptions = useMemo(
    () =>
      versions.map((v) => ({
        value: String(v.version),
        label: v.version === entry?.published_version ? `v${v.version} · 已发布` : `v${v.version}`,
      })),
    [versions, entry?.published_version],
  )
  const currentMeta = versions.find((v) => v.version === version) ?? null
  const isPublishedVersion = entry?.published_version === version && version !== null

  return (
    <Drawer
      open={entryId !== null}
      onClose={onClose}
      size="xl"
      title={entry ? `#${entry.seq} · ${entry.model}` : '部署 YAML 条目'}
      description={
        entry
          ? `${entry.framework} · ${entry.ucm} · ${entry.machine_type} · 共 ${entry.version_count} 版`
          : '加载中…'
      }
      footer={
        entry && version !== null ? (
          <div className="flex w-full items-center gap-2">
            <Button
              variant="primary"
              data-testid="deploy-yaml-submit-task"
              disabled={!isPublishedVersion}
              title={isPublishedVersion ? undefined : '只有已发布版本可用于提交 Task，先发布当前版本'}
              onClick={() => onSubmitTask(entry.id, version)}
            >
              用此 YAML 提交 Task
            </Button>
            <span className="text-2xs text-fg-3">
              {isPublishedVersion
                ? '跳到提交页并预填已发布的部署描述（可继续修改）'
                : '当前版本未发布：先发布，Agent 与提交页才会读取它'}
            </span>
          </div>
        ) : undefined
      }
    >
      {detail.error ? <ErrorState error={detail.error} onRetry={detail.reload} /> : null}
      {detail.loading && !detail.data ? <TableSkeleton rows={3} cols={2} /> : null}
      {entry ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-fg-3" data-testid="deploy-yaml-entry-audit">
            <span data-testid="deploy-yaml-publish-state">
              {entry.published_version != null
                ? `已发布 v${entry.published_version}`
                : '尚未发布'}
            </span>
            {entry.published_by ? <span>发布人 {entry.published_by}</span> : null}
            {entry.published_at ? <span>{formatDateTime(entry.published_at)}</span> : null}
            <span className="text-fg-3">·</span>
            <span data-testid="deploy-yaml-last-operator">
              最后操作 {entry.updated_by} · {formatDateTime(entry.updated_at)}
            </span>
          </div>
          {versionOptions.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <Segmented<string>
                ariaLabel="选择 yaml 版本"
                testId="deploy-yaml-version-picker"
                value={String(version ?? entry.latest_version)}
                onChange={(next) => setVersion(Number.parseInt(next, 10))}
                options={versionOptions}
              />
              {currentMeta ? (
                <span className="text-2xs text-fg-3" data-testid="deploy-yaml-version-meta">
                  {currentMeta.note ? `${currentMeta.note} · ` : ''}
                  {formatNumber(currentMeta.size_bytes)} B · sha256 {currentMeta.sha256.slice(0, 12)}… ·{' '}
                  {formatDateTime(currentMeta.created_at)} · {currentMeta.created_by}
                </span>
              ) : null}
              {version !== null && !isPublishedVersion ? (
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="deploy-yaml-publish"
                  disabled={Boolean(blocked)}
                  title={blocked ?? '把这个版本发布给 Agent 与提交页（立即生效）'}
                  onClick={() => onPublish(entry, version)}
                >
                  发布此版本
                </Button>
              ) : null}
              {isPublishedVersion ? (
                <span className="text-2xs text-fg-3" data-testid="deploy-yaml-published-mark">
                  当前查看的版本已发布
                </span>
              ) : null}
            </div>
          ) : null}

          {versionError ? <ErrorState error={versionError} compact /> : null}
          {loadingVersion && !versionData ? <TableSkeleton rows={6} cols={1} /> : null}
          {/* 相关已发布 Skill（D-91）：已发布版本的 refs.kind=deploy_yaml 且 ref 指向本条目。 */}
          <RelatedSkills
            refLink={{ kind: 'deploy_yaml', ref: entry.id }}
            className="flex flex-col gap-1.5 rounded-md border border-line-soft bg-surface-2 px-3 py-2"
          />
          {/* 只渲染「当前选中版本」的原文：版本号必须与选择一致，绝不拿上一版的内容顶替 */}
          {versionData && versionData.version === version && versionData.yaml !== undefined ? (
            <YamlEditor
              value={versionData.yaml}
              aria-label={`v${versionData.version} 部署 yaml`}
              title={`values.yaml（v${versionData.version}）`}
              rows={18}
              readOnly
              testId="deploy-yaml-view"
            />
          ) : null}
        </div>
      ) : null}
    </Drawer>
  )
}
