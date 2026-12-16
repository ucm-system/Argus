import { expect, test, type Page } from '@playwright/test'

/**
 * #373：Pod 已创建后的细阶段（Pending / 拉镜像 / 创建容器 / 容器启动失败 /
 * 容器已运行但服务未就绪）在等待卡、部署摘要、执行信息、日志空态四处保持一致。
 *
 * 数据形状与后端 /deploy 的 pods[] 一致：phase / waiting_reason / waiting_message /
 * containers[{state, waiting_reason, waiting_message, ready}] 来自采集器的活集群快照
 * （或 runner 1.0.22+ 的 deploy-state pods[].phase）。旧快照缺这些字段时保留原来的
 * 粗粒度文案，不编造更细阶段。
 */

const QUEUED_RUN = 't-20261105-0005'

async function openTask(page: Page): Promise<void> {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.setViewportSize({ width: 1440, height: 1200 })
  await page.goto(`/tasks/${QUEUED_RUN}`)
  await expect(page.getByTestId('task-result-panel')).toBeVisible({ timeout: 20_000 })
}

async function mockDeploy(page: Page, deploy: Record<string, unknown>, pods: Array<Record<string, unknown>>): Promise<void> {
  await page.evaluate(async ({ deploy, pods }) => {
    const mod = (await import('/src/api/mock.ts')) as unknown as { mockApi: Record<string, (...args: any[]) => Promise<unknown>> }
    mod.mockApi.getTaskDeploy = async (taskId: string) => ({ task_id: taskId, deploy, pods })
  }, { deploy, pods })
}

async function mockEmptyPodLogs(page: Page, podName: string): Promise<void> {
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
      message: 'Pod 日志还没出现，稍后会自动显示。',
    })
  }, podName)
}

function deployDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    phase: 'deploying',
    waited_seconds: 180,
    reason: 'release deployed but endpoint is still pending',
    queue: null,
    pod_count: 1,
    ...overrides,
  }
}

async function openResultTab(page: Page): Promise<void> {
  await page.getByTestId('runner-nav-1').click()
  await page.getByRole('tab', { name: '结果', exact: true }).click()
  await expect(page.getByTestId('deploy-summary')).toBeVisible({ timeout: 20_000 })
}

async function openPodLogsEmpty(page: Page): Promise<void> {
  await page.getByRole('tab', { name: '日志', exact: true }).click()
  await expect(page.getByTestId('deploy-log-wait-banner')).toHaveCount(0)
  await page.getByTestId('deploy-log-source').getByRole('button', { name: '服务 Pod 日志' }).click()
  await expect(page.getByTestId('deploy-log-empty-entries')).toBeVisible({ timeout: 15_000 })
}

test.describe.configure({ mode: 'serial' })

test('已调度 Pending：等待卡 / 摘要 / 执行信息 / 日志空态都显示 Pod 处于 Pending 并带节点', async ({ page }) => {
  await openTask(page)
  await mockDeploy(page, deployDoc(), [
    { name: 'pod-pending-0', role: 'main', node: 'npu-03', ready: false, restarts: 0, phase: 'Pending' },
  ])
  await mockEmptyPodLogs(page, 'pod-pending-0')

  const card = page.getByTestId('task-deploy-wait')
  await expect(card.getByTestId('deploy-wait-title')).toHaveText('Pod 已调度，处于 Pending，正在等待启动', { timeout: 15_000 })
  await expect(card).toHaveAttribute('data-stage', 'pod-pending')
  await expect(card).toHaveAttribute('data-status', 'starting')
  await expect(card.getByTestId('deploy-wait-status')).toHaveText('Pod Pending')
  await expect(card.getByTestId('deploy-wait-pod-row')).toHaveAttribute('data-pod-state', 'pending')
  await expect(card.getByTestId('deploy-wait-pod-row')).toContainText('已调度，Pod 处于 Pending')
  await expect(card.getByTestId('deploy-wait-pod-row')).toContainText('节点 npu-03')
  await expect(card.getByTestId('deploy-wait-pod-summary')).toContainText('已调度未就绪 1')
  await expect(card.getByTestId('deploy-wait-pod-summary')).toContainText('Pod Pending 1')
  await expect(card.getByTestId('deploy-wait-pod-summary')).toContainText('尚未调度 0')
  // 原文只在折叠诊断里。
  const diag = page.getByTestId('task-deploy-diagnostics')
  const rawPhase = diag.locator('dd', { hasText: 'Pending' }).first()
  await expect(rawPhase).not.toBeVisible()
  await diag.locator('summary').click()
  await expect(rawPhase).toBeVisible()

  await openResultTab(page)
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('Pod 已调度，处于 Pending，正在等待启动')
  const summaryRow = page.getByTestId('deploy-summary-pod-row')
  await expect(summaryRow).toContainText('已调度，Pod 处于 Pending')
  await expect(summaryRow).toContainText('npu-03')
  await expect(page.getByTestId('deploy-summary-pods-count')).toContainText('0/1 个已就绪')

  await openPodLogsEmpty(page)
  await expect(page.getByTestId('deploy-log-empty-entries')).toContainText('Pod 已调度，处于 Pending，暂无容器日志')
  await expect(page.getByTestId('deploy-log-empty-entries')).not.toContainText('尚未解析到部署')

  await page.getByRole('tab', { name: '执行信息' }).click()
  const infoCard = page.getByTestId('deploy-info-wait')
  await expect(infoCard.getByTestId('deploy-wait-pod-row')).toContainText('已调度，Pod 处于 Pending')
  await expect(infoCard.getByTestId('deploy-wait-pod-row')).toContainText('npu-03')
})

