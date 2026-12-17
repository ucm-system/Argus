import { expect, test, type Page } from '@playwright/test'

/**
 * 部署描述结构化视图（D-90）的交互验收。
 *
 * 覆盖：默认原文 → 解析护栏 → 结构化编辑写回同一个 `deploy.input` 原文 →
 * 角色增删改 → 镜像选择器（可用与降级两条路径）→ 展开弹窗。
 */

const PLACEHOLDER = `environment:
  queue: genet-exclusive
roles:
  - name: engine
    image: registry.example.com/flash_stor/vllm-ascend:v1
    replicas: 1
    http:
      ports: [8000]
service:
  role: engine
  type: ClusterIP
  port: 80
`

async function openSubmit(page: Page): Promise<void> {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/submit')
  await expect(page.getByLabel('runner 1 Runner')).toContainText('aisbench', { timeout: 15_000 })
}

async function fillDeployYaml(page: Page, text: string): Promise<void> {
  const editor = page.getByLabel('部署描述 YAML')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(text)
}

test('默认视图是原文 YAML；结构化是可选切换', async ({ page }) => {
  await openSubmit(page)
  await expect(page.getByTestId('deploy-input-mode')).toBeVisible()
  await expect(page.getByLabel('部署描述 YAML')).toBeVisible()
  await expect(page.getByTestId('stack-values-input')).toHaveCount(0)

  await fillDeployYaml(page, PLACEHOLDER)
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()
  await expect(page.getByTestId('stack-values-input')).toBeVisible()
  await expect(page.getByTestId('stack-values-input-roles-role-0')).toContainText('engine')
})

test('原文解析失败 / roles 不是具名列表时禁止切入结构化', async ({ page }) => {
  await openSubmit(page)

  await fillDeployYaml(page, 'roles:\n  - name: engine\n   image: broken\n')
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()
  await expect(page.getByTestId('stack-values-input')).toHaveCount(0)
  await expect(page.getByLabel('部署描述 YAML')).toBeVisible()

  await fillDeployYaml(page, 'roles:\n  engine:\n    image: x\n')
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()
  await expect(page.getByTestId('stack-values-input')).toHaveCount(0)
})

test('结构化编辑写回同一个 deploy.input 原文（隐藏原文通道可核对）', async ({ page }) => {
  await openSubmit(page)
  await fillDeployYaml(page, PLACEHOLDER)
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()

  await page.getByTestId('stack-values-input-roles-field-replicas').fill('2')
  const raw = page.getByTestId('stack-values-input-value')
  await expect(raw).toHaveValue(/replicas: 2/)
  // 注释 / 其他键不丢
  await expect(raw).toHaveValue(/queue: genet-exclusive/)

  // 切回原文：看到的必须是同一份内容
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '原文 YAML' }).click()
  await expect(page.getByLabel('部署描述 YAML')).toContainText('replicas: 2')
})

test('角色：新增 / 改名同步引用 / 删除', async ({ page }) => {
  await openSubmit(page)
  await fillDeployYaml(page, PLACEHOLDER)
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()

  await page.getByTestId('stack-values-input-roles-add-role').click()
  await expect(page.getByTestId('stack-values-input-roles-role-1')).toBeVisible()

  // 改名 engine → prefill：service.role 与 gang 里的引用要跟着改
  await page.getByTestId('stack-values-input-roles-role-0').click()
  await page.getByTestId('stack-values-input-roles-field-name').fill('prefill')
  const raw = page.getByTestId('stack-values-input-value')
  await expect(raw).toHaveValue(/role: prefill/)

  await page.getByTestId('stack-values-input-roles-remove-role').click()
  await expect(page.getByTestId('stack-values-input-roles-role-1')).toHaveCount(0)
})

