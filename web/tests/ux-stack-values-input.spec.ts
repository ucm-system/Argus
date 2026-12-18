import { expect, test, type Locator, type Page } from '@playwright/test'

/**
 * 部署描述结构化视图（D-90）的交互验收。
 *
 * 覆盖：默认原文 → 解析护栏 → 结构化编辑写回同一个 `deploy.input` 原文 →
 * 角色增删改 → 镜像选择器（可用与降级两条路径）→ 展开弹窗；
 * 以及表单体验（#405）：可见标签、桌面 / 窄屏的列对齐、多角色列表、资源表、字段树菜单、往返保真。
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

async function toStructured(page: Page, yaml: string): Promise<void> {
  // 已在结构化视图时先切回原文：原文编辑器在结构化视图下是隐藏的
  if (await page.getByTestId('stack-values-input').isVisible()) {
    await page.getByTestId('deploy-input-mode').getByRole('button', { name: '原文 YAML' }).click()
  }
  await fillDeployYaml(page, yaml)
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()
  await expect(page.getByTestId('stack-values-input')).toBeVisible()
}

async function box(locator: Locator) {
  await expect(locator).toBeVisible()
  const b = await locator.boundingBox()
  expect(b).not.toBeNull()
  return b!
}

/** 切到角色面板的某个页签：宽面板用页签，窄面板用「切换页签」下拉。 */
async function openRoleTab(page: Page, name: string, value: string): Promise<void> {
  const tab = page.getByRole('tab', { name })
  if (await tab.isVisible()) {
    await tab.click()
    return
  }
  await page.getByLabel('切换页签', { exact: true }).selectOption(value)
}

const MULTI_ROLE = `environment:
  queue: genet-exclusive
service:
  role: proxy
  port: 80
gang: [prefill]
roles:
  - name: prefill
    image: registry.example.com/flash_stor/vllm-ascend:v1
    replicas: 1
    podsPerInstance: 1
    http:
      ports: [8000]
    resources:
      requests:
        cpu: "8"
        memory: 256Gi
      limits:
        cpu: "8"
  - name: proxy
    image: registry.example.com/flash_stor/proxy:v1
    launch: pdProxy
    dependencies: [prefill]
    http:
      ports: [8080]
      servingPods: leaderOnly
`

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

  // 添加角色：填名称（回车确认）
  await page.getByTestId('stack-values-input-roles-add-role').click()
  await page.getByTestId('stack-values-input-roles-new-role-name').fill('decode')
  await page.getByTestId('stack-values-input-roles-new-role-name').press('Enter')
  await expect(page.getByTestId('stack-values-input-roles-role-1')).toBeVisible()

  // 改名 engine → prefill：service.role 与 gang 里的引用要跟着改
  await page.getByTestId('stack-values-input-roles-role-0').click()
  await page.getByTestId('stack-values-input-roles-manage-role').locator('summary').click()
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

test('指引：runner.yaml 的 description 渲染成「怎么填」面板（默认收起），placeholder 提供示例值', async ({ page }) => {
  await openSubmit(page)
  await fillDeployYaml(page, PLACEHOLDER)
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()

  // 「怎么填」面板来自 runner.yaml 的 description：默认收起，不占首屏；点顶部按钮才展开
  const guide = page.getByTestId('stack-values-input-guide')
  await expect(guide).toBeHidden()
  await page.getByRole('button', { name: '怎么填' }).click()
  await expect(guide).toBeVisible()
  await expect(guide).toContainText('Genet')

  // 字段占位来自 runner.yaml 的 placeholder（mock fixture 的示例镜像 / 队列），并标明是示例
  await expect(page.getByTestId('stack-values-input-roles-field-image')).toHaveAttribute(
    'placeholder',
    /vllm|registry/,
  )
  await expect(page.getByTestId('stack-values-input-roles-field-image')).toHaveAttribute('placeholder', /^示例 /)
})

test('顶部摘要：提交前提示条数；「查看生成的 YAML」跟随编辑实时更新', async ({ page }) => {
  await openSubmit(page)
  await fillDeployYaml(page, 'roles:\n  - name: engine\n')
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()

  // 缺 service.role / 端口 / 队列 → 顶部给出条数与清单
  await expect(page.getByTestId('stack-values-input')).toContainText(/提交前提示：\d+ 条/)

  await page.getByRole('button', { name: '查看生成的 YAML' }).click()
  const yaml = page.getByTestId('stack-values-input-yaml')
  await expect(yaml).toContainText('name: engine')

  await page.getByTestId('stack-values-input-roles-field-replicas').fill('3')
  await expect(yaml).toContainText('replicas: 3')
})

test('按示例补全角色：取示例里的同名角色，只补没填的字段；没有同名角色就不补', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, 'roles:\n  - name: prefill\n    image: keep-me\n')
  const raw = page.getByTestId('stack-values-input-value')

  // 示例里的同名角色是 prefill：补上缺的字段，已填的 image 不覆盖
  await page.getByTestId('stack-values-input-roles-fill-from-example').click()
  await expect(raw).toHaveValue(/image: keep-me/)
  await expect(raw).toHaveValue(/replicas: 1/)
  await expect(raw).not.toHaveValue(/name: decode/)

  // decode 角色取 decode 的示例（不是第一个角色 prefill 的）
  await toStructured(page, 'roles:\n  - name: decode\n')
  await page.getByTestId('stack-values-input-roles-fill-from-example').click()
  await expect(raw).toHaveValue(/- 28283/)
  await expect(raw).not.toHaveValue(/- 28281/)

  // 示例里没有的角色名：不补，提示里列出示例角色
  await toStructured(page, 'roles:\n  - name: engine\n')
  await page.getByTestId('stack-values-input-roles-fill-from-example').click()
  await expect(page.getByText('示例里没有叫 engine 的角色')).toBeVisible()
  await expect(raw).not.toHaveValue(/image:/)
})

