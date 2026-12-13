import { expect, test, type Page } from '@playwright/test'

/**
 * #267：提交页多 Runner 的**行内折叠**（不是「展开」大窗——那是"这张卡要认真编辑"）。
 *
 *  - ≥2 个 Runner 才出现折叠开关；1 个 Runner 不出现（不为单卡引入额外交互）；
 *  - 新增 Runner 时其余行自动收起成一行摘要：名称 / 所选 Runner / 输入是否已填；
 *  - 展开后内容不丢、可继续编辑（折叠只藏不卸）；
 *  - 「展开」大窗（`input-expand-N`）行为不变。
 */

async function openSubmit(page: Page): Promise<void> {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/submit')
  await expect(page.getByLabel('runner 1 Runner')).toContainText('aisbench', { timeout: 15_000 })
}

test.describe.configure({ mode: 'serial' })

test('① 1 个 Runner 时没有折叠开关', async ({ page }) => {
  await openSubmit(page)
  await expect(page.getByTestId('runner-collapse-1')).toHaveCount(0)
})

test('② 新增 Runner：其余行收起成摘要，新行保持展开', async ({ page }) => {
  await openSubmit(page)
  await page.getByLabel('runner 1 名称').fill('accuracy-a')
  await page.getByLabel('runner 1 输入').fill('{"dataset":"/data/a.jsonl"}')

  await page.getByTestId('add-runner').click()

  // 第 1 行收起：一行摘要带着名称 / 所选 Runner / 输入是否已填；字段与编辑器都藏起来
  const summary = page.getByTestId('runner-summary-1')
  await expect(summary).toBeVisible()
  await expect(summary).toContainText('accuracy-a')
  await expect(summary).toContainText('输入已填 1 行')
  await expect(page.getByLabel('runner 1 名称')).toBeHidden()
  await expect(page.getByTestId('jsonl-editor-1')).toBeHidden()

  // 新增的那一行是展开的（addRunner 仍然聚焦它的 Runner 下拉）
  await expect(page.getByTestId('runner-collapse-2')).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByLabel('runner 2 Runner')).toBeFocused()
})

test('③ 展开后内容不丢，可继续编辑；再收起仍然保留', async ({ page }) => {
  await openSubmit(page)
  await page.getByLabel('runner 1 名称').fill('accuracy-a')
  await page.getByLabel('runner 1 输入').fill('{"dataset":"/data/a.jsonl"}')
  await page.getByTestId('add-runner').click()
  await expect(page.getByTestId('runner-summary-1')).toBeVisible()

  await page.getByTestId('runner-collapse-1').click()
  await expect(page.getByLabel('runner 1 名称')).toBeVisible()
  await expect(page.getByLabel('runner 1 名称')).toHaveValue('accuracy-a')
  await expect(page.getByLabel('runner 1 输入')).toHaveValue('{"dataset":"/data/a.jsonl"}')

  // 展开状态下改内容 → 再收起，摘要反映新内容
  await page.getByLabel('runner 1 名称').fill('accuracy-b')
  await page.getByTestId('runner-collapse-1').click()
  await expect(page.getByTestId('runner-summary-1')).toContainText('accuracy-b')
})

test('④ 7 个 Runner 时首屏能同时看到 ≥2 张 Runner 卡（不被单张编辑器占满）', async ({ page }) => {
  await openSubmit(page)
  for (let i = 0; i < 6; i += 1) {
    await page.getByTestId('add-runner').click()
  }
  await expect(page.getByTestId('runner-row-7')).toBeVisible()
  await page.waitForTimeout(400) // addRunner 的平滑滚动落定

  const visibleRows = await page.evaluate(() => {
    const vh = window.innerHeight
    return [...document.querySelectorAll('[data-testid^="runner-row-"]')].filter((row) => {
      const box = row.getBoundingClientRect()
      return box.top < vh && box.bottom > 0
    }).length
  })
  expect(visibleRows, '首屏至少要能看到 2 张 Runner 卡').toBeGreaterThanOrEqual(2)
})

test('⑤ 「展开」大窗行为不变', async ({ page }) => {
  await openSubmit(page)
  await page.getByLabel('runner 1 输入').fill('{"dataset":"/data/a.jsonl"}')
  await page.getByTestId('add-runner').click()
  await expect(page.getByTestId('runner-summary-1')).toBeVisible()

  // 先把这一行展开，再开大窗（折叠开关与大窗是两件事）
  await page.getByTestId('runner-collapse-1').click()
  await page.getByTestId('input-expand-1').click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.getByLabel('展开 runner 1 输入')).toHaveValue('{"dataset":"/data/a.jsonl"}')

  await page.getByRole('button', { name: '收起 runner 1 编辑器' }).click()
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(page.getByTestId('input-expand-1')).toBeFocused()
})
