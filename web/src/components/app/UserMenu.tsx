import { useEffect, useState, type ReactNode } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { Check, ChevronDown, KeyRound, Monitor, Moon, RefreshCw, Sun, UserRound } from 'lucide-react'
import { api, USE_MOCK } from '@/api'
import { toApiError } from '@/api/client'
import { roleTone } from '@/api/auth'
import { AccessTokenDialog } from '@/components/app/AccessTokenDialog'
import { ArgusAppearanceOptions } from '@/components/app/ArgusAppearanceOptions'
import { GrotBotAvatar } from '@/components/app/GrotBotAvatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Field, Input } from '@/components/ui/input'
import { useToast } from '@/components/ui/toast'
import { useExitPresence } from '@/hooks/use-exit-presence'
import { useTheme, type ThemePreference } from '@/hooks/use-theme'
import { useIdentity } from '@/hooks/useIdentity'
import { useUserNames } from '@/hooks/useUserNames'
import { cn } from '@/lib/utils'

/** 外观三选一（design/impl/web-and-delivery.md §5：入口在用户菜单，默认跟随系统）。 */
const THEME_OPTIONS: ReadonlyArray<{ value: ThemePreference; label: string; icon: ReactNode }> = [
  { value: 'light', label: '浅色', icon: <Sun className="size-3.5" aria-hidden /> },
  { value: 'dark', label: '深色', icon: <Moon className="size-3.5" aria-hidden /> },
  { value: 'system', label: '跟随系统', icon: <Monitor className="size-3.5" aria-hidden /> },
]

export function RoleBadge({ role, className }: { role: string | null | undefined; className?: string }) {
  if (!role) return null
  return (
    <Badge tone={roleTone(role)} className={className} title={`角色：${role}`}>
      {role}
    </Badge>
  )
}

function MenuItem({
  children,
  onSelect,
  disabled,
  icon,
}: {
  children: ReactNode
  onSelect: () => void
  disabled?: boolean
  icon?: ReactNode
}) {
  return (
    <DropdownMenu.Item
      disabled={disabled}
      onSelect={onSelect}
      className={cn(
        'flex w-full cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none transition-colors',
        'text-fg-2 data-[highlighted]:bg-surface-2 data-[highlighted]:text-fg data-[disabled]:pointer-events-none data-[disabled]:opacity-50',
      )}
    >
      {icon}
      {children}
    </DropdownMenu.Item>
  )
}

/**
 * 顶栏用户区：基于 `@radix-ui/react-dropdown-menu`（Portal + 焦点管理 + 碰撞翻转 + 键盘导航）。
 * - OIDC 会话：下拉里有「访问令牌」（PAT 弹层）与「刷新登录状态」；
 * - dev 部署（无 `/auth/*`）：下拉里是「切换 dev 身份」（Bearer subject）。
 */