test('提交前提示：缺 service.role / 缺端口时提醒，但不拦截提交', async ({ page }) => {
  await openSubmit(page)
  await fillDeployYaml(page, 'roles:\n  - name: engine\n')
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '结构化' }).click()

  const hints = page.getByTestId('stack-values-input-hints')
  await expect(hints).toContainText('service.role')
  await expect(hints).toContainText('http.ports')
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

test('核心字段都有可见标签：标签与控件关联，点标签能聚焦，不靠 placeholder 猜', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, PLACEHOLDER)

  const check = async (text: string, control: Locator) => {
    await expect(control, `${text} 应可见`).toBeVisible()
    const id = await control.getAttribute('id')
    expect(id, `${text} 的控件应有 id`).toBeTruthy()
    const label = page.locator(`label[for="${id}"]`)
    await expect(label, `${text} 应有可见标签`).toBeVisible()
    await expect(label).toContainText(text)
    await label.click()
    await expect(control, `点「${text}」标签应聚焦控件`).toBeFocused()
  }

  // 运行与镜像（默认页签）
  await check('镜像', page.getByTestId('stack-values-input-roles-field-image'))
  await check('实例数', page.getByTestId('stack-values-input-roles-field-replicas'))
  await check('每实例 Pod 数', page.getByTestId('stack-values-input-roles-field-podsPerInstance'))
  await check('提供服务的 Pod', page.getByLabel('提供服务的 Pod'))

  // 启动与文件
  await openRoleTab(page, '启动与文件', 'files')
  await check('启动脚本路径', page.getByTestId('stack-values-input-roles-field-script'))

  // Pod 设置
  await openRoleTab(page, 'Pod 设置', 'pod')
  await check('脚本调用方式', page.getByLabel('脚本调用方式'))

  // 管理角色
  await page.getByTestId('stack-values-input-roles-manage-role').locator('summary').click()
  await check('角色名', page.getByTestId('stack-values-input-roles-field-name'))

  // 方案关系
  await page.getByTestId('stack-values-input-topology').click()
  await check('服务入口角色', page.getByTestId('stack-values-input-service-role'))
  await check('Service 类型', page.getByLabel('Service 类型'))
  await check('Service 端口', page.getByLabel('Service 端口'))
  await check('Volcano 队列', page.getByTestId('stack-values-input-queue'))
})

