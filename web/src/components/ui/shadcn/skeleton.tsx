import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/**
 * shadcn 的骨架条。
 *
 * 与 registry 的 `animate-pulse rounded-md bg-accent` 差别只在**动效与底色**：
 * 统一走仓库的 `.skeleton` 工具类（`--color-surface-3` + 1.6s `skeleton-pulse`），
 * 避免同一个界面里出现两套节奏不同的骨架脉冲（`components/ui/skeleton.tsx` 的业务骨架也用它）。
 */
export function Skeleton({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="skeleton" className={cn('skeleton rounded-md', className)} {...props} />
}
