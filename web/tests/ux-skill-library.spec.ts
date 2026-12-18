import { expect, test } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import { deflateRawSync } from 'node:zlib'
import { makeZipBlob } from '../src/lib/zip'

/**
 * Skill 库（D-91 / 07 §5.10）。
 *
 * 覆盖：
 *  ① 列表 + 状态/类型/关键字过滤；草稿默认不在已发布面出现已由 API 测试钉住；
 *  ② operator 新建草稿（本地必填拦截）→ 发布 → 编辑元数据 → 追加版本（不自动上线）→ 发布新版 → 废弃；
 *  ③ viewer 只读：打开抽屉能看 Markdown，但写按钮全部置灰且不发请求；
 *  ④ 关联展示：提交页、Runner 详情、部署 YAML 详情都能看到已发布 Skill 并跳到 Skill 库。
 */

test.describe.configure({ mode: 'serial' })

function testCrc32(data: Buffer): number {
  let c = 0xffffffff
  for (const byte of data) {
    c ^= byte
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  return (c ^ 0xffffffff) >>> 0
}

/** 测试用 deflated ZIP（method 8，模拟 GitHub / SkillHub 下载的真实包）；浏览器侧用 DecompressionStream 解压。 */
function makeDeflatedZip(
  entries: Array<{ path: string; content: string; encoding?: 'utf-8' | 'base64'; declaredSize?: number }>,
): Buffer {
  const parts: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  let centralSize = 0
  const dosTime = 0
  const dosDate = (40 << 9) | (1 << 5) | 1
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8')
    const data = Buffer.from(entry.content, entry.encoding === 'base64' ? 'base64' : 'utf8')
    const declaredSize = entry.declaredSize ?? data.length
    const compressed = deflateRawSync(data)
    const crc = testCrc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(declaredSize, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    parts.push(local, name, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(dosTime, 12)
    central.writeUInt16LE(dosDate, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(declaredSize, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    centralSize += central.length + name.length
    offset += local.length + name.length + compressed.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...parts, ...centrals, end])
}

async function spySkillWrites(page: import('@playwright/test').Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __skillWrites: string[] }
    w.__skillWrites = []
  })
  await page.evaluate(async () => {
    const mod = (await import('/src/api/mock.ts')) as {
      mockApi: Record<string, (a?: unknown, b?: unknown) => Promise<unknown>>
    }
    const w = window as unknown as { __skillWrites: string[] }
    const record = (name: string) => {
      const original = mod.mockApi[name] as (a?: unknown, b?: unknown) => Promise<unknown>
      mod.mockApi[name] = (a?: unknown, b?: unknown) => {
        w.__skillWrites.push(name)
        return original.call(mod.mockApi, a, b)
      }
    }
    for (const name of ['createSkill', 'updateSkill', 'createSkillVersion', 'publishSkill', 'deprecateSkill']) {
      record(name)
    }
  })
}

function skillWrites(page: import('@playwright/test').Page) {
  return page.evaluate(() => (window as unknown as { __skillWrites: string[] }).__skillWrites)
}

test('① 列表 + 状态 / 类型 / 关键字过滤', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/skills')

  const rows = page.getByTestId('skill-row')
  await expect(rows.first()).toBeVisible({ timeout: 20_000 })
  await expect(rows).toHaveCount(3)
  // 种子里两份已发布 + 一份草稿。
  await expect(page.getByTestId('skill-row').filter({ hasText: 'genet-deploy 部署指南' })).toContainText('已发布')
  await expect(page.getByTestId('skill-row').filter({ hasText: 'evalscope-acc' })).toContainText('草稿')

  const status = page.getByLabel('按状态筛选')
  await status.selectOption('draft')
  await expect(page.getByTestId('skill-row')).toHaveCount(1)
  await expect(page.getByTestId('skill-row').first()).toContainText('evalscope-acc')
  await status.selectOption('all')

  const kind = page.getByLabel('按类型筛选')
  await kind.selectOption('test-design')
  await expect(page.getByTestId('skill-row')).toHaveCount(1)
  await expect(page.getByTestId('skill-row').first()).toContainText('aisbench-acc-perf-sla')
  await kind.selectOption('all')

  const search = page.getByLabel('搜索 Skill')
  await search.fill('不存在的关键字')
  await expect(page.getByTestId('skill-row')).toHaveCount(0)
  await search.fill('genet-deploy')
  await expect(page.getByTestId('skill-row')).toHaveCount(1)
})

