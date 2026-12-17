// Argus pool-e2e · 真实 UI 截图 + 结构检查（Playwright + 系统 Chrome，打真实 argusd :18080）
//
// 前置：
//   kubectl --context kind-argus-pool-e2e -n argus port-forward svc/argus 18080:8080
//   （argusd 用 AG_ENV=dev + AG_AUTH_MODE=dev；前端自动带 Authorization: Bearer dev，无需登录）
// 运行（仓库根）：
//   node scripts/e2e/pool-e2e/scripts/08-ui-screenshots.mjs
// 产物：scripts/e2e/pool-e2e/evidence/ui-clusters.png（首屏）、ui-clusters-top.png、
//       ui-clusters-scroll-<top>.png（<main> 内部滚动的分段视口图）、ui-clusters.txt、ui-checks.json
//
// 2026-12-17 /clusters（精简 + ui-deslop 清理后）的结构断言（不修改 web/ 源码，只读 DOM）：
//   资源池卡（池节点 6 个独占池 worker，1600px 视口 4 列紧凑卡，不显示 non-shared-pool 污点/内部标签）
//   → 服务卡（6 个服务，资源条/卡块/节点；e2e-a950-blocked 显示阻塞徽标且不渲染空用量块）
//   → 集群卡（集群列表 + 平台并发 + 排队中的 Runner）；不再出现 设备水位 / 调度队列 / Volcano 队列 / 独立阻塞。
//   ui-deslop：页面文本不含「待上报/未上报/卡级明细/剩余 CPU/剩余内存/仅显示独占池节点/利用率环取」等占位与说明；
//   节点卡显示 CPU/内存/Ascend910 短名、不显示 huawei.com/ 长资源名（title 属性可保留）；无数据的大页/NUMA 块不渲染。
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = process.env.REPO_ROOT ?? path.resolve(here, '..', '..', '..', '..')
const require = createRequire(path.join(repoRoot, 'web', 'package.json'))
const { chromium } = require('@playwright/test')

const base = (process.env.ARGUS_BASE_URL ?? 'http://127.0.0.1:18080').replace(/\/+$/, '')
const outDir = path.join(repoRoot, 'scripts', 'e2e', 'pool-e2e', 'evidence')
fs.mkdirSync(outDir, { recursive: true })
// 清掉上一轮旧版布局的分段截图，避免 evidence 里混入过期 UI
for (const f of fs.readdirSync(outDir)) {
  if (/^ui-clusters-scroll-.*\.png$/.test(f) || f === 'ui-clusters-top.png') fs.rmSync(path.join(outDir, f), { force: true })
}

const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome', headless: true })
const context = await browser.newContext({ viewport: { width: 1600, height: 1200 }, deviceScaleFactor: 1 })
const page = await context.newPage()
const apiCalls = []
const apiNon200 = []
const failures = []
const consoleErrors = []
page.on('response', (resp) => {
  const u = resp.url()
  if (u.includes('/api/v1/')) {
    const entry = `${resp.status()} ${resp.request().method()} ${u.replace(base, '')}`
    apiCalls.push(entry)
    if (resp.status() >= 400) apiNon200.push(entry)
  }
})
page.on('requestfailed', (req) => failures.push(`${req.method()} ${req.url()} ${req.failure()?.errorText ?? ''}`))
page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })

await page.goto(`${base}/clusters`, { waitUntil: 'domcontentloaded', timeout: 60000 })
await page.waitForSelector('[data-testid="pool-panel"]', { timeout: 30000 })
await page.waitForSelector('[data-testid="pool-node-card-argus-pool-e2e-worker6"]', { timeout: 30000 })
await page.waitForSelector('[data-testid="pool-service-row"]', { timeout: 30000 })
await page.waitForSelector('[data-testid="cluster-panel"]', { timeout: 30000 })
await page.waitForTimeout(2500) // 等首屏数据/动效稳定

const text = await page.locator('body').innerText()
fs.writeFileSync(path.join(outDir, 'ui-clusters.txt'), text, 'utf8')

