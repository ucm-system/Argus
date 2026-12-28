import { expect, test, type Page } from '@playwright/test'

/**
 * Argus 云端主题（web/src/styles/argus-cloud.css + use-argus-appearance + ArgusCloudPet）。
 *
 *  - 默认无存储：纯氛围云空背景（cover 等比铺满，不拉伸变形）与动态看板娘都开启；
 *  - 卡片/侧栏/页头叠加磨砂玻璃（backdrop-filter），侧栏原生字标保持可见与可点击；
 *  - 背景不含静态人物，动画看板娘统一落位右下角，与背景互不冲突；
 *  - 云端装扮并入用户菜单，与浅色/深色/跟随系统统一管理；两个开关互相独立、立即生效、刷新后保持；
 *  - 关闭背景 = 原生外观完全回来（伪元素收掉、磨砂撤掉）；关闭看板娘 = 视频卸载；
 *  - index.html 的 pre-paint 脚本在 React 挂载前就落好两个属性；
 *  - 看板娘：点击欢呼，播完回待机；空闲约 16 秒自己举镜查看一次再回待机。
 */

const STORAGE_KEY = 'argus:cloud-appearance'

async function layers(page: Page) {
  return page.evaluate(() => {
    const read = (pseudo: '::before' | '::after') => {
      const style = getComputedStyle(document.body, pseudo)
      return {
        content: style.content,
        backgroundImage: style.backgroundImage,
        backgroundSize: style.backgroundSize,
        opacity: style.opacity,
      }
    }
    return { base: read('::before'), front: read('::after') }
  })
}

async function view(page: Page) {
  return page.evaluate((key) => {
    const root = document.documentElement
    const raw = window.localStorage.getItem(key)
    let saved: unknown = raw
    if (raw !== null) {
      try {
        saved = JSON.parse(raw)
      } catch {
        /* 保留原始字符串，交给断言判断 */
      }
    }
    return {
      bg: root.dataset.argusBg,
      mascot: root.dataset.argusMascot,
      saved,
    }
  }, STORAGE_KEY)
}

async function openMenu(page: Page) {
  const trigger = page.getByTestId('user-menu-trigger')
  await trigger.click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByTestId('user-menu')).toBeVisible()
}

/** 读取某段视频的播放状态：是否在播、当前时间、时长。 */
async function clipState(page: Page, clip: 'idle' | 'cheer' | 'inspect') {
  return page.evaluate((id) => {
    const video = document.querySelector<HTMLVideoElement>(`video[data-argus-clip="${id}"]`)
    if (!video) return null
    return {
      active: video.dataset.active === 'true',
      paused: video.paused,
      currentTime: video.currentTime,
      duration: video.duration,
      readyState: video.readyState,
      error: video.error?.message ?? null,
    }
  }, clip)
}

test('默认开启：浅色氛围背景（cover 不变形）+ 磨砂玻璃 + 保留侧栏字标 + 待机看板娘在播', async ({ page }) => {
  await page.goto('/')
  const trigger = page.getByTestId('user-menu-trigger')
  await expect(trigger).toBeVisible()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')

  const state = await view(page)
  expect(state).toEqual({ bg: 'on', mascot: 'on', saved: null })

  const layer = await layers(page)
  expect(layer.base.content).not.toBe('none')
  expect(layer.base.backgroundImage).toContain('bg-light.webp')
  expect(layer.base.backgroundImage).not.toContain('bg-dark.webp')
  expect(layer.base.backgroundSize).toBe('cover')
  expect(Number(layer.base.opacity)).toBe(1)
  expect(layer.front.content).toBe('none')

  // 磨砂玻璃生效在侧栏、顶栏与卡片上（先等懒加载页卡片挂载）。
  await expect(page.locator('[data-argus-glass="card"]').first()).toBeVisible()
  const glass = await page.evaluate(() => {
    const sidebar = document.querySelector('[data-slot="sidebar-inner"]')
    const header = document.querySelector('header[data-argus-glass="header"]')
    const card = document.querySelector('[data-argus-glass="card"]')
    return {
      sidebar: sidebar ? getComputedStyle(sidebar).backdropFilter : 'none',
      header: header ? getComputedStyle(header).backdropFilter : 'none',
      card: card ? getComputedStyle(card).backdropFilter : 'none',
    }
  })
  expect(glass.sidebar).toContain('blur(')
  expect(glass.header).toContain('blur(')
  expect(glass.card).toContain('blur(')

  // 纯氛围背景不再内嵌文字标志：侧栏原生字标保持可见且可点击。
  await expect(page.getByTestId('sidebar-brand')).toBeVisible()

  // 看板娘默认挂载在右下角并播放循环待机动画。
  await expect(page.getByTestId('argus-cloud-pet-root')).toBeVisible()
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveAttribute('data-clip', 'idle')
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveCSS('right', '18px')
  await expect
    .poll(async () => {
      const idle = await clipState(page, 'idle')
      return Boolean(idle && idle.active && !idle.paused && idle.currentTime > 0.05)
    })
    .toBe(true)
  const idle = await clipState(page, 'idle')
  expect(idle?.duration).toBeGreaterThan(9)
  expect(idle?.duration).toBeLessThan(11)
  expect(idle?.error).toBeNull()
})

