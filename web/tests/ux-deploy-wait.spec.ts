import { expect, test, type Locator, type Page } from '@playwright/test'

/**
 * #373：Genet 排队等待阶段的任务页 / 部署摘要 / 执行信息 / Runner 日志横幅。
 *
 * 全部跑 mock（VITE_USE_MOCK=1）；等待阶段由 deploy-state 的 phase / queue 水位（以及新
 * 可选的任务队列字段：name / pool_type / status / position / waiting_seconds / total_queued /
 * block_reason / conditions）与 pods[].node / ready 推导。
 * 纪律：没有的字段不编造（位次缺失不显示「第 N 位」），原文照实展示，不猜「资源不足」。
 */

const QUEUED_RUN = 't-20261105-0005'

async function openTask(page: Page, taskId: string): Promise<void> {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.setViewportSize({ width: 1440, height: 1100 })
  await page.goto(`/tasks/${taskId}`)
  await expect(page.getByTestId('task-result-panel')).toBeVisible({ timeout: 20_000 })
}

async function mockDeploy(page: Page, deploy: Record<string, unknown>, pods: Array<Record<string, unknown>>): Promise<void> {
  await page.evaluate(async ({ deploy, pods }) => {
    const mod = (await import('/src/api/mock.ts')) as unknown as { mockApi: Record<string, (...args: any[]) => Promise<unknown>> }
    mod.mockApi.getTaskDeploy = async (taskId: string) => ({ task_id: taskId, deploy, pods })
  }, { deploy, pods })
}

async function mockEmptyPodLogs(page: Page, podName: string): Promise<void> {
  if (!podName) return
  await page.evaluate(async (name) => {
    const mod = (await import('/src/api/mock.ts')) as unknown as { mockApi: Record<string, (...args: any[]) => Promise<unknown>> }
    mod.mockApi.getTaskDeployLogs = async (taskId: string) => ({
      task_id: taskId,
      pods: [{ name, ready: false, restarts: 0, containers: [{ name: '', size_bytes: 0 }] }],
      entries: [],
      gaps: [],
      window: 'full',
      truncated: false,
      next_offset: 0,
      message: 'Pod 日志文件尚未写入磁盘（尚未解析到部署，或容器还没有输出），写入后自动显示',
    })
  }, podName)
}

async function expectQueueCounts(card: Locator, pending: string, inqueue: string, running: string): Promise<void> {
  await expect(card.getByTestId('deploy-wait-queue-pending').locator('dd')).toHaveText(pending)
  await expect(card.getByTestId('deploy-wait-queue-inqueue').locator('dd')).toHaveText(inqueue)
  await expect(card.getByTestId('deploy-wait-queue-running').locator('dd')).toHaveText(running)
}

async function expectCurrentStep(card: Locator, step: string): Promise<void> {
  const current = card.getByTestId('deploy-wait-steps').locator(`[data-step="${step}"]`)
  await expect(current).toHaveAttribute('data-state', 'current')
  await expect(current).toHaveAttribute('aria-current', 'step')
  await expect(card.getByTestId('deploy-wait-steps').locator('[data-state="current"]')).toHaveCount(1)
}

async function openResultTab(page: Page): Promise<void> {
  await page.getByTestId('runner-nav-1').click()
  await page.getByRole('tab', { name: '结果', exact: true }).click()
  await expect(page.getByTestId('deploy-summary')).toBeVisible({ timeout: 20_000 })
}

test.describe.configure({ mode: 'serial' })

