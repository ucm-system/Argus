import { expect, test, type Page } from '@playwright/test'

/**
 * 集群概览（/clusters）重构后的验收。
 *
 * mock 场景：`?mock_pool=empty` / `?mock_pool=tls_error` / 默认 blocked。
 * 默认 11 个独占池节点（一节点一种加速卡：gpu-1=NVIDIA GPU；npu-1=Ascend910C；npu-2=Ascend950；
 * npu-3..10=Ascend910），同时带 `genet.io/pool-type=exclusive`、`genet.io/node-pool=non-shared`
 * 标签与 Genet 内部污点 `genet.io/non-shared-pool=true:NoSchedule`；npu-8 另有用户污点
 * `node.kubernetes.io/unschedulable:NoSchedule`。
 *
 * 覆盖：新结构（池节点 → 服务，无 hero / 设备 / 队列 / 独立阻塞）、独占池节点过滤、内部污点隐藏、
 * 服务资源占用可视化、搜索 / 筛选 / 排序 / 矩阵、节点与服务抽屉、空 / 降级 / 未知语义、
 * 懒加载按需 chunk、窄屏适配、Task 详情阻塞原因。
 */

test.describe.configure({ mode: 'serial' })

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1100 })
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'viewer'))
})

/** 等资源池数据就绪（pool-nodes 是数据加载后才会挂载的区块）。 */
async function openClusters(page: Page, scenario = '') {
  await page.goto(`/clusters${scenario}`)
  await expect(page.getByTestId('pool-panel')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('pool-nodes')).toBeVisible({ timeout: 15_000 })
}

/** 当前卡片视图里的节点名（按 DOM 顺序）。 */
async function cardOrder(page: Page): Promise<string[]> {
  return page
    .locator('[data-testid="pool-node-grid"] > button[data-testid^="pool-node-card-"]')
    .evaluateAll((els) => els.map((el) => (el.getAttribute('data-testid') ?? '').replace('pool-node-card-', '')))
}

const ALL_NODES = ['gpu-1', 'npu-1', 'npu-2', 'npu-3', 'npu-4', 'npu-5', 'npu-6', 'npu-7', 'npu-8', 'npu-9', 'npu-10']

/** 重构后不再存在的旧区块 / 摘要 testid。 */
const REMOVED_TEST_IDS = [
  'pool-overview',
  'pool-devices',
  'pool-queue',
  'pool-device-CPU',
  'pool-device-Ascend910',
  'pool-stat-nodes',
  'pool-stat-devices',
  'pool-stat-cards',
  'pool-stat-queue',
  'pool-stat-services',
  'pool-stat-blocked',
  'pool-watermark',
  'pool-empty-nodes',
  'pool-blocked',
  'pool-blocked-heading',
  'pool-service-usage',
  'pool-service-usage-cpu',
  'pool-service-usage-memory',
  'pool-service-usage-cards',
  'pool-type',
]

test('① 空池：只保留节点区空态与「当前无服务」，页面无「0 卡」字样', async ({ page }) => {
  await openClusters(page, '?mock_pool=empty')

  // 池内无可用节点（K8s 节点 0 且可用）；旧的 pool-empty-nodes hero 不再存在
  await expect(page.getByTestId('pool-empty-nodes')).toHaveCount(0)
  const empty = page.getByTestId('pool-nodes-empty')
  await expect(empty).toBeVisible()
  await expect(empty).toContainText('池内没有可用节点')
  await expect(page.getByTestId('pool-node-grid')).toHaveCount(0)
  await expect(page.getByTestId('pool-nodes-filter-empty')).toHaveCount(0)
  await expect(page.getByTestId('pool-nodes-k8s-down')).toHaveCount(0)
  await expect(page.getByTestId('pool-nodes-no-exclusive')).toHaveCount(0)

  for (const id of REMOVED_TEST_IDS) {
    await expect(page.getByTestId(id), `旧区块 ${id} 应已移除`).toHaveCount(0)
  }
  await expect(page.getByTestId('pool-degraded')).toHaveCount(0)

  // 红线：任何降级/空态都不得出现「0 卡」（连同「剩 0 卡」）
  const body = await page.locator('body').innerText()
  expect(body).not.toContain('0 卡')
  // 服务侧是「当前无服务」而不是误导性的 0
  await expect(page.getByTestId('pool-services')).toContainText('当前无服务')
  await expect(page.getByTestId('pool-services-empty')).toContainText('当前无服务（Genet 清单为空）')
  await expect(page.getByTestId('pool-service-row')).toHaveCount(0)
})

test('② tls_error：Genet 降级横幅仍在，K8s 节点卡照常，服务清单不谎报「无服务」', async ({ page }) => {
  await openClusters(page, '?mock_pool=tls_error')

  // 降级横幅给出 tls_error 的对号文案 + 重试入口；双源状态行只写「不可用」，不重复原因
  const banner = page.getByTestId('pool-degraded')
  await expect(banner).toBeVisible()
  await expect(banner).toContainText('Genet 的证书不受信任（请检查 CA 证书配置）')
  await expect(banner).toContainText('集群数据仍可用')
  await expect(page.getByTestId('pool-sources')).toContainText(/Genet\s*不可用/)
  await expect(page.getByTestId('pool-sources')).toContainText(/集群\s*正常/)
  await expect(page.getByTestId('pool-sources')).not.toContainText('不可达')
  await expect(page.getByTestId('pool-sources')).not.toContainText('tls_error')
  for (const id of REMOVED_TEST_IDS) {
    await expect(page.getByTestId(id), `旧区块 ${id} 应已移除`).toHaveCount(0)
  }

  // 默认仍是卡片视图：Genet 降级不影响节点卡与硬件数据
  await expect(page.getByTestId('pool-node-grid')).toBeVisible()
  await expect(page.getByTestId('pool-node-resources')).toHaveCount(0)
  await expect(page.locator('[data-testid="pool-node-grid"] > button[data-testid^="pool-node-card-"]')).toHaveCount(11)
  const gpu = page.getByTestId('pool-node-card-gpu-1')
  await expect(gpu).toContainText('10.0.0.10')
  await expect(gpu.getByTestId('pool-card-blocks')).toHaveAttribute('aria-label', /空闲 0 张，已占用 8 张，不可用 0 张，共 8 张/)
  await expect(gpu).not.toContainText('待上报')
  await expect(gpu.getByTestId('pool-node-numa-gpu-1')).toHaveCount(0)
  await expect(page.getByTestId('pool-node-card-npu-1')).toContainText('Ascend910C')
  await expect(page.getByTestId('pool-node-card-npu-4').getByTestId('pool-card-blocks')).toHaveAttribute('aria-label', /空闲 7 张，已占用 1 张/)

  // 切到矩阵视图仍可看到每节点水位（矩阵模块按需加载）
  await page.getByTestId('pool-view-toggle').getByRole('button', { name: '矩阵' }).click()
  const matrix = page.getByTestId('pool-node-resources')
  await expect(matrix).toBeVisible()
  await expect(matrix).toContainText('11 个节点')
  await expect(matrix.getByTestId('pool-node-gpu-1-nvidia.com/gpu')).toContainText('/ 8')
  await expect(matrix.getByTestId('pool-node-npu-1-huawei.com/Ascend910C')).toContainText('5')

  // Genet 不可用：服务列表标明来源不可用（不是「当前无服务」），页面也没有独立阻塞块
  await expect(page.getByTestId('pool-services')).toContainText('服务列表来自 Genet，暂不可用')
  await expect(page.getByTestId('pool-services')).not.toContainText('当前无服务')
  await expect(page.getByTestId('pool-services-empty')).toContainText('暂时无法读取服务清单')
  await expect(page.getByTestId('pool-service-row')).toHaveCount(0)
  await expect(page.getByTestId('pool-service-usage')).toHaveCount(0)
  await expect(page.getByTestId('pool-blocked')).toHaveCount(0)
  await expect(page.getByTestId('pool-blocked-badge')).toHaveCount(0)
})

