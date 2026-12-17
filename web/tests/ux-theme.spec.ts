import { expect, test, type Page } from '@playwright/test'

/**
 * 主题（design/impl/web-and-delivery.md §5「深色档」）。
 *
 *  ① 默认跟随系统（`prefers-color-scheme`），系统偏好变了立刻跟着换；
 *  ② 用户菜单里能固定成浅色 / 深色，刷新后保持（pre-paint 脚本接手，不闪白）；
 *  ③ 固定之后不再跟系统变；选回「跟随系统」才重新跟；
 *  ④ 首帧前定主题：`index.html` 的内联脚本在 React 挂载前就落好 `.dark`；
 *  ⑤ 深色档的关键文字在各自底面上仍 ≥ 4.5:1（全量对比度由 `tests/ui-audit.mjs` 亮暗两档量）。
 */

function contrastRatio(rgb1: [number, number, number], rgb2: [number, number, number]): number {
  const luminance = ([r, g, b]: [number, number, number]) => {
    const channel = (value: number) => {
      const v = value / 255
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
  }
  const [light, dark] = [luminance(rgb1), luminance(rgb2)].sort((a, b) => b - a) as [number, number]
  return (light + 0.05) / (dark + 0.05)
}

/** 把令牌解析成真实 sRGB（先画到 canvas 再读像素：oklch / color-mix / rgb 都能换算）。 */
async function resolveToken(page: Page, token: string): Promise<[number, number, number]> {
  return page.evaluate((name) => {
    const probe = document.createElement('span')
    probe.style.color = `var(${name})`
    document.body.appendChild(probe)
    const resolved = getComputedStyle(probe).color
    probe.remove()

    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('拿不到 2d 上下文')
    ctx.fillStyle = resolved
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data)
    return [r ?? 0, g ?? 0, b ?? 0] as [number, number, number]
  }, token)
}

const isDark = (page: Page) => page.evaluate(() => document.documentElement.classList.contains('dark'))

test.describe.configure({ mode: 'serial' })

test('① 默认跟随系统：系统深色 → .dark，系统切浅色立刻跟着换', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/')
  await expect.poll(() => isDark(page)).toBe(true)
  expect(await page.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark')
  // 没有持久化偏好 = 跟随系统
  expect(await page.evaluate(() => window.localStorage.getItem('argus:theme'))).toBeNull()

  await page.emulateMedia({ colorScheme: 'light' })
  await expect.poll(() => isDark(page)).toBe(false)
})

test('② 用户菜单固定成深色：刷新后保持，且不再跟系统变', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/')
  await page.getByRole('button', { name: '账号与角色' }).click()
  await page.getByTestId('theme-option-dark').click()
  await expect.poll(() => isDark(page)).toBe(true)
  await expect(page.getByTestId('theme-option-dark')).toHaveAttribute('aria-checked', 'true')
  expect(await page.evaluate(() => window.localStorage.getItem('argus:theme'))).toBe('dark')

  await page.reload()
  await expect.poll(() => isDark(page)).toBe(true)

  // 固定成深色之后，系统变浅色也不该再翻回去
  await page.emulateMedia({ colorScheme: 'light' })
  await expect.poll(() => isDark(page)).toBe(true)
})

test('③ 选回「跟随系统」：重新跟随系统偏好', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/')
  await page.getByRole('button', { name: '账号与角色' }).click()
  await page.getByTestId('theme-option-dark').click()
  await expect.poll(() => isDark(page)).toBe(true)

  await page.getByTestId('theme-option-system').click()
  await expect.poll(() => isDark(page)).toBe(false)
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect.poll(() => isDark(page)).toBe(true)
})

test('④ 首帧前定主题：index.html 内联脚本在 React 挂载前落 .dark', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.addInitScript(() => window.localStorage.setItem('argus:theme', 'dark'))

  const html = await (await page.request.get('/')).text()
  expect(html, 'pre-paint 脚本要内联在 index.html 里').toContain('argus:theme')
  expect(html, '不能再写死 color-scheme: light').not.toContain('content="light"')

  await page.goto('/', { waitUntil: 'domcontentloaded' })
  // DOM 就绪时（React 可能还没挂载完）主题必须已经是深色——这就是"不闪白"
  expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(true)
})

test('⑤ 深色档关键文字在各自底面上 ≥ 4.5:1', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/')
  await expect.poll(() => isDark(page)).toBe(true)

  const pairs: ReadonlyArray<readonly [fg: string, surface: string]> = [
    ['--color-fg', '--color-card'],
    ['--color-fg-2', '--color-card'],
    ['--color-fg-3', '--color-card'],
    ['--color-fg-3', '--color-surface-3'],
    ['--color-primary-text', '--color-primary-weak'],
    ['--color-danger-text', '--color-danger-weak'],
    ['--color-warn-text', '--color-warn-weak'],
    ['--color-success-text', '--color-success-weak'],
  ]
  for (const [fgToken, surfaceToken] of pairs) {
    const fg = await resolveToken(page, fgToken)
    const surface = await resolveToken(page, surfaceToken)
    const ratio = contrastRatio(fg, surface)
    expect(ratio, `${fgToken} 在 ${surfaceToken} 上（深色档）`).toBeGreaterThanOrEqual(4.5)
  }
})

test('⑥ 模态遮罩两档主题都压暗：深色档不会因 foreground 翻白而变成一层白雾', async ({ page }) => {
  // 遮罩用独立的 `--color-scrim`（两档都是深色）。以前写的是 bg-foreground/55：
  // 深色档 foreground 是浅色，命令面板/弹窗/抽屉一打开，背景整页被 55% 的白盖住。
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.goto('/')
    await expect(page.getByTestId('pagination-total')).toBeVisible({ timeout: 20_000 })
    await page.keyboard.press('Control+k')
    await expect(page.locator('[data-command-menu]')).toBeVisible()

    const overlay = await page.evaluate(() => {
      // Radix Portal 把遮罩与面板渲染成兄弟节点：面板的前一个兄弟就是 Overlay
      const node = document.querySelector('[data-command-menu]')?.previousElementSibling
      if (!(node instanceof HTMLElement)) return null
      // 画到 canvas 上再读像素：oklch / alpha 都能换算成真实 sRGB（与 resolveToken 同一手法）
      const canvas = document.createElement('canvas')
      canvas.width = 1
      canvas.height = 1
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('拿不到 2d 上下文')
      ctx.fillStyle = getComputedStyle(node).backgroundColor
      ctx.fillRect(0, 0, 1, 1)
      const [r, g, b, a] = Array.from(ctx.getImageData(0, 0, 1, 1).data)
      return { r: r ?? 0, g: g ?? 0, b: b ?? 0, a: a ?? 0 }
    })
    expect(overlay, '命令面板的遮罩应紧挨在面板前面').not.toBeNull()
    expect(
      Math.max(overlay!.r, overlay!.g, overlay!.b),
      `${scheme} 下遮罩 rgb(${overlay!.r},${overlay!.g},${overlay!.b}) 应该足够暗`,
    ).toBeLessThan(80)
    expect(overlay!.a, `${scheme} 下遮罩要有可见的不透明度`).toBeGreaterThan(90)

    await page.keyboard.press('Escape')
    await expect(page.locator('[data-command-menu]')).toHaveCount(0)
  }
})