test('桌面 1280：Service 与资源表按列对齐，资源新增行与已有行同列同宽', async ({ page }) => {
  await openSubmit(page)
  await page.setViewportSize({ width: 1280, height: 1000 })
  await toStructured(page, MULTI_ROLE)

  // 方案关系：入口角色与类型同一行、同高同宽；端口与入口角色同一列
  await page.getByTestId('stack-values-input-topology').click()
  const role = await box(page.getByTestId('stack-values-input-service-role'))
  const type = await box(page.getByLabel('Service 类型'))
  const port = await box(page.getByLabel('Service 端口'))
  expect(Math.abs(role.y - type.y)).toBeLessThanOrEqual(1)
  expect(Math.abs(role.height - type.height)).toBeLessThanOrEqual(1)
  expect(Math.abs(role.width - type.width)).toBeLessThanOrEqual(1)
  expect(Math.abs(role.x - port.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(role.width - port.width)).toBeLessThanOrEqual(1)

  // 资源表（第一个角色的「计算资源」）：requests / limits 两列在已有行与新增行之间同列同宽
  await page.getByTestId('stack-values-input-roles-role-0').click()
  await openRoleTab(page, '计算资源', 'resources')
  const cpuReq = await box(page.getByLabel('requests cpu 数量'))
  const memReq = await box(page.getByLabel('requests memory 数量'))
  const newReq = await box(page.getByLabel('requests 新资源数量'))
  const cpuLim = await box(page.getByLabel('limits cpu 数量'))
  const newLim = await box(page.getByLabel('limits 新资源数量'))
  for (const other of [memReq, newReq]) {
    expect(Math.abs(other.x - cpuReq.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(other.width - cpuReq.width)).toBeLessThanOrEqual(1)
  }
  expect(Math.abs(newLim.x - cpuLim.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(newLim.width - cpuLim.width)).toBeLessThanOrEqual(1)
  // 同一行里 requests 在 limits 左边
  expect(cpuReq.x + cpuReq.width).toBeLessThanOrEqual(cpuLim.x)
})

test('窄屏 390：不横向溢出、控件不出框、按钮可辨认，资源行改为上下两行', async ({ page }) => {
  await openSubmit(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await toStructured(page, MULTI_ROLE)

  const form = page.getByTestId('stack-values-input')
  const expectFits = async () => {
    const formBox = await box(form)
    expect(await form.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)

    for (const selector of ['input:visible', 'select:visible']) {
      const controls = form.locator(selector)
      const total = await controls.count()
      expect(total).toBeGreaterThan(0)
      for (let i = 0; i < total; i += 1) {
        const b = await controls.nth(i).boundingBox()
        expect(b).not.toBeNull()
        expect(b!.x).toBeGreaterThanOrEqual(formBox.x - 1)
        expect(b!.x + b!.width).toBeLessThanOrEqual(formBox.x + formBox.width + 1)
      }
    }

    // 可见按钮都够大：行尾图标按钮 32px、字段树菜单 28px、端口 chip 的移除 24px、问号说明按钮 24px（共用组件的既有尺寸）
    const buttons = form.locator('button:visible')
    const count = await buttons.count()
    expect(count).toBeGreaterThan(5)
    for (let i = 0; i < count; i += 1) {
      const b = await buttons.nth(i).boundingBox()
      expect(b!.width).toBeGreaterThanOrEqual(24)
      expect(b!.height).toBeGreaterThanOrEqual(24)
    }
  }

  // 窄面板：页签换成「切换页签」下拉
  await expect(page.getByRole('tab', { name: '计算资源' })).toBeHidden()
  await page.getByLabel('切换页签', { exact: true }).selectOption('resources')
  await expectFits()

  // 资源行：键在上，申请量 / 上限 在下一行并排
  const key = await box(form.locator('code').filter({ hasText: /^cpu$/ }))
  const req = await box(page.getByLabel('requests cpu 数量'))
  const lim = await box(page.getByLabel('limits cpu 数量'))
  expect(req.y).toBeGreaterThan(key.y)
  expect(Math.abs(req.y - lim.y)).toBeLessThanOrEqual(1)

  // 方案关系同样不溢出
  await page.getByTestId('stack-values-input-topology').click()
  await expectFits()
})

test('多角色：宽容器是左侧导航 + 右侧编辑区，窄容器回到横向 tab', async ({ page }) => {
  await openSubmit(page)
  await page.setViewportSize({ width: 1280, height: 1000 })
  await toStructured(page, MULTI_ROLE)

  // 内联窄容器（1280 下结构化视图约 554px）：横向 tab，两个角色在同一行
  const r0 = await box(page.getByTestId('stack-values-input-roles-role-0'))
  const r1 = await box(page.getByTestId('stack-values-input-roles-role-1'))
  expect(Math.abs(r0.y - r1.y)).toBeLessThanOrEqual(1)
  await page.getByTestId('stack-values-input-roles-role-1').click()
  await expect(page.getByTestId('stack-values-input-roles')).toContainText('角色 proxy')

  // 展开弹窗（宽容器）：角色列表在编辑区左侧，行内带镜像与规模摘要
  await page.getByTestId('deploy-stack-expand').click()
  const list0 = page.getByTestId('expanded-stack-values-input-roles-role-0')
  const listBox = await box(list0)
  const imageBox = await box(page.getByTestId('expanded-stack-values-input-roles-field-image'))
  expect(listBox.x + listBox.width).toBeLessThanOrEqual(imageBox.x)
  await expect(list0).toContainText('vllm-ascend:v1')
  await expect(list0).toContainText('1 × 1')
  await list0.click()
  await expect(page.getByTestId('expanded-stack-values-input-roles')).toContainText('角色 prefill')
  await page.getByTestId('expanded-deploy-stack-collapse').click()
})

test('资源表：新增行只写填了值的那个桶；两个桶都空时不写入并报错；删除整行', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, MULTI_ROLE)
  const raw = page.getByTestId('stack-values-input-value')
  const form = page.getByTestId('stack-values-input')
  await openRoleTab(page, '计算资源', 'resources')

  // 新增一行：只填 requests → limits 的键不写入
  await page.getByLabel('新资源键', { exact: true }).fill('huawei.com/Ascend910')
  await page.getByLabel('requests 新资源数量').fill('8')
  await page.getByTestId('stack-values-input-roles-resources-add').click()
  await expect(raw).toHaveValue(/huawei.com\/Ascend910: "8"/)
  await expect(page.getByLabel('limits huawei.com/Ascend910 数量')).toHaveValue('')
  await expect(page.getByLabel('新资源键', { exact: true })).toHaveValue('')
  await expect(page.getByLabel('requests 新资源数量')).toHaveValue('')

  // 两个桶都空：不写入，报错
  await page.getByLabel('新资源键', { exact: true }).fill('nvidia.com/gpu')
  await page.getByTestId('stack-values-input-roles-resources-add').click()
  await expect(form.getByRole('alert')).toContainText('至少填一项')
  await expect(raw).not.toHaveValue(/nvidia.com\/gpu/)

  // 删除整行：requests / limits 里的同名键一起删
  await page.getByRole('button', { name: '移除资源 huawei.com/Ascend910' }).click()
  await expect(raw).not.toHaveValue(/huawei.com\/Ascend910/)
})

test('通用字段树：受管键不在树里重复出现；类型切换与删除收进行尾菜单', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, PLACEHOLDER)
  const raw = page.getByTestId('stack-values-input-value')

  // 角色树在「Pod 设置 → 高级设置」里：只列没有专用控件的键
  await openRoleTab(page, 'Pod 设置', 'pod')
  await page.getByTestId('stack-values-input-roles-role-other').locator('summary').click()
  const roleTree = page.getByTestId('stack-values-input-roles-role-tree')
  await expect(roleTree).not.toContainText('image')
  await expect(roleTree).not.toContainText('replicas')

  // 整个方案的默认值在「方案关系 → 高级设置」里；「其他顶层字段」同样只列没有专用控件的键
  await page.getByTestId('stack-values-input-topology').click()
  await page.getByTestId('stack-values-input-advanced').locator('> summary').click()
  await page.getByTestId('stack-values-input-other').locator('summary').click()
  const rootTree = page.getByTestId('stack-values-input-root-tree')
  await expect(rootTree).not.toContainText('roles')
  await expect(rootTree).not.toContainText('service')

  // 还没写的 podDefaults：给新增入口，加字段时才创建
  await page.getByTestId('stack-values-input-podDefaults').locator('summary').click()
  await expect(page.getByTestId('stack-values-input-podDefaults-tree')).toContainText('还没有字段')
  await page.getByLabel('podDefaults 新字段名').fill('imagePullPolicy')
  await page.getByTestId('stack-values-input-podDefaults-tree-add-key').click()
  await expect(raw).toHaveValue(/imagePullPolicy: ""/)

  // 类型切换在行尾菜单里，切换会重置值
  await page.getByRole('button', { name: 'podDefaults.imagePullPolicy 类型与删除' }).click()
  await page.getByRole('menuitemradio', { name: '数字' }).click()
  await expect(raw).toHaveValue(/imagePullPolicy: 0/)

  // 删除 = 恢复继承：键从文档里消失
  await page.getByRole('button', { name: 'podDefaults.imagePullPolicy 类型与删除' }).click()
  await page.getByRole('menuitem', { name: '删除 podDefaults.imagePullPolicy（恢复继承）' }).click()
  await expect(raw).not.toHaveValue(/imagePullPolicy/)
})

