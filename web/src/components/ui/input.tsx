import { cloneElement, forwardRef, isValidElement, useCallback, useId, useLayoutEffect, useRef } from 'react'
import { ChevronDown } from 'lucide-react'
import type {
  ChangeEvent,
  InputHTMLAttributes,
  KeyboardEvent,
  LabelHTMLAttributes,
  ReactElement,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from 'react'
import { cn } from '@/lib/utils'

/**
 * 输入控件的公共外观（对齐 shadcn Input，见 docs/research/shadcn-visual-specs.md §2.7）：
 *  - `h-9 px-3 rounded-md border border-line bg-transparent`：**透明底**，只靠 1px 描边 + `shadow-xs`；
 *    （原来那层 `bg-surface-2` 灰底让每个控件都像"灰砖"，是"糙"的第二大来源）
 *  - 焦点 `border-ring + ring-[3px] ring-ring/50`；禁用 `opacity-50`；无效 `border-danger + ring-danger/20`。
 */
const FIELD =
  'w-full min-w-0 rounded-md border border-line bg-transparent px-3 py-1 text-sm text-fg caret-primary shadow-xs ' +
  'placeholder:text-fg-3 transition-[color,box-shadow,border-color] duration-150 ease-out ' +
  'outline-none hover:border-line-strong focus-visible:hover:border-ring ' +
  'focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 ' +
  'disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 ' +
  'aria-[invalid=true]:border-danger aria-[invalid=true]:ring-[3px] aria-[invalid=true]:ring-danger/20'

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...rest },
  ref,
) {
  return <input ref={ref} className={cn(FIELD, 'h-9', className)} {...rest} />
})

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function Textarea({ className, ...rest }, ref) {
    return <textarea ref={ref} className={cn(FIELD, 'py-2 leading-[16px]', className)} {...rest} />
  },
)

/**
 * 可拖拽高度 + 自动长高的多行输入（D-91 元数据编辑体验）：
 *  - `resize-y` 给浏览器原生的右下角拖拽把手，用户可以随时把框拉大（max-h 由样式兜底）；
 *  - 内容超过当前高度时自动长高（只长不自动缩，绝不重置用户拖过的尺寸）；
 *  - `singleLine` 用于本来就是单行语义的元数据（标题 / owner / 版本范围 / YAML 库的四个元数据）：
 *    Enter 不插入换行、粘贴进来的换行归一为空格——框可以换行显示长文本，但值保持单行，
 *    不会因为多行输入意外触发后端「不能含控制字符」的校验失败。
 */
export interface AutoGrowTextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  singleLine?: boolean
}

export const AutoGrowTextarea = forwardRef<HTMLTextAreaElement, AutoGrowTextareaProps>(
  function AutoGrowTextarea(
    { className, value, defaultValue, onChange, onKeyDown, singleLine = false, rows = 1, ...rest },
    forwardedRef,
  ) {
    const innerRef = useRef<HTMLTextAreaElement | null>(null)
    const setRef = useCallback(
      (node: HTMLTextAreaElement | null) => {
        innerRef.current = node
        if (typeof forwardedRef === 'function') forwardedRef(node)
        else if (forwardedRef) forwardedRef.current = node
      },
      [forwardedRef],
    )
    const grow = useCallback(() => {
      const el = innerRef.current
      if (!el) return
      if (el.scrollHeight > el.clientHeight + 1) {
        const border = el.offsetHeight - el.clientHeight
        const viewportCap = Math.max(el.offsetHeight, Math.round(window.innerHeight * 0.65))
        el.style.height = `${Math.min(el.scrollHeight + border, viewportCap)}px`
      }
    }, [])
    useLayoutEffect(() => {
      grow()
    }, [value, defaultValue, grow])
    return (
      <Textarea
        {...rest}
        ref={setRef}
        rows={rows}
        value={value}
        defaultValue={defaultValue}
        className={cn('resize-y overflow-y-auto', className)}
        onChange={(e: ChangeEvent<HTMLTextAreaElement>) => {
          if (singleLine && /[\r\n]/.test(e.target.value)) {
            e.target.value = e.target.value.replace(/[\r\n]+/g, ' ')
          }
          grow()
          onChange?.(e)
        }}
        onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
          // 中文 / 日文输入法确认候选词的 Enter 不能拦截（isComposing / keyCode 229）。
          if (singleLine && e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) e.preventDefault()
          onKeyDown?.(e)
        }}
      />
    )
  },
)

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className={cn('relative inline-flex w-full min-w-0 items-center', className)}>
      <select
        className={cn(
          FIELD,
          'h-9 w-full cursor-pointer appearance-none bg-popover/90 pr-8 [&_option]:bg-popover [&_option]:text-fg',
          className,
        )}
        {...rest}
      >
        {children}
      </select>
      <ChevronDown
        className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3"
        aria-hidden
      />
    </span>
  )
}

