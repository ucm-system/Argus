import { useState } from 'react'
import { ArrowDown, ArrowUp, Check, MoreHorizontal, Plus } from 'lucide-react'
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu'
import { Button } from '@/components/ui/button'
import { Input, Select, Textarea } from '@/components/ui/input'
import { ParamHelp } from '@/components/app/param-field-shared'
import { cn } from '@/lib/utils'
import { formatPath, type YamlChange, type YamlPath } from '@/lib/yaml-doc'

/**
 * 通用字段树（D-90，版面按 #405 收紧）：结构化视图里**没有专用控件**的字段都走这里。
 *
 * 语义（与 Genet 的 Stack 向导一致）：
 * - 增删键 / 列表项，切换类型（切换会**重置**该节点的值为该类型的初值）；
 * - **删除 = 恢复继承**（键从文档里消失，chart 默认值重新生效）；写 `null` / `{}` / `[]`
 *   是**显式值**，两者不同；
 * - 列表项可上移 / 下移（顺序对端口、挂载、启动顺序有意义）。
 *
 * 版面：标量是「名字 + 控件」一行；对象 / 列表用一条缩进线带出子节点，不再每层套边框；
 * 类型切换与删除收进行尾的小菜单。它只发出 `YamlChange`，由上层统一打到 YAML AST 上
 * （注释 / 锚点 / 键序不丢）。
 */

export type FieldKind = 'string' | 'number' | 'boolean' | 'map' | 'list' | 'null'

const KIND_OPTIONS: Array<{ value: FieldKind; label: string }> = [
  { value: 'string', label: '文本' },
  { value: 'number', label: '数字' },
  { value: 'boolean', label: '布尔' },
  { value: 'map', label: '对象' },
  { value: 'list', label: '列表' },
  { value: 'null', label: 'null' },
]

export function valueKind(value: unknown): FieldKind {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'list'
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'number') return 'number'
  if (typeof value === 'object') return 'map'
  return 'string'
}

function initialValue(kind: FieldKind): unknown {
  switch (kind) {
    case 'string':
      return ''
    case 'number':
      return 0
    case 'boolean':
      return false
    case 'map':
      return {}
    case 'list':
      return []
    case 'null':
      return null
  }
}

const MENU_ITEM =
  'flex cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1.5 text-xs text-fg-2 outline-none ' +
  'data-[highlighted]:bg-surface-2 data-[highlighted]:text-fg'

export interface StackFieldTreeProps {
  /** 展示名（字段名或「其他方案字段」这类标题） */
  name: string
  /** 该节点在文档里的路径；根节点传 [] */
  path: YamlPath
  value: unknown
  commit: (changes: YamlChange[]) => boolean
  /** 该节点的问号说明（markdown）；空串 = 不显示问号 */
  hint?: string
  /** 由专用控件管理的键：不在树里显示、也不能新增同名键 */
  excluded?: readonly string[]
  /** 常用键候选（新增键时可选） */
  suggestions?: readonly string[]
  /** 根节点：不渲染自身的名字 / 类型 / 删除，只渲染子节点 */
  root?: boolean
  testId: string
}