test('两个开关互相独立，刷新后保持，且恢复原生外观', async ({ page }) => {
  await page.goto('/')
  await openMenu(page)

  const menu = page.getByTestId('user-menu')
  const bgToggle = page.getByTestId('appearance-toggle-background')
  const petToggle = page.getByTestId('appearance-toggle-mascot')
  await expect(menu.getByRole('menuitemcheckbox')).toHaveCount(2)
  await expect(bgToggle).toHaveAttribute('role', 'menuitemcheckbox')
  await expect(bgToggle).toHaveAttribute('aria-checked', 'true')
  await expect(petToggle).toHaveAttribute('aria-checked', 'true')

  // 1) 只关背景：原生底色回来，磨砂撤掉，看板娘继续待机。
  await bgToggle.click()
  await expect(bgToggle).toHaveAttribute('aria-checked', 'false')
  await expect(petToggle).toHaveAttribute('aria-checked', 'true')
  expect(await view(page)).toEqual({ bg: 'off', mascot: 'on', saved: { background: false, mascot: true } })
  const offLayer = await layers(page)
  expect(offLayer.base.content).toBe('none')
  expect(offLayer.front.content).toBe('none')
  await expect(page.getByTestId('sidebar-brand')).toBeVisible()
  await expect(page.getByTestId('argus-cloud-pet-root')).toBeVisible()
  await expect
    .poll(async () => {
      const idle = await clipState(page, 'idle')
      return Boolean(idle && !idle.paused)
    })
    .toBe(true)

  // 2) 再关看板娘：视频全部卸载，背景仍是关的。
  await petToggle.click()
  await expect(petToggle).toHaveAttribute('aria-checked', 'false')
  expect(await view(page)).toEqual({ bg: 'off', mascot: 'off', saved: { background: false, mascot: false } })
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveCount(0)
  expect(await page.locator('video').count()).toBe(0)

  // 3) 刷新：两个偏好都还在，菜单也仍显示关闭状态。
  await page.reload()
  await page.getByTestId('user-menu-trigger').waitFor({ state: 'visible' })
  expect(await view(page)).toEqual({ bg: 'off', mascot: 'off', saved: { background: false, mascot: false } })
  await expect(page.getByTestId('sidebar-brand')).toBeVisible()
  const reloadedLayer = await layers(page)
  expect(reloadedLayer.base.content).toBe('none')
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveCount(0)
  await openMenu(page)
  await expect(bgToggle).toHaveAttribute('aria-checked', 'false')
  await expect(petToggle).toHaveAttribute('aria-checked', 'false')

  // 4) 只把背景打开：主题回来，侧栏字标仍可见，看板娘仍不挂载。
  await bgToggle.click()
  await expect(bgToggle).toHaveAttribute('aria-checked', 'true')
  expect(await view(page)).toEqual({ bg: 'on', mascot: 'off', saved: { background: true, mascot: false } })
  await expect(page.getByTestId('sidebar-brand')).toBeVisible()
  const onLayer = await layers(page)
  expect(onLayer.base.backgroundImage).toContain('bg-light.webp')
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveCount(0)

  await page.reload()
  await page.getByTestId('user-menu-trigger').waitFor({ state: 'visible' })
  expect(await view(page)).toEqual({ bg: 'on', mascot: 'off', saved: { background: true, mascot: false } })
  await expect(page.getByTestId('sidebar-brand')).toBeVisible()
  expect((await layers(page)).base.backgroundImage).toContain('bg-light.webp')
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveCount(0)

  // 5) 再把看板娘打开：重新从待机开始，两个都恢复开启。
  await openMenu(page)
  await expect(bgToggle).toHaveAttribute('aria-checked', 'true')
  await expect(petToggle).toHaveAttribute('aria-checked', 'false')
  await petToggle.click()
  expect(await view(page)).toEqual({ bg: 'on', mascot: 'on', saved: { background: true, mascot: true } })
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveAttribute('data-clip', 'idle')
})

