import type { NodeAcceleratorView } from '@/api/types'
import { cn } from '@/lib/utils'
import { num } from './model'

/**
 * 加速卡状态色块：每张卡一个块（数量来自 total）。
 *
 * 颜色：空闲=成功色；已占用=主色；不可用=灰；分布未知=中性描边块。
 * 卡数很多时自动缩小块并换行；超过 MAX_BLOCKS 后余量以「+N 张」说明（不画假块）。
 * 仅作视觉摘要，读屏由外层 aria-label 与计数文字承担。
 */

const MAX_BLOCKS = 160

const BLOCK_SIZES = {
  large: { box: 'h-2.5 w-1.5 rounded-[2px]', gap: 'gap-1' },
  medium: { box: 'h-2 w-1.5 rounded-[2px]', gap: 'gap-0.5' },
  small: { box: 'h-1.5 w-1 rounded-[1px]', gap: 'gap-0.5' },
} as const

const STATE_STYLE: Record<'idle' | 'allocated' | 'unavailable' | 'unknown', string> = {
  // quiet precision：状态色保留（空闲=成功 / 已占用=主色 / 不可用=灰），但降低色块饱和度，避免整片高饱和。
  idle: 'bg-success/60',
  allocated: 'bg-primary/55',
  unavailable: 'bg-fg-4/70',
  unknown: 'border border-dashed border-line-strong bg-surface-3',
}

type CardState = 'idle' | 'allocated' | 'unavailable' | 'unknown'

function cardStates(acc: NodeAcceleratorView): CardState[] {
  const total = acc.total >= 0 ? acc.total : 0
  if (total <= 0) return []
  let idle = acc.idle
  let allocated = acc.allocated
  let unavailable = acc.unavailable
  if (idle < 0 || allocated < 0) return Array<CardState>(total).fill('unknown')
  // 计数可能因未知（-1）或数据轻微不一致而不闭合：以 total 为准补齐/截断。
  let remaining = total - idle - allocated
  if (unavailable < 0) unavailable = remaining
  idle = Math.min(idle, total)
  allocated = Math.min(allocated, Math.max(0, total - idle))
  unavailable = Math.max(0, Math.min(Math.min(unavailable, remaining), total - idle - allocated))
  remaining = total - idle - allocated - unavailable
  const states: CardState[] = [
    ...Array<CardState>(idle).fill('idle'),
    ...Array<CardState>(allocated).fill('allocated'),
    ...Array<CardState>(unavailable).fill('unavailable'),
  ]
  while (states.length < total) states.push('unknown')
  return states.slice(0, total)
}

export function CardBlocks({ acc, className }: { acc: NodeAcceleratorView; className?: string }) {
  const total = acc.total >= 0 ? acc.total : 0
  const size = total <= 16 ? BLOCK_SIZES.large : total <= 64 ? BLOCK_SIZES.medium : BLOCK_SIZES.small
  const states = cardStates(acc)
  const shown = states.slice(0, MAX_BLOCKS)
  const hidden = states.length - shown.length
  const known = acc.idle >= 0 && acc.allocated >= 0
  const aria = known
    ? `${acc.short || acc.type} 卡块：空闲 ${num(acc.idle)} 张，已占用 ${num(acc.allocated)} 张，不可用 ${num(acc.unavailable)} 张，共 ${num(acc.total)} 张`
    : `${acc.short || acc.type} 卡块：空闲与占用未知，共 ${num(acc.total)} 张`

  // 规格未知（total<=0）或分布未知（idle/allocated 为 -1）时不画占位块，只由计数行表达 —。
  if (total <= 0 || !known) return null

  return (
    <span
      role="img"
      aria-label={aria}
      data-testid="pool-card-blocks"
      data-state={!known ? 'unknown' : acc.idle > 0 ? (acc.allocated > 0 ? 'mixed' : 'idle') : acc.allocated >= total ? 'full' : 'partial'}
      className={cn('flex min-w-0 flex-wrap items-center', size.gap, className)}
    >
      {shown.map((state, index) => (
        <span
          key={index}
          aria-hidden
          title={`卡块 ${index + 1} · ${state === 'idle' ? '空闲' : state === 'allocated' ? '已占用' : state === 'unavailable' ? '不可用' : '未知'}`}
          className={cn('shrink-0', size.box, STATE_STYLE[state])}
        />
      ))}
      {hidden > 0 ? <span className="ml-1 text-2xs tabular-nums text-fg-3">+{hidden} 张</span> : null}
    </span>
  )
}

/** 状态图例（与 CardBlocks 同色）。 */
export function CardBlocksLegend({ className }: { className?: string }) {
  return (
    <span className={cn('flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-fg-3', className)}>
      <span className="inline-flex items-center gap-1">
        <span className="size-2 rounded-[2px] bg-success/60" aria-hidden />
        空闲
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="size-2 rounded-[2px] bg-primary/55" aria-hidden />
        已占用
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="size-2 rounded-[2px] bg-fg-4/70" aria-hidden />
        不可用
      </span>
    </span>
  )
}