test('② 新建草稿 → 发布 → 编辑 → 追加版本（不自动上线）→ 发布新版 → 废弃', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/skills')
  await expect(page.getByTestId('skill-row').first()).toBeVisible({ timeout: 20_000 })
  await spySkillWrites(page)

  // 空表单：本地必填拦截，不发写请求。
  await page.getByTestId('skill-create').click()
  await page.getByTestId('skill-create-save').click()
  await expect(page.getByText('必填').first()).toBeVisible()
  expect(await skillWrites(page)).toEqual([])

  // 填齐 → 保存草稿。
  await page.getByTestId('skill-create-slug').fill('evalscope-guide')
  await page.getByTestId('skill-title-input').fill('evalscope 使用指南')
  await page.getByTestId('skill-summary').fill('evalscope-acc 的提交与结果解读')
  await page.getByTestId('skill-kind').selectOption('runner')
  await page.getByTestId('skill-owner').fill('平台组')
  await page.getByTestId('skill-runners').fill('evalscope-acc, agentx')
  await page.getByTestId('skill-tags').fill('evalscope, accuracy')
  await page.getByTestId('skill-create-content').fill('# evalscope-acc 指南\n\n第一版正文。\n')
  await page.getByTestId('skill-create-refs').fill('deploy_yaml | dye_mock_0001 | 部署 YAML 示例')
  await page.getByTestId('skill-create-save').click()
  await expect(page.getByTestId('skill-create-save')).toHaveCount(0)

  const row = page.getByTestId('skill-row').filter({ hasText: 'evalscope-guide' })
  await expect(row).toHaveCount(1)
  await expect(row).toContainText('草稿')

  // 打开抽屉：草稿尚未发布，Agent 不可见。
  await row.getByTestId('skill-title').click()
  const drawer = page.getByTestId('skill-drawer')
  await expect(drawer).toContainText('尚未发布，Agent 不可见')
  await expect(drawer.getByTestId('skill-version-view')).toContainText('第一版正文')
  await expect(drawer).toContainText('dye_mock_0001')

  // 发布 v1。
  await drawer.getByTestId('skill-publish').click()
  await page.getByTestId('skill-publish-confirm').click()
  await expect(page.getByTestId('skill-publish-confirm')).toHaveCount(0)
  await expect(drawer).toContainText('已发布 v1')
  await expect(row).toContainText('已发布')

  // 编辑元数据（不产生新版本）。
  await drawer.getByTestId('skill-drawer-edit').click()
  await page.getByTestId('skill-title-input').fill('evalscope 使用指南（修订）')
  await page.getByTestId('skill-owner').fill('评测组')
  await page.getByTestId('skill-edit-save').click()
  await expect(page.getByTestId('skill-edit-save')).toHaveCount(0)
  await expect(row).toContainText('evalscope 使用指南（修订）')
  await expect(drawer).toContainText('评测组')
  await expect(drawer.getByTestId('skill-version-picker')).toContainText('v1')

  // 追加 v2：预填当前版本正文，保存后不自动上线。
  await drawer.getByTestId('skill-add-version').click()
  await expect(page.getByTestId('skill-version-content')).toHaveValue(/# evalscope-acc 指南/)
  await page.getByTestId('skill-version-content').fill('# evalscope-acc 指南\n\n第二版正文。\n')
  await page.getByTestId('skill-version-note').fill('补充结果解读')
  await page.getByTestId('skill-version-save').click()
  await expect(page.getByTestId('skill-version-save')).toHaveCount(0)
  // 已发布版本仍是 v1；v2 只是候选。
  await expect(drawer).toContainText('已发布 v1')
  await expect(drawer.getByTestId('skill-pending-version')).toContainText('最新 v2 未发布')
  await drawer.getByTestId('skill-version-picker').selectOption('2')
  await expect(drawer.getByTestId('skill-version-view')).toContainText('第二版正文')

  // 发布 v2。
  await drawer.getByTestId('skill-publish').click()
  await page.getByTestId('skill-publish-confirm').click()
  await expect(page.getByTestId('skill-publish-confirm')).toHaveCount(0)
  await expect(drawer).toContainText('已发布 v2')
  await expect(drawer.getByTestId('skill-pending-version')).toHaveCount(0)

  // 切回 v1：历史版本正文不变（追加式不可变）。
  await drawer.getByTestId('skill-version-picker').selectOption('1')
  await expect(drawer.getByTestId('skill-version-view')).toContainText('第一版正文')
  await expect(drawer.getByTestId('skill-version-view')).not.toContainText('第二版正文')
  await expect(drawer.getByTestId('skill-publish')).toBeVisible()

  // 切回被 published_version 指向的 v2 再废弃：旧实现把 published_version===version 当已发布，
  // 会错误地隐藏「发布此版本」；必须在选中 v2 时验证 deprecated 仍可重新发布。
  await drawer.getByTestId('skill-version-picker').selectOption('2')
  await expect(drawer.getByTestId('skill-published-mark')).toBeVisible()
  // 废弃（带说明）。
  await drawer.getByTestId('skill-deprecate').click()
  await page.getByTestId('skill-deprecate-note').fill('由新版指南替代')
  await page.getByTestId('skill-deprecate-confirm').click()
  await expect(page.getByTestId('skill-deprecate-confirm')).toHaveCount(0)
  await expect(drawer).toContainText('已废弃')
  await expect(drawer).toContainText('由新版指南替代')
  await expect(row).toContainText('已废弃')

  // 已废弃 Skill 仍可重新发布恢复：当前选中正是 published_version 指向的 v2，发布按钮必须可见。
  await expect(drawer.getByTestId('skill-publish')).toBeVisible()
  await drawer.getByTestId('skill-publish').click()
  await page.getByTestId('skill-publish-confirm').click()
  await expect(page.getByTestId('skill-publish-confirm')).toHaveCount(0)
  await expect(drawer).toContainText('已发布 v2')
  await expect(drawer.getByTestId('skill-published-mark')).toBeVisible()
  await expect(row).not.toContainText('已废弃')
})