test('首帧前就落好偏好：脚本尚未挂载时 html 已是关闭背景/开启看板娘', async ({ page }) => {
  await page.route(/\/src\/main\.tsx(\?.*)?$/, (route) => route.abort())
  await page.addInitScript(
    ({ key, value }) => window.localStorage.setItem(key, value),
    { key: STORAGE_KEY, value: JSON.stringify({ background: false, mascot: true }) },
  )
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('#root')).toBeEmpty()
  const state = await view(page)
  expect(state.bg).toBe('off')
  expect(state.mascot).toBe('on')
  expect(state.saved).toEqual({ background: false, mascot: true })

  const layer = await layers(page)
  expect(layer.base.content).toBe('none')
  expect(layer.front.content).toBe('none')
})

test('持久化值损坏或不是布尔时回落到默认开启', async ({ page }) => {
  await page.addInitScript((key) => {
    if (sessionStorage.getItem('__argusSeeded')) return
    sessionStorage.setItem('__argusSeeded', '1')
    window.localStorage.setItem(key, '{oops')
  }, STORAGE_KEY)
  await page.goto('/')
  await expect(page.getByTestId('user-menu-trigger')).toBeVisible()
  expect((await view(page)).bg).toBe('on')
  expect((await view(page)).mascot).toBe('on')
  await expect(page.getByTestId('argus-cloud-pet-root')).toBeVisible()
  await expect(page.getByTestId('sidebar-brand')).toBeVisible()

  await page.evaluate((key) => window.localStorage.setItem(key, JSON.stringify({ background: 'no', mascot: null })), STORAGE_KEY)
  await page.reload()
  await expect(page.getByTestId('user-menu-trigger')).toBeVisible()
  expect((await view(page)).bg).toBe('on')
  expect((await view(page)).mascot).toBe('on')
  await openMenu(page)
  await expect(page.getByTestId('appearance-toggle-background')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('appearance-toggle-mascot')).toHaveAttribute('aria-checked', 'true')

  await page.keyboard.press('Escape')
  await page.evaluate((key) => window.localStorage.setItem(key, JSON.stringify({ background: false })), STORAGE_KEY)
  await page.reload()
  await page.getByTestId('user-menu-trigger').waitFor({ state: 'visible' })
  expect(await view(page)).toEqual({ bg: 'off', mascot: 'on', saved: { background: false } })
  await expect(page.getByTestId('sidebar-brand')).toBeVisible()
  await expect(page.getByTestId('argus-cloud-pet-root')).toBeVisible()
})

