import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { useArgusAppearance } from '@/hooks/use-argus-appearance'
import {
  CODEX_PET_ROW_SPECS,
  getPetTaskMood,
  loadCodexPetCatalog,
  resolvePet,
  subscribePetTaskMood,
  type CodexPetManifest,
  type CodexPetRowState,
  type PetTaskMood,
} from '@/lib/codex-pet'

/**
 * Codex-Pet 精灵图看板娘运行时（统一落位右下角，支持拖动与切换预置宠物）。
 *
 * 互动与状态绑定：
 *  - 默认 `idle`（row 0）循环；
 *  - 点击轮换：`cheer`（waving row 3）→ `jump`（row 4）→ `waiting`（row 6）→ `inspect`（review row 8）；
 *  - 拖动按方向播 `running-right`（row 1）/ `running-left`（row 2）；
 *  - 空闲约 16 秒自动轮换：`inspect`（review row 8）→ `waiting`（row 6）→ `patrol`（running row 7）→ `jump`（row 4）；
 *  - 在 Task 详情页时响应当前任务状态（`running` / `waiting` 循环，`failed` / `success` 单次提醒）。
 */

type ClipId =
  | 'idle'
  | 'cheer'
  | 'jump'
  | 'inspect'
  | 'working'
  | 'waiting'
  | 'failed'
  | 'drag-left'
  | 'drag-right'

const CLIP_TO_ROW: Record<ClipId, CodexPetRowState> = {
  idle: 'idle',
  cheer: 'waving',
  jump: 'jumping',
  inspect: 'review',
  working: 'review',
  waiting: 'waiting',
  failed: 'failed',
  'drag-left': 'running-left',
  'drag-right': 'running-right',
}

/** 仅允许单次播放的动作播完回 idle；循环动作在待机轮换里限时长自动收尾。 */
const IDLE_ROTATION: ReadonlyArray<{ clip: ClipId; durationMs?: number; argusText: string; otherText: (name: string) => string }> = [
  { clip: 'inspect', argusText: '让我用放大镜看看……', otherText: (n) => `${n} 正在巡检…` },
  { clip: 'waiting', durationMs: 3_200, argusText: '检查一下各项进度～', otherText: (n) => `${n} 正在观察…` },
  { clip: 'jump', argusText: '活动一下筋骨！', otherText: (n) => `${n} 开心跳了一下～` },
]

const CLICK_SEQUENCE: ReadonlyArray<{ clip: ClipId; durationMs?: number; argusText: string; otherText: (name: string) => string }> = [
  { clip: 'cheer', argusText: '好耶！今天也要顺顺利利～', otherText: (n) => `${n} 向你挥了挥手～` },
  { clip: 'jump', argusText: '嘿咻！充满干劲！', otherText: (n) => `${n} 高兴地蹦起来啦～` },
  { clip: 'waiting', durationMs: 2_800, argusText: '让我仔细看看～', otherText: (n) => `${n} 正认真盯着屏幕～` },
  { clip: 'inspect', argusText: '正在记录测试笔记……', otherText: (n) => `${n} 正在努力工作中…` },
]

const IDLE_BEFORE_ACTION_MS = 16_000
const BUBBLE_MS = 3_200
const DRAG_THRESHOLD = 5
const PET_WIDTH = 192
const PET_HEIGHT = 208
const PET_POSITION_STORAGE_KEY = 'argus:cloud-pet-position'

type PetPosition = { x: number; y: number }

const CONTROL_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  'label',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

function clampPosition(position: PetPosition): PetPosition {
  const maxX = Math.max(0, window.innerWidth - PET_WIDTH)
  const maxY = Math.max(0, window.innerHeight - PET_HEIGHT)
  return { x: Math.min(Math.max(position.x, 0), maxX), y: Math.min(Math.max(position.y, 0), maxY) }
}

function readStoredPosition(): PetPosition | null {
  try {
    const raw = window.localStorage.getItem(PET_POSITION_STORAGE_KEY)
    if (!raw) return null
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object') return null
    const { x, y } = value as { x?: unknown; y?: unknown }
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null
    return clampPosition({ x, y })
  } catch {
    return null
  }
}