test('结构化 ↔ 原文往返：注释、锚点 / alias、未知键不丢；锚点共享的子树拒绝编辑', async ({ page }) => {
  await openSubmit(page)
  await toStructured(
    page,
    `# 部署备注\nx-common: &common\n  cpu: "8"\nroles:\n  - name: engine\n    image: registry.example.com/a/b:v1\n    replicas: 1\n    http:\n      ports: [8000]\n    resources:\n      requests: *common\nservice:\n  role: engine\n`,
  )
  const raw = page.getByTestId('stack-values-input-value')

  // 改一个不在锚点里的字段：注释 / 锚点 / alias / 未知键原样保留
  await page.getByTestId('stack-values-input-roles-field-replicas').fill('2')
  await expect(raw).toHaveValue(/# 部署备注/)
  await expect(raw).toHaveValue(/&common/)
  await expect(raw).toHaveValue(/\*common/)
  await expect(raw).toHaveValue(/x-common:/)
  await expect(raw).toHaveValue(/replicas: 2/)

  // 锚点共享的子树：拒绝编辑并提示，原文不变
  await openRoleTab(page, '计算资源', 'resources')
  await page.getByLabel('requests cpu 数量').fill('16')
  await expect(page.getByText('这次修改没有写入')).toBeVisible()
  await expect(raw).toHaveValue(/cpu: "8"/)
  await expect(raw).not.toHaveValue(/cpu: 16/)
})

test('页签：一次只看一件事；切页签不丢正在输入的内容', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, PLACEHOLDER)

  // 默认在「运行与镜像」：镜像可见，启动脚本与脚本调用方式不可见
  await expect(page.getByTestId('stack-values-input-roles-field-image')).toBeVisible()
  await expect(page.getByTestId('stack-values-input-roles-field-script')).toBeHidden()
  await expect(page.getByLabel('脚本调用方式')).toBeHidden()

  await page.getByRole('tab', { name: '启动与文件' }).click()
  await expect(page.getByTestId('stack-values-input-roles-field-script')).toBeVisible()
  await expect(page.getByTestId('stack-values-input-roles-field-image')).toBeHidden()

  await page.getByRole('tab', { name: 'Pod 设置' }).click()
  await expect(page.getByLabel('脚本调用方式')).toBeVisible()

  // 切走再切回来：正在输入的端口还在
  await page.getByRole('tab', { name: '运行与镜像' }).click()
  await page.getByLabel('添加 HTTP 端口').fill('7100')
  await page.getByRole('tab', { name: '启动与文件' }).click()
  await page.getByRole('tab', { name: '运行与镜像' }).click()
  await expect(page.getByLabel('添加 HTTP 端口')).toHaveValue('7100')
})

test('端口：chip 展示，可一次填多个；重复与越界有提示；移除单个端口', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, PLACEHOLDER)
  const raw = page.getByTestId('stack-values-input-value')
  const form = page.getByTestId('stack-values-input')

  await expect(page.getByRole('button', { name: '移除端口 8000' })).toBeVisible()

  await page.getByLabel('添加 HTTP 端口').fill('7100, 7101')
  await page.getByTestId('stack-values-input-roles-add-port').click()
  await expect(page.getByRole('button', { name: '移除端口 7100' })).toBeVisible()
  await expect(page.getByRole('button', { name: '移除端口 7101' })).toBeVisible()
  await expect(raw).toHaveValue(/- 7100/)

  // 重复
  await page.getByLabel('添加 HTTP 端口').fill('8000')
  await page.getByTestId('stack-values-input-roles-add-port').click()
  await expect(form.getByRole('alert')).toContainText('不能重复')
  // 越界
  await page.getByLabel('添加 HTTP 端口').fill('70000')
  await page.getByTestId('stack-values-input-roles-add-port').click()
  await expect(form.getByRole('alert')).toContainText('1 至 65535')
  await expect(page.getByRole('button', { name: '移除端口 70000' })).toHaveCount(0)

  // 移除单个端口
  await page.getByRole('button', { name: '移除端口 7101' }).click()
  await expect(page.getByRole('button', { name: '移除端口 7101' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '移除端口 7100' })).toBeVisible()
})

