import { expect, test, type Page } from '@playwright/test'

/**
 * #373：Genet 排队等待阶段的任务页 / 部署摘要 / 执行信息 / 服务 Pod 日志空态。
 *
 * 全部跑 mock（VITE_USE_MOCK=1）；等待阶段由 deploy-state 的 phase / queue 水位 /
 * waited_seconds 与 pods[].node / ready 推导——不编造队列名/原因，英文原文只进折叠诊断。
 */

const QUEUED_RUN = 't-20261105-0005'

async function openTask(page: Page, taskId: string): Promise<void> {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.setViewportSize({ width: 1440, height: 1100 })
  await page.goto(`/tasks/${taskId}`)
  await expect(page.getByTestId('task-result-panel')).toBeVisible({ timeout: 20_000 })
}

async function openDeployPods(page: Page): Promise<void> {
  await page.getByTestId('runner-nav-1').click()
  await page.getByRole('tab', { name: '日志', exact: true }).click()
  await page.getByTestId('deploy-log-source').getByRole('button', { name: '服务 Pod 日志' }).click()
}

test.describe.configure({ mode: 'serial' })

test('排队中：任务页 / 部署摘要 / 执行信息 / 服务 Pod 日志空态都说清队列水位与已等待时长', async ({ page }) => {
  await openTask(page, QUEUED_RUN)

  const verdict = page.getByTestId('task-result-verdict')
  await expect(verdict).toContainText('正在队列等待调度')
  await expect(verdict).toContainText('已等待 18m 00s')
  await expect(verdict).toContainText('队列水位：待调度 6 · 排队中 6 · 运行中 0')
  await expect(verdict).toContainText('暂未拿到可读的调度原因')
  // 队列阶段原文只进折叠诊断，不作为主文案。
  const diag = page.getByTestId('task-deploy-diagnostics')
  await expect(diag).toContainText('Pending')
  const rawQueue = diag.locator('dd', { hasText: 'Pending' }).first()
  await expect(rawQueue).not.toBeVisible()
  await diag.locator('summary').click()
  await expect(rawQueue).toBeVisible()

  await page.getByTestId('runner-nav-1').click()
  await page.getByRole('tab', { name: '结果', exact: true }).click()
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('正在队列等待调度')
  await expect(page.getByTestId('deploy-summary-message')).toContainText('已等待 18m 00s')
  await expect(page.getByTestId('deploy-summary-message')).toContainText('队列水位：待调度 6 · 排队中 6 · 运行中 0')
  await expect(page.getByTestId('deploy-summary-next')).toContainText('无需重复提交')

  await openDeployPods(page)
  await expect(page.getByTestId('deploy-log-empty')).toContainText('正在队列等待调度')
  await expect(page.getByTestId('deploy-log-empty')).toContainText('队列水位：待调度 6 · 排队中 6 · 运行中 0')
  await expect(page.getByTestId('deploy-log-empty')).not.toContainText('尚未解析到部署')

  await page.getByRole('tab', { name: '执行信息' }).click()
  await expect(page.getByTestId('deploy-info-wait')).toContainText('正在队列等待调度')
  await expect(page.getByTestId('deploy-pods')).toContainText('暂无 Pod')
})

