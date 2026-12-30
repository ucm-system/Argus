import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { AlertCircle, AlertTriangle, ArrowDownToLine, ArrowUpToLine, Search, Settings2, X } from 'lucide-react'
import { buttonClassName } from '@/components/ui/button'
import { Input, Select } from '@/components/ui/input'
import { useExitPresence } from '@/hooks/use-exit-presence'
import {
  LOG_FONT_SIZE_MAX,
  LOG_FONT_SIZE_MIN,
  LOG_VIEW_THEMES,
  resetLogViewPrefs,
  useLogViewPrefs,
  type LogViewThemeId,
} from '@/lib/log-view-prefs'
import { cn } from '@/lib/utils'

export type LogLevelFilter = 'all' | 'error' | 'warn'

/**
 * 日志工作台的筛选 + 级别快筛 + 跳顶/跳底 + 阅读设置（Radix Popover 浮层，不挤压日志区）。
 */
export function LogReaderControls({
  testIdPrefix,
  query,
  onQueryChange,
  total,
  visible,
  levelFilter = 'all',
  onLevelFilterChange,
  levelCounts,
  inputRef,
  onScrollTop,
  onScrollBottom,
  className,
}: {
  testIdPrefix: string
  query: string
  onQueryChange: (value: string) => void
  total: number
  visible: number
  levelFilter?: LogLevelFilter
  onLevelFilterChange?: (level: LogLevelFilter) => void
  levelCounts?: { error: number; warn: number }
  inputRef?: RefObject<HTMLInputElement | null>
  onScrollTop?: () => void
  onScrollBottom?: () => void
  className?: string
}) {
  const [prefs, updatePrefs] = useLogViewPrefs()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [fontDraft, setFontDraft] = useState(String(prefs.fontSize))
  const settingsId = useId()
  const settingsButtonRef = useRef<HTMLButtonElement>(null)
  const shouldRenderSettings = useExitPresence(settingsOpen)

  useEffect(() => {
    setFontDraft(String(prefs.fontSize))
  }, [prefs.fontSize])

  const settingsButtonClass = buttonClassName({ size: 'sm', variant: 'secondary' })
  const errorCount = levelCounts?.error ?? 0
  const warnCount = levelCounts?.warn ?? 0

  return (
    <div className={cn('flex flex-wrap items-center gap-2', className)}>
      <div className="relative min-w-[11rem] flex-1 sm:max-w-xs">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3" aria-hidden />
        <Input
          ref={inputRef}
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && query !== '') {
              event.preventDefault()
              event.stopPropagation()
              onQueryChange('')
            }
          }}
          placeholder="筛选日志（Ctrl+F）"
          aria-label="筛选日志"
          data-testid="log-filter-input"
          autoComplete="off"
          spellCheck={false}
          className="h-8 !w-full pl-8 pr-8 text-xs [&::-webkit-search-cancel-button]:hidden"
        />
        {query !== '' ? (
          <button
            type="button"
            aria-label="清空筛选"
            title="清空筛选"
            data-testid={`${testIdPrefix}-filter-clear`}
            onClick={() => {
              onQueryChange('')
              inputRef?.current?.focus()
            }}
            className="absolute right-1 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-fg-3 outline-none transition-colors hover:bg-line-soft hover:text-fg focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        ) : null}
      </div>

      {onLevelFilterChange && (errorCount > 0 || warnCount > 0) ? (
        <div className="flex items-center gap-1.5" role="group" aria-label="按日志级别快筛">
          {errorCount > 0 ? (
            <button
              type="button"
              aria-pressed={levelFilter === 'error'}
              data-testid={`${testIdPrefix}-level-error`}
              onClick={() => onLevelFilterChange(levelFilter === 'error' ? 'all' : 'error')}
              className={cn(
                'inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-2xs font-medium tabular-nums outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/60',
                levelFilter === 'error'
                  ? 'border-danger/40 bg-danger-chip text-danger-text'
                  : 'border-line bg-surface text-danger-text hover:border-danger/30 hover:bg-danger-weak',
              )}
            >
              <AlertCircle className="size-3 shrink-0" aria-hidden />
              错误 {errorCount}
            </button>
          ) : null}
          {warnCount > 0 ? (
            <button
              type="button"
              aria-pressed={levelFilter === 'warn'}
              data-testid={`${testIdPrefix}-level-warn`}
              onClick={() => onLevelFilterChange(levelFilter === 'warn' ? 'all' : 'warn')}
              className={cn(
                'inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-2xs font-medium tabular-nums outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/60',
                levelFilter === 'warn'
                  ? 'border-warn/40 bg-warn-chip text-warn-text'
                  : 'border-line bg-surface text-warn-text hover:border-warn/30 hover:bg-warn-weak',
              )}
            >
              <AlertTriangle className="size-3 shrink-0" aria-hidden />
              告警 {warnCount}
            </button>
          ) : null}
        </div>
      ) : null}

      <span
        data-testid={`${testIdPrefix}-filter-count`}
        role="status"
        aria-live="polite"
        className="whitespace-nowrap text-2xs tabular-nums text-fg-3"
      >
        筛选后 {visible} / 共 {total} 行
      </span>

      <div className="ml-auto flex items-center gap-1.5">
        {onScrollTop && total > 0 ? (
          <button
            type="button"
            aria-label="跳到日志顶部"
            title="跳到顶部"
            data-testid={`${testIdPrefix}-scroll-top`}
            onClick={onScrollTop}
            className={cn(settingsButtonClass, 'px-2')}
          >
            <ArrowUpToLine className="size-3.5" aria-hidden />
          </button>
        ) : null}
        {onScrollBottom && total > 0 ? (
          <button
            type="button"
            aria-label="跳到日志底部"
            title="跳到底部"
            data-testid={`${testIdPrefix}-scroll-bottom`}
            onClick={onScrollBottom}
            className={cn(settingsButtonClass, 'px-2')}
          >
            <ArrowDownToLine className="size-3.5" aria-hidden />
          </button>
        ) : null}

        <Popover.Root open={settingsOpen} onOpenChange={setSettingsOpen}>
          <Popover.Trigger asChild>
            <button
              ref={settingsButtonRef}
              type="button"
              aria-label="日志阅读设置"
              aria-expanded={settingsOpen}
              aria-controls={settingsOpen ? settingsId : undefined}
              data-testid={`${testIdPrefix}-settings`}
              className={settingsButtonClass}
            >
              <Settings2 className="size-3.5" aria-hidden />
              阅读设置
            </button>
          </Popover.Trigger>

          {shouldRenderSettings ? (
            <Popover.Portal forceMount>
              <Popover.Content
                forceMount
                inert={!settingsOpen}
                id={settingsId}
                align="end"
                sideOffset={6}
                collisionPadding={12}
                role="group"
                aria-label="日志阅读设置"
                data-testid="log-settings-panel"
                data-argus-glass="overlay"
                onEscapeKeyDown={(event) => {
                  event.stopPropagation()
                  setSettingsOpen(false)
                  settingsButtonRef.current?.focus()
                }}
                className="z-50 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-3 rounded-lg border border-line bg-popover p-3.5 text-fg shadow-overlay outline-none data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out data-[state=closed]:pointer-events-none"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-fg">阅读设置</span>
                  <button
                    type="button"
                    data-testid="log-settings-reset"
                    onClick={() => resetLogViewPrefs()}
                    className="inline-flex h-7 items-center rounded-sm px-2 text-2xs text-fg-2 outline-none transition-colors hover:bg-surface-2 hover:text-fg focus-visible:ring-2 focus-visible:ring-ring/60"
                  >
                    重置阅读设置
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <label className="col-span-2 flex flex-col gap-1 text-2xs text-fg-2">
                    主题
                    <Select
                      data-testid="log-theme-select"
                      aria-label="日志主题"
                      value={prefs.theme}
                      onChange={(event) => updatePrefs({ theme: event.target.value as LogViewThemeId })}
                      className="h-8 text-xs"
                    >
                      {LOG_VIEW_THEMES.map((theme) => (
                        <option key={theme.id} value={theme.id}>
                          {theme.label}
                        </option>
                      ))}
                    </Select>
                  </label>

                  <label className="col-span-2 flex flex-col gap-1 text-2xs text-fg-2">
                    字号（px）
                    <Input
                      type="number"
                      inputMode="numeric"
                      min={LOG_FONT_SIZE_MIN}
                      max={LOG_FONT_SIZE_MAX}
                      step={1}
                      value={fontDraft}
                      data-testid="log-font-size"
                      aria-label="日志字号"
                      title={`${LOG_FONT_SIZE_MIN}–${LOG_FONT_SIZE_MAX} px`}
                      onChange={(event) => {
                        const raw = event.target.value
                        setFontDraft(raw)
                        const size = Number(raw)
                        if (raw.trim() !== '' && Number.isInteger(size) && size >= LOG_FONT_SIZE_MIN && size <= LOG_FONT_SIZE_MAX) {
                          updatePrefs({ fontSize: size })
                        }
                      }}
                      onBlur={() => setFontDraft(String(prefs.fontSize))}
                      className="h-8 text-xs tabular-nums"
                    />
                  </label>

                  <label className="flex h-8 cursor-pointer items-center gap-2 text-xs text-fg-2">
                    <input
                      type="checkbox"
                      checked={prefs.wrap}
                      data-testid="log-line-wrap"
                      aria-label="自动换行"
                      onChange={(event) => updatePrefs({ wrap: event.target.checked })}
                      className="size-3.5 accent-primary"
                    />
                    自动换行
                  </label>

                  <label className="flex h-8 cursor-pointer items-center gap-2 text-xs text-fg-2">
                    <input
                      type="checkbox"
                      checked={prefs.lineNumbers}
                      data-testid="log-line-numbers"
                      aria-label="显示行号"
                      onChange={(event) => updatePrefs({ lineNumbers: event.target.checked })}
                      className="size-3.5 accent-primary"
                    />
                    显示行号
                  </label>
                </div>
              </Popover.Content>
            </Popover.Portal>
          ) : null}
        </Popover.Root>
      </div>
    </div>
  )
}

