import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { CheckCircle2, ChevronRight, Download, FileUp, Sparkles } from 'lucide-react'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { api } from '@/api'
import type { DeployYamlEntry, DeployYamlVersion } from '@/api/types'
import { RelatedSkills } from '@/components/app/RelatedSkills'
import {
  LibraryWorkbench,
  type LibraryWorkbenchAdapter,
} from '@/components/app/library/LibraryWorkbench'
import { Combobox } from '@/components/ui/combobox'
import { Dialog } from '@/components/ui/dialog'
import { Field, Input } from '@/components/ui/input'
import { YamlEditor, type YamlEditorError } from '@/components/ui/yaml-editor'
import { Badge, Tag } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/toast'
import { saveBlob } from '@/lib/download'
import { formatDateTime } from '@/lib/utils'

/**
 * 部署 YAML 库（D-89；D-92 发布态）。
 *
 * 页面只保留本库特有的「表现形式」：元数据字段（模型 / 框架 / UCM / 机型）、YAML 编辑器、
 * 已发布 / 未发布状态与「用此 YAML 提交 Task」；列表 / 抽屉 / 版本 / 发布 / 归档流程统一由
 * LibraryWorkbench 提供（与 Skill 库共用同一套组件，见 D-94）。
 */

interface MetaDraft {
  model: string
  framework: string
  ucm: string
  machine_type: string
}

interface VersionDraft {
  yaml: string
  note: string
}

const EMPTY_META: MetaDraft = { model: '', framework: '', ucm: '', machine_type: '' }

const META_FIELDS: Array<{ key: keyof MetaDraft; label: string; placeholder: string }> = [
  { key: 'model', label: '模型', placeholder: '如 GLM5.3' },
  { key: 'framework', label: '框架', placeholder: '如 vllm-ascend' },
  { key: 'ucm', label: 'UCM', placeholder: '如 v0.20.0' },
  { key: 'machine_type', label: '机型', placeholder: '如 A2 双机混部' },
]

function metaIssues(meta: MetaDraft): Record<string, string> {
  const out: Record<string, string> = {}
  for (const field of META_FIELDS) {
    if (!meta[field.key].trim()) out[field.key] = '必填'
  }
  return out
}

/** yaml 语法校验（与提交页同一口径：只保证能解析，语义归 Runner）。 */
function yamlState(text: string): { error: string | null; pos: YamlEditorError | null } {
  if (!text.trim()) return { error: 'YAML 不能为空', pos: null }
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

function versionIssues(draft: VersionDraft): Record<string, string> {
  const state = yamlState(draft.yaml)
  return state.error ? { yaml: state.error } : {}
}

const META_SUGGESTIONS: Record<keyof MetaDraft, Set<string>> = {
  model: new Set(),
  framework: new Set(),
  ucm: new Set(),
  machine_type: new Set(),
}

function recordMetaSuggestions(entries: DeployYamlEntry[]) {
  for (const entry of entries) {
    if (entry.model) META_SUGGESTIONS.model.add(entry.model)
    if (entry.framework) META_SUGGESTIONS.framework.add(entry.framework)
    if (entry.ucm) META_SUGGESTIONS.ucm.add(entry.ucm)
    if (entry.machine_type) META_SUGGESTIONS.machine_type.add(entry.machine_type)
  }
}

function MetaFields({
  mode,
  draft,
  onChange,
  errors,
}: {
  mode: 'create' | 'edit'
  draft: MetaDraft
  onChange: (next: MetaDraft) => void
  errors: Record<string, string>
}) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {META_FIELDS.map((field) => {
        const options = [...META_SUGGESTIONS[field.key]].sort((a, b) => a.localeCompare(b))
        return (
          <Field
            key={field.key}
            label={
              <span className="inline-flex items-baseline gap-1.5">
                {field.label}
                <code className="font-mono text-2xs font-normal text-fg-3">{field.key}</code>
              </span>
            }
            required
            error={errors[field.key]}
          >
            <Combobox
              value={draft[field.key]}
              onChange={(value) => onChange({ ...draft, [field.key]: value })}
              options={options}
              placeholder={field.placeholder}
              ariaLabel={field.label}
              ariaInvalid={Boolean(errors[field.key])}
              toggleLabel={`${field.label}候选`}
              emptyText="没有匹配的已有值，可直接使用当前输入"
              testId={`deploy-yaml-${mode}-${field.key}`}
            />
          </Field>
        )
      })}
    </div>
  )
}