test('③ 新结构：资源池内只有「池节点 → 服务」，内部污点隐藏、用户污点仍显示', async ({ page }) => {
  await openClusters(page)

  const panel = page.getByTestId('pool-panel')
  await expect(panel).toBeVisible()
  await expect(page.getByTestId('pool-degraded')).toHaveCount(0)
  await expect(page.getByTestId('pool-sources')).toContainText(/Genet\s*正常/)
  await expect(page.getByTestId('pool-sources')).toContainText(/集群\s*正常/)

  // 旧 hero / 指标 / 设备 / 队列 / 阻塞区块全部移除
  for (const id of REMOVED_TEST_IDS) {
    await expect(page.getByTestId(id), `旧区块 ${id} 应已移除`).toHaveCount(0)
  }
  const body = await page.locator('body').innerText()
  const banned = ['可分配', '槽位', '每卡最多', '自动调度', '选节点', '份额', '调度队列', '阻塞原因', 'non-shared-pool', 'non-shared']
  for (const word of banned) {
    expect(body, `页面不应出现「${word}」`).not.toContain(word)
  }
  await expect(page.getByText('调度队列（Volcano）')).toHaveCount(0)

  // 顺序：池节点区先于服务区；池节点标题带「独占池」小标签
  const nodes = page.getByTestId('pool-nodes')
  const services = page.getByTestId('pool-services')
  await expect(nodes).toBeVisible()
  await expect(services).toBeVisible()
  const nodesBox = await nodes.boundingBox()
  const servicesBox = await services.boundingBox()
  expect(nodesBox).not.toBeNull()
  expect(servicesBox).not.toBeNull()
  expect(servicesBox!.y).toBeGreaterThanOrEqual(nodesBox!.y + nodesBox!.height - 1)
  expect(await panel.locator('h3').allTextContents()).toEqual(['池节点', '服务'])
  await expect(nodes.getByRole('heading', { name: '池节点', level: 3 })).toBeVisible()
  await expect(nodes.getByText('独占池', { exact: true }).first()).toBeVisible()
  await expect(nodes).not.toContainText('仅显示独占池节点')
  await expect(panel).not.toContainText('池摘要')

  // 节点卡网格：11 张独占池节点，默认卡片视图，矩阵 chunk 尚未挂载
  await expect(page.getByTestId('pool-node-toolbar')).toBeVisible()
  await expect(page.getByTestId('pool-node-grid')).toBeVisible()
  await expect(page.locator('[data-testid="pool-node-grid"] > button[data-testid^="pool-node-card-"]')).toHaveCount(11)
  await expect(page.getByTestId('pool-node-resources')).toHaveCount(0)
  expect(await cardOrder(page)).toEqual(ALL_NODES)

  // gpu-1：独占池标签显示为可读的「独占池」，内部 node-pool 标签与内部污点不出现
  const gpu = page.getByTestId('pool-node-card-gpu-1')
  await expect(gpu).toBeVisible()
  await expect(gpu.getByTestId('pool-node-ip-gpu-1')).toHaveText('10.0.0.10')
  await expect(gpu).toContainText('已就绪')
  await expect(gpu.getByText('独占池', { exact: true })).toHaveCount(1)
  await expect(gpu.locator('[title="genet.io/pool-type=exclusive"]')).toHaveCount(1)
  // 冗余技术值 genet.io/pool 留在节点详情里，卡片只保留可读的「独占池」小 chip
  await expect(gpu.locator('[title="genet.io/pool=genet-exclusive"]')).toHaveCount(0)
  await expect(gpu.locator('[title*="node-pool"]')).toHaveCount(0)
  await expect(gpu.locator('[title*="non-shared"]')).toHaveCount(0)
  await expect(gpu).not.toContainText('污点')
  await expect(gpu).not.toContainText('non-shared')

  // 资源水位与持有者（节点卡既有能力保留）
  await expect(gpu).toContainText('CPU')
  await expect(gpu).toContainText('32 核')
  await expect(gpu).toContainText('内存')
  await expect(gpu).toContainText('32 GiB')
  await expect(gpu).toContainText('已用 96 GiB / 128 GiB')
  await expect(gpu).not.toContainText('剩余 CPU')
  await expect(gpu).not.toContainText('剩余内存')
  const gpuUtil = gpu.getByTestId('pool-node-util-gpu-1')
  await expect(gpuUtil).toHaveAttribute('data-ratio', '1')
  await expect(gpuUtil).toHaveAttribute('aria-label', /总体利用率 100%/)
  await expect(gpuUtil).toContainText('100%')
  const gpuUtilTitle = (await gpuUtil.getAttribute('title')) ?? ''
  expect(gpuUtilTitle).toContain('最大值')
  expect(gpuUtilTitle).toContain('nvidia.com/gpu')

  const gpuAcc = gpu.getByTestId('pool-node-acc-gpu-1-nvidia.com/gpu')
  await expect(gpuAcc).toContainText('gpu')
  await expect(gpuAcc).not.toContainText('nvidia.com/gpu')
  await expect(gpuAcc.locator('[title="nvidia.com/gpu"]')).toHaveCount(1)
  await expect(gpuAcc).not.toContainText('待上报')
  await expect(gpuAcc).not.toContainText('空闲卡')
  await expect(gpuAcc).toContainText('ai-training/llm-train-0')
  await expect(gpuAcc).toContainText('×8')
  await expect(gpuAcc.locator('[title*="ai-training/llm-train-0"]').first()).toHaveAttribute('title', /请求 8 卡/)
  // 卡块图例由节点区统一展示（不再每张卡重复一行）；空闲 / 已占用 / 不可用三态都在
  const legend = nodes.getByText('不可用', { exact: true }).first()
  await expect(legend).toBeVisible()
  const gpuBlocks = gpuAcc.getByTestId('pool-card-blocks')
  await expect(gpuBlocks).toHaveCount(1)
  await expect(gpuBlocks).toHaveAttribute('role', 'img')
  await expect(gpuBlocks).toHaveAttribute('aria-label', /空闲 0 张，已占用 8 张，不可用 0 张，共 8 张/)
  await expect(gpuBlocks.locator('span[title]')).toHaveCount(8)
  await expect(gpu).toContainText('2Mi')
  await expect(gpu).toContainText('3.8 GiB / 4 GiB')
  await expect(gpu.getByTestId('pool-node-numa-gpu-1')).toHaveCount(0)

  // npu-1：只一种 Ascend910C；持有者摘要与 4 档大页
  const npu1 = page.getByTestId('pool-node-card-npu-1')
  await expect(npu1.getByTestId('pool-node-ip-npu-1')).toHaveText('10.0.0.11')
  await expect(npu1.getByTestId('pool-node-util-npu-1')).toHaveAttribute('data-ratio', '0.6875')
  await expect(npu1.getByTestId('pool-node-util-npu-1')).toHaveAttribute('aria-label', /总体利用率 69%/)
  await expect(npu1.getByTestId('pool-node-acc-npu-1-huawei.com/Ascend910')).toHaveCount(0)
  const npu1c = npu1.getByTestId('pool-node-acc-npu-1-huawei.com/Ascend910C')
  await expect(npu1c.getByTestId('pool-card-blocks')).toHaveAttribute('aria-label', /空闲 5 张，已占用 3 张/)
  await expect(npu1c).toContainText('genet-xl/deepseek-c-0')
  await expect(npu1c).toContainText('×1')
  await expect(npu1c).toContainText('等 3 个持有者')
  await expect(npu1c.getByTestId('pool-card-blocks').locator('span[title]')).toHaveCount(8)
  await expect(npu1.getByTestId('pool-node-hugepages-npu-1')).toContainText('64Ki')
  await expect(npu1.getByTestId('pool-node-hugepages-npu-1')).toContainText('2Mi')
  await expect(npu1.getByTestId('pool-node-hugepages-npu-1')).toContainText('32Mi')
  await expect(npu1.getByTestId('pool-node-hugepages-npu-1')).toContainText('1Gi')
  await expect(npu1.getByTestId('pool-node-hugepages-npu-1')).toContainText('192 MiB')
  await expect(npu1.getByTestId('pool-node-hugepages-npu-1')).toContainText('13 GiB')

  // npu-8：内部污点被隐藏，只剩用户污点 → 「污点 1」；hugepages=[] 时整块不显示
  const npu8 = page.getByTestId('pool-node-card-npu-8')
  await expect(npu8).toContainText('污点 1')
  await expect(npu8.locator('[title*="node.kubernetes.io/unschedulable:NoSchedule"]')).toHaveCount(1)
  await expect(npu8.locator('[title*="genet.io/non-shared-pool"]')).toHaveCount(0)
  await expect(npu8).not.toContainText('non-shared')
  await expect(npu8.getByTestId('pool-node-hugepages-npu-8')).toHaveCount(0)
  await expect(npu8.getByTestId('pool-node-numa-npu-8')).toHaveCount(0)
  await expect(npu8.getByTestId('pool-card-blocks')).toHaveAttribute('aria-label', /空闲 7 张，已占用 1 张/)
  await expect(npu8.getByTestId('pool-node-ip-npu-8')).toHaveText('10.0.0.18')

  // 节点区块内不出现共享池 / 调度措辞
  const nodesText = await nodes.innerText()
  for (const word of ['可分配', '槽位', '每卡最多', '自动调度', '选节点', '份额', '已占 ', '污点 3', 'non-shared', '待上报', '未上报', '剩余 CPU', '剩余内存']) {
    expect(nodesText, `节点区块不应出现「${word}」`).not.toContain(word)
  }
})

