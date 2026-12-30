import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'

/**
 * Argus 云端少女装扮（与浅色/深色主题正交）。
 *
 * 两个独立开关，默认无背景、开启看板娘：
 *  - background（默认关闭）：浅色/深色各一张专用云端原画（直接铺满 + 半透明界面材质）；
 *  - mascot（默认开启）：悬浮透明动画看板娘（点击回应、空闲约 16 秒举镜查看一次）。
 *
 * 偏好写在 `localStorage['argus:cloud-appearance']`（JSON）。`index.html` 有一段同样的
 * pre-paint 脚本在 React 挂载前把 `data-argus-bg` / `data-argus-mascot` 落到 `<html>`，
 * 避免默认主题闪一帧原生外观。改键名或默认值要同时改 `index.html`。
 */

export interface ArgusAppearance {
  background: boolean
  mascot: boolean
  petId: string
}

export interface ArgusAppearanceApi extends ArgusAppearance {
  setBackground: (on: boolean) => void
  setMascot: (on: boolean) => void
  setPetId: (id: string) => void
}

export const APPEARANCE_STORAGE_KEY = 'argus:cloud-appearance'

export const DEFAULT_PET_ID = 'argus-chan'

export const DEFAULT_APPEARANCE: ArgusAppearance = { background: false, mascot: true, petId: DEFAULT_PET_ID }

/** 解析持久化偏好：缺省 / 损坏 / 非布尔值都回落到默认配置（无背景 + 开启看板娘）。 */
export function parseAppearance(raw: string | null): ArgusAppearance {
  if (!raw) return DEFAULT_APPEARANCE
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object') return DEFAULT_APPEARANCE
    const record = value as Record<string, unknown>
    return {
      background: typeof record.background === 'boolean' ? record.background : DEFAULT_APPEARANCE.background,
      mascot: typeof record.mascot === 'boolean' ? record.mascot : DEFAULT_APPEARANCE.mascot,
      petId: typeof record.petId === 'string' && record.petId.trim() ? record.petId.trim() : DEFAULT_PET_ID,
    }
  } catch {
    return DEFAULT_APPEARANCE
  }
}

function readAppearance(): ArgusAppearance {
  try {
    return parseAppearance(window.localStorage.getItem(APPEARANCE_STORAGE_KEY))
  } catch {
    /* 隐私模式下 localStorage 可能抛：按默认开启处理 */
    return DEFAULT_APPEARANCE
  }
}

/** 把装扮状态落到 `<html data-argus-bg / data-argus-mascot>`：样式与背景层只看这两个属性。 */
export function applyAppearance(appearance: ArgusAppearance): void {
  const root = document.documentElement
  root.dataset.argusBg = appearance.background ? 'on' : 'off'
  root.dataset.argusMascot = appearance.mascot ? 'on' : 'off'
}

const AppearanceContext = createContext<ArgusAppearanceApi | null>(null)

export function ArgusAppearanceProvider({ children }: { children: ReactNode }) {
  const [appearance, setAppearance] = useState<ArgusAppearance>(readAppearance)

  // layout effect：切换后在同一次提交里落属性，不出现"先关掉材质、下一帧才收背景"的闪动。
  useLayoutEffect(() => {
    applyAppearance(appearance)
  }, [appearance])

  const update = useCallback((patch: Partial<ArgusAppearance>) => {
    setAppearance((prev) => {
      const next = { ...prev, ...patch }
      try {
        window.localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(next))
      } catch {
        /* 存不了就只在本次会话内生效 */
      }
      return next
    })
  }, [])

  const setBackground = useCallback((on: boolean) => update({ background: on }), [update])
  const setMascot = useCallback((on: boolean) => update({ mascot: on }), [update])
  const setPetId = useCallback((id: string) => update({ petId: id }), [update])
  const value = useMemo<ArgusAppearanceApi>(
    () => ({ ...appearance, setBackground, setMascot, setPetId }),
    [appearance, setBackground, setMascot, setPetId],
  )

  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>
}

export function useArgusAppearance(): ArgusAppearanceApi {
  const context = useContext(AppearanceContext)
  if (!context) throw new Error('useArgusAppearance 必须在 <ArgusAppearanceProvider> 内使用（见 src/App.tsx）')
  return context
}
