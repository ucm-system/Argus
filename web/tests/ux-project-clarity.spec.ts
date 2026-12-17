import { expect, test } from '@playwright/test'

test.describe.configure({ mode: 'serial' })

test('Runner 目录：可搜索、数量口径一致、角色与策略中文', async ({ page }) => {
  await page.goto('/runners')
  const search = page.getByLabel('搜索 Runner')
  await expect(search).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText(/个可用/)).toBeVisible()
  await search.fill('aisbench-acc')
  await expect(page.locator('tbody tr')).toHaveCount(1)
  await expect(page.locator('tbody')).toContainText('测试')
  await expect(page.locator('tbody')).toContainText('继续后续')
  await expect(page.locator('tbody')).not.toContainText('abort_task')
})

test('提交页：局部输入校验与全量配置校验不再同名，precheck 有解释', async ({ page }) => {
  await page.goto('/submit')
  await expect(page.getByTestId('validate-task')).toHaveText('校验全部配置')
  await expect(page.getByRole('button', { name: '校验输入' }).first()).toBeVisible()
  await page.getByTestId('advanced-section').locator('summary').click()
  await expect(page.getByText('auto 会先确认服务可用，再执行测试；off 会跳过检查并直接测试。')).toBeVisible()
})

test('管理台：导航与执行环境使用统一中文', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'admin'))
  await page.goto('/admin')
  for (const label of ['执行环境', '集群', '共享挂载', '凭据引用', '审计日志']) {
    await expect(page.getByRole('tab', { name: label, exact: true })).toBeVisible()
  }
  await expect(page.getByRole('heading', { name: '执行环境' })).toBeVisible()
  await expect(page.getByRole('button', { name: '新建执行环境' })).toBeVisible()
})

test('集群：平台并发并入集群卡，调度队列不再展示；Volcano 不可用也不出现队列块，排队 Runner 不显示 seq', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/clusters')
  await expect(page.getByTestId('clusters-refresh')).toBeVisible({ timeout: 20_000 })
  await page.evaluate(async () => {
    // 改应用实际使用的 api 门面（避免 Vite HMR 让 mock 模块出现带 ?t= 的第二个实例）。
    const mod = await import('/src/api/index.ts') as unknown as { api: { getQueueStatus: () => Promise<Record<string, unknown>> } }
    const original = mod.api.getQueueStatus.bind(mod.api)
    mod.api.getQueueStatus = async () => {
      const data = await original()
      const slots = data.slots as { active: number; concurrency_max: number; available: number }
      return {
        ...data,
        slots: {
          ...(data.slots as Record<string, unknown>),
          concurrency_max: 30,
          available: Math.max(0, 30 - slots.active),
        },
        volcano: { available: false, detail: 'crd_missing', queues: [] },
      }
    }
  })
  await page.getByTestId('clusters-refresh').click()
  // 集群卡内出现「平台并发」子区，且用的是刷新后的 queue-status（并发上限 30）
  const cluster = page.getByTestId('cluster-panel')
  const concurrency = cluster.getByTestId('platform-concurrency')
  await expect(concurrency).toBeVisible({ timeout: 20_000 })
  await expect(concurrency).toContainText('平台并发')
  await expect(concurrency.getByText('30', { exact: true })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('queue-verdict')).toBeVisible()
  // 排队 Runner 也并在同一张集群卡里（不是独立卡片）
  await expect(cluster.getByTestId('waiting-runners')).toBeVisible()
  await expect(cluster.getByRole('heading', { name: '集群', level: 2 })).toBeVisible()
  // 旧的独立「平台并发名额」卡与「调度队列（Volcano）」卡不再出现；Volcano 不可用也不显示队列块
  await expect(page.getByRole('heading', { name: '平台并发名额' })).toHaveCount(0)
  await expect(page.getByText('调度队列（Volcano）')).toHaveCount(0)
  await expect(page.getByText('集群未安装或未启用 Volcano，无法查看调度队列。')).toHaveCount(0)
  await expect(page.locator('main')).not.toContainText('Volcano 快照不可用')
  await expect(page.locator('main')).not.toContainText(/seq \d+/)
})

test('文档与 API：新结果路径可见，旧 Attempt 只作为历史兼容', async ({ page }) => {
  await page.goto('/docs')
  await expect(page.locator('main')).toContainText('GET /tasks/{id}/attempts/{n}/runners/{seq}/logs')
  await expect(page.locator('main')).toContainText('新集成请使用任务中的 Runner 日志接口')
  await page.getByTestId('doc-toc-results').click()
  await expect(page.getByRole('heading', { name: '查看结果与日志' })).toBeVisible()
  await expect(page.locator('main')).toContainText('result/<Runner 名-短哈希>/result.*')
  await expect(page.locator('main')).toContainText('新 Task')
  await expect(page.locator('main')).not.toContainText('没有发布 `argus` CLI')

  await page.goto('/api')
  await expect(page.getByText('历史记录接口（attempts）')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText(/路径含 attempts 的接口只用于查看旧记录/)).toBeVisible()
})

test('Task 列表成功率有统计说明；集群概览资源池降级原因不重复，且只剩节点与服务两块', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByText('终态成功率')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('成功 / 已结束 Task（含取消）')).toBeVisible()
  await expect(page.getByText('终态成功率').locator('xpath=ancestor::a')).toHaveAttribute(
    'href',
    '/?status=succeeded,failed,service_unavailable,canceled',
  )
  await page.goto('/clusters')
  await expect(page.getByTestId('pool-nodes')).toBeVisible({ timeout: 20_000 })
  await page.evaluate(async () => {
    const mod = await import('/src/api/index.ts') as unknown as { api: { getPool: () => Promise<Record<string, unknown>> } }
    const original = mod.api.getPool.bind(mod.api)
    mod.api.getPool = async () => {
      const data = await original() as Record<string, unknown> & { sources: Record<string, Record<string, unknown>> }
      return { ...data, sources: { ...data.sources, genet: { ...data.sources.genet, available: false, detail: 'unreachable' } } }
    }
  })
  await page.getByTestId('clusters-refresh').click()
  await expect(page.getByTestId('pool-degraded')).toContainText('Genet 不可达', { timeout: 20_000 })
  await expect(page.getByTestId('pool-sources')).not.toContainText('不可达')
  await expect(page.getByTestId('pool-degraded')).toHaveCount(1)
  // 原因只在降级横幅里出现一次；来源状态行只写「不可用」，不再重复原因
  const panelText = await page.getByTestId('pool-panel').innerText()
  expect(panelText.split('Genet 不可达').length - 1).toBe(1)
  expect(panelText).toContain('集群数据仍可用')
  // 降级只影响 Genet 相关的服务清单；K8s 节点卡照常存在
  await expect(page.getByTestId('pool-services')).toContainText('服务列表来自 Genet，暂不可用')
  await expect(page.getByTestId('pool-services')).not.toContainText('当前无服务')
  await expect(page.getByTestId('pool-nodes-k8s-down')).toHaveCount(0)
  await expect(page.locator('[data-testid="pool-node-grid"] > button[data-testid^="pool-node-card-"]')).toHaveCount(11)
  // 没有 hero / 设备 / 队列 / 独立阻塞块
  for (const id of ['pool-overview', 'pool-devices', 'pool-queue', 'pool-watermark', 'pool-blocked']) {
    await expect(page.getByTestId(id)).toHaveCount(0)
  }
})
