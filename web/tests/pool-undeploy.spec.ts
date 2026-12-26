import { expect, test } from '@playwright/test'

/**
 * 集群概览 · 管理员「取消部署」入口：
 * - 仅 admin 在 Argus 创建的服务详情抽屉底部可见（owned_by=argus 且有 task_id）；
 * - 确认后调用 POST /tasks/{task_id}/clean（force=true）重放 clean，服务从列表消失；
 * - viewer / operator 与外部服务不显示入口。
 */

test.describe.configure({ mode: 'serial' })

async function openServiceDrawer(page: import('@playwright/test').Page, name: string) {
  await expect(page.getByTestId('pool-panel')).toBeVisible()
  const row = page
    .getByTestId('pool-service-row')
    .filter({ hasText: name })
    .filter({ hasNotText: `${name}-` })
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: `查看服务 ${name} 详情` }).click()
  await expect(page.getByTestId('pool-drawer')).toBeVisible()
}

test('admin：服务详情抽屉底部可取消部署，确认后服务从列表消失', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'admin'))
  await page.goto('/clusters')
  await openServiceDrawer(page, 'deepseek-c')

  const cancel = page.getByTestId('service-cancel-deploy')
  await expect(cancel).toBeVisible()
  await cancel.click()

  const dialog = page.getByRole('dialog', { name: '取消部署 deepseek-c？' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('t-20261105-0006')
  await dialog.getByTestId('confirm-cancel-deploy').click()

  await expect(page.locator('[data-sonner-toaster]')).toContainText('已提交取消部署请求')
  await expect(page.getByTestId('pool-drawer')).toHaveCount(0)
  await expect(
    page
      .getByTestId('pool-service-row')
      .filter({ hasText: 'deepseek-c' })
      .filter({ hasNotText: 'deepseek-c-' }),
  ).toHaveCount(0)
})

test('admin：外部服务不显示取消部署入口', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'admin'))
  await page.goto('/clusters')
  await openServiceDrawer(page, 'qwen3-32b-abc12')
  await expect(page.getByTestId('service-cancel-deploy')).toHaveCount(0)
})

for (const role of ['viewer', 'operator'] as const) {
  test(`${role}：服务详情抽屉不显示取消部署入口`, async ({ page }) => {
    await page.addInitScript((value) => window.localStorage.setItem('argus:mock-role', value), role)
    await page.goto('/clusters')
    await openServiceDrawer(page, 'deepseek-c')
    await expect(page.getByTestId('service-cancel-deploy')).toHaveCount(0)
  })
}
