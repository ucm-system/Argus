import { Children, cloneElement, isValidElement, useId, type ReactElement, type ReactNode } from 'react'
import { ParamHelp } from '@/components/app/param-field-shared'
import { Input, Label, Select, Textarea } from '@/components/ui/input'
import { cn } from '@/lib/utils'

/**
 * uc-stack 结构化视图的表单布局原语（#405）。
 *
 * 三条规矩，结构化视图里的每个控件都照做：
 * 1. **标签可见**：每个控件上方有标签并与控件关联（htmlFor / id），不靠 placeholder 或读屏标签猜；
 * 2. **宽度归网格**：控件占满所在列，不在控件上写死宽度；行尾操作（删除 / 添加）固定一列；
 * 3. **状态有固定位置**：必填标记在标签后，问号说明在标签旁，示例写进输入框的占位（标明"示例"），
 *    错误与补充说明在控件下方——同类信息不换地方。
 *
 * 宽度断点用**容器查询**（`@md` / `@2xl`）：结构化视图既出现在提交页的窄栏里，也出现在展开弹窗里，
 * 决定列数的是这一格的实际宽度，不是视口。调用方需要在外层放一个 `@container`。
 */

const CONTROL_TAGS = ['input', 'select', 'textarea']
/** 直接子节点是这些控件时自动注入 id（自有组件原样透传到 DOM） */
const CONTROL_COMPONENTS: unknown[] = [Input, Select, Textarea]

type ControlProps = { id?: string; 'aria-required'?: unknown; 'aria-describedby'?: string; children?: ReactNode }

function isControlType(type: unknown): boolean {
  return (typeof type === 'string' && CONTROL_TAGS.includes(type)) || CONTROL_COMPONENTS.includes(type)
}

/** children 里的第一个控件（最多往下找 3 层：「输入框 + 按钮」这类一行布局会包一层容器）。 */
function findControl(node: ReactNode, depth = 0): ReactElement<ControlProps> | null {
  let found: ReactElement<ControlProps> | null = null
  Children.forEach(node, (item) => {
    if (found || !isValidElement(item)) return
    const element = item as ReactElement<ControlProps>
    if (isControlType(element.type)) {
      found = element
      return
    }
    if (depth < 3 && element.props.children !== undefined) found = findControl(element.props.children, depth + 1)
  })
  return found
}

/** 给第一个控件注入属性，其余节点原样返回。 */
function injectIntoControl(
  node: ReactNode,
  inject: (props: ControlProps) => Partial<ControlProps> & Record<string, unknown>,
  depth = 0,
): ReactNode {
  let done = false
  const walk = (current: ReactNode, level: number): ReactNode =>
    Children.map(current, (item) => {
      if (done || !isValidElement(item)) return item
      const element = item as ReactElement<ControlProps>
      if (isControlType(element.type)) {
        done = true
        return cloneElement(element, inject(element.props))
      }
      if (level >= 3 || element.props.children === undefined) return item
      return cloneElement(element, undefined, walk(element.props.children, level + 1))
    })
  return walk(node, depth)
}

/** 面板标题行：左侧标题，右侧操作。 */
export function StackPaneHeading({ title, actions }: { title: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <h3 className="min-w-0 text-sm font-medium text-fg">{title}</h3>
      {actions ? <div className="ml-auto flex items-center gap-1">{actions}</div> : null}
    </div>
  )
}

/**
 * 一个任务块：问句式标题 + 右侧实时汇总 + 一句解释 + 内容。
 * 块与块之间用细线分隔（首块不画线）——一屏只回答一个问题。
 */