test('④ 服务列表：每服务一张资源可视化卡，外部阻塞只保留在服务行与抽屉', async ({ page }) => {
  await openClusters(page)

  const services = page.getByTestId('pool-services')
  await expect(services).toBeVisible()
  await expect(services.getByTestId('pool-services-heading')).toContainText('服务')
  await expect(services.getByTestId('pool-services-heading')).toContainText('共 4 个 · 就绪 4 · 阻塞 1')
  await expect(page.getByTestId('pool-service-row')).toHaveCount(4)
  // 不再是表格；旧的汇总条也在移除清单里
  await expect(services.locator('table')).toHaveCount(0)
  await expect(page.getByTestId('pool-service-usage')).toHaveCount(0)
  await expect(services).not.toContainText('Pod requests')

  // 阻塞中的外部服务：Badge + hint + 端点说明；尚未调度到池节点 → 不造 0
  const blockedRow = page.getByTestId('pool-service-row').filter({ hasText: 'qwen3-32b-abc12' })
  await expect(blockedRow).toBeVisible()
  const badge = blockedRow.getByTestId('pool-blocked-badge')
  await expect(badge).toBeVisible()
  await expect(badge).toContainText('节点资源')
  await expect(blockedRow).toContainText('需要 8 张 Ascend910，当前 8 个节点都无法提供')
  await expect(blockedRow).toContainText('外部')
  await expect(blockedRow).toContainText('服务地址受阻')
  await expect(blockedRow).toContainText('waiting for gpu')
  await expect(blockedRow).toContainText('Pod 0/1')
  await expect(blockedRow.getByTestId('pool-service-usage-qwen3-32b-abc12')).toHaveCount(0)
  await expect(blockedRow.getByTestId('pool-service-cpu-qwen3-32b-abc12')).toHaveCount(0)

  // deepseek-c：CPU 44 核 / 704 核、内存 76.5 GiB / 1408 GiB、Ascend910C ×3 卡 → 3 个已占用色块
  const deepseekRow = page.getByTestId('pool-service-row').filter({ hasText: 'deepseek-c' }).filter({ hasNotText: 'deepseek-c-' })
  await expect(deepseekRow).toContainText('服务地址就绪')
  await expect(deepseekRow).toContainText('Pod 2/3')
  const deepseekUsage = deepseekRow.getByTestId('pool-service-usage-deepseek-c')
  await expect(deepseekUsage).toBeVisible()
  await expect(deepseekUsage).toContainText('CPU')
  await expect(deepseekUsage).toContainText('44 核')
  await expect(deepseekUsage).toContainText('/ 704 核')
  await expect(deepseekUsage).toContainText('内存')
  await expect(deepseekUsage).toContainText('76.5 GiB')
  await expect(deepseekUsage).toContainText('/ 1408 GiB')
  await expect(deepseekUsage).toContainText('Ascend910C')
  await expect(deepseekUsage).toContainText('×3 卡')
  await expect(deepseekUsage).toContainText('3 个 Pod · 2 就绪 · 1 个节点')
  await expect(deepseekUsage.getByText('npu-1', { exact: true })).toBeVisible()
  const deepseekCpu = deepseekUsage.getByTestId('pool-service-cpu-deepseek-c')
  await expect(deepseekCpu).toContainText('6%')
  await expect(deepseekCpu.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '6')
  const deepseekAcc = deepseekUsage.getByTestId('pool-service-acc-deepseek-c-huawei.com/Ascend910C')
  await expect(deepseekAcc).toContainText('×3 卡')
  const deepseekBlocks = deepseekAcc.getByTestId('pool-service-acc-blocks')
  await expect(deepseekBlocks).toHaveAttribute('role', 'img')
  await expect(deepseekBlocks).toHaveAttribute('aria-label', /Ascend910C 已占用 3 张/)
  await expect(deepseekBlocks.locator('span[title]')).toHaveCount(3)
  await expect(deepseekUsage.getByTestId('pool-service-acc-blocks').locator('span[title]')).toHaveCount(3)

  // glm：Ascend950 ×6 卡 → 6 个色块；CPU/内存条同样以池节点总量为分母
  const glmRow = page.getByTestId('pool-service-row').filter({ hasText: 'glm' }).filter({ hasNotText: 'glm-' })
  const glmUsage = glmRow.getByTestId('pool-service-usage-glm')
  await expect(glmUsage).toContainText('CPU')
  await expect(glmUsage).toContainText('52 核')
  await expect(glmUsage).toContainText('内存')
  await expect(glmUsage).toContainText('80.5 GiB')
  await expect(glmUsage).toContainText('Ascend950')
  await expect(glmUsage).toContainText('×6 卡')
  await expect(glmUsage.getByTestId('pool-service-acc-glm-huawei.com/Ascend950').locator('span[title]')).toHaveCount(6)
  await expect(glmUsage).toContainText('3 个 Pod · 3 就绪 · 1 个节点')

  // qwen3-32b-prod：8 Pod / 8 节点 / Ascend910 ×8 卡；节点 chip 缩略为前 4 个 + 「+4 个节点」tooltip
  const prodRow = page.getByTestId('pool-service-row').filter({ hasText: 'qwen3-32b-prod' })
  await expect(prodRow).toContainText('服务地址就绪')
  await expect(prodRow).toContainText('http://10.0.1.22:8000/v1')
  await expect(prodRow).toContainText('Pod 8/8')
  const qwenUsage = prodRow.getByTestId('pool-service-usage-qwen3-32b-prod')
  await expect(qwenUsage).toContainText('CPU')
  await expect(qwenUsage).toContainText('160 核')
  await expect(qwenUsage).toContainText('内存')
  await expect(qwenUsage).toContainText('324 GiB')
  await expect(qwenUsage).toContainText('Ascend910')
  await expect(qwenUsage).toContainText('×8 卡')
  await expect(qwenUsage).toContainText('8 个 Pod · 8 就绪 · 8 个节点')
  for (const chip of ['npu-3', 'npu-4', 'npu-5', 'npu-6']) {
    await expect(qwenUsage.getByText(chip, { exact: true })).toBeVisible()
  }
  await expect(qwenUsage.getByText('+4 个节点', { exact: true })).toHaveAttribute('title', /npu-3.*npu-10/)
  const qwenBlocks = qwenUsage.getByTestId('pool-service-acc-qwen3-32b-prod-huawei.com/Ascend910').getByTestId('pool-service-acc-blocks')
  await expect(qwenBlocks).toHaveAttribute('aria-label', /Ascend910 已占用 8 张/)
  await expect(qwenBlocks.locator('span[title]')).toHaveCount(8)
  expect((await qwenUsage.getAttribute('title')) ?? '').toContain('按 Pod requests 汇总')
  await expect(qwenUsage.getByRole('progressbar')).toHaveCount(2)

  // 服务抽屉（按需加载）：外部阻塞服务的「为什么阻塞」+ 证据
  await blockedRow.click()
  const drawer = page.getByTestId('pool-drawer')
  await expect(drawer).toBeVisible()
  await expect(page.getByRole('dialog')).toContainText('qwen3-32b-abc12')
  await expect(drawer).toContainText('为什么阻塞')
  await expect(drawer.getByTestId('pool-blocked-item')).toContainText('加速卡不足')
  await expect(drawer.getByTestId('pool-service-drawer-usage')).toHaveCount(0)
  await drawer.getByTestId('pool-evidence-toggle').click()
  const evidence = drawer.getByTestId('pool-evidence')
  await expect(evidence).toBeVisible()
  await expect(evidence.locator('li')).toHaveCount(3)
  await expect(evidence).toContainText('[k8s_event]')
  await expect(evidence).toContainText('[podgroup]')
  await expect(evidence).toContainText('[genet_podgroup]')
  await page.keyboard.press('Escape')
  await expect(drawer).toHaveCount(0)

  // 运行中的 qwen3-32b-prod：抽屉给出 8 个 Pod 的池节点资源占用明细
  await prodRow.click()
  await expect(drawer).toBeVisible()
  const serviceUsage = drawer.getByTestId('pool-service-drawer-usage')
  await expect(serviceUsage).toBeVisible()
  await expect(serviceUsage).toContainText('CPU 160 核')
  await expect(serviceUsage).toContainText('内存 324 GiB')
  await expect(serviceUsage).toContainText('Ascend910 ×8 卡')
  await expect(serviceUsage).toContainText('8 个 Pod · 8 就绪 · 8 个节点')
  const usagePods = serviceUsage.getByTestId('pool-service-drawer-usage-pods')
  await expect(usagePods.locator('tbody tr')).toHaveCount(8)
  await expect(usagePods).toContainText('npu-3')
  await expect(usagePods).toContainText('genet-xl/qwen3-32b-prod-pod-3')
  await expect(usagePods).toContainText('Ascend910 ×1 卡')
  await expect(usagePods).toContainText('CPU ×20 核')
  await page.keyboard.press('Escape')
  await expect(drawer).toHaveCount(0)

  // 键盘可达：服务名按钮 focus + Enter 打开同一抽屉
  const glmButton = glmRow.getByRole('button', { name: '查看服务 glm 详情' })
  await glmButton.focus()
  await page.keyboard.press('Enter')
  await expect(drawer).toBeVisible()
  await expect(drawer.getByTestId('pool-service-drawer-usage')).toContainText('Ascend950 ×6 卡')
  await expect(drawer.getByTestId('pool-service-drawer-usage')).toContainText('CPU 52 核')
  await page.keyboard.press('Escape')
  await expect(drawer).toHaveCount(0)
})

