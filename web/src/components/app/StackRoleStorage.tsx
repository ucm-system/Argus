import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input, Select } from '@/components/ui/input'
import { ParamHelp } from '@/components/app/param-field-shared'
import { StackCheck, StackChipToggle, StackField } from '@/components/app/stack-form'
import type { StackRole, YamlChange, YamlPath } from '@/lib/yaml-doc'

/**
 * 角色的存储挂载（`roles[].storage`）：每个挂载是「卷名 + 容器内路径 + 一种卷来源」。
 *
 * 覆盖 7 种卷来源的常用字段；来源里不认识的参数原样保留，不认识的来源整条留给「其他字段」的字段树。
 * 提交仍是往同一份原文上打 `YamlChange`：**只写真正改动的键**——没动过的字段连原值与原类型
 * （显式空串、数字、空数组、`readOnly: false`）一起保留，因为缺省与显式空值在上游语义不同。
 */

interface SourceField {
  key: string
  required?: boolean
  placeholder?: string
}

/** 卷来源 → 字段（字段名就是 YAML 键；`csi.x` 表示 `csi` 下的 `x`） */
const SOURCES: Record<string, SourceField[] | undefined> = {
  emptyDir: [
    { key: 'medium', placeholder: 'Memory' },
    { key: 'sizeLimit', placeholder: '32Gi' },
  ],
  hostPath: [
    { key: 'path', required: true, placeholder: '/data/models' },
    { key: 'type', placeholder: 'Directory' },
  ],
  nfs: [
    { key: 'server', required: true, placeholder: '192.168.3.6' },
    { key: 'path', required: true, placeholder: '/public_model' },
  ],
  persistentVolumeClaim: [{ key: 'claimName', required: true, placeholder: 'model-weights' }],
  dynamicPVC: [
    { key: 'storageClass', placeholder: '留空用集群默认' },
    { key: 'pvcStorage', required: true, placeholder: '10Ti' },
    { key: 'pvcAccessMode' },
  ],
  staticPVC: [
    { key: 'pvcStorage', required: true, placeholder: '1Ti' },
    { key: 'storageClass' },
    { key: 'csi.driver', required: true },
    { key: 'csi.volumeHandle', required: true },
    { key: 'pvcAccessMode' },
    { key: 'reclaimPolicy', placeholder: 'Retain' },
  ],
  csi: [
    { key: 'driver', required: true },
    { key: 'fsType', placeholder: 'ext4' },
  ],
}

const ACCESS_MODES = ['ReadWriteOnce', 'ReadOnlyMany', 'ReadWriteMany', 'ReadWriteOncePod'] as const
const ACCESS_MODE_SHORT: Record<string, string> = {
  ReadWriteOnce: 'RWO',
  ReadOnlyMany: 'ROX',
  ReadWriteMany: 'RWX',
  ReadWriteOncePod: 'RWOP',
}
const ACCESS_MODE_HINT =
  '卷的访问模式，可多选。ReadWriteOnce 单节点读写；ReadOnlyMany 多节点只读；ReadWriteMany 多节点读写；ReadWriteOncePod 单 Pod 读写。一个都不选 = 不写这个键。'
const READ_ONLY_HINT = '挂载到容器里时只读。与 pvcAccessMode 无关；不勾 = 不写这个键。'

type Mount = Record<string, unknown>
type Scope = 'whole' | 'subPath' | 'subPathExpr'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 挂载用的卷来源（第一个认识的来源键）；都不认识返回 undefined。 */
function sourceOf(mount: Mount): string | undefined {
  return Object.keys(SOURCES).find((key) => Object.prototype.hasOwnProperty.call(mount, key))
}

function canEdit(mount: Mount): boolean {
  const type = sourceOf(mount)
  return type !== undefined && isPlainObject(mount[type])
}