test('规模汇总与路由预览随填写实时更新', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, PLACEHOLDER)

  // 规模：未填的按 1 算，并明说
  const pane = page.getByTestId('stack-values-input-roles')
  await expect(pane).toContainText('未填的按 1 算：1 个实例 × 每实例 1 个 Pod，共 1 个 Pod')
  await page.getByTestId('stack-values-input-roles-field-replicas').fill('2')
  await expect(pane).toContainText('2 个实例 × 每实例 1 个 Pod，共 2 个 Pod')

  // 路由预览：Service 端口 → 入口角色的第一个端口
  await page.getByTestId('stack-values-input-topology').click()
  await expect(page.getByTestId('stack-values-input')).toContainText('Service 80 → engine:8000')
})

test('方案关系：启动依赖按角色勾选，写回 dependencies', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, MULTI_ROLE)
  const raw = page.getByTestId('stack-values-input-value')
  await page.getByTestId('stack-values-input-topology').click()

  // MULTI_ROLE 里 proxy 依赖 prefill
  await expect(raw).toHaveValue(/dependencies: \[prefill\]/)
  await page.getByRole('group', { name: /proxy 依赖/ }).getByRole('checkbox', { name: 'prefill' }).uncheck()
  await expect(raw).toHaveValue(/dependencies:\s*\[\]/)

  // 给 prefill 勾上 proxy
  await page.getByRole('group', { name: /prefill 依赖/ }).getByRole('checkbox', { name: 'proxy' }).check()
  await expect(raw).toHaveValue(/dependencies:\s*(-\s*|\[)proxy/)
})

test('提交前提示可跳转：点一条就跳到要填的控件并聚焦', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, 'roles:\n  - name: engine\n')
  const hints = page.getByTestId('stack-values-input-hints')

  // service.role → 方案关系里的入口角色
  await hints.getByRole('button', { name: /service\.role/ }).first().click()
  await expect(page.getByTestId('stack-values-input-service-role')).toBeFocused()
  // http.ports → 角色「运行与镜像」里的端口输入
  await hints.getByRole('button', { name: /http\.ports/ }).click()
  await expect(page.getByLabel('添加 HTTP 端口')).toBeFocused()
  // 镜像 → 角色镜像
  await hints.getByRole('button', { name: /没有填镜像/ }).click()
  await expect(page.getByTestId('stack-values-input-roles-field-image')).toBeFocused()
  // 加速卡 → 「计算资源」的新增行
  await hints.getByRole('button', { name: /加速卡/ }).click()
  await expect(page.getByLabel('新资源键', { exact: true })).toBeFocused()
})

test('添加角色：空名与重名有提示；填名称后进入新角色', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, PLACEHOLDER)
  const nav = page.getByRole('navigation', { name: '方案导航' })

  await nav.getByTestId('stack-values-input-roles-add-role').click()
  await page.getByTestId('stack-values-input-roles-confirm-add-role').click()
  await expect(nav.getByRole('alert')).toContainText('先填角色名称')

  await page.getByTestId('stack-values-input-roles-new-role-name').fill('engine')
  await page.getByTestId('stack-values-input-roles-confirm-add-role').click()
  await expect(nav.getByRole('alert')).toContainText('角色名已存在')

  await page.getByTestId('stack-values-input-roles-new-role-name').fill('decode')
  await page.getByTestId('stack-values-input-roles-new-role-name').press('Enter')
  await expect(page.getByTestId('stack-values-input-roles-role-1')).toContainText('decode')
  await expect(page.getByTestId('stack-values-input-roles')).toContainText('角色 decode')
})

test('空白方案：提示还没有角色，「添加第一个角色」后进入填写', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, 'service:\n  role: engine\n')

  await expect(page.getByTestId('stack-values-input')).toContainText('还没有角色')
  await page.getByRole('button', { name: '添加第一个角色' }).click()
  await page.getByTestId('stack-values-input-roles-new-role-name').fill('engine')
  await page.getByTestId('stack-values-input-roles-new-role-name').press('Enter')
  await expect(page.getByTestId('stack-values-input-roles-field-image')).toBeVisible()
})