test('⑤ 搜索 / 就绪筛选 / 排序（只作用于独占池节点，内部标签不参与搜索）', async ({ page }) => {
  await openClusters(page)
  const search = page.getByTestId('pool-node-search')
  const readiness = page.getByTestId('pool-node-ready-filter')
  const sort = page.getByTestId('pool-node-sort')
  const filterCount = page.getByTestId('pool-node-filter-count')
  const cards = page.locator('[data-testid="pool-node-grid"] > button[data-testid^="pool-node-card-"]')

  // 按节点名搜索
  await search.fill('npu-8')
  await expect(cards).toHaveCount(1)
  await expect(page.getByTestId('pool-node-card-npu-8')).toBeVisible()
  await expect(filterCount).toContainText('1')
  await expect(filterCount).toContainText('11')

  // 按 IP 搜索
  await search.fill('10.0.0.15')
  await expect(cards).toHaveCount(1)
  await expect(page.getByTestId('pool-node-card-npu-5')).toBeVisible()

  // 按设备类型搜索（short，大小写不敏感）
  await search.fill('ascend950')
  await expect(cards).toHaveCount(1)
  await expect(page.getByTestId('pool-node-card-npu-2')).toBeVisible()
  await search.fill('GPU')
  await expect(cards).toHaveCount(1)
  await expect(page.getByTestId('pool-node-card-gpu-1')).toBeVisible()
  await search.fill('huawei.com/Ascend910C')
  await expect(cards).toHaveCount(1)
  await expect(page.getByTestId('pool-node-card-npu-1')).toBeVisible()

  // 按用户可见的池标签搜索（genet-exclusive 仍在 genet.io/pool 中）
  await search.fill('genet-exclusive')
  await expect(cards).toHaveCount(11)

  // 内部 node-pool / 内部污点不参与搜索：查 non-shared 无结果（不是泄漏内部术语）
  await search.fill('non-shared')
  await expect(cards).toHaveCount(0)
  await expect(page.getByTestId('pool-nodes-filter-empty')).toBeVisible()

  // 无结果：明确空态，不是「没有池节点」，且无「0 卡」
  await search.fill('zzz-no-such-node')
  await expect(cards).toHaveCount(0)
  await expect(page.getByTestId('pool-nodes-filter-empty')).toBeVisible()
  await expect(page.getByTestId('pool-nodes-filter-empty')).toContainText('没有符合筛选条件的节点')
  await expect(page.getByTestId('pool-nodes-empty')).toHaveCount(0)
  await expect(page.getByTestId('pool-nodes-k8s-down')).toHaveCount(0)
  expect(await page.locator('body').innerText()).not.toContain('0 卡')

  // 清除筛选 → 回到 11 张卡，输入框清空
  await page.getByTestId('pool-nodes-clear-filter').click()
  await expect(cards).toHaveCount(11)
  await expect(search).toHaveValue('')

  // 就绪筛选：mock 全部就绪；筛选「未就绪」→ 无结果空态；筛选「已就绪」→ 11
  await readiness.selectOption('ready')
  await expect(cards).toHaveCount(11)
  await readiness.selectOption('not-ready')
  await expect(cards).toHaveCount(0)
  await expect(page.getByTestId('pool-nodes-filter-empty')).toContainText('没有符合筛选条件的节点')
  await page.getByTestId('pool-nodes-clear-filter').click()
  await expect(cards).toHaveCount(11)
  await expect(readiness).toHaveValue('all')
  await readiness.selectOption('all')
  await expect(cards).toHaveCount(11)

  // 排序：默认名称（自然序）
  expect(await cardOrder(page)).toEqual(ALL_NODES)
  // 利用率从高到低：gpu-1(100%) → npu-2(81%) → npu-1(69%) → npu-3..10(32%，按名称自然序)
  await sort.selectOption('util-desc')
  expect(await cardOrder(page)).toEqual(['gpu-1', 'npu-2', 'npu-1', 'npu-3', 'npu-4', 'npu-5', 'npu-6', 'npu-7', 'npu-8', 'npu-9', 'npu-10'])
  await expect(cards.first()).toHaveAttribute('data-testid', 'pool-node-card-gpu-1')
  // 空闲卡从少到多：gpu-1(0) → npu-2(2) → npu-1(5) → npu-3..10(7)
  await sort.selectOption('idle-asc')
  expect(await cardOrder(page)).toEqual(['gpu-1', 'npu-2', 'npu-1', 'npu-3', 'npu-4', 'npu-5', 'npu-6', 'npu-7', 'npu-8', 'npu-9', 'npu-10'])
  // 空闲卡从多到少：npu-3..10(7) → npu-1(5) → npu-2(2) → gpu-1(0)
  await sort.selectOption('idle-desc')
  expect(await cardOrder(page)).toEqual(['npu-3', 'npu-4', 'npu-5', 'npu-6', 'npu-7', 'npu-8', 'npu-9', 'npu-10', 'npu-1', 'npu-2', 'gpu-1'])
  await expect(cards.last()).toHaveAttribute('data-testid', 'pool-node-card-gpu-1')
  // 回到名称排序
  await sort.selectOption('name')
  expect(await cardOrder(page)).toEqual(ALL_NODES)
})