function storePosition(position: PetPosition): void {
  try {
    window.localStorage.setItem(PET_POSITION_STORAGE_KEY, JSON.stringify(position))
  } catch {
    /* 存不了就只在本次会话里生效 */
  }
}

function detectActiveColumnsByRow(
  img: HTMLImageElement,
  columns: number,
  rows: number,
  cellW: number,
  cellH: number,
): number[][] {
  const fallback = Array.from({ length: columns }, (_, idx) => idx)
  try {
    const probe = document.createElement('canvas')
    const scale = 0.25
    const sw = Math.max(1, Math.round(cellW * scale))
    const sh = Math.max(1, Math.round(cellH * scale))
    probe.width = sw
    probe.height = sh
    const ctx = probe.getContext('2d', { willReadFrequently: true })
    if (!ctx) return Array.from({ length: rows }, () => fallback)

    const result: number[][] = []
    for (let r = 0; r < rows; r += 1) {
      const cols: number[] = []
      for (let c = 0; c < columns; c += 1) {
        ctx.clearRect(0, 0, sw, sh)
        ctx.drawImage(img, c * cellW, r * cellH, cellW, cellH, 0, 0, sw, sh)
        const data = ctx.getImageData(0, 0, sw, sh).data
        let nonEmpty = 0
        for (let i = 3; i < data.length; i += 4) {
          if ((data[i] ?? 0) > 20) {
            nonEmpty += 1
            if (nonEmpty >= 8) break
          }
        }
        if (nonEmpty >= 8) cols.push(c)
      }
      result.push(cols.length > 0 ? cols : [0])
    }
    return result
  } catch {
    return Array.from({ length: rows }, () => fallback)
  }
}

