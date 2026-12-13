import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'

/**
 * 主题（浅色 / 深色 / 跟随系统）。
 *
 * 规格见 `design/impl/web-and-delivery.md` §5「深色档」：深色是同一套令牌在 `.dark` 下的另一组值，
 * 默认**跟随系统**，用户可以在用户菜单里固定成浅色或深色。
 *
 * `index.html` 里有一段 pre-paint 内联脚本做同样的事（首帧前定主题，不闪白）；
 * 这里的 `applyTheme` 在挂载与切换时再跑一遍，保证 React 侧的状态与 DOM 一致。
 * 两边共用 localStorage 键 `argus:theme`——改一处要改两处。
 */

export type ThemePreference = 'light' | 'dark' | 'system'

const STORAGE_KEY = 'argus:theme'

function readPreference(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw
  } catch {
    /* 隐私模式下 localStorage 可能抛：按「跟随系统」处理 */
  }
  return 'system'
}

function prefersDark(): boolean {
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

/** 把偏好落到 `<html>`：`.dark` 类 + `color-scheme`（后者让原生控件 / 滚动条也跟着换）。 */
export function applyTheme(preference: ThemePreference): void {
  const dark = preference === 'dark' || (preference === 'system' && prefersDark())
  const root = document.documentElement
  root.classList.toggle('dark', dark)
  root.style.colorScheme = dark ? 'dark' : 'light'
}

export interface ThemeApi {
  preference: ThemePreference
  /** 当前实际生效的是不是深色（`system` 时取决于系统偏好）——给 CodeMirror 这类要选主题的组件用 */
  isDark: boolean
  setPreference: (next: ThemePreference) => void
}

const ThemeContext = createContext<ThemeApi | null>(null)

/** 挂在应用根部（main.tsx）：一个实例管全站，避免每个消费者各挂一套 matchMedia 监听。 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<ThemePreference>(readPreference)
  const [systemDark, setSystemDark] = useState<boolean>(prefersDark)

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => setSystemDark(media.matches)
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  const isDark = preference === 'dark' || (preference === 'system' && systemDark)

  useEffect(() => {
    // 跟着 `isDark` 落 DOM：偏好变了、或「跟随系统」时系统偏好变了，都会重新对齐
    const root = document.documentElement
    root.classList.toggle('dark', isDark)
    root.style.colorScheme = isDark ? 'dark' : 'light'
  }, [isDark])

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next)
    try {
      window.localStorage.setItem(STORAGE_KEY, next)
    } catch {
      /* 存不了就只在本次会话内生效 */
    }
  }, [])

  const value = useMemo<ThemeApi>(() => ({ preference, isDark, setPreference }), [preference, isDark, setPreference])

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme(): ThemeApi {
  const context = useContext(ThemeContext)
  if (!context) throw new Error('useTheme 必须在 <ThemeProvider> 内使用（见 src/main.tsx）')
  return context
}