test('旧后端待入队：任务页 / 摘要 / 执行信息 / 日志横幅都显示待入队、水位与已等待；任务队列状态明确暂未获取', async ({ page }) => {
  await openTask(page, QUEUED_RUN)

  const verdict = page.getByTestId('task-result-verdict')
  const card = verdict.getByTestId('task-deploy-wait')
  await expect(card).toHaveAttribute('data-stage', 'pending')
  await expect(card).toHaveAttribute('data-status', 'waiting')
  await expect(card.getByTestId('deploy-wait-title')).toHaveText('部署等待入队，尚未进入调度队列')
  await expect(card.getByTestId('deploy-wait-status')).toHaveText('待入队')
  await expect(card.getByTestId('deploy-wait-waited')).toHaveText('18m 00s')
  await expect(card.getByTestId('deploy-wait-updated')).toContainText('更新于')
  await expect(card.getByTestId('deploy-wait-updated')).toContainText('每 5 秒自动刷新')
  await expectCurrentStep(card, 'pending')
  await expect(card.getByTestId('deploy-wait-current-stage')).toHaveText('当前阶段：待入队')
  await expectQueueCounts(card, '6', '6', '0')
  await expect(card.getByTestId('deploy-wait-queue-state')).toHaveText('排队状态：尚未入队')
  await expect(card.getByTestId('deploy-wait-queue-phase')).toContainText('待入队')
  // 旧后端没有任务级 queue.status：不能在主区冒充有值，水位仍保留并说明来源不足。
  await expect(card.getByTestId('deploy-wait-queue-status').locator('dd')).toHaveText('暂未获取')
  await expect(card.getByTestId('deploy-wait-queue-name').locator('dd')).toHaveText('暂未获取')
  await expect(card.getByTestId('deploy-wait-queue-position').locator('dd')).toHaveText('暂未获取')
  await expect(card.getByTestId('deploy-wait-queue-source-note')).toContainText('当前快照只有队列水位')
  await expect(card.getByTestId('deploy-wait-reason-unknown')).toHaveText('暂未拿到调度原因，继续自动刷新。')

  // 队列阶段原文只在折叠诊断里，不作为主文案；队列名 / 位次缺失不编造。
  const diag = verdict.getByTestId('task-deploy-diagnostics')
  const rawQueue = diag.locator('dd', { hasText: 'Pending' }).first()
  await expect(rawQueue).not.toBeVisible()
  await diag.locator('summary').click()
  await expect(rawQueue).toBeVisible()
  await expect(diag).toContainText('队列名称')
  await expect(diag).toContainText('队列位次')
  await expect(diag).toContainText('部署快照（deploy-state）')
  await expect(verdict).not.toContainText(/第\s*\d+\s*位/)

  // 部署摘要：同一个等待卡（full），标题沿用原摘要 data-testid。
  await openResultTab(page)
  const summaryCard = page.getByTestId('deploy-summary-wait')
  await expect(summaryCard).toBeVisible()
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('部署等待入队，尚未进入调度队列')
  await expect(summaryCard.getByTestId('deploy-wait-status')).toHaveText('待入队')
  await expect(summaryCard.getByTestId('deploy-wait-waited')).toHaveText('18m 00s')
  await expectQueueCounts(summaryCard, '6', '6', '0')
  await expect(summaryCard.getByTestId('deploy-wait-reason-unknown')).toBeVisible()
  await expect(page.getByTestId('deploy-summary-next')).toContainText('无需重复提交')
  await expect(summaryCard.getByTestId('deploy-wait-queue-status').locator('dd')).toHaveText('暂未获取')

  // Runner 日志页的等待横幅是同一个紧凑卡（默认 Runner 日志来源）。
  await page.getByRole('tab', { name: '日志', exact: true }).click()
  const logCard = page.getByTestId('deploy-log-wait-banner')
  await expect(logCard).toBeVisible()
  await expect(logCard.getByTestId('deploy-wait-title')).toHaveText('部署等待入队，尚未进入调度队列')
  await expectQueueCounts(logCard, '6', '6', '0')
  await expect(logCard.getByTestId('deploy-wait-waited')).toHaveText('18m 00s')

  await page.getByTestId('deploy-log-source').getByRole('button', { name: '服务 Pod 日志' }).click()
  await expect(page.getByTestId('deploy-log-empty')).toContainText('部署等待入队，尚未进入调度队列')
  await expect(page.getByTestId('deploy-log-empty')).toContainText('队列水位：待入队 6 · 排队中 6 · 运行中 0')
  await expect(page.getByTestId('deploy-log-empty')).not.toContainText('尚未解析到部署')

  await page.getByRole('tab', { name: '执行信息' }).click()
  const infoCard = page.getByTestId('deploy-info-wait')
  await expect(infoCard.getByTestId('deploy-wait-title')).toHaveText('部署等待入队，尚未进入调度队列')
  await expect(infoCard.getByTestId('deploy-wait-status')).toHaveText('待入队')
  await expectQueueCounts(infoCard, '6', '6', '0')
  // 旧后端占位符：任务队列状态没有真实值时不显示「第 N 位」。
  await expect(infoCard.getByTestId('deploy-wait-queue-position').locator('dd')).toHaveText('暂未获取')
  await expect(page.getByTestId('deploy-pods')).toContainText('当前快照暂无 Pod')
})

