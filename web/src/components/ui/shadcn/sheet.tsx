import { createContext, useContext, type ComponentProps } from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { useExitPresence } from '@/hooks/use-exit-presence'
import { cn } from '@/lib/utils'

/**
 * Sheet（shadcn `@shadcn/sheet` 的 new-york-v4 源码）——模态抽屉，侧栏在移动端用它。
 *
 * 与 registry 的差别：
 *  - 用仓库已装的 `@radix-ui/react-dialog`，不新增 `radix-ui` 聚合包；
 *  - 进出场用仓库 tokens 里的 150ms 动效（`animate-fade-in` / `animate-slide-in` 与对应的 `-out`），
 *    不引 `tailwindcss-animate` 的 `animate-in/slide-in-from-*` 类（仓库没有这个插件）；
 *  - 关闭钮的 `aria-label` 用中文「关闭」。
 */

/**
 * 受控 Sheet 的 `open`（非受控时为 null）。SheetContent 靠它决定"退场时节点多留 150ms"——
 * Radix 关闭即卸载，没有这一层就只剩进入动画。
 */
const SheetOpenContext = createContext<boolean | null>(null)

export function Sheet({ open, ...props }: ComponentProps<typeof DialogPrimitive.Root>) {
  return (
    <SheetOpenContext.Provider value={open ?? null}>
      <DialogPrimitive.Root data-slot="sheet" open={open} {...props} />
    </SheetOpenContext.Provider>
  )
}

export function SheetTrigger(props: ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="sheet-trigger" {...props} />
}

export function SheetClose(props: ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="sheet-close" {...props} />
}

export function SheetPortal(props: ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="sheet-portal" {...props} />
}

export function SheetOverlay({ className, ...props }: ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="sheet-overlay"
      className={cn(
        'fixed inset-0 z-50 bg-scrim data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out data-[state=closed]:pointer-events-none',
        className,
      )}
      {...props}
    />
  )
}

export function SheetContent({
  className,
  children,
  side = 'right',
  showCloseButton = true,
  ...props
}: ComponentProps<typeof DialogPrimitive.Content> & {
  side?: 'top' | 'right' | 'bottom' | 'left'
  showCloseButton?: boolean
}) {
  const open = useContext(SheetOpenContext)
  const controlled = open !== null
  const shouldRender = useExitPresence(open ?? true)
  // 受控 + 退场播完：整块摘掉（forceMount 会让节点一直留在 DOM 里）
  if (controlled && !shouldRender) return null

  return (
    <SheetPortal forceMount={controlled ? true : undefined}>
      <SheetOverlay forceMount={controlled ? true : undefined} />
      <DialogPrimitive.Content
        forceMount={controlled ? true : undefined}
        /* 退场中的面板已经不可交互：inert 让它从读屏与 Tab 序列里消失 */
        inert={controlled ? !open : undefined}
        data-slot="sheet-content"
        data-argus-glass="overlay"
        className={cn(
          'fixed z-50 flex flex-col bg-popover shadow-overlay data-[state=closed]:pointer-events-none',
          side === 'right' &&
            'inset-y-0 right-0 h-full w-3/4 border-l border-line sm:max-w-sm data-[state=open]:animate-slide-in-right data-[state=closed]:animate-slide-out-right',
          side === 'left' &&
            'inset-y-0 left-0 h-full w-3/4 border-r border-line sm:max-w-sm data-[state=open]:animate-slide-in data-[state=closed]:animate-slide-out',
          side === 'top' &&
            'inset-x-0 top-0 h-auto border-b border-line data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out',
          side === 'bottom' &&
            'inset-x-0 bottom-0 h-auto border-t border-line data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out',
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton ? (
          <DialogPrimitive.Close
            aria-label="关闭"
            className="absolute right-4 top-4 grid size-8 place-items-center rounded-md text-fg-3 transition-colors duration-150 hover:bg-surface-2 hover:text-fg focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <X className="size-4" aria-hidden />
          </DialogPrimitive.Close>
        ) : null}
      </DialogPrimitive.Content>
    </SheetPortal>
  )
}

export function SheetHeader({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="sheet-header" className={cn('flex flex-col gap-1.5 p-4', className)} {...props} />
}

export function SheetFooter({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="sheet-footer" className={cn('mt-auto flex flex-col gap-2 p-4', className)} {...props} />
}

export function SheetTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="sheet-title"
      className={cn('font-semibold text-fg', className)}
      {...props}
    />
  )
}

export function SheetDescription({ className, ...props }: ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="sheet-description"
      className={cn('text-sm text-fg-3', className)}
      {...props}
    />
  )
}
