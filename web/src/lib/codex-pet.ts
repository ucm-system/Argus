/**
 * Codex-Pet 精灵图格式与运行时配置。
 *
 * 规范来源：`web/pets/*.zip`（构建前由 `scripts/sync-pets.mjs` 自动解压到 `public/pets/`
 * 并生成 `/pets/index.json`）。支持 V1（8×9，单帧 192×208）与 V2（8×11，含 16 向目光行）。
 */

export interface CodexPetManifest {
  id: string
  displayName: string
  description: string
  spritesheetUrl: string
  spriteVersionNumber: 1 | 2
  columns: number
  rows: number
  frameWidth: number
  frameHeight: number
  pixelated: boolean
  sourceZip?: string
}

export interface CodexPetCatalog {
  defaultPetId: string
  pets: CodexPetManifest[]
}

/** Codex-Pet V1/V2 行语义（0-indexed） */
export type CodexPetRowState =
  | 'idle'
  | 'running-right'
  | 'running-left'
  | 'waving'
  | 'jumping'
  | 'failed'
  | 'waiting'
  | 'running'
  | 'review'

export interface RowPlaybackSpec {
  row: number
  frames: number
  fps: number
  loop: boolean
}

export const CODEX_PET_ROW_SPECS: Record<CodexPetRowState, RowPlaybackSpec> = {
  idle: { row: 0, frames: 8, fps: 5, loop: true },
  'running-right': { row: 1, frames: 8, fps: 10, loop: true },
  'running-left': { row: 2, frames: 8, fps: 10, loop: true },
  waving: { row: 3, frames: 8, fps: 7, loop: false },
  jumping: { row: 4, frames: 8, fps: 8, loop: false },
  failed: { row: 5, frames: 8, fps: 8, loop: false },
  waiting: { row: 6, frames: 8, fps: 6, loop: true },
  running: { row: 7, frames: 8, fps: 9, loop: true },
  review: { row: 8, frames: 8, fps: 6, loop: false },
}

export const CODEX_PET_INDEX_URL = '/pets/index.json'

/** 全局轻量缓存：避免菜单与看板娘组件各自重复拉取 `/pets/index.json`。 */
let cachedCatalogPromise: Promise<CodexPetCatalog> | null = null

export function loadCodexPetCatalog(): Promise<CodexPetCatalog> {
  if (!cachedCatalogPromise) {
    cachedCatalogPromise = fetch(CODEX_PET_INDEX_URL, { cache: 'no-cache' })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = (await res.json()) as Partial<CodexPetCatalog>
        const pets = Array.isArray(data.pets) ? data.pets : []
        const defaultPetId =
          typeof data.defaultPetId === 'string' && pets.some((p) => p.id === data.defaultPetId)
            ? data.defaultPetId
            : pets[0]?.id ?? ''
        return { defaultPetId, pets }
      })
      .catch(() => {
        cachedCatalogPromise = null
        return { defaultPetId: '', pets: [] }
      })
  }
  return cachedCatalogPromise
}

export function resolvePet(catalog: CodexPetCatalog, preferredId: string): CodexPetManifest | null {
  if (catalog.pets.length === 0) return null
  return (
    catalog.pets.find((p) => p.id === preferredId) ??
    catalog.pets.find((p) => p.id === catalog.defaultPetId) ??
    catalog.pets[0] ??
    null
  )
}

/** 供 Task 详情页向看板娘同步当前任务状态（列表页不绑定）。 */
export type PetTaskMood = 'running' | 'waiting' | 'failed' | 'success'

let currentTaskMood: PetTaskMood | null = null
const moodListeners = new Set<(mood: PetTaskMood | null) => void>()

export function getPetTaskMood(): PetTaskMood | null {
  return currentTaskMood
}

export function setPetTaskMood(mood: PetTaskMood | null): void {
  if (currentTaskMood === mood) return
  currentTaskMood = mood
  for (const listener of moodListeners) listener(mood)
}

export function subscribePetTaskMood(listener: (mood: PetTaskMood | null) => void): () => void {
  moodListeners.add(listener)
  return () => {
    moodListeners.delete(listener)
  }
}