test('Pod 未调度 + 英文原因：主区原样展示调度器原文，不猜中文原因，Pod 说尚未调度', async ({ page }) => {
  await openTask(page, QUEUED_RUN)
  const reason = 'PodGroup Pending: 0/1 pods are ready, insufficient resources'
  await mockDeploy(page, {
    phase: 'queued',
    waited_seconds: 500,
    reason,
    queue: { phase: 'Pending', pending: 3, inqueue: 1, running: 2, position: null },
    pod_count: 1,
  }, [{ name: 'genet-wait-0', role: 'main', node: '', ready: false, restarts: 0 }])
  await mockEmptyPodLogs(page, 'genet-wait-0')

  const verdict = page.getByTestId('task-result-verdict')
  const card = verdict.getByTestId('task-deploy-wait')
  await expect(card.getByTestId('deploy-wait-title')).toHaveText('Pod 已创建，等待进入队列', { timeout: 15_000 })
  await expect(card.getByTestId('deploy-wait-status')).toHaveText('待入队')
  await expect(card.getByTestId('deploy-wait-waited')).toHaveText('8m 20s')
  await expectQueueCounts(card, '3', '1', '2')
  await expect(card.getByTestId('deploy-wait-pod-row')).toContainText('尚未调度')
  // 原文（即使是英文）在主区可见，等宽中性样式，标题说明未翻译；不翻成「资源不足」。
  await expect(card.getByTestId('deploy-wait-reason-raw')).toBeVisible()
  await expect(card.getByTestId('deploy-wait-reason-raw')).toHaveText(reason)
  await expect(card.getByText('调度器原文（未翻译）', { exact: true })).toBeVisible()
  await expect(card).not.toContainText('资源不足')
  await expect(card.getByTestId('deploy-wait-reason-readable')).toHaveCount(0)
  await expect(card.getByTestId('deploy-wait-pod-summary')).toContainText('尚未调度 1')
  await expect(card.getByTestId('deploy-wait-pod-row')).toContainText('genet-wait-0')
  await expect(card.getByTestId('deploy-wait-pod-row')).toContainText('尚未调度')
  await expectCurrentStep(card, 'pending')

  // 诊断区仍保留 raw 字段（展开可见）。
  const diag = verdict.getByTestId('task-deploy-diagnostics')
  const rawDiag = diag.locator('dd', { hasText: 'PodGroup Pending' }).first()
  await expect(rawDiag).not.toBeVisible()
  await diag.locator('summary').click()
  await expect(rawDiag).toBeVisible()

  await openResultTab(page)
  const summaryCard = page.getByTestId('deploy-summary-wait')
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('Pod 已创建，等待进入队列')
  await expect(summaryCard.getByTestId('deploy-wait-reason-raw')).toHaveText(reason)
  await expect(summaryCard.getByTestId('deploy-wait-pod-summary')).toHaveCount(0)
  const podRow = page.getByTestId('deploy-summary-pod-row')
  await expect(podRow).toContainText('genet-wait-0')
  await expect(podRow).toContainText('尚未调度')

  await page.getByRole('tab', { name: '日志', exact: true }).click()
  await expect(page.getByTestId('deploy-log-wait-banner').getByTestId('deploy-wait-reason-raw')).toHaveText(reason)
  await page.getByTestId('deploy-log-source').getByRole('button', { name: '服务 Pod 日志' }).click()
  const empty = page.getByTestId('deploy-log-empty-entries')
  await expect(empty).toContainText('Pod 尚未被调度，暂无容器日志')
  await expect(empty).toContainText('等待集群为它分配节点')
  await expect(page.getByTestId('deploy-log-scroller').getByText('尚未解析到部署').first()).not.toBeVisible()

  await page.getByRole('tab', { name: '执行信息' }).click()
  const infoCard = page.getByTestId('deploy-info-wait')
  await expect(infoCard.getByTestId('deploy-wait-title')).toHaveText('Pod 已创建，等待进入队列', { timeout: 15_000 })
  await expect(infoCard.getByTestId('deploy-wait-reason-raw')).toHaveText(reason)
  await expect(page.getByTestId('deploy-pods')).toContainText('genet-wait-0')
  await expect(page.getByTestId('deploy-pods')).toContainText('尚未调度')
})

