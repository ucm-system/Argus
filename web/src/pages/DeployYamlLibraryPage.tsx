import { useNavigate } from 'react-router-dom'
import { ChevronRight } from 'lucide-react'
import { parse as parseYaml } from 'yaml'
import { api } from '@/api'
import type { DeployYamlEntry, DeployYamlVersion } from '@/api/types'
import { RelatedSkills } from '@/components/app/RelatedSkills'
import {
  LibraryWorkbench,
  type LibraryWorkbenchAdapter,
} from '@/components/app/library/LibraryWorkbench'
import { AutoGrowTextarea, Field } from '@/components/ui/input'
import { YamlEditor, type YamlEditorError } from '@/components/ui/yaml-editor'
import { Badge, Tag } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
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
          error={errors[field.key]}
        >
          <AutoGrowTextarea
            singleLine
            rows={1}
            value={draft[field.key]}
            placeholder={field.placeholder}
            onChange={(e) => onChange({ ...draft, [field.key]: e.target.value })}
            data-testid={`deploy-yaml-${mode}-${field.key}`}
          />
        </Field>
      ))}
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
  const state = yamlState(draft.yaml)
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <YamlEditor
          value={draft.yaml}
          onChange={(value) => onChange({ ...draft, yaml: value })}
          aria-label={mode === 'create' ? '首版部署 yaml' : '新版部署 yaml'}
          title={mode === 'create' ? 'values.yaml（v1）' : 'values.yaml（新版本）'}
          rows={12}
          error={state.pos}
          hint="只做语法校验；语义由 runner 与 Genet 判定"
          testId={mode === 'create' ? 'deploy-yaml-create-yaml' : 'deploy-yaml-version-yaml'}
        />
        {state.error ? (
          <p role="alert" className="text-2xs text-danger-text">
            {state.error}
          </p>
        ) : null}
      </div>
      <Field label="备注" hint="可空（≤500 字节）" error={errors.note}>
        <AutoGrowTextarea
          singleLine
          rows={1}
          value={draft.note}
          onChange={(e) => onChange({ ...draft, note: e.target.value })}
          data-testid={mode === 'create' ? 'deploy-yaml-create-note' : 'deploy-yaml-version-note'}
        />
      </Field>
    </div>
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
          {entry.published_version != null && entry.latest_version > entry.published_version ? (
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
  list: () => api.listDeployYamls(),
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
  renderVersion: (version, entry) => (
    <>
      <RelatedSkills
        refLink={{ kind: 'deploy_yaml', ref: entry.id }}
        className="flex flex-col gap-1.5 rounded-md border border-line-soft bg-surface-2 px-3 py-2"
      />
      {version.yaml !== undefined ? (
        <YamlEditor
          value={version.yaml}
          aria-label={`v${version.version} 部署 yaml`}
          title={`values.yaml（v${version.version}）`}
          rows={18}
          readOnly
          testId="deploy-yaml-view"
        />
      ) : null}
    </>
  ),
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
