import { useState } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/toast'
import { Input, Select, Textarea } from '@/components/ui/input'
import { StackFieldTree } from '@/components/app/StackFieldTree'
import { StackImagePicker } from '@/components/app/StackImagePicker'
import {
  STACK_ROW_ACTION_CLASS,
  StackCheck,
  StackChecks,
  StackField,
  StackGrid,
  StackSection,
  examplePlaceholder,
} from '@/components/app/stack-form'
import {
  LAUNCH_OPTIONS,
  MANAGED_ROLE_KEYS,
  RESOURCE_KEY_SUGGESTIONS,
  ROLE_FIELD_COPY,
  SERVING_PODS_OPTIONS,
} from '@/components/app/stack-field-copy'
import { ROLE_FILL_KEYS, type StackExample } from '@/components/app/stack-guidance'
import { cn } from '@/lib/utils'
import type { StackRole, YamlChange, YamlPath } from '@/lib/yaml-doc'

/**
 * 角色列表与角色表单（D-90 第一版范围，表单体验按 #405 重排）。
 *
 * 覆盖：名称 / 镜像（含镜像仓选择器）/ 规模 / `launch` / `http.ports` + `servingPods` /
 * `resources.requests|limits` / `script` + `files` / `dependencies`；角色上的其余字段
 * （storage / affinity / leaderWorkerPattern / 任意扩展键）交给通用字段树。
 *
 * 版面：多角色时宽容器是「左侧角色列表 + 右侧编辑区」，窄容器回到横向 tab；只有一个角色时不占侧栏。
 * 编辑区按填写顺序分四段：基本信息 → 运行与端口 → 计算资源 → 启动与文件，其余字段折叠在最后。
 *
 * **不做**业务校验：`service.role`、`roles[].http.ports` 之类的语义仍由 runner 预检负责。
 */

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

/** 角色列表里的一行摘要：镜像（去掉仓库前缀）+ 规模；没填的项用 —，不编造 0。 */
function roleSummary(role: StackRole): string {
  const image = typeof role['image'] === 'string' ? role['image'].trim() : ''
  const slash = image.lastIndexOf('/')
  const parts = [image ? image.slice(slash + 1) : '—']
  const replicas = role['replicas']
  const pods = role['podsPerInstance']
  if (typeof replicas === 'number' && typeof pods === 'number') parts.push(`${replicas} × ${pods}`)
  return parts.join(' · ')
}

/** 资源表的一行：窄容器两列（键 + 操作一行，requests / limits 一行），宽容器四列对齐。 */
const RESOURCE_ROW =
  'grid grid-cols-2 gap-x-2 gap-y-1 @md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_2rem] @md:items-center'
/** 行内单元格的落位（窄 / 宽两套）。 */
const CELL_KEY = 'col-start-1 min-w-0'
const CELL_ACTION = 'col-start-2 row-start-1 justify-self-end @md:col-start-4'
const CELL_REQUESTS = 'col-start-1 row-start-2 flex min-w-0 flex-col gap-1 @md:contents'
const CELL_LIMITS = 'col-start-2 row-start-2 flex min-w-0 flex-col gap-1 @md:contents'
/** 窄容器下单元格自带的小标签；宽容器有表头，它只留给读屏。 */
const CELL_CAPTION = 'text-2xs text-fg-3 @md:sr-only'

