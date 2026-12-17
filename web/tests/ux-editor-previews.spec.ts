import { expect, test, type Locator, type Page } from '@playwright/test'

async function expectEditorFillsParent(page: Page, editor: Locator): Promise<void> {
  await expect.poll(async () => {
    const box = await editor.boundingBox()
    const parentHeight = await editor.evaluate((el) => el.parentElement?.getBoundingClientRect().height ?? 0)
    return box && parentHeight > 0 ? box.height / parentHeight : 0
  }).toBeGreaterThan(0.9)
  const box = await editor.boundingBox()
  const vh = await page.evaluate(() => window.innerHeight)
  expect(box?.height ?? 0, '弹窗内编辑器应明显高于旧的 50vh 上限').toBeGreaterThan(vh * 0.55)
}

test('服务部署 YAML 可展开编辑，关闭后内容与焦点都回到原编辑器', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/submit')
  await expect(page.getByLabel('runner 1 Runner')).toContainText('aisbench', { timeout: 15_000 })

  await page.getByRole('button', { name: '展开 YAML 编辑器' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const editor = dialog.getByLabel('部署描述 YAML')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText('provider: genet\nparameters:\n  model: Qwen3-32B-Expanded')
  await expect(editor).toContainText('Qwen3-32B-Expanded')

  await page.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByLabel('部署描述 YAML')).toContainText('Qwen3-32B-Expanded')
  await expect(page.getByTestId('yaml-editor-expand')).toBeFocused()
})

test('JSON 文件展开预览使用浅色 surface，不使用日志终端黑底', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/tasks/t-20261105-0006')
  await expect(page.getByTestId('task-result-panel')).toBeVisible({ timeout: 15_000 })
  await page.evaluate(async () => {
    const mock = (await import('/src/api/mock.ts')) as {
      mockApi: { downloadFile: (taskId: string, path: string) => Promise<Blob> }
    }
    mock.mockApi.downloadFile = async () => new Blob([
      JSON.stringify({ accuracy: { gsm8k: 0.93 }, config: { limit: 200, enabled: true } }),
    ], { type: 'application/json' })
  })
  await page.getByRole('tab', { name: /文件/ }).click()
  await page.getByLabel('搜索当前 Runner 文件').fill('result.json')
  await page.getByTestId('artifact-view').click()
  await expect(page.getByRole('dialog')).toBeVisible()
  const tree = page.getByTestId('artifact-json-tree')
  await expect(tree).toBeVisible({ timeout: 15_000 })

  const colors = await tree.evaluate((el) => {
    const probe = document.createElement('div')
    document.body.appendChild(probe)
    probe.style.backgroundColor = 'var(--color-surface)'
    const surface = getComputedStyle(probe).backgroundColor
    probe.style.backgroundColor = 'var(--color-terminal)'
    const terminal = getComputedStyle(probe).backgroundColor
    probe.remove()
    return { actual: getComputedStyle(el).backgroundColor, surface, terminal }
  })
  expect(colors.actual).toBe(colors.surface)
  expect(colors.actual).not.toBe(colors.terminal)
  await expect(tree).toHaveClass(/border-line-soft/)
})

// #391：展开弹窗内编辑器由 flex 布局撑满可用高度，不能被 autogrow 写入的内联 50vh height 封顶；
// 行内编辑器仍保持 autogrow + 50vh 上限（#267 不回归）。
test('展开弹窗内 YAML / Runner 输入编辑器撑满可用高度，行内仍封顶 50vh', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/submit')
  await expect(page.getByLabel('runner 1 Runner')).toContainText('aisbench', { timeout: 15_000 })

  // 行内先喂足够多内容：autogrow 应生效但封顶在 50vh（1000 × 0.5 = 500）。
  const inlineEditor = page.getByTestId('jsonl-editor-1')
  const longJsonl = Array.from({ length: 120 }, (_, i) => JSON.stringify({ dataset: `/data/${i}.jsonl` })).join('\n')
  await page.getByLabel('runner 1 输入').fill(longJsonl)
  await expect.poll(async () => (await inlineEditor.boundingBox())?.height ?? 0).toBeGreaterThan(300)
  const inlineHeight = (await inlineEditor.boundingBox())?.height ?? 0
  expect(inlineHeight, '行内编辑器仍应封顶在约 50vh').toBeLessThanOrEqual(500 + 4)

  // 部署描述 YAML：弹窗内容区是 flex 列，编辑器要吃掉剩余高度。
  await page.getByRole('button', { name: '展开 YAML 编辑器' }).click()
  let dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expectEditorFillsParent(page, dialog.locator('[data-testid="yaml-editor"]'))
  await page.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog).toHaveCount(0)

  // Runner 原始输入：展开后同样撑满，长内容在编辑器内部滚动而不是把高度锁在 50vh。
  await page.getByTestId('input-expand-1').click()
  dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const expandedEditor = dialog.getByTestId('expanded-jsonl-editor-1')
  await expect(expandedEditor).toBeVisible()
  await expectEditorFillsParent(page, expandedEditor)
  await expect.poll(async () =>
    expandedEditor.locator('.cm-scroller').evaluate((el) => el.scrollHeight > el.clientHeight),
  ).toBe(true)
  await page.getByRole('button', { name: '收起 runner 1 编辑器' }).click()
  await expect(dialog).toHaveCount(0)

  // 关闭大窗回到行内：仍是原来的 50vh 封顶高度。
  await expect.poll(async () => (await inlineEditor.boundingBox())?.height ?? 0).toBeLessThanOrEqual(500 + 4)
})
