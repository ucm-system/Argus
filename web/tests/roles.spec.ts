import { expect, test } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 角色可见性矩阵（design/views/07-api.md §2.3 + 用户裁决）：
 *
 * | 导航项 | viewer | operator | admin |
 * |---|---|---|---|
 * | 概览（含全量 Task 表）/ 提交运行（按钮置灰） | ✅ | ✅ | ✅ |
 * | Tester 目录 | ✅ | ✅ | ✅ |
 * | 集群与队列（只读水位与原因） | ✅（设计：viewer 可读） | ✅ | ✅ |
 * | 管理台（Profile/Cluster/Secret/审计） | — | — | ✅ |
 */

const OUT_DIR = join(process.cwd(), '.data', 'layout')

test.describe.configure({ mode: 'serial' })

async function navLabels(page: import('@playwright/test').Page): Promise<string[]> {
  const nav = page.locator('nav[aria-label="主导航"]')
  await expect(nav).toBeVisible()
  return nav.locator('a').allInnerTexts()
}

test('viewer：能看到 Task 列表与集群概览，看不到管理台', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'viewer'))
  await page.goto('/')
  await expect(page.getByText('全部 Task')).toBeVisible()

  const labels = (await navLabels(page)).map((text) => text.trim())
  // Task 列表与集群概览拆成两个页面
  expect(labels).not.toContain('运行列表')
  expect(labels).toContain('Task 列表')
  expect(labels).toContain('集群概览')
  // 集群概览在 Task 分组里紧跟 Task 列表，不属于能力目录
  expect(labels.indexOf('Task 列表')).toBeLessThan(labels.indexOf('集群概览'))
  expect(labels.indexOf('集群概览')).toBeLessThan(labels.indexOf('提交 Task'))
  expect(labels.indexOf('集群概览')).toBeLessThan(labels.indexOf('Runner 目录'))
  // D-89：部署 YAML 库对 viewer 可读（写按钮置灰）
  expect(labels).toContain('部署 YAML 库')
  expect(labels).not.toContain('管理台')

  // 集群概览对 viewer 是**正常视图**（不是无权限页），且只读
  await page.goto('/clusters')
  await expect(page.getByTestId('pool-panel')).toBeVisible()
  await expect(page.getByTestId('platform-concurrency')).toBeVisible()
  await expect(page.getByText('无权限：集群与队列仅 operator 及以上可见')).toHaveCount(0)

  // 直接访问 /admin：留在原地显示无权限
  await page.goto('/admin')
  await expect(page.getByText('无权限：本页仅 admin 可见')).toBeVisible()
  await expect(page).toHaveURL(/\/admin$/)
})

test('operator：能看集群队列，仍看不到管理台', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/')
  await expect(page.getByText('全部 Task')).toBeVisible()

  const labels = (await navLabels(page)).map((text) => text.trim())
  expect(labels).toContain('集群概览')
  expect(labels).not.toContain('管理台')

  await page.goto('/clusters')
  await expect(page.getByTestId('pool-panel')).toBeVisible()
  await expect(page.getByTestId('platform-concurrency')).toBeVisible()
  await page.goto('/admin')
  await expect(page.getByText('无权限：本页仅 admin 可见')).toBeVisible()
})

test('admin：能看到管理台', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'admin'))
  mkdirSync(OUT_DIR, { recursive: true })
  await page.goto('/')
  await expect(page.getByText('全部 Task')).toBeVisible()

  const labels = (await navLabels(page)).map((text) => text.trim())
  expect(labels).toContain('集群概览')
  expect(labels).toContain('管理台')

  await page.getByRole('link', { name: '管理台' }).click()
  await expect(page.getByRole('heading', { name: '执行环境' })).toBeVisible()
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(OUT_DIR, '07-nav-admin.png'), fullPage: false })
})