test('统一外观菜单：主题与云端装扮同在用户菜单，键盘 roving、切换不关菜单、Escape 还焦点', async ({ page }) => {
  await page.goto('/')
  const trigger = page.getByTestId('user-menu-trigger')
  await expect(page.getByTestId('appearance-menu-trigger')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '云端少女装扮', exact: true })).toHaveCount(0)
  await trigger.focus()
  await page.keyboard.press('Enter')
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')

  const menu = page.getByTestId('user-menu')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitemradio')).toHaveCount(3)
  await expect(menu.getByRole('menuitemcheckbox')).toHaveCount(2)
  await expect(menu.getByRole('menuitemcheckbox')).toHaveText([/^背景$/, /^看板娘$/])
  await expect(menu.getByText('主题', { exact: true })).toBeVisible()
  await expect(menu.getByText('云端少女')).toHaveCount(0)
  await expect(menu.getByText('中心柔光蒙版')).toHaveCount(0)
  await expect(menu.getByText('选择立即生效')).toHaveCount(0)
  await expect(menu.getByTestId('theme-option-light')).toBeVisible()
  await expect(menu.getByTestId('theme-option-dark')).toBeVisible()
  await expect(menu.getByTestId('theme-option-system')).toBeVisible()
  const bgToggle = page.getByTestId('appearance-toggle-background')
  const petToggle = page.getByTestId('appearance-toggle-mascot')
  const first = menu.locator('[role^="menuitem"]:not([disabled])').first()
  await expect(first).toBeFocused()
  await page.keyboard.press('End')
  await expect(petToggle).toBeFocused()
  await page.keyboard.press('Home')
  await expect(first).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(petToggle).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(bgToggle).toBeFocused()

  await page.keyboard.press('Space')
  await expect(bgToggle).toHaveAttribute('aria-checked', 'false')
  await expect(petToggle).toHaveAttribute('aria-checked', 'true')
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await expect(menu).toBeVisible()
  expect((await view(page)).mascot).toBe('on')
  expect((await view(page)).bg).toBe('off')
  await expect(page.getByTestId('argus-cloud-pet-root')).toBeVisible()

  await page.keyboard.press('ArrowDown')
  await expect(petToggle).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(petToggle).toHaveAttribute('aria-checked', 'false')
  await expect(bgToggle).toHaveAttribute('aria-checked', 'false')
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  expect(await view(page)).toEqual({ bg: 'off', mascot: 'off', saved: { background: false, mascot: false } })
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveCount(0)

  await menu.getByTestId('theme-option-dark').click()
  await expect(menu).toBeVisible()
  await expect(page.getByTestId('theme-option-dark')).toHaveAttribute('aria-checked', 'true')
  await expect(page.locator('html')).toHaveClass(/dark/)
  expect(await view(page)).toEqual({ bg: 'off', mascot: 'off', saved: { background: false, mascot: false } })

  await page.keyboard.press('Escape')
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await expect(trigger).toBeFocused()
  await expect(menu).toHaveCount(0)
  await expect(page.locator('html')).toHaveClass(/dark/)

  await trigger.click()
  await expect(menu).toBeVisible()
  await page.mouse.click(400, 400)
  await expect(menu).toHaveCount(0)
})

test('深色模式：专用星夜原画 + 仅调暗看板娘自身、角色外无光晕；浅色保持原色', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/')
  const html = page.locator('html')
  await expect(html).toHaveClass(/dark/)
  const root = page.getByTestId('argus-cloud-pet-root')

  const readPetStyle = () =>
    page.evaluate(() => {
      const scaler = document.querySelector('.argus-cloud-pet-scaler')
      const video = document.querySelector('.argus-cloud-pet-video[data-active="true"]')
      if (!scaler || !video) return null
      const before = getComputedStyle(scaler, '::before')
      const after = getComputedStyle(scaler, '::after')
      const background = getComputedStyle(document.body, '::before')
      const style = getComputedStyle(video)
      return {
        filter: style.filter,
        scalerBefore: before.content,
        scalerAfter: after.content,
        backgroundImage: background.backgroundImage,
        backgroundFilter: background.filter,
        backgroundOpacity: background.opacity,
      }
    })

  let petStyle = await readPetStyle()
  expect(petStyle?.backgroundImage).toContain('bg-dark.webp')
  expect(petStyle?.backgroundImage).not.toContain('bg-light.webp')
  expect(petStyle?.backgroundFilter).toBe('none')
  expect(Number(petStyle?.backgroundOpacity)).toBe(1)
  expect(petStyle?.filter).toContain('brightness(0.7)')
  expect(petStyle?.filter).toContain('contrast(1.03)')
  expect(petStyle?.filter).toContain('saturate(0.8)')
  expect(petStyle?.filter).toContain('hue-rotate(8deg)')
  expect(petStyle?.filter).not.toContain('drop-shadow')
  expect(petStyle?.scalerBefore).toBe('none')
  expect(petStyle?.scalerAfter).toBe('none')

  const stage = page.getByTestId('argus-cloud-pet')
  const box = await stage.boundingBox()
  if (!box) throw new Error('深色模式看板娘没有布局框')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.6)
  await expect(stage).toHaveAttribute('data-hit', 'true')

  await page.getByTestId('user-menu-trigger').click()
  await page.getByTestId('appearance-toggle-background').click()
  await page.keyboard.press('Escape')
  await expect(root).toHaveCSS('right', '18px')
  expect(await view(page)).toEqual({ bg: 'off', mascot: 'on', saved: { background: false, mascot: true } })
  petStyle = await readPetStyle()
  expect(petStyle?.filter).toContain('brightness(0.7)')
  expect(petStyle?.filter).not.toContain('drop-shadow')

  await page.emulateMedia({ colorScheme: 'light' })
  await expect.poll(() => html.evaluate((el) => el.classList.contains('dark'))).toBe(false)
  petStyle = await readPetStyle()
  expect(petStyle?.filter).toBe('none')
})