test('状态配色：有待补的项标琥珀色，齐了标绿色（顶部摘要 / 导航 / 页签）', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, 'roles:\n  - name: prefill\n')

  // 有提示：顶部摘要是琥珀色；方案关系与角色带琥珀色状态点；缺项的页签带点，没缺的不带
  await expect(page.getByTestId('stack-values-input-summary')).toHaveAttribute('data-tone', 'warn')
  await expect(page.getByTestId('stack-values-input-topology').locator('[data-tone]')).toHaveAttribute('data-tone', 'warn')
  await expect(page.getByTestId('stack-values-input-roles-role-0').locator('[data-tone]')).toHaveAttribute('data-tone', 'warn')
  await expect(page.getByRole('tab', { name: '运行与镜像' }).locator('[data-tone]')).toHaveAttribute('data-tone', 'warn')
  await expect(page.getByRole('tab', { name: '计算资源' }).locator('[data-tone]')).toHaveAttribute('data-tone', 'warn')
  await expect(page.getByRole('tab', { name: 'Pod 设置' }).locator('[data-tone]')).toHaveCount(0)
  // 必填没填：字段下方标「未填」
  await expect(page.getByTestId('stack-values-input-roles')).toContainText('未填')

  // 角色补齐：角色与页签的状态点变绿 / 消失（方案关系还缺 service.role，摘要仍是琥珀色）
  await page.getByTestId('stack-values-input-roles-fill-from-example').click()
  await expect(page.getByTestId('stack-values-input-roles-role-0').locator('[data-tone]')).toHaveAttribute('data-tone', 'ok')
  await expect(page.getByRole('tab', { name: '运行与镜像' }).locator('[data-tone]')).toHaveCount(0)
  await expect(page.getByTestId('stack-values-input-summary')).toHaveAttribute('data-tone', 'warn')

  // 方案关系补齐：摘要与「方案关系」都变绿
  await page.getByTestId('stack-values-input-topology').click()
  await page.getByTestId('stack-values-input-service-role').selectOption('prefill')
  await expect(page.getByTestId('stack-values-input-summary')).toHaveAttribute('data-tone', 'ok')
  await expect(page.getByTestId('stack-values-input-topology').locator('[data-tone]')).toHaveAttribute('data-tone', 'ok')
})

test('资源键候选：点一下就展开，选中候选后回填（与站内其他下拉同一套外观）', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, MULTI_ROLE)
  await openRoleTab(page, '计算资源', 'resources')
  const key = page.getByLabel('新资源键', { exact: true })

  // 点一下就展开（不是浏览器原生的候选列表）
  await key.click()
  const listbox = page.getByTestId('stack-values-input-roles-new-resource-key-listbox')
  await expect(listbox).toBeVisible()
  await expect(listbox.getByRole('option', { name: 'huawei.com/Ascend910' })).toBeVisible()

  // 选中候选 → 回填并收起
  await listbox.getByRole('option', { name: 'huawei.com/Ascend910' }).click()
  await expect(key).toHaveValue('huawei.com/Ascend910')
  await expect(listbox).toHaveCount(0)
})

const WITH_STORAGE = `roles:
  - name: engine
    image: registry.example.com/a/b:v1
    http:
      ports: [8000]
    storage:
      - name: shm
        mountPath: /dev/shm
        emptyDir: {medium: Memory, sizeLimit: 32Gi}
      - name: models
        mountPath: /mnt/model
        nfs: {server: 192.168.3.6, path: /public_model}
      # 注释保留
      - name: ucm-cache
        mountPath: /mnt/ucm-cache
        dynamicPVC:
          storageClass: a800
          pvcAccessMode: [ReadWriteMany]
          pvcStorage: 10Ti
service:
  role: engine
`

test('存储挂载：列表显示卷名 / 路径 / 来源；添加、编辑、移除只写变化的键', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, WITH_STORAGE)
  const raw = page.getByTestId('stack-values-input-value')
  const storage = page.getByTestId('stack-values-input-roles-storage')
  await openRoleTab(page, '存储挂载', 'storage')

  // 列表：三个挂载，各带来源摘要
  await expect(storage).toContainText('已声明 3 个挂载')
  await expect(storage).toContainText('shm')
  await expect(storage).toContainText('/dev/shm')
  await expect(storage).toContainText('emptyDir · Memory · 32Gi')
  await expect(storage).toContainText('nfs · 192.168.3.6:/public_model')
  await expect(storage).toContainText('dynamicPVC · a800 · 10Ti · RWX')

  // storage 有专用控件：不在「其他字段」的树里重复出现
  await openRoleTab(page, 'Pod 设置', 'pod')
  await page.getByTestId('stack-values-input-roles-role-other').locator('> summary').click()
  await expect(page.getByTestId('stack-values-input-roles-role-tree')).not.toContainText('storage')
  await openRoleTab(page, '存储挂载', 'storage')

  // 添加：nfs 挂载
  await page.getByTestId('stack-values-input-roles-storage-add').click()
  await page.getByLabel('挂载 name').fill('cache')
  await page.getByLabel('挂载 mountPath').fill('/mnt/cache')
  await page.getByLabel('卷来源').selectOption('nfs')
  await page.getByLabel('nfs server').fill('10.0.0.1')
  await page.getByLabel('nfs path').fill('/exports/cache')
  await page.getByTestId('stack-values-input-roles-storage-save').click()
  await expect(storage).toContainText('已声明 4 个挂载')
  await expect(raw).toHaveValue(/name: cache/)
  await expect(raw).toHaveValue(/server: 10\.0\.0\.1/)

  // 编辑：只改 mountPath → 注释与其他挂载原样保留
  await page.getByRole('button', { name: '编辑挂载 models' }).click()
  await page.getByLabel('挂载 mountPath').fill('/mnt/models')
  await page.getByTestId('stack-values-input-roles-storage-save').click()
  await expect(raw).toHaveValue(/mountPath: \/mnt\/models/)
  await expect(raw).toHaveValue(/# 注释保留/)
  await expect(raw).toHaveValue(/server: 192\.168\.3\.6/)

  // 移除
  await page.getByRole('button', { name: '移除挂载 shm' }).click()
  await expect(storage).toContainText('已声明 3 个挂载')
  await expect(raw).not.toHaveValue(/name: shm/)
})