const dom = await page.evaluate(() => {
  const all = (sel) => Array.from(document.querySelectorAll(sel))
  const q = (sel) => document.querySelector(sel)
  const grid = q('[data-testid="pool-node-grid"]')
  const cols = grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length : 0
  const names = all('[data-testid^="pool-node-card-"]').map((e) => e.getAttribute('data-testid').replace('pool-node-card-', ''))
  const cardRects = all('[data-testid^="pool-node-card-"]').map((e) => { const r = e.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top) } })
  const cardTexts = all('[data-testid^="pool-node-card-"]').map((e) => e.innerText)
  const shortNames = ['Ascend910', 'Ascend910C', 'Ascend950', 'gpu']
  const nodeCardsWithShortNames = cardTexts.filter((txt) => txt.includes('CPU') && txt.includes('内存') && shortNames.some((n) => txt.includes(n))).length
  const nodeCardsWithLongResourceName = cardTexts.filter((txt) => txt.includes('huawei.com/') || txt.includes('nvidia.com/')).length
  const svcRows = all('[data-testid="pool-service-row"]')
  const svcNames = svcRows.map((e) => (e.innerText.match(/e2e-[a-z0-9-]+/) || [''])[0])
  const svcGrid = q('[data-testid="pool-service-grid"]')
  const svcCols = svcGrid ? getComputedStyle(svcGrid).gridTemplateColumns.split(' ').filter(Boolean).length : 0
  const poolPanel = q('[data-testid="pool-panel"]')
  const nodesSection = q('[data-testid="pool-nodes"]')
  const servicesSection = q('[data-testid="pool-services"]')
  const clusterPanel = q('[data-testid="cluster-panel"]')
  const follows = (a, b) => !!(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING))
  const clusterText = clusterPanel ? clusterPanel.innerText : ''
  return {
    nodeCardNames: names,
    nodeCardCount: names.length,
    nodeGridColumns: cols,
    nodeCardRects: cardRects,
    serviceCardNames: svcNames,
    serviceCardCount: svcRows.length,
    serviceGridColumns: svcCols,
    poolBeforeCluster: follows(poolPanel, clusterPanel),
    nodesBeforeServices: follows(nodesSection, servicesSection),
    servicesBeforeCluster: follows(servicesSection, clusterPanel),
    accBlocksCount: all('[data-testid="pool-service-acc-blocks"]').length,
    accBlockSegments: all('[data-testid="pool-service-acc-blocks"] *').length,
    blockedBadges: all('[data-testid="pool-blocked-badge"]').length,
    hugepagesBlocks: all('[data-testid^="pool-node-hugepages-"]').length,
    numaBlocks: all('[data-testid^="pool-node-numa-"]').length,
    blockedServiceHasUsageBlock: !!q('[data-testid="pool-service-usage-e2e-a950-blocked"]'),
    nodeCardsWithShortNames,
    nodeCardsWithLongResourceName,
    clusterPanelText: clusterText,
    clusterPanelHasCluster: clusterText.includes('cluster-01') && clusterText.includes('https://kubernetes.default.svc'),
    clusterPanelHasConcurrency: clusterText.includes('平台并发'),
    clusterPanelHasWaitingRunners: clusterText.includes('排队中的 Runner'),
    clusterPanelHasVolcanoQueue: /Volcano|调度队列|genet-exclusive/.test(clusterText),
    scroll: (() => { const main = document.querySelector('main'); return main ? { scrollHeight: main.scrollHeight, clientHeight: main.clientHeight } : null })(),
  }
})

dom.serviceNodesMentioned = ['argus-pool-e2e-worker', 'argus-pool-e2e-worker2', 'argus-pool-e2e-worker3', 'argus-pool-e2e-worker4', 'argus-pool-e2e-worker5', 'argus-pool-e2e-worker6'].filter((n) => text.includes(n))

// ui-deslop 清理后的禁用语（页面可见文本；title/aria-label 属性不在 innerText 中，允许保留详细信息）
const forbidden = [
  // ui-deslop：占位与 AI/解释性文案
  '待上报', '未上报', '卡级明细', '剩余 CPU', '剩余内存', '仅显示独占池节点', '利用率环取',
  'huawei.com/', 'nvidia.com/', '大页', 'NUMA', '未匹配到池节点 Pod',
  // 精简前的旧总览与内部实现词
  '设备水位', '调度队列', 'Volcano', '总体水位', '资源状态', '池节点 6/6', 'genet-exclusive',
  'non-shared-pool', 'genet.io/node-pool', 'genet.io/pool-type', '非共享', '共享池',
]
const forbiddenPresent = forbidden.filter((s) => text.includes(s))
const required = [
  '资源池', '池节点', '服务', '集群', '平台并发', '排队中的 Runner',
  'e2e-a950-blocked', 'Ascend910', 'Ascend910C', 'Ascend950', 'gpu', 'CPU', '内存', '持有者', 'Pod 0/1',
  '6 / 6 个节点',
]
const requiredMissing = required.filter((s) => !text.includes(s))

