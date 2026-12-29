import { useEffect, useState, type ReactNode } from 'react'
import { Check, Cloud, Sparkles } from 'lucide-react'
import { useArgusAppearance } from '@/hooks/use-argus-appearance'
import { loadCodexPetCatalog, resolvePet, type CodexPetManifest } from '@/lib/codex-pet'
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

/** 菜单里的迷你宠物缩略图：直接裁切精灵图第 0 行第 0 帧，零额外图标资源。 */
function PetThumb({ pet }: { pet: CodexPetManifest }) {
  return (
    <span
      aria-hidden
      className="inline-block size-5 shrink-0 rounded-xs bg-no-repeat"
      style={{
        backgroundImage: `url(${pet.spritesheetUrl})`,
        backgroundSize: `${pet.columns * 100}% ${pet.rows * 100}%`,
        backgroundPosition: '0% 0%',
        imageRendering: pet.pixelated ? 'pixelated' : 'auto',
      }}
    />
  )
}

/**
 * 用户菜单里的外观装扮选项：背景/看板娘开关 + 预置 Codex-Pet 切换。
 * 切换立即生效、不关菜单；保持 menuitemcheckbox / menuitemradio 语义复用 UserMenu 键盘导航。
 */
export function ArgusAppearanceOptions() {
  const { background, mascot, petId, setBackground, setMascot, setPetId } = useArgusAppearance()
  const [pets, setPets] = useState<CodexPetManifest[]>([])
  const [activeId, setActiveId] = useState(petId)

  useEffect(() => {
    let cancelled = false
    void loadCodexPetCatalog().then((catalog) => {
      if (cancelled) return
      setPets(catalog.pets)
      const resolved = resolvePet(catalog, petId)
      if (resolved) setActiveId(resolved.id)
    })
    return () => {
      cancelled = true
    }
  }, [petId])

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
      {mascot && pets.length > 1 ? (
        <>
          <div className="my-1 h-px bg-line-soft" />
          <div role="group" aria-label="宠物" data-testid="pet-selector" className="flex flex-col">
            <p className="px-2 py-1 text-2xs text-fg-3">宠物</p>
            <div className="max-h-44 overflow-y-auto">
              {pets.map((pet) => {
                const selected = pet.id === activeId
                return (
                  <button
                    key={pet.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    data-testid={`pet-option-${pet.id}`}
                    onClick={() => {
                      setActiveId(pet.id)
                      setPetId(pet.id)
                    }}
                    className="flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left text-xs text-fg-2 transition-colors hover:bg-surface-2 hover:text-fg focus-visible:bg-surface-2 focus-visible:outline-none"
                  >
                    <PetThumb pet={pet} />
                    <span className="min-w-0 flex-1 truncate">{pet.displayName}</span>
                    {selected ? <Check className="ml-auto size-3.5 shrink-0 text-primary-text" aria-hidden /> : null}
                  </button>
                )
              })}
            </div>
          </div>
        </>
      ) : null}
    </div>
  )
}