test('存储挂载：校验 name / mountPath / 必填来源字段 / 重名；未声明与空列表可切换', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, WITH_STORAGE)
  const raw = page.getByTestId('stack-values-input-value')
  const storage = page.getByTestId('stack-values-input-roles-storage')
  await openRoleTab(page, '存储挂载', 'storage')
  const dialog = page.getByRole('dialog')

  // name 非法
  await page.getByTestId('stack-values-input-roles-storage-add').click()
  await page.getByLabel('挂载 name').fill('Bad_Name')
  await page.getByLabel('挂载 mountPath').fill('/mnt/x')
  await page.getByTestId('stack-values-input-roles-storage-save').click()
  await expect(dialog.getByRole('alert')).toContainText('name 须为')
  // mountPath 不是绝对路径
  await page.getByLabel('挂载 name').fill('extra')
  await page.getByLabel('挂载 mountPath').fill('mnt/x')
  await page.getByTestId('stack-values-input-roles-storage-save').click()
  await expect(dialog.getByRole('alert')).toContainText('mountPath 须为绝对路径')
  // 必填的来源字段没填
  await page.getByLabel('挂载 mountPath').fill('/mnt/x')
  await page.getByLabel('卷来源').selectOption('nfs')
  await page.getByTestId('stack-values-input-roles-storage-save').click()
  await expect(dialog.getByRole('alert')).toContainText('请填写 server')
  // 重名
  await page.getByLabel('挂载 name').fill('shm')
  await page.getByLabel('nfs server').fill('10.0.0.1')
  await page.getByLabel('nfs path').fill('/x')
  await page.getByTestId('stack-values-input-roles-storage-save').click()
  await expect(dialog.getByRole('alert')).toContainText('已有同名卷')
  await expect(raw).not.toHaveValue(/name: extra/)
  await page.getByRole('button', { name: '取消' }).click()

  // 恢复继承 → 未声明；再声明为空列表
  await storage.getByRole('button', { name: '恢复继承' }).click()
  await expect(storage).toContainText('未声明：沿用默认挂载')
  await expect(raw).not.toHaveValue(/storage:/)
  await storage.getByRole('button', { name: '不挂载业务卷' }).click()
  await expect(storage).toContainText('空列表：不挂载业务卷')
  await expect(raw).toHaveValue(/storage:\s*\[\]/)
})

test('布局回归：角色摘要不溢出、端口与添加框同行、资源键原样显示', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, MULTI_ROLE)

  // 宽容器（展开弹窗）里，角色摘要被截断在按钮内
  await page.getByTestId('deploy-stack-expand').click()
  const chip = page.getByTestId('expanded-stack-values-input-roles-role-0')
  const chipBox = await box(chip)
  const summaryBox = await box(chip.locator(':scope > span').nth(1))
  expect(summaryBox.x + summaryBox.width).toBeLessThanOrEqual(chipBox.x + chipBox.width + 1)
  await page.getByTestId('expanded-deploy-stack-collapse').click()

  // 端口 chip 与添加框在同一行，添加框在右
  const port = await box(page.getByRole('button', { name: '移除端口 8000' }))
  const addInput = await box(page.getByLabel('添加 HTTP 端口'))
  expect(Math.abs(port.y - addInput.y)).toBeLessThanOrEqual(12)
  expect(addInput.x).toBeGreaterThan(port.x + port.width)

  // 资源键原样显示，不加中文别名
  await openRoleTab(page, '计算资源', 'resources')
  const pane = page.getByTestId('stack-values-input-roles')
  await expect(pane).toContainText('cpu')
  await expect(pane).not.toContainText('华为 NPU')
})

test('字段树：重选当前类型不清空值，也不把还没写的键写成显式空对象', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, 'roles:\n  - name: engine\n    affinity: keepme\n')
  const raw = page.getByTestId('stack-values-input-value')
  await openRoleTab(page, 'Pod 设置', 'pod')
  await page.getByTestId('stack-values-input-roles-role-other').locator('summary').click()

  // 文本 → 重选「文本」：值不动
  await page.getByRole('button', { name: 'roles[0].affinity 类型与删除' }).click()
  await page.getByRole('menuitemradio', { name: '文本' }).click()
  await expect(raw).toHaveValue(/affinity: keepme/)

  // 还没写的 podDefaults：重选「对象」不写入显式空对象
  await page.getByTestId('stack-values-input-topology').click()
  await page.getByTestId('stack-values-input-advanced').locator('> summary').click()
  await page.getByTestId('stack-values-input-podDefaults').locator('summary').click()
  await page.getByRole('button', { name: 'podDefaults 类型与删除' }).click()
  await page.getByRole('menuitemradio', { name: '对象' }).click()
  await expect(raw).not.toHaveValue(/podDefaults/)
})