export function StackTask({
  title,
  summary,
  icon,
  className,
  children,
}: {
  title: ReactNode
  /** 标题右侧的实时汇总（如「共 4 个 Pod」）；可以传带配色的节点 */
  summary?: ReactNode
  /** 标题前的图标（放进蓝色小块里，做视觉锚点） */
  icon?: ReactNode
  className?: string
  children: ReactNode
}) {
  return (
    <section className={cn('flex flex-col gap-3 border-t border-line-soft pt-4 first:border-t-0 first:pt-0', className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h4 className="flex items-center gap-2 text-sm font-medium text-fg">
          {icon ? (
            <span
              aria-hidden
              className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary-weak text-primary-text [&_svg]:size-3.5"
            >
              {icon}
            </span>
          ) : null}
          {title}
        </h4>
        {summary ? <span className="rounded-md bg-surface-2 px-2 py-0.5 text-xs text-fg-2">{summary}</span> : null}
      </div>
      {children}
    </section>
  )
}

/** 等宽网格：默认单列，容器 ≥ 28rem 两列；更多列由调用方用 `@2xl:grid-cols-3` 这类类名追加。 */
export function StackGrid({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('grid gap-x-3 gap-y-3 @md:grid-cols-2', className)}>{children}</div>
}

/**
 * 一个带标签的字段格。
 *
 * `children` 里的第一个控件（input / select / textarea，最多包 3 层容器）自动注入 `id`、
 * `aria-required`，并把下方的错误 / 「未填」/ 说明用 `aria-describedby` 关联到它（读屏走到字段时
 * 听得到原因）；控件自己带 `id` 或用 `controlId` 指定时，标签指向那个 id。
 * 控件包在容器里（输入框 + 按钮一行）时用 `controlId` 显式关联。一组控件（复选框）用 `group`。
 */
export function StackField({
  label,
  hint,
  hintName,
  required = false,
  note,
  error,
  missing = false,
  group = false,
  controlId,
  className,
  children,
}: {
  label: string
  /** 问号面板里的说明（markdown）；空 = 不显示问号 */
  hint?: string
  /** 问号面板标题用的字段名（默认用标签） */
  hintName?: string
  required?: boolean
  /** 控件下方的一行补充说明（如"留空 = 不写这个键"） */
  note?: ReactNode
  error?: ReactNode
  /** 必填但还没填：控件下方用琥珀色标出「未填」 */
  missing?: boolean
  /** 一组控件（复选框等）：用 fieldset / legend 表达，不用 label */
  group?: boolean
  /** 控件不在直接子节点里时，显式给出控件 id */
  controlId?: string
  className?: string
  children: ReactNode
}) {
  const autoId = useId()
  const target = group ? null : findControl(children)
  const id = controlId ?? target?.props.id ?? autoId
  const descId = `${autoId}-desc`
  const hasTail = Boolean(error || missing || note)
  const content = target
    ? injectIntoControl(children, (props) => ({
        ...(props.id == null ? { id } : {}),
        ...(required && props['aria-required'] === undefined ? { 'aria-required': true } : {}),
        ...(hasTail && !props['aria-describedby'] ? { 'aria-describedby': descId } : {}),
      }))
    : children

  const help = hint ? <ParamHelp name={hintName ?? label} text={hint} /> : null
  const title = (
    <>
      {label}
      {required ? (
        <span className="ml-0.5 text-danger-text" aria-hidden>
          *
        </span>
      ) : null}
    </>
  )
  const tail = error ? (
    <p id={descId} role="alert" className="text-2xs leading-4 text-danger-text">
      {error}
    </p>
  ) : missing ? (
    <p id={descId} className={cn('text-2xs leading-4', note ? 'text-fg-3' : 'text-warn-text')}>
      {note ?? '未填'}
    </p>
  ) : note ? (
    <p id={descId} className="text-2xs leading-4 text-fg-3">
      {note}
    </p>
  ) : null

  if (group) {
    return (
      <fieldset className={cn('flex min-w-0 flex-col gap-1', className)}>
        <legend className="flex h-5 items-center gap-1">
          <span className="text-xs font-medium leading-5 text-fg-2">{title}</span>
          {help}
        </legend>
        {children}
        {tail}
      </fieldset>
    )
  }

  return (
    <div className={cn('flex min-w-0 flex-col gap-1', className)}>
      <div className="flex h-5 items-center gap-1">
        <Label htmlFor={id} className="truncate">
          {title}
        </Label>
        {help}
      </div>
      {content}
      {tail}
    </div>
  )
}

/** 复选框 + 文字（与 JSONL 结构化输入同一套外观）。 */
export function StackCheck({
  checked,
  onChange,
  children,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  children: ReactNode
}) {
  return (
    <label className="inline-flex items-center gap-1.5 text-xs text-fg-2">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="size-3.5 rounded-sm border-line"
      />
      {children}
    </label>
  )
}

/** 一组复选框的换行容器。 */
export function StackChecks({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('flex flex-wrap gap-x-4 gap-y-1.5', className)}>{children}</div>
}

/**
 * 多选值里的一个（chip 形态）。和单选布尔用的复选框区分开：
 * chip 回答「这个值要不要」，复选框回答「是 / 否」。
 */
export function StackChipToggle({
  checked,
  onChange,
  children,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-pressed={checked}
      onClick={() => onChange(!checked)}
      className={cn(
        'rounded-md border px-2 py-1 text-xs outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/50',
        checked ? 'border-transparent bg-primary-chip text-primary-text' : 'border-line text-fg-2 hover:bg-line-soft',
      )}
    >
      {children}
    </button>
  )
}

/** 把示例值写成占位文本：标明它是"示例"而不是当前值。 */
export function examplePlaceholder(example: string | undefined, fallback?: string): string | undefined {
  const text = example ?? fallback
  return text ? `示例 ${text}` : undefined
}

/**
 * 状态点：绿 = 齐了，琥珀 = 有待补的项。
 * 纯视觉（`aria-hidden`）：同样的信息在顶部提示清单里有文字，颜色只是让人一眼看到。
 */
export function StackStatusDot({ tone }: { tone: 'ok' | 'warn' }) {
  return (
    <span
      aria-hidden
      data-tone={tone}
      className={cn('size-2 shrink-0 rounded-full', tone === 'ok' ? 'bg-success' : 'bg-warn')}
    />
  )
}

/** 行尾图标按钮的公共属性（固定一列，不随内容伸缩）。 */
export const STACK_ROW_ACTION_CLASS = 'size-8 px-0'
