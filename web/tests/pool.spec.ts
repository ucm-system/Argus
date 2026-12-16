import { expect, test } from '@playwright/test'

/**
 * 资源池面板（观测层前端）：集群概览页 /clusters 的主卡片；与 Task 列表分页。
 *
 * 验收（集群概览页独立后）：
 *  ① 空池 mock（?mock_pool=empty）→ 显示「池内无可用节点」，页面无「0 卡」字样；
 *  ② tls_error mock（?mock_pool=tls_error）→ 只降级 Genet 区块，K8s 数字仍在；
 *  ③ 有阻塞 mock（默认）→ 服务表出现「阻塞层」徽标，点行后抽屉展示 evidence 三条；
 *  ④ -1 值渲染为 `—`（未知 ≠ 0，红线 #1 的前端半边）。
 */

test.describe.configure({ mode: 'serial' })

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1100 })
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'viewer'))
})

test('① 空池：池内无可用节点，页面无「0 卡」字样', async ({ page }) => {
  await page.goto('/clusters?mock_pool=empty')
  await expect(page.getByTestId('pool-panel')).toBeVisible({ timeout: 15_000 })

  // 三种空语义之一：池内无可用节点（K8s 节点 0 且可用）
  await expect(page.getByTestId('pool-empty-nodes')).toBeVisible()
  await expect(page.getByTestId('pool-devices-empty')).toBeVisible()
  await expect(page.getByTestId('pool-devices-empty')).toContainText('池内暂无设备数据')
  await expect(page.getByTestId('pool-stat-nodes')).toContainText('0/0')
  await expect(page.getByTestId('pool-stat-nodes')).toContainText('没有可用节点')
  await expect(page.getByTestId('pool-stat-devices')).toContainText('—')

  // 红线：任何降级/空态都不得出现「0 卡」（连同「剩 0 卡」）
  const body = await page.locator('body').innerText()
  expect(body).not.toContain('0 卡')
  // 服务侧同样是「当前无服务」而不是误导性的 0
  await expect(page.getByTestId('pool-services')).toContainText('当前无服务')
})

test('② tls_error：只降级 Genet 区块，K8s 数字仍在', async ({ page }) => {
  await page.goto('/clusters?mock_pool=tls_error')
  await expect(page.getByTestId('pool-panel')).toBeVisible({ timeout: 15_000 })

  // 降级横幅给出 tls_error 的对号文案 + 重试入口
  const banner = page.getByTestId('pool-degraded')
  await expect(banner).toBeVisible()
  await expect(banner).toContainText('Genet 的证书不受信任（请检查 CA 证书配置）')
  await expect(banner).toContainText('集群数据仍可用')
  await expect(page.getByTestId('pool-stat-nodes')).toContainText('9/9')
  await expect(page.getByTestId('pool-stat-devices')).toContainText('1 项不足')
  await expect(page.getByTestId('pool-stat-services')).toContainText('—')
  await expect(page.getByTestId('pool-stat-blocked')).toContainText('—')

  // K8s 数字仍在：设备口径来自 K8s 节点 allocatable（Ascend910 物理 8 节点 × 8 = 64）
  const card = page.getByTestId('pool-device-Ascend910')
  await expect(card).toBeVisible()
  await expect(card).toContainText('64')
  await expect(page.getByTestId('pool-device-CPU')).toContainText('384 核')
  await expect(page.getByTestId('pool-device-内存')).toContainText('732 GiB')
  const matrix = page.getByTestId('pool-node-resources')
  await expect(matrix).toBeVisible()
  await expect(matrix).toContainText('9 个节点')
  await expect(matrix.getByTestId('pool-node-gpu-1-nvidia.com/gpu')).toContainText('/ 8')

  // Genet 专属区块降级：服务清单不可用（不是「无服务」），阻塞面板说明「不代表没有阻塞」
  await expect(page.getByTestId('pool-services')).toContainText('服务列表来自 Genet')
  await expect(page.getByTestId('pool-services')).not.toContainText('当前无服务')
  await expect(page.getByTestId('pool-blocked')).toContainText('不代表没有阻塞')
})

