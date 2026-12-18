import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ChevronRight, Search } from 'lucide-react'
import { toApiError, writeBlockedReason } from '@/api'
import type { ApiErrorBody } from '@/api/types'
import { useIdentity } from '@/hooks/useIdentity'
import { useAsync } from '@/hooks/useAsync'
import { PageHeader } from '@/components/app/PageHeader'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog } from '@/components/ui/dialog'
import { Drawer } from '@/components/ui/drawer'
import { Input, Select } from '@/components/ui/input'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState } from '@/components/ui/states'
import { Table, TBody, TD, TH, THead, TR, TableWrap } from '@/components/ui/table'
import { useToast } from '@/components/ui/toast'
import { formatDateTime, formatNumber } from '@/lib/utils'

/**
 * 通用「资源库」工作台（D-94 重构）：部署 YAML 库 / Skill 库共用同一套交互外壳。
 *
 * 一个库 = 列表（搜索 / 过滤 / 表格）→ 抽屉（详情 / 版本切换 / 发布 / 关闭动作）→
 * 弹窗（新建 / 编辑元数据 / 追加版本 / 发布确认 / 归档或废弃确认）。
 * 页面只提供 **adapter**：数据读写、字段草稿与校验、自定义渲染（列 / 字段 / 抽屉内容 / 确认说明）。
 * 这样再加一个新库时，只写一份 adapter + 字段组件，不再复制列表 / 抽屉 / 版本 / 发布流程。
 *
 * 不强求后端共用一张表：不同库的字段、约束与检索语义仍由各自模型/API 表达（见 design D-94）。
 */

export interface LibraryItemBase {
  id: string
  seq: number
  latest_version: number
  published_version?: number | null
  published_by?: string | null
  published_at?: string | null
  updated_by: string
  updated_at: string
}

export interface LibraryVersionBase {
  version: number
  note?: string | null
  sha256: string
  size_bytes: number
  created_by: string
  created_at: string
}

export interface LibraryToast {
  title: string
  description?: string
}

export interface LibraryFilter<TItem> {
  key: string
  label: string
  allLabel: string
  options: Array<{ value: string; label: string }>
  match: (item: TItem, value: string) => boolean
}

export interface LibraryColumn<TItem> {
  key: string
  header: ReactNode
  cell: (item: TItem, ctx: { open: () => void }) => ReactNode
  className?: string
  headClassName?: string
}

export interface LibraryRowContext<TItem> {
  item: TItem
  blocked: string | null
  open: () => void
  edit: () => void
  addVersion: () => void
  close: () => void
}

export interface LibraryDrawerMetaContext<TItem, TListVersion> {
  item: TItem
  versions: TListVersion[]
  version: number | null
  isPublished: boolean
}

export interface LibraryCloseConfig<TItem> {
  /** 动作键：用于 testid `${prefix}-${key}` / `${prefix}-${key}-confirm`（archive / deprecate） */
  key: string
  label: string
  confirmTitle: (item: TItem) => string
  confirmDescription: string
  confirmLabel: string
  /** 确认弹窗正文（可选） */
  renderBody?: (item: TItem) => ReactNode
  /** 可选的说明输入（如废弃说明）：note 由工作台管理 */
  renderNote?: (note: string, setNote: (value: string) => void) => ReactNode
  mutate: (item: TItem, note: string) => Promise<unknown>
  successToast: (item: TItem) => LibraryToast
  /** 完成后是否关闭抽屉（归档关闭；废弃保留抽屉展示已废弃状态） */
  closeDrawerOnDone?: boolean
  /** 当前条目是否显示该关闭动作（如只有已发布的 Skill 可废弃） */
  visible?: (item: TItem) => boolean
}

type MetaMode = 'create' | 'edit'
type VersionMode = 'create' | 'append'

export interface LibraryWorkbenchAdapter<
  TItem extends LibraryItemBase,
  TVersion extends LibraryVersionBase,
  TListVersion extends LibraryVersionBase = TVersion,
  TMetaDraft = unknown,
  TVersionDraft = unknown,