/**
 * 面板级 Ctrl/Cmd+F：焦点在面板里、或在别处但不在输入框里时都聚焦「筛选日志」。
 * 页面上同时有多个可见日志面板时，只让焦点所在的那一个接管，避免互相抢焦点。
 */
export function useLogFilterShortcut(
  panelRef: RefObject<HTMLElement | null>,
  inputRef: RefObject<HTMLInputElement | null>,
) {
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== 'f') return
      const panel = panelRef.current
      const input = inputRef.current
      if (!panel || !input || panel.getClientRects().length === 0) return
      if (panel.closest('[aria-hidden="true"], [inert]')) return
      const active = document.activeElement
      if (
        active instanceof HTMLElement &&
        active.closest('input, textarea, select, [contenteditable="true"]') &&
        !panel.contains(active)
      ) {
        return
      }
      const visiblePanels = Array.from(document.querySelectorAll('[data-log-panel]')).filter(
        (node) => node.getClientRects().length > 0 && !node.closest('[aria-hidden="true"], [inert]'),
      )
      if (visiblePanels.length > 0 && !visiblePanels.includes(panel)) return
      if (visiblePanels.length > 1) {
        const activePanel = active instanceof Element ? active.closest('[data-log-panel]') : null
        if (activePanel !== panel) return
      }
      event.preventDefault()
      input.focus()
      input.select()
    }
    window.addEventListener('keydown', handle, true)
    return () => window.removeEventListener('keydown', handle, true)
  }, [panelRef, inputRef])
}