test('镜像选择器：可用时选标签写回镜像字段；不可用时提示手填且不挡提交', async ({ page }) => {
  await openSubmit(page)
  await fillDeployYaml(page, PLACEHOLDER)
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()

  await page.getByTestId('stack-values-input-roles-pick-image').click()
  await expect(page.getByTestId('stack-image-tree')).toBeVisible()
  await page.getByTestId('stack-image-node-flash_stor/vllm-ascend').click()
  await page.getByTestId('stack-image-tag-latest').click()
  await expect(page.getByTestId('stack-values-input-roles-field-image')).toHaveValue(
    'harbor.example.com/flash_stor/vllm-ascend:latest',
  )

  // 降级：把 mock 的镜像目录换成 available:false
  await page.evaluate(async () => {
    const mock = (await import('/src/api/mock.ts')) as {
      mockApi: { listImages: (keyword?: string, limit?: number) => Promise<unknown> }
    }
    mock.mockApi.listImages = async () => ({
      available: false,
      reason: 'registry_not_configured',
      message: '控制面未配置镜像仓',
    })
  })
  await page.getByTestId('stack-values-input-roles-pick-image').click()
  await expect(page.getByTestId('stack-image-unavailable')).toContainText('registry_not_configured')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('submit-task')).toBeEnabled()
})

test('结构化模式可展开为大窗编辑', async ({ page }) => {
  await openSubmit(page)
  await fillDeployYaml(page, PLACEHOLDER)
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()

  await page.getByTestId('deploy-stack-expand').click()
  await expect(page.getByTestId('expanded-stack-values-input')).toBeVisible()
  await page.getByTestId('expanded-deploy-stack-collapse').click()
  await expect(page.getByTestId('stack-values-input')).toBeVisible()
})

test('指引：runner.yaml 的 description 渲染成「怎么填」面板，placeholder 提供示例值', async ({ page }) => {
  await openSubmit(page)
  await fillDeployYaml(page, PLACEHOLDER)
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()

  // 「怎么填」面板来自 runner.yaml 的 description，默认展开（不知道怎么填时先看它）
  const guide = page.getByTestId('stack-values-input-guide')
  await expect(guide).toBeVisible()
  await expect(guide).toContainText('Genet')

  // 字段占位来自 runner.yaml 的 placeholder（mock fixture 的示例镜像 / 队列）
  await expect(page.getByTestId('stack-values-input-roles-field-image')).toHaveAttribute(
    'placeholder',
    /vllm|registry/,
  )
})

test('按示例补全角色：只补没填的字段', async ({ page }) => {
  await openSubmit(page)
  await fillDeployYaml(page, 'roles:\n  - name: engine\n')
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()

  await page.getByTestId('stack-values-input-roles-fill-from-example').click()
  const raw = page.getByTestId('stack-values-input-value')
  await expect(raw).toHaveValue(/image:/)
  await expect(raw).toHaveValue(/name: engine/)
})

test('提交前提示：缺 service.role / 缺端口 / 缺队列时提醒，但不拦截提交', async ({ page }) => {
  await openSubmit(page)
  await fillDeployYaml(page, 'roles:\n  - name: engine\n')
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()

  const hints = page.getByTestId('stack-values-input-hints')
  await expect(hints).toContainText('service.role')
  await expect(hints).toContainText('http.ports')
  await expect(hints).toContainText('environment.queue')
  await expect(page.getByTestId('submit-task')).toBeEnabled()
})

test('从部署 YAML 库选择：列出条目并把原文填进 deploy.input', async ({ page }) => {
  await openSubmit(page)
  await page.getByTestId('deploy-open-library').click()
  await expect(page.getByTestId('deploy-yaml-library-picker')).toBeVisible()
  await page.getByTestId('deploy-yaml-entry-1-pick').click()

  // 填的是库里的原文（mock 条目：service.role=engine + roles[0].http.ports=[8000]）
  await expect(page.getByLabel('部署描述 YAML')).toContainText('role: engine')
  await expect(page.getByLabel('部署描述 YAML')).toContainText('ports: [8000]')
})