> {
  /** testId 前缀：`${prefix}-row`、`${prefix}-create`、`${prefix}-publish` 等 */
  testIdPrefix: string
  title: string
  pageDescription: (counts: { total: number; shown: number; filtered: boolean }) => string
  searchLabel: string
  searchPlaceholder: string
  searchText: (item: TItem) => string
  filters?: LibraryFilter<TItem>[]
  columns: LibraryColumn<TItem>[]
  tableClassName?: string
  empty: {
    initialTitle: string
    initialDescription: string
    filteredTitle: (query: string) => string
    filteredDescription: string
  }
  createLabel: string
  rowEditLabel?: string
  rowEditTitle?: string
  /** 自定义行操作区（含编辑 / 追加版本 / 归档等）；省略时只渲染默认的「编辑」 */
  rowActions?: (ctx: LibraryRowContext<TItem>) => ReactNode
  /** 工具栏额外操作（如 Skill 的「从 ZIP 导入」）；reload 重拉列表，openItem 打开抽屉 */
  renderToolbarActions?: (ctx: {
    reload: () => void
    openItem: (id: string) => void
    blocked: string | null
  }) => ReactNode

  // ---- 数据读写 ----
  list: () => Promise<TItem[]>
  get: (id: string) => Promise<{ item: TItem; versions: TListVersion[] }>
  getVersion: (id: string, version: number) => Promise<TVersion>
  create?: (meta: TMetaDraft, version: TVersionDraft) => Promise<TItem>
  updateMeta?: (item: TItem, meta: TMetaDraft) => Promise<TItem>
  createVersion?: (item: TItem, version: TVersionDraft) => Promise<TListVersion>
  publish: (item: TItem, version: number) => Promise<TItem>
  close?: LibraryCloseConfig<TItem>

  // ---- 草稿 / 校验 / 字段渲染 ----
  emptyMetaDraft: () => TMetaDraft
  metaFromItem: (item: TItem) => TMetaDraft
  metaIssues: (draft: TMetaDraft, mode: MetaMode) => Record<string, string>
  renderMetaFields: (args: {
    draft: TMetaDraft
    onChange: (next: TMetaDraft) => void
    errors: Record<string, string>
    mode: MetaMode
  }) => ReactNode
  emptyVersionDraft: () => TVersionDraft
  versionDraftFrom: (item: TItem, version: TVersion | null) => TVersionDraft
  versionIssues: (draft: TVersionDraft) => Record<string, string>
  renderVersionFields: (args: {
    draft: TVersionDraft
    onChange: (next: TVersionDraft) => void
    errors: Record<string, string>
    mode: VersionMode
  }) => ReactNode

  // ---- 抽屉 ----
  loadingTitle: string
  drawerTitle: (item: TItem) => string
  drawerDescription: (item: TItem) => string
  renderDrawerMeta: (ctx: LibraryDrawerMetaContext<TItem, TListVersion>) => ReactNode
  renderVersion: (
    version: TVersion,
    item: TItem,
    ctx: { versions: TListVersion[]; selectVersion: (version: number) => void; isPublished: boolean },
  ) => ReactNode
  /** 额外的抽屉操作（如 Skill 的下载 ZIP / 复制安装 Prompt）；由 adapter 提供按钮 */ 
  renderDrawerActions?: (ctx: {
    item: TItem
    version: number | null
    versionData: TVersion | null
    isPublished: boolean
    blocked: string | null
    reload: () => void
  }) => ReactNode
  renderDrawerFooter?: (ctx: {
    item: TItem
    version: number | null
    isPublished: boolean
    blocked: string | null
  }) => ReactNode

  // ---- 弹窗文案 / toast ----
  createDialog: { title: string; description: string; submitLabel: string }
  editDialog: { title: (item: TItem) => string; description: string; submitLabel?: string }
  appendDialog: { title: (item: TItem) => string; description: string; submitLabel: string }
  publishDialog: {
    title: (item: TItem, version: number) => string
    description: string
    renderBody?: (item: TItem, version: number) => ReactNode
  }
  toast: {
    created?: (item: TItem) => LibraryToast
    updated?: (item: TItem) => LibraryToast
    versionAdded?: (version: TListVersion) => LibraryToast
    published: (item: TItem, version: number) => LibraryToast
  }
}

/** 把后端 VALIDATION_ERROR 的 detail.issues 压成一行可读文本。 */
export function libraryIssueSummary(error: ApiErrorBody | null): string | null {
  if (!error) return null
  const detail = error.detail as { issues?: Array<{ path?: string; message?: string }> } | undefined
  const issues = detail?.issues
  if (!Array.isArray(issues) || issues.length === 0) return null
  return issues.map((issue) => issue.message ?? issue.path ?? '').filter(Boolean).join('；')
}