test('⑥ 卡片 ↔ 矩阵切换后数据一致，筛选对两种视图同时生效，矩阵同样隐藏内部污点', async ({ page }) => {
  await openClusters(page)
  const cards = page.locator('[data-testid="pool-node-grid"] > button[data-testid^="pool-node-card-"]')
  const toggle = page.getByTestId('pool-view-toggle')

  // 默认卡片：11 张；矩阵按需加载，尚未挂载
  await expect(cards).toHaveCount(11)
  await expect(page.getByTestId('pool-node-resources')).toHaveCount(0)

  // 切到矩阵：每节点可用 / 总量，11 行
  await toggle.getByRole('button', { name: '矩阵' }).click()
  const matrix = page.getByTestId('pool-node-resources')
  await expect(matrix).toBeVisible()
  await expect(matrix).toContainText('11 个节点')
  await expect(matrix.locator('tbody tr')).toHaveCount(11)
  await expect(page.getByTestId('pool-node-grid')).toHaveCount(0)
  await expect(page.getByTestId('pool-node-gpu-1')).toBeVisible()
  await expect(page.getByTestId('pool-node-gpu-1-nvidia.com/gpu')).toContainText('/ 8')
  await expect(page.getByTestId('pool-node-gpu-1-nvidia.com/gpu')).toContainText('0')
  await expect(page.getByTestId('pool-node-npu-1-huawei.com/Ascend910C')).toContainText('5')
  await expect(page.getByTestId('pool-node-npu-2-huawei.com/Ascend950')).toContainText('2')
  // npu-8 只显示用户污点 1 条；内部污点不在矩阵里出现
  await expect(page.getByTestId('pool-node-npu-8')).toContainText('污点 1')
  await expect(page.getByTestId('pool-node-npu-8')).toContainText('10.0.0.18')
  await expect(page.getByTestId('pool-node-gpu-1')).not.toContainText('污点')
  await expect(matrix.locator('[title*="genet.io/non-shared-pool"]')).toHaveCount(0)
  await expect(matrix.locator('[title*="node-pool"]')).toHaveCount(0)

  // 切回卡片：仍 11 张
  await toggle.getByRole('button', { name: '卡片' }).click()
  await expect(page.getByTestId('pool-node-grid')).toBeVisible()
  await expect(cards).toHaveCount(11)
  await expect(page.getByTestId('pool-node-resources')).toHaveCount(0)

  // 搜索 Ascend950 → 仅 npu-2；切矩阵仍只有这一个节点
  await page.getByTestId('pool-node-search').fill('Ascend950')
  await expect(cards).toHaveCount(1)
  await expect(page.getByTestId('pool-node-card-npu-2')).toBeVisible()
  await toggle.getByRole('button', { name: '矩阵' }).click()
  await expect(page.getByTestId('pool-node-count')).toContainText('1 个节点')
  await expect(page.getByTestId('pool-node-npu-2')).toBeVisible()
  await expect(page.getByTestId('pool-node-gpu-1')).toHaveCount(0)
  await expect(page.getByTestId('pool-node-npu-2-huawei.com/Ascend950')).toContainText('/ 8')

  // 切回卡片并清空搜索 → 11 张
  await toggle.getByRole('button', { name: '卡片' }).click()
  await expect(cards).toHaveCount(1)
  await page.getByTestId('pool-nodes-clear-filter-inline').click()
  await expect(cards).toHaveCount(11)
})