test('存储挂载：不认识的来源整条留给「其他字段」的字段树', async ({ page }) => {
  await openSubmit(page)
  await toStructured(
    page,
    'roles:\n  - name: engine\n    storage:\n      - name: cfg\n        mountPath: /etc/cfg\n        configMap:\n          name: app-config\nservice:\n  role: engine\n',
  )
  const storage = page.getByTestId('stack-values-input-roles-storage')
  await openRoleTab(page, '存储挂载', 'storage')
  await expect(storage).toContainText('不认识的来源')
  await expect(page.getByRole('button', { name: '编辑挂载 cfg' })).toHaveCount(0)

  // 字段树里能看到并修改 storage（不是死路）
  await openRoleTab(page, 'Pod 设置', 'pod')
  await page.getByTestId('stack-values-input-roles-role-other').locator('summary').click()
  const roleTree = page.getByTestId('stack-values-input-roles-role-tree')
  await expect(roleTree).toContainText('storage')
  await expect(roleTree).toContainText('configMap')
  await page.getByLabel('roles[0].storage[0].configMap.name 内容', { exact: true }).fill('app-config-v2')
  await expect(page.getByTestId('stack-values-input-value')).toHaveValue(/name: app-config-v2/)
})

const TRICKY_STORAGE = `roles:
  - name: engine
    storage:
      - name: cache
        mountPath: /mnt/cache
        readOnly: false
        dynamicPVC:
          storageClass: ""
          pvcStorage: 10
          pvcAccessMode: []
      - name: shm
        mountPath: /dev/shm
        emptyDir:
          medium: Memory
          sizeLimit: 32Gi
service:
  role: engine
`

test('存储挂载：只改 mountPath 时，其余键连原值与原类型一起保留', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, TRICKY_STORAGE)
  const raw = page.getByTestId('stack-values-input-value')
  await openRoleTab(page, '存储挂载', 'storage')

  await page.getByRole('button', { name: '编辑挂载 cache' }).click()
  await page.getByLabel('挂载 mountPath').fill('/mnt/cache2')
  await page.getByTestId('stack-values-input-roles-storage-save').click()
  await expect(raw).toHaveValue(/mountPath: \/mnt\/cache2/)
  // 显式空串、数字、空数组、显式 false：一个都不能被改写或删掉
  await expect(raw).toHaveValue(/storageClass: ""/)
  await expect(raw).toHaveValue(/pvcStorage: 10\b/)
  await expect(raw).toHaveValue(/pvcAccessMode: \[\]/)
  await expect(raw).toHaveValue(/readOnly: false/)

  // 勾上 readOnly：写入 true
  await page.getByRole('button', { name: '编辑挂载 cache' }).click()
  await page.getByRole('checkbox', { name: 'readOnly' }).click()
  await page.getByTestId('stack-values-input-roles-storage-save').click()
  await expect(raw).toHaveValue(/readOnly: true/)
  await expect(raw).toHaveValue(/storageClass: ""/)

  // 真的清空一个已有值的可选字段：那个键才被删掉，同来源的其他键不动
  await page.getByRole('button', { name: '编辑挂载 shm' }).click()
  await page.getByLabel('emptyDir medium').fill('')
  await page.getByTestId('stack-values-input-roles-storage-save').click()
  await expect(raw).not.toHaveValue(/medium/)
  await expect(raw).toHaveValue(/sizeLimit: 32Gi/)
})

test('切换角色时「待添加」的输入草稿不串到别的角色；待添加输入有可见标签', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, MULTI_ROLE)
  const addPort = page.getByLabel('添加 HTTP 端口', { exact: true })
  await addPort.fill('7100')
  await expect(page.locator('label', { hasText: /^添加 HTTP 端口$/ })).toBeVisible()

  await page.getByTestId('stack-values-input-roles-role-1').click()
  await expect(page.getByTestId('stack-values-input-roles')).toContainText('角色 proxy')
  await expect(page.getByLabel('添加 HTTP 端口', { exact: true })).toHaveValue('')

  await openRoleTab(page, '启动与文件', 'files')
  await expect(page.locator('label', { hasText: /^新文件路径$/ })).toBeVisible()
  await page.getByLabel('新文件路径', { exact: true }).fill('/uc-stack/x.sh')
  await page.getByTestId('stack-values-input-roles-role-0').click()
  await expect(page.getByLabel('新文件路径', { exact: true })).toHaveValue('')
})

test('存储挂载：写入失败（锚点共享的子树）时弹窗保持打开，草稿不丢', async ({ page }) => {
  await openSubmit(page)
  await toStructured(
    page,
    'x-m: &m\n  name: shm\n  mountPath: /dev/shm\n  emptyDir: {}\nroles:\n  - name: engine\n    storage: [*m]\nservice:\n  role: engine\n',
  )
  const raw = page.getByTestId('stack-values-input-value')
  await openRoleTab(page, '存储挂载', 'storage')
  await page.getByRole('button', { name: '编辑挂载 shm' }).click()
  await page.getByLabel('挂载 mountPath').fill('/dev/shm2')
  await page.getByTestId('stack-values-input-roles-storage-save').click()

  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.getByLabel('挂载 mountPath')).toHaveValue('/dev/shm2')
  await expect(raw).toHaveValue(/mountPath: \/dev\/shm\b/)
})

test('无障碍：显式 id 的必填控件也带 aria-required，「未填」通过 aria-describedby 关联', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, 'roles:\n  - name: engine\n')
  const image = page.getByLabel('镜像', { exact: true })
  await expect(image).toHaveAttribute('aria-required', 'true')
  const describedBy = await image.getAttribute('aria-describedby')
  expect(describedBy).toBeTruthy()
  await expect(page.locator(`[id="${describedBy}"]`)).toContainText('未填')
})