function VersionFields({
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
  const toast = useToast()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const hasContent = draft.yaml.trim().length > 0
  const state = yamlState(draft.yaml)
  const showError = Boolean(errors.yaml || (hasContent && state.error))
  const errorText = hasContent ? state.error : errors.yaml ?? null

  const importYamlFile = async (file: File) => {
    if (file.size > 2 * 1024 * 1024) {
      toast({ title: 'YAML 文件不能超过 2 MB', tone: 'err' })
      return
    }
    try {
      const text = await file.text()
      onChange({ ...draft, yaml: text })
      toast({ title: `已导入 ${file.name}`, tone: 'ok' })
    } catch {
      toast({ title: '读取文件失败', tone: 'err' })
    }
  }

  const formatYaml = () => {
    if (!hasContent || state.error) return
    try {
      const parsed = parseYaml(draft.yaml)
      const formatted = stringifyYaml(parsed, { indent: 2, lineWidth: 120 })
      onChange({ ...draft, yaml: formatted })
      toast({ title: '已格式化 YAML', tone: 'ok' })
    } catch {
      toast({ title: '格式化失败，请先修正语法错误', tone: 'err' })
    }
  }

  const renderToolbar = () => (
    <div className="flex flex-wrap items-center gap-2">
      <input
        ref={fileInputRef}
        type="file"
        accept=".yaml,.yml,text/yaml,text/plain"
        className="sr-only"
        aria-label="导入本地 YAML 文件"
        data-testid="deploy-yaml-import-file"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) void importYamlFile(file)
        }}
      />
      <Button
        type="button"
        size="sm"
        variant="secondary"
        icon={<FileUp className="size-3.5" aria-hidden />}
        onClick={() => fileInputRef.current?.click()}
      >
        导入 .yaml
      </Button>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        disabled={!hasContent || Boolean(state.error)}
        icon={<Sparkles className="size-3.5" aria-hidden />}
        onClick={formatYaml}
      >
        格式化
      </Button>
      {hasContent && !state.error ? (
        <span className="ml-auto inline-flex items-center gap-1 text-2xs text-success-text">
          <CheckCircle2 className="size-3.5" aria-hidden />
          语法通过
        </span>
      ) : (
        <span className="ml-auto text-2xs text-fg-3">支持直接拖拽 .yaml 文件到编辑框</span>
      )}
    </div>
  )

  return (
    <div className="flex flex-col gap-4">
      <div
        className={`flex flex-col gap-2 rounded-xl transition-colors ${dragOver ? 'ring-2 ring-primary/50' : ''}`}
        onDragOver={(event) => {
          event.preventDefault()
          setDragOver(true)
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDragOver(false)
          const file = event.dataTransfer.files?.[0]
          if (file) void importYamlFile(file)
        }}
      >
        {renderToolbar()}
        {!expanded ? (
          <YamlEditor
            value={draft.yaml}
            onChange={(value) => onChange({ ...draft, yaml: value })}
            aria-label={mode === 'create' ? '首版部署 yaml' : '新版部署 yaml'}
            title={mode === 'create' ? 'values.yaml（v1）' : 'values.yaml（新版本）'}
            rows={14}
            error={hasContent ? state.pos : null}
            onExpand={() => setExpanded(true)}
            hint="2 空格缩进 · 语法实时校验"
            testId={mode === 'create' ? 'deploy-yaml-create-yaml' : 'deploy-yaml-version-yaml'}
          />
        ) : null}
        {showError && errorText ? (
          <p role="alert" className="text-2xs text-danger-text">
            {errorText}
          </p>
        ) : null}
      </div>

      {expanded ? (
        <Dialog
          open
          onClose={() => setExpanded(false)}
          size="xl"
          title={<span className="font-mono text-sm">{mode === 'create' ? 'values.yaml（v1）' : 'values.yaml（新版本）'}</span>}
          description="全屏编辑部署 YAML；按 Esc 或点击右上角退出全屏"
          headerActions={
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!hasContent || Boolean(state.error)}
              icon={<Sparkles className="size-3.5" aria-hidden />}
              onClick={formatYaml}
            >
              格式化
            </Button>
          }
        >
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <YamlEditor
              value={draft.yaml}
              onChange={(value) => onChange({ ...draft, yaml: value })}
              aria-label={mode === 'create' ? '首版部署 yaml（全屏）' : '新版部署 yaml（全屏）'}
              title={mode === 'create' ? 'values.yaml（v1）' : 'values.yaml（新版本）'}
              autoGrow={false}
              error={hasContent ? state.pos : null}
              hint="2 空格缩进 · 语法实时校验"
              testId={mode === 'create' ? 'deploy-yaml-create-yaml-fullscreen' : 'deploy-yaml-version-yaml-fullscreen'}
            />
            {showError && errorText ? (
              <p role="alert" className="text-2xs text-danger-text">
                {errorText}
              </p>
            ) : null}
          </div>
        </Dialog>
      ) : null}

      <Field label="备注" hint="可空（≤500 字节）" error={errors.note}>
        <Input
          value={draft.note}
          placeholder="如 调整副本数 / 切换端口"
          onChange={(e) => onChange({ ...draft, note: e.target.value })}
          data-testid={mode === 'create' ? 'deploy-yaml-create-note' : 'deploy-yaml-version-note'}
        />
      </Field>
    </div>
  )
}