export function UserMenu() {
  const { auth, subject, setSubject, reload } = useIdentity()
  const { nameOf } = useUserNames()
  const toast = useToast()
  const [open, setOpen] = useState(false)
  const [switchOpen, setSwitchOpen] = useState(false)
  const [tokensOpen, setTokensOpen] = useState(false)
  const [draft, setDraft] = useState(subject)
  const [refreshing, setRefreshing] = useState(false)
  const { preference, setPreference } = useTheme()
  const shouldRender = useExitPresence(open)

  useEffect(() => setDraft(subject), [subject])

  const refreshIdentity = async () => {
    setRefreshing(true)
    try {
      const identity = await api.getIdentity()
      setSubject(identity.user)
      reload()
      toast({
        title: '登录状态已刷新',
        description: `${identity.user} · 角色 ${identity.role}${identity.groups?.length ? ` · ${identity.groups.length} 个组` : ''}`,
        tone: 'ok',
      })
    } catch (e) {
      toast({ title: '刷新失败', description: toApiError(e).message, tone: 'err' })
    } finally {
      setRefreshing(false)
      setOpen(false)
    }
  }

  const submitSubject = () => {
    const next = draft.trim()
    if (!next) return
    setSubject(next)
    setSwitchOpen(false)
    toast({ title: `已切换身份：${next}`, description: `之后的请求都带 Authorization: Bearer ${next}`, tone: 'info' })
  }

  const oidc = auth.mode === 'oidc'
  const groups = auth.identity?.groups ?? []
  const avatarSeed = subject || 'argus'

  return (
    <>
      <DropdownMenu.Root open={open} onOpenChange={setOpen}>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            data-testid="user-menu-trigger"
            aria-label="账号与角色"
            className="flex items-center gap-2 rounded-md py-1 pl-3 pr-1.5 outline-none transition-colors hover:bg-surface-2 focus-visible:ring-[3px] focus-visible:ring-ring/50"
            title={oidc ? '登录会话' : 'dev 部署'}
          >
            <GrotBotAvatar seed={avatarSeed} size={26} className="shrink-0" />
            <span
              className="hidden max-w-[10rem] truncate text-xs text-fg-2 lg:inline"
              title={`${subject || '-'}${auth.role ? ` · ${auth.role}` : ''}`}
            >
              {(subject && nameOf(subject)) || '未登录'}
            </span>
            {USE_MOCK ? <span className="text-2xs text-fg-3" title="当前为 mock 数据">mock</span> : null}
            <RoleBadge role={auth.role} />
            <ChevronDown className="size-3.5 text-fg-3" aria-hidden />
          </button>
        </DropdownMenu.Trigger>

        {shouldRender ? (
          <DropdownMenu.Portal forceMount>
            <DropdownMenu.Content
              forceMount
              inert={!open}
              align="end"
              sideOffset={6}
              collisionPadding={12}
              aria-label="账号与外观"
              data-testid="user-menu"
              data-argus-glass="overlay"
              className="z-50 w-72 max-w-[calc(100vw-1.5rem)] rounded-lg border border-line bg-popover p-1.5 text-fg shadow-overlay outline-none data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out data-[state=closed]:pointer-events-none"
            >
              <div className="flex items-start gap-2.5 px-2 py-1.5">
                <GrotBotAvatar seed={avatarSeed} size={36} className="mt-0.5 shrink-0" />
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium text-fg">{(subject && nameOf(subject)) || '未登录'}</p>
                  {subject ? <p className="mt-0.5 truncate font-mono text-2xs text-fg-3">{subject}</p> : null}
                  <p className="mt-0.5 flex items-center gap-1.5 text-2xs text-fg-3">
                    {oidc ? '登录会话' : 'dev 部署'}
                    <RoleBadge role={auth.role} />
                    {auth.role === 'viewer' ? <span className="text-warn-text">只读</span> : null}
                  </p>
                  {groups.length > 0 ? (
                    <p className="mt-1.5 flex flex-wrap items-center gap-1">
                      {groups.slice(0, 5).map((group) => (
                        <span
                          key={group}
                          className="rounded-full bg-surface-3 px-1.5 py-0.5 font-mono text-2xs leading-none text-fg-3"
                          title={group}
                        >
                          {group}
                        </span>
                      ))}
                      {groups.length > 5 ? (
                        <span className="text-2xs text-fg-3">等 {groups.length} 个</span>
                      ) : null}
                    </p>
                  ) : null}
                </div>
              </div>

              <DropdownMenu.Separator className="my-1 h-px bg-line-soft" />
              {oidc ? (
                <>
                  <MenuItem
                    onSelect={() => setTokensOpen(true)}
                    icon={<KeyRound className="size-3.5" aria-hidden />}
                  >
                    访问令牌
                  </MenuItem>
                  <MenuItem
                    onSelect={() => void refreshIdentity()}
                    disabled={refreshing}
                    icon={<RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} aria-hidden />}
                  >
                    {refreshing ? '刷新中…' : '刷新登录状态'}
                  </MenuItem>
                </>
              ) : (
                <MenuItem
                  onSelect={() => setSwitchOpen(true)}
                  icon={<UserRound className="size-3.5" aria-hidden />}
                >
                  切换 dev 身份
                </MenuItem>
              )}

              <DropdownMenu.Separator className="my-1 h-px bg-line-soft" />
              <DropdownMenu.RadioGroup
                value={preference}
                onValueChange={(next) => setPreference(next as ThemePreference)}
                aria-label="主题"
                className="flex flex-col"
              >
                <DropdownMenu.Label className="px-2 py-1 text-2xs text-fg-3">主题</DropdownMenu.Label>
                {THEME_OPTIONS.map((option) => (
                  <DropdownMenu.RadioItem
                    key={option.value}
                    value={option.value}
                    data-testid={`theme-option-${option.value}`}
                    onSelect={(event) => event.preventDefault()}
                    className="flex w-full cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-fg-2 outline-none transition-colors data-[highlighted]:bg-surface-2 data-[highlighted]:text-fg"
                  >
                    {option.icon}
                    {option.label}
                    {preference === option.value ? (
                      <Check className="ml-auto size-3.5 text-primary-text" aria-hidden />
                    ) : null}
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>

              <DropdownMenu.Separator className="my-1 h-px bg-line-soft" />
              <ArgusAppearanceOptions />
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        ) : null}
      </DropdownMenu.Root>

      {oidc ? <AccessTokenDialog open={tokensOpen} onClose={() => setTokensOpen(false)} /> : null}

      <Dialog
        open={switchOpen}
        onClose={() => setSwitchOpen(false)}
        title="切换 dev 身份"
        description="dev 部署免登录；填写的 subject 会作为 Bearer 身份。"
        initialFocus="field"
        footer={
          <>
            <Button onClick={() => setSwitchOpen(false)}>取消</Button>
            <Button variant="primary" onClick={submitSubject}>
              保存
            </Button>
          </>
        }
      >
        <Field label="Bearer subject" hint="例如 dev / zhangsan / operator-01">
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitSubject()
            }}
            placeholder="dev"
          />
        </Field>
      </Dialog>
    </>
  )
}