export function StackFieldTree({
  name,
  path,
  value,
  commit,
  hint = '',
  excluded = [],
  suggestions = [],
  root = false,
  testId,
}: StackFieldTreeProps) {
  /** 键还没写（`undefined`）：按空对象给新增入口——加字段时才创建它，视图本身不写入 `{}` */
  const absent = !root && value === undefined
  const kind = absent ? 'map' : valueKind(value)
  const [newKey, setNewKey] = useState('')
  const [newKind, setNewKind] = useState<FieldKind>('string')
  const [keyError, setKeyError] = useState<string | null>(null)

  // 由专用控件管理的键不在树里出现（只在上面的表单里改），也不允许在这里新增同名键
  const children =
    kind === 'map' && typeof value === 'object' && value !== null
      ? Object.entries(value as Record<string, unknown>).filter(([key]) => !excluded.includes(key))
      : []
  const items = kind === 'list' ? (value as unknown[]) : []
  const label = formatPath(path) || name

  const setSelf = (next: unknown) => commit([{ path, value: next }])
  const removeSelf = () => commit([{ path, value: undefined }])

  const addKey = () => {
    const key = newKey.trim()
    if (!key) {
      setKeyError('字段名不能为空')
      return
    }
    if (excluded.includes(key)) {
      setKeyError('这个字段由专用控件管理，请在上面的表单里改')
      return
    }
    if (children.some(([existing]) => existing === key)) {
      setKeyError('字段已存在')
      return
    }
    setKeyError(null)
    commit([{ path: [...path, key], value: initialValue(newKind) }])
    setNewKey('')
  }

  const addItem = () => commit([{ path: [...path, items.length], value: initialValue(newKind) }])

  const moveItem = (index: number, delta: number) => {
    const target = index + delta
    if (target < 0 || target >= items.length) return
    // 交换两项：一次提交里发两条 change，顺序即结果。
    commit([
      { path: [...path, index], value: items[target] },
      { path: [...path, target], value: items[index] },
    ])
  }

  const nameCell = (
    <div className="flex min-w-0 items-center gap-1">
      <code className="truncate font-mono text-2xs text-fg-2" title={name}>
        {name}
      </code>
      {hint ? <ParamHelp name={name} text={hint} /> : null}
    </div>
  )

  /** 行尾小菜单：切换类型 / 删除（恢复继承）。 */
  const menu = root ? null : (
    <DropdownMenuPrimitive.Root>
      <DropdownMenuPrimitive.Trigger asChild>
        <Button size="sm" variant="ghost" className="size-7 px-0" aria-label={`${label} 类型与删除`} title="类型与删除">
          <MoreHorizontal aria-hidden />
        </Button>
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal>
        <DropdownMenuPrimitive.Content
          align="end"
          sideOffset={4}
          className="z-50 min-w-36 rounded-md border border-line bg-surface p-1 shadow-overlay"
        >
          <DropdownMenuPrimitive.Label className="px-2 py-1 text-2xs text-fg-3">
            类型（切换会重置这个字段的值）
          </DropdownMenuPrimitive.Label>
          <DropdownMenuPrimitive.RadioGroup
            value={kind}
            onValueChange={(next) => {
              // 重选当前类型不算切换：Radix 点已选项也会触发 onValueChange，
              // 不挡住的话值会被静默重置（还没写的键还会被写成显式空对象）
              if (next !== kind) setSelf(initialValue(next as FieldKind))
            }}
          >
            {KIND_OPTIONS.map((option) => (
              <DropdownMenuPrimitive.RadioItem key={option.value} value={option.value} className={MENU_ITEM}>
                <span className="flex size-3.5 items-center justify-center">
                  <DropdownMenuPrimitive.ItemIndicator>
                    <Check className="size-3.5" aria-hidden />
                  </DropdownMenuPrimitive.ItemIndicator>
                </span>
                {option.label}
              </DropdownMenuPrimitive.RadioItem>
            ))}
          </DropdownMenuPrimitive.RadioGroup>
          <DropdownMenuPrimitive.Separator className="my-1 h-px bg-line-soft" />
          <DropdownMenuPrimitive.Item
            className={cn(MENU_ITEM, 'text-danger-text data-[highlighted]:text-danger-text')}
            aria-label={`删除 ${label}（恢复继承）`}
            data-testid={`${testId}-remove`}
            onSelect={removeSelf}
          >
            删除（恢复继承默认值）
          </DropdownMenuPrimitive.Item>
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  )

  // 标量：名字 + 控件同一行（宽容器），窄容器名字在上、控件在下
  if (!root && kind !== 'map' && kind !== 'list') {
    const control =
      kind === 'string' ? (
        typeof value === 'string' && value.includes('\n') ? (
          <Textarea
            aria-label={`${label} 内容`}
            value={value as string}
            rows={4}
            className="font-mono text-xs"
            onChange={(event) => setSelf(event.target.value)}
          />
        ) : (
          <Input aria-label={`${label} 内容`} value={String(value ?? '')} onChange={(event) => setSelf(event.target.value)} />
        )
      ) : kind === 'number' ? (
        <Input
          aria-label={`${label} 数值`}
          inputMode="decimal"
          value={String(value ?? 0)}
          onChange={(event) => {
            const raw = event.target.value
            if (raw.trim() === '') return
            const numeric = Number(raw)
            if (Number.isNaN(numeric)) return
            setSelf(numeric)
          }}
        />
      ) : kind === 'boolean' ? (
        <Select aria-label={`${label} 布尔值`} value={value === true ? 'true' : 'false'} onChange={(event) => setSelf(event.target.value === 'true')}>
          <option value="true">true</option>
          <option value="false">false</option>
        </Select>
      ) : (
        <p className="text-2xs text-fg-3">显式 null（与「删除该键」不同：null 会被写进文档）</p>
      )

    return (
      <div
        className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1 @md:grid-cols-[minmax(6rem,10rem)_minmax(0,1fr)_auto] @md:items-center"
        data-testid={testId}
      >
        {nameCell}
        {menu}
        <div className="col-span-2 min-w-0 @md:col-span-1 @md:col-start-2 @md:row-start-1">{control}</div>
      </div>
    )
  }

  // 对象 / 列表：名字一行，子节点缩进在一条竖线里
  return (
    <div className="flex flex-col gap-1.5" data-testid={testId}>
      {root ? null : (
        <div className="flex items-center gap-1">
          {nameCell}
          {menu}
        </div>
      )}

      {kind === 'map' ? (
        <div className={cn('flex flex-col gap-1.5', !root && 'ml-1 border-l border-line-soft pl-3')}>
          {children.length === 0 ? (
            <p className="text-2xs text-fg-3">{absent ? '还没有字段' : '空对象（显式值）'}</p>
          ) : null}
          {children.map(([key, child]) => (
            <StackFieldTree
              key={key}
              name={key}
              path={[...path, key]}
              value={child}
              commit={commit}
              testId={`${testId}-${key}`}
            />
          ))}
          <div className="flex flex-wrap items-center gap-1.5">
            <Input
              aria-label={`${label} 新字段名`}
              value={newKey}
              placeholder="新字段名"
              className="h-8 min-w-32 max-w-80 flex-1 text-xs"
              onChange={(event) => setNewKey(event.target.value)}
            />
            {suggestions.length > 0 ? (
              <Select
                aria-label={`${label} 常用字段`}
                value=""
                className="h-8 w-32 text-xs"
                onChange={(event) => {
                  if (event.target.value) setNewKey(event.target.value)
                }}
              >
                <option value="">常用字段…</option>
                {suggestions
                  .filter((key) => !children.some(([existing]) => existing === key) && !excluded.includes(key))
                  .map((key) => (
                    <option key={key} value={key}>{key}</option>
                  ))}
              </Select>
            ) : null}
            <Select
              aria-label={`${label} 新字段类型`}
              value={newKind}
              className="h-8 w-24 text-xs"
              onChange={(event) => setNewKind(event.target.value as FieldKind)}
            >
              {KIND_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </Select>
            <Button
              size="sm"
              variant="ghost"
              icon={<Plus className="size-3" aria-hidden />}
              data-testid={`${testId}-add-key`}
              onClick={addKey}
            >
              添加字段
            </Button>
          </div>
          {keyError ? <p role="alert" className="text-2xs text-danger-text">{keyError}</p> : null}
        </div>
      ) : null}

      {kind === 'list' ? (
        <div className={cn('flex flex-col gap-1.5', !root && 'ml-1 border-l border-line-soft pl-3')}>
          {items.length === 0 ? <p className="text-2xs text-fg-3">空列表（显式值）</p> : null}
          {items.map((item, index) => (
            <div key={`${testId}-item-${index}`} className="flex items-start gap-1">
              <div className="min-w-0 flex-1">
                <StackFieldTree
                  name={`[${index}]`}
                  path={[...path, index]}
                  value={item}
                  commit={commit}
                  testId={`${testId}-item-${index}`}
                />
              </div>
              <Button
                size="sm"
                variant="ghost"
                className="size-7 px-0"
                aria-label={`上移第 ${index + 1} 项`}
                title={`上移第 ${index + 1} 项`}
                disabled={index === 0}
                onClick={() => moveItem(index, -1)}
              >
                <ArrowUp aria-hidden />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="size-7 px-0"
                aria-label={`下移第 ${index + 1} 项`}
                title={`下移第 ${index + 1} 项`}
                disabled={index === items.length - 1}
                onClick={() => moveItem(index, 1)}
              >
                <ArrowDown aria-hidden />
              </Button>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-1.5">
            <Select
              aria-label={`${label} 新列表项类型`}
              value={newKind}
              className="h-8 w-24 text-xs"
              onChange={(event) => setNewKind(event.target.value as FieldKind)}
            >
              {KIND_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </Select>
            <Button
              size="sm"
              variant="ghost"
              icon={<Plus className="size-3" aria-hidden />}
              data-testid={`${testId}-add-item`}
              onClick={addItem}
            >
              添加列表项
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