test('窄屏：单层 cover 氛围背景平滑铺满，不截断、不挤占顶部内容，深色切星夜图', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  const html = page.locator('html')
  const readBg = () =>
    page.evaluate(() => {
      const before = getComputedStyle(document.body, '::before')
      const after = getComputedStyle(document.body, '::after')
      return {
        image: before.backgroundImage,
        size: before.backgroundSize,
        afterContent: after.content,
      }
    })

  let bg = await readBg()
  expect(bg.image).toContain('bg-light.webp')
  expect(bg.size).toBe('cover')
  expect(bg.afterContent).toBe('none')

  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(html).toHaveClass(/dark/)
  await expect.poll(async () => (await readBg()).image).toContain('bg-dark.webp')
  bg = await readBg()
  expect(bg.image).toContain('bg-dark.webp')
  expect(bg.size).toBe('cover')
  expect(bg.afterContent).toBe('none')
})

test('看板娘：点击欢呼并冒泡，播完回到待机', async ({ page }) => {
  await page.goto('/')
  const root = page.getByTestId('argus-cloud-pet-root')
  await expect(root).toHaveAttribute('data-clip', 'idle')
  await expect
    .poll(async () => {
      const idle = await clipState(page, 'idle')
      return Boolean(idle && !idle.paused && idle.currentTime > 0.05)
    })
    .toBe(true)

  const stage = page.getByTestId('argus-cloud-pet')
  const box = await stage.boundingBox()
  if (!box) throw new Error('看板娘没有布局框')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await expect(stage).toHaveAttribute('data-hit', 'true')
  await stage.click()
  await expect(root).toHaveAttribute('data-clip', 'cheer')
  const bubble = page.getByTestId('argus-cloud-pet-bubble')
  await expect(bubble).toHaveText('好耶！今天也要顺顺利利～')
  const bubbleBox = await bubble.boundingBox()
  const viewport = page.viewportSize()
  if (!bubbleBox || !viewport) throw new Error('气泡没有布局框')
  expect(bubbleBox.x).toBeGreaterThanOrEqual(0)
  expect(bubbleBox.y).toBeGreaterThanOrEqual(0)
  expect(bubbleBox.x + bubbleBox.width).toBeLessThanOrEqual(viewport.width)
  expect(bubbleBox.y + bubbleBox.height).toBeLessThanOrEqual(viewport.height)
  await expect
    .poll(async () => {
      const cheer = await clipState(page, 'cheer')
      return Boolean(cheer && cheer.active && !cheer.paused && cheer.currentTime > 0)
    })
    .toBe(true)

  const cheer = await clipState(page, 'cheer')
  expect(cheer?.duration).toBeGreaterThan(9.5)
  expect(cheer?.duration).toBeLessThan(10.5)
  const idleWhileCheering = await clipState(page, 'idle')
  expect(idleWhileCheering?.paused).toBe(true)

  await expect(page.getByTestId('argus-cloud-pet-bubble')).toHaveCount(0, { timeout: 6_000 })
  await expect(root).toHaveAttribute('data-clip', 'idle', { timeout: 15_000 })
  await expect
    .poll(async () => {
      const idle = await clipState(page, 'idle')
      const cheerAgain = await clipState(page, 'cheer')
      return Boolean(idle && idle.active && !idle.paused && cheerAgain?.paused)
    })
    .toBe(true)
})