test('③ viewer 只读：能看正文，写按钮全部置灰且不发请求', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'viewer'))
  await page.goto('/skills')
  await expect(page.getByTestId('skill-row').first()).toBeVisible({ timeout: 20_000 })
  await spySkillWrites(page)

  await expect(page.getByTestId('skill-create')).toBeDisabled()
  for (const row of await page.getByTestId('skill-row').all()) {
    await expect(row.getByRole('button', { name: '编辑' })).toBeDisabled()
  }
  await page.getByTestId('skill-row').filter({ hasText: 'genet-deploy 部署指南' }).getByTestId('skill-title').click()
  const drawer = page.getByTestId('skill-drawer')
  await expect(drawer.getByTestId('skill-version-view')).toContainText('genet-deploy 部署指南')
  for (const id of ['skill-drawer-edit', 'skill-add-version', 'skill-deprecate']) {
    await expect(drawer.getByTestId(id)).toBeDisabled()
  }
  // 已发布的 v1 不再显示发布按钮（当前版本已发布）。
  await expect(drawer.getByTestId('skill-publish')).toHaveCount(0)
  expect(await skillWrites(page)).toEqual([])
})

test('④ 提交页 / Runner 详情 / 部署 YAML 详情展示关联已发布 Skill 并能跳转', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))

  // 提交页：默认服务来源 genet-deploy → 出现 genet-deploy 的 Skill。
  await page.goto('/submit')
  const submitLink = page.getByTestId('related-skill-genet-deploy')
  await expect(submitLink).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('related-skills')).toContainText('owner Argus 维护组')
  await submitLink.click()
  await expect(page).toHaveURL(/\/skills\?open=sk_mock_0001/)
  await expect(page.getByTestId('skill-drawer')).toContainText('genet-deploy 部署指南')

  // Runner 详情：genet-deploy 抽屉里展示相关 Skill。
  await page.goto('/runners?open=genet-deploy')
  const runnerSkill = page.getByTestId('runner-drawer').getByTestId('related-skill-genet-deploy')
  await expect(runnerSkill).toBeVisible({ timeout: 20_000 })

  // 部署 YAML 详情：dye_mock_0001 被 Skill refs 引用 → 展示相关 Skill。
  await page.goto('/deploy-yamls?open=dye_mock_0001')
  const yamlSkill = page.getByRole('dialog').getByTestId('related-skill-genet-deploy')
  await expect(yamlSkill).toBeVisible({ timeout: 20_000 })
  await yamlSkill.click()
  await expect(page.getByTestId('skill-drawer')).toContainText('genet-deploy 部署指南')
})