test('镜像拉取中：ContainerCreating（带 Pulling 详情）与 PullImage 都归入拉镜像/准备容器', async ({ page }) => {
  await openTask(page)
  await mockDeploy(page, deployDoc({ pod_count: 2 }), [
    {
      name: 'pod-creating-0', role: 'main', node: 'npu-01', ready: false, restarts: 0, phase: 'Pending',
      waiting_reason: 'ContainerCreating', waiting_message: 'Pulling image "registry.dev/app:1.0"',
      containers: [{ name: 'main', state: 'waiting', ready: false, waiting_reason: 'ContainerCreating', waiting_message: 'Pulling image "registry.dev/app:1.0"' }],
    },
    {
      name: 'pod-pulling-0', role: 'engine', node: 'npu-02', ready: false, restarts: 0, phase: 'Pending',
      waiting_reason: 'PullImage', waiting_message: 'Pulling image "registry.dev/model:2.0"',
    },
  ])
  await mockEmptyPodLogs(page, 'pod-creating-0')

  const card = page.getByTestId('task-deploy-wait')
  await expect(card.getByTestId('deploy-wait-title')).toHaveText('Pod 正在拉取镜像或准备容器', { timeout: 15_000 })
  await expect(card).toHaveAttribute('data-stage', 'image-pull')
  await expect(card.getByTestId('deploy-wait-status')).toHaveText('拉取镜像')
  const rows = card.getByTestId('deploy-wait-pod-row')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toHaveAttribute('data-pod-state', 'image-pull')
  await expect(rows.nth(0)).toContainText('正在拉取镜像，准备容器（ContainerCreating）')
  await expect(rows.nth(1)).toContainText('正在拉取镜像（PullImage）')
  await expect(card.getByTestId('deploy-wait-pod-summary')).toContainText('已调度未就绪 2')
  await expect(card.getByTestId('deploy-wait-pod-summary')).toContainText('拉镜像/准备容器 2')

  // 原始 waiting message 在折叠诊断中可得。
  const diag = page.getByTestId('task-deploy-diagnostics')
  await diag.locator('summary').click()
  await expect(diag).toContainText('Pulling image "registry.dev/app:1.0"')
  await expect(diag).toContainText('Pod pod-creating-0 容器 main')

  await openResultTab(page)
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('Pod 正在拉取镜像或准备容器')
  const summaryRows = page.getByTestId('deploy-summary-pod-row')
  await expect(summaryRows.nth(0)).toContainText('ContainerCreating')
  await expect(summaryRows.nth(1)).toContainText('PullImage')

  await openPodLogsEmpty(page)
  await expect(page.getByTestId('deploy-log-empty-entries')).toContainText('Pod 正在拉取镜像或准备容器，暂无容器日志')

  await page.getByRole('tab', { name: '执行信息' }).click()
  const infoCard = page.getByTestId('deploy-info-wait')
  await expect(infoCard.getByTestId('deploy-wait-title')).toHaveText('Pod 正在拉取镜像或准备容器')
  await expect(infoCard.getByTestId('deploy-wait-pod-row').nth(0)).toContainText('npu-01')
})