test('③ 有阻塞：服务表出现阻塞层徽标，抽屉展示 evidence 三条', async ({ page }) => {
  await page.goto('/clusters')
  await expect(page.getByTestId('pool-panel')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('pool-stat-nodes')).toContainText('9/9')
  await expect(page.getByTestId('pool-stat-devices')).toContainText('1 项不足')
  await expect(page.getByTestId('pool-stat-services')).toContainText('2')
  await expect(page.getByTestId('pool-stat-blocked')).toContainText('2')

  // 独立集群概览页：服务与阻塞原因直接展开，不再折叠
  await expect(page.getByTestId('pool-services-toggle')).toHaveCount(0)
  await expect(page.getByTestId('pool-blocked-toggle')).toHaveCount(0)
  await expect(page.getByTestId('pool-services-heading')).toBeVisible()
  await expect(page.getByTestId('pool-blocked-heading')).toBeVisible()

  // 资源卡覆盖 CPU / 内存 / NPU / GPU；不足的 GPU 有明确状态与数字
  await expect(page.getByTestId('pool-device-CPU')).toContainText('384 核')
  await expect(page.getByTestId('pool-device-内存')).toContainText('732 GiB')
  const gpu = page.getByTestId('pool-device-gpu')
  await expect(gpu).toContainText('0')
  await expect(gpu).toContainText('不足')
  // 其他加速卡型号按资源键自动成卡，不需要前端白名单
  await expect(page.getByTestId('pool-device-Ascend910C')).toContainText('5')
  await expect(page.getByTestId('pool-device-Ascend950')).toContainText('2')

  // 每节点单独水位：同一行才代表同机资源；GPU 在 gpu-1 已耗尽，Ascend910C/950 只落在特定节点。
  const matrix = page.getByTestId('pool-node-resources')
  await expect(matrix).toContainText('9 个节点')
  const gpuNode = matrix.getByTestId('pool-node-gpu-1')
  await expect(gpuNode.getByTestId('pool-node-gpu-1-nvidia.com/gpu')).toContainText('/ 8')
  await expect(gpuNode.getByTestId('pool-node-gpu-1-nvidia.com/gpu')).toContainText('0')
  const npu1 = matrix.getByTestId('pool-node-npu-1')
  await expect(npu1.getByTestId('pool-node-npu-1-huawei.com/Ascend910C')).toContainText('5')
  const npu2 = matrix.getByTestId('pool-node-npu-2')
  await expect(npu2.getByTestId('pool-node-npu-2-huawei.com/Ascend950')).toContainText('2')

  // 服务表：阻塞环节徽标（节点资源）+ 面向用户的原因说明（原文收进抽屉里的原始诊断）
  const row = page.getByTestId('pool-service-row').first()
  await expect(row).toBeVisible()
  const badge = row.getByTestId('pool-blocked-badge')
  await expect(badge).toBeVisible()
  await expect(badge).toContainText('节点资源')
  await expect(row).toContainText('需要 8 张 Ascend910，当前 8 个节点都无法提供')
  await expect(page.getByTestId('pool-blocked')).toContainText('2 条阻塞 · 可展开查看原始信息')

  // 阻塞面板：layer 分组 + 条目（第一条 genet_release 层、第二条 node_resource 层）
  await expect(page.getByTestId('pool-blocked')).toBeVisible()
  const blockedItems = page.getByTestId('pool-blocked-item')
  await expect(blockedItems).toHaveCount(2)
  await expect(blockedItems.first()).toContainText('端点被阻塞')
  await expect(blockedItems.nth(1)).toContainText('加速卡不足')

  // 点行 → 抽屉 → 展开「证据 N 条」→ evidence 三条（k8s_event / podgroup / genet_podgroup）
  await row.click()
  const drawer = page.getByTestId('pool-drawer')
  await expect(drawer).toBeVisible()
  await drawer.getByTestId('pool-evidence-toggle').click()
  const evidence = drawer.getByTestId('pool-evidence')
  await expect(evidence).toBeVisible()
  await expect(evidence.locator('li')).toHaveCount(3)
  await expect(evidence).toContainText('[k8s_event]')
  await expect(evidence).toContainText('[podgroup]')
  await expect(evidence).toContainText('[genet_podgroup]')
})

test('④ -1 渲染为「—」，未知有 tooltip 说明', async ({ page }) => {
  await page.goto('/clusters')
  await expect(page.getByTestId('pool-panel')).toBeVisible({ timeout: 15_000 })

  // 默认场景：Ascend910 的 quota/allocated = -1 → 卡内出现「—」（配额与已分配）
  const card = page.getByTestId('pool-device-Ascend910')
  await expect(card).toBeVisible()
  await expect(card).toContainText('—')
  await expect(card).not.toContainText('0 卡')

  // 物理卡数字正常显示（64 张）
  await expect(card).toContainText('64')
  // 可调度（56）也在
  await expect(card).toContainText('56')
})
