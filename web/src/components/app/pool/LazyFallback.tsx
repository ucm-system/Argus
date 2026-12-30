import { LoadingBlock } from '@/components/ui/states'

/**
 * 懒加载抽屉的占位：与 Drawer 的右侧面板同宽同样式，避免点击后页面先空白一下再弹出。
 * 真正的 Drawer（Radix Dialog）由各自的 lazy chunk 加载完成后接管焦点与遮罩。
 */
export function LazyDrawerFallback({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="pool-drawer-loading"
      data-argus-glass="overlay"
      className="fixed inset-y-0 right-0 z-50 flex w-[min(42rem,100vw)] flex-col border-l border-line bg-popover shadow-overlay"
    >
      <LoadingBlock label={label} />
    </div>
  )
}