export function StackRolesEditor({
  roles,
  values,
  commit,
  testId,
  example,
}: {
  roles: StackRole[]
  /** 顶层值（改名时要同步 gang / service.role / monitoring.roles 里的引用） */
  values: Record<string, unknown>
  commit: (changes: YamlChange[]) => void
  testId: string
  /** runner.yaml placeholder 解析出的示例（示例值与「按示例补全」的数据来源） */
  example: StackExample | null
}) {
  const toast = useToast()
  const [selected, setSelected] = useState(0)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [newPort, setNewPort] = useState('')
  const [newFilePath, setNewFilePath] = useState('')
  const [newResourceKey, setNewResourceKey] = useState('')
  const [newRequests, setNewRequests] = useState('')
  const [newLimits, setNewLimits] = useState('')
  const [resourceError, setResourceError] = useState<string | null>(null)

  const index = Math.min(selected, Math.max(roles.length - 1, 0))
  const role = roles[index]
  const roleNames = roles.map((item) => item.name)

  const rolePath = (key: string): YamlPath => ['roles', index, key]

  const addRole = () => {
    let name = `role-${roles.length + 1}`
    let suffix = roles.length + 1
    while (roleNames.includes(name)) {
      suffix += 1
      name = `role-${suffix}`
    }
    commit([{ path: ['roles', roles.length], value: { name } }])
    setSelected(roles.length)
  }

  const removeRole = (target: number) => {
    commit([{ path: ['roles', target], value: undefined }])
    setSelected(0)
  }

  const moveRole = (target: number, delta: number) => {
    const next = target + delta
    if (next < 0 || next >= roles.length) return
    commit([
      { path: ['roles', target], value: roles[next] },
      { path: ['roles', next], value: roles[target] },
    ])
    setSelected(next)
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
  const resourceKeyListId = `${testId}-resource-keys`

  /** 按示例补全**当前角色缺失**的键（已填的不覆盖）。 */
  const fillFromExample = (target: StackRole) => {
    if (!exampleRole) return
    const changes: YamlChange[] = []
    for (const key of ROLE_FILL_KEYS) {
      if (target[key] !== undefined && target[key] !== null && target[key] !== '') continue
      const value = exampleRole[key]
      if (value === undefined) continue
      changes.push({ path: rolePath(key), value })
    }
    if (changes.length === 0) {
      toast({ title: '这个角色已经填全了', description: '示例里没有可补的字段', tone: 'ok' })
      return
    }
    commit(changes)
  }

  if (!role) {
    return (
      <div className="flex flex-col gap-2" data-testid={testId}>
        <p className="text-xs text-fg-3">还没有角色。空白方案从零个角色开始。</p>
        <Button size="sm" variant="ghost" icon={<Plus className="size-3" aria-hidden />} data-testid={`${testId}-add-role`} onClick={addRole}>
          添加角色
        </Button>
      </div>
    )
  }

  const http = isPlainObject(role['http']) ? role['http'] : {}
  const ports = Array.isArray(http['ports']) ? (http['ports'] as unknown[]) : []
  const resources = isPlainObject(role['resources']) ? role['resources'] : {}
  const requests = isPlainObject(resources['requests']) ? resources['requests'] : {}
  const limits = isPlainObject(resources['limits']) ? resources['limits'] : {}
  const resourceKeys = [...new Set([...Object.keys(requests), ...Object.keys(limits)])]
  const files = isPlainObject(role['files']) ? role['files'] : {}
  const script = role['script']
  const dependencies = Array.isArray(role['dependencies']) ? (role['dependencies'] as unknown[]) : []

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

  const editor = (
    <div className="@container flex min-w-0 flex-col gap-4">
      {/* 角色操作：换序 / 删除 / 按示例补全 */}
      <div className="flex flex-wrap items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          className={STACK_ROW_ACTION_CLASS}
          aria-label="上移角色"
          title="上移角色"
          disabled={index === 0}
          onClick={() => moveRole(index, -1)}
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
          onClick={() => moveRole(index, 1)}
        >
          <ArrowDown aria-hidden />
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`删除角色 ${role.name}`}
          data-testid={`${testId}-remove-role`}
          onClick={() => removeRole(index)}
        >
          删除角色
        </Button>
        {exampleRole ? (
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            data-testid={`${testId}-fill-from-example`}
            title="用实测跑通的示例值补全这个角色还没填的字段（已填的不覆盖）"
            onClick={() => fillFromExample(role)}
          >
            按示例补全这个角色
          </Button>
        ) : null}
      </div>

      <StackSection title="基本信息">
        <StackGrid className="@2xl:grid-cols-3">
          <StackField
            label={copy('name').label}
            required
            hint={copy('name').hint}
            hintName="roles[].name"
            className="col-span-2 @2xl:col-span-1"
          >
            <Input
              aria-label="角色名"
              data-testid={`${testId}-field-name`}
              value={role.name}
              placeholder={examplePlaceholder(undefined, copy('name').placeholder)}
              onChange={(event) => renameRole(role.name, event.target.value)}
            />
          </StackField>
          <StackField
            label={copy('image').label}
            required
            hint={copy('image').hint}
            hintName="roles[].image"
            controlId={`${testId}-field-image`}
            className="col-span-2"
          >
            <div className="flex gap-1.5">
              <Input
                id={`${testId}-field-image`}
                aria-label="镜像"
                data-testid={`${testId}-field-image`}
                className="flex-1"
                value={String(role['image'] ?? '')}
                placeholder={examplePlaceholder(exampleText('image'), copy('image').placeholder)}
                onChange={(event) => commit([{ path: rolePath('image'), value: event.target.value }])}
              />
              <Button size="sm" variant="ghost" data-testid={`${testId}-pick-image`} onClick={() => setPickerOpen(true)}>
                从镜像仓选择
              </Button>
            </div>
          </StackField>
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
      </StackSection>

      <StackSection title="运行与端口" className="border-t border-line-soft pt-4">
        <StackGrid>
          <StackField label={copy('launch').label} hint={copy('launch').hint} hintName="roles[].launch">
            <Select
              aria-label="脚本调用方式"
              value={typeof role['launch'] === 'string' ? (role['launch'] as string) : ''}
              onChange={(event) =>
                commit([{ path: rolePath('launch'), value: event.target.value === '' ? undefined : event.target.value }])
              }
            >
              <option value="">（不写，继承默认 direct）</option>
              {LAUNCH_OPTIONS.map((option) => (
                <option key={option} value={option}>{option}</option>
              ))}
            </Select>
          </StackField>
          <StackField label={copy('servingPods').label} hint={copy('servingPods').hint} hintName="roles[].http.servingPods">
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
                <option key={option} value={option}>{option}</option>
              ))}
            </Select>
          </StackField>
        </StackGrid>

        <StackField group label={copy('http').label} hint={copy('http').hint} hintName="roles[].http.ports">
          <div className="flex flex-col gap-1.5">
            {ports.map((port, portIndex) => (
              <div key={`port-${portIndex}`} className="flex items-center gap-1.5">
                <Input
                  aria-label={`端口 ${portIndex + 1}`}
                  className="w-28"
                  inputMode="numeric"
                  value={String(port ?? '')}
                  onChange={(event) => {
                    const numeric = Number(event.target.value)
                    if (event.target.value.trim() === '' || Number.isNaN(numeric)) return
                    commit([{ path: [...rolePath('http'), 'ports', portIndex], value: numeric }])
                  }}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  className={STACK_ROW_ACTION_CLASS}
                  aria-label={`移除端口 ${portIndex + 1}`}
                  title={`移除端口 ${portIndex + 1}`}
                  onClick={() => commit([{ path: [...rolePath('http'), 'ports', portIndex], value: undefined }])}
                >
                  <Trash2 aria-hidden />
                </Button>
              </div>
            ))}
            <div className="flex items-center gap-1.5">
              <Input
                aria-label="新端口"
                className="w-28"
                inputMode="numeric"
                placeholder={examplePlaceholder(examplePorts.length > 0 ? String(examplePorts[0]) : undefined, copy('http').placeholder)}
                value={newPort}
                onChange={(event) => setNewPort(event.target.value)}
              />
              <Button
                size="sm"
                variant="ghost"
                data-testid={`${testId}-add-port`}
                onClick={() => {
                  const numeric = Number(newPort)
                  if (newPort.trim() === '' || Number.isNaN(numeric)) return
                  commit([{ path: [...rolePath('http'), 'ports', ports.length], value: numeric }])
                  setNewPort('')
                }}
              >
                添加端口
              </Button>
            </div>
          </div>
        </StackField>
      </StackSection>

      <StackSection
        title={copy('resources').label}
        hint={copy('resources').hint}
        hintName="roles[].resources"
        className="border-t border-line-soft pt-4"
      >
        {/* requests 与 limits 合成一张表：同一资源键一行，新增行与已有行同一套列宽 */}
        <div className="flex flex-col gap-1.5">
          <div className={cn(RESOURCE_ROW, 'hidden @md:grid')} aria-hidden>
            <span className="text-2xs text-fg-3">资源键</span>
            <span className="text-2xs text-fg-3">requests（申请量）</span>
            <span className="text-2xs text-fg-3">limits（上限）</span>
            <span />
          </div>
          {resourceKeys.length === 0 ? (
            <p className="text-2xs text-fg-3">还没有资源行。不填则继承 podDefaults。</p>
          ) : null}
          {resourceKeys.map((key) => (
            <div key={key} className={RESOURCE_ROW}>
              <code className={cn(CELL_KEY, 'truncate font-mono text-2xs text-fg-2')} title={key}>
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
                <Input
                  aria-label={`requests ${key} 数量`}
                  value={String(requests[key] ?? '')}
                  onChange={(event) => setResource('requests', key, event.target.value)}
                />
              </label>
              <label className={CELL_LIMITS}>
                <span className={CELL_CAPTION}>limits</span>
                <Input
                  aria-label={`limits ${key} 数量`}
                  value={String(limits[key] ?? '')}
                  onChange={(event) => setResource('limits', key, event.target.value)}
                />
              </label>
            </div>
          ))}

          {/* 新增行：键（常用键候选）+ requests + limits + 添加 */}
          <div className={RESOURCE_ROW}>
            <Input
              aria-label="新资源键"
              list={resourceKeyListId}
              className={CELL_KEY}
              placeholder="资源键，如 huawei.com/Ascend910"
              value={newResourceKey}
              onChange={(event) => setNewResourceKey(event.target.value)}
            />
            <datalist id={resourceKeyListId}>
              {resourceKeySuggestions.map((key) => (
                <option key={key} value={key} />
              ))}
            </datalist>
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
              <Input
                aria-label="requests 新资源数量"
                placeholder='如 "8"、256Gi'
                value={newRequests}
                onChange={(event) => setNewRequests(event.target.value)}
              />
            </label>
            <label className={CELL_LIMITS}>
              <span className={CELL_CAPTION}>limits</span>
              <Input
                aria-label="limits 新资源数量"
                placeholder='如 "8"、256Gi'
                value={newLimits}
                onChange={(event) => setNewLimits(event.target.value)}
              />
            </label>
          </div>
          {resourceError ? (
            <p role="alert" className="text-2xs leading-4 text-danger-text">
              {resourceError}
            </p>
          ) : null}
        </div>
      </StackSection>

      <StackSection title="启动与文件" className="border-t border-line-soft pt-4">
        {isPlainObject(script) ? (
          <StackGrid>
            {(['leader', 'worker'] as const).map((slot) => (
              <StackField
                key={slot}
                label={`${slot} 启动脚本路径`}
                hint={copy('script').hint}
                hintName={`roles[].script.${slot}`}
              >
                <Input
                  aria-label={`${slot} 启动脚本路径`}
                  placeholder={examplePlaceholder(`/uc-stack/${slot}.sh`)}
                  value={String(script[slot] ?? '')}
                  onChange={(event) => commit([{ path: [...rolePath('script'), slot], value: event.target.value }])}
                />
              </StackField>
            ))}
          </StackGrid>
        ) : (
          <StackField label="启动脚本路径" hint={copy('script').hint} hintName="roles[].script">
            <Input
              aria-label="启动脚本路径"
              data-testid={`${testId}-field-script`}
              placeholder={examplePlaceholder(exampleText('script'), copy('script').placeholder)}
              value={typeof script === 'string' ? script : ''}
              onChange={(event) => commit([{ path: rolePath('script'), value: event.target.value }])}
            />
          </StackField>
        )}

        <StackField group label={copy('files').label} hint={copy('files').hint} hintName="roles[].files">
          <div className="flex flex-col gap-2">
            {Object.entries(files).map(([path, body]) => (
              <div key={path} className="flex flex-col gap-1">
                <div className="flex items-center gap-1.5">
                  <code className="min-w-0 flex-1 truncate font-mono text-2xs text-fg-2" title={path}>
                    {path}
                  </code>
                  <Button
                    size="sm"
                    variant="ghost"
                    className={STACK_ROW_ACTION_CLASS}
                    aria-label={`删除文件 ${path}`}
                    title={`删除文件 ${path}`}
                    onClick={() => commit([{ path: [...rolePath('files'), path], value: undefined }])}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                </div>
                <Textarea
                  aria-label={`文件 ${path} 正文`}
                  rows={6}
                  className="font-mono text-xs"
                  value={String(body ?? '')}
                  onChange={(event) => commit([{ path: [...rolePath('files'), path], value: event.target.value }])}
                />
              </div>
            ))}
            <div className="flex items-center gap-1.5">
              <Input
                aria-label="新文件路径"
                className="flex-1"
                placeholder={copy('files').placeholder}
                value={newFilePath}
                onChange={(event) => setNewFilePath(event.target.value)}
              />
              <Button
                size="sm"
                variant="ghost"
                data-testid={`${testId}-add-file`}
                onClick={() => {
                  const path = newFilePath.trim()
                  if (!path) return
                  commit([{ path: [...rolePath('files'), path], value: '#!/usr/bin/env bash\n' }])
                  setNewFilePath('')
                }}
              >
                添加文件
              </Button>
            </div>
          </div>
        </StackField>

        <StackField group label={copy('dependencies').label} hint={copy('dependencies').hint} hintName="roles[].dependencies">
          <StackChecks>
            {roleNames
              .filter((name) => name !== role.name)
              .map((name) => (
                <StackCheck
                  key={name}
                  checked={dependencies.includes(name)}
                  onChange={(checked) => {
                    const next = checked ? [...dependencies, name] : dependencies.filter((item) => item !== name)
                    commit([{ path: rolePath('dependencies'), value: next }])
                  }}
                >
                  {name}
                </StackCheck>
              ))}
            {roleNames.length <= 1 ? <span className="text-2xs text-fg-3">只有这一个角色，无可依赖对象</span> : null}
          </StackChecks>
        </StackField>
      </StackSection>

      {/* 其余角色字段：没有专用控件的键走通用字段树，默认折叠 */}
      <details className="border-t border-line-soft pt-4" data-testid={`${testId}-role-other`}>
        <summary className="cursor-pointer text-xs text-fg-2">角色其他字段（storage / affinity / 其他扩展键）</summary>
        <div className="mt-2">
          <StackFieldTree
            name={`roles[${index}]`}
            path={['roles', index]}
            value={role}
            commit={commit}
            excluded={MANAGED_ROLE_KEYS}
            root
            testId={`${testId}-role-tree`}
          />
        </div>
      </details>
    </div>
  )

  return (
    <div
      className={cn(
        'flex flex-col gap-3',
        // 多角色 + 宽容器：左侧角色列表 + 右侧编辑区；单角色或窄容器：横向 tab，编辑区占满
        roles.length > 1 && '@2xl:grid @2xl:grid-cols-[10rem_minmax(0,1fr)] @2xl:items-start @2xl:gap-4',
      )}
      data-testid={testId}
    >
      <div
        className={cn(
          'flex flex-wrap items-center gap-1.5',
          roles.length > 1 && '@2xl:sticky @2xl:top-2 @2xl:flex-col @2xl:items-stretch',
        )}
      >
        {roles.map((item, i) => (
          <button
            key={`${item.name}-${i}`}
            type="button"
            aria-pressed={i === index}
            data-testid={`${testId}-role-${i}`}
            className={cn(
              'flex min-w-0 flex-col items-start gap-0.5 rounded-md border px-2 py-1 text-left',
              i === index
                ? 'border-transparent bg-primary-chip text-primary-text'
                : 'border-line text-fg-2 hover:bg-line-soft',
            )}
            onClick={() => setSelected(i)}
          >
            <span className="max-w-full truncate font-mono text-xs">{item.name}</span>
            <span
              className={cn(
                'hidden max-w-full truncate text-2xs @2xl:block',
                i === index ? 'text-primary-text/80' : 'text-fg-3',
              )}
            >
              {roleSummary(item)}
            </span>
          </button>
        ))}
        <Button
          size="sm"
          variant="ghost"
          className="@2xl:w-full"
          icon={<Plus className="size-3" aria-hidden />}
          data-testid={`${testId}-add-role`}
          onClick={addRole}
        >
          添加角色
        </Button>
      </div>

      {editor}

      <StackImagePicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={(imageRef) => commit([{ path: rolePath('image'), value: imageRef }])}
      />
    </div>
  )
}