test('Pod 已创建但尚未调度：说清未调度与节点，不把英文原因当主文案，也不说采集器没解析到', async ({ page }) => {
  await openTask(page, QUEUED_RUN)
  const reason = 'PodGroup Pending: 0/1 pods are ready, insufficient resources'
  await page.evaluate(async (rawReason: string) => {
    const mod = (await import('/src/api/mock.ts')) as unknown as { mockApi: Record<string, (...args: any[]) => Promise<unknown>> }
    const w = window as unknown as { __rawReason: string }
    w.__rawReason = rawReason
    mod.mockApi.getTaskDeploy = async (taskId: string) => ({
      task_id: taskId,
      deploy: {
        phase: 'queued',
        waited_seconds: 500,
        reason: w.__rawReason,
        queue: { phase: 'Pending', pending: 3, inqueue: 1, running: 2, position: null },
        pod_count: 1,
      },
      pods: [{ name: 'genet-wait-0', role: 'main', node: '', ready: false, restarts: 0 }],
    })
    mod.mockApi.getTaskDeployLogs = async (taskId: string) => ({
      task_id: taskId,
      pods: [{ name: 'genet-wait-0', ready: false, restarts: 0, containers: [{ name: '', size_bytes: 0 }] }],
      entries: [],
      gaps: [],
      window: 'full',
      truncated: false,
      next_offset: 0,
      message:
        'Pod genet-wait-0 的日志文件尚未落盘：采集器还没写出这个 Pod 的日志（尚未解析到部署，或容器还没有输出），落盘后自动显示',
    })
  }, reason)

  const verdict = page.getByTestId('task-result-verdict')
  await expect(verdict).toContainText('Pod 已创建，正在队列等待调度', { timeout: 12_000 })
  await expect(verdict).toContainText('已等待 8m 20s')
  await expect(verdict).toContainText('尚未被调度到节点')
  await expect(verdict).toContainText('队列水位：待调度 3 · 排队中 1 · 运行中 2')
  await expect(verdict).toContainText('暂未拿到可读的调度原因')
  // 英文原因原文只在折叠诊断里。
  const diag = page.getByTestId('task-deploy-diagnostics')
  const rawReason = diag.locator('dd', { hasText: 'PodGroup Pending' }).first()
  await expect(rawReason).not.toBeVisible()
  await diag.locator('summary').click()
  await expect(rawReason).toBeVisible()

  await page.getByTestId('runner-nav-1').click()
  await page.getByRole('tab', { name: '结果', exact: true }).click()
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('Pod 已创建，正在队列等待调度')
  const podRow = page.getByTestId('deploy-summary-pod-row')
  await expect(podRow).toContainText('genet-wait-0')
  await expect(podRow).toContainText('尚未调度')

  await openDeployPods(page)
  const empty = page.getByTestId('deploy-log-empty-entries')
  await expect(empty).toContainText('Pod 尚未被调度，暂无容器日志')
  await expect(empty).toContainText('等待集群为它分配节点')
  // 旧的服务端说明（把未调度说成采集器没解析到/容器没输出）折叠进诊断，不显示在主文案。
  await expect(page.getByTestId('deploy-log-scroller').getByText('尚未解析到部署').first()).not.toBeVisible()

  await page.getByRole('tab', { name: '执行信息' }).click()
  await expect(page.getByTestId('deploy-info-wait')).toContainText('Pod 已创建，正在队列等待调度', { timeout: 15_000 })
  await expect(page.getByTestId('deploy-pods')).toContainText('genet-wait-0')
  await expect(page.getByTestId('deploy-pods')).toContainText('尚未调度')
})