test('镜像拉取失败：ImagePullBackOff 显示失败阶段与原始原因，不伪装成普通启动中', async ({ page }) => {
  await openTask(page)
  await mockDeploy(page, deployDoc(), [
    {
      name: 'pod-imagefail-0', role: 'main', node: 'npu-02', ready: false, restarts: 0, phase: 'Pending',
      waiting_reason: 'ImagePullBackOff', waiting_message: 'Back-off pulling image "registry.dev/missing:1"',
      containers: [{ name: 'main', state: 'waiting', ready: false, waiting_reason: 'ImagePullBackOff', waiting_message: 'Back-off pulling image "registry.dev/missing:1"' }],
    },
  ])
  await mockEmptyPodLogs(page, 'pod-imagefail-0')

  const card = page.getByTestId('task-deploy-wait')
  await expect(card.getByTestId('deploy-wait-title')).toHaveText('镜像拉取失败，服务尚未就绪', { timeout: 15_000 })
  await expect(card).toHaveAttribute('data-stage', 'image-pull')
  await expect(card.getByTestId('deploy-wait-pod-row')).toHaveAttribute('data-pod-state', 'image-pull')
  await expect(card.getByTestId('deploy-wait-pod-row')).toContainText('镜像拉取失败，正在退避重试（ImagePullBackOff）')
  await expect(card.getByTestId('deploy-wait-pod-summary')).toContainText('拉镜像/准备容器 1')

  await openResultTab(page)
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('镜像拉取失败，服务尚未就绪')
  await expect(page.getByTestId('deploy-summary-next')).toContainText('镜像地址、拉取凭据')
  await expect(page.getByTestId('deploy-summary-pod-row')).toContainText('ImagePullBackOff')

  await openPodLogsEmpty(page)
  await expect(page.getByTestId('deploy-log-empty-entries')).toContainText('镜像拉取失败，暂无容器日志')
  await expect(page.getByTestId('deploy-log-empty-entries')).toContainText('ImagePullBackOff')

  await page.getByRole('tab', { name: '执行信息' }).click()
  const infoCard = page.getByTestId('deploy-info-wait')
  await expect(infoCard.getByTestId('deploy-wait-pod-row')).toContainText('ImagePullBackOff')
  const infoDiag = infoCard.getByTestId('deploy-wait-diagnostics')
  await infoDiag.locator('summary').click()
  await expect(infoDiag).toContainText('Back-off pulling image "registry.dev/missing:1"')
})

test('容器启动失败：CreateContainerError 与 StartError 都显示启动失败与原始原因', async ({ page }) => {
  await openTask(page)
  await mockDeploy(page, deployDoc({ pod_count: 2 }), [
    {
      name: 'pod-createerr-0', role: 'main', node: 'npu-01', ready: false, restarts: 0, phase: 'Pending',
      waiting_reason: 'CreateContainerError', waiting_message: 'failed to create containerd task',
      containers: [{ name: 'main', state: 'waiting', ready: false, waiting_reason: 'CreateContainerError', waiting_message: 'failed to create containerd task' }],
    },
    {
      name: 'pod-starterr-0', role: 'router', node: 'npu-02', ready: false, restarts: 0, phase: 'Pending',
      waiting_reason: 'StartError', waiting_message: 'failed to start containerd task',
      containers: [{ name: 'router', state: 'waiting', ready: false, waiting_reason: 'StartError', waiting_message: 'failed to start containerd task' }],
    },
  ])
  await mockEmptyPodLogs(page, 'pod-createerr-0')

  const card = page.getByTestId('task-deploy-wait')
  await expect(card.getByTestId('deploy-wait-title')).toHaveText('容器创建或启动失败，服务尚未就绪', { timeout: 15_000 })
  await expect(card).toHaveAttribute('data-stage', 'container-start')
  await expect(card.getByTestId('deploy-wait-status')).toHaveText('启动容器')
  const rows = card.getByTestId('deploy-wait-pod-row')
  await expect(rows.nth(0)).toHaveAttribute('data-pod-state', 'container-start')
  await expect(rows.nth(0)).toContainText('创建容器失败（CreateContainerError）')
  await expect(rows.nth(1)).toContainText('容器启动失败（StartError）')
  await expect(card.getByTestId('deploy-wait-pod-summary')).toContainText('容器启动 2')

  const diag = page.getByTestId('task-deploy-diagnostics')
  await diag.locator('summary').click()
  await expect(diag).toContainText('failed to create containerd task')
  await expect(diag).toContainText('CreateContainerError')
  await expect(diag).toContainText('StartError')

  await openResultTab(page)
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('容器创建或启动失败，服务尚未就绪')
  await expect(page.getByTestId('deploy-summary-next')).toContainText('容器事件')
  const summaryRows = page.getByTestId('deploy-summary-pod-row')
  await expect(summaryRows.nth(0)).toContainText('CreateContainerError')
  await expect(summaryRows.nth(1)).toContainText('StartError')

  await openPodLogsEmpty(page)
  await expect(page.getByTestId('deploy-log-empty-entries')).toContainText('容器创建或启动失败，暂无容器日志')
  await expect(page.getByTestId('deploy-log-empty-entries')).toContainText('CreateContainerError')

  await page.getByRole('tab', { name: '执行信息' }).click()
  const infoCard = page.getByTestId('deploy-info-wait')
  await expect(infoCard.getByTestId('deploy-wait-title')).toHaveText('容器创建或启动失败，服务尚未就绪')
  await expect(infoCard.getByTestId('deploy-wait-pod-row').nth(1)).toContainText('StartError')
})