test('⑤ Agent Skills 规范包：SKILL.md frontmatter + scripts / references 等附加文件', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/skills')
  await expect(page.getByTestId('skill-row').first()).toBeVisible({ timeout: 20_000 })

  // 种子里的 genet-deploy 已带 scripts/ 脚本：抽屉展示 frontmatter 与附加文件，按需展开。
  await page.getByTestId('skill-row').filter({ hasText: 'genet-deploy 部署指南' }).getByTestId('skill-title').click()
  const seedDrawer = page.getByTestId('skill-drawer')
  await expect(seedDrawer.getByTestId('skill-frontmatter')).toContainText('name')
  await expect(seedDrawer.getByTestId('skill-frontmatter')).toContainText('genet-deploy')
  await seedDrawer.getByTestId('skill-tab-files').click()
  await expect(seedDrawer.getByTestId('skill-files')).toContainText('scripts/check-placeholders.sh')
  await seedDrawer.getByTestId('skill-file-item-1').click()
  await expect(seedDrawer.getByTestId('skill-file-preview-path')).toContainText('scripts/check-placeholders.sh')
  await expect(seedDrawer.getByTestId('skill-file-preview')).toContainText('grep -nE')
  await page.keyboard.press('Escape')

  // 新建：标准 SKILL.md（带 frontmatter）+ 两个附加文件（脚本 / 引用）。
  await page.getByTestId('skill-create').click()
  await page.getByTestId('skill-create-slug').fill('pkg-skill-demo')
  await page.getByTestId('skill-title-input').fill('带脚本的规范 Skill')
  await page.getByTestId('skill-summary').fill('演示 Agent Skills 规范包：SKILL.md + scripts + references')
  await page.getByTestId('skill-owner').fill('平台组')
  await page.getByTestId('skill-create-content').fill(
    '---\nname: pkg-skill-demo\ndescription: 带脚本的演示 Skill；需要检查环境时使用\nmetadata:\n  author: 平台组\n---\n\n# 规范包正文\n',
  )
  await page.getByTestId('skill-add-file').click()
  await page.getByTestId('skill-file-path-0').fill('scripts/check.sh')
  await page.getByTestId('skill-file-content-0').fill('#!/usr/bin/env bash\nset -euo pipefail\necho ok\n')
  await page.getByTestId('skill-add-file').click()
  await page.getByTestId('skill-file-path-1').fill('references/REFERENCE.md')
  await page.getByTestId('skill-file-content-1').fill('# 引用文档\n\n详细说明。\n')
  await page.getByTestId('skill-create-save').click()
  await expect(page.getByTestId('skill-create-save')).toHaveCount(0)

  const row = page.getByTestId('skill-row').filter({ hasText: 'pkg-skill-demo' })
  await expect(row).toHaveCount(1)
  await row.getByTestId('skill-title').click()
  const drawer = page.getByTestId('skill-drawer')
  await expect(drawer.getByTestId('skill-frontmatter')).toContainText('pkg-skill-demo')
  await expect(drawer.getByTestId('skill-frontmatter')).toContainText('metadata.author')
  await expect(drawer.getByTestId('skill-version-view')).toContainText('规范包正文')
  await expect(drawer.getByTestId('skill-copy-prompt')).toBeDisabled()
  await expect(drawer.getByTestId('skill-download-zip')).toBeEnabled()
  await drawer.getByTestId('skill-tab-files').click()
  await expect(drawer.getByTestId('skill-files')).toContainText('scripts/check.sh')
  await expect(drawer.getByTestId('skill-files')).toContainText('references/REFERENCE.md')
  await expect(drawer.getByTestId('skill-file-item-1')).toContainText('references/REFERENCE.md')
  await expect(drawer.getByTestId('skill-file-item-2')).toContainText('scripts/check.sh')
  await drawer.getByTestId('skill-file-item-2').click()
  await expect(drawer.getByTestId('skill-file-preview')).toContainText('echo ok')

  // 追加版本时会把当前版本的文件（含正文）预填进编辑器，可继续修改后作为新版本保存。
  await drawer.getByTestId('skill-add-version').click()
  await expect(page.getByTestId('skill-file-path-0')).toHaveValue('references/REFERENCE.md')
  await expect(page.getByTestId('skill-file-content-0')).toHaveValue(/# 引用文档/)
  await page.getByTestId('skill-version-save').click()
  await expect(page.getByTestId('skill-version-save')).toHaveCount(0)
  await expect(drawer.getByTestId('skill-version-picker').locator('option')).toHaveCount(2)
})

test('⑥ Skill 包：预览 / 文件浏览 / 版本历史 / 下载 ZIP / 复制安装 Prompt', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/skills?open=sk_mock_0001')
  const drawer = page.getByTestId('skill-drawer')
  await expect(drawer.getByTestId('skill-version-view')).toContainText('genet-deploy 部署指南', { timeout: 20_000 })

  // 预览：frontmatter + 渲染后的 Markdown 正文。
  await expect(drawer.getByTestId('skill-frontmatter')).toContainText('genet-deploy')
  await expect(drawer.getByTestId('skill-preview-panel')).toContainText('提交前检查清单')

  // 文件：列出 SKILL.md + 附加文件，点击切换预览。
  await drawer.getByTestId('skill-tab-files').click()
  await expect(drawer.getByTestId('skill-files')).toContainText('SKILL.md')
  await expect(drawer.getByTestId('skill-files')).toContainText('scripts/check-placeholders.sh')
  await expect(drawer.getByTestId('skill-file-preview-path')).toHaveText('SKILL.md')
  await expect(drawer.getByTestId('skill-file-preview')).toContainText('name: genet-deploy')
  await drawer.getByTestId('skill-file-item-1').click()
  await expect(drawer.getByTestId('skill-file-preview-path')).toHaveText('scripts/check-placeholders.sh')
  await expect(drawer.getByTestId('skill-file-preview')).toContainText('grep -nE')

  // 版本历史：展示版本号、发布状态、变更说明与摘要信息。
  await drawer.getByTestId('skill-tab-versions').click()
  const history = drawer.getByTestId('skill-version-history')
  await expect(history.getByTestId('skill-history-item-1')).toContainText('已发布')
  await expect(history.getByTestId('skill-history-item-1')).toContainText('正在查看')
  await expect(history.getByTestId('skill-history-item-1')).toContainText('示例（mock）')
  await expect(history.getByTestId('skill-history-item-1')).toContainText('sha256')

  // 下载 ZIP：触发浏览器下载，文件名带 slug 与版本，且是有效 ZIP 字节。
  const downloadPromise = page.waitForEvent('download')
  await drawer.getByTestId('skill-download-zip').click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toBe('genet-deploy-v1.zip')
  const path = await download.path()
  expect(path).not.toBeNull()
  const fs = await import('node:fs')
  const bytes = fs.readFileSync(path!)
  expect(bytes.subarray(0, 2).toString()).toBe('PK')
  expect(bytes.includes(Buffer.from('SKILL.md'))).toBe(true)
  expect(bytes.includes(Buffer.from('scripts/check-placeholders.sh'))).toBe(true)
  await expect(page.getByText('已开始下载 Skill 包')).toBeVisible()

  // 复制安装 Prompt：包含已发布面 ZIP 地址、版本校验信息与附加文件清单，不包含任何 Token。
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await drawer.getByTestId('skill-copy-prompt').click()
  await expect(page.getByText('已复制安装 Prompt')).toBeVisible()
  const prompt = await page.evaluate(() => navigator.clipboard.readText())
  expect(prompt).toContain('skill:genet-deploy@1')
  expect(prompt).toContain('/api/v1/skills/published/genet-deploy/package.zip')
  expect(prompt).toContain('scripts/check-placeholders.sh')
  expect(prompt).toContain('sha256sum')
  expect(prompt).not.toContain('Authorization: Bearer argus')
})

