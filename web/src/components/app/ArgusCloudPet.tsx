import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { useArgusAppearance } from '@/hooks/use-argus-appearance'

/**
 * 透明动画看板娘（开背景时停在左侧栏留白让出原画印刷少女，关背景时回右下角）。
 * 参考 MirrorX 的 BlogPet 接入方式：
 *  - 素材是 VP9-alpha 透明视频（与站点同源，来自 `public/theme/argus-sky/`）；
 *  - 三段素材同尺寸、同站位，切换只换透明度，不跳位；
 *  - 待机循环、点击回应、空闲约 16 秒表演一次举镜查看；卸载时暂停视频、清掉定时器。
 *
 * 本站的轻量运行时比 MirrorX 原版简单（没有抛掷物理 / 睡觉 / 吃白饭）：默认 `argus-idle.webm`
 * 循环；点她播 `argus-cheer.webm` 并冒一句招呼；待机约 16 秒后播一次 `argus-inspect.webm`
 * （举镜查看）再回待机。按住她可以拖到任意位置（存本机 `argus:cloud-pet-position`），
 * 气泡在头顶居中，始终留在视口里。
 */

type ClipId = 'idle' | 'cheer' | 'inspect'

const CLIPS: ReadonlyArray<{ id: ClipId; src: string; loop: boolean; label: string }> = [
  { id: 'idle', src: '/theme/argus-sky/argus-idle.webm', loop: true, label: '待机 · 举镜眨眼' },
  { id: 'cheer', src: '/theme/argus-sky/argus-cheer.webm', loop: false, label: '开心欢呼' },
  { id: 'inspect', src: '/theme/argus-sky/argus-inspect.webm', loop: false, label: '举镜查看' },
]

const IDLE_BEFORE_INSPECT_MS = 16_000
const BUBBLE_MS = 3_200
const DRAG_THRESHOLD = 5
/** 与 `.argus-cloud-pet` 的 CSS 尺寸一致：拖动坐标用这个框夹在视口里。 */
const PET_WIDTH = 232
const PET_HEIGHT = 252
/** 拖动后的自定义位置（视口像素，root 左上角）。只在用户真的拖动并松手后写入。 */
const PET_POSITION_STORAGE_KEY = 'argus:cloud-pet-position'

type PetPosition = { x: number; y: number }

/**
 * 看板娘身下的元素如果是这些“真控件”之一，默认点击一律交给控件：
 * 悬浮装饰不能挡住「加载更多」、链接、输入框之类的操作。用户把看板娘拖到自定义位置后，
 * 由用户自己决定她盖在哪——此时关闭这层让位，保证还能抓住她再拖走。
 */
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

/** 读取拖动定位：损坏 / 非数字 / 越界都安全回落到默认落位（返回 null 表示没存过）。 */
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

