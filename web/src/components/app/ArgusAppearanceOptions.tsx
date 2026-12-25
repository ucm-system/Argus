import type { ReactNode } from 'react'
import { Cloud, Sparkles } from 'lucide-react'
import { useArgusAppearance } from '@/hooks/use-argus-appearance'
import { cn } from '@/lib/utils'

function AppearanceToggle({
  label,
  icon,
  checked,
  testId,
  onToggle,
}: {
  label: string
  icon: ReactNode
  checked: boolean
  testId: string
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      data-testid={testId}
      onClick={onToggle}
      className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left transition-colors hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none"
    >
      <span aria-hidden className={cn('shrink-0', checked ? 'text-primary' : 'text-fg-3')}>
        {icon}
      </span>
      <span className="min-w-0 flex-1 text-xs text-fg-2">{label}</span>
      <span
        aria-hidden
        data-state={checked ? 'on' : 'off'}
        className={cn(
          'relative h-[18px] w-8 shrink-0 rounded-full border transition-colors duration-150',
          checked ? 'border-primary bg-primary' : 'border-line-strong bg-surface-3',
        )}
      >
        <span
          className={cn(
            'absolute left-0.5 top-1/2 size-3 -translate-y-1/2 rounded-full bg-popover shadow-xs transition-transform duration-150',
            checked ? 'translate-x-4' : 'translate-x-0',
          )}
        />
      </span>
    </button>
  )
}

/**
 * 用户菜单里的云端装扮开关：与「浅色 / 深色 / 跟随系统」同处一个下拉，统一管理外观。
 * 不自己管理菜单开关状态——由 UserMenu 负责 roving、点击外部关闭和 Esc 归还焦点；这里用
 * `menuitemcheckbox` + `aria-checked` 让现有键盘逻辑直接识别。切换立即生效、不关菜单。
 * 只保留图标 + 名称 + 开关，不放标题、解释与脚注；菜单里宁少勿多。
 */
export function ArgusAppearanceOptions() {
  const { background, mascot, setBackground, setMascot } = useArgusAppearance()

  return (
    <div role="group" aria-label="云端少女装扮" data-testid="appearance-options" className="flex flex-col">
      <AppearanceToggle
        label="背景"
        icon={<Cloud className="size-3.5" />}
        checked={background}
        testId="appearance-toggle-background"
        onToggle={() => setBackground(!background)}
      />
      <AppearanceToggle
        label="看板娘"
        icon={<Sparkles className="size-3.5" />}
        checked={mascot}
        testId="appearance-toggle-mascot"
        onToggle={() => setMascot(!mascot)}
      />
    </div>
  )
}