test('⑦ 从 ZIP 导入 Skill（单层目录 + deflate）与追加版本从 ZIP 填充', async ({ page }, testInfo) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  const md = [
    '---',
    'name: zip-import-demo',
    'description: "从 ZIP 导入的演示 Skill"',
    'metadata:',
    '  argus_owner: "导入团队"',
    '  argus_kind: "test-design"',
    '---',
    '',
    '# ZIP 导入正文',
    '',
    '来自压缩包。',
    '',
  ].join('\n')
  const zipPath = testInfo.outputPath('zip-import-demo.zip')
  writeFileSync(
    zipPath,
    makeDeflatedZip([
      { path: 'zip-import-demo/SKILL.md', content: md },
      { path: 'zip-import-demo/scripts/hello.sh', content: '#!/usr/bin/env bash\necho hello-from-zip\n' },
      { path: 'zip-import-demo/references/NOTES.md', content: '# ZIP 参考\n' },
      { path: 'zip-import-demo/.DS_Store', content: 'junk' },
      { path: '__MACOSX/zip-import-demo/._SKILL.md', content: 'junk' },
    ]),
  )
  const invalidPath = testInfo.outputPath('no-skill.zip')
  const invalidBlob = makeZipBlob([{ path: 'README.md', content: 'no skill here' }])
  writeFileSync(invalidPath, Buffer.from(await invalidBlob.arrayBuffer()))

  await page.goto('/skills')
  await expect(page.getByTestId('skill-row').first()).toBeVisible({ timeout: 20_000 })
  await page.getByTestId('skill-create').click()
  await expect(page.getByTestId('skill-editor-dropzone')).toBeVisible()

  // 缺少根目录 SKILL.md 的 ZIP → 就地错误，不允许导入。
  await page.getByTestId('skill-editor-zip-input').setInputFiles(invalidPath)
  await expect(page.getByTestId('skill-editor-upload-error')).toContainText('找不到 SKILL.md')

  // 标准包（deflate 压缩 + 单层包装目录 + Mac 垃圾文件）：自动读 name / description / metadata。
  await page.getByTestId('skill-editor-zip-input').setInputFiles(zipPath)
  await expect(page.getByTestId('skill-editor-upload-status')).toContainText('zip-import-demo')
  await expect(page.getByTestId('skill-editor-upload-status')).toContainText('2 个附加文件')
  await expect(page.getByTestId('skill-file-path-0')).toHaveValue('references/NOTES.md')
  await expect(page.getByTestId('skill-file-path-1')).toHaveValue('scripts/hello.sh')
  await expect(page.getByTestId('skill-title-input')).toHaveValue('zip-import-demo')
  await expect(page.getByTestId('skill-summary')).toHaveValue('从 ZIP 导入的演示 Skill')
  await expect(page.getByTestId('skill-owner')).toHaveValue('导入团队')
  await expect(page.getByTestId('skill-kind')).toHaveValue('test-design')
  await page.getByTestId('skill-tags').fill('zip, import')
  await page.getByTestId('skill-create-save').click()
  await expect(page.getByTestId('skill-create-save')).toHaveCount(0)

  const row = page.getByTestId('skill-row').filter({ hasText: 'zip-import-demo' })
  await expect(row).toHaveCount(1)
  await row.getByTestId('skill-title').click()
  const drawer = page.getByTestId('skill-drawer')
  await expect(drawer).toBeVisible({ timeout: 20_000 })
  await expect(drawer).toContainText('zip-import-demo')
  await expect(drawer.getByTestId('skill-version-view')).toContainText('ZIP 导入正文')
  await drawer.getByTestId('skill-tab-files').click()
  await expect(drawer.getByTestId('skill-files')).toContainText('references/NOTES.md')
  await expect(drawer.getByTestId('skill-files')).toContainText('scripts/hello.sh')
  await drawer.getByTestId('skill-file-item-2').click()
  await expect(drawer.getByTestId('skill-file-preview-path')).toHaveText('scripts/hello.sh')
  await expect(drawer.getByTestId('skill-file-preview')).toContainText('echo hello-from-zip')
  await expect(drawer.getByTestId('skill-copy-prompt')).toBeDisabled()

  // 追加版本：从另一个 ZIP 填充 SKILL.md + 全部附加文件（slug/name 一致，仍是草稿候选）。
  const mdV2 = [
    '---',
    'name: zip-import-demo',
    'description: "从 ZIP 导入的演示 Skill v2"',
    '---',
    '',
    '# v2 从 ZIP 更新',
    '',
  ].join('\n')
  const zipV2 = testInfo.outputPath('zip-import-demo-v2.zip')
  writeFileSync(
    zipV2,
    makeDeflatedZip([
      { path: 'SKILL.md', content: mdV2 },
      { path: 'scripts/v2.sh', content: '#!/usr/bin/env bash\necho v2\n' },
    ]),
  )
  await drawer.getByTestId('skill-add-version').click()
  await page.getByTestId('skill-version-import-file').setInputFiles(zipV2)
  await expect(page.getByTestId('skill-version-content')).toHaveValue(mdV2)
  await expect(page.getByTestId('skill-file-path-0')).toHaveValue('scripts/v2.sh')
  await page.getByTestId('skill-version-note').fill('从 ZIP 更新')
  await page.getByTestId('skill-version-save').click()
  await expect(page.getByTestId('skill-version-save')).toHaveCount(0)
  await expect(drawer.getByTestId('skill-version-picker').locator('option')).toHaveCount(2)
  await drawer.getByTestId('skill-version-picker').selectOption('2')
  await expect(drawer.getByTestId('skill-version-view')).toContainText('v2 从 ZIP 更新')
  await drawer.getByTestId('skill-tab-files').click()
  await expect(drawer.getByTestId('skill-files')).toContainText('scripts/v2.sh')
  await expect(drawer.getByTestId('skill-files')).not.toContainText('scripts/hello.sh')
})