export function LibraryWorkbench<
  TItem extends LibraryItemBase,
  TVersion extends LibraryVersionBase,
  TListVersion extends LibraryVersionBase,
  TMetaDraft,
  TVersionDraft,
>({ adapter }: { adapter: LibraryWorkbenchAdapter<TItem, TVersion, TListVersion, TMetaDraft, TVersionDraft> }) {
  const toast = useToast()
  const { auth } = useIdentity()
  const blocked = writeBlockedReason(auth)
  const prefix = adapter.testIdPrefix

  const [params, setParams] = useSearchParams()
  const openId = params.get('open')
  const setOpenId = (id: string | null) => {
    const next = new URLSearchParams(params)
    if (id) next.set('open', id)
    else next.delete('open')
    setParams(next, { replace: true })
  }

  const entries = useAsync(() => adapter.list(), [])
  const list: TItem[] = entries.data ?? []
  const [refreshKey, setRefreshKey] = useState(0)
  const reload = () => {
    entries.reload()
    setRefreshKey((n) => n + 1)
  }

  const [query, setQuery] = useState('')
  const [filterValues, setFilterValues] = useState<Record<string, string>>({})
  const filters = adapter.filters ?? []
  const filtersActive = filters.some((f) => (filterValues[f.key] ?? 'all') !== 'all')
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return list.filter((item) => {
      for (const f of filters) {
        const value = filterValues[f.key] ?? 'all'
        if (value !== 'all' && !f.match(item, value)) return false
      }
      return !needle || adapter.searchText(item).toLowerCase().includes(needle)
    })
    // adapter 约定为模块级常量；仅依赖数据与过滤状态。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list, query, filterValues])
  const anyFilter = query.trim() !== '' || filtersActive

  /* ---- 写操作弹窗状态 ---- */
  const [createOpen, setCreateOpen] = useState(false)
  const [createMeta, setCreateMeta] = useState<TMetaDraft>(() => adapter.emptyMetaDraft())
  const [createVersion, setCreateVersion] = useState<TVersionDraft>(() => adapter.emptyVersionDraft())

  const [editing, setEditing] = useState<TItem | null>(null)
  const [editMeta, setEditMeta] = useState<TMetaDraft>(() => adapter.emptyMetaDraft())

  const [appendTarget, setAppendTarget] = useState<TItem | null>(null)
  const [appendVersion, setAppendVersion] = useState<TVersionDraft>(() => adapter.emptyVersionDraft())

  const [publishTarget, setPublishTarget] = useState<{ item: TItem; version: number } | null>(null)
  const [closeTarget, setCloseTarget] = useState<TItem | null>(null)
  const [closeNote, setCloseNote] = useState('')

  const [saving, setSaving] = useState(false)
  const [dialogError, setDialogError] = useState<ApiErrorBody | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})

  const resetDialog = () => {
    setDialogError(null)
    setFieldErrors({})
    setSaving(false)
  }

  const openEdit = (item: TItem) => {
    resetDialog()
    setEditMeta(adapter.metaFromItem(item))
    setEditing(item)
  }

  const openAppend = (item: TItem, base: TVersion | null) => {
    resetDialog()
    setAppendVersion(adapter.versionDraftFrom(item, base))
    setAppendTarget(item)
  }

  const openClose = (item: TItem) => {
    resetDialog()
    setCloseNote('')
    setCloseTarget(item)
  }

  const submitCreate = async () => {
    if (!adapter.create) return
    const metaErr = adapter.metaIssues(createMeta, 'create')
    const versionErr = adapter.versionIssues(createVersion)
    const errors = { ...metaErr, ...versionErr }
    setFieldErrors(errors)
    if (Object.keys(errors).length > 0) return
    setSaving(true)
    setDialogError(null)
    try {
      const created = await adapter.create(createMeta, createVersion)
      const content = adapter.toast.created?.(created) ?? { title: '已保存' }
      toast({ ...content, tone: 'ok' })
      setCreateOpen(false)
      setCreateMeta(adapter.emptyMetaDraft())
      setCreateVersion(adapter.emptyVersionDraft())
      reload()
    } catch (e) {
      setDialogError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const submitEdit = async () => {
    if (!editing || !adapter.updateMeta) return
    const errors = adapter.metaIssues(editMeta, 'edit')
    setFieldErrors(errors)
    if (Object.keys(errors).length > 0) return
    setSaving(true)
    setDialogError(null)
    try {
      const updated = await adapter.updateMeta(editing, editMeta)
      const content = adapter.toast.updated?.(updated) ?? { title: '已保存元数据' }
      toast({ ...content, tone: 'ok' })
      setEditing(null)
      reload()
    } catch (e) {
      setDialogError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const submitAppend = async () => {
    if (!appendTarget || !adapter.createVersion) return
    const errors = adapter.versionIssues(appendVersion)
    setFieldErrors(errors)
    if (Object.keys(errors).length > 0) return
    setSaving(true)
    setDialogError(null)
    try {
      const created = await adapter.createVersion(appendTarget, appendVersion)
      const content = adapter.toast.versionAdded?.(created) ?? { title: `已追加 v${created.version}` }
      toast({ ...content, tone: 'ok' })
      setAppendTarget(null)
      setAppendVersion(adapter.emptyVersionDraft())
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
      const updated = await adapter.publish(publishTarget.item, publishTarget.version)
      toast({ ...adapter.toast.published(updated, publishTarget.version), tone: 'ok' })
      setPublishTarget(null)
      reload()
    } catch (e) {
      setDialogError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const submitClose = async () => {
    if (!closeTarget || !adapter.close) return
    setSaving(true)
    setDialogError(null)
    try {
      await adapter.close.mutate(closeTarget, closeNote)
      toast({ ...adapter.close.successToast(closeTarget), tone: 'ok' })
      if (adapter.close.closeDrawerOnDone && openId === closeTarget.id) setOpenId(null)
      setCloseTarget(null)
      setCloseNote('')
      reload()
    } catch (e) {
      setDialogError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const close = adapter.close
  const issueSummary = libraryIssueSummary

  return (
    <>
      <PageHeader
        title={adapter.title}
        description={adapter.pageDescription({ total: list.length, shown: rows.length, filtered: anyFilter })}
      />
      <Card>
        <div className="flex flex-col gap-2.5 border-b border-line-soft px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:px-5">
          <div className="relative w-full min-w-0 sm:w-64">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3"
              aria-hidden
            />
            <Input
              aria-label={adapter.searchLabel}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={adapter.searchPlaceholder}
              className="w-full pl-8"
            />
          </div>
          {filters.map((filter) => (
            <Select
              key={filter.key}
              aria-label={filter.label}
              value={filterValues[filter.key] ?? 'all'}
              onChange={(event) => setFilterValues((prev) => ({ ...prev, [filter.key]: event.target.value }))}
              className="h-9 w-full sm:w-32"
            >
              <option value="all">{filter.allLabel}</option>
              {filter.options.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          ))}
          <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
            {adapter.renderToolbarActions?.({ reload, openItem: (id) => setOpenId(id), blocked })}
            {blocked ? <span className="text-2xs text-fg-3">{blocked}</span> : null}
            {adapter.create ? (
              <Button
                variant="primary"
                data-testid={`${prefix}-create`}
                disabled={Boolean(blocked)}
                title={blocked ?? adapter.createDialog.title}
                onClick={() => {
                  resetDialog()
                  setCreateMeta(adapter.emptyMetaDraft())
                  setCreateVersion(adapter.emptyVersionDraft())
                  setCreateOpen(true)
                }}
              >
                {adapter.createLabel}
              </Button>
            ) : null}
          </div>
        </div>
        {entries.error ? (
          <div className="p-4">
            <ErrorState error={entries.error} onRetry={entries.reload} />
          </div>
        ) : null}
        {entries.loading && list.length === 0 ? (
          <TableSkeleton rows={4} cols={adapter.columns.length + 2} />
        ) : rows.length === 0 ? (
          entries.error && !entries.data ? null : (
            <EmptyState
              title={anyFilter ? adapter.empty.filteredTitle(query.trim()) : adapter.empty.initialTitle}
              description={anyFilter ? adapter.empty.filteredDescription : adapter.empty.initialDescription}
            />
          )
        ) : (
          <TableWrap>
            <Table className={adapter.tableClassName ?? 'min-w-[48rem]'}>
              <THead>
                <TR className="hover:bg-transparent">
                  <TH>序号</TH>
                  {adapter.columns.map((col) => (
                    <TH key={col.key} className={col.headClassName}>
                      {col.header}
                    </TH>
                  ))}
                  <TH className="text-right">操作</TH>
                </TR>
              </THead>
              <TBody>
                {rows.map((item) => (
                  <TR
                    key={item.id}
                    className="cursor-pointer"
                    data-testid={`${prefix}-row`}
                    onClick={(event) => {
                      const target = event.target as HTMLElement | null
                      if (target?.closest('button, a, input, label')) return
                      setOpenId(item.id)
                    }}
                  >
                    <TD className="font-mono text-xs tabular-nums text-fg-3">{item.seq}</TD>
                    {adapter.columns.map((col) => (
                      <TD key={col.key} className={col.className}>
                        {col.cell(item, { open: () => setOpenId(item.id) })}
                      </TD>
                    ))}
                    <TD className="text-right">
                      {adapter.rowActions ? (
                        adapter.rowActions({
                          item,
                          blocked,
                          open: () => setOpenId(item.id),
                          edit: () => openEdit(item),
                          addVersion: () => openAppend(item, null),
                          close: () => openClose(item),
                        })
                      ) : (
                        <div className="inline-flex items-center gap-0.5 whitespace-nowrap">
                          {adapter.updateMeta ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              data-testid={`${prefix}-edit-${item.seq}`}
                              disabled={Boolean(blocked)}
                              title={blocked ?? adapter.rowEditTitle ?? '改元数据'}
                              onClick={() => openEdit(item)}
                            >
                              {adapter.rowEditLabel ?? '编辑'}
                            </Button>
                          ) : null}
                          <span className="text-fg-3" aria-hidden>
                            <ChevronRight className="size-4" />
                          </span>
                        </div>
                      )}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </TableWrap>
        )}
      </Card>

      <LibraryDrawer
        key={openId ?? 'closed'}
        entryId={openId}
        refreshKey={refreshKey}
        blocked={blocked}
        adapter={adapter}
        onClose={() => setOpenId(null)}
        onEdit={openEdit}
        onAppend={(item, base) => openAppend(item, base)}
        onPublish={(item, version) => {
          resetDialog()
          setPublishTarget({ item, version })
        }}
        onRequestClose={openClose}
        onReload={reload}
      />

      {/* 新建：元数据 + 首版内容（带首版版本） */}
      {adapter.create ? (
        <Dialog
          open={createOpen}
          onClose={() => setCreateOpen(false)}
          title={adapter.createDialog.title}
          description={adapter.createDialog.description}
          size="lg"
          initialFocus="field"
          footer={
            <>
              <Button onClick={() => setCreateOpen(false)}>取消</Button>
              <Button
                variant="primary"
                loading={saving}
                data-testid={`${prefix}-create-save`}
                onClick={() => void submitCreate()}
              >
                {adapter.createDialog.submitLabel}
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
          {adapter.renderMetaFields({ draft: createMeta, onChange: setCreateMeta, errors: fieldErrors, mode: 'create' })}
          <div className="mt-4">
            {adapter.renderVersionFields({
              draft: createVersion,
              onChange: setCreateVersion,
              errors: fieldErrors,
              mode: 'create',
            })}
          </div>
        </Dialog>
      ) : null}

      {/* 编辑元数据 */}
      {adapter.updateMeta ? (
        <Dialog
          open={editing !== null}
          onClose={() => setEditing(null)}
          title={editing ? adapter.editDialog.title(editing) : '编辑元数据'}
          description={adapter.editDialog.description}
          initialFocus="field"
          footer={
            <>
              <Button onClick={() => setEditing(null)}>取消</Button>
              <Button
                variant="primary"
                loading={saving}
                data-testid={`${prefix}-edit-save`}
                onClick={() => void submitEdit()}
              >
                {adapter.editDialog.submitLabel ?? '保存'}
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
          {adapter.renderMetaFields({ draft: editMeta, onChange: setEditMeta, errors: fieldErrors, mode: 'edit' })}
        </Dialog>
      ) : null}

      {/* 追加版本（不自动上线） */}
      {adapter.createVersion ? (
        <Dialog
          open={appendTarget !== null}
          onClose={() => setAppendTarget(null)}
          title={appendTarget ? adapter.appendDialog.title(appendTarget) : '新增版本'}
          description={adapter.appendDialog.description}
          size="lg"
          initialFocus="field"
          footer={
            <>
              <Button onClick={() => setAppendTarget(null)}>取消</Button>
              <Button
                variant="primary"
                loading={saving}
                data-testid={`${prefix}-version-save`}
                onClick={() => void submitAppend()}
              >
                {adapter.appendDialog.submitLabel}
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
          {adapter.renderVersionFields({
            draft: appendVersion,
            onChange: setAppendVersion,
            errors: fieldErrors,
            mode: 'append',
          })}
        </Dialog>
      ) : null}

      {/* 发布确认 */}
      <Dialog
        open={publishTarget !== null}
        onClose={() => setPublishTarget(null)}
        title={publishTarget ? adapter.publishDialog.title(publishTarget.item, publishTarget.version) : '发布'}
        description={adapter.publishDialog.description}
        footer={
          <>
            <Button onClick={() => setPublishTarget(null)}>取消</Button>
            <Button
              variant="primary"
              loading={saving}
              data-testid={`${prefix}-publish-confirm`}
              onClick={() => void submitPublish()}
            >
              确认发布
            </Button>
          </>
        }
      >
        {dialogError ? <ErrorState error={dialogError} compact className="mb-3" /> : null}
        {publishTarget ? adapter.publishDialog.renderBody?.(publishTarget.item, publishTarget.version) : null}
      </Dialog>

      {/* 归档 / 废弃确认 */}
      {close ? (
        <Dialog
          open={closeTarget !== null}
          onClose={() => setCloseTarget(null)}
          title={closeTarget ? close.confirmTitle(closeTarget) : close.label}
          description={close.confirmDescription}
          footer={
            <>
              <Button onClick={() => setCloseTarget(null)}>取消</Button>
              <Button
                variant="danger"
                loading={saving}
                data-testid={`${prefix}-${close.key}-confirm`}
                onClick={() => void submitClose()}
              >
                {close.confirmLabel}
              </Button>
            </>
          }
        >
          {dialogError ? <ErrorState error={dialogError} compact className="mb-3" /> : null}
          {closeTarget ? (
            <div className="flex flex-col gap-3">
              {close.renderBody?.(closeTarget)}
              {close.renderNote?.(closeNote, setCloseNote)}
            </div>
          ) : null}
        </Dialog>
      ) : null}
    </>
  )
}

function LibraryDrawer<
  TItem extends LibraryItemBase,
  TVersion extends LibraryVersionBase,
  TListVersion extends LibraryVersionBase,
  TMetaDraft,
  TVersionDraft,
>({
  entryId,
  refreshKey,
  blocked,
  adapter,
  onClose,
  onEdit,
  onAppend,
  onPublish,
  onRequestClose,
  onReload,
}: {
  entryId: string | null
  refreshKey: number
  blocked: string | null
  adapter: LibraryWorkbenchAdapter<TItem, TVersion, TListVersion, TMetaDraft, TVersionDraft>
  onClose: () => void
  onEdit: (item: TItem) => void
  onAppend: (item: TItem, base: TVersion | null) => void
  onPublish: (item: TItem, version: number) => void
  onRequestClose: (item: TItem) => void
  onReload: () => void
}) {
  const prefix = adapter.testIdPrefix
  const detail = useAsync(
    () => (entryId ? adapter.get(entryId) : Promise.resolve(null)),
    [refreshKey],
  )
  const [version, setVersion] = useState<number | null>(null)
  const [versionData, setVersionData] = useState<TVersion | null>(null)
  const [versionError, setVersionError] = useState<ApiErrorBody | null>(null)
  const [loadingVersion, setLoadingVersion] = useState(false)
  const requestSeq = useRef(0)

  const versions = detail.data?.versions ?? []
  const item = detail.data?.item ?? null

  // 首次打开：默认看已发布版本（没有已发布则看最新候选）。
  useEffect(() => {
    if (!item || version !== null) return
    const initial = item.published_version ?? item.latest_version
    if (initial >= 1) setVersion(initial)
  }, [item, version])

  useEffect(() => {
    if (!entryId || version === null || !item) return
    setVersionData(null)
    setLoadingVersion(true)
    setVersionError(null)
    const token = ++requestSeq.current
    adapter
      .getVersion(entryId, version)
      .then((v) => {
        if (token === requestSeq.current) setVersionData(v)
      })
      .catch((e: unknown) => {
        if (token === requestSeq.current) setVersionError(toApiError(e))
      })
      .finally(() => {
        if (token === requestSeq.current) setLoadingVersion(false)
      })
    // adapter 为模块级常量；只随条目 / 版本 / 条目 id 变化重取
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entryId, version, item, refreshKey])

  const current = versionData && versionData.version === version ? versionData : null
  const currentMeta = versions.find((v) => v.version === version) ?? null
  const isPublished = item !== null && item.published_version === version && version !== null
  const close = adapter.close
  const showClose = close && item && (!close.visible || close.visible(item))

  return (
    <Drawer
      open={entryId !== null}
      onClose={onClose}
      size="xl"
      title={item ? adapter.drawerTitle(item) : adapter.loadingTitle}
      description={item ? adapter.drawerDescription(item) : '加载中…'}
      footer={
        item && adapter.renderDrawerFooter
          ? adapter.renderDrawerFooter({ item, version, isPublished, blocked })
          : undefined
      }
    >
      {detail.error ? <ErrorState error={detail.error} onRetry={detail.reload} /> : null}
      {detail.loading && !detail.data ? <TableSkeleton rows={3} cols={2} /> : null}
      {item ? (
        <div className="flex flex-col gap-4" data-testid={`${prefix}-drawer`}>
          {adapter.renderDrawerMeta({ item, versions, version, isPublished })}

          {/* 通用操作条：编辑元数据 / 追加版本 / 发布当前版本 / 归档或废弃 */}
          <div className="flex flex-wrap items-center gap-2 border-t border-line-soft pt-3">
            {adapter.updateMeta ? (
              <Button
                size="sm"
                variant="ghost"
                data-testid={`${prefix}-drawer-edit`}
                disabled={Boolean(blocked)}
                title={blocked ?? '改元数据（正文请新增版本）'}
                onClick={() => onEdit(item)}
              >
                编辑元数据
              </Button>
            ) : null}
            {adapter.createVersion ? (
              <Button
                size="sm"
                variant="ghost"
                data-testid={`${prefix}-add-version`}
                disabled={Boolean(blocked)}
                title={blocked ?? '基于当前选中版本追加一个新版本（不自动上线）'}
                onClick={() => onAppend(item, current)}
              >
                新增版本
              </Button>
            ) : null}
            {version !== null ? (
              isPublished ? (
                <span className="text-2xs text-fg-3" data-testid={`${prefix}-published-mark`}>
                  当前查看的版本已发布
                </span>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid={`${prefix}-publish`}
                  disabled={Boolean(blocked)}
                  title={blocked ?? '把这个版本发布给 Agent（立即生效）'}
                  onClick={() => onPublish(item, version)}
                >
                  发布此版本
                </Button>
              )
            ) : null}
            {showClose && close ? (
              <Button
                size="sm"
                variant="ghost"
                data-testid={`${prefix}-${close.key}`}
                disabled={Boolean(blocked)}
                title={blocked ?? close.confirmDescription}
                onClick={() => onRequestClose(item)}
              >
                {close.label}
              </Button>
            ) : null}
            {adapter.renderDrawerActions?.({
              item,
              version,
              versionData: current,
              isPublished,
              blocked,
              reload: onReload,
            })}
          </div>

          {versions.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <label className="text-xs text-fg-3" htmlFor={`${prefix}-version-select`}>
                版本
              </label>
              <Select
                id={`${prefix}-version-select`}
                aria-label="选择版本"
                data-testid={`${prefix}-version-picker`}
                value={String(version ?? '')}
                onChange={(event) => setVersion(Number.parseInt(event.target.value, 10))}
                className="h-8 w-44 font-mono text-xs"
              >
                {versions.map((v) => (
                  <option key={v.version} value={String(v.version)}>
                    v{v.version}
                    {v.version === item.published_version ? '（已发布）' : ''}
                  </option>
                ))}
              </Select>
              {currentMeta ? (
                <span className="text-2xs text-fg-3" data-testid={`${prefix}-version-meta`}>
                  {currentMeta.note ? `${currentMeta.note} · ` : ''}
                  {formatNumber(currentMeta.size_bytes)} B · sha256 {currentMeta.sha256.slice(0, 12)}… ·{' '}
                  {formatDateTime(currentMeta.created_at)} · {currentMeta.created_by}
                </span>
              ) : null}
            </div>
          ) : null}

          {versionError ? <ErrorState error={versionError} compact /> : null}
          {loadingVersion && !current ? <TableSkeleton rows={6} cols={1} /> : null}
          {current ? adapter.renderVersion(current, item, { versions, selectVersion: setVersion, isPublished }) : null}
        </div>
      ) : null}
    </Drawer>
  )
}