test('Pod 已调度但尚未就绪：启动中、节点已分配，不说尚未调度', async ({ page }) => {
  await openTask(page, QUEUED_RUN)
  await mockDeploy(page, {
    phase: 'deploying',
    waited_seconds: 240,
    reason: 'release deployed but endpoint is still pending',
    queue: null,
    pod_count: 1,
  }, [{ name: 'genet-start-0', role: 'main', node: 'npu-02', ready: false, restarts: 0 }])
  await mockEmptyPodLogs(page, 'genet-start-0')

  const verdict = page.getByTestId('task-result-verdict')
  const card = verdict.getByTestId('task-deploy-wait')
  await expect(card.getByTestId('deploy-wait-title')).toHaveText('Pod 已调度，服务正在启动', { timeout: 15_000 })
  await expect(card).toHaveAttribute('data-stage', 'starting')
  await expect(card.getByTestId('deploy-wait-status')).toHaveText('启动中')
  await expect(card.getByTestId('deploy-wait-waited')).toHaveText('4m 00s')
  await expect(card.getByTestId('deploy-wait-reason-raw')).toHaveText('release deployed but endpoint is still pending')
  await expect(card.getByTestId('deploy-wait-pod-summary')).toContainText('已调度未就绪 1')
  await expect(card.getByTestId('deploy-wait-pod-summary')).toContainText('尚未调度 0')
  await expect(card.getByTestId('deploy-wait-pod-row')).toContainText('已调度，尚未就绪')
  await expect(card.getByTestId('deploy-wait-pod-row')).toContainText('npu-02')
  await expect(card).not.toContainText('尚未被调度到节点')
  await expectCurrentStep(card, 'starting')
  await expect(card.getByTestId('deploy-wait-queue-empty')).toContainText('队列状态与队列水位暂未获取')
  await expect(card.getByTestId('deploy-wait-queue-counts')).toHaveCount(0)
  // Pod 已有节点：已离开队列，不是"队列状态未知"。
  await expect(card.getByTestId('deploy-wait-queue-state')).toHaveText('排队状态：不在排队阶段')

  await openResultTab(page)
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('Pod 已调度，服务正在启动')
  const summaryCard = page.getByTestId('deploy-summary-wait')
  await expect(summaryCard.getByTestId('deploy-wait-reason-raw')).toHaveText('release deployed but endpoint is still pending')
  const podRow = page.getByTestId('deploy-summary-pod-row')
  await expect(podRow).toContainText('已调度，尚未就绪')
  await expect(podRow).toContainText('npu-02')
  await expect(page.getByTestId('deploy-summary-pods')).not.toContainText('尚未调度')

  await page.getByRole('tab', { name: '日志', exact: true }).click()
  await expect(page.getByTestId('deploy-log-wait-banner').getByTestId('deploy-wait-title')).toHaveText('Pod 已调度，服务正在启动')
  await page.getByTestId('deploy-log-source').getByRole('button', { name: '服务 Pod 日志' }).click()
  const empty = page.getByTestId('deploy-log-empty-entries')
  await expect(empty).toContainText('Pod 已调度，服务正在启动，暂无容器日志')
  await expect(page.getByTestId('deploy-log-scroller').getByText('尚未解析到部署').first()).not.toBeVisible()

  await page.getByRole('tab', { name: '执行信息' }).click()
  const infoCard = page.getByTestId('deploy-info-wait')
  await expect(infoCard.getByTestId('deploy-wait-title')).toHaveText('Pod 已调度，服务正在启动', { timeout: 15_000 })
  await expect(page.getByTestId('deploy-pods')).toContainText('已调度，尚未就绪')
  await expect(page.getByTestId('deploy-pods')).toContainText('npu-02')
})

