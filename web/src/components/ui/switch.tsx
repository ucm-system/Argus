import type { ButtonHTMLAttributes } from 'react'
import { cn } from '@/lib/utils'

export interface SwitchVisualProps {
  checked: boolean
  size?: 'sm' | 'md'
  className?: string
}

/** 开关视觉轨道（可单独嵌在 menuitemcheckbox 等复合按钮内，也可由 Switch 组件直接使用）。 */
export function SwitchThumb({ checked, size = 'sm', className }: SwitchVisualProps) {
  return (
    <span
      aria-hidden
      data-state={checked ? 'on' : 'off'}
      className={cn(
        'relative inline-flex shrink-0 items-center rounded-full border transition-colors duration-150 ease-out',
        size === 'sm' ? 'h-[18px] w-8' : 'h-5 w-9',
        checked ? 'border-primary bg-primary' : 'border-line-strong bg-surface-3',
        className,
      )}
    >
      <span
        className={cn(
          'pointer-events-none block rounded-full bg-popover shadow-xs transition-transform duration-150 ease-out',
          size === 'sm'
            ? cn('ml-0.5 size-3', checked ? 'translate-x-3.5' : 'translate-x-0')
            : cn('ml-0.5 size-3.5', checked ? 'translate-x-4' : 'translate-x-0'),
        )}
      />
    </span>
  )
}

export interface SwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  size?: 'sm' | 'md'
}

/** 统一开关控件（role="switch"，对齐 shadcn Switch 尺寸与焦点环）。 */
export function Switch({ checked, onCheckedChange, size = 'sm', className, disabled, ...rest }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-state={checked ? 'checked' : 'unchecked'}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        'inline-flex shrink-0 cursor-pointer items-center rounded-full outline-none',
        'focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...rest}
    >
      <SwitchThumb checked={checked} size={size} />
    </button>
  )
}