/**
 * `roles[].storage` 是否由专用控件接管：
 * 未声明 → 接管（页面只给「添加挂载」入口）；是挂载列表且每条的来源都认识 → 接管；
 * 列表里有不认识的来源（configMap / secret / projected …）或结构不是挂载列表 → 交回通用字段树。
 */
export function canEditStorage(storage: unknown): boolean {
  if (storage === undefined) return true
  return Array.isArray(storage) && storage.every((mount) => isPlainObject(mount) && canEdit(mount))
}

/** 列表里的一行来源摘要：`nfs · 192.168.3.6:/public_model`、`dynamicPVC · a800 · 10Ti · RWX`。 */
function sourceSummary(mount: Mount): string {
  const type = sourceOf(mount)
  if (!type || !isPlainObject(mount[type])) return '不认识的来源，到「Pod 设置 → 其他字段」修改'
  const spec = mount[type] as Record<string, unknown>
  const text = (key: string): string | undefined => {
    const value = spec[key]
    return value === undefined || value === null || value === '' ? undefined : String(value)
  }
  if (type === 'nfs') return ['nfs', [text('server'), text('path')].filter(Boolean).join(':')].filter(Boolean).join(' · ')
  if (type === 'persistentVolumeClaim') return ['persistentVolumeClaim', text('claimName')].filter(Boolean).join(' · ')
  const modes = Array.isArray(spec['pvcAccessMode']) ? (spec['pvcAccessMode'] as unknown[]).map(String) : []
  return [
    type,
    type === 'staticPVC' ? (isPlainObject(spec['csi']) ? String(spec['csi']['volumeHandle'] ?? '') || undefined : undefined) : text('path') ?? text('driver'),
    text('storageClass'),
    text('medium'),
    text('pvcStorage') ?? text('sizeLimit'),
    modes.map((mode) => ACCESS_MODE_SHORT[mode] ?? mode).join(' '),
  ]
    .filter(Boolean)
    .join(' · ')
}

/** 只写变化的键（没动过的键与注释原样保留）。 */
function diffObject(path: YamlPath, before: Mount, after: Mount): YamlChange[] {
  const changes: YamlChange[] = []
  for (const key of Object.keys(after)) {
    const next = after[key]
    const prev = before[key]
    if (isPlainObject(next) && isPlainObject(prev)) {
      changes.push(...diffObject([...path, key], prev, next))
      continue
    }
    if (JSON.stringify(next) !== JSON.stringify(prev)) changes.push({ path: [...path, key], value: next })
  }
  for (const key of Object.keys(before)) {
    if (!(key in after)) changes.push({ path: [...path, key], value: undefined })
  }
  return changes
}

const DNS_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/

interface Draft {
  name: string
  mountPath: string
  type: string
  /** 来源字段的当前输入：标量是文本，pvcAccessMode 是选中的模式列表 */
  fields: Record<string, string | string[]>
  /** 来源字段的原始值（未改动时原样写回，保留类型与显式空值） */
  orig: Record<string, unknown>
  scope: Scope
  subPath: string
  subPathExpr: string
  readOnly: boolean
  /** 来源里不认识的参数：原样带回 */
  extra: Mount
}

function scopeOf(mount: Mount): Scope {
  return mount['subPathExpr'] !== undefined ? 'subPathExpr' : mount['subPath'] !== undefined ? 'subPath' : 'whole'
}

