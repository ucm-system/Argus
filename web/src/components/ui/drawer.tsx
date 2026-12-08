import { useId, useRef, type ReactNode } from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'

export interface DrawerProps {
  open: boolean
  onClose: () => void
  title: ReactNode
  description?: ReactNode
  children: ReactNode
  footer?: ReactNode
  side?: 'right' | 'left'
  /**
   * 尺寸档位（票 #58 反馈：Tester 详情塞不下参数说明）：
   * md = 28rem（默认，窄抽屉）；lg = 42rem；xl = min(64rem, 96vw)（宽表格/长说明用）。
   * 需要更细控制时仍可传 `widthClass` 覆盖。
   */
  size?: 'md' | 'lg' | 'xl'
  widthClass?: string
}

const DRAWER_SIZE: Record<'md' | 'lg' | 'xl', string> = {
  md: 'max-w-md',
  lg: 'max-w-2xl',
  // 宽屏上限 1024px，窄屏留 4vw 让遮罩可见；用 w- 而不是 max-w- 才能顶满这个宽度
  xl: 'w-[min(64rem,96vw)] max-w-none',
}

/**
 * 右侧抽屉（原型 .drawer）：Tester 详情/注册、移动端导航都用它。
 *
 * 底层是 Radix Dialog（2026-12-08 从手写 portal + document 级 Esc 监听换过来）：
 * 手写版只声明了 `aria-modal="true"`，却**没有焦点陷阱、没有初始焦点、没有焦点恢复、
 * 背景也没设 inert**——键盘用户 Tab 会走完整张背景页，关闭后焦点掉回 `<body>`，
 * 叠着 Dialog 时按一次 Esc 会把两层一起关掉。Radix 把这些都兜住了：
 * 焦点陷阱 + 打开时移入 + 关闭时回到触发元素 + 背景 aria-hidden + Esc 只作用于最上层 + 滚动锁。
 *
 * 面板**不加 `outline-none`**：Radix 打开时会把焦点放到面板上，键盘用户需要看得见焦点在哪
 * （鼠标打开时 `:focus-visible` 不匹配，不会多出一圈框）。
 */
export function Drawer({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  side = 'right',
  size = 'md',
  widthClass,
}: DrawerProps) {
  const titleId = useId()
  const descriptionId = useId()
  /**
   * 打开前的焦点元素。Radix Dialog 关闭时默认把焦点还给 `DialogTrigger`——而这个抽屉是
   * 完全受控的、触发按钮在别的组件里（表格行 / 拓扑表），没有 Trigger 可还，焦点就掉回 `<body>`。
   * 所以自己记下打开前的焦点，关闭时还回去。
   */
  const previouslyFocusedRef = useRef<HTMLElement | null>(null)

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 animate-fade-in bg-foreground/40" />
        <DialogPrimitive.Content
          aria-labelledby={titleId}
          aria-describedby={description ? descriptionId : undefined}
          onOpenAutoFocus={() => {
            previouslyFocusedRef.current = document.activeElement as HTMLElement | null
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            previouslyFocusedRef.current?.focus()
            previouslyFocusedRef.current = null
          }}
          className={cn(
            'fixed inset-y-0 z-50 flex w-full flex-col bg-surface shadow-overlay',
            side === 'right' ? 'right-0 animate-slide-in-right border-l border-line' : 'left-0 animate-slide-in border-r border-line',
            widthClass ?? DRAWER_SIZE[size],
          )}
          data-drawer-size={widthClass ? undefined : size}
        >
          <header className="flex items-start gap-3 border-b border-line-soft px-6 py-4">
            <div className="min-w-0 flex-1">
              <h2 id={titleId} className="text-lg font-semibold leading-none text-fg">
                {title}
              </h2>
              {description ? (
                <p id={descriptionId} className="mt-2 text-sm leading-[16px] text-fg-2">
                  {description}
                </p>
              ) : null}
            </div>
            <DialogPrimitive.Close asChild>
              <button
                type="button"
                aria-label="关闭"
                className="-mr-1 rounded-sm p-1 text-fg-3 outline-none transition-colors hover:bg-line-soft hover:text-fg focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              >
                <X className="size-4" aria-hidden />
              </button>
            </DialogPrimitive.Close>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">{children}</div>
          {footer ? (
            <footer className="flex flex-wrap items-center gap-2 border-t border-line-soft px-6 py-4">
              {footer}
            </footer>
          ) : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
