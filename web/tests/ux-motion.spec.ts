import { expect, test } from '@playwright/test'

/**
 * 动效纪律（design/impl/web-and-delivery.md §6 + tests/layout-audit.mjs 的 ≤200ms 预算）。
 *
 * 这里只断言**可执行的四条**，不判观感（没有像素基线，观感由 ui-audit / layout-audit 与人工复核负责）：
 *  ① 弹层有退场：关闭后节点多留 150ms，`data-state="closed"` 上挂着 ≤200ms 的退场动画，随后真正卸载；
 *  ② `prefers-reduced-motion: reduce` 时退场动画被压到 0（用户直接看到终态），节点照常卸载；
 *  ③ 页面上的过渡 / 动画一律 ≤200ms（循环指示 spinner / 骨架 / live-dot 白名单）；
 *  ④ 分段控件的选中滑块跟着选中项移动（不是每项各自上底色）。
 *
 * 退场窗口只有 150ms，所以 ① 用按帧轮询去抓"已关闭但还在 DOM 里"的那一刻。
 */

const BUDGET_MS = 200
/** 循环指示：spinner / 骨架脉冲 / 实时呼吸点——它们本来就该一直播，不受 200ms 预算约束 */
const LOOP_ANIMATIONS = ['spin', 'pulse', 'skeleton-pulse', 'live-pulse']

test.describe.configure({ mode: 'serial' })

test('① 命令面板关闭时有退场动画，随后真正卸载', async ({ page }) => {
  await page.goto('/')
  await page.keyboard.press('Control+k')
  const panel = page.locator('[data-command-menu]')
  await expect(panel).toBeVisible()

  /* 退场窗口只有 150ms：从 Node 侧轮询容易错过（CI 上尤其）。改成**先在页内挂一个按帧采样器**，
     它在节点变成 closed 的那一帧记下动画名与时长，节点消失后自然停。 */
  await page.evaluate(() => {
    const store = window as Window & { __exitSample?: { name: string; duration: string } | null }
    store.__exitSample = null
    const tick = () => {
      const node = document.querySelector('[data-command-menu]')
      if (!node) return
      if (node.getAttribute('data-state') === 'closed' && !store.__exitSample) {
        const style = getComputedStyle(node)
        store.__exitSample = { name: style.animationName, duration: style.animationDuration }
      }
      window.requestAnimationFrame(tick)
    }
    window.requestAnimationFrame(tick)
  })

  await page.keyboard.press('Escape')
  // 动画播完必须真的卸载：不能留一个看不见的节点常驻 DOM
  await expect(panel).toHaveCount(0)

  const exiting = await page.evaluate(() => (window as Window & { __exitSample?: { name: string; duration: string } | null }).__exitSample ?? null)
  expect(exiting, '关闭过程中应有一帧处于 data-state=closed').not.toBeNull()
  expect(exiting?.name).not.toBe('none')
  expect(exiting?.duration).not.toBe('0s')
})

test('② prefers-reduced-motion：动画被压到 0（直接看到终态），节点照常卸载', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/')
  await page.keyboard.press('Control+k')
  const panel = page.locator('[data-command-menu]')
  await expect(panel).toBeVisible()

  // 打开态就能量到：全局 reduced-motion 把动画时长压到 ~0，用户直接看到终态（不播入场）
  const duration = await panel.evaluate((node) => getComputedStyle(node).animationDuration)
  const ms = duration.endsWith('ms') ? Number.parseFloat(duration) : Number.parseFloat(duration) * 1000
  expect(ms).toBeLessThanOrEqual(1)

  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
})

for (const path of ['/', '/submit', '/runners', '/clusters']) {
  test(`③ 动效预算 ≤${BUDGET_MS}ms：${path}`, async ({ page }) => {
    await page.goto(path)
    const violations = await page.evaluate(
      ({ budgetMs, loops }) => {
        const loopSet = new Set(loops)
        const parse = (value: string) =>
          value.split(',').map((part) => {
            const text = part.trim()
            if (text.endsWith('ms')) return Number.parseFloat(text)
            if (text.endsWith('s')) return Number.parseFloat(text) * 1000
            return 0
          })
        const describe = (el: Element) => `${el.tagName.toLowerCase()}.${String(el.getAttribute('class') ?? '').slice(0, 60)}`
        const out: string[] = []
        for (const el of document.querySelectorAll('body *')) {
          const style = getComputedStyle(el)
          const names = style.animationName.split(',').map((name) => name.trim())
          const animDurations = parse(style.animationDuration)
          names.forEach((name, index) => {
            if (name === 'none' || loopSet.has(name)) return
            const duration = animDurations[index] ?? animDurations[0] ?? 0
            if (duration > budgetMs + 0.001) out.push(`animation ${name} ${duration}ms @ ${describe(el)}`)
          })
          for (const duration of parse(style.transitionDuration)) {
            if (duration > budgetMs + 0.001) out.push(`transition ${duration}ms @ ${describe(el)}`)
          }
        }
        return out
      },
      { budgetMs: BUDGET_MS, loops: LOOP_ANIMATIONS },
    )
    expect(violations).toEqual([])
  })
}

test('④ 分段控件的选中滑块跟着选中项移动', async ({ page }) => {
  await page.goto('/runners')
  const group = page.getByTestId('runner-role-filter')
  await expect(group).toBeVisible()
  const pill = group.locator('span[aria-hidden]')
  await expect(pill).toHaveCount(1)

  const before = await pill.getAttribute('style')
  await group.getByRole('button', { name: '测试' }).click()
  await expect(group.getByRole('button', { name: '测试' })).toHaveAttribute('aria-pressed', 'true')
  // 滑块位置在 layout effect 里量，可能比 aria-pressed 晚一帧：轮询到它真的移动为止
  await expect.poll(() => pill.getAttribute('style')).not.toBe(before)
})