test('看板娘：按住可拖到任意位置并记住；气泡始终留在视口内', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/')
  const root = page.getByTestId('argus-cloud-pet-root')
  const stage = page.getByTestId('argus-cloud-pet')
  await expect(stage).toBeVisible()
  await expect(root).toHaveAttribute('data-custom', 'false')
  const before = await root.boundingBox()
  const stageBox = await stage.boundingBox()
  if (!before || !stageBox) throw new Error('看板娘没有布局框')
  const startX = stageBox.x + stageBox.width / 2
  const startY = stageBox.y + stageBox.height / 2

  await page.mouse.move(startX, startY)
  await expect(stage).toHaveAttribute('data-hit', 'true')
  await page.mouse.down()
  await page.mouse.move(startX - 520, startY - 80, { steps: 12 })
  await expect(root).toHaveAttribute('data-custom', 'true')
  await expect(root).toHaveAttribute('data-dragging', 'true')
  const dragged = await root.boundingBox()
  await page.mouse.up()
  await expect(root).not.toHaveAttribute('data-dragging', 'true')
  const after = await root.boundingBox()
  if (!dragged || !after) throw new Error('拖动后拿不到布局框')
  expect(Math.abs(after.x - before.x + 520)).toBeLessThanOrEqual(2)
  expect(Math.abs(after.y - before.y + 80)).toBeLessThanOrEqual(2)
  expect(Math.abs(after.x - dragged.x)).toBeLessThanOrEqual(2)
  expect(Math.abs(after.y - dragged.y)).toBeLessThanOrEqual(2)

  await page.waitForTimeout(350)
  await expect(root).toHaveAttribute('data-clip', 'idle')
  await expect(page.getByTestId('argus-cloud-pet-bubble')).toHaveCount(0)
  const stored = await page.evaluate(() => {
    const raw = window.localStorage.getItem('argus:cloud-pet-position')
    return raw ? (JSON.parse(raw) as { x: number; y: number }) : null
  })
  expect(stored).not.toBeNull()
  expect(Math.abs((stored?.x ?? 0) - after.x)).toBeLessThanOrEqual(1)
  expect(Math.abs((stored?.y ?? 0) - after.y)).toBeLessThanOrEqual(1)
  await page.reload()
  await page.getByTestId('argus-cloud-pet').waitFor({ state: 'visible' })
  await expect(root).toHaveAttribute('data-custom', 'true')
  const restored = await root.boundingBox()
  if (!restored) throw new Error('刷新后拿不到布局框')
  expect(Math.abs(restored.x - after.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(restored.y - after.y)).toBeLessThanOrEqual(1)

  const movedStage = await stage.boundingBox()
  if (!movedStage) throw new Error('拖动后拿不到舞台框')
  const grabX = movedStage.x + movedStage.width / 2
  const grabY = movedStage.y + movedStage.height / 2
  await page.mouse.move(grabX, grabY)
  await expect(stage).toHaveAttribute('data-hit', 'true')
  await page.mouse.down()
  await page.mouse.move(1, 1, { steps: 12 })
  await page.mouse.up()
  const corner = await root.boundingBox()
  if (!corner) throw new Error('拖到角落时拿不到布局框')
  expect(corner.x).toBe(0)
  expect(corner.y).toBe(0)
  await page.waitForTimeout(350)
  await expect(root).toHaveAttribute('data-clip', 'idle')
  await expect(page.getByTestId('argus-cloud-pet-bubble')).toHaveCount(0)

  const cornerStage = await stage.boundingBox()
  if (!cornerStage) throw new Error('角落位置拿不到舞台框')
  const cornerX = cornerStage.x + cornerStage.width / 2
  const cornerY = cornerStage.y + cornerStage.height / 2
  await page.mouse.move(cornerX, cornerY)
  await expect(stage).toHaveAttribute('data-hit', 'true')
  await page.mouse.click(cornerX, cornerY)
  await expect(root).toHaveAttribute('data-clip', 'cheer')
  const cornerBubble = page.getByTestId('argus-cloud-pet-bubble')
  await expect(cornerBubble).toBeVisible()
  const cornerBubbleBox = await cornerBubble.boundingBox()
  const viewport = page.viewportSize()
  if (!cornerBubbleBox || !viewport) throw new Error('角落气泡没有布局框')
  expect(cornerBubbleBox.x).toBeGreaterThanOrEqual(0)
  expect(cornerBubbleBox.y).toBeGreaterThanOrEqual(0)
  expect(cornerBubbleBox.x + cornerBubbleBox.width).toBeLessThanOrEqual(viewport.width)
  expect(cornerBubbleBox.y + cornerBubbleBox.height).toBeLessThanOrEqual(viewport.height)
})

