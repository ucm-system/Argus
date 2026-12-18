import { expect, test } from '@playwright/test'

/**
 * 长文本元数据编辑体验（D-91 后续）：
 *   - 部署 YAML 库 / Skill 库的元数据输入改为可拖拽（resize-y）的多行输入，长值自动换行并长高；
 *   - 单行语义元数据（标题 / owner / 版本范围 / YAML 库四字段）不因 Enter 插入换行；
 *   - 正文 / 关联对象（Markdown / refs）同样可拖大、自动长高。
 */

test.describe.configure({ mode: 'serial' })

async function boxHeight(locator: import('@playwright/test').Locator) {
  return locator.evaluate((el) => Math.round(el.getBoundingClientRect().height))
}

async function resizable(locator: import('@playwright/test').Locator) {
  return locator.evaluate((el) => getComputedStyle(el).resize)
}

test('部署 YAML 库：元数据输入可换行长高、可拖拽，Enter 不插入换行', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/deploy-yamls')
  const row = page.getByTestId('deploy-yaml-row').first()
  await expect(row).toBeVisible({ timeout: 20_000 })
  await row.getByRole('button', { name: '编辑' }).click()

  const model = page.getByTestId('deploy-yaml-edit-model')
  await expect(model).toBeVisible()
  expect(await model.evaluate((el) => el.tagName)).toBe('TEXTAREA')
  expect(await resizable(model)).toBe('vertical')

  const before = await boxHeight(model)
  const longValue = `Qwen3-32B-${'超长机型与框架描述需要完整可见以便核对版本'.repeat(8)}`
  await model.fill(longValue)
  await expect.poll(async () => boxHeight(model)).toBeGreaterThan(before)
  // 长文本在框内换行，不再靠横向滚动看尾巴。
  const overflow = await model.evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(overflow).toBeLessThanOrEqual(1)
  // Enter 不插入换行（单行语义元数据），避免触发后端「不能含控制字符」校验。
  await model.press('Enter')
  expect(await model.inputValue()).not.toContain('\n')
  await expect(model).toHaveValue(longValue)
  await page.getByRole('button', { name: '取消' }).click()
})

test('Skill 库：编辑元数据的摘要 / Runner / 标签 / 标题可长高，正文与 refs 也可拉大', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/skills')
  const row = page.getByTestId('skill-row').first()
  await expect(row).toBeVisible({ timeout: 20_000 })
  await row.getByRole('button', { name: '编辑' }).click()

  // 摘要：原来是固定两行的 Textarea；现在可拖拽、内容多了自动长高。
  const summary = page.getByTestId('skill-summary')
  await expect(summary).toBeVisible()
  expect(await resizable(summary)).toBe('vertical')
  const summaryBefore = await boxHeight(summary)
  await summary.fill('这是一段需要完整核对的 Skill 摘要，'.repeat(18) + '\n第二行补充说明。')
  await expect.poll(async () => boxHeight(summary)).toBeGreaterThan(summaryBefore)

  // 适用 Runner / 标签：从单行 Input 改为可换行的多行输入（解析仍支持换行 / 逗号分隔）。
  const runners = page.getByTestId('skill-runners')
  expect(await runners.evaluate((el) => el.tagName)).toBe('TEXTAREA')
  expect(await resizable(runners)).toBe('vertical')
  const runnersBefore = await boxHeight(runners)
  await runners.fill(
    'genet-deploy, aisbench-acc, aisbench-perf, aisbench-sla, evalscope-acc, agentx, endpoint-probe, '.repeat(3).slice(0, -2),
  )
  await expect.poll(async () => boxHeight(runners)).toBeGreaterThan(runnersBefore)

  const tags = page.getByTestId('skill-tags')
  expect(await tags.evaluate((el) => el.tagName)).toBe('TEXTAREA')
  expect(await resizable(tags)).toBe('vertical')

  // 标题（单行语义）：可长高、Enter 不插入换行。
  const title = page.getByTestId('skill-title-input')
  expect(await resizable(title)).toBe('vertical')
  const titleBefore = await boxHeight(title)
  const longTitle = 'AISBench 测试设计指南：' + '长标题需要完整显示而不是被输入框裁掉'.repeat(4)
  await title.fill(longTitle)
  await expect.poll(async () => boxHeight(title)).toBeGreaterThan(titleBefore)
  await title.press('Enter')
  expect(await title.inputValue()).toBe(longTitle)
  // 中文输入法确认候选词的 Enter（isComposing）不应被单行输入的 preventDefault 吞掉。
  const composingPrevented = await title.evaluate((el) => {
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true })
    el.dispatchEvent(ev)
    return ev.defaultPrevented
  })
  expect(composingPrevented).toBe(false)
  await page.getByRole('button', { name: '取消' }).click()

  // 新建 Skill：正文 / 关联对象是多行可拉大的输入，长 Markdown 自动长高。
  await page.getByTestId('skill-create').click()
  const content = page.getByTestId('skill-create-content')
  expect(await content.evaluate((el) => el.tagName)).toBe('TEXTAREA')
  expect(await resizable(content)).toBe('vertical')
  const contentBefore = await boxHeight(content)
  await content.fill('# 标题\n\n' + '一段很长的正文，需要上下对照着编辑。\n'.repeat(40))
  await expect.poll(async () => boxHeight(content)).toBeGreaterThan(contentBefore)
  expect(await resizable(page.getByTestId('skill-create-refs'))).toBe('vertical')
})