test('⑧ 草稿版本可原地编辑（版本号不变）；发布后永久锁定，新候选又可编辑', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/skills')
  await expect(page.getByTestId('skill-row').first()).toBeVisible({ timeout: 20_000 })
  await page.getByTestId('skill-create').click()
  await page.getByTestId('skill-create-slug').fill('draft-edit-demo')
  await page.getByTestId('skill-title-input').fill('草稿可编辑演示')
  await page.getByTestId('skill-summary').fill('演示直接修改草稿版本的 SKILL.md 与附加文件')
  await page.getByTestId('skill-owner').fill('平台组')
  await page.getByTestId('skill-create-content').fill('# 编辑前的正文\n')
  await page.getByTestId('skill-create-save').click()
  await expect(page.getByTestId('skill-create-save')).toHaveCount(0)

  const row = page.getByTestId('skill-row').filter({ hasText: 'draft-edit-demo' })
  await expect(row).toHaveCount(1)
  await row.getByTestId('skill-title').click()
  const drawer = page.getByTestId('skill-drawer')
  await expect(drawer).toBeVisible({ timeout: 20_000 })
  await expect(drawer.getByTestId('skill-version-view')).toContainText('编辑前的正文')
  await expect(drawer.getByTestId('skill-edit-version')).toBeVisible()
  await drawer.getByTestId('skill-edit-version').click()
  await expect(page.getByTestId('skill-edit-version-save')).toBeVisible()

  // 直接改 v1：SKILL.md + 新增附件 + 变更说明；保存后仍是 v1。
  await page.getByTestId('skill-version-content').fill('# 编辑后的正文\n\n草稿已经原地修改。\n')
  await page.getByTestId('skill-add-file').click()
  await page.getByTestId('skill-file-path-0').fill('scripts/draft.sh')
  await page.getByTestId('skill-file-content-0').fill('#!/usr/bin/env bash\necho draft\n')
  await page.getByTestId('skill-version-note').fill('发布前修正正文并加脚本')
  await page.getByTestId('skill-edit-version-save').click()
  await expect(page.getByTestId('skill-edit-version-save')).toHaveCount(0)
  await expect(drawer.getByTestId('skill-version-view')).toContainText('编辑后的正文')
  await expect(drawer.getByTestId('skill-version-picker').locator('option')).toHaveCount(1)
  await drawer.getByTestId('skill-tab-files').click()
  await expect(drawer.getByTestId('skill-files')).toContainText('scripts/draft.sh')
  await drawer.getByTestId('skill-file-item-1').click()
  await expect(drawer.getByTestId('skill-file-preview')).toContainText('echo draft')
  await expect(drawer.getByTestId('skill-version-meta')).toContainText('发布前修正正文并加脚本')

  // 发布 v1 后：编辑草稿版本入口消失（locked），复制安装 Prompt 可用。
  await drawer.getByTestId('skill-publish').click()
  await page.getByTestId('skill-publish-confirm').click()
  await expect(drawer.getByTestId('skill-published-mark')).toBeVisible()
  await expect(drawer.getByTestId('skill-edit-version')).toHaveCount(0)
  await expect(drawer.getByTestId('skill-copy-prompt')).toBeEnabled()

  // 追加 v2（未发布候选）：切到 v2 后又可编辑草稿版本；保存不新增第三个版本。
  await drawer.getByTestId('skill-add-version').click()
  await page.getByTestId('skill-version-content').fill('# v2 候选草稿\n')
  await page.getByTestId('skill-version-save').click()
  await expect(page.getByTestId('skill-version-save')).toHaveCount(0)
  await expect(drawer.getByTestId('skill-version-picker').locator('option')).toHaveCount(2)
  await drawer.getByTestId('skill-version-picker').selectOption('2')
  await expect(drawer.getByTestId('skill-version-view')).toContainText('v2 候选草稿')
  await expect(drawer.getByTestId('skill-edit-version')).toBeVisible()
  await drawer.getByTestId('skill-edit-version').click()
  await page.getByTestId('skill-version-content').fill('# v2 候选草稿（已修正）\n')
  await page.getByTestId('skill-edit-version-save').click()
  await expect(page.getByTestId('skill-edit-version-save')).toHaveCount(0)
  await expect(drawer.getByTestId('skill-version-view')).toContainText('v2 候选草稿（已修正）')
  await expect(drawer.getByTestId('skill-version-picker').locator('option')).toHaveCount(2)
  // 已发布的 v1 仍是锁定版本（编辑入口不显示）。
  await drawer.getByTestId('skill-version-picker').selectOption('1')
  await expect(drawer.getByTestId('skill-published-mark')).toBeVisible()
  await expect(drawer.getByTestId('skill-edit-version')).toHaveCount(0)

  // 丢弃未发布候选 v2：二次确认 → 204；版本回退到已发布 v1，v1 仍可读 / 仍锁定。
  await drawer.getByTestId('skill-version-picker').selectOption('2')
  await expect(drawer.getByTestId('skill-discard-version')).toBeVisible()
  await drawer.getByTestId('skill-discard-version').click()
  await expect(page.getByTestId('skill-discard-version-confirm')).toBeVisible()
  await page.getByTestId('skill-discard-version-confirm').click()
  await expect(page.getByTestId('skill-discard-version-confirm')).toHaveCount(0)
  await expect(drawer.getByTestId('skill-version-picker').locator('option')).toHaveCount(1)
  await expect(drawer.getByTestId('skill-version-view')).toContainText('编辑后的正文')
  await expect(drawer.getByTestId('skill-published-mark')).toBeVisible()
  await expect(drawer.getByTestId('skill-edit-version')).toHaveCount(0)
})