test('容器已运行但未就绪：显示等待就绪/可能加载模型，不断言具体卡在加载模型', async ({ page }) => {
  await openTask(page)
  await mockDeploy(page, deployDoc(), [
    {
      name: 'pod-loading-0', role: 'engine', node: 'npu-04', ready: false, restarts: 0, phase: 'Running',
      containers: [{ name: 'main', state: 'running', ready: false }],
    },
  ])
  await mockEmptyPodLogs(page, 'pod-loading-0')

  const card = page.getByTestId('task-deploy-wait')
  await expect(card.getByTestId('deploy-wait-title')).toHaveText('容器已运行，服务正在加载模型或等待就绪', { timeout: 15_000 })
  await expect(card).toHaveAttribute('data-stage', 'not-ready')
  await expect(card.getByTestId('deploy-wait-status')).toHaveText('等待就绪')
  await expect(card.getByTestId('deploy-wait-pod-row')).toHaveAttribute('data-pod-state', 'not-ready')
  await expect(card.getByTestId('deploy-wait-pod-row')).toContainText('容器已运行，服务尚未就绪')
  await expect(card.getByTestId('deploy-wait-pod-row')).toContainText('节点 npu-04')
  await expect(card.getByTestId('deploy-wait-pod-summary')).toContainText('等待就绪 1')

  const diag = page.getByTestId('task-deploy-diagnostics')
  await diag.locator('summary').click()
  await expect(diag).toContainText('Pod pod-loading-0 阶段原文')
  await expect(diag).toContainText('Running')
  await expect(diag).toContainText('running')

  await openResultTab(page)
  await expect(page.getByTestId('deploy-summary-title')).toHaveText('容器已运行，服务正在加载模型或等待就绪')
  await expect(page.getByTestId('deploy-summary-pod-row')).toContainText('容器已运行，服务尚未就绪')

  await openPodLogsEmpty(page)
  await expect(page.getByTestId('deploy-log-empty-entries')).toContainText('容器已运行但服务尚未就绪，暂无容器日志')
  await expect(page.getByTestId('deploy-log-empty-entries')).toContainText('可能正在加载模型或等待就绪检查')
  await expect(page.getByTestId('deploy-log-empty-entries')).not.toContainText('尚未解析到部署')

  await page.getByRole('tab', { name: '执行信息' }).click()
  const infoCard = page.getByTestId('deploy-info-wait')
  await expect(infoCard.getByTestId('deploy-wait-pod-row')).toContainText('npu-04')
  await expect(infoCard.getByTestId('deploy-wait-pod-row')).toContainText('容器已运行，服务尚未就绪')
})

test('未知阶段兜底：缺 phase / waiting / node 时保留粗粒度文案，不猜测拉镜像或加载模型', async ({ page }) => {
  await openTask(page)
  await mockDeploy(page, deployDoc({ phase: 'deploying', queue: null }), [
    { name: 'pod-unknown-0', role: 'main', ready: false, restarts: 0 },
  ])
  await mockEmptyPodLogs(page, 'pod-unknown-0')

  const card = page.getByTestId('task-deploy-wait')
  await expect(card.getByTestId('deploy-wait-title')).toHaveText('Pod 已创建，等待调度', { timeout: 15_000 })
  await expect(card.getByTestId('deploy-wait-pod-row')).toHaveAttribute('data-pod-state', 'unknown')
  await expect(card.getByTestId('deploy-wait-pod-row')).toContainText('尚未就绪，节点尚未上报')
  await expect(card.getByTestId('deploy-wait-pod-summary')).toContainText('节点未上报 1')
  await expect(card).not.toContainText('拉取镜像')
  await expect(card).not.toContainText('加载模型')

  await openResultTab(page)
  await expect(page.getByTestId('deploy-summary-pod-row')).toContainText('尚未就绪，节点尚未上报')

  await openPodLogsEmpty(page)
  await expect(page.getByTestId('deploy-log-empty-entries')).toContainText('Pod 状态暂未确认，暂无容器日志')

  await page.getByRole('tab', { name: '执行信息' }).click()
  const infoCard = page.getByTestId('deploy-info-wait')
  await expect(infoCard.getByTestId('deploy-wait-pod-row')).toContainText('尚未就绪，节点尚未上报')
})
