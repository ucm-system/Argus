import { useCallback, useSyncExternalStore } from 'react'

/**
 * 日志阅读偏好：Pod 日志与 Runner 日志（以及产物里的文本预览）共用一份。
 * 存 localStorage；读不到 / 写不进时退回进程内内存，不让面板崩。
 */
export const LOG_VIEW_PREFS_KEY = 'argus:log-view-prefs'
export const LOG_FONT_SIZE_MIN = 11
export const LOG_FONT_SIZE_MAX = 20
export const LOG_FONT_SIZE_DEFAULT = 13

export const LOG_VIEW_THEMES = [
  { id: 'argus-dark', label: 'Argus 深色' },
  { id: 'github-light', label: 'GitHub 浅色' },
  { id: 'solarized-dark', label: 'Solarized 深色' },
  { id: 'auto', label: '跟随站点主题' },
] as const

export type LogViewThemeId = (typeof LOG_VIEW_THEMES)[number]['id']

export interface LogViewPrefs {
  theme: LogViewThemeId
  fontSize: number
  /** 自动换行：默认开；关闭后长行横向滚动 */
  wrap: boolean
  /** 显示行号：默认关 */
  lineNumbers: boolean
}

export const DEFAULT_LOG_VIEW_PREFS: LogViewPrefs = {
  theme: 'argus-dark',
  fontSize: LOG_FONT_SIZE_DEFAULT,
  wrap: true,
  lineNumbers: false,
}

function isTheme(value: unknown): value is LogViewThemeId {
  return LOG_VIEW_THEMES.some((theme) => theme.id === value)
}

export function clampLogFontSize(value: unknown): number {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number)) return LOG_FONT_SIZE_DEFAULT
  return Math.min(LOG_FONT_SIZE_MAX, Math.max(LOG_FONT_SIZE_MIN, Math.round(number)))
}

/** 把任意来源（localStorage / 调用方 patch）归一化成合法偏好。 */
export function normalizeLogViewPrefs(value: unknown): LogViewPrefs {
  const source = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    theme: isTheme(source.theme) ? source.theme : DEFAULT_LOG_VIEW_PREFS.theme,
    fontSize: source.fontSize === undefined ? DEFAULT_LOG_VIEW_PREFS.fontSize : clampLogFontSize(source.fontSize),
    wrap: typeof source.wrap === 'boolean' ? source.wrap : DEFAULT_LOG_VIEW_PREFS.wrap,
    lineNumbers: typeof source.lineNumbers === 'boolean' ? source.lineNumbers : DEFAULT_LOG_VIEW_PREFS.lineNumbers,
  }
}

function readStorage(): LogViewPrefs {
  try {
    const raw = window.localStorage.getItem(LOG_VIEW_PREFS_KEY)
    if (!raw) return { ...DEFAULT_LOG_VIEW_PREFS }
    return normalizeLogViewPrefs(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_LOG_VIEW_PREFS }
  }
}

let current: LogViewPrefs | null = null
let storageBound = false
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

function writeStorage(prefs: LogViewPrefs) {
  try {
    window.localStorage.setItem(LOG_VIEW_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // 隐私模式 / 配额满：本次会话仍用内存里的偏好。
  }
}

function getSnapshot(): LogViewPrefs {
  if (current === null) current = readStorage()
  return current
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (!storageBound && typeof window !== 'undefined') {
    storageBound = true
    // 两个标签页各开一个日志面板时保持同步。
    window.addEventListener('storage', (event) => {
      if (event.key !== LOG_VIEW_PREFS_KEY && event.key !== null) return
      current = readStorage()
      emit()
    })
  }
  return () => {
    listeners.delete(listener)
  }
}

/** 更新偏好（浅合并），立即持久化并通知所有日志面板。 */
export function updateLogViewPrefs(patch: Partial<LogViewPrefs>) {
  const next = normalizeLogViewPrefs({ ...getSnapshot(), ...patch })
  current = next
  writeStorage(next)
  emit()
}

/** 恢复默认：深色 Argus 终端、13px、自动换行、不显示行号。 */
export function resetLogViewPrefs() {
  current = { ...DEFAULT_LOG_VIEW_PREFS }
  writeStorage(current)
  emit()
}

/** 测试 / 非 React 环境可重置进程内缓存（不写 localStorage）。 */
export function resetLogViewPrefsCache() {
  current = null
}

export function useLogViewPrefs(): readonly [LogViewPrefs, typeof updateLogViewPrefs] {
  const prefs = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const update = useCallback(updateLogViewPrefs, [])
  return [prefs, update] as const
}
