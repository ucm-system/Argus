import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CircleCheck, Plus } from 'lucide-react'
import { ParamHelp } from '@/components/app/param-field-shared'
import { StackRolesEditor, type StackRoleTab } from '@/components/app/StackRolesEditor'
import { StackTopology } from '@/components/app/StackTopology'
import { StackStatusDot } from '@/components/app/stack-form'
import { exampleFromPlaceholder, stackHints, type StackExample, type StackHint } from '@/components/app/stack-guidance'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { MarkdownView } from '@/components/ui/markdown-view'
import { useToast } from '@/components/ui/toast'
import { cn } from '@/lib/utils'
import { editYamlDocument, stackView, type StackRole, type YamlChange } from '@/lib/yaml-doc'

/**
 * uc-stack 部署描述的结构化视图（D-90；表单体验按 #405 重排，并参考 Genet 的 Stack 向导）。
 *
 * 提交仍是**同一个 `deploy.input` 原文**：这里每次编辑都从原文重新解析，把 `YamlChange`
 * 打到 YAML AST 上再整体写回——语义、注释、锚点、键序不丢，字节级格式不保证。
 * 锚点共享的子树拒绝结构化编辑（会连带改掉其他引用），提示回原文模式。
 *
 * 版面（一次只看一件事）：
 *   - 顶部摘要：提交前提示（点一条跳到对应位置）、「怎么填」、「查看生成的 YAML」；
 *   - 左侧「方案导航」：方案关系 + 角色列表；右侧面板只显示选中的那一项；
 *   - 角色面板内再分四个页签（运行与镜像 / 启动与文件 / 计算资源 / Pod 设置）。
 * 列数与页签形态由容器宽度决定（`@container`）：提交页窄栏与展开弹窗用同一套布局。
 *
 * 指引来自 runner.yaml（不是这里编的）：`description` 渲染成「怎么填」，`placeholder` 解析成示例值。
 * 提示只提醒、不拦截：语义校验仍归 runner。
 */