function draftFrom(mount: Mount, type: string): Draft {
  const spec = isPlainObject(mount[type]) ? (mount[type] as Mount) : {}
  const fields: Draft['fields'] = {}
  const orig: Draft['orig'] = {}
  const extra: Mount = { ...spec }
  for (const field of SOURCES[type] ?? []) {
    const [outer = field.key, inner] = field.key.split('.')
    const value = inner ? (isPlainObject(spec[outer]) ? spec[outer][inner] : undefined) : spec[outer]
    if (inner && isPlainObject(extra[outer])) {
      const rest = { ...(extra[outer] as Mount) }
      delete rest[inner]
      if (Object.keys(rest).length === 0) delete extra[outer]
      else extra[outer] = rest
    } else if (!inner) {
      delete extra[outer]
    }
    orig[field.key] = value
    fields[field.key] = Array.isArray(value) ? value.map(String) : value === undefined || value === null ? '' : String(value)
  }
  return {
    name: typeof mount['name'] === 'string' ? mount['name'] : '',
    mountPath: typeof mount['mountPath'] === 'string' ? mount['mountPath'] : '',
    type,
    fields,
    orig,
    scope: scopeOf(mount),
    subPath: typeof mount['subPath'] === 'string' ? mount['subPath'] : '',
    subPathExpr: typeof mount['subPathExpr'] === 'string' ? mount['subPathExpr'] : '',
    readOnly: mount['readOnly'] === true,
    extra,
  }
}

