import { expect, test, type Page } from '@playwright/test'

/**
 * 失败兜底的回归（对应 `fix/failure-resilience`）：
 *  1. 渲染抛错 / lazy chunk 加载失败 → 错误边界，**不是白屏**；
 *  2. 首次加载失败 → 给错误条，**不谎报空态**（「还没有登记集群」）；
 *  3. 刷新失败 → **保留上一份数据**（概览 KPI 不退回 0 / —）。
 *
 * 全部跑 mock（`VITE_USE_MOCK` 默认 1，见 playwright.config.ts）。
 * 第 2/3 条靠覆盖 `mockApi` 的方法制造失败：必须先让 app 启动（模块已加载），
 * 再**客户端导航**过去——`page.goto` 会整页重载，模块实例连同补丁一起没了。
 */

test.describe.configure({ mode: 'serial' })

/** 覆盖 mockApi 的某个方法，让它抛错（模拟一次失败的请求） */
async function failMock(page: Page, method: 'listClusters' | 'getDashboardStats'): Promise<void> {
  await page.evaluate(async (name) => {
    const mod = (await import('/src/api/mock.ts')) as unknown as {
      mockApi: Record<string, () => Promise<unknown>>
    }
    mod.mockApi[name] = async () => {
      throw new Error('模拟请求失败')
    }
  }, method)
}

test('① lazy chunk 加载失败：出错误边界而不是白屏', async ({ page }) => {
  // 发版后哈希失效 / CDN 抖动 / 离线都会走到这里：动态 import 被拒
  await page.route('**/src/pages/ClustersPage.tsx*', (route) => route.abort())
  await page.goto('/clusters')

  await expect(page.getByTestId('render-error-boundary')).toBeVisible()
  await expect(page.getByRole('button', { name: '重新加载页面' })).toBeVisible()
  // 外壳不连坐：侧栏仍然在，用户还能点去别的页
  await expect(page.locator('[data-slot="sidebar"]')).toBeVisible()
})

test('② 集群页首次加载失败：给错误条，不谎报「还没有登记集群」', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/')
  await expect(page.getByTestId('overview-refresh')).toBeVisible()

  await failMock(page, 'listClusters')
  await page.getByRole('link', { name: '集群与队列' }).click()

  await expect(page.locator('main [role="alert"]').first()).toBeVisible()
  await expect(page.getByText('还没有登记集群')).toHaveCount(0)
})

test('③ 概览刷新失败：保留上一份 KPI，不退回 0 / —', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/')
  const kpis = page.locator('section[aria-label="概览指标"]')
  await expect(kpis).toBeVisible()
  // 必须等真实数字到位再打补丁：骨架屏阶段文本里没有「—」，断言会假通过，
  // 补丁就会抢在首次加载之前生效，变成「首次加载失败」而不是「刷新失败」
  await expect(kpis).toContainText(/\d/)
  await expect(kpis).not.toContainText('—')
  const before = await kpis.innerText()

  await failMock(page, 'getDashboardStats')
  await page.getByTestId('overview-refresh').click()

  // 错误条出现，但 KPI 仍是刷新前那份数据
  await expect(page.locator('main [role="alert"]').first()).toBeVisible()
  await expect(kpis).not.toContainText('—')
  expect(await kpis.innerText()).toBe(before)
})
