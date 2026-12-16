import { expect, test, type Page } from '@playwright/test'

/**
 * #362：deploy / clean 系统步骤的结果页 = 人读部署摘要（不再只有「系统步骤没有测试结果」）。
 * #366（TaskWorkspace 内）：结论句不再拼出 `。；`，术语换成面向结果的表达，原始错误码折叠进诊断。
 *
 * 全部跑 mock（Vite dev 默认 VITE_USE_MOCK=1），种子任务见 src/api/mock.ts：
 *  - 0006 成功 + 4 Pod；0010 部署阻塞超时（带 #360 可选 message/next_action）；
 *  - 0011 部署失败且只有内部英文；0012 测试通过但 clean 失败；0013 mock-deploy 就绪、pod_count=0。
 */

async function openTask(page: Page, taskId: string, runnerSeq?: number): Promise<void> {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.setViewportSize({ width: 1440, height: 1100 })
  await page.goto(`/tasks/${taskId}`)
  await expect(page.getByTestId('task-result-panel')).toBeVisible({ timeout: 20_000 })
  if (runnerSeq != null) await page.getByTestId(`runner-nav-${runnerSeq}`).click()
  const resultTab = page.getByRole('tab', { name: '结果', exact: true })
  if ((await resultTab.getAttribute('aria-selected')) !== 'true') await resultTab.click()
  await expect(page.getByTestId('deploy-summary')).toBeVisible({ timeout: 20_000 })
}

test.describe.configure({ mode: 'serial' })

test('部署成功：摘要扫清状态 / release / endpoint / 模型 / 耗时 / 等待 / Pod 表，并可直达部署日志', async ({ page }) => {
  await openTask(page, 't-20261105-0006', 1)

  const summary = page.getByTestId('deploy-summary')
  await expect(summary).toHaveAttribute('data-role', 'deploy')
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('部署完成，服务地址已生成')
  await expect(page.getByTestId('deploy-summary-message')).toHaveCount(0)
  await expect(page.getByTestId('deploy-summary-next')).toHaveCount(0)
  await expect(summary).not.toContainText('exports.env')
  await expect(summary).not.toContainText('已传给后续步骤')
  await expect(page.getByTestId('deploy-summary-status')).toContainText('就绪')
  await expect(page.getByTestId('deploy-summary-release')).toHaveText('arg-mock0001')
  await expect(page.getByTestId('deploy-summary-endpoint')).toContainText('http://10.0.1.20:8000/v1')
  await expect(page.getByTestId('deploy-summary-model-name')).toHaveText('Qwen3-32B')
  await expect(page.getByTestId('deploy-summary-model-path')).toHaveText('/models/Qwen3-32B')
  await expect(page.getByTestId('deploy-summary-duration')).toHaveText('1m 02s')
  await expect(page.getByTestId('deploy-summary-waited')).toHaveText('4m 00s')

  await expect(page.getByTestId('deploy-summary-pods')).toContainText('4/4 个已就绪')
  const rows = page.getByTestId('deploy-summary-pod-row')
  await expect(rows).toHaveCount(4)
  await expect(rows.filter({ hasText: 'decode-0' })).toContainText('已就绪')
  await expect(rows.filter({ hasText: 'decode-0' })).toContainText('1 次')
  // 旧死胡同不能再出现
  await expect(page.getByText('系统步骤没有测试结果')).toHaveCount(0)

  await page.getByTestId('deploy-summary-view-logs').click()
  await expect(page.getByRole('tab', { name: '日志', exact: true })).toHaveAttribute('aria-selected', 'true')
})

test('部署被阻塞 / 超时：优先展示可读 message 与 next_action，错误码原文只进折叠诊断', async ({ page }) => {
  await openTask(page, 't-20261105-0010')

  await expect(page.getByTestId('deploy-summary-title')).toHaveText('部署等待超时，服务未就绪')
  await expect(page.getByTestId('deploy-summary-message')).toHaveText(
    '部署在时限内仍未就绪：集群没有足够的 NPU 资源创建服务 Pod。',
  )
  await expect(page.getByTestId('deploy-summary-next')).toContainText(
    '确认 NPU 资源释放后重新提交，或调低服务 Pod 的资源规格。',
  )
  await expect(page.getByTestId('deploy-summary-status')).toContainText('被阻塞')
  await expect(page.getByTestId('deploy-summary-release')).toHaveText('arg-mock0001')
  await expect(page.getByTestId('deploy-summary-endpoint')).toHaveText('—')
  await expect(page.getByTestId('deploy-summary-waited')).toHaveText('30m 00s')

  const diag = page.getByTestId('deploy-summary-diagnostics')
  const code = diag.locator('dd', { hasText: 'DEPLOY_BLOCKED' }).first()
  await expect(code).not.toBeVisible()
  await diag.locator('summary').click()
  await expect(code).toBeVisible()
  await expect(diag).toContainText('timeout')
})

