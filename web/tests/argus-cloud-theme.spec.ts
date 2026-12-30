import { expect, test, type Page } from '@playwright/test'

/**
 * Argus 云端主题（web/src/styles/argus-cloud.css + use-argus-appearance + ArgusCloudPet）。
 *
 *  - 默认无存储：纯氛围云空背景（cover 等比铺满，不拉伸变形）与 Codex-Pet 看板娘都开启；
 *  - 卡片/侧栏/页头叠加磨砂玻璃（backdrop-filter），侧栏原生字标保持可见与可点击；
 *  - 背景不含静态人物，Codex-Pet 看板娘统一落位右下角，默认选中 argus-chan；
 *  - 云端装扮并入用户菜单，与浅色/深色/跟随系统统一管理；支持切换预置宠物并持久化；
 *  - 关闭背景 = 原生外观完全回来（伪元素收掉、磨砂撤掉）；关闭看板娘 = Canvas 卸载；
 *  - index.html 的 pre-paint 脚本在 React 挂载前就落好两个属性；
 *  - 看板娘：点击欢呼（waving），播完回待机；拖动按方向切换跑动；空闲约 16 秒自动巡检（review）再回待机。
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

test('默认无背景 + 开启看板娘；开启背景后浅色氛围背景（cover 不变形）+ 磨砂玻璃 + 浮层高不透明度不透底', async ({ page }) => {
  await page.goto('/')
  const trigger = page.getByTestId('user-menu-trigger')
  await expect(trigger).toBeVisible()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')

  // 默认：无背景 + 看板娘开启
  const state = await view(page)
  expect(state).toEqual({ bg: 'off', mascot: 'on', saved: null })
  const initialLayer = await layers(page)
  expect(initialLayer.base.content).toBe('none')
  expect(initialLayer.front.content).toBe('none')

  await expect(page.getByTestId('sidebar-brand')).toBeVisible()
  const petRoot = page.getByTestId('argus-cloud-pet-root')
  await expect(petRoot).toBeVisible()
  await expect(petRoot).toHaveAttribute('data-clip', 'idle')
  await expect(petRoot).toHaveAttribute('data-pet-id', 'argus-chan')
  await expect(petRoot).toHaveCSS('right', '18px')
  await expect(petRoot.locator('canvas')).toBeVisible()

  // 开启背景：氛围云空 + 磨砂玻璃生效
  await openMenu(page)
  await page.getByTestId('appearance-toggle-background').click()
  await page.keyboard.press('Escape')

  const onState = await view(page)
  expect(onState.bg).toBe('on')
  const layer = await layers(page)
  expect(layer.base.content).not.toBe('none')
  expect(layer.base.backgroundImage).toContain('bg-light.webp')
  expect(layer.base.backgroundImage).not.toContain('bg-dark.webp')
  expect(layer.base.backgroundSize).toBe('cover')
  expect(Number(layer.base.opacity)).toBe(1)
  expect(layer.front.content).toBe('none')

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

  // 验证浮层（命令面板 Dialog）在背景开启时带 blur 且不是 72% 透明的 bg-surface
  await page.getByTestId('command-menu-trigger').click()
  const cmd = page.locator('[data-command-menu]')
  await expect(cmd).toBeVisible()
  const overlayStyle = await cmd.evaluate((el) => {
    const cs = getComputedStyle(el)
    return { bg: cs.backgroundColor, blur: cs.backdropFilter }
  })
  expect(overlayStyle.blur).toContain('blur(')
  expect(overlayStyle.bg).not.toContain('0.72')
  await page.keyboard.press('Escape')
})

test('两个开关互相独立，支持切换宠物，刷新后保持', async ({ page }) => {
  await page.goto('/')
  await openMenu(page)

  const menu = page.getByTestId('user-menu')
  const bgToggle = page.getByTestId('appearance-toggle-background')
  const petToggle = page.getByTestId('appearance-toggle-mascot')
  await expect(menu.getByRole('menuitemcheckbox')).toHaveCount(2)
  await expect(bgToggle).toHaveAttribute('aria-checked', 'false')
  await expect(petToggle).toHaveAttribute('aria-checked', 'true')

  // 宠物列表可见且默认选中 argus-chan
  const selector = menu.getByTestId('pet-selector')
  await expect(selector).toBeVisible()
  await expect(selector.getByTestId('pet-option-argus-chan')).toHaveAttribute('aria-checked', 'true')

  // 切换预置宠物到 clawd
  await selector.getByTestId('pet-option-clawd').click()
  await expect(selector.getByTestId('pet-option-clawd')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveAttribute('data-pet-id', 'clawd')
  expect(await view(page)).toEqual({
    bg: 'off',
    mascot: 'on',
    saved: { background: false, mascot: true, petId: 'clawd' },
  })

  // 1) 开启背景再关掉：原生底色回来，看板娘继续待机。
  await bgToggle.click()
  await expect(bgToggle).toHaveAttribute('aria-checked', 'true')
  await bgToggle.click()
  await expect(bgToggle).toHaveAttribute('aria-checked', 'false')
  await expect(petToggle).toHaveAttribute('aria-checked', 'true')
  expect(await view(page)).toEqual({
    bg: 'off',
    mascot: 'on',
    saved: { background: false, mascot: true, petId: 'clawd' },
  })
  const offLayer = await layers(page)
  expect(offLayer.base.content).toBe('none')
  expect(offLayer.front.content).toBe('none')
  await expect(page.getByTestId('sidebar-brand')).toBeVisible()
  await expect(page.getByTestId('argus-cloud-pet-root')).toBeVisible()

  // 2) 再关看板娘：Canvas 全部卸载，背景仍是关的。
  await petToggle.click()
  await expect(petToggle).toHaveAttribute('aria-checked', 'false')
  expect(await view(page)).toEqual({
    bg: 'off',
    mascot: 'off',
    saved: { background: false, mascot: false, petId: 'clawd' },
  })
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveCount(0)
  await expect(selector).toHaveCount(0)

  // 3) 刷新：偏好全部保持。
  await page.reload()
  await page.getByTestId('user-menu-trigger').waitFor({ state: 'visible' })
  expect(await view(page)).toEqual({
    bg: 'off',
    mascot: 'off',
    saved: { background: false, mascot: false, petId: 'clawd' },
  })
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveCount(0)

  // 4) 重新打开看板娘：恢复 clawd。
  await openMenu(page)
  await petToggle.click()
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveAttribute('data-pet-id', 'clawd')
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

test('持久化值损坏或不是布尔时回落到默认（无背景 + 开启看板娘）', async ({ page }) => {
  await page.addInitScript((key) => {
    if (sessionStorage.getItem('__argusSeeded')) return
    sessionStorage.setItem('__argusSeeded', '1')
    window.localStorage.setItem(key, '{oops')
  }, STORAGE_KEY)
  await page.goto('/')
  await expect(page.getByTestId('user-menu-trigger')).toBeVisible()
  expect((await view(page)).bg).toBe('off')
  expect((await view(page)).mascot).toBe('on')
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveAttribute('data-pet-id', 'argus-chan')

  await page.evaluate((key) => window.localStorage.setItem(key, JSON.stringify({ background: 'no', mascot: null })), STORAGE_KEY)
  await page.reload()
  await expect(page.getByTestId('user-menu-trigger')).toBeVisible()
  expect((await view(page)).bg).toBe('off')
  expect((await view(page)).mascot).toBe('on')
  await openMenu(page)
  await expect(page.getByTestId('appearance-toggle-background')).toHaveAttribute('aria-checked', 'false')
  await expect(page.getByTestId('appearance-toggle-mascot')).toHaveAttribute('aria-checked', 'true')
})

test('统一外观菜单：主题与云端装扮同在用户菜单，键盘 roving、切换不关菜单、Escape 还焦点', async ({ page }) => {
  await page.goto('/')
  const trigger = page.getByTestId('user-menu-trigger')
  await expect(page.getByTestId('appearance-menu-trigger')).toHaveCount(0)
  await trigger.focus()
  await page.keyboard.press('Enter')
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')

  const menu = page.getByTestId('user-menu')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitemcheckbox')).toHaveCount(2)
  await expect(menu.getByRole('menuitemcheckbox')).toHaveText([/^背景$/, /^看板娘$/])
  await expect(menu.getByText('主题', { exact: true })).toBeVisible()
  await expect(menu.getByText('宠物', { exact: true })).toBeVisible()

  const bgToggle = page.getByTestId('appearance-toggle-background')
  const petToggle = page.getByTestId('appearance-toggle-mascot')
  const first = menu.locator('[role^="menuitem"]:not([disabled])').first()
  await expect(first).toBeFocused()
  await page.keyboard.press('End')
  const lastPet = menu.getByTestId('pet-selector').getByRole('menuitemradio').last()
  await expect(lastPet).toBeFocused()
  await page.keyboard.press('Home')
  await expect(first).toBeFocused()

  // Space 切换看板娘后，宠物列表收起，菜单保持打开
  await petToggle.focus()
  await page.keyboard.press('Space')
  await expect(petToggle).toHaveAttribute('aria-checked', 'false')
  await expect(menu).toBeVisible()
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveCount(0)
  await expect(bgToggle).toHaveAttribute('aria-checked', 'false')

  // Escape：关闭菜单并把焦点还回触发按钮
  await page.keyboard.press('Escape')
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await expect(trigger).toBeFocused()
  await expect(menu).toHaveCount(0)
})

test('深色模式：开启背景后展示专用星夜原画 + 仅轻度调暗看板娘自身、无光晕；浅色保持原色', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.addInitScript(
    ({ key, value }) => window.localStorage.setItem(key, value),
    { key: STORAGE_KEY, value: JSON.stringify({ background: true, mascot: true }) },
  )
  await page.goto('/')
  const html = page.locator('html')
  await expect(html).toHaveClass(/dark/)

  const readPetStyle = () =>
    page.evaluate(() => {
      const canvas = document.querySelector('.argus-cloud-pet-canvas')
      if (!canvas) return null
      const background = getComputedStyle(document.body, '::before')
      const style = getComputedStyle(canvas)
      return {
        filter: style.filter,
        backgroundImage: background.backgroundImage,
        backgroundFilter: background.filter,
        backgroundOpacity: background.opacity,
      }
    })

  await expect(page.getByTestId('argus-cloud-pet-root')).toBeVisible()
  let petStyle = await readPetStyle()
  expect(petStyle?.backgroundImage).toContain('bg-dark.webp')
  expect(petStyle?.backgroundFilter).toBe('none')
  expect(Number(petStyle?.backgroundOpacity)).toBe(1)
  expect(petStyle?.filter).toContain('brightness(0.86)')
  expect(petStyle?.filter).not.toContain('drop-shadow')

  await page.emulateMedia({ colorScheme: 'light' })
  await expect.poll(() => html.evaluate((el) => el.classList.contains('dark'))).toBe(false)
  petStyle = await readPetStyle()
  expect(petStyle?.filter).toBe('none')
})

test('窄屏：开启背景后单层 cover 氛围背景平滑铺满，深色切星夜图', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(
    ({ key, value }) => window.localStorage.setItem(key, value),
    { key: STORAGE_KEY, value: JSON.stringify({ background: true, mascot: true }) },
  )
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

  await expect(root).toHaveAttribute('data-clip', 'idle', { timeout: 5_000 })
  await expect(page.getByTestId('argus-cloud-pet-bubble')).toHaveCount(0, { timeout: 6_000 })
})

test('看板娘：按住可拖到任意位置并记住，拖动期间切换跑动动画', async ({ page }) => {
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
  await expect(root).toHaveAttribute('data-clip', 'drag-left')
  const dragged = await root.boundingBox()
  await page.mouse.up()
  await expect(root).not.toHaveAttribute('data-dragging', 'true')
  await expect(root).toHaveAttribute('data-clip', 'idle')
  const after = await root.boundingBox()
  if (!dragged || !after) throw new Error('拖动后拿不到布局框')
  expect(Math.abs(after.x - before.x + 520)).toBeLessThanOrEqual(2)
  expect(Math.abs(after.y - before.y + 80)).toBeLessThanOrEqual(2)

  await page.waitForTimeout(350)
  await expect(root).toHaveAttribute('data-clip', 'idle')
  await expect(page.getByTestId('argus-cloud-pet-bubble')).toHaveCount(0)

  await page.reload()
  await page.getByTestId('argus-cloud-pet').waitFor({ state: 'visible' })
  await expect(root).toHaveAttribute('data-custom', 'true')
  const restored = await root.boundingBox()
  if (!restored) throw new Error('刷新后拿不到布局框')
  expect(Math.abs(restored.x - after.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(restored.y - after.y)).toBeLessThanOrEqual(1)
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

test('看板娘：空闲约 16 秒后自己巡检查看，再回待机', async ({ page }) => {
  test.setTimeout(40_000)
  await page.goto('/')
  const root = page.getByTestId('argus-cloud-pet-root')
  await expect(root).toHaveAttribute('data-clip', 'idle')

  await expect(root).toHaveAttribute('data-clip', 'inspect', { timeout: 19_000 })
  await expect(page.getByTestId('argus-cloud-pet-bubble')).toHaveText('让我用放大镜看看……')

  await expect(root).toHaveAttribute('data-clip', 'idle', { timeout: 6_000 })
})