test('看板娘不挡页面控件：控件优先，空白处仍可点她', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/')
  const stage = page.getByTestId('argus-cloud-pet')
  const root = page.getByTestId('argus-cloud-pet-root')
  await expect(stage).toBeVisible()
  await expect(root).toHaveAttribute('data-clip', 'idle')
  const box = await stage.boundingBox()
  if (!box) throw new Error('看板娘没有布局框')
  const x = Math.round(box.x + box.width / 2)
  const y = Math.round(box.y + box.height * 0.6)

  await page.evaluate(
    ({ x, y }) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.dataset.testid = 'pet-under-control'
      button.textContent = '底层控件'
      button.dataset.clicks = '0'
      button.style.cssText = `position:fixed;left:${x - 60}px;top:${y - 20}px;width:120px;height:40px;z-index:20;`
      button.addEventListener('click', () => {
        button.dataset.clicks = String(Number(button.dataset.clicks) + 1)
      })
      document.getElementById('root')!.appendChild(button)
    },
    { x, y },
  )

  await page.mouse.move(x - 80, y - 60)
  await page.mouse.move(x, y, { steps: 6 })
  await expect(stage).not.toHaveAttribute('data-hit', 'true')
  await page.mouse.click(x, y)
  await expect(page.getByTestId('pet-under-control')).toHaveAttribute('data-clicks', '1')
  await expect(root).toHaveAttribute('data-clip', 'idle')
  await expect(page.getByTestId('argus-cloud-pet-bubble')).toHaveCount(0)

  await page.evaluate(
    ({ x, y }) => {
      document.querySelector('[data-testid="pet-under-control"]')?.remove()
      const plain = document.createElement('div')
      plain.dataset.testid = 'pet-under-plain'
      plain.dataset.clicks = '0'
      plain.style.cssText = `position:fixed;left:${x - 60}px;top:${y - 20}px;width:120px;height:40px;z-index:20;background:transparent;`
      plain.addEventListener('click', () => {
        plain.dataset.clicks = String(Number(plain.dataset.clicks) + 1)
      })
      document.getElementById('root')!.appendChild(plain)
    },
    { x, y },
  )
  await page.mouse.move(x - 30, y - 30, { steps: 3 })
  await page.mouse.move(x, y, { steps: 3 })
  await expect(stage).toHaveAttribute('data-hit', 'true')
  await page.mouse.click(x, y)
  await expect(root).toHaveAttribute('data-clip', 'cheer')
  await expect(page.getByTestId('argus-cloud-pet-bubble')).toHaveText('好耶！今天也要顺顺利利～')
  await expect(page.getByTestId('pet-under-plain')).toHaveAttribute('data-clicks', '0')
})

test('看板娘：空闲约 16 秒后自己举镜查看，再回待机', async ({ page }) => {
  test.setTimeout(60_000)
  await page.goto('/')
  const root = page.getByTestId('argus-cloud-pet-root')
  await expect(root).toHaveAttribute('data-clip', 'idle')

  await expect(root).toHaveAttribute('data-clip', 'inspect', { timeout: 19_000 })
  await expect(page.getByTestId('argus-cloud-pet-bubble')).toHaveText('让我用放大镜看看……')
  await expect
    .poll(async () => {
      const inspect = await clipState(page, 'inspect')
      return Boolean(inspect && inspect.active && !inspect.paused)
    })
    .toBe(true)
  expect((await clipState(page, 'inspect'))?.duration).toBeGreaterThan(8.5)

  await expect(root).toHaveAttribute('data-clip', 'idle', { timeout: 13_000 })
  await expect
    .poll(async () => {
      const idle = await clipState(page, 'idle')
      return Boolean(idle && idle.active && !idle.paused)
    })
    .toBe(true)
})