test('⑦ 节点详情抽屉：保留资源 / 加速卡 / 大页 / Pods / 关联服务，移除阻塞与队列区', async ({ page }) => {
  await openClusters(page)

  const gpuCard = page.getByTestId('pool-node-card-gpu-1')
  await gpuCard.click()
  const drawer = page.getByTestId('pool-node-drawer')
  await expect(drawer).toBeVisible()
  await expect(page.getByRole('dialog')).toContainText('gpu-1')

  // 身份：池类型显示中文「独占池」；内部标签与无污点占位不展示
  const identity = drawer.getByTestId('pool-node-drawer-identity')
  await expect(identity).toContainText('10.0.0.10')
  await expect(identity).toContainText('已就绪')
  await expect(identity).toContainText('独占池')
  await expect(identity).not.toContainText('genet.io/pool-type=exclusive')
  await expect(identity).not.toContainText('genet.io/pool=genet-exclusive')
  await expect(identity).not.toContainText('non-shared')
  await expect(identity).not.toContainText('node-pool')
  await expect(identity).not.toContainText('无污点')
  await expect(identity).not.toContainText('队列')

  // 资源明细表：CPU / 内存 / GPU 的已用、总量、可用与利用率
  const resources = drawer.getByTestId('pool-node-drawer-resources')
  await expect(resources).toBeVisible()
  await expect(resources).toContainText('nvidia.com/gpu')
  await expect(resources).toContainText('32 核')
  await expect(resources).toContainText('64 核')
  await expect(resources).toContainText('96 GiB')
  await expect(resources).toContainText('128 GiB')
  await expect(resources).toContainText('100%')

  // 加速卡：图示卡块 + 持有者；不再重复计数/待上报说明
  const acc = drawer.getByTestId('pool-node-drawer-acc-nvidia.com/gpu')
  await expect(acc).toBeVisible()
  await expect(acc).not.toContainText('待上报')
  await expect(acc).not.toContainText('空闲卡')
  await expect(acc).not.toContainText('按 Pod 请求汇总')
  await expect(acc.getByTestId('pool-card-blocks')).toHaveAttribute('aria-label', /空闲 0 张，已占用 8 张，不可用 0 张，共 8 张/)
  await expect(acc).toContainText('ai-training/llm-train-0')
  await expect(acc).toContainText('llm-train')
  await expect(acc.getByTestId('pool-card-blocks').locator('span[title]')).toHaveCount(8)

  // 大页（bytes 格式化）；NUMA 未上报时整块不显示
  await expect(drawer.getByTestId('pool-node-drawer-hugepages')).toContainText('2Mi')
  await expect(drawer.getByTestId('pool-node-drawer-hugepages')).toContainText('3.8 GiB')
  await expect(drawer.getByTestId('pool-node-drawer-hugepages')).toContainText('256 MiB')
  await expect(drawer.getByTestId('pool-node-drawer-numa')).toHaveCount(0)

  // 该节点 Pods：阶段 / release / 请求（含加速卡请求 gpu ×8 卡）
  const pods = drawer.getByTestId('pool-node-drawer-pods')
  await expect(pods).toBeVisible()
  await expect(pods.getByTestId('pool-node-pod-row')).toHaveCount(1)
  await expect(pods).toContainText('ai-training')
  await expect(pods).toContainText('llm-train-0')
  await expect(pods).toContainText('Running')
  await expect(pods).toContainText('gpu ×8 卡')

  // 关联服务：gpu-1 的 pod/release 不匹配任何服务 → 如实说明「未关联」
  await expect(drawer.getByTestId('pool-node-drawer-services')).toContainText('未关联到服务')
  // 阻塞 / 队列 / PodGroup 区已从节点详情彻底移除（页面不渲染、也不请求对应数据）
  await expect(drawer.getByTestId('pool-node-drawer-blocked')).toHaveCount(0)
  await expect(drawer.getByTestId('pool-node-drawer-queue')).toHaveCount(0)
  await expect(drawer.getByTestId('pool-node-drawer-podgroup')).toHaveCount(0)
  await expect(drawer).not.toContainText('阻塞原因')
  await expect(drawer).not.toContainText('队列关系')
  await expect(drawer).not.toContainText('PodGroup')
  await expect(drawer.locator('[title*="genet.io/non-shared-pool"]')).toHaveCount(0)

  // Esc 关闭并把焦点还给触发卡片（Drawer 的焦点归还）
  await page.keyboard.press('Escape')
  await expect(drawer).toHaveCount(0)
  await expect(gpuCard).toBeFocused()

  // 键盘打开 npu-1 详情：Enter 触发（npu-1 = Ascend910C 专属节点，Pod 全部属于 deepseek-c）
  const npu1Card = page.getByTestId('pool-node-card-npu-1')
  await npu1Card.focus()
  await page.keyboard.press('Enter')
  await expect(drawer).toBeVisible()
  await expect(page.getByRole('dialog')).toContainText('npu-1')

  // npu-1 Pods：3 个（deepseek-c-0 / deepseek-c-1 / deepseek-c-2），Pending 的等待原因与加速卡请求
  const npuPods = drawer.getByTestId('pool-node-drawer-pods')
  await expect(npuPods.getByTestId('pool-node-pod-row')).toHaveCount(3)
  await expect(npuPods).toContainText('deepseek-c-0')
  await expect(npuPods).toContainText('deepseek-c-1')
  await expect(npuPods).toContainText('deepseek-c-2')
  await expect(npuPods).toContainText('ContainerCreating')
  await expect(npuPods).toContainText('Ascend910C ×1 卡')
  await expect(npuPods).not.toContainText('Ascend910 ×1 卡')
  // npu-1 加速卡详情：只有 910C 一种；持有者 3 个 Pod（按 Pod 请求汇总，各 1 卡）
  const npu1C = drawer.getByTestId('pool-node-drawer-acc-huawei.com/Ascend910C')
  await expect(npu1C).toContainText('genet-xl/deepseek-c-0')
  await expect(npu1C).toContainText('genet-xl/deepseek-c-1')
  await expect(npu1C).toContainText('genet-xl/deepseek-c-2')
  await expect(npu1C.locator('tbody tr')).toHaveCount(3)
  await expect(drawer.getByTestId('pool-node-drawer-acc-huawei.com/Ascend910')).toHaveCount(0)
  // npu-1 的 Pod 都带 release=deepseek-c → 关联到 deepseek-c 服务
  await expect(drawer.getByTestId('pool-node-drawer-services')).toContainText('deepseek-c')
  // 关闭 npu-1 抽屉（按钮）；焦点回到触发卡片
  await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click()
  await expect(drawer).toHaveCount(0)
  await expect(npu1Card).toBeFocused()

  // npu-8：详情同样隐藏内部污点，只展示用户污点
  const npu8Card = page.getByTestId('pool-node-card-npu-8')
  await npu8Card.click()
  await expect(drawer).toBeVisible()
  const npu8Identity = drawer.getByTestId('pool-node-drawer-identity')
  await expect(npu8Identity).toContainText('node.kubernetes.io/unschedulable:NoSchedule')
  await expect(npu8Identity).not.toContainText('genet.io/non-shared-pool')
  await expect(npu8Identity).not.toContainText('node-pool')
  await expect(drawer.locator('[title*="genet.io/non-shared-pool"]')).toHaveCount(0)
  // 大页未上报 → 整块不显示
  await expect(drawer.getByTestId('pool-node-drawer-hugepages')).toHaveCount(0)
  await expect(drawer.getByTestId('pool-node-drawer-numa')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(drawer).toHaveCount(0)

  // npu-3 = Ascend910 节点，只跑 qwen3-32b-prod（一节点一种卡、一部署一种卡型）
  const npu3Card = page.getByTestId('pool-node-card-npu-3')
  await npu3Card.click()
  await expect(drawer).toBeVisible()
  const npu3Pods = drawer.getByTestId('pool-node-drawer-pods')
  await expect(npu3Pods.getByTestId('pool-node-pod-row')).toHaveCount(1)
  await expect(npu3Pods).toContainText('qwen3-32b-prod-pod-3')
  await expect(npu3Pods).toContainText('qwen3-32b-prod')
  await expect(npu3Pods).toContainText('Ascend910 ×1 卡')
  await expect(npu3Pods).not.toContainText('Ascend910C')
  // 关联服务：按 pod.release 精确匹配到 qwen3-32b-prod（不再误配阻塞中的 qwen3-32b-abc12）
  const related = drawer.getByTestId('pool-node-drawer-services')
  await expect(related).toContainText('qwen3-32b-prod')
  await expect(related).not.toContainText('qwen3-32b-abc12')
  await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click()
  await expect(drawer).toHaveCount(0)
  await expect(npu3Card).toBeFocused()
})

test('⑧ 独占池节点过滤：只展示独占池节点；无标签的保留；全部是共享池节点时给专门空态', async ({ page }) => {
  await openClusters(page)
  await page.evaluate(async () => {
    // 直接改应用正在用的 api 门面（mock 模块可能被 Vite HMR 加上 ?t= 查询而出现第二个实例）。
    const mod = (await import('/src/api/index.ts')) as unknown as {
      api: { getPool: () => Promise<Record<string, unknown>> }
    }
    const original = mod.api.getPool.bind(mod.api)
    mod.api.getPool = async () => {
      const data = (await original()) as {
        pool: { nodes: { total: number; ready: number; items: Array<Record<string, unknown>> } }
      }
      const base = data.pool.nodes.items[0]
      const mk = (name: string, pool_labels: Record<string, string> | undefined, taints: string[]) => ({
        ...base,
        name,
        ip: '10.0.0.99',
        pool_labels,
        taints,
        resources: [],
        accelerators: [],
        hugepages: [],
        numa: { reported: false, zones: [] },
        pods: [],
        ready: true,
      })
      data.pool.nodes.items = [
        ...data.pool.nodes.items,
        mk('shared-1', { 'genet.io/pool-type': 'shared', 'genet.io/node-pool': 'shared' }, ['genet.io/non-shared-pool=true:NoSchedule']),
        mk('shared-2', { 'genet.io/pool-type': 'shared' }, []),
        mk('node-pool-exclusive', { 'genet.io/node-pool': 'non-shared' }, ['genet.io/non-shared-pool=true:NoSchedule']),
        mk('legacy-unknown', undefined, []),
      ]
      data.pool.nodes.total = data.pool.nodes.items.length
      data.pool.nodes.ready = data.pool.nodes.items.length
      return data
    }
  })
  await page.getByTestId('clusters-refresh').click()

  // 共享池节点（pool-type=shared）被隐藏；node-pool=non-shared 与无法判定的无标签节点保留
  await expect(page.getByTestId('pool-node-card-node-pool-exclusive')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('pool-node-card-legacy-unknown')).toBeVisible()
  await expect(page.getByTestId('pool-node-card-shared-1')).toHaveCount(0)
  await expect(page.getByTestId('pool-node-card-shared-2')).toHaveCount(0)
  await expect(page.locator('[data-testid="pool-node-grid"] > button[data-testid^="pool-node-card-"]')).toHaveCount(13)
  await expect(page.getByTestId('pool-node-filter-count')).toContainText(/13\s*\/\s*13/)
  // node-pool-exclusive 的内部标签不显示，回退显示「独占池」
  await expect(page.getByTestId('pool-node-card-node-pool-exclusive')).toContainText('独占池')
  await expect(page.getByTestId('pool-node-card-node-pool-exclusive')).not.toContainText('non-shared')
  await expect(page.getByTestId('pool-node-card-legacy-unknown')).toContainText('独占池')

  // 再进一步：如果池里只有共享池节点，给「没有独占池节点」而不是「池内没有可用节点」
  await page.evaluate(async () => {
    const mod = (await import('/src/api/index.ts')) as unknown as {
      api: { getPool: () => Promise<Record<string, unknown>> }
    }
    const current = mod.api.getPool.bind(mod.api)
    mod.api.getPool = async () => {
      const data = (await current()) as {
        pool: { nodes: { total: number; ready: number; items: Array<{ name: string }> } }
      }
      data.pool.nodes.items = data.pool.nodes.items.filter((node) => node.name.startsWith('shared-'))
      data.pool.nodes.total = data.pool.nodes.items.length
      data.pool.nodes.ready = data.pool.nodes.items.length
      return data
    }
  })
  await page.getByTestId('clusters-refresh').click()
  const noExclusive = page.getByTestId('pool-nodes-no-exclusive')
  await expect(noExclusive).toBeVisible({ timeout: 15_000 })
  await expect(noExclusive).toContainText('没有独占池节点')
  await expect(noExclusive).toContainText('当前池登记的节点都不是独占池节点')
  await expect(page.getByTestId('pool-nodes-empty')).toHaveCount(0)
  await expect(page.getByTestId('pool-node-grid')).toHaveCount(0)
  await expect(page.getByTestId('pool-node-toolbar')).toHaveCount(0)
  // 共享池节点仍不应出现
  expect(await page.locator('body').innerText()).not.toContain('shared-1')
})

test('⑨ 未知值：资源 / 卡分布为 -1 时显示「—」，不显示待上报占位，不造 0', async ({ page }) => {
  await openClusters(page)
  await page.evaluate(async () => {
    const mod = (await import('/src/api/index.ts')) as unknown as {
      api: { getPool: () => Promise<Record<string, unknown>> }
    }
    const original = mod.api.getPool.bind(mod.api)
    mod.api.getPool = async () => {
      const data = (await original()) as {
        pool: {
          nodes: {
            items: Array<{
              name: string
              resources: Array<Record<string, unknown>>
              accelerators: Array<Record<string, unknown>>
            }>
            selector_warning?: string
          }
        }
      }
      const gpu = data.pool.nodes.items.find((node) => node.name === 'gpu-1')
      if (gpu) {
        gpu.resources = gpu.resources.map((resource) => ({ ...resource, used: -1, available: -1 }))
        gpu.accelerators = gpu.accelerators.map((acc) => ({ ...acc, idle: -1, allocated: -1, unavailable: -1 }))
      }
      data.pool.nodes.selector_warning = '未配置节点选择规则，按池标签自动识别'
      return data
    }
  })
  await page.getByTestId('clusters-refresh').click()

  const gpu = page.getByTestId('pool-node-card-gpu-1')
  const ring = gpu.getByTestId('pool-node-util-gpu-1')
  await expect(ring).not.toHaveAttribute('data-ratio', '1', { timeout: 15_000 })
  await expect(ring).not.toHaveAttribute('data-ratio')
  await expect(ring).toContainText('—')
  await expect(ring).toHaveAttribute('aria-label', /总体利用率未知/)
  const gpuText = await gpu.innerText()
  expect(gpuText).not.toContain('0 卡')
  await expect(gpu).toContainText('CPU')
  await expect(gpu).not.toContainText('待上报')
  await expect(gpu).not.toContainText('未上报')
  await expect(gpu.getByTestId('pool-node-acc-gpu-1-nvidia.com/gpu').getByTestId('pool-card-blocks')).toHaveCount(0)
  // 自动识别池节点的警告从已删除的设备区迁到节点区，语义不丢
  const warning = page.getByTestId('pool-selector-warning')
  await expect(warning).toBeVisible()
  await expect(warning).toContainText('自动识别池节点')
  await expect(warning).toContainText('未配置节点选择规则，按池标签自动识别')
})

test('⑩ 懒加载：首屏不请求节点详情 / 矩阵 / 服务抽屉 / 原始 JSON，打开时才按需加载', async ({ page }) => {
  const loaded: string[] = []
  page.on('request', (request) => {
    const url = request.url()
    for (const name of ['NodeDetailDrawer', 'NodeMatrix', 'ServiceDrawer', 'RawJsonViewer']) {
      if (url.includes(name)) loaded.push(`${name} ${url}`)
    }
  })
  const namesLoaded = (name: string) => loaded.filter((entry) => entry.startsWith(`${name} `)).length

  await openClusters(page)
  await expect(page.getByTestId('pool-node-grid')).toBeVisible()
  // 给 dev server 一点时间：首屏不应有延迟预取
  await page.waitForTimeout(500)
  expect(namesLoaded('NodeDetailDrawer'), '首屏不应加载节点详情 chunk').toBe(0)
  expect(namesLoaded('NodeMatrix'), '首屏不应加载矩阵 chunk').toBe(0)
  expect(namesLoaded('ServiceDrawer'), '首屏不应加载服务抽屉 chunk').toBe(0)
  expect(namesLoaded('RawJsonViewer'), '首屏不应加载原始 JSON chunk').toBe(0)

  // 打开节点详情 → 仅加载 NodeDetailDrawer
  await page.getByTestId('pool-node-card-gpu-1').click()
  await expect(page.getByTestId('pool-node-drawer')).toBeVisible()
  await expect.poll(() => namesLoaded('NodeDetailDrawer')).toBeGreaterThan(0)
  expect(namesLoaded('NodeMatrix')).toBe(0)
  expect(namesLoaded('ServiceDrawer')).toBe(0)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('pool-node-drawer')).toHaveCount(0)

  // 切到矩阵 → 才加载 NodeMatrix
  await page.getByTestId('pool-view-toggle').getByRole('button', { name: '矩阵' }).click()
  await expect(page.getByTestId('pool-node-resources')).toBeVisible()
  await expect.poll(() => namesLoaded('NodeMatrix')).toBeGreaterThan(0)
  expect(namesLoaded('ServiceDrawer')).toBe(0)

  // 回到卡片，打开服务抽屉 → 才加载 ServiceDrawer；原始 JSON 仍未加载
  await page.getByTestId('pool-view-toggle').getByRole('button', { name: '卡片' }).click()
  await expect(page.getByTestId('pool-node-grid')).toBeVisible()
  await page.getByTestId('pool-service-row').filter({ hasText: 'qwen3-32b-prod' }).click()
  await expect(page.getByTestId('pool-drawer')).toBeVisible()
  await expect.poll(() => namesLoaded('ServiceDrawer')).toBeGreaterThan(0)
  expect(namesLoaded('RawJsonViewer'), '抽屉打开本身不应触发 CodeMirror chunk').toBe(0)
  // 打开抽屉也没有发 /podgroups 或 /blocked（这些已不在集群页）
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('pool-drawer')).toHaveCount(0)
})