function PetStage({ pet }: { pet: CodexPetManifest }) {
  const [clip, setClip] = useState<ClipId>('idle')
  const [taskMood, setTaskMood] = useState<PetTaskMood | null>(getPetTaskMood)
  const [bubble, setBubble] = useState('')
  const [customPos, setCustomPos] = useState<PetPosition | null>(readStoredPosition)
  const [dragging, setDragging] = useState(false)
  const [loadedImg, setLoadedImg] = useState<HTMLImageElement | null>(null)
  const activeColsRef = useRef<number[][]>([])
  const rootRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLButtonElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const bubbleTimer = useRef<number | undefined>(undefined)
  const actionReturnTimer = useRef<number | undefined>(undefined)
  const idleIdxRef = useRef(0)
  const clickIdxRef = useRef(0)
  const customRef = useRef(customPos)
  customRef.current = customPos
  const draggingRef = useRef(false)
  const clipRef = useRef(clip)
  clipRef.current = clip
  const frameResetRef = useRef(0)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
    previous: PetPosition | null
    moved: boolean
    last: PetPosition | null
    lastClientX: number
  } | null>(null)
  const suppressClickUntil = useRef(0)
  const recalcHitRef = useRef<((x: number, y: number) => void) | null>(null)

  const restClipForMood = useCallback((mood: PetTaskMood | null): ClipId => {
    if (mood === 'running') return 'working'
    if (mood === 'waiting') return 'waiting'
    return 'idle'
  }, [])

  const say = useCallback((text: string) => {
    setBubble(text)
    window.clearTimeout(bubbleTimer.current)
    bubbleTimer.current = window.setTimeout(() => setBubble(''), BUBBLE_MS)
  }, [])

  const clearActionReturn = useCallback(() => {
    window.clearTimeout(actionReturnTimer.current)
    actionReturnTimer.current = undefined
  }, [])

  // 订阅 Task 详情页状态（列表页为 null）
  useEffect(() => {
    return subscribePetTaskMood((mood) => setTaskMood(mood))
  }, [])

  // Task 状态变化时触发对应动作/表情
  useEffect(() => {
    if (draggingRef.current) return
    clearActionReturn()
    if (taskMood === 'running') {
      setClip('working')
    } else if (taskMood === 'waiting') {
      setClip('waiting')
    } else if (taskMood === 'failed') {
      setClip('failed')
      say(pet.id === 'argus-chan' ? '发现异常，快来看看～' : `${pet.displayName} 发现任务失败了…`)
    } else if (taskMood === 'success') {
      setClip('jump')
      say(pet.id === 'argus-chan' ? '太棒啦！任务完成～' : `${pet.displayName} 庆祝任务成功～`)
    } else {
      setClip('idle')
    }
  }, [taskMood, pet.id, pet.displayName, say, clearActionReturn])

  // 加载精灵图并在离屏画布分析每行有效帧
  useEffect(() => {
    let cancelled = false
    setLoadedImg(null)
    activeColsRef.current = []
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => {
      if (cancelled) return
      const cellW = img.naturalWidth / pet.columns
      const cellH = img.naturalHeight / pet.rows
      activeColsRef.current = detectActiveColumnsByRow(img, pet.columns, pet.rows, cellW, cellH)
      setLoadedImg(img)
    }
    img.src = pet.spritesheetUrl
    return () => {
      cancelled = true
    }
  }, [pet.spritesheetUrl, pet.columns, pet.rows])

  useEffect(() => {
    setClip(restClipForMood(getPetTaskMood()))
    frameResetRef.current = performance.now()
  }, [pet.id, restClipForMood])

  // Canvas 动画循环
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !loadedImg) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const targetW = Math.round(PET_WIDTH * dpr)
    const targetH = Math.round(PET_HEIGHT * dpr)
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }

    const cellW = loadedImg.naturalWidth / pet.columns
    const cellH = loadedImg.naturalHeight / pet.rows
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches

    const drawFrame = (row: number, col: number) => {
      ctx.clearRect(0, 0, targetW, targetH)
      ctx.imageSmoothingEnabled = !pet.pixelated
      ctx.imageSmoothingQuality = pet.pixelated ? 'low' : 'high'
      const safeRow = Math.min(Math.max(row, 0), pet.rows - 1)
      const safeCol = Math.min(Math.max(col, 0), pet.columns - 1)
      ctx.drawImage(
        loadedImg,
        safeCol * cellW,
        safeRow * cellH,
        cellW,
        cellH,
        0,
        0,
        targetW,
        targetH,
      )
    }

    const rowState = CLIP_TO_ROW[clip]
    const spec = CODEX_PET_ROW_SPECS[rowState]
    const shouldLoop = clip === 'working' ? true : spec.loop
    const activeCols = activeColsRef.current[spec.row] ?? Array.from({ length: spec.frames }, (_, i) => i)
    const frameCount = activeCols.length

    if (reducedMotion || frameCount <= 1) {
      drawFrame(spec.row, activeCols[0] ?? 0)
      return
    }

    let rafId = 0
    let lastDrawnIdx = -1
    const startedAt = performance.now()
    frameResetRef.current = startedAt
    const frameDurationMs = 1000 / spec.fps

    const tick = (now: number) => {
      const elapsed = Math.max(0, now - frameResetRef.current)
      const rawIdx = Math.floor(elapsed / frameDurationMs)

      if (!shouldLoop && rawIdx >= frameCount) {
        if (clipRef.current === clip) setClip(restClipForMood(getPetTaskMood()))
        return
      }

      const idx = rawIdx % frameCount
      if (idx !== lastDrawnIdx) {
        lastDrawnIdx = idx
        drawFrame(spec.row, activeCols[idx] ?? 0)
      }
      rafId = window.requestAnimationFrame(tick)
    }

    rafId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(rafId)
  }, [loadedImg, clip, pet.columns, pet.rows, pet.pixelated, pet.id, restClipForMood])

  useEffect(() => {
    return () => {
      window.clearTimeout(bubbleTimer.current)
      clearActionReturn()
    }
  }, [clearActionReturn])

  // 空闲轮换（仅在无 Task 进行态驱动时启用）
  useEffect(() => {
    if (clip !== 'idle' || taskMood === 'running' || taskMood === 'waiting') return
    const timer = window.setTimeout(() => {
      const item = IDLE_ROTATION[idleIdxRef.current % IDLE_ROTATION.length]!
      idleIdxRef.current += 1
      clearActionReturn()
      setClip(item.clip)
      say(pet.id === 'argus-chan' ? item.argusText : item.otherText(pet.displayName))
      if (item.durationMs) {
        actionReturnTimer.current = window.setTimeout(() => {
          setClip(restClipForMood(getPetTaskMood()))
        }, item.durationMs)
      }
    }, IDLE_BEFORE_ACTION_MS)
    return () => window.clearTimeout(timer)
  }, [clip, taskMood, say, pet.id, pet.displayName, clearActionReturn, restClipForMood])

  useEffect(() => {
    if (!customPos) return
    const onResize = () => {
      const current = customRef.current
      if (!current) return
      const next = clampPosition(current)
      if (next.x !== current.x || next.y !== current.y) {
        customRef.current = next
        setCustomPos(next)
      }
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [customPos])

  useEffect(() => {
    const stage = stageRef.current
    const root = rootRef.current
    if (!stage || !root) return
    let hot = false
    let lastX = 0
    let lastY = 0
    let hasPointer = false

    const setHot = (next: boolean) => {
      if (next === hot) return
      hot = next
      if (next) stage.dataset.hit = 'true'
      else delete stage.dataset.hit
    }

    const overMascot = (x: number, y: number) => {
      const rect = stage.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return false
      const nx = (x - rect.left) / rect.width
      const ny = (y - rect.top) / rect.height
      return ((nx - 0.5) / 0.4) ** 2 + ((ny - 0.54) / 0.44) ** 2 <= 1
    }

    const elementUnder = (x: number, y: number) =>
      document.elementsFromPoint(x, y).find((element) => !root.contains(element)) ?? null

    const evaluate = (x: number, y: number) => {
      if (draggingRef.current) return
      hasPointer = true
      lastX = x
      lastY = y
      if (!overMascot(x, y)) {
        setHot(false)
        return
      }
      const controlUnder = !customRef.current && Boolean(elementUnder(x, y)?.closest(CONTROL_SELECTOR))
      setHot(!controlUnder)
    }
    recalcHitRef.current = evaluate

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      evaluate(event.clientX, event.clientY)
    }
    const onViewportChange = () => {
      if (draggingRef.current) return
      if (hasPointer) evaluate(lastX, lastY)
      else setHot(false)
    }
    const onPointerOut = (event: PointerEvent) => {
      if (!event.relatedTarget && !draggingRef.current) setHot(false)
    }
    const onClickCapture = (event: MouseEvent) => {
      if (event.button !== 0 || event.detail === 0) return
      const insideRoot = event.target instanceof Node && root.contains(event.target)
      if (performance.now() < suppressClickUntil.current) {
        if (!insideRoot) {
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }
      if (insideRoot) return
      if (!overMascot(event.clientX, event.clientY)) return
      if (!customRef.current && event.target instanceof Element && event.target.closest(CONTROL_SELECTOR)) return
      event.preventDefault()
      event.stopPropagation()
      stage.click()
    }

    window.addEventListener('pointermove', onPointerMove, { passive: true })
    window.addEventListener('pointerout', onPointerOut, { passive: true })
    window.addEventListener('scroll', onViewportChange, { capture: true, passive: true })
    window.addEventListener('resize', onViewportChange, { passive: true })
    document.addEventListener('click', onClickCapture, true)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerout', onPointerOut)
      window.removeEventListener('scroll', onViewportChange, true)
      window.removeEventListener('resize', onViewportChange)
      document.removeEventListener('click', onClickCapture, true)
      recalcHitRef.current = null
    }
  }, [])

  // 点击切换动作
  const greet = () => {
    if (performance.now() < suppressClickUntil.current) return
    const item = CLICK_SEQUENCE[clickIdxRef.current % CLICK_SEQUENCE.length]!
    clickIdxRef.current += 1
    clearActionReturn()
    if (clip === item.clip) {
      frameResetRef.current = performance.now()
    } else {
      setClip(item.clip)
    }
    say(pet.id === 'argus-chan' ? item.argusText : item.otherText(pet.displayName))
    if (item.durationMs) {
      actionReturnTimer.current = window.setTimeout(() => {
        setClip(restClipForMood(getPetTaskMood()))
      }, item.durationMs)
    }
  }

  const startDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || event.pointerType === 'touch') return
    const root = rootRef.current
    if (!root) return
    const rect = root.getBoundingClientRect()
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: rect.left,
      originY: rect.top,
      previous: customRef.current,
      moved: false,
      last: null,
      lastClientX: event.clientX,
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      /* 某些合成事件没有活动 pointer */
    }
  }

  const moveDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return
      drag.moved = true
      draggingRef.current = true
      clearActionReturn()
      setDragging(true)
    }
    const moveDx = event.clientX - drag.lastClientX
    drag.lastClientX = event.clientX
    if (Math.abs(moveDx) > 1) {
      setClip(moveDx > 0 ? 'drag-right' : 'drag-left')
    }
    const next = clampPosition({ x: drag.originX + dx, y: drag.originY + dy })
    drag.last = next
    customRef.current = next
    setCustomPos(next)
    event.preventDefault()
  }

  const finishDrag = (event: ReactPointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    draggingRef.current = false
    setDragging(false)
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      /* 已经释放 */
    }
    if (!drag.moved) {
      recalcHitRef.current?.(event.clientX, event.clientY)
      return
    }
    suppressClickUntil.current = performance.now() + 300
    setClip(restClipForMood(getPetTaskMood()))
    if (cancelled) {
      customRef.current = drag.previous
      setCustomPos(drag.previous)
    } else {
      const final = drag.last ?? clampPosition({ x: drag.originX, y: drag.originY })
      customRef.current = final
      setCustomPos(final)
      storePosition(final)
    }
    recalcHitRef.current?.(event.clientX, event.clientY)
  }

  return (
    <div
      ref={rootRef}
      className="argus-cloud-pet"
      data-testid="argus-cloud-pet-root"
      data-pet-id={pet.id}
      data-clip={clip}
      data-custom={customPos ? 'true' : 'false'}
      data-dragging={dragging ? 'true' : undefined}
      style={customPos ? { left: customPos.x, top: customPos.y, right: 'auto', bottom: 'auto' } : undefined}
    >
      {bubble ? (
        <div role="status" aria-live="polite" className="argus-cloud-pet-bubble" data-testid="argus-cloud-pet-bubble">
          {bubble}
        </div>
      ) : null}
      <div className="argus-cloud-pet-scaler">
        <button
          ref={stageRef}
          type="button"
          data-testid="argus-cloud-pet"
          data-clip={clip}
          data-pet-id={pet.id}
          aria-label={`${pet.displayName}：点我切换互动，按住可以拖动位置`}
          title={`${pet.displayName} · 点我互动 · 按住拖动`}
          onClick={greet}
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={(event) => finishDrag(event, false)}
          onPointerCancel={(event) => finishDrag(event, true)}
          className="argus-cloud-pet-stage"
        >
          <canvas
            ref={canvasRef}
            width={PET_WIDTH}
            height={PET_HEIGHT}
            data-pixelated={pet.pixelated ? 'true' : 'false'}
            className="argus-cloud-pet-canvas"
          />
        </button>
      </div>
    </div>
  )
}

/** 装扮开关关闭时不挂载；开启后按 `/pets/index.json` 读取预置宠物包并渲染当前选中的宠物。 */
export function ArgusCloudPet() {
  const { mascot, petId } = useArgusAppearance()
  const [activePet, setActivePet] = useState<CodexPetManifest | null>(null)

  useEffect(() => {
    if (!mascot) return
    let cancelled = false
    void loadCodexPetCatalog().then((catalog) => {
      if (cancelled) return
      setActivePet(resolvePet(catalog, petId))
    })
    return () => {
      cancelled = true
    }
  }, [mascot, petId])

  if (!mascot || !activePet) return null
  return <PetStage pet={activePet} />
}
