import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Check, ChevronDown, KeyRound, Monitor, Moon, RefreshCw, Sun, UserRound } from 'lucide-react'
import { api, USE_MOCK } from '@/api'
import { toApiError } from '@/api/client'
import { roleTone } from '@/api/auth'
import { AccessTokenDialog } from '@/components/app/AccessTokenDialog'
import { ArgusAppearanceOptions } from '@/components/app/ArgusAppearanceOptions'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Field, Input } from '@/components/ui/input'
import { useToast } from '@/components/ui/toast'
import { GrotBotAvatar } from '@/components/app/GrotBotAvatar'
import { useIdentity } from '@/hooks/useIdentity'
import { useExitPresence } from '@/hooks/use-exit-presence'
import { useTheme, type ThemePreference } from '@/hooks/use-theme'
import { useUserNames } from '@/hooks/useUserNames'
import { cn } from '@/lib/utils'

/** 外观三选一（design/impl/web-and-delivery.md §5：入口在用户菜单，默认跟随系统）。 */
const THEME_OPTIONS: ReadonlyArray<{ value: ThemePreference; label: string; icon: React.ReactNode }> = [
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
  onClick,
  disabled,
  icon,
}: {
  children: React.ReactNode
  onClick: () => void
  disabled?: boolean
  icon?: React.ReactNode
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs transition-colors',
        'text-fg-2 hover:bg-surface-2 hover:text-fg disabled:cursor-not-allowed disabled:opacity-50',
      )}
    >
      {icon}
      {children}
    </button>
  )
}

