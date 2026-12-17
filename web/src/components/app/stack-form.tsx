import { cloneElement, isValidElement, useId, type ReactElement, type ReactNode } from 'react'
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

/** 一个分区：标题 + 可选的一句话说明 + 右侧操作。分区之间用细线分隔，不再层层套边框。 */
export function StackSection({
  title,
  description,
  hint,
  hintName,
  actions,
  className,
  testId,
  children,
}: {
  title: ReactNode
  description?: ReactNode
  /** 标题旁的问号说明（markdown） */
  hint?: string
  hintName?: string
  actions?: ReactNode
  className?: string
  testId?: string
  children: ReactNode
}) {
  return (
    <section className={cn('flex flex-col gap-3', className)} data-testid={testId}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h4 className="text-xs font-medium text-fg">{title}</h4>
        {hint ? <ParamHelp name={hintName ?? String(title)} text={hint} /> : null}
        {description ? <span className="text-2xs text-fg-3">{description}</span> : null}
        {actions ? <div className="ml-auto flex items-center gap-1">{actions}</div> : null}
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
 * `children` 直接是控件（input / select / textarea）时自动注入 `id` 与 `aria-required`；
 * 控件包在容器里（输入框 + 按钮一行）时用 `controlId` 显式关联。一组控件（复选框）用 `group`。
 */
export function StackField({
  label,
  hint,
  hintName,
  required = false,
  note,
  error,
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
  /** 一组控件（复选框等）：用 fieldset / legend 表达，不用 label */
  group?: boolean
  /** 控件不在直接子节点里时，显式给出控件 id */
  controlId?: string
  className?: string
  children: ReactNode
}) {
  const autoId = useId()
  const id = controlId ?? autoId
  const child = isValidElement(children) ? (children as ReactElement<Record<string, unknown>>) : null
  const isControl =
    child !== null &&
    ((typeof child.type === 'string' && CONTROL_TAGS.includes(child.type)) || CONTROL_COMPONENTS.includes(child.type))
  const childProps = (child?.props ?? {}) as { id?: string; 'aria-required'?: unknown }
  const control =
    child && isControl && childProps.id == null
      ? cloneElement(child, {
          id,
          ...(required && childProps['aria-required'] === undefined ? { 'aria-required': true } : {}),
        })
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
    <p role="alert" className="text-2xs leading-4 text-danger-text">
      {error}
    </p>
  ) : note ? (
    <p className="text-2xs leading-4 text-fg-3">{note}</p>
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
      {control}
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

/** 把示例值写成占位文本：标明它是"示例"而不是当前值。 */
export function examplePlaceholder(example: string | undefined, fallback?: string): string | undefined {
  const text = example ?? fallback
  return text ? `示例 ${text}` : undefined
}

/** 行尾图标按钮的公共属性（固定一列，不随内容伸缩）。 */
export const STACK_ROW_ACTION_CLASS = 'size-8 px-0'
