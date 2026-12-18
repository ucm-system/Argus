import { expect, test } from '@playwright/test'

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
  await page.getByTestId('skill-create-refs').fill('runner | evalscope-acc@1.0.0 | Runner 目录')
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
  await expect(drawer).toContainText('evalscope-acc@1.0.0')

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

  // 废弃（带说明）。
  await drawer.getByTestId('skill-deprecate').click()
  await page.getByTestId('skill-deprecate-note').fill('由新版指南替代')
  await page.getByTestId('skill-deprecate-confirm').click()
  await expect(page.getByTestId('skill-deprecate-confirm')).toHaveCount(0)
  await expect(drawer).toContainText('已废弃')
  await expect(drawer).toContainText('由新版指南替代')
  await expect(row).toContainText('已废弃')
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