test('已提交但还没有队列数据：明确暂未获取，不显示 0 冒充水位或编造位次', async ({ page }) => {
  await openTask(page, QUEUED_RUN)
  await mockDeploy(page, { phase: 'queued', waited_seconds: 45, queue: null, pod_count: 0 }, [])

  const verdict = page.getByTestId('task-result-verdict')
  const card = verdict.getByTestId('task-deploy-wait')
  await expect(card.getByTestId('deploy-wait-title')).toHaveText('已提交部署申请，等待 Genet 创建资源', { timeout: 15_000 })
  await expect(card.getByTestId('deploy-wait-status')).toHaveText('等待中')
  await expect(card.getByTestId('deploy-wait-waited')).toHaveText('45s')
  await expectCurrentStep(card, 'submitted')
  await expect(card.getByTestId('deploy-wait-queue-empty')).toContainText('队列状态与队列水位暂未获取')
  await expect(card.getByTestId('deploy-wait-queue-counts')).toHaveCount(0)
  await expect(card.getByTestId('deploy-wait-queue-state')).toHaveText('排队状态：暂未获取')
  await expect(card.getByTestId('deploy-wait-reason-unknown')).toBeVisible()
  await expect(card).not.toContainText('待入队 0')
  await expect(card).not.toContainText(/第\s*\d+\s*位/)

  await openResultTab(page)
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('已提交部署申请，等待 Genet 创建资源')
  await expect(page.getByTestId('deploy-summary-wait').getByTestId('deploy-wait-queue-empty')).toContainText('队列状态与队列水位暂未获取')
  await expect(page.getByTestId('deploy-summary-pods')).toContainText('Pod 尚未创建')

  await page.getByRole('tab', { name: '日志', exact: true }).click()
  await page.getByTestId('deploy-log-source').getByRole('button', { name: '服务 Pod 日志' }).click()
  await expect(page.getByTestId('deploy-log-empty')).toContainText('已提交部署申请，等待 Genet 创建资源')
  await expect(page.getByTestId('deploy-log-empty')).toContainText('已等待 45s')

  await page.getByRole('tab', { name: '执行信息' }).click()
  const infoCard = page.getByTestId('deploy-info-wait')
  await expect(infoCard.getByTestId('deploy-wait-title')).toHaveText('已提交部署申请，等待 Genet 创建资源')
  await expect(infoCard.getByTestId('deploy-wait-queue-empty')).toContainText('队列状态与队列水位暂未获取')
  await expect(page.getByTestId('deploy-pods')).toContainText('当前快照暂无 Pod')
})

test('新任务队列字段：真实队列名 / 独占池 / 排队中 / 第 3 位 / 队列等待 / 总排队，原文与条件进诊断', async ({ page }) => {
  await openTask(page, QUEUED_RUN)
  const blockMessage = '0/8 nodes are available: 8 Insufficient npu.'
  await mockDeploy(page, {
    phase: 'deploying',
    waited_seconds: 321,
    queue: {
      phase: 'Inqueue',
      status: 'queued',
      name: 'exclusive-pool-a',
      pool_type: 'exclusive',
      pending: 4,
      inqueue: 2,
      running: 5,
      position: 3,
      waiting_seconds: 125,
      total_queued: 9,
      pod_group_name: 'pg-exclusive-001',
      observed_at: '2026-11-05T10:00:00Z',
      source: 'genet-queue',
      conditions: [
        { type: 'Unschedulable', status: 'True', reason: 'InsufficientResources', message: blockMessage },
      ],
    },
    pod_count: 0,
  }, [])

  const verdict = page.getByTestId('task-result-verdict')
  const card = verdict.getByTestId('task-deploy-wait')
  await expect(card.getByTestId('deploy-wait-title')).toHaveText('正在队列等待调度', { timeout: 15_000 })
  await expect(card).toHaveAttribute('data-stage', 'inqueue')
  await expect(card).toHaveAttribute('data-status', 'waiting')
  await expect(card.getByTestId('deploy-wait-status')).toHaveText('排队中')
  // 部署已等待（waited_seconds=321s）与任务队列已等待（waiting_seconds=125s）不是同一个数。
  await expect(card.getByTestId('deploy-wait-waited')).toHaveText('5m 21s')
  await expect(card.getByTestId('deploy-wait-queue-waiting').locator('dd')).toHaveText('2m 05s')
  await expect(card.getByTestId('deploy-wait-queue-name').locator('dd')).toHaveText('exclusive-pool-a')
  await expect(card.getByTestId('deploy-wait-queue-pool').locator('dd')).toHaveText('独占池')
  await expect(card.getByTestId('deploy-wait-queue-status').locator('dd')).toHaveText('排队中')
  await expect(card.getByTestId('deploy-wait-queue-position').locator('dd')).toHaveText('第 3 位')
  await expect(card.getByTestId('deploy-wait-queue-total').locator('dd')).toHaveText('9')
  await expect(card.getByTestId('deploy-wait-queue-state')).toHaveText('排队状态：正在排队')
  await expect(card.getByTestId('deploy-wait-queue-phase')).toContainText('排队中')
  await expect(card.getByTestId('deploy-wait-queue-source-note')).toHaveCount(0)
  await expectQueueCounts(card, '4', '2', '5')
  await expectCurrentStep(card, 'inqueue')

  const diag = verdict.getByTestId('task-deploy-diagnostics')
  const condition = diag.locator('dd', { hasText: 'Unschedulable' }).first()
  await expect(condition).not.toBeVisible()
  await diag.locator('summary').click()
  await expect(diag).toContainText('队列阶段原文')
  await expect(diag).toContainText('Inqueue')
  await expect(diag).toContainText('exclusive-pool-a')
  await expect(diag).toContainText('pg-exclusive-001')
  await expect(diag).toContainText('genet-queue')
  await expect(diag).toContainText('队列条件 1：Unschedulable')
  await expect(diag).toContainText('InsufficientResources')
  await expect(diag).toContainText(blockMessage)
  await expect(diag).toContainText('2026-11-05T10:00:00Z')

  await openResultTab(page)
  const summaryCard = page.getByTestId('deploy-summary-wait')
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('正在队列等待调度')
  await expect(summaryCard.getByTestId('deploy-wait-queue-name').locator('dd')).toHaveText('exclusive-pool-a')
  await expect(summaryCard.getByTestId('deploy-wait-queue-pool').locator('dd')).toHaveText('独占池')
  await expect(summaryCard.getByTestId('deploy-wait-queue-status').locator('dd')).toHaveText('排队中')
  await expect(summaryCard.getByTestId('deploy-wait-queue-position').locator('dd')).toHaveText('第 3 位')
  await expect(summaryCard.getByTestId('deploy-wait-queue-waiting').locator('dd')).toHaveText('2m 05s')
  await expectQueueCounts(summaryCard, '4', '2', '5')
  // deploy.phase 是部署阶段（这里 deploying=部署中），不是任务队列状态（排队中）。
  await expect(page.getByTestId('deploy-summary-status')).toContainText('部署中')
  await expect(page.getByTestId('deploy-summary-status')).not.toContainText('排队中')

  await page.getByRole('tab', { name: '日志', exact: true }).click()
  await expect(page.getByTestId('deploy-log-wait-banner').getByTestId('deploy-wait-queue-name').locator('dd')).toHaveText('exclusive-pool-a')
  await page.getByRole('tab', { name: '执行信息' }).click()
  const infoCard = page.getByTestId('deploy-info-wait')
  await expect(infoCard.getByTestId('deploy-wait-queue-name').locator('dd')).toHaveText('exclusive-pool-a')
  await expect(infoCard.getByTestId('deploy-wait-queue-pool').locator('dd')).toHaveText('独占池')
  await expect(infoCard.getByTestId('deploy-wait-queue-position').locator('dd')).toHaveText('第 3 位')
  await expect(infoCard.getByTestId('deploy-wait-status')).toHaveText('排队中')
})