export function StackValuesInput({
  value,
  onChange,
  testId = 'stack-values-input',
  ariaLabel = '部署描述结构化编辑',
  onInvalidValue,
  runnerDescription,
  runnerPlaceholder,
}: {
  value: string
  onChange: (next: string) => void
  testId?: string
  ariaLabel?: string
  /** 原文变成无法安全映射的形态时调用（外层据此切回原文模式） */
  onInvalidValue: () => void
  /** runner.yaml 的 description（「写 values 的要点」，权威指引） */
  runnerDescription?: string
  /** runner.yaml 的 placeholder（实测跑通的整份 values，示例值来源） */
  runnerPlaceholder?: string
}) {
  const toast = useToast()
  const lastEmitted = useRef(value)
  // 视图只从原文派生：进入结构化模式时原文必然可解析（外层有护栏）。
  const [parsed, setParsed] = useState(() => stackView(value))
  const [example] = useState<StackExample | null>(() => exampleFromPlaceholder(runnerPlaceholder))
  const [guideOpen, setGuideOpen] = useState(false)
  const [yamlOpen, setYamlOpen] = useState(false)
  const [view, setView] = useState<'roles' | 'topology'>('roles')
  const [selected, setSelected] = useState(0)
  const [tab, setTab] = useState<StackRoleTab>('runtime')
  const [adding, setAdding] = useState(false)
  const [newRoleName, setNewRoleName] = useState('')
  const [addError, setAddError] = useState('')

  useEffect(() => {
    if (value === lastEmitted.current) return
    const next = stackView(value)
    if (!next.ok || next.view.rolesError) {
      // 外部改了原文（粘贴 / 切回原文再改）：不能静默转换，交回原文模式。
      onInvalidValue()
      return
    }
    setParsed(next)
  }, [value, onInvalidValue])

  if (!parsed.ok) {
    return (
      <p role="alert" data-testid={`${testId}-invalid`} className="text-xs text-danger-text">
        原文无法解析为部署描述，已切回原文模式。
      </p>
    )
  }
  const current = parsed.view

  const commit = (changes: YamlChange[]): boolean => {
    const result = editYamlDocument(value, changes)
    if (!result.ok) {
      toast({ title: '这次修改没有写入', description: result.message, tone: 'warn' })
      return false
    }
    const next = stackView(result.text)
    lastEmitted.current = result.text
    if (next.ok) setParsed(next)
    onChange(result.text)
    return true
  }

  const roleNames = current.roles.map((role) => role.name)
  const index = Math.min(selected, Math.max(current.roles.length - 1, 0))
  const hints = stackHints(current)
  const hasGuide = Boolean(runnerDescription?.trim())
  const warned = hints.length > 0

  /** 点一条提示：跳到对应的面板 / 角色 / 页签，并把光标放进要填的控件。 */
  const locate = (hint: StackHint) => {
    if (hint.target === 'topology') {
      setView('topology')
    } else if (hint.target === 'roles') {
      setView('roles')
      setAdding(true)
    } else {
      const at = hint.role ? current.roles.findIndex((role) => role.name === hint.role) : -1
      setSelected(at >= 0 ? at : 0)
      setTab(hint.target)
      setView('roles')
    }
    if (hint.field) {
      // 方案关系的控件直接挂在 testId 下；角色面板的控件在 `${testId}-roles` 下
      const id = `${testId}-${hint.target === 'topology' ? '' : 'roles-'}${hint.field}`
      window.setTimeout(() => {
        const el = document.getElementById(id)
        if (!el) return
        el.scrollIntoView({ block: 'center' })
        el.focus({ preventScroll: true })
      }, 60)
    }
  }

  const addRole = () => {
    const name = newRoleName.trim()
    if (!name) {
      setAddError('先填角色名称')
      return
    }
    if (roleNames.includes(name)) {
      setAddError('角色名已存在')
      return
    }
    commit([{ path: ['roles', current.roles.length], value: { name } }])
    setSelected(current.roles.length)
    setView('roles')
    setAdding(false)
    setNewRoleName('')
    setAddError('')
  }

  return (
    <div className="@container flex flex-col gap-4" data-testid={testId}>
      {/* 隐藏的原文通道：测试与读屏用它核对"结构化编辑写回的就是提交原文" */}
      <textarea
        className="sr-only"
        tabIndex={-1}
        aria-label={`${ariaLabel} 值`}
        data-testid={`${testId}-value`}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />

      {/* 顶部摘要：还缺什么（点一条跳过去）+ 怎么填 / 看生成的 YAML；详细内容都收在下面，不占首屏 */}
      <div
        data-testid={`${testId}-summary`}
        data-tone={warned ? 'warn' : 'ok'}
        className={cn(
          'flex flex-col gap-2 rounded-md border px-3 py-2',
          warned ? 'border-warn/30 bg-warn-weak' : 'border-success/25 bg-success-weak',
        )}
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {warned ? (
            <AlertTriangle className="size-4 shrink-0 text-warn-text" aria-hidden />
          ) : (
            <CircleCheck className="size-4 shrink-0 text-success-text" aria-hidden />
          )}
          <p className={cn('text-xs font-medium', warned ? 'text-warn-text' : 'text-success-text')}>
            {warned ? `提交前提示：${hints.length} 条` : '没有提交前提示'}
          </p>
          <span className="text-2xs text-fg-3">不拦截提交</span>
          <div className="ml-auto flex items-center gap-1">
            {hasGuide ? (
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={guideOpen}
                aria-controls={`${testId}-guide`}
                onClick={() => setGuideOpen((open) => !open)}
              >
                怎么填
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={yamlOpen}
              aria-controls={`${testId}-yaml`}
              onClick={() => setYamlOpen((open) => !open)}
            >
              查看生成的 YAML
            </Button>
          </div>
        </div>

        {/* 提交前提示：只提醒，不拦截 */}
        {hints.length > 0 ? (
          <ul data-testid={`${testId}-hints`} className="flex flex-col gap-0.5">
            {hints.map((hint, hintIndex) => (
              <li key={`${hint.scope}-${hintIndex}`}>
                <button
                  type="button"
                  title={hint.detail}
                  className="rounded-sm text-left text-xs text-fg-2 outline-none hover:text-fg hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
                  onClick={() => locate(hint)}
                >
                  · {hint.text}
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        {hasGuide ? (
          <div
            id={`${testId}-guide`}
            data-testid={`${testId}-guide`}
            hidden={!guideOpen}
            className="max-h-80 overflow-auto border-t border-line-soft pt-2"
          >
            <MarkdownView compact source={runnerDescription ?? ''} />
          </div>
        ) : null}
        <pre
          id={`${testId}-yaml`}
          data-testid={`${testId}-yaml`}
          hidden={!yamlOpen}
          className="max-h-80 overflow-auto border-t border-line-soft pt-2 font-mono text-2xs leading-5 text-fg-2"
        >
          {value}
        </pre>
      </div>

      {current.rolesError ? (
        <p role="alert" data-testid={`${testId}-roles-error`} className="text-xs text-danger-text">
          {current.rolesError}。请到原文模式修正。
        </p>
      ) : null}

      <div className="flex flex-col gap-4 @2xl:flex-row @2xl:items-start">
        {/* 方案导航：方案关系 + 角色列表；窄容器是一行 tab，宽容器是左侧栏 */}
        <nav
          aria-label="方案导航"
          className="flex min-w-0 flex-wrap items-center gap-1.5 rounded-lg bg-surface p-2 ring-1 ring-inset ring-line-soft @2xl:w-40 @2xl:shrink-0 @2xl:flex-col @2xl:items-stretch @2xl:sticky @2xl:top-2"
        >
          <button
            type="button"
            aria-pressed={view === 'topology'}
            data-testid={`${testId}-topology`}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
              view === 'topology'
                ? 'border-transparent bg-primary-chip text-primary-text'
                : 'border-line text-fg-2 hover:bg-line-soft',
            )}
            onClick={() => setView('topology')}
          >
            <StackStatusDot tone={hints.some((hint) => hint.target === 'topology') ? 'warn' : 'ok'} />
            方案关系
          </button>
          <span className="ml-1 flex items-center gap-1 text-2xs text-fg-3 @2xl:ml-0 @2xl:mt-2">
            角色
            <ParamHelp
              name="选择角色"
              text="一个角色是一组同配置的 Pod。"
            />
          </span>
          {current.roles.map((item, i) => {
            const active = view === 'roles' && i === index
            return (
              <button
                key={`${item.name}-${i}`}
                type="button"
                aria-pressed={active}
                data-testid={`${testId}-roles-role-${i}`}
                className={cn(
                  'flex max-w-full min-w-0 flex-col items-start gap-0.5 overflow-hidden rounded-md border px-2 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50 @2xl:w-full',
                  active ? 'border-transparent bg-primary-chip text-primary-text' : 'border-line text-fg-2 hover:bg-line-soft',
                )}
                onClick={() => {
                  setSelected(i)
                  setView('roles')
                }}
              >
                <span className="flex max-w-full items-center gap-1.5 @2xl:w-full">
                  <StackStatusDot tone={hints.some((hint) => hint.role === item.name) ? 'warn' : 'ok'} />
                  <span className="truncate font-mono text-xs">{item.name}</span>
                </span>
                <span className={cn('max-w-full truncate text-2xs @2xl:w-full', active ? 'text-primary-text/80' : 'text-fg-3')}>
                  {roleSummary(item)}
                </span>
              </button>
            )
          })}
          {adding ? (
            <div className="flex w-full flex-col gap-1 @2xl:w-auto">
              <Input
                aria-label="角色名称"
                data-testid={`${testId}-roles-new-role-name`}
                autoFocus
                placeholder="例如 engine"
                value={newRoleName}
                onChange={(event) => {
                  setNewRoleName(event.target.value)
                  setAddError('')
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    addRole()
                  }
                  if (event.key === 'Escape') {
                    setAdding(false)
                    setNewRoleName('')
                    setAddError('')
                  }
                }}
              />
              <div className="flex items-center gap-1">
                <Button size="sm" variant="secondary" data-testid={`${testId}-roles-confirm-add-role`} onClick={addRole}>
                  添加
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setAdding(false)
                    setNewRoleName('')
                    setAddError('')
                  }}
                >
                  取消
                </Button>
              </div>
              {addError ? (
                <p role="alert" className="text-2xs leading-4 text-danger-text">
                  {addError}
                </p>
              ) : null}
            </div>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              className="@2xl:w-full"
              icon={<Plus className="size-3" aria-hidden />}
              data-testid={`${testId}-roles-add-role`}
              onClick={() => {
                setAdding(true)
                setView('roles')
              }}
            >
              添加角色
            </Button>
          )}
        </nav>

        <div className="@container min-w-0 flex-1">
          {view === 'topology' ? (
            <StackTopology
              roles={current.roles}
              values={current.values}
              commit={commit}
              testId={testId}
              example={example}
            />
          ) : current.roles.length === 0 ? (
            <div className="flex flex-col items-start gap-2 py-6">
              <p className="text-sm text-fg-2">还没有角色</p>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setAdding(true)
                  setView('roles')
                }}
              >
                添加第一个角色
              </Button>
            </div>
          ) : (
            <StackRolesEditor
              // 按下标挂载：切换角色时重置「待添加」的输入草稿（端口 / 文件 / 资源键），不会串到别的角色；
              // 改名不换下标，所以「管理角色」面板不会因为改名被重置
              key={index}
              roles={current.roles}
              index={index}
              values={current.values}
              commit={commit}
              testId={`${testId}-roles`}
              example={example}
              tab={tab}
              onTab={setTab}
              onSelect={setSelected}
              roleHints={hints.filter((hint) => hint.role === current.roles[index]?.name)}
            />
          )}
        </div>
      </div>
    </div>
  )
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