export function StackRoleStorage({
  role,
  rolePath,
  commit,
  testId,
}: {
  role: StackRole
  rolePath: (key: string) => YamlPath
  /** 返回是否写入成功：失败时弹窗保持打开，草稿不丢 */
  commit: (changes: YamlChange[]) => boolean
  testId: string
}) {
  const [editing, setEditing] = useState<number | 'new' | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [error, setError] = useState('')

  const storage = role['storage']
  const inherited = storage === undefined
  const entries: Mount[] | null = Array.isArray(storage) && storage.every(isPlainObject) ? (storage as Mount[]) : null
  const path = rolePath('storage')

  const list = entries ?? []
  const pos = typeof editing === 'number' ? editing : list.length
  const original = list[pos] ?? {}

  const open = (target: number | 'new') => {
    const base = target === 'new' ? {} : (list[target] ?? {})
    setDraft(draftFrom(base, sourceOf(base) ?? 'emptyDir'))
    setError('')
    setEditing(target)
  }
  const close = () => {
    setEditing(null)
    setDraft(null)
    setError('')
  }
  const patch = (next: Partial<Draft>) => setDraft((prev) => (prev ? { ...prev, ...next } : prev))

  const save = (mount: Mount) => {
    if (list.some((item, i) => i !== pos && (item['name'] === mount['name'] || item['mountPath'] === mount['mountPath']))) {
      setError('当前角色已有同名卷或相同的 mountPath。')
      return
    }
    const changes = editing === 'new' ? [{ path: [...path, list.length], value: mount }] : diffObject([...path, pos], original, mount)
    // 没改动就关；有改动但没写进去（锚点共享等）就保持打开，让用户看到提示后再决定
    if (changes.length > 0 && !commit(changes)) return
    close()
  }

  const apply = () => {
    if (!draft) return
    const name = draft.name.trim()
    const mountPath = draft.mountPath.trim()
    if (!DNS_NAME.test(name) || name.length > 63) {
      setError('name 须为不超过 63 个字符的小写字母、数字或 -。')
      return
    }
    if (!mountPath.startsWith('/') || mountPath.split('/').includes('..')) {
      setError('mountPath 须为绝对路径。')
      return
    }

    const spec: Mount = { ...draft.extra }
    const setNested = (key: string, value: unknown) => {
      const [outer = key, inner] = key.split('.')
      if (inner) spec[outer] = { ...(isPlainObject(spec[outer]) ? spec[outer] : {}), [inner]: value }
      else spec[outer] = value
    }
    for (const field of SOURCES[draft.type] ?? []) {
      const orig = draft.orig[field.key]
      const input = draft.fields[field.key]
      if (field.key === 'pvcAccessMode') {
        const modes = Array.isArray(input) ? input : input ? [input] : []
        const origModes = Array.isArray(orig) ? (orig as unknown[]).map(String) : []
        if (JSON.stringify(modes) === JSON.stringify(origModes)) {
          // 没动：原样保留（包括显式空数组）；原来就没有就不写
          if (orig !== undefined) spec[field.key] = orig
        } else if (modes.length > 0) {
          spec[field.key] = modes
        }
        continue
      }
      const text = String(input ?? '').trim()
      if (!text && field.required) {
        setError(`请填写 ${field.key}。`)
        return
      }
      const origText = orig === undefined || orig === null ? '' : String(orig).trim()
      if (text === origText) {
        // 没动：原值原类型写回（显式空串 / 数字都保留）；原来就没有就不写
        if (orig !== undefined) setNested(field.key, orig)
        continue
      }
      if (!text) {
        continue // 用户清空了：不写 → diffObject 删掉该键
      }
      setNested(field.key, text)
    }

    const mount: Mount = { ...original }
    if (name !== String(original['name'] ?? '')) mount['name'] = name
    if (mountPath !== String(original['mountPath'] ?? '')) mount['mountPath'] = mountPath
    for (const key of Object.keys(SOURCES)) delete mount[key]
    mount[draft.type] = spec
    if (draft.scope !== scopeOf(original)) {
      delete mount['subPath']
      delete mount['subPathExpr']
    }
    if (draft.scope !== 'whole') {
      const text = draft[draft.scope].trim()
      if (!text) {
        setError(`请填写 ${draft.scope}，或选择挂载整个卷。`)
        return
      }
      if (text !== String(original[draft.scope] ?? '').trim()) mount[draft.scope] = text
    }
    // readOnly：显式 false 与缺省不同——没改就保留原样
    if (draft.readOnly !== (original['readOnly'] === true)) mount['readOnly'] = draft.readOnly
    save(mount)
  }

  if (!inherited && entries === null) {
    return (
      <p className="text-xs text-fg-3" data-testid={`${testId}-storage-invalid`}>
        storage 不是「挂载列表」，到「Pod 设置 → 其他字段」修改。
      </p>
    )
  }

  return (
    <div className="flex flex-col gap-2" data-testid={`${testId}-storage`}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs text-fg-3">
          {inherited ? '未声明：沿用默认挂载。' : list.length === 0 ? '空列表：不挂载业务卷。' : `已声明 ${list.length} 个挂载。`}
        </p>
        <Button size="sm" variant="ghost" className="ml-auto" data-testid={`${testId}-storage-add`} onClick={() => open('new')}>
          添加挂载
        </Button>
        {inherited ? (
          <Button size="sm" variant="ghost" onClick={() => commit([{ path, value: [] }])}>
            不挂载业务卷
          </Button>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => commit([{ path, value: undefined }])}>
            恢复继承
          </Button>
        )}
      </div>
      {inherited ? <p className="text-2xs text-fg-3">声明后会替换默认挂载，只保留这里列出的卷。</p> : null}

      {list.length > 0 ? (
        <ul className="flex flex-col divide-y divide-line-soft">
          {list.map((mount, i) => {
            const name = String(mount['name'] ?? '')
            return (
              <li key={`${name}-${i}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                <code className="font-mono text-xs text-fg">{name || '—'}</code>
                <code className="font-mono text-xs text-fg-2">{String(mount['mountPath'] ?? '—')}</code>
                <span className="min-w-0 flex-1 truncate text-xs text-fg-3" title={sourceSummary(mount)}>
                  {sourceSummary(mount)}
                </span>
                {canEdit(mount) ? (
                  <Button size="sm" variant="ghost" aria-label={`编辑挂载 ${name}`} onClick={() => open(i)}>
                    编辑
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`移除挂载 ${name}`}
                  onClick={() => commit([{ path: [...path, i], value: undefined }])}
                >
                  移除
                </Button>
              </li>
            )
          })}
        </ul>
      ) : null}

      {draft ? (
        <Dialog
          open
          onClose={close}
          title={editing === 'new' ? '添加挂载' : `编辑挂载 ${String(original['name'] ?? '')}`}
          size="md"
          initialFocus="field"
          footer={
            <>
              <Button size="sm" variant="ghost" onClick={close}>
                取消
              </Button>
              <Button size="sm" variant="primary" data-testid={`${testId}-storage-save`} onClick={apply}>
                保存
              </Button>
            </>
          }
        >
          {/* 弹窗走 Portal 挂到 body，没有 @container 可依赖：用视口断点 */}
          <div className="flex flex-col gap-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <StackField label="name" required>
                <Input
                  aria-label="挂载 name"
                  placeholder="models"
                  value={draft.name}
                  onChange={(event) => patch({ name: event.target.value })}
                />
              </StackField>
              <StackField label="mountPath" required>
                <Input
                  aria-label="挂载 mountPath"
                  placeholder="/mnt/model"
                  value={draft.mountPath}
                  onChange={(event) => patch({ mountPath: event.target.value })}
                />
              </StackField>
            </div>

            <span className="flex items-center gap-1">
              <StackCheck checked={draft.readOnly} onChange={(checked) => patch({ readOnly: checked })}>
                readOnly
              </StackCheck>
              <ParamHelp name="readOnly" text={READ_ONLY_HINT} />
            </span>

            <StackField label="卷来源">
              <Select
                aria-label="卷来源"
                value={draft.type}
                onChange={(event) => {
                  // 换来源：旧来源的参数不带过来
                  patch({ type: event.target.value, fields: {}, orig: {}, extra: {} })
                }}
              >
                {Object.keys(SOURCES).map((key) => (
                  <option key={key} value={key}>{key}</option>
                ))}
              </Select>
            </StackField>

            <div className="grid gap-3 sm:grid-cols-2">
              {(SOURCES[draft.type] ?? []).map((field) =>
                field.key === 'pvcAccessMode' ? (
                  <StackField key={field.key} group label={field.key} hint={ACCESS_MODE_HINT} className="sm:col-span-2">
                    <div className="flex flex-wrap gap-1.5">
                      {ACCESS_MODES.map((mode) => {
                        const selected = Array.isArray(draft.fields[field.key]) ? (draft.fields[field.key] as string[]) : []
                        return (
                          <StackChipToggle
                            key={mode}
                            checked={selected.includes(mode)}
                            onChange={(checked) =>
                              patch({
                                fields: {
                                  ...draft.fields,
                                  [field.key]: checked ? [...selected, mode] : selected.filter((item) => item !== mode),
                                },
                              })
                            }
                          >
                            {mode}
                          </StackChipToggle>
                        )
                      })}
                    </div>
                  </StackField>
                ) : (
                  <StackField key={field.key} label={field.key} required={field.required}>
                    <Input
                      aria-label={`${draft.type} ${field.key}`}
                      placeholder={draft.orig[field.key] === '' ? '显式空串：保持不动即保留' : field.placeholder}
                      value={String(draft.fields[field.key] ?? '')}
                      onChange={(event) => patch({ fields: { ...draft.fields, [field.key]: event.target.value } })}
                    />
                  </StackField>
                ),
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <StackField label="挂载内容">
                <Select aria-label="挂载内容" value={draft.scope} onChange={(event) => patch({ scope: event.target.value as Scope })}>
                  <option value="whole">整个卷</option>
                  <option value="subPath">subPath</option>
                  <option value="subPathExpr">subPathExpr</option>
                </Select>
              </StackField>
              {draft.scope !== 'whole' ? (
                <StackField label={draft.scope} required>
                  <Input
                    aria-label={`挂载 ${draft.scope}`}
                    placeholder={draft.scope === 'subPath' ? 'models/qwen' : 'logs/$(POD_NAME)'}
                    value={draft[draft.scope]}
                    onChange={(event) =>
                      draft.scope === 'subPath' ? patch({ subPath: event.target.value }) : patch({ subPathExpr: event.target.value })
                    }
                  />
                </StackField>
              ) : null}
            </div>

            {error ? (
              <p role="alert" className="text-xs text-danger-text">
                {error}
              </p>
            ) : null}
          </div>
        </Dialog>
      ) : null}
    </div>
  )
}
