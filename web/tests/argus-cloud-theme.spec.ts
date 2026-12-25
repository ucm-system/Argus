import { expect, test, type Page } from '@playwright/test'

/**
 * Argus 云端少女装扮（web/src/styles/argus-cloud.css + use-argus-appearance + ArgusCloudPet）。
 *
 *  - 默认无存储：云端背景与动态看板娘都开启，原侧栏字标让位给背景自带的 Argus 标志；
 *  - 云端装扮并入用户菜单，与浅色/深色/跟随系统统一管理；两个开关互相独立、立即生效、刷新后保持；
 *  - 关闭背景 = 原生外观完全回来（伪元素收掉、侧栏字标显示）；关闭看板娘 = 视频卸载；
 *  - index.html 的 pre-paint 脚本在 React 挂载前就落好两个属性；
 *  - 菜单是 ARIA menuitemcheckbox，支持键盘 roving / Enter / Space / Escape 还焦点；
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

test('默认开启：浅色专用背景 + 隐藏原侧栏字标 + 待机看板娘在播', async ({ page }) => {
  await page.goto('/')
  const trigger = page.getByTestId('user-menu-trigger')
  await expect(trigger).toBeVisible()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')

  const state = await view(page)
  expect(state).toEqual({ bg: 'on', mascot: 'on', saved: null })

  // 新浅色背景是一张完整原画（周围元素已缩小）：单层全不透明铺满，无需旧版的抠像层、
  // 独立少女层或径向蒙版；两档专属原画由 html.dark 切换。
  const layer = await layers(page)
  expect(layer.base.content).not.toBe('none')
  expect(layer.base.backgroundImage).toContain('bg-light.webp')
  expect(layer.base.backgroundImage).not.toContain('bg-dark.webp')
  expect(layer.base.backgroundImage).not.toContain('fg-girl.webp')
  expect(layer.base.backgroundSize).toBe('100% 100%')
  expect(Number(layer.base.opacity)).toBe(1)
  expect(layer.front.content).toBe('none')
  const masks = await page.evaluate(() => {
    const read = (pseudo: '::before' | '::after') => getComputedStyle(document.body, pseudo).maskImage
    return { base: read('::before'), front: read('::after') }
  })
  expect(masks.base).toBe('none')
  expect(masks.front).toBe('none')

  // 背景自带的 Argus 标志顶替原侧栏字标。
  await expect(page.getByTestId('sidebar-brand')).toBeHidden()
  await expect(page.getByTestId('sidebar-brand-icon')).toBeHidden()

  // 看板娘默认挂载并播放循环待机动画。
  await expect(page.getByTestId('argus-cloud-pet-root')).toBeVisible()
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveAttribute('data-clip', 'idle')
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

  // 1) 只关背景：原生底色与字标回来，看板娘继续待机。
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

  // 4) 只把背景打开：主题回来、原字标再次让位，看板娘仍不挂载。
  await bgToggle.click()
  await expect(bgToggle).toHaveAttribute('aria-checked', 'true')
  expect(await view(page)).toEqual({ bg: 'on', mascot: 'off', saved: { background: true, mascot: false } })
  await expect(page.getByTestId('sidebar-brand')).toBeHidden()
  const onLayer = await layers(page)
  expect(onLayer.base.backgroundImage).toContain('bg-light.webp')
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveCount(0)

  await page.reload()
  await page.getByTestId('user-menu-trigger').waitFor({ state: 'visible' })
  expect(await view(page)).toEqual({ bg: 'on', mascot: 'off', saved: { background: true, mascot: false } })
  await expect(page.getByTestId('sidebar-brand')).toBeHidden()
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
  // 把应用入口的模块请求掐掉：只有 index.html 的内联 pre-paint 脚本会执行。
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

  // 属性已经生效：原生背景的伪元素不渲染。
  const layer = await layers(page)
  expect(layer.base.content).toBe('none')
  expect(layer.front.content).toBe('none')
})

test('持久化值损坏或不是布尔时回落到默认开启', async ({ page }) => {
  // 只在首次导航前埋一次损坏的 JSON；之后 reload 不再覆盖，方便测部分字段。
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
  await expect(page.getByTestId('sidebar-brand')).toBeHidden()

  await page.evaluate((key) => window.localStorage.setItem(key, JSON.stringify({ background: 'no', mascot: null })), STORAGE_KEY)
  await page.reload()
  await expect(page.getByTestId('user-menu-trigger')).toBeVisible()
  expect((await view(page)).bg).toBe('on')
  expect((await view(page)).mascot).toBe('on')
  await openMenu(page)
  await expect(page.getByTestId('appearance-toggle-background')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('appearance-toggle-mascot')).toHaveAttribute('aria-checked', 'true')

  // 只记了一个 false：另一项缺省仍是开启。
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
  // 顶栏不再有独立的「装扮」触发器；所有外观入口只在用户信息下拉里。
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
  // 只留主题三选一与两个开关；标题、解释句、脚注都不再出现。
  await expect(menu.getByText('云端少女')).toHaveCount(0)
  await expect(menu.getByText('中心柔光蒙版')).toHaveCount(0)
  await expect(menu.getByText('选择立即生效')).toHaveCount(0)
  await expect(menu.getByTestId('theme-option-light')).toBeVisible()
  await expect(menu.getByTestId('theme-option-dark')).toBeVisible()
  await expect(menu.getByTestId('theme-option-system')).toBeVisible()
  const bgToggle = page.getByTestId('appearance-toggle-background')
  const petToggle = page.getByTestId('appearance-toggle-mascot')
  // 打开后自动聚焦第一项（dev 模式下是「切换 dev 身份」），主题和云端开关共用同一套 roving。
  const first = menu.locator('[role^="menuitem"]:not([disabled])').first()
  await expect(first).toBeFocused()
  await page.keyboard.press('End') // 最后一项：动态看板娘
  await expect(petToggle).toBeFocused()
  await page.keyboard.press('Home')
  await expect(first).toBeFocused()
  await page.keyboard.press('ArrowUp') // 从第一项回绕到最后一项
  await expect(petToggle).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(bgToggle).toBeFocused()

  // Space 切换聚焦中的背景项：菜单保持打开，只有背景关闭。
  await page.keyboard.press('Space')
  await expect(bgToggle).toHaveAttribute('aria-checked', 'false')
  await expect(petToggle).toHaveAttribute('aria-checked', 'true')
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await expect(menu).toBeVisible()
  expect((await view(page)).mascot).toBe('on')
  expect((await view(page)).bg).toBe('off')
  await expect(page.getByTestId('argus-cloud-pet-root')).toBeVisible()

  // ↓ 到第二项，Enter 再把看板娘也关掉。
  await page.keyboard.press('ArrowDown')
  await expect(petToggle).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(petToggle).toHaveAttribute('aria-checked', 'false')
  await expect(bgToggle).toHaveAttribute('aria-checked', 'false')
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  expect(await view(page)).toEqual({ bg: 'off', mascot: 'off', saved: { background: false, mascot: false } })
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveCount(0)

  // 主题三选一仍在同一个菜单里，点击后不关闭菜单，也不改云端偏好。
  await menu.getByTestId('theme-option-dark').click()
  await expect(menu).toBeVisible()
  await expect(page.getByTestId('theme-option-dark')).toHaveAttribute('aria-checked', 'true')
  await expect(page.locator('html')).toHaveClass(/dark/)
  expect(await view(page)).toEqual({ bg: 'off', mascot: 'off', saved: { background: false, mascot: false } })

  // Escape：关闭菜单并把焦点还回触发按钮。
  await page.keyboard.press('Escape')
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await expect(trigger).toBeFocused()
  await expect(menu).toHaveCount(0)
  await expect(page.locator('html')).toHaveClass(/dark/)

  // 点击菜单外部也能关闭。
  await trigger.click()
  await expect(menu).toBeVisible()
  await page.mouse.click(400, 400)
  await expect(menu).toHaveCount(0)
})

test('深色模式：专用深色原画 + 仅调暗看板娘自身、角色外无光晕；浅色保持原色', async ({ page }) => {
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

  // 深色不再用 CSS 压暗浅色图：直接使用专门的 bg-dark.webp，全不透明、无滤镜。
  // 看板娘透明视频本身没有白边装饰；只对它自己调色，不加任何光晕/投影/底板。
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

  // 仅调色不影响透明层与命中：深色下仍能命中她。
  const stage = page.getByTestId('argus-cloud-pet')
  const box = await stage.boundingBox()
  if (!box) throw new Error('深色模式看板娘没有布局框')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.6)
  await expect(stage).toHaveAttribute('data-hit', 'true')

  // 关掉云背景后看板娘回到原生深色右下角，自身调色仍生效，且仍然没有外加光晕。
  await page.getByTestId('user-menu-trigger').click()
  await page.getByTestId('appearance-toggle-background').click()
  await page.keyboard.press('Escape')
  await expect(root).toHaveCSS('right', '18px')
  expect(await view(page)).toEqual({ bg: 'off', mascot: 'on', saved: { background: false, mascot: true } })
  petStyle = await readPetStyle()
  expect(petStyle?.filter).toContain('brightness(0.7)')
  expect(petStyle?.filter).not.toContain('drop-shadow')
  expect(petStyle?.scalerBefore).toBe('none')
  expect(petStyle?.scalerAfter).toBe('none')

  // 浅色模式不受这些规则影响：不压暗、无外加光晕，保持原画材质的明亮色彩。
  await page.emulateMedia({ colorScheme: 'light' })
  await expect.poll(() => html.evaluate((el) => el.classList.contains('dark'))).toBe(false)
  petStyle = await readPetStyle()
  expect(petStyle?.filter).toBe('none')
  expect(petStyle?.scalerBefore).toBe('none')
  expect(petStyle?.scalerAfter).toBe('none')
})

test('窄屏：背景上下两段等比贴顶/贴底，中间由底色填充，深色切换专用深色图', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  const html = page.locator('html')
  const readSplit = () =>
    page.evaluate(() => {
      const read = (pseudo: '::before' | '::after') => {
        const style = getComputedStyle(document.body, pseudo)
        return {
          content: style.content,
          image: style.backgroundImage,
          position: style.backgroundPosition,
          size: style.backgroundSize,
          height: Number.parseFloat(style.height),
          top: style.top,
          bottom: style.bottom,
        }
      }
      return {
        before: read('::before'),
        after: read('::after'),
        fill: getComputedStyle(document.documentElement).backgroundColor,
      }
    })

  let split = await readSplit()
  expect(split.before.content).not.toBe('none')
  expect(split.after.content).not.toBe('none')
  expect(split.before.image).toContain('bg-light.webp')
  expect(split.after.image).toContain('bg-light.webp')
  // 顶部一段从 56px 高的 sticky header 下沿开始，不压在导航图标下面；内容上内边距由主题让位。
  expect(split.before.top).toBe('56px')
  expect(split.after.bottom).toBe('0px')
  // 两段各为 368/1368 × 390 ≈ 104.9px，与上半/下半原图等比；中间约 634px 由底色填充。
  expect(split.before.height).toBeGreaterThan(103)
  expect(split.before.height).toBeLessThan(107)
  expect(split.after.height).toBeCloseTo(split.before.height, 0)
  expect(split.before.height + split.after.height).toBeLessThan(844 * 0.3)
  expect(844 - split.before.height - split.after.height).toBeGreaterThan(600)
  // 上段取原图顶部（0%），下段取原图底部（100%）；不再纵向拉伸整张原画。
  expect(split.before.position).toContain('0%')
  expect(split.before.position).not.toContain('100%')
  expect(split.after.position).toContain('100%')
  const lightFill = split.fill

  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(html).toHaveClass(/dark/)
  await expect.poll(async () => (await readSplit()).before.image).toContain('bg-dark.webp')
  split = await readSplit()
  expect(split.before.image).toContain('bg-dark.webp')
  expect(split.before.image).not.toContain('bg-light.webp')
  expect(split.after.image).toContain('bg-dark.webp')
  expect(split.after.image).not.toContain('bg-light.webp')
  expect(split.fill).not.toBe(lightFill)
  expect(split.before.height).toBeCloseTo(105, 0)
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

  // 透明舞台默认穿透：鼠标先移到人物轮廓内，舞台才会变成可交互（data-hit），再把点击交给它。
  const stage = page.getByTestId('argus-cloud-pet')
  const box = await stage.boundingBox()
  if (!box) throw new Error('看板娘没有布局框')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await expect(stage).toHaveAttribute('data-hit', 'true')
  await stage.click()
  await expect(root).toHaveAttribute('data-clip', 'cheer')
  const bubble = page.getByTestId('argus-cloud-pet-bubble')
  await expect(bubble).toHaveText('好耶！今天也要顺顺利利～')
  // 气泡在头顶居中，不再向右伸出视口：旧版在左侧栏落位时被屏幕左边裁掉。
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

  // 气泡 3.2 秒后收起。
  await expect(page.getByTestId('argus-cloud-pet-bubble')).toHaveCount(0, { timeout: 6_000 })

  // 欢呼一次约 10 秒，播完自动回待机并继续循环。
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

  // 鼠标移到人物轮廓内：舞台可交互（data-hit），按住拖动到右侧空白处。
  await page.mouse.move(startX, startY)
  await expect(stage).toHaveAttribute('data-hit', 'true')
  await page.mouse.down()
  await page.mouse.move(startX + 520, startY - 80, { steps: 12 })
  await expect(root).toHaveAttribute('data-custom', 'true')
  await expect(root).toHaveAttribute('data-dragging', 'true')
  const dragged = await root.boundingBox()
  await page.mouse.up()
  await expect(root).not.toHaveAttribute('data-dragging', 'true')
  const after = await root.boundingBox()
  if (!dragged || !after) throw new Error('拖动后拿不到布局框')
  expect(Math.abs(after.x - before.x - 520)).toBeLessThanOrEqual(2)
  expect(Math.abs(after.y - before.y + 80)).toBeLessThanOrEqual(2)
  expect(Math.abs(after.x - dragged.x)).toBeLessThanOrEqual(2)
  expect(Math.abs(after.y - dragged.y)).toBeLessThanOrEqual(2)

  // 松手后紧跟的原生 click 不能把拖拽误判成“打招呼”。
  await page.waitForTimeout(350)
  await expect(root).toHaveAttribute('data-clip', 'idle')
  await expect(page.getByTestId('argus-cloud-pet-bubble')).toHaveCount(0)
  // 位置写进本机存储，刷新后保持。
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

  // 再拖到左上角边界（x=0,y=0）：笔尖停在边缘，气泡仍然完全在视口里，不被裁切。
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
  // 自定义位置后不再因身下是控件而抓不住她：指针移到新位置的角色中心仍能命中并点她；
  // 验证极端左上角时气泡仍在视口内、不会被裁切。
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

test('新背景单图铺满：动画看板娘让出右下印刷少女，移入左侧栏留白；关背景回右下', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 })
  await page.goto('/')
  const stage = page.getByTestId('argus-cloud-pet')
  await expect(stage).toBeVisible()
  // 新背景是一张完整浅色原画（bg-light.webp，四周元素已在作画时缩小），不再有独立少女层。
  // 动画看板娘仍固定在 232×252 的根容器里，开背景时默认贴左侧栏留白，右下留给印刷少女。
  const geometry = await page.evaluate(() => {
    const pet = document.querySelector('[data-testid="argus-cloud-pet-root"]')!.getBoundingClientRect()
    const sidebar = document.querySelector('[data-slot="sidebar-container"]')!.getBoundingClientRect()
    const nav = document.querySelector('nav[aria-label="主导航"]')!
    const lastItem = [...nav.querySelectorAll('a')].at(-1)!.parentElement!.getBoundingClientRect()
    const footer = document.querySelector('[data-testid="sidebar-footer-文档"]')!.getBoundingClientRect()
    const before = getComputedStyle(document.body, '::before')
    const after = getComputedStyle(document.body, '::after')
    return {
      pet: { left: pet.left, right: pet.right, top: pet.top, bottom: pet.bottom },
      sidebar: { right: sidebar.right },
      lastItemBottom: lastItem.bottom,
      footerTop: footer.top,
      backgroundImage: before.backgroundImage,
      backgroundSize: before.backgroundSize,
      backgroundOpacity: before.opacity,
      afterContent: after.content,
    }
  })
  expect(geometry.backgroundImage).toContain('bg-light.webp')
  expect(geometry.backgroundSize).toBe('100% 100%')
  expect(Number(geometry.backgroundOpacity)).toBe(1)
  expect(geometry.afterContent).toBe('none')
  // 动画看板娘整个矩形贴住左侧栏，右下角留给新原画里的印刷少女。
  expect(geometry.pet.right).toBeLessThanOrEqual(geometry.sidebar.right)
  // 她落在主导航末项与底栏入口之间的留白里，不压住菜单项。
  expect(geometry.pet.top).toBeGreaterThan(geometry.lastItemBottom)
  expect(geometry.pet.bottom).toBeLessThan(geometry.footerTop)
  // 背景关闭后动画看板娘仍按原样回右下角（该原生布局由既有样式负责，这里只确认属性切回）。
  const trigger = page.getByTestId('user-menu-trigger')
  await trigger.click()
  await page.getByTestId('appearance-toggle-background').click()
  await expect(page.getByTestId('argus-cloud-pet-root')).toHaveCSS('right', '18px')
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

  // 在人物正下方放一个真正的按钮（z-index 低于看板娘、高于页面原来的内容）。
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

  // 换成没有交互语义的普通层：同一个点应落到看板娘，欢呼回应，底层普通层不收到点击。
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

  // 单次动作播完自动回待机。
  await expect(root).toHaveAttribute('data-clip', 'idle', { timeout: 13_000 })
  await expect
    .poll(async () => {
      const idle = await clipState(page, 'idle')
      return Boolean(idle && idle.active && !idle.paused)
    })
    .toBe(true)
})