function DeployYamlVersionPreview({ entry, version }: { entry: DeployYamlEntry; version: DeployYamlVersion }) {
  const [expanded, setExpanded] = useState(false)
  const fileName = `${entry.model || `deploy-${entry.seq}`}-v${version.version}.yaml`.replace(/[^A-Za-z0-9._-]+/g, '_')
  const downloadYaml = () => {
    if (version.yaml === undefined) return
    saveBlob(new Blob([version.yaml], { type: 'text/yaml;charset=utf-8' }), fileName)
  }

  return (
    <>
      <RelatedSkills
        refLink={{ kind: 'deploy_yaml', ref: entry.id }}
        className="flex flex-col gap-1.5 rounded-md border border-line-soft bg-surface-2 px-3 py-2"
      />
      {version.yaml !== undefined ? (
        <div className="flex flex-col gap-2">
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="secondary"
              icon={<Download className="size-3.5" aria-hidden />}
              onClick={downloadYaml}
            >
              下载 .yaml
            </Button>
          </div>
          {!expanded ? (
            <YamlEditor
              value={version.yaml}
              aria-label={`v${version.version} 部署 yaml`}
              title={`values.yaml（v${version.version}）`}
              rows={18}
              readOnly
              onExpand={() => setExpanded(true)}
              testId="deploy-yaml-view"
            />
          ) : null}
        </div>
      ) : null}
      {expanded && version.yaml !== undefined ? (
        <Dialog
          open
          onClose={() => setExpanded(false)}
          size="xl"
          title={<span className="font-mono text-sm">#{entry.seq} · {entry.model} · v{version.version}</span>}
          description={`${entry.framework} · ${entry.ucm} · ${entry.machine_type}`}
          headerActions={
            <Button
              size="sm"
              variant="secondary"
              icon={<Download className="size-3.5" aria-hidden />}
              onClick={downloadYaml}
            >
              下载 .yaml
            </Button>
          }
        >
          <YamlEditor
            value={version.yaml}
            aria-label={`v${version.version} 部署 yaml（全屏）`}
            title={`values.yaml（v${version.version}）`}
            autoGrow={false}
            readOnly
            testId="deploy-yaml-view-fullscreen"
          />
        </Dialog>
      ) : null}
    </>
  )
}

function DeployYamlAudit({ item }: { item: DeployYamlEntry }) {
  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-fg-3"
      data-testid="deploy-yaml-entry-audit"
    >
      <span data-testid="deploy-yaml-publish-state">
        {item.published_version != null ? `已发布 v${item.published_version}` : '尚未发布'}
      </span>
      {item.published_by ? <span>发布人 {item.published_by}</span> : null}
      {item.published_at ? <span>{formatDateTime(item.published_at)}</span> : null}
      <span className="text-fg-3">·</span>
      <span data-testid="deploy-yaml-last-operator">
        最后操作 {item.updated_by} · {formatDateTime(item.updated_at)}
      </span>
    </div>
  )
}

