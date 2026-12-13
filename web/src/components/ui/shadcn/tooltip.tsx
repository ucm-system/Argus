import { createContext, useContext, useState, type ComponentProps } from 'react'
import * as TooltipPrimitive from '@radix-ui/react-tooltip'
import { useExitPresence } from '@/hooks/use-exit-presence'
import { cn } from '@/lib/utils'

/**
 * Tooltip（shadcn `@shadcn/tooltip` 的 new-york-v4 源码）。
 *
 * 换成仓库已装的 `@radix-ui/react-tooltip`（不用 registry 里的 `radix-ui` 聚合包），
 * 视觉按 specs §2.9：反色小气泡，黑底白字 12px，箭头 45°。
 */

/** 当前 Tooltip 是否展开（给 TooltipContent 做退场存在性用）。 */
const TooltipOpenContext = createContext(false)

export function TooltipProvider({
  delayDuration = 0,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Provider>) {
  return <TooltipPrimitive.Provider data-slot="tooltip-provider" delayDuration={delayDuration} {...props} />
}

/**
 * Root：把 Radix 的开合状态镜像成受控，好让 Content 知道"现在正在退场"。
 * 开合时机仍由 Radix 决定（hover / focus / Esc），这里只是把它的决定记下来。
 */
export function Tooltip({ open, onOpenChange, ...props }: ComponentProps<typeof TooltipPrimitive.Root>) {
  const [innerOpen, setInnerOpen] = useState(false)
  const isOpen = open ?? innerOpen
  return (
    <TooltipOpenContext.Provider value={isOpen}>
      <TooltipPrimitive.Root
        data-slot="tooltip"
        open={isOpen}
        onOpenChange={(next) => {
          setInnerOpen(next)
          onOpenChange?.(next)
        }}
        {...props}
      />
    </TooltipOpenContext.Provider>
  )
}

export function TooltipTrigger(props: ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />
}

export function TooltipContent({
  className,
  sideOffset = 0,
  children,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Content>) {
  const open = useContext(TooltipOpenContext)
  const shouldRender = useExitPresence(open)
  // 关闭即卸载就没有退场动画了：退场期间靠 forceMount 多留 150ms
  if (!shouldRender) return null

  return (
    <TooltipPrimitive.Portal forceMount>
      <TooltipPrimitive.Content
        forceMount
        inert={!open}
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        className={cn(
          'z-50 w-fit rounded-md bg-foreground px-3 py-1.5 text-xs text-balance text-background',
          'data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out data-[state=closed]:pointer-events-none',
          className,
        )}
        {...props}
      >
        {children}
        <TooltipPrimitive.Arrow className="z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground" />
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}