test('⑪ 窄屏：节点工具条与卡片不横向溢出，服务卡片单列可读，抽屉仍可打开', async ({ page }) => {
  await page.setViewportSize({ width: 430, height: 900 })
  await openClusters(page)

  const toolbar = page.getByTestId('pool-node-toolbar')
  await expect(toolbar).toBeVisible()
  await expect(page.getByTestId('pool-node-search')).toBeVisible()
  await expect(page.getByTestId('pool-node-ready-filter')).toBeVisible()
  await expect(page.getByTestId('pool-node-sort')).toBeVisible()
  const box = await toolbar.boundingBox()
  expect(box).not.toBeNull()
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(430)
  const overflow = await toolbar.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    left: el.getBoundingClientRect().left,
    right: el.getBoundingClientRect().right,
  }))
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1)
  expect(overflow.left).toBeGreaterThanOrEqual(0)
  expect(overflow.right).toBeLessThanOrEqual(430)

  // 窄屏下卡片网格单列且整卡可点（键盘 Enter 打开抽屉）
  const card = page.getByTestId('pool-node-card-gpu-1')
  await expect(card).toBeVisible()
  const cardBox = await card.boundingBox()
  expect(cardBox).not.toBeNull()
  expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(430)

  // 资源池卡与其中各区块都不横向溢出
  const panelOverflow = await page.getByTestId('pool-panel').evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    left: el.getBoundingClientRect().left,
    right: el.getBoundingClientRect().right,
  }))
  expect(panelOverflow.scrollWidth).toBeLessThanOrEqual(panelOverflow.clientWidth + 1)
  expect(panelOverflow.left).toBeGreaterThanOrEqual(0)
  expect(panelOverflow.right).toBeLessThanOrEqual(430)

  // 服务卡片单列（每张卡宽度不超出视口；两列仅在 xl 生效）
  const rows = page.getByTestId('pool-service-row')
  await expect(rows).toHaveCount(4)
  const firstServiceRow = rows.first()
  await firstServiceRow.scrollIntoViewIfNeeded()
  await expect(firstServiceRow).toBeVisible()
  const rowBox = await firstServiceRow.boundingBox()
  expect(rowBox).not.toBeNull()
  expect(rowBox!.x).toBeGreaterThanOrEqual(0)
  expect(rowBox!.x + rowBox!.width).toBeLessThanOrEqual(430)
  const rowOverflow = await firstServiceRow.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }))
  expect(rowOverflow.scrollWidth).toBeLessThanOrEqual(rowOverflow.clientWidth + 1)
  const firstRowBox = await rows.nth(0).boundingBox()
  const secondRowBox = await rows.nth(1).boundingBox()
  expect(secondRowBox!.y).toBeGreaterThanOrEqual(firstRowBox!.y + firstRowBox!.height - 1)

  await card.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('pool-node-drawer')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('pool-node-drawer')).toHaveCount(0)
})