/**
 * 顶栏用户区：头像 + 用户名 + 角色徽章 + 下拉。
 * - OIDC 会话：下拉里有「访问令牌」（PAT 弹层，D-83）与「刷新登录状态」；
 * - dev 部署（无 `/auth/*`）：下拉里是「切换 dev 身份」（Bearer subject）；
 *   dev 模式鉴权不消费 PAT（07 §2.5），所以不显示令牌入口。
 *
 * 「登出」改为「刷新登录状态」（#161，用户裁决 2026-12-01）：`POST /auth/logout` 只在
 * OIDC 模式存在，dev 部署点了只会报「登出失败」；且平台没有自己的会话体系
 * （不自建账号，§12.1），"登出"语义不成立。统一改为重新拉 /me 刷新身份与角色。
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
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const { preference, setPreference } = useTheme()
  /** 手写下拉也有退场：关闭后节点多留 150ms 播完淡出，期间 inert（不可 Tab、不被读屏念） */
  const shouldRender = useExitPresence(open)

  useEffect(() => setDraft(subject), [subject])

  useEffect(() => {
    if (!open) return
    // 打开后焦点移进第一项：否则键盘 / 读屏用户不知道菜单开了，Tab 也会先走完整张页面
    const frame = window.requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([disabled])')?.focus({ preventScroll: true })
    })
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      // Esc 关闭后焦点回到触发按钮（菜单是"从这里打开的"）
      triggerRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.cancelAnimationFrame(frame)
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  /** 菜单内键盘：↑↓ / Home / End 在菜单项之间移动焦点（roving，焦点不离开菜单） */
  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])') ?? [])
    if (items.length === 0) return
    const current = items.indexOf(document.activeElement as HTMLElement)
    let next = -1
    if (event.key === 'ArrowDown') next = (current + 1) % items.length
    else if (event.key === 'ArrowUp') next = (current - 1 + items.length) % items.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = items.length - 1
    else return
    event.preventDefault()
    items[next]?.focus({ preventScroll: true })
  }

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
    <div className="relative" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        data-testid="user-menu-trigger"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label="账号与角色"
        className="flex items-center gap-2 rounded-md py-1 pl-3 pr-1.5 transition-colors hover:bg-surface-2"
        title={oidc ? '登录会话' : 'dev 部署'}
      >
        <GrotBotAvatar seed={avatarSeed} size={26} className="shrink-0" />
        <span
          /* 用户名只在 lg 起显示：768–1023 时侧栏仍占 256px，把宽度留给面包屑里的当前页名 */
          className="hidden max-w-[10rem] truncate text-xs text-fg-2 lg:inline"
          title={`${subject || '-'}${auth.role ? ` · ${auth.role}` : ''}`}
        >
          {(subject && nameOf(subject)) || '未登录'}
        </span>
        {USE_MOCK ? <span className="text-2xs text-fg-3" title="当前为 mock 数据">mock</span> : null}
        <RoleBadge role={auth.role} />
        <ChevronDown className="size-3.5 text-fg-3" aria-hidden />
      </button>

      {shouldRender ? (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label="账号与外观"
          data-testid="user-menu"
          data-state={open ? 'open' : 'closed'}
          inert={!open}
          onKeyDown={onMenuKeyDown}
          className="absolute right-0 top-full z-50 mt-1.5 w-72 max-w-[calc(100vw-1.5rem)] rounded-md border border-line bg-popover p-1 shadow-overlay data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out data-[state=closed]:pointer-events-none"
        >
          <div className="flex items-start gap-2 px-2 py-1.5">
            <GrotBotAvatar seed={avatarSeed} size={36} className="mt-0.5 shrink-0" />
            <div className="min-w-0">
              <p className="truncate text-xs font-medium text-fg">{(subject && nameOf(subject)) || '未登录'}</p>
              {subject ? <p className="mt-0.5 truncate font-mono text-2xs text-fg-3">{subject}</p> : null}
              <p className="mt-0.5 flex items-center gap-1.5 text-2xs text-fg-3">
                {oidc ? '登录会话' : 'dev 部署'}
                <RoleBadge role={auth.role} />
                {auth.role === 'viewer' ? <span className="text-warn-text">只读</span> : null}
              </p>
              {/* groups 只用于排障：一眼看出"为什么我是这个角色" */}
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
          <div className="my-1 h-px bg-line-soft" />
          {oidc ? (
            <>
              <MenuItem
                onClick={() => {
                  setTokensOpen(true)
                  setOpen(false)
                }}
                icon={<KeyRound className="size-3.5" aria-hidden />}
              >
                访问令牌
              </MenuItem>
              <MenuItem
                onClick={() => void refreshIdentity()}
                disabled={refreshing}
                icon={<RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} aria-hidden />}
              >
                {refreshing ? '刷新中…' : '刷新登录状态'}
              </MenuItem>
            </>
          ) : (
            <MenuItem
              onClick={() => {
                setSwitchOpen(true)
                setOpen(false)
              }}
              icon={<UserRound className="size-3.5" aria-hidden />}
            >
              切换 dev 身份
            </MenuItem>
          )}
          <div className="my-1 h-px bg-line-soft" />
          {/* 主题：选中项用对勾标记（不只靠颜色）；切换后菜单不关，方便来回比较 */}
          <div role="group" aria-label="主题" className="flex flex-col">
            <p className="px-2 py-1 text-2xs text-fg-3">主题</p>
            {THEME_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                role="menuitemradio"
                aria-checked={preference === option.value}
                data-testid={`theme-option-${option.value}`}
                onClick={() => setPreference(option.value)}
                className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-fg-2 transition-colors hover:bg-surface-2 hover:text-fg"
              >
                {option.icon}
                {option.label}
                {preference === option.value ? (
                  <Check className="ml-auto size-3.5 text-primary-text" aria-hidden />
                ) : null}
              </button>
            ))}
          </div>
          <div className="my-1 h-px bg-line-soft" />
          <ArgusAppearanceOptions />
        </div>
      ) : null}

      {oidc ? <AccessTokenDialog open={tokensOpen} onClose={() => setTokensOpen(false)} /> : null}

      <Dialog
        open={switchOpen}
        onClose={() => setSwitchOpen(false)}
        title="切换 dev 身份"
        description="dev 部署免登录；填写的 subject 会作为 Bearer 身份。"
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
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitSubject()
            }}
            placeholder="dev"
          />
        </Field>
      </Dialog>
    </div>
  )
}