test('Pod 已调度但尚未就绪：说明正在启动，并列出 Pod 状态与节点', async ({ page }) => {
  await openTask(page, QUEUED_RUN)
  await page.evaluate(async () => {
    const mod = (await import('/src/api/mock.ts')) as unknown as { mockApi: Record<string, (...args: any[]) => Promise<unknown>> }
    mod.mockApi.getTaskDeploy = async (taskId: string) => ({
      task_id: taskId,
      deploy: {
        phase: 'deploying',
        waited_seconds: 240,
        reason: 'release deployed but endpoint is still pending',
        queue: null,
        pod_count: 1,
      },
      pods: [{ name: 'genet-start-0', role: 'main', node: 'npu-02', ready: false, restarts: 0 }],
    })
    mod.mockApi.getTaskDeployLogs = async (taskId: string) => ({
      task_id: taskId,
      pods: [{ name: 'genet-start-0', ready: false, restarts: 0, containers: [{ name: '', size_bytes: 0 }] }],
      entries: [],
      gaps: [],
      window: 'full',
      truncated: false,
      next_offset: 0,
      message: 'Pod genet-start-0 的日志文件尚未落盘：采集器还没写出这个 Pod 的日志（尚未解析到部署，或容器还没有输出），落盘后自动显示',
    })
  })

  await page.getByTestId('runner-nav-1').click()
  await page.getByRole('tab', { name: '结果', exact: true }).click()
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('Pod 已调度，服务正在启动')
  const message = page.getByTestId('deploy-summary-message')
  await expect(message).toContainText('可能正在拉取镜像、启动容器或加载模型')
  await expect(message).toContainText('当前快照没有细分到具体一步')
  await expect(message).toContainText('npu-02')
  const podRow = page.getByTestId('deploy-summary-pod-row')
  await expect(podRow).toContainText('已调度，尚未就绪')
  await expect(podRow).toContainText('npu-02')

  const verdict = page.getByTestId('task-result-verdict')
  await expect(verdict).toContainText('Pod 已调度，服务正在启动', { timeout: 12_000 })
  await expect(verdict).toContainText('npu-02')

  await openDeployPods(page)
  const empty = page.getByTestId('deploy-log-empty-entries')
  await expect(empty).toContainText('Pod 已调度，服务正在启动，暂无容器日志')
  await expect(page.getByTestId('deploy-log-scroller').getByText('尚未解析到部署').first()).not.toBeVisible()

  await page.getByRole('tab', { name: '执行信息' }).click()
  await expect(page.getByTestId('deploy-info-wait')).toContainText('Pod 已调度，服务正在启动', { timeout: 15_000 })
  await expect(page.getByTestId('deploy-pods')).toContainText('已调度，尚未就绪')
})

test('已提交部署申请但还没有队列水位：不编造队列与原因，明确暂未拿到', async ({ page }) => {
  await openTask(page, QUEUED_RUN)
  await page.evaluate(async () => {
    const mod = (await import('/src/api/mock.ts')) as unknown as { mockApi: Record<string, (...args: any[]) => Promise<unknown>> }
    mod.mockApi.getTaskDeploy = async (taskId: string) => ({
      task_id: taskId,
      deploy: { phase: 'queued', waited_seconds: 45, queue: null, pod_count: 0 },
      pods: [],
    })
    mod.mockApi.getTaskDeployLogs = async (taskId: string) => ({
      task_id: taskId,
      pods: [],
      entries: [],
      gaps: [],
      window: 'full',
      truncated: false,
      next_offset: 0,
      message: 'deploy-state.json 已归档（phase=queued），部署仍在排队/进行中，尚未产生 Deploy Pod 日志',
    })
  })

  const verdict = page.getByTestId('task-result-verdict')
  await expect(verdict).toContainText('已提交部署申请，等待 Genet 创建资源', { timeout: 12_000 })
  await expect(verdict).toContainText('已等待 45s')
  await expect(verdict).toContainText('暂未拿到队列水位与调度原因')
  await expect(verdict).not.toContainText('队列水位：')

  await page.getByTestId('runner-nav-1').click()
  await page.getByRole('tab', { name: '结果', exact: true }).click()
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('已提交部署申请，等待 Genet 创建资源')
  await expect(page.getByTestId('deploy-summary-message')).toContainText('暂未拿到队列水位与调度原因')
  await expect(page.getByTestId('deploy-summary-pods')).toContainText('Pod 尚未创建')

  await openDeployPods(page)
  await expect(page.getByTestId('deploy-log-empty')).toContainText('已提交部署申请，等待 Genet 创建资源')
  await expect(page.getByTestId('deploy-log-empty')).toContainText('已等待 45s')

  await page.getByRole('tab', { name: '执行信息' }).click()
  await expect(page.getByTestId('deploy-info-wait')).toContainText('已提交部署申请，等待 Genet 创建资源')
  await expect(page.getByTestId('deploy-pods')).toContainText('暂无 Pod')
})