test('⑪b 宽屏：1600 与 2560 视口一行 4 张节点卡，卡内不溢出、高度紧凑', async ({ page }) => {
  await openClusters(page)
  const cards = page.locator('[data-testid="pool-node-grid"] > button[data-testid^="pool-node-card-"]')
  const grid = page.getByTestId('pool-node-grid')

  for (const width of [1600, 2560]) {
    await page.setViewportSize({ width, height: 1200 })
    await expect(cards).toHaveCount(11)
    const info = await cards.evaluateAll((els) =>
      els.slice(0, 5).map((el) => {
        const rect = el.getBoundingClientRect()
        return {
          top: Math.round(rect.top),
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        }
      }),
    )
    // 前 4 张同一行（top 相同、left 递增），第 5 张换到下一行：1600 / 2K 都一样
    for (let i = 1; i < 4; i += 1) {
      expect(info[i]!.top, `${width}px：第 ${i + 1} 张卡应与第 1 张同行`).toBe(info[0]!.top)
      expect(info[i]!.left).toBeGreaterThan(info[i - 1]!.left)
    }
    expect(info[4]!.top).toBeGreaterThan(info[0]!.top + info[0]!.height - 1)
    for (const box of info) {
      expect(box.scrollWidth, `${width}px：卡内不应横向溢出`).toBeLessThanOrEqual(box.clientWidth + 1)
      expect(box.right).toBeLessThanOrEqual(width)
    }
    const gridOverflow = await grid.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }))
    expect(gridOverflow.scrollWidth).toBeLessThanOrEqual(gridOverflow.clientWidth + 1)

    // 紧凑度：4 列时卡宽约 300px；最高的一张（3 个持有者 + 4 档大页）也明显低于这次改版前的 ~540px
    expect(info[0]!.width, `${width}px：4 列卡宽应约 300px`).toBeLessThanOrEqual(340)
    const heights = await cards.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)))
    expect(Math.max(...heights), `${width}px：节点卡高度应已收紧（当前约 320–390px）`).toBeLessThanOrEqual(420)
    expect(Math.min(...heights)).toBeGreaterThan(240)
  }

  // 恢复 1600：关键读数仍然完整可见（未被省略/裁掉）
  await page.setViewportSize({ width: 1600, height: 1200 })
  const gpu = page.getByTestId('pool-node-card-gpu-1')
  await expect(gpu).toContainText('已用 96 GiB / 128 GiB')
  await expect(gpu.getByTestId('pool-node-acc-gpu-1-nvidia.com/gpu')).toContainText('持有者')
  const npu1Acc = page.getByTestId('pool-node-card-npu-1').getByTestId('pool-node-acc-npu-1-huawei.com/Ascend910C')
  await expect(npu1Acc).toContainText('genet-xl/deepseek-c-1')
  await expect(npu1Acc).toContainText('等 3 个持有者')
  await expect(npu1Acc).not.toContainText('待上报')
})

test('⑫ 阻塞下沉：运行中且部署的 Task 展示匹配的阻塞原因；别的 Task 不串展示；失败终态不显示', async ({ page }) => {
  // 对应 fixture：/blocked 里 task_id=t-20261105-0005、release=arg-mock0001（argus 命名空间）
  await page.goto('/tasks/t-20261105-0005')
  const panel = page.getByTestId('task-blocked-panel')
  await expect(panel).toBeVisible({ timeout: 20_000 })
  await expect(panel).toContainText('阻塞原因')
  await expect(panel.getByTestId('task-blocked-summary')).toContainText('1 条与当前任务相关')
  const item = panel.getByTestId('task-blocked-item')
  await expect(item).toHaveCount(1)
  await expect(item).toContainText('加速卡不足')
  await expect(item).toContainText('节点资源')
  await expect(item).toContainText('arg-mock0001')
  await expect(item).toContainText('argus')
  await expect(item).toContainText('需要 8 张 Ascend910，当前没有节点能一次提供 8 张空闲卡')
  // 原始诊断可展开：reason 原文 + 三条 evidence
  await item.getByTestId('pool-evidence-toggle').click()
  const evidence = item.getByTestId('pool-evidence')
  await expect(evidence).toBeVisible()
  await expect(evidence.locator('li')).toHaveCount(3)
  await expect(evidence).toContainText('[k8s_event]')
  await expect(evidence).toContainText('[podgroup]')
  await expect(evidence).toContainText('[genet_release]')
  await expect(item).toContainText('Insufficient huawei.com/Ascend910')
  // 复制诊断 JSON 入口仍在
  await expect(item.getByRole('button', { name: /复制诊断 JSON/ })).toBeVisible()

  // 同一个 mock release 名（arg-mock0001）但不是该 Task 的运行中 Task：不串展示
  await page.goto('/tasks/t-20261105-0007')
  await expect(page.getByTestId('task-result-panel').or(page.getByTestId('task-title'))).toBeVisible({ timeout: 20_000 })
  await page.waitForTimeout(1200)
  await expect(page.getByTestId('task-blocked-panel')).toHaveCount(0)

  // 已失败的终态 Task：不挂载阻塞面板（部署失败原因在部署摘要里）
  await page.goto('/tasks/t-20261105-0010')
  await expect(page.getByTestId('task-title')).toContainText('qwen3-32b-deploy-timeout', { timeout: 20_000 })
  await page.waitForTimeout(400)
  await expect(page.getByTestId('task-blocked-panel')).toHaveCount(0)

  // /clusters 已无独立阻塞块，也没有来自 /blocked 的「加速卡不足」条目
  await page.goto('/clusters')
  await expect(page.getByTestId('pool-nodes')).toBeVisible()
  await expect(page.getByTestId('pool-blocked')).toHaveCount(0)
  await expect(page.getByTestId('pool-blocked-item')).toHaveCount(0)
  await expect(page.getByTestId('pool-blocked-badge')).toHaveCount(1) // 仅服务行上的环节徽标
  expect(await page.locator('body').innerText()).not.toContain('需要 8 张 Ascend910，当前没有节点能一次提供 8 张空闲卡')
})