function DeployYamlDrawerFooter({
  item,
  version,
  isPublished,
}: {
  item: DeployYamlEntry
  version: number | null
  isPublished: boolean
}) {
  const navigate = useNavigate()
  if (version === null) return null
  return (
    <div className="flex w-full items-center gap-2">
      <Button
        variant="primary"
        data-testid="deploy-yaml-submit-task"
        disabled={!isPublished}
        title={isPublished ? undefined : '只有已发布版本可用于提交 Task，先发布当前版本'}
        onClick={() =>
          navigate(`/submit?deploy_yaml_entry=${encodeURIComponent(item.id)}&deploy_yaml_version=${version}`)
        }
      >
        用此 YAML 提交 Task
      </Button>
      <span className="text-2xs text-fg-3">
        {isPublished
          ? '跳到提交页并预填已发布的部署描述（可继续修改）'
          : '当前版本未发布：先发布，Agent 与提交页才会读取它'}
      </span>
    </div>
  )
}

const deployYamlAdapter: LibraryWorkbenchAdapter<
  DeployYamlEntry,
  DeployYamlVersion,
  DeployYamlVersion,
  MetaDraft,
  VersionDraft
> = {
  testIdPrefix: 'deploy-yaml',
  title: '部署 YAML 库',
  pageDescription: ({ total, shown, filtered }) =>
    filtered ? `${shown} 个匹配 · 共 ${total} 条条目` : `${total} 条条目`,
  searchLabel: '搜索部署 YAML 条目',
  searchPlaceholder: '搜索模型 / 框架 / UCM / 机型',
  searchText: (entry) => `${entry.model} ${entry.framework} ${entry.ucm} ${entry.machine_type}`,
  tableClassName: 'min-w-[48rem]',
  empty: {
    initialTitle: '库里还没有条目',
    initialDescription: '新增一份已跑通的部署 YAML；之后每次修改都会追加新版本，发布后才对 Agent / 提交页生效。',
    filteredTitle: (query) => `没有匹配「${query}」的条目`,
    filteredDescription: '换个关键字，或清空搜索。',
  },
  createLabel: '新建条目',
  columns: [
    {
      key: 'model',
      header: '模型',
      cell: (entry, ctx) => (
        <button
          type="button"
          onClick={ctx.open}
          aria-label={`查看 ${entry.model} 的部署 yaml`}
          className="group flex min-h-8 w-full items-center rounded-md text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <span className="text-sm font-medium text-fg group-hover:text-primary-text group-hover:underline">
            {entry.model}
          </span>
        </button>
      ),
    },
    { key: 'framework', header: '框架', cell: (entry) => <span className="text-xs text-fg-2">{entry.framework}</span> },
    {
      key: 'ucm',
      header: 'UCM',
      cell: (entry) => <span className="font-mono text-xs text-fg-2">{entry.ucm}</span>,
    },
    {
      key: 'machine_type',
      header: '机型',
      cell: (entry) => <span className="text-xs text-fg-2">{entry.machine_type}</span>,
    },
    {
      key: 'versions',
      header: '部署 yaml',
      cell: (entry) => (
        <>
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
          {entry.published_version != null && entry.has_unpublished_candidate === true ? (
            <span className="ml-2 text-2xs text-fg-3">有未发布候选</span>
          ) : null}
          {entry.version_count > 1 ? (
            <span className="ml-2 text-2xs text-fg-3">共 {entry.version_count} 版</span>
          ) : null}
        </>
      ),
    },
  ],
  rowActions: ({ item, blocked, edit, addVersion, close }) => (
    <div className="inline-flex items-center gap-0.5 whitespace-nowrap">
      <Button
        size="sm"
        variant="ghost"
        data-testid={`deploy-yaml-add-version-${item.seq}`}
        disabled={Boolean(blocked)}
        title={blocked ?? '追加一个不可变的新版本'}
        onClick={addVersion}
      >
        新增版本
      </Button>
      <Button
        size="sm"
        variant="ghost"
        data-testid={`deploy-yaml-edit-${item.seq}`}
        disabled={Boolean(blocked)}
        title={blocked ?? '改元数据（yaml 不可改）'}
        onClick={edit}
      >
        编辑
      </Button>
      <Button
        size="sm"
        variant="ghost"
        data-testid={`deploy-yaml-archive-${item.seq}`}
        disabled={Boolean(blocked)}
        title={blocked ?? '归档（软删，行与版本保留）'}
        onClick={close}
      >
        归档
      </Button>
      <span className="text-fg-3" aria-hidden>
        <ChevronRight className="size-4" />
      </span>
    </div>
  ),
  list: async () => {
    const items = await api.listDeployYamls()
    recordMetaSuggestions(items)
    return items
  },
  get: async (id) => {
    const detail = await api.getDeployYaml(id)
    return { item: detail.entry, versions: detail.versions }
  },
  getVersion: (id, version) => api.getDeployYamlVersion(id, version),
  create: (meta, version) =>
    api.createDeployYaml({
      model: meta.model.trim(),
      framework: meta.framework.trim(),
      ucm: meta.ucm.trim(),
      machine_type: meta.machine_type.trim(),
      yaml: version.yaml,
      note: version.note.trim() ? version.note : null,
    }),
  updateMeta: (entry, meta) =>
    api.updateDeployYaml(entry.id, {
      model: meta.model.trim(),
      framework: meta.framework.trim(),
      ucm: meta.ucm.trim(),
      machine_type: meta.machine_type.trim(),
    }),
  createVersion: (entry, version) =>
    api.createDeployYamlVersion(entry.id, {
      yaml: version.yaml,
      note: version.note.trim() ? version.note : null,
    }),
  publish: (entry, version) => api.publishDeployYaml(entry.id, { version }),
  updateVersion: (entry, version, draft) =>
    api.updateDeployYamlVersion(entry.id, version, {
      yaml: draft.yaml,
      note: draft.note.trim() ? draft.note : null,
    }),
  discardVersion: (entry, version) => api.discardDeployYamlVersion(entry.id, version),
  close: {
    key: 'archive',
    label: '归档',
    confirmTitle: () => '归档这个条目？',
    confirmDescription: '归档后列表不再显示它；记录仍保留（不可恢复）。',
    confirmLabel: '确认归档',
    renderBody: (item) => (
      <p className="text-xs text-fg-2">
        将被归档：<span className="font-mono text-fg">#{item.seq}</span> · {item.model} · {item.framework} ·{' '}
        {item.ucm} · {item.machine_type}（共 {item.version_count} 版）
      </p>
    ),
    mutate: (item) => api.archiveDeployYaml(item.id),
    successToast: (item) => ({ title: `已归档 #${item.seq}`, description: '行与全部版本仍保留在库里' }),
    closeDrawerOnDone: true,
  },
  emptyMetaDraft: () => ({ ...EMPTY_META }),
  metaFromItem: (entry) => ({
    model: entry.model,
    framework: entry.framework,
    ucm: entry.ucm,
    machine_type: entry.machine_type,
  }),
  metaIssues: (draft) => metaIssues(draft),
  renderMetaFields: (args) => <MetaFields {...args} />,
  emptyVersionDraft: () => ({ yaml: '', note: '' }),
  versionDraftFrom: (_entry, version) => ({ yaml: version?.yaml ?? '', note: '' }),
  versionEditDraftFrom: (_entry, version) => ({ yaml: version.yaml ?? '', note: version.note ?? '' }),
  versionIssues: (draft) => versionIssues(draft),
  renderVersionFields: (args) => <VersionFields {...args} />,
  loadingTitle: '部署 YAML 条目',
  drawerTitle: (entry) => `#${entry.seq} · ${entry.model}`,
  drawerDescription: (entry) =>
    `${entry.framework} · ${entry.ucm} · ${entry.machine_type} · 共 ${entry.version_count} 版`,
  renderDrawerMeta: ({ item }) => <DeployYamlAudit item={item} />,
  renderVersion: (version, entry) => <DeployYamlVersionPreview entry={entry} version={version} />,
  renderDrawerFooter: ({ item, version, isPublished }) =>
    version === null ? undefined : <DeployYamlDrawerFooter item={item} version={version} isPublished={isPublished} />,
  createDialog: {
    title: '新建部署 YAML 条目',
    description: '元数据用于检索；YAML 保存后只能追加新版本，需发布后才对 Agent / 提交页生效。',
    submitLabel: '保存',
  },
  editDialog: {
    title: (entry) => `编辑元数据：#${entry.seq}`,
    description: '只改元数据；要换 YAML 请新增版本。',
  },
  appendDialog: {
    title: (entry) => `新增版本：#${entry.seq}`,
    description: '历史版本不可修改；追加后仍需发布才生效。',
    submitLabel: '追加版本',
  },
  draftEditDialog: {
    title: (_entry, version) => `编辑草稿版本：v${version}`,
    description: '只允许修改最新且从未发布过的版本；保存后版本号不变，发布后永久锁定。',
    submitLabel: '保存草稿版本',
  },
  discardDialog: {
    title: (entry, version, onlyVersion) =>
      onlyVersion ? `丢弃草稿条目 #${entry.seq}？` : `丢弃草稿版本 v${version}？`,
    description: (_entry, version, onlyVersion) =>
      onlyVersion
        ? '这是未发布条目的唯一草稿版本；丢弃会归档整个条目（列表不再显示，记录保留）。'
        : `丢弃后最新版本回到 v${version - 1}；该候选快照不保留。已发布版本不受影响。`,
    confirmLabel: '确认丢弃',
  },
  publishDialog: {
    title: (_entry, version) => `发布 v${version}？`,
    description: '发布后，Agent 与提交页会默认读取这个版本；版本内容本身不变。',
    renderBody: (entry, version) => (
      <p className="text-xs leading-5 text-fg-2">
        将发布：<span className="font-mono text-fg">#{entry.seq}</span> · {entry.model} · v{version}
        {entry.published_version != null && entry.published_version !== version ? (
          <span className="mt-1 block text-fg-3">
            当前已发布 v{entry.published_version}，确认后切换为 v{version}。
          </span>
        ) : null}
      </p>
    ),
  },
  toast: {
    created: (entry) => ({ title: `已新建条目 #${entry.seq}`, description: `${entry.model} · v1（未发布）` }),
    updated: () => ({ title: '已保存元数据' }),
    versionAdded: (version) => ({
      title: `已追加 v${version.version}`,
      description: '未发布候选；发布后 Agent 与提交页才会读取它',
    }),
    published: (entry, version) => ({
      title: `已发布 v${version}`,
      description: `${entry.model} · Agent 与提交页会读取这一版`,
    }),
    versionUpdated: (_entry, version) => ({
      title: `已保存草稿版本 v${version}`,
      description: 'YAML 与备注已更新；版本号不变',
    }),
    versionDiscarded: (entry, version, onlyVersion) =>
      onlyVersion
        ? { title: `已丢弃草稿 #${entry.seq}`, description: '未发布条目已归档，记录保留' }
        : { title: `已丢弃草稿版本 v${version}`, description: `最新版本回到 v${version - 1}` },
  },
}

export function DeployYamlLibraryPage() {
  return <LibraryWorkbench adapter={deployYamlAdapter} />
}