test('⑨ D-101：二进制附件 + 超过旧限制的包可导入（>50 文件 / >200 KiB 文本）', async ({ page }, testInfo) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  const md = [
    '---',
    'name: binary-demo',
    'description: "二进制附件与放宽限制演示"',
    '---',
    '',
    '# 二进制附件演示',
    '',
  ].join('\n')
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const pngB64 = png.toString('base64')
  const entries: Array<{ path: string; content: string; encoding?: 'utf-8' | 'base64' }> = [
    { path: 'SKILL.md', content: md },
    { path: 'assets/logo.png', content: pngB64, encoding: 'base64' },
    { path: 'scripts/large.sh', content: 'x'.repeat(300 * 1024) },
  ]
  for (let i = 0; i < 51; i += 1) {
    entries.push({ path: `notes/f${String(i).padStart(2, '0')}.txt`, content: 'ok' })
  }
  const zipPath = testInfo.outputPath('binary-demo.zip')
  writeFileSync(zipPath, makeDeflatedZip(entries))

  await page.goto('/skills')
  await expect(page.getByTestId('skill-row').first()).toBeVisible({ timeout: 20_000 })
  await page.getByTestId('skill-create').click()
  await expect(page.getByTestId('skill-editor-dropzone')).toBeVisible()
  await page.getByTestId('skill-editor-zip-input').setInputFiles(zipPath)
  await expect(page.getByTestId('skill-editor-upload-status')).toContainText('binary-demo')
  await expect(page.getByTestId('skill-editor-upload-status')).toContainText('53 个附加文件')
  await expect(page.getByTestId('skill-file-binary-0')).toBeVisible()
  await expect(page.getByTestId('skill-file-content-0')).toHaveCount(0)
  await page.getByTestId('skill-create-save').click()
  await expect(page.getByTestId('skill-create-save')).toHaveCount(0)

  const row = page.getByTestId('skill-row').filter({ hasText: 'binary-demo' })
  await expect(row).toHaveCount(1)
  await row.getByTestId('skill-title').click()
  const drawer = page.getByTestId('skill-drawer')
  await drawer.getByTestId('skill-tab-files').click()
  await expect(drawer.getByTestId('skill-files')).toContainText('assets/logo.png')
  await expect(drawer.getByTestId('skill-files')).toContainText('scripts/large.sh')
  await drawer.getByTestId('skill-files').getByRole('button', { name: /assets\/logo\.png/ }).click()
  await expect(drawer.getByTestId('skill-file-preview')).toContainText('二进制文件')
  await expect(drawer.getByTestId('skill-file-preview')).not.toContainText(pngB64)
})

