import { useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Box,
  Cpu,
  FileCode,
  Gauge,
  HardDrive,
  Link2,
  Play,
  Plus,
  SlidersHorizontal,
  Trash2,
  Wand2,
  X,
  type LucideIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { useToast } from '@/components/ui/toast'
import { Input, Select, Textarea } from '@/components/ui/input'
import { Tabs, tabPanelProps } from '@/components/ui/tabs'
import { StackFieldTree } from '@/components/app/StackFieldTree'
import { StackImagePicker } from '@/components/app/StackImagePicker'
import { StackRoleStorage, canEditStorage } from '@/components/app/StackRoleStorage'
import {
  STACK_ROW_ACTION_CLASS,
  StackField,
  StackGrid,
  StackPaneHeading,
  StackStatusDot,
  StackTask,
  examplePlaceholder,
} from '@/components/app/stack-form'
import {
  LAUNCH_OPTIONS,
  LAUNCH_OPTION_LABELS,
  MANAGED_ROLE_KEYS,
  RESOURCE_KEY_HINTS,
  RESOURCE_KEY_SUGGESTIONS,
  ROLE_FIELD_COPY,
  SERVING_PODS_LABELS,
  SERVING_PODS_OPTIONS,
} from '@/components/app/stack-field-copy'
import { ROLE_FILL_KEYS, type StackExample, type StackHint } from '@/components/app/stack-guidance'
import { cn } from '@/lib/utils'
import type { StackRole, YamlChange, YamlPath } from '@/lib/yaml-doc'

/**
 * 角色面板：五个页签各管一件事（参考 Genet 的 Stack 向导）。
 *
 * 运行与镜像 / 存储挂载 / 启动与文件 / 计算资源 / Pod 设置；窄面板把页签换成下拉。
 * 改顺序、删除、改名收在「管理角色」里，扩展字段收在「Pod 设置 → 其他字段」。
 *
 * 覆盖：名称 / 镜像（含镜像仓选择器）/ 规模 / `http.ports` + `servingPods` / `storage` /
 * `resources.requests|limits` / `script` + `files[路径]=正文` / `launch`；角色上的其余字段
 * （affinity / 任意扩展键）交给通用字段树。
 *
 * **不做**业务校验：`service.role`、`roles[].http.ports` 之类的语义仍由 runner 预检负责。
 */

export type StackRoleTab = 'runtime' | 'storage' | 'files' | 'resources' | 'pod'

export const STACK_ROLE_TABS: Array<{ value: StackRoleTab; label: string }> = [
  { value: 'runtime', label: '运行与镜像' },
  { value: 'storage', label: '存储挂载' },
  { value: 'files', label: '启动与文件' },
  { value: 'resources', label: '计算资源' },
  { value: 'pod', label: 'Pod 设置' },
]

/** 页签图标（蓝色只给「当前在哪」，图标只是锚点） */
const TAB_ICONS: Record<StackRoleTab, LucideIcon> = {
  runtime: Box,
  storage: HardDrive,
  files: Play,
  resources: Cpu,
  pod: SlidersHorizontal,
}

function copy(key: string) {
  // noUncheckedIndexedAccess：文案表按 key 取，缺项回退到键名（不猜语义）。
  return ROLE_FIELD_COPY[key] ?? { label: key, hint: '' }
}

/** 文本 → 与原值同类型的标量（原值是数字且文本像数字就写数字，避免无意义的类型翻转）。 */
function scalarLike(original: unknown, raw: string): unknown {
  if (typeof original === 'number') {
    const numeric = Number(raw)
    if (raw.trim() !== '' && !Number.isNaN(numeric)) return numeric
  }
  return raw
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 规模汇总：未填的按 1 算（chart 默认），并明说；填了就是实数。 */
function podSummary(role: StackRole): { text: string; pods: number | null } {
  const replicas = role['replicas']
  const per = role['podsPerInstance']
  const r = typeof replicas === 'number' && Number.isFinite(replicas) ? replicas : null
  const p = typeof per === 'number' && Number.isFinite(per) ? per : null
  if ((r !== null && r < 0) || (p !== null && p <= 0)) return { text: '实例数或每实例 Pod 数不是有效数字', pods: null }
  const rr = r ?? 1
  const pp = p ?? 1
  const base = `${rr} 个实例 × 每实例 ${pp} 个 Pod，共 ${rr * pp} 个 Pod`
  return { text: r === null || p === null ? `未填的按 1 算：${base}` : base, pods: rr * pp }
}

/** 数量 × Pod 数（只认「数字 + 可选单位后缀」，认不出就不给汇总）。 */
function scaleQuantity(value: unknown, factor: number): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const match = /^(\d+(?:\.\d+)?)\s*([A-Za-z]*)$/.exec(String(value).trim())
  if (!match) return null
  const scaled = Number(match[1]) * factor
  return `${Number.isInteger(scaled) ? scaled : scaled.toFixed(2)}${match[2] ?? ''}`
}

/** 文件用途（列表里的副标题）：启动脚本 / Shell 脚本 / Python 程序 / 配置文件 / 文本文件。 */
function filePurpose(path: string, scriptPaths: string[]): string {
  if (scriptPaths.includes(path)) return '启动脚本'
  if (/\.(sh|bash)$/i.test(path)) return 'Shell 脚本'
  if (/\.py$/i.test(path)) return 'Python 程序'
  if (/\.(ya?ml|json|toml|ini|conf|cfg)$/i.test(path)) return '配置文件'
  return '文本文件'
}

/** 资源表的一行：窄容器两列（键 + 操作一行，requests / limits 一行），宽容器四列对齐。 */
const RESOURCE_ROW =
  'grid grid-cols-2 gap-x-2 gap-y-1 @md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_2rem] @md:items-start'
/** 行内单元格的落位（窄 / 宽两套）。 */
const CELL_KEY = 'col-start-1 min-w-0'
const CELL_ACTION = 'col-start-2 row-start-1 justify-self-end @md:col-start-4'
const CELL_REQUESTS = 'col-start-1 row-start-2 flex min-w-0 flex-col gap-1 @md:contents'
const CELL_LIMITS = 'col-start-2 row-start-2 flex min-w-0 flex-col gap-1 @md:contents'
/** 窄容器下单元格自带的小标签；宽容器有表头，它只留给读屏。 */
const CELL_CAPTION = 'text-2xs text-fg-3 @md:sr-only'

export function StackRolesEditor({
  roles,
  index,
  values,
  commit,
  testId,
  example,
  tab,
  onTab,
  onSelect,
  roleHints,
}: {
  roles: StackRole[]
  /** 当前选中的角色下标（由上层持有：导航与提示跳转都要用它） */
  index: number
  /** 顶层值（改名时要同步 gang / service.role / monitoring.roles 里的引用） */
  values: Record<string, unknown>
  /** 返回是否写入成功（失败时外层已弹提示） */
  commit: (changes: YamlChange[]) => boolean
  testId: string
  /** runner.yaml placeholder 解析出的示例（示例值与「按示例补全」的数据来源） */
  example: StackExample | null
  tab: StackRoleTab
  onTab: (tab: StackRoleTab) => void
  onSelect: (index: number) => void
  /** 指向当前角色各页签的提交前提示：对应页签标琥珀色状态点 */
  roleHints: StackHint[]
}) {
  const toast = useToast()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [portInput, setPortInput] = useState('')
  const [portError, setPortError] = useState('')
  const [newFilePath, setNewFilePath] = useState('')
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const [newResourceKey, setNewResourceKey] = useState('')
  const [newRequests, setNewRequests] = useState('')
  const [newLimits, setNewLimits] = useState('')
  const [resourceError, setResourceError] = useState<string | null>(null)

  const role = roles[index]
  if (!role) return null

  const rolePath = (key: string): YamlPath => ['roles', index, key]

  const removeRole = () => commit([{ path: ['roles', index], value: undefined }])

  const moveRole = (delta: number) => {
    const next = index + delta
    if (next < 0 || next >= roles.length) return
    commit([
      { path: ['roles', index], value: roles[next] },
      { path: ['roles', next], value: role },
    ])
    onSelect(next)
  }

  /** 改名要同步已声明的引用（gang / service.role / monitoring.roles / 各角色 dependencies）。 */
  const renameRole = (oldName: string, nextName: string) => {
    if (nextName === oldName) return
    const changes: YamlChange[] = [{ path: rolePath('name'), value: nextName }]
    const swapInList = (path: YamlPath, list: unknown) => {
      if (!Array.isArray(list) || !list.includes(oldName)) return
      changes.push({ path, value: list.map((item) => (item === oldName ? nextName : item)) })
    }
    swapInList(['gang'], values['gang'])
    const monitoring = isPlainObject(values['monitoring']) ? values['monitoring'] : {}
    swapInList(['monitoring', 'roles'], monitoring['roles'])
    roles.forEach((item, i) => swapInList(['roles', i, 'dependencies'], item['dependencies']))
    const service = isPlainObject(values['service']) ? values['service'] : {}
    if (service['role'] === oldName) {
      changes.push({ path: ['service', 'role'], value: nextName })
    }
    commit(changes)
  }

  const exampleRole = example?.role ?? null
  const exampleText = (key: string): string | undefined => {
    const value = exampleRole?.[key]
    if (value === undefined || value === null) return undefined
    if (typeof value === 'string') return value.includes('\n') ? value.split('\n')[0] + ' …' : value
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
    return undefined
  }
  const examplePorts = example?.ports ?? []
  const resourceKeySuggestions = [...new Set([...(example?.resourceKeys ?? []), ...RESOURCE_KEY_SUGGESTIONS])]

  /** 按示例补全**当前角色缺失**的键（已填的不覆盖）。示例按角色名取同名角色——拿别的角色来补会填错。 */
  const fillFromExample = () => {
    if (!example) return
    const source = example.view.roles.find((item) => item.name === role.name)
    if (!source) {
      toast({
        title: `示例里没有叫 ${role.name} 的角色`,
        description: `示例角色：${example.view.roles.map((item) => item.name).join('、')}`,
        tone: 'warn',
      })
      return
    }
    const changes: YamlChange[] = []
    for (const key of ROLE_FILL_KEYS) {
      if (role[key] !== undefined && role[key] !== null && role[key] !== '') continue
      const value = source[key]
      if (value === undefined) continue
      changes.push({ path: rolePath(key), value })
    }
    if (changes.length === 0) {
      toast({ title: '这个角色已经填全了', description: '示例里没有可补的字段', tone: 'ok' })
      return
    }
    commit(changes)
  }

  const http = isPlainObject(role['http']) ? role['http'] : {}
  const ports = Array.isArray(http['ports']) ? (http['ports'] as unknown[]) : []
  const resources = isPlainObject(role['resources']) ? role['resources'] : {}
  const requests = isPlainObject(resources['requests']) ? resources['requests'] : {}
  const limits = isPlainObject(resources['limits']) ? resources['limits'] : {}
  const resourceKeys = [...new Set([...Object.keys(requests), ...Object.keys(limits)])]
  const files = isPlainObject(role['files']) ? role['files'] : {}
  const filePaths = Object.keys(files)
  const script = role['script']
  const scriptPaths =
    typeof script === 'string'
      ? [script]
      : Object.values(isPlainObject(script) ? script : {}).filter((value): value is string => typeof value === 'string')
  /** 当前编辑的文件：优先用户选中的；否则是启动脚本；否则第一个。 */
  const activeFile =
    selectedFile && selectedFile in files ? selectedFile : (scriptPaths.find((path) => path in files) ?? filePaths[0] ?? null)
  const pods = podSummary(role)
  /** storage 有专用控件时不让它在字段树里重复出现；结构不合法或有不认识的来源时退回字段树。 */
  const storage = role['storage']
  const storageEditable = canEditStorage(storage)

  const setPorts = (next: unknown[]) => commit([{ path: [...rolePath('http'), 'ports'], value: next.length > 0 ? next : undefined }])
  const addPorts = () => {
    const items = portInput.trim().split(/[\s，,]+/).filter(Boolean)
    if (items.length === 0) return
    if (!items.every((item) => /^[1-9][0-9]{0,4}$/.test(item) && Number(item) <= 65535)) {
      setPortError('请填写 1 至 65535 之间的端口，多个端口可用逗号分隔。')
      return
    }
    const next = [...ports.map(Number), ...items.map(Number)]
    if (new Set(next).size !== next.length) {
      setPortError('HTTP 端口不能重复。')
      return
    }
    setPorts(next)
    setPortInput('')
    setPortError('')
  }

  const bucketPath = (bucket: 'requests' | 'limits', key: string): YamlPath => [...rolePath('resources'), bucket, key]
  const bucketValue = (bucket: 'requests' | 'limits', key: string): unknown => (bucket === 'requests' ? requests : limits)[key]
  const setResource = (bucket: 'requests' | 'limits', key: string, raw: string) =>
    commit([{ path: bucketPath(bucket, key), value: scalarLike(bucketValue(bucket, key), raw) }])
  const removeResource = (key: string) =>
    commit([
      { path: bucketPath('requests', key), value: undefined },
      { path: bucketPath('limits', key), value: undefined },
    ])
  /** 新增一行资源：只写填了值的那个桶（留空的一格保持"不写这个键"）。 */
  const addResource = () => {
    const key = newResourceKey.trim()
    if (!key) {
      setResourceError('先填资源键')
      return
    }
    if (!newRequests.trim() && !newLimits.trim()) {
      setResourceError('requests 和 limits 至少填一项')
      return
    }
    const changes: YamlChange[] = []
    if (newRequests.trim()) changes.push({ path: bucketPath('requests', key), value: newRequests })
    if (newLimits.trim()) changes.push({ path: bucketPath('limits', key), value: newLimits })
    setResourceError(null)
    commit(changes)
    setNewResourceKey('')
    setNewRequests('')
    setNewLimits('')
  }

  const addFile = () => {
    const path = newFilePath.trim()
    if (!path) return
    commit([{ path: [...rolePath('files'), path], value: '#!/usr/bin/env bash\n' }])
    setSelectedFile(path)
    setNewFilePath('')
  }

  const tabBase = `${testId}-tab`
  const tabItems = STACK_ROLE_TABS.map((item) => {
    const Icon = TAB_ICONS[item.value]
    const warn = roleHints.some((hint) => hint.target === item.value)
    return {
      value: item.value,
      label: (
        <span className="flex items-center gap-1.5">
          <Icon className="size-3.5" aria-hidden />
          {item.label}
          {warn ? <StackStatusDot tone="warn" /> : null}
        </span>
      ),
    }
  })
  /** 面板都挂载、只隐藏非当前的：切页签不丢正在输入的内容。 */
  const panel = (value: StackRoleTab) => ({
    ...tabPanelProps(tabBase, value),
    hidden: tab !== value,
    className: 'flex flex-col gap-4 pt-3',
  })

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid={testId}>
      <StackPaneHeading
        title={
          <>
            角色 <strong className="rounded bg-primary-weak px-1.5 py-0.5 font-mono text-primary-text">{role.name}</strong>
          </>
        }
        actions={
          exampleRole ? (
            <Button
              size="sm"
              variant="secondary"
              icon={<Wand2 className="size-3" aria-hidden />}
              data-testid={`${testId}-fill-from-example`}
              title="用示例里同名角色的值补全这个角色还没填的字段（已填的不覆盖）"
              onClick={fillFromExample}
            >
              按示例补全这个角色
            </Button>
          ) : null
        }
      />

      <details className="min-w-0" data-testid={`${testId}-manage-role`}>
        <summary className="cursor-pointer text-xs text-fg-2">管理角色</summary>
        <div className="mt-2 flex flex-col gap-3 rounded-md border border-line-soft p-3">
          <StackField label={copy('name').label} hint={copy('name').hint} hintName="roles[].name" className="max-w-80">
            <Input
              aria-label="角色名"
              data-testid={`${testId}-field-name`}
              value={role.name}
              placeholder={examplePlaceholder(undefined, copy('name').placeholder)}
              onChange={(event) => renameRole(role.name, event.target.value)}
            />
          </StackField>
          <div className="flex flex-wrap items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              className={STACK_ROW_ACTION_CLASS}
              aria-label="上移角色"
              title="上移角色"
              disabled={index === 0}
              onClick={() => moveRole(-1)}
            >
              <ArrowUp aria-hidden />
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className={STACK_ROW_ACTION_CLASS}
              aria-label="下移角色"
              title="下移角色"
              disabled={index === roles.length - 1}
              onClick={() => moveRole(1)}
            >
              <ArrowDown aria-hidden />
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`删除角色 ${role.name}`}
              data-testid={`${testId}-remove-role`}
              onClick={removeRole}
            >
              删除角色
            </Button>
          </div>
        </div>
      </details>

      {/* 窄面板：页签换成下拉；宽面板：页签 */}
      <div className="@md:hidden">
        <StackField label="切换页签">
          <Select aria-label="切换页签" value={tab} onChange={(event) => onTab(event.target.value as StackRoleTab)}>
            {STACK_ROLE_TABS.map((item) => (
              <option key={item.value} value={item.value}>{item.label}</option>
            ))}
          </Select>
        </StackField>
      </div>
      <div className="hidden @md:block">
        <Tabs value={tab} onChange={onTab} items={tabItems} ariaLabel="角色配置" idBase={tabBase} />
      </div>

      {/* ---- 运行与镜像 ---- */}
      <div {...panel('runtime')}>
        <StackTask title="镜像" icon={<Box />}>
          <StackField
            label={copy('image').label}
            required
            missing={typeof role['image'] !== 'string' || !role['image'].trim()}
            hint={copy('image').hint}
            hintName="roles[].image"
            controlId={`${testId}-field-image`}
          >
            <div className="flex flex-wrap gap-1.5">
              <Input
                id={`${testId}-field-image`}
                aria-label="镜像"
                data-testid={`${testId}-field-image`}
                className="min-w-48 flex-1"
                value={String(role['image'] ?? '')}
                placeholder={examplePlaceholder(exampleText('image'), copy('image').placeholder)}
                onChange={(event) => commit([{ path: rolePath('image'), value: event.target.value }])}
              />
              <Button size="sm" variant="ghost" data-testid={`${testId}-pick-image`} onClick={() => setPickerOpen(true)}>
                从镜像仓选择
              </Button>
            </div>
          </StackField>
        </StackTask>

        <StackTask title="规模" summary={pods.text} icon={<Gauge />}>
          <StackGrid>
            {(['replicas', 'podsPerInstance'] as const).map((key) => (
              <StackField key={key} label={copy(key).label} hint={copy(key).hint} hintName={`roles[].${key}`}>
                <Input
                  aria-label={copy(key).label}
                  data-testid={`${testId}-field-${key}`}
                  inputMode="numeric"
                  placeholder={examplePlaceholder(exampleText(key), copy(key).placeholder)}
                  value={role[key] === undefined || role[key] === null ? '' : String(role[key])}
                  onChange={(event) => {
                    const raw = event.target.value.trim()
                    if (raw === '') {
                      commit([{ path: rolePath(key), value: undefined }])
                      return
                    }
                    const numeric = Number(raw)
                    if (Number.isNaN(numeric)) return
                    commit([{ path: rolePath(key), value: numeric }])
                  }}
                />
              </StackField>
            ))}
          </StackGrid>
        </StackTask>

        <StackTask title="端口" icon={<Link2 />}>
          <StackField group label={copy('http').label} hint={copy('http').hint} hintName="roles[].http.ports">
            <div className="flex flex-col gap-1.5">
              {/* 已有端口在左，添加框靠右；端口多时自动换行 */}
              <div className="flex flex-wrap items-end gap-1.5">
                {ports.map((port, portIndex) => (
                  <span
                    key={`${String(port)}-${portIndex}`}
                    className="inline-flex items-center gap-1 rounded-md bg-primary-weak py-1 pl-2 pr-1 font-mono text-xs text-primary-text"
                  >
                    {String(port)}
                    <button
                      type="button"
                      aria-label={`移除端口 ${String(port)}`}
                      title={`移除端口 ${String(port)}`}
                      className="inline-flex size-6 items-center justify-center rounded-sm outline-none hover:bg-primary-chip focus-visible:ring-2 focus-visible:ring-ring/50"
                      onClick={() => setPorts(ports.filter((_, i) => i !== portIndex))}
                    >
                      <X className="size-3" aria-hidden />
                    </button>
                  </span>
                ))}
                <StackField label="添加 HTTP 端口" controlId={`${testId}-add-port-input`} className="ml-auto">
                  <div className="flex items-center gap-1.5">
                    <Input
                      id={`${testId}-add-port-input`}
                      aria-label="添加 HTTP 端口"
                      className="w-36"
                      placeholder={examplePorts.length > 0 ? `示例 ${examplePorts[0]}, 7101` : '示例 7100, 7101'}
                      value={portInput}
                      onChange={(event) => {
                        setPortInput(event.target.value)
                        setPortError('')
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                          event.preventDefault()
                          addPorts()
                        }
                      }}
                    />
                    <Button size="sm" variant="ghost" data-testid={`${testId}-add-port`} disabled={!portInput.trim()} onClick={addPorts}>
                      添加端口
                    </Button>
                  </div>
                </StackField>
              </div>
              {portError ? (
                <p role="alert" className="text-2xs leading-4 text-danger-text">
                  {portError}
                </p>
              ) : null}
            </div>
          </StackField>
          <StackField
            label={copy('servingPods').label}
            hint={copy('servingPods').hint}
            hintName="roles[].http.servingPods"
            className="max-w-64"
          >
            <Select
              aria-label="提供服务的 Pod"
              value={typeof http['servingPods'] === 'string' ? (http['servingPods'] as string) : ''}
              onChange={(event) =>
                commit([
                  {
                    path: [...rolePath('http'), 'servingPods'],
                    value: event.target.value === '' ? undefined : event.target.value,
                  },
                ])
              }
            >
              <option value="">（不写）</option>
              {SERVING_PODS_OPTIONS.map((option) => (
                <option key={option} value={option}>{SERVING_PODS_LABELS[option] ?? option}</option>
              ))}
            </Select>
          </StackField>
        </StackTask>
      </div>

      {/* ---- 存储挂载 ---- */}
      <div {...panel('storage')}>
        <StackTask title="存储挂载" icon={<HardDrive />}>
          <StackRoleStorage role={role} rolePath={rolePath} commit={commit} testId={testId} />
        </StackTask>
      </div>

      {/* ---- 启动与文件 ---- */}
      <div {...panel('files')}>
        <StackTask title="启动命令" icon={<Play />}>
          {isPlainObject(script) ? (
            <StackGrid>
              {(['leader', 'worker'] as const).map((slot) => (
                <StackField
                  key={slot}
                  label={`${slot} 启动脚本路径`}
                  hint={copy('script').hint}
                  hintName={`roles[].script.${slot}`}
                  controlId={`${testId}-field-script-${slot}`}
                >
                  <Input
                    id={`${testId}-field-script-${slot}`}
                    aria-label={`${slot} 启动脚本路径`}
                    placeholder={examplePlaceholder(`/uc-stack/${slot}.sh`)}
                    value={String(script[slot] ?? '')}
                    onChange={(event) => commit([{ path: [...rolePath('script'), slot], value: event.target.value }])}
                  />
                </StackField>
              ))}
            </StackGrid>
          ) : (
            <StackField
              label="启动脚本路径"
              hint={copy('script').hint}
              hintName="roles[].script"
              controlId={`${testId}-field-script`}
              className="max-w-96"
            >
              <Input
                id={`${testId}-field-script`}
                aria-label="启动脚本路径"
                data-testid={`${testId}-field-script`}
                placeholder={examplePlaceholder(exampleText('script'), copy('script').placeholder)}
                value={typeof script === 'string' ? script : ''}
                onChange={(event) => commit([{ path: rolePath('script'), value: event.target.value }])}
              />
            </StackField>
          )}
        </StackTask>

        <StackTask title="文件" icon={<FileCode />}>
          {filePaths.length === 0 ? (
            <p className="text-xs text-fg-3">没有文件。</p>
          ) : (
            <div className="flex flex-col gap-2 @lg:grid @lg:grid-cols-[minmax(8rem,12rem)_minmax(0,1fr)] @lg:gap-3">
              <div className="flex gap-1 overflow-x-auto @lg:flex-col">
                {filePaths.map((path) => (
                  <button
                    key={path}
                    type="button"
                    aria-pressed={path === activeFile}
                    title={path}
                    className={cn(
                      'flex shrink-0 flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                      path === activeFile ? 'bg-primary-chip text-primary-text' : 'text-fg-2 hover:bg-line-soft',
                    )}
                    onClick={() => setSelectedFile(path)}
                  >
                    <strong className="max-w-full truncate font-mono text-xs font-medium">{path.split('/').pop() || path}</strong>
                    <small className={cn('text-2xs', path === activeFile ? 'text-primary-text/80' : 'text-fg-3')}>
                      {filePurpose(path, scriptPaths)}
                    </small>
                  </button>
                ))}
              </div>
              {activeFile ? (
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex items-center gap-1.5">
                    <code className="min-w-0 flex-1 truncate font-mono text-2xs text-fg-2" title={activeFile}>
                      {activeFile}
                    </code>
                    <Button
                      size="sm"
                      variant="ghost"
                      className={STACK_ROW_ACTION_CLASS}
                      aria-label={`删除文件 ${activeFile}`}
                      title={`删除文件 ${activeFile}`}
                      onClick={() => commit([{ path: [...rolePath('files'), activeFile], value: undefined }])}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  </div>
                  <Textarea
                    aria-label={`文件 ${activeFile} 正文`}
                    rows={10}
                    className="font-mono text-xs"
                    value={String(files[activeFile] ?? '')}
                    onChange={(event) => commit([{ path: [...rolePath('files'), activeFile], value: event.target.value }])}
                  />
                </div>
              ) : null}
            </div>
          )}
          <StackField label="新文件路径" controlId={`${testId}-new-file-path`} className="max-w-96">
            <div className="flex items-center gap-1.5">
              <Input
                id={`${testId}-new-file-path`}
                aria-label="新文件路径"
                className="flex-1"
                placeholder={copy('files').placeholder}
                value={newFilePath}
                onChange={(event) => setNewFilePath(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    addFile()
                  }
                }}
              />
              <Button size="sm" variant="ghost" data-testid={`${testId}-add-file`} disabled={!newFilePath.trim()} onClick={addFile}>
                添加文件
              </Button>
            </div>
          </StackField>
        </StackTask>
      </div>

      {/* ---- 计算资源 ---- */}
      <div {...panel('resources')}>
        <StackTask
          title="计算资源"
          summary={pods.pods === null ? undefined : `共 ${pods.pods} 个 Pod`}
          icon={<Cpu />}
        >
          <p className={cn('text-2xs', resourceKeys.length === 0 ? 'text-fg-3' : 'text-primary-text')}>
            {resourceKeys.length === 0 ? '未声明：沿用 podDefaults' : '已声明：只对当前角色生效'}
          </p>
          {/* requests 与 limits 合成一张表：同一资源键一行，新增行与已有行同一套列宽 */}
          <div className="flex flex-col gap-1.5">
            <div className={cn(RESOURCE_ROW, 'hidden @md:grid')} aria-hidden>
              <span className="text-2xs text-fg-3">资源键</span>
              <span className="text-2xs text-fg-3">requests</span>
              <span className="text-2xs text-fg-3">limits</span>
              <span />
            </div>
            {resourceKeys.map((key) => {
              const total = pods.pods !== null && pods.pods > 1 ? scaleQuantity(requests[key], pods.pods) : null
              return (
                <div key={key} className={RESOURCE_ROW}>
                  <code className={cn(CELL_KEY, 'truncate font-mono text-xs text-fg-2')} title={key}>
                    {key}
                  </code>
                  <Button
                    size="sm"
                    variant="ghost"
                    className={cn(STACK_ROW_ACTION_CLASS, CELL_ACTION)}
                    aria-label={`移除资源 ${key}`}
                    title={`移除资源 ${key}`}
                    onClick={() => removeResource(key)}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                  <label className={CELL_REQUESTS}>
                    <span className={CELL_CAPTION}>requests</span>
                    <div className="flex min-w-0 flex-col gap-1">
                      <Input
                        aria-label={`requests ${key} 数量`}
                        placeholder={RESOURCE_KEY_HINTS[key]}
                        value={String(requests[key] ?? '')}
                        onChange={(event) => setResource('requests', key, event.target.value)}
                      />
                      {total ? (
                        <span className="text-2xs text-fg-3">
                          共 <strong className="font-medium text-fg-2">{total}</strong>（{String(requests[key])} × {pods.pods} 个 Pod）
                        </span>
                      ) : null}
                    </div>
                  </label>
                  <label className={CELL_LIMITS}>
                    <span className={CELL_CAPTION}>limits</span>
                    <div className="flex min-w-0 flex-col gap-1">
                      <Input
                        aria-label={`limits ${key} 数量`}
                        placeholder={RESOURCE_KEY_HINTS[key]}
                        value={String(limits[key] ?? '')}
                        onChange={(event) => setResource('limits', key, event.target.value)}
                      />
                    </div>
                  </label>
                </div>
              )
            })}

            {/* 新增行：键（常用键候选）+ requests + limits + 添加 */}
            <div className={RESOURCE_ROW}>
              <div className={cn(CELL_KEY, 'flex flex-col gap-1')}>
                <span className={CELL_CAPTION}>资源键</span>
                <Combobox
                  id={`${testId}-new-resource-key`}
                  ariaLabel="新资源键"
                  testId={`${testId}-new-resource-key`}
                  placeholder="资源键，如 huawei.com/Ascend910"
                  value={newResourceKey}
                  onChange={setNewResourceKey}
                  options={resourceKeySuggestions}
                  toggleLabel="资源键候选"
                  emptyText="没有匹配的资源键，可直接使用当前输入"
                />
              </div>
              <Button
                size="sm"
                variant="ghost"
                className={cn(STACK_ROW_ACTION_CLASS, CELL_ACTION)}
                aria-label="添加资源行"
                title="添加资源行"
                data-testid={`${testId}-resources-add`}
                onClick={addResource}
              >
                <Plus aria-hidden />
              </Button>
              <label className={CELL_REQUESTS}>
                <span className={CELL_CAPTION}>requests</span>
                <div className="flex min-w-0 flex-col gap-1">
                  <Input
                    aria-label="requests 新资源数量"
                    placeholder='如 "8"、256Gi'
                    value={newRequests}
                    onChange={(event) => setNewRequests(event.target.value)}
                  />
                </div>
              </label>
              <label className={CELL_LIMITS}>
                <span className={CELL_CAPTION}>limits</span>
                <div className="flex min-w-0 flex-col gap-1">
                  <Input
                    aria-label="limits 新资源数量"
                    placeholder='如 "8"、256Gi'
                    value={newLimits}
                    onChange={(event) => setNewLimits(event.target.value)}
                  />
                </div>
              </label>
            </div>
            {resourceError ? (
              <p role="alert" className="text-2xs leading-4 text-danger-text">
                {resourceError}
              </p>
            ) : null}
          </div>
        </StackTask>
      </div>

      {/* ---- Pod 设置 ---- */}
      <div {...panel('pod')}>
        <StackTask title="脚本调用方式" icon={<SlidersHorizontal />}>
          <StackField label={copy('launch').label} hint={copy('launch').hint} hintName="roles[].launch" className="max-w-80">
            <Select
              aria-label="脚本调用方式"
              value={typeof role['launch'] === 'string' ? (role['launch'] as string) : ''}
              onChange={(event) =>
                commit([{ path: rolePath('launch'), value: event.target.value === '' ? undefined : event.target.value }])
              }
            >
              <option value="">（不写，继承默认 direct）</option>
              {LAUNCH_OPTIONS.map((option) => (
                <option key={option} value={option}>{LAUNCH_OPTION_LABELS[option] ?? option}</option>
              ))}
            </Select>
          </StackField>
        </StackTask>

        {/* 其余角色字段：没有专用控件的键走通用字段树，默认折叠 */}
        <details className="border-t border-line-soft pt-4" data-testid={`${testId}-role-other`}>
          <summary className="cursor-pointer text-xs text-fg-2">其他字段（affinity / 其他扩展键）</summary>
          <div className="mt-2">
            <StackFieldTree
              name={`roles[${index}]`}
              path={['roles', index]}
              value={role}
              commit={commit}
              excluded={storageEditable ? [...MANAGED_ROLE_KEYS, 'storage'] : MANAGED_ROLE_KEYS}
              root
              testId={`${testId}-role-tree`}
            />
          </div>
        </details>
      </div>

      <StackImagePicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={(imageRef) => commit([{ path: rolePath('image'), value: imageRef }])}
      />
    </div>
  )
}