function PetStage() {
  const [clip, setClip] = useState<ClipId>('idle')
  const [bubble, setBubble] = useState('')
  const [customPos, setCustomPos] = useState<PetPosition | null>(readStoredPosition)
  const [dragging, setDragging] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLButtonElement>(null)
  const idleRef = useRef<HTMLVideoElement>(null)
  const cheerRef = useRef<HTMLVideoElement>(null)
  const inspectRef = useRef<HTMLVideoElement>(null)
  const bubbleTimer = useRef<number | undefined>(undefined)
  const customRef = useRef(customPos)
  customRef.current = customPos
  const draggingRef = useRef(false)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
    previous: PetPosition | null
    moved: boolean
    last: PetPosition | null
  } | null>(null)
  /** 拖动结束后的 pointerup 会紧跟一个原生 click：在这个时间点之前忽略它，别把拖拽当点击。 */
  const suppressClickUntil = useRef(0)
  /** 命中检测 effect 里给出的重算函数：拖动结束后用最终指针位置同步一次 hover 状态。 */
  const recalcHitRef = useRef<((x: number, y: number) => void) | null>(null)

  const videoFor = useCallback((id: ClipId): HTMLVideoElement | null => {
    if (id === 'idle') return idleRef.current
    if (id === 'cheer') return cheerRef.current
    return inspectRef.current
  }, [])

  const say = useCallback((text: string) => {
    setBubble(text)
    window.clearTimeout(bubbleTimer.current)
    bubbleTimer.current = window.setTimeout(() => setBubble(''), BUBBLE_MS)
  }, [])

  // 一次只播一段：切到某段时把其余段暂停并归零；播完的 ended 只处理前台非循环段。
  useEffect(() => {
    for (const item of CLIPS) {
      const video = videoFor(item.id)
      if (!video) continue
      if (item.id === clip) {
        if (!item.loop) video.currentTime = 0
        void video.play().catch(() => {
          /* 自动播放被策略拦住时保留首帧，用户点击会再次触发 */
        })
      } else {
        video.pause()
        video.currentTime = 0
      }
    }
  }, [clip, videoFor])

  useEffect(() => {
    return () => {
      window.clearTimeout(bubbleTimer.current)
      for (const item of CLIPS) videoFor(item.id)?.pause()
    }
  }, [videoFor])

  // 空闲一段时间后自己去举镜查看一次，随后自动回待机。
  useEffect(() => {
    if (clip !== 'idle') return
    const timer = window.setTimeout(() => {
      setClip('inspect')
      say('让我用放大镜看看……')
    }, IDLE_BEFORE_INSPECT_MS)
    return () => window.clearTimeout(timer)
  }, [clip, say])

  // 视口变化时把拖到的位置拉回可见范围（root 是 232×252 的固定盒子）。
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

  /**
   * 透明的舞台矩形比人物可见轮廓大得多，右下角又常是页面主操作所在的位置。舞台默认
   * `pointer-events: none`，只有指针真的落在人物轮廓内、且她身下不是上面那些控件时，
   * 才把舞台恢复成可交互（`data-hit="true"`）——此时悬停有 grab / pointer 光标，点击由
   * 舞台自己接住。触摸没有 hover / pointermove，由 document 的 click 捕获兜底做同样的判定。
   *
   * 角色轮廓按舞台比例给出的椭圆是保守近似：它只决定“这里算不算点到了她”，宁可让紧贴
   * 轮廓外的点击穿透回页面；真正的控件永远先于默认落位的装饰响应。
   */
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
      return ((nx - 0.5) / 0.28) ** 2 + ((ny - 0.57) / 0.42) ** 2 <= 1
    }

    // 指针在角色上方时 event.target 是舞台自己：排除舞台子树，才能看到“身下”是谁。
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
      // 自定义落位是用户自己摆的：不再因为身下有控件就把她变得抓不住。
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
      // 键盘激活（detail === 0）和舞台自己命中的点击走按钮原生 onClick；这里只兜底
      // “舞台是穿透的、指针却落在人物轮廓上”的情况（触摸 / 尚未触发 hover 状态的点击）。
      if (event.button !== 0 || event.detail === 0) return
      const insideRoot = event.target instanceof Node && root.contains(event.target)
      if (performance.now() < suppressClickUntil.current) {
        // 拖拽松手后紧跟的 click 不该被当成点击，也不该误触身下的控件。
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

  const greet = () => {
    // 拖拽结束后的原生 click 被吞掉；键盘激活 / 正常点击不受影响。
    if (performance.now() < suppressClickUntil.current) return
    const active = clip === 'cheer'
    if (active) {
      // 连续点击同一条：从头再欢呼一次。
      const video = videoFor('cheer')
      if (video) {
        video.currentTime = 0
        void video.play().catch(() => {})
      }
    } else {
      setClip('cheer')
    }
    say('好耶！今天也要顺顺利利～')
  }

  const startDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    // 鼠标 / 触控笔拖动；触摸请用下方说明的普通点击回应（移动端没有 hover 命中态）。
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
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      /* 某些合成事件没有活动 pointer：退化成普通点击即可 */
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
      setDragging(true)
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
      {/* 缩放只作用在角色本体上：气泡保持正常字号，并跟着根容器（拖动坐标）移动。 */}
      <div className="argus-cloud-pet-scaler">
        <button
          ref={stageRef}
          type="button"
          data-testid="argus-cloud-pet"
          data-clip={clip}
          aria-label="Argus 娘：点我打个招呼，按住可以拖动位置"
          title="点我打招呼 · 按住拖动位置"
          onClick={greet}
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={(event) => finishDrag(event, false)}
          onPointerCancel={(event) => finishDrag(event, true)}
          className="argus-cloud-pet-stage"
        >
          {CLIPS.map((item) => (
            <video
              key={item.id}
              ref={item.id === 'idle' ? idleRef : item.id === 'cheer' ? cheerRef : inspectRef}
              src={item.src}
              data-argus-clip={item.id}
              data-active={clip === item.id ? 'true' : 'false'}
              aria-label={item.label}
              muted
              loop={item.loop}
              playsInline
              preload="auto"
              disablePictureInPicture
              disableRemotePlayback
              onEnded={() => {
                if (item.id !== 'idle' && clip === item.id) setClip('idle')
              }}
              className="argus-cloud-pet-video"
            />
          ))}
        </button>
      </div>
    </div>
  )
}

/** 装扮开关关闭时不挂载（视频停播、定时器/气泡清掉），重新打开从待机开始。 */
export function ArgusCloudPet() {
  const { mascot } = useArgusAppearance()
  return mascot ? <PetStage /> : null
}