test('⑩ ZIP 炸弹：头部声明大小撒谎时流式解压仍在 10 MiB 处中止；超大 ZIP 文件先被大小拦截', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  const md = ['---', 'name: bomb-demo', 'description: "ZIP 炸弹防护"', '---', '', '# bomb', ''].join('\n')
  // 头部声明 1000 字节，实际 deflate 解压后 11 MiB；不能先物化全部再校验。
  const bomb = makeDeflatedZip([
    { path: 'SKILL.md', content: md },
    { path: 'assets/big.bin', content: 'A'.repeat(11 * 1024 * 1024), declaredSize: 1000 },
  ])
  const oversized = Buffer.alloc(12 * 1024 * 1024, 0)

  await page.goto('/skills')
  await expect(page.getByTestId('skill-row').first()).toBeVisible({ timeout: 20_000 })
  await page.getByTestId('skill-create').click()
  await expect(page.getByTestId('skill-editor-dropzone')).toBeVisible()

  await page.getByTestId('skill-editor-zip-input').setInputFiles({ name: 'bomb.zip', mimeType: 'application/zip', buffer: bomb })
  await expect(page.getByTestId('skill-editor-upload-error')).toContainText('10 MiB', { timeout: 20_000 })
  await expect(page.getByTestId('skill-editor-upload-status')).toHaveCount(0)

  await page.getByTestId('skill-editor-zip-input').setInputFiles({ name: 'huge.zip', mimeType: 'application/zip', buffer: oversized })
  await expect(page.getByTestId('skill-editor-upload-error')).toContainText('11 MiB')
})

test('⑪ ZIP 流式解压：压缩输入按 ≤16 KiB 分块喂给 DecompressionStream，超限后不再消费剩余输入', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/skills')
  await expect(page.getByTestId('skill-row').first()).toBeVisible({ timeout: 20_000 })
  const md = ['---', 'name: stream-probe', 'description: "流式解压探针"', '---', '', '# probe', ''].join('\n')
  const bomb = makeDeflatedZip([
    { path: 'SKILL.md', content: md },
    { path: 'assets/huge.bin', content: 'A'.repeat(64 * 1024 * 1024), declaredSize: 1000 },
  ])
  const probe = await page.evaluate(async (b64) => {
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    const Native = window.DecompressionStream
    const inputChunks: number[] = []
    class SpyDS {
      readable: ReadableStream<Uint8Array>
      writable: WritableStream<Uint8Array>
      constructor(format: string) {
        const native = new Native(format as ConstructorParameters<typeof DecompressionStream>[0]) as unknown as {
          readable: ReadableStream<Uint8Array>
          writable: WritableStream<Uint8Array>
        }
        const counter = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            inputChunks.push(chunk.byteLength)
            controller.enqueue(chunk)
          },
        })
        void counter.readable.pipeTo(native.writable).catch(() => {})
        this.readable = native.readable
        this.writable = counter.writable
      }
    }
    const w = window as unknown as { DecompressionStream: unknown }
    w.DecompressionStream = SpyDS
    const mod = (await import('/src/lib/zip.ts')) as { unzipBytes: (b: ArrayBuffer) => Promise<unknown> }
    let error = ''
    try {
      await mod.unzipBytes(bytes.buffer)
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
    }
    w.DecompressionStream = Native
    return { error, inputChunks }
  }, bomb.toString('base64'))
  expect(probe.error).toContain('10 MiB')
  expect(probe.inputChunks.length).toBeGreaterThan(0)
  expect(Math.max(...probe.inputChunks)).toBeLessThanOrEqual(16 * 1024)
})