test('队列阻塞：红色阻塞徽标与阻塞原因原文在主区可见，不伪装成排队中；缺失位次仍显示暂未获取', async ({ page }) => {
  await openTask(page, QUEUED_RUN)
  const blockReason = 'PodGroup Pending: 0/8 nodes available, insufficient npu resources'
  await mockDeploy(page, {
    phase: 'deploying',
    waited_seconds: 600,
    queue: {
      phase: 'Pending',
      status: 'blocked',
      name: 'exclusive-pool-a',
      pool_type: 'exclusive',
      position: null,
      pending: 3,
      inqueue: 0,
      running: 2,
      waiting_seconds: 600,
      total_queued: 12,
      block_reason: blockReason,
      conditions: [{ type: 'Unschedulable', status: 'True', reason: 'Unschedulable', message: blockReason }],
    },
    pod_count: 1,
  }, [{ name: 'blocked-0', role: 'main', node: '', ready: false, restarts: 0 }])

  const verdict = page.getByTestId('task-result-verdict')
  const card = verdict.getByTestId('task-deploy-wait')
  await expect(card.getByTestId('deploy-wait-title')).toHaveText('调度队列已阻塞，等待处理', { timeout: 15_000 })
  await expect(card).toHaveAttribute('data-stage', 'blocked')
  await expect(card).toHaveAttribute('data-status', 'blocked')
  const pill = card.getByTestId('deploy-wait-status')
  await expect(pill).toHaveText('已阻塞')
  await expect(pill).toHaveClass(/text-danger-text/)
  await expect(card).toHaveClass(/border-danger/)
  await expect(card.getByTestId('deploy-wait-queue-state')).toHaveText('排队状态：已阻塞')
  await expect(card.getByTestId('deploy-wait-queue-status').locator('dd')).toHaveText('已阻塞')
  await expect(card.getByTestId('deploy-wait-queue-position').locator('dd')).toHaveText('暂未获取')
  // block_reason 原文直接在主区可见（等宽），不折叠、不翻译成「资源不足」。
  await expect(card.getByTestId('deploy-wait-block-reason')).toBeVisible()
  await expect(card.getByTestId('deploy-wait-block-reason')).toHaveText(blockReason)
  await expect(card.getByRole('heading', { name: '阻塞原因原文' })).toBeVisible()
  await expect(card).not.toContainText('资源不足')
  await expect(card).not.toContainText(/第\s*\d+\s*位/)
  await expect(card.getByTestId('deploy-wait-pod-summary')).toContainText('尚未调度 1')
  await expect(card.getByTestId('deploy-wait-steps').locator('[data-state="current"]')).toHaveCount(0)

  await openResultTab(page)
  const summaryCard = page.getByTestId('deploy-summary-wait')
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('调度队列已阻塞，等待处理')
  await expect(summaryCard.getByTestId('deploy-wait-status')).toHaveText('已阻塞')
  await expect(summaryCard.getByTestId('deploy-wait-block-reason')).toHaveText(blockReason)
  // 这不是 deploy.phase=blocked 的失败摘要；部署阶段仍是 deploying。
  await expect(page.getByTestId('deploy-summary-status')).toContainText('部署中')
})