test('从部署 YAML 库选择：按模型分组 + 四维筛选 + 多关键字搜索', async ({ page }) => {
  await openSubmit(page)

  // 造出同一模型的多种配置 + 另一个模型（seq 2/3/4；seq 1 是 mock 种子）
  await page.evaluate(async () => {
    const mod = (await import('/src/api/mock.ts')) as {
      mockApi: {
        createDeployYaml: (body: {
          model: string
          framework: string
          ucm: string
          machine_type: string
          yaml: string
        }) => Promise<unknown>
        publishDeployYaml: (entryId: string, body: { version: number }) => Promise<unknown>
      }
    }
    const rows = [
      ['GLM5.3', 'sglang', 'v0.21.0', 'A2 单机 8 卡'],
      ['GLM5.3', 'vllm-ascend', 'v0.21.0', 'A2 单机 8 卡'],
      ['Qwen3-32B', 'vllm', 'v0.20.0', 'A3 单机'],
    ] as const
    for (const [model, framework, ucm, machine_type] of rows) {
      const created = (await mod.mockApi.createDeployYaml({
        model,
        framework,
        ucm,
        machine_type,
        yaml: `# ${model}-${framework}-${ucm}\nservice:\n  role: engine\n`,
      })) as { id: string }
      // D-92：新建条目只是未发布候选；选择器只列已发布条目，所以这里显式发布 v1。
      await mod.mockApi.publishDeployYaml(created.id, { version: 1 })
    }
  })

  const trigger = page.getByTestId('deploy-open-library')
  // 选择按钮是带边框的按钮，不再是纯文字链接观感
  expect(await trigger.evaluate((el) => getComputedStyle(el).borderTopStyle)).not.toBe('none')
  await trigger.click()

  const picker = page.getByTestId('deploy-yaml-library-picker')
  await expect(picker).toBeVisible()
  const groups = picker.getByTestId('deploy-yaml-model-group')
  await expect(groups).toHaveCount(2)

  // 同一模型分组：组内按框架 → UCM 排序，且配置数写在组头
  const glmGroup = groups.filter({ hasText: 'GLM5.3' })
  await expect(glmGroup).toContainText('3 种配置')
  const glmRows = glmGroup.locator('tr[data-testid^="deploy-yaml-entry-"]')
  await expect(glmRows).toHaveCount(3)
  await expect(glmRows.nth(0)).toContainText('sglang')
  await expect(glmRows.nth(1)).toContainText('v0.20.0')
  await expect(glmRows.nth(2)).toContainText('v0.21.0')

  // 四维筛选：模型 → 框架 → UCM，逐级收窄
  await picker.getByLabel('按模型筛选').selectOption('GLM5.3')
  await expect(picker.getByTestId('deploy-yaml-picker-summary')).toContainText('显示 3 / 4 条')
  await picker.getByLabel('按框架筛选').selectOption('vllm-ascend')
  await expect(picker.locator('tr[data-testid^="deploy-yaml-entry-"]')).toHaveCount(2)
  await picker.getByLabel('按UCM 版本筛选').selectOption('v0.21.0')
  await expect(picker.locator('tr[data-testid^="deploy-yaml-entry-"]')).toHaveCount(1)
  await expect(picker.getByTestId('deploy-yaml-entry-3')).toBeVisible()

  // 多关键字搜索（空格 = AND）+ 空态 + 清除条件
  await picker.getByTestId('deploy-yaml-picker-clear').click()
  await expect(picker.locator('tr[data-testid^="deploy-yaml-entry-"]')).toHaveCount(4)
  await picker.getByTestId('deploy-yaml-picker-search').fill('glm5.3 vllm')
  await expect(picker.locator('tr[data-testid^="deploy-yaml-entry-"]')).toHaveCount(2)
  await picker.getByTestId('deploy-yaml-picker-search').fill('不存在的模型')
  await expect(picker.getByTestId('deploy-yaml-picker-empty')).toBeVisible()
  await picker.getByRole('button', { name: '清除搜索和筛选' }).click()
  await expect(picker.locator('tr[data-testid^="deploy-yaml-entry-"]')).toHaveCount(4)

  // 行内选择按钮同样带边框，选中对应配置填入原文
  const pickButton = picker.getByTestId('deploy-yaml-entry-3-pick')
  expect(await pickButton.evaluate((el) => getComputedStyle(el).borderTopStyle)).not.toBe('none')
  await pickButton.click()
  await expect(page.getByLabel('部署描述 YAML')).toContainText('# GLM5.3-vllm-ascend-v0.21.0')
})
