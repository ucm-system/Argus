import { useEffect, useState, type ReactNode } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { Check, Cloud, Sparkles } from 'lucide-react'
import { SwitchThumb } from '@/components/ui/switch'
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
    <DropdownMenu.CheckboxItem
      checked={checked}
      data-testid={testId}
      onSelect={(event) => {
        event.preventDefault()
        onToggle()
      }}
      className="flex w-full cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1.5 text-left outline-none transition-colors data-[highlighted]:bg-surface-2"
    >
      <span aria-hidden className={cn('shrink-0', checked ? 'text-primary' : 'text-fg-3')}>
        {icon}
      </span>
      <span className="min-w-0 flex-1 text-xs text-fg-2">{label}</span>
      <SwitchThumb checked={checked} />
    </DropdownMenu.CheckboxItem>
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
    <DropdownMenu.Group aria-label="外观装扮" data-testid="appearance-options" className="flex flex-col">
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
          <DropdownMenu.Separator className="my-1 h-px bg-line-soft" />
          <DropdownMenu.RadioGroup
            value={activeId}
            onValueChange={(next) => {
              setActiveId(next)
              setPetId(next)
            }}
            aria-label="宠物"
            data-testid="pet-selector"
            className="flex flex-col"
          >
            <DropdownMenu.Label className="px-2 py-1 text-2xs text-fg-3">宠物</DropdownMenu.Label>
            <div className="max-h-44 overflow-y-auto">
              {pets.map((pet) => {
                const selected = pet.id === activeId
                return (
                  <DropdownMenu.RadioItem
                    key={pet.id}
                    value={pet.id}
                    data-testid={`pet-option-${pet.id}`}
                    onSelect={(event) => event.preventDefault()}
                    className="flex w-full cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1 text-left text-xs text-fg-2 outline-none transition-colors data-[highlighted]:bg-surface-2 data-[highlighted]:text-fg"
                  >
                    <PetThumb pet={pet} />
                    <span className="min-w-0 flex-1 truncate">{pet.displayName}</span>
                    {selected ? <Check className="ml-auto size-3.5 shrink-0 text-primary-text" aria-hidden /> : null}
                  </DropdownMenu.RadioItem>
                )
              })}
            </div>
          </DropdownMenu.RadioGroup>
        </>
      ) : null}
    </DropdownMenu.Group>
  )
}