const checks = {
  url: `${base}/clusters`,
  title: await page.title(),
  apiCalls: [...new Set(apiCalls)],
  apiNon200,
  requestFailures: failures,
  consoleErrors,
  dom,
  forbiddenPresent,
  requiredMissing,
  assertions: {
    'api 全部 200 且无 console error / request failure': apiNon200.length === 0 && consoleErrors.length === 0 && failures.length === 0,
    '6 个池节点卡且均为 worker（无 control-plane）': dom.nodeCardCount === 6 && dom.nodeCardNames.every((n) => /^argus-pool-e2e-worker\d*$/.test(n)),
    '节点网格 1600px 视口为 4 列': dom.nodeGridColumns === 4,
    '6 个服务卡': dom.serviceCardCount === 6 && dom.serviceCardNames.length === 6,
    '资源池卡在集群卡之前、池节点在服务之前、服务在集群卡之前': dom.poolBeforeCluster && dom.nodesBeforeServices && dom.servicesBeforeCluster,
    '服务卡有加速卡块与阻塞徽标': dom.accBlocksCount >= 1 && dom.blockedBadges >= 1,
    'e2e-a950-blocked 卡显示阻塞徽标且不渲染空用量块（ui-deslop 移除未匹配占位）': dom.blockedBadges === 1 && text.includes('e2e-a950-blocked') && text.includes('Pod 0/1') && !dom.blockedServiceHasUsageBlock,
    'ui-deslop：节点卡均显示 CPU/内存/加速卡短名，不显示 huawei.com/ 长资源名': dom.nodeCardsWithShortNames === dom.nodeCardCount && dom.nodeCardsWithLongResourceName === 0,
    'ui-deslop：无大页/NUMA 数据时不渲染空块': dom.hugepagesBlocks === 0 && dom.numaBlocks === 0 && !text.includes('大页') && !text.includes('NUMA'),
    '集群卡包含集群列表 + 平台并发 + 排队中的 Runner，且无 Volcano 队列': dom.clusterPanelHasCluster && dom.clusterPanelHasConcurrency && dom.clusterPanelHasWaitingRunners && !dom.clusterPanelHasVolcanoQueue,
    '已移除：ui-deslop 占位/解释文案 + 设备水位/调度队列/Volcano/总体水位/资源状态/genet-exclusive/内部池污点与标签': forbiddenPresent.length === 0,
    '保留必要文案': requiredMissing.length === 0,
  },
}
checks.passed = Object.values(checks.assertions).every(Boolean)
fs.writeFileSync(path.join(outDir, 'ui-checks.json'), JSON.stringify(checks, null, 2), 'utf8')

// ---- screenshots ----
await page.screenshot({ path: path.join(outDir, 'ui-clusters.png') })
if (dom.scroll) {
  const steps = [...new Set([0, 900, 1800, 2700, dom.scroll.scrollHeight])]
  let i = 0
  for (const top of steps) {
    i++
    const realTop = await page.evaluate((y) => { const main = document.querySelector('main'); main.scrollTo(0, y); return main.scrollTop }, top)
    await page.waitForTimeout(500)
    const suffix = i === 1 ? 'top' : `scroll-${realTop}`
    await page.screenshot({ path: path.join(outDir, `ui-clusters-${suffix}.png`) })
  }
  checks.screenshots = steps.map((s) => `top=${s}`)
}

console.log(JSON.stringify({ passed: checks.passed, assertions: checks.assertions, dom: { nodeCardCount: dom.nodeCardCount, nodeGridColumns: dom.nodeGridColumns, nodeCardRects: dom.nodeCardRects.slice(0, 4), nodeCardsWithShortNames: dom.nodeCardsWithShortNames, nodeCardsWithLongResourceName: dom.nodeCardsWithLongResourceName, hugepagesBlocks: dom.hugepagesBlocks, numaBlocks: dom.numaBlocks, blockedServiceHasUsageBlock: dom.blockedServiceHasUsageBlock, serviceCardCount: dom.serviceCardCount, serviceCardNames: dom.serviceCardNames, accBlocksCount: dom.accBlocksCount, blockedBadges: dom.blockedBadges, serviceNodesMentioned: dom.serviceNodesMentioned, scroll: dom.scroll }, forbiddenPresent, requiredMissing, apiNon200, consoleErrors, failures }, null, 2))
console.log('API calls:', JSON.stringify([...new Set(apiCalls)]))
await context.close()
await browser.close()
if (!checks.passed) process.exitCode = 2