test('队列运行中：绿色运行中状态，真实队列信息照常展示，缺失位次不显示', async ({ page }) => {
  await openTask(page, QUEUED_RUN)
  await mockDeploy(page, {
    phase: 'deploying',
    waited_seconds: 60,
    queue: {
      phase: 'Running',
      status: 'running',
      name: 'shared-pool-b',
      pool_type: 'shared',
      pending: 1,
      inqueue: 2,
      running: 4,
      waiting_seconds: 20,
      total_queued: 7,
      position: null,
    },
    pod_count: 0,
  }, [])

  const card = page.getByTestId('task-deploy-wait')
  await expect(card.getByTestId('deploy-wait-title')).toHaveText('调度队列运行中，等待 Pod 状态上报', { timeout: 15_000 })
  await expect(card).toHaveAttribute('data-stage', 'running')
  await expect(card).toHaveAttribute('data-status', 'running')
  const pill = card.getByTestId('deploy-wait-status')
  await expect(pill).toHaveText('运行中')
  await expect(pill).toHaveClass(/text-success-text/)
  await expect(card).toHaveClass(/border-success/)
  await expect(card.getByTestId('deploy-wait-queue-name').locator('dd')).toHaveText('shared-pool-b')
  await expect(card.getByTestId('deploy-wait-queue-pool').locator('dd')).toHaveText('共享池')
  await expect(card.getByTestId('deploy-wait-queue-status').locator('dd')).toHaveText('运行中')
  await expect(card.getByTestId('deploy-wait-queue-position').locator('dd')).toHaveText('暂未获取')
  await expect(card.getByTestId('deploy-wait-queue-waiting').locator('dd')).toHaveText('20s')
  await expect(card.getByTestId('deploy-wait-queue-total').locator('dd')).toHaveText('7')
  await expect(card.getByTestId('deploy-wait-queue-state')).toHaveText('排队状态：不在排队阶段')
  await expectQueueCounts(card, '1', '2', '4')
  await expect(card).not.toContainText(/第\s*\d+\s*位/)
})

test('blocked / failed 的部署仍走失败摘要，不会渲染等待卡', async ({ page }) => {
  await openTask(page, 't-20261105-0010')
  await page.getByRole('tab', { name: '结果', exact: true }).click()
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('部署等待超时，服务未就绪', { timeout: 20_000 })
  await expect(page.getByTestId('deploy-summary-wait')).toHaveCount(0)
  await expect(page.getByTestId('task-deploy-wait')).toHaveCount(0)
  await expect(page.getByTestId('deploy-summary-conclusion')).toContainText('下一步：')

  await openTask(page, 't-20261105-0011')
  await page.getByRole('tab', { name: '结果', exact: true }).click()
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('服务部署失败', { timeout: 20_000 })
  await expect(page.getByTestId('deploy-summary-wait')).toHaveCount(0)
  await expect(page.getByTestId('task-deploy-wait')).toHaveCount(0)
})