test('部署失败（旧后端，只有英文 reason）：中文归类主文案 + 英文原文折叠进诊断', async ({ page }) => {
  await openTask(page, 't-20261105-0011')

  await expect(page.getByTestId('deploy-summary-title')).toHaveText('服务部署失败')
  await expect(page.getByTestId('deploy-summary-message')).toContainText('部署请求失败，服务未创建')
  await expect(page.getByTestId('deploy-summary-next')).toContainText('查看部署日志，修正部署配置或环境')
  await expect(page.getByTestId('deploy-summary-status')).toContainText('被阻塞')

  const raw = page.getByTestId('deploy-summary').getByText(/not visible \(HTTP 500\)/).first()
  await expect(raw).not.toBeVisible()
  const diag = page.getByTestId('deploy-summary-diagnostics')
  const code = diag.locator('dd', { hasText: 'DEPLOY_FAILED' }).first()
  await expect(code).not.toBeVisible()
  await diag.locator('summary').click()
  await expect(code).toBeVisible()
  await expect(diag).toContainText('genet_call_failed')
  await expect(raw).toBeVisible()
})

test('clean 失败：结果页说清清理失败与残留风险，顶层结论同样点明，错误原文折叠', async ({ page }) => {
  await openTask(page, 't-20261105-0012')

  await expect(page.getByTestId('deploy-summary')).toHaveAttribute('data-role', 'clean')
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('服务清理失败')
  await expect(page.getByTestId('deploy-summary-message')).toContainText('清理未通过校验')
  await expect(page.getByTestId('deploy-summary-next')).toContainText('重新提交任务或联系平台管理员继续清理')
  await expect(page.getByTestId('deploy-summary-status')).toContainText('清理失败')

  const verdict = page.getByTestId('task-result-verdict')
  await expect(verdict).toContainText('服务清理失败，部署资源可能仍有残留')
  await expect(verdict).toContainText('测试结果和日志仍然保留')
  await expect(verdict).not.toContainText('。；')

  const diag = page.getByTestId('deploy-summary-diagnostics')
  const raw = diag.locator('dd', { hasText: 'still visible' }).first()
  await expect(raw).not.toBeVisible()
  await diag.locator('summary').click()
  await expect(raw).toBeVisible()
})

test('mock-deploy 就绪但 pod_count=0：空 Pod 区明确“不创建集群 Pod”，不伪装成还在排队', async ({ page }) => {
  await openTask(page, 't-20261105-0013', 1)

  await expect(page.getByTestId('deploy-summary-title')).toHaveText('部署完成，服务地址已生成')
  await expect(page.getByTestId('deploy-summary-status')).toContainText('就绪')
  await expect(page.getByTestId('deploy-summary-model-name')).toHaveText('mock-llm')
  await expect(page.getByTestId('deploy-summary-model-path')).toHaveText('—')
  await expect(page.getByTestId('deploy-summary-pods-empty')).toHaveText('本次部署不创建集群 Pod，无需查看 Pod 状态。')
  await expect(page.getByTestId('deploy-summary-pod-row')).toHaveCount(0)
  await expect(page.getByTestId('deploy-summary-pods')).not.toContainText('排队')
})

test('TaskWorkspace 文案：无 `。；`、步骤/诊断用结果导向中文，原始错误码仍可折叠查看', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.setViewportSize({ width: 1440, height: 1100 })
  await page.goto('/tasks/t-20261105-0003')

  const verdict = page.getByTestId('task-result-verdict')
  await expect(verdict).toBeVisible({ timeout: 20_000 })
  await expect(verdict).toContainText('后续 1 个步骤未运行')
  await expect(verdict).not.toContainText('。；')
  await expect(verdict).not.toContainText('执行项')
  await expect(verdict).not.toContainText('原始诊断信息')
  await expect(verdict.locator('summary', { hasText: '查看诊断信息' })).toBeVisible()

  const bodyText = await page.locator('body').innerText()
  expect(bodyText).not.toContain('。；')
  expect(bodyText).not.toContain('原始诊断信息')
  expect(bodyText).not.toContain('系统步骤')

  const panel = page.getByTestId('task-result-panel')
  await expect(panel.getByRole('heading', { name: '步骤', exact: true })).toBeVisible()
  await expect(panel).toContainText('服务部署与清理')
  await expect(page.getByLabel('筛选步骤')).toBeVisible()

  await verdict.locator('summary', { hasText: '查看诊断信息' }).click()
  await expect(verdict).toContainText('RUNNER_NONZERO_EXIT')
})