export function Label({ className, children, ...rest }: LabelHTMLAttributes<HTMLLabelElement>) {
  return (
    <label className={cn('block text-xs font-medium leading-5 text-fg-2', className)} {...rest}>
      {children}
    </label>
  )
}

export interface FieldProps {
  label?: ReactNode
  hint?: ReactNode
  /** 字段级错误（来自错误模型 detail.issues[].path 的定位） */
  error?: ReactNode
  required?: boolean
  className?: string
  children: ReactNode
  htmlFor?: string
}

export function Field({ label, hint, error, required, className, children, htmlFor }: FieldProps) {
  // 没显式给 htmlFor 时自动生成 id 注入到唯一子控件：label ↔ 控件真正关联
  // （点 label 能聚焦、读屏与 Playwright 的 getByLabel 都能用）
  const autoId = useId()
  const controlId = htmlFor ?? autoId
  const errorId = `${autoId}-error`
  const childProps = (isValidElement(children) ? (children as ReactElement<Record<string, unknown>>).props : {}) as {
    id?: string
    'aria-describedby'?: string
    'aria-invalid'?: unknown
  }
  /**
   * child 是**布局容器**（div / span 之类）时不注入：把 `aria-describedby` / `aria-invalid`
   * 挂到没有角色的容器上，读屏不会暴露，AT 还会忽略 `aria-invalid`——只是凭空多两个假属性。
   * （SubmitPage 的「Task 名称」就是 `<Field>` 包一个 `<div id="task-name-row">` 再包 `<Input>`。）
   * 真正的控件（input/select/textarea）与会把 rest 透传给 DOM 的自有组件照常注入。
   */
  const childType = isValidElement(children) ? (children as ReactElement).type : null
  const isLayoutWrapper =
    typeof childType === 'string' && !['input', 'select', 'textarea'].includes(childType)
  /**
   * 有错误时把错误文案与控件**关联**（`aria-describedby` + `aria-invalid`）：
   * 以前全站没有任何字段做这件事——读屏用户 Tab 到出错的输入框只听到"invalid entry"，
   * 听不到原因（旁边的 `role="alert"` 只在挂载时播报一次，等用户走到字段时早没了）。
   * 调用方自己写过的 `aria-invalid` / `aria-describedby` 不会被覆盖（后者是拼接）。
   */
  const control = isValidElement(children)
    ? cloneElement(children as ReactElement<Record<string, unknown>>, {
        ...(label && childProps.id == null ? { id: controlId } : {}),
        ...(error && !isLayoutWrapper
          ? {
              'aria-describedby': childProps['aria-describedby']
                ? `${childProps['aria-describedby']} ${errorId}`
                : errorId,
              ...(childProps['aria-invalid'] === undefined ? { 'aria-invalid': true } : {}),
            }
          : {}),
      })
    : children

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      {label ? (
        <Label htmlFor={controlId}>
          {label}
          {required ? <span className="ml-0.5 text-danger-text">*</span> : null}
        </Label>
      ) : null}
      {control}
      {error ? (
        <p id={errorId} role="alert" className="text-xs text-danger-text">
          {error}
        </p>
      ) : hint ? (
        <p className="text-xs leading-[16px] text-fg-3">{hint}</p>
      ) : null}
    </div>
  )
}

/** 只读键值对（详情页概要、Deploy 快照用）。 */
export function KV({ label, children, className }: { label: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cn('flex min-w-0 items-baseline gap-3 text-sm', className)}>
      <dt className="w-24 shrink-0 text-xs text-fg-3">{label}</dt>
      <dd className="min-w-0 text-fg-2">{children}</dd>
    </div>
  )
}
