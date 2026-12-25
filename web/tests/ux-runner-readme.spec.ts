import { expect, test } from '@playwright/test'

/**
 * Runner README（D-102）：
 *  - `/docs` 只列出有 README 的 Runner，点击进入站内渲染页；
 *  - README 用 Markdown 渲染（标题 / 表格 / 代码块），相对链接解析到站内 README 或仓库；
 *  - Runner 参数与详情抽屉只对有 README 的 Runner 给出跳转链接；
 *  - 没有 README 时文档页与详情不渲染入口，直接访问 README 页也不渲染正文；
 *  - 窄屏不横向溢出。
 */

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'admin'))
})

test('① /docs 列出有 README 的 Runner，进入渲染页显示 Markdown', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/docs')
  await expect(page.getByTestId('docs-page')).toBeVisible({ timeout: 20_000 })

  const section = page.getByTestId('doc-section-runner-readmes')
  await expect(section).toBeVisible()
  await expect(page.getByTestId('doc-toc-runner-readmes')).toBeVisible()
  await expect(page.getByTestId('doc-runner-readme-genet-deploy')).toHaveAttribute(
    'href',
    '/docs/runners/genet-deploy',
  )
  await expect(page.getByTestId('doc-runner-readme-endpoint-probe')).toBeVisible()
  await expect(page.getByTestId('doc-runner-readme-genet-yaml-check')).toHaveCount(0)

  await page.getByTestId('doc-runner-readme-genet-deploy').click()
  await expect(page).toHaveURL(/\/docs\/runners\/genet-deploy$/)
  const doc = page.getByTestId('runner-readme')
  await expect(doc).toBeVisible()
  const markdown = page.getByTestId('runner-readme-markdown')
  await expect(markdown.getByRole('heading', { name: 'genet-deploy', level: 1 })).toBeVisible()
  await expect(markdown.getByRole('heading', { name: '提交前检查' })).toBeVisible()
  await expect(markdown.locator('ul li').first()).toContainText('service.role')

  // 相对链接：../aisbench-acc/README.md → 站内 Runner README 页（不是坏的本站相对路径）。
  const sibling = markdown.getByRole('link', { name: 'aisbench-acc 的 README' })
  await expect(sibling).toHaveAttribute('href', '/docs/runners/aisbench-acc')
  await sibling.click()
  await expect(page).toHaveURL(/\/docs\/runners\/aisbench-acc$/)
  await expect(page.getByTestId('runner-readme-markdown').locator('pre code')).toContainText(
    '{"dataset":"/data/gsm8k.jsonl","limit":200}',
  )

  // 表格也用 Markdown 组件渲染（不是原始文本）。
  await page.goto('/docs/runners/endpoint-probe')
  const probe = page.getByTestId('runner-readme-markdown')
  await expect(probe.locator('table')).toBeVisible()
  await expect(probe.locator('table')).toContainText('wait_timeout_seconds')
})

test('② Runner 参数与详情抽屉：有 README 给链接并可跳转，没有 README 不渲染链接', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 950 })

  await page.goto('/runners?open=genet-deploy')
  await expect(page.getByTestId('runner-drawer')).toBeVisible()
  const link = page.getByTestId('runner-readme-link')
  await expect(link).toBeVisible()
  await expect(link).toHaveAttribute('href', '/docs/runners/genet-deploy')
  await expect(link).toHaveText('查看 README')
  await link.click()
  await expect(page).toHaveURL(/\/docs\/runners\/genet-deploy$/)
  await expect(page.getByTestId('runner-readme')).toBeVisible()

  await page.goto('/runners?open=genet-yaml-check')
  await expect(page.getByTestId('runner-drawer')).toBeVisible()
  await expect(page.getByTestId('runner-readme-link')).toHaveCount(0)
})

test('③ 没有 README 的 Runner：直接访问 README 页不渲染正文', async ({ page }) => {
  await page.goto('/docs/runners/genet-yaml-check')
  await expect(page.getByTestId('runner-readme-empty')).toBeVisible()
  await expect(page.getByTestId('runner-readme')).toHaveCount(0)
  await expect(page.getByTestId('runner-readme-markdown')).toHaveCount(0)
})

test('④ 390px 下 README 渲染页不横向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/docs/runners/endpoint-probe')
  await expect(page.getByTestId('runner-readme-markdown')).toBeVisible()
  const m = await page.evaluate(() => ({
    scrollWidth: document.scrollingElement?.scrollWidth ?? 0,
    innerWidth: window.innerWidth,
  }))
  expect(m.scrollWidth).toBeLessThanOrEqual(m.innerWidth + 1)
})
