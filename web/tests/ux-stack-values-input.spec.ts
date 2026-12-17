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
  await expect(page.getByTestId('stack-values-input')).toContainText(/有 \d+ 条提交前提示/)

  await page.getByRole('button', { name: '查看生成的 YAML' }).click()
  const yaml = page.getByTestId('stack-values-input-yaml')
  await expect(yaml).toContainText('name: engine')

  await page.getByTestId('stack-values-input-roles-field-replicas').fill('3')
  await expect(yaml).toContainText('replicas: 3')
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
      }
    }
    const rows = [
      ['GLM5.3', 'sglang', 'v0.21.0', 'A2 单机 8 卡'],
      ['GLM5.3', 'vllm-ascend', 'v0.21.0', 'A2 单机 8 卡'],
      ['Qwen3-32B', 'vllm', 'v0.20.0', 'A3 单机'],
    ] as const
    for (const [model, framework, ucm, machine_type] of rows) {
      await mod.mockApi.createDeployYaml({
        model,
        framework,
        ucm,
        machine_type,
        yaml: `# ${model}-${framework}-${ucm}\nservice:\n  role: engine\n`,
      })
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

  const controls: Array<[string, Locator]> = [
    ['角色名', page.getByTestId('stack-values-input-roles-field-name')],
    ['镜像', page.getByTestId('stack-values-input-roles-field-image')],
    ['实例数', page.getByTestId('stack-values-input-roles-field-replicas')],
    ['每实例 Pod 数', page.getByTestId('stack-values-input-roles-field-podsPerInstance')],
    ['脚本调用方式', page.getByLabel('脚本调用方式')],
    ['提供服务的 Pod', page.getByLabel('提供服务的 Pod')],
    ['启动脚本路径', page.getByTestId('stack-values-input-roles-field-script')],
    ['服务入口角色', page.getByTestId('stack-values-input-service-role')],
    ['Service 类型', page.getByLabel('Service 类型')],
    ['Service 端口', page.getByLabel('Service 端口')],
    ['Volcano 队列', page.getByTestId('stack-values-input-queue')],
  ]
  for (const [text, control] of controls) {
    const id = await control.getAttribute('id')
    expect(id, `${text} 的控件应有 id`).toBeTruthy()
    const label = page.locator(`label[for="${id}"]`)
    await expect(label, `${text} 应有可见标签`).toBeVisible()
    await expect(label).toContainText(text)
    await label.click()
    await expect(control, `点「${text}」标签应聚焦控件`).toBeFocused()
  }
})

test('桌面 1280：Service 与资源表按列对齐，资源新增行与已有行同列同宽', async ({ page }) => {
  await openSubmit(page)
  await page.setViewportSize({ width: 1280, height: 1000 })
  await toStructured(page, MULTI_ROLE)

  // Service：入口角色与类型同一行、同高同宽；端口与入口角色同一列
  const role = await box(page.getByTestId('stack-values-input-service-role'))
  const type = await box(page.getByLabel('Service 类型'))
  const port = await box(page.getByLabel('Service 端口'))
  expect(Math.abs(role.y - type.y)).toBeLessThanOrEqual(1)
  expect(Math.abs(role.height - type.height)).toBeLessThanOrEqual(1)
  expect(Math.abs(role.width - type.width)).toBeLessThanOrEqual(1)
  expect(Math.abs(role.x - port.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(role.width - port.width)).toBeLessThanOrEqual(1)

  // 资源表：requests / limits 两列在已有行与新增行之间同列同宽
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

  // 可见按钮都够大：行尾图标按钮 32px、字段树菜单 28px、问号说明按钮 24px（共用组件的既有尺寸）
  const buttons = form.locator('button:visible')
  const count = await buttons.count()
  expect(count).toBeGreaterThan(5)
  for (let i = 0; i < count; i += 1) {
    const b = await buttons.nth(i).boundingBox()
    expect(b!.width).toBeGreaterThanOrEqual(24)
    expect(b!.height).toBeGreaterThanOrEqual(24)
  }

  // 资源行：键在上，requests / limits 在下一行并排
  const key = await box(form.locator('code').filter({ hasText: /^cpu$/ }))
  const req = await box(page.getByLabel('requests cpu 数量'))
  const lim = await box(page.getByLabel('limits cpu 数量'))
  expect(req.y).toBeGreaterThan(key.y)
  expect(Math.abs(req.y - lim.y)).toBeLessThanOrEqual(1)
})

test('多角色：宽容器是左侧角色列表 + 右侧编辑区，窄容器回到横向 tab；单角色不占侧栏', async ({ page }) => {
  await openSubmit(page)
  await page.setViewportSize({ width: 1280, height: 1000 })
  await toStructured(page, MULTI_ROLE)

  // 内联窄容器（1280 下结构化视图约 554px）：横向 tab，两个角色在同一行
  const r0 = await box(page.getByTestId('stack-values-input-roles-role-0'))
  const r1 = await box(page.getByTestId('stack-values-input-roles-role-1'))
  expect(Math.abs(r0.y - r1.y)).toBeLessThanOrEqual(1)
  await page.getByTestId('stack-values-input-roles-role-1').click()
  await expect(page.getByTestId('stack-values-input-roles-field-name')).toHaveValue('proxy')

  // 展开弹窗（宽容器）：角色列表在编辑区左侧，行内带镜像与规模摘要
  await page.getByTestId('deploy-stack-expand').click()
  const list0 = page.getByTestId('expanded-stack-values-input-roles-role-0')
  const listBox = await box(list0)
  const nameBox = await box(page.getByTestId('expanded-stack-values-input-roles-field-name'))
  expect(listBox.x + listBox.width).toBeLessThanOrEqual(nameBox.x)
  await expect(list0).toContainText('vllm-ascend:v1')
  await expect(list0).toContainText('1 × 1')
  await list0.click()
  await expect(page.getByTestId('expanded-stack-values-input-roles-field-name')).toHaveValue('prefill')
  await page.getByTestId('expanded-deploy-stack-collapse').click()

  // 只有一个角色：编辑区从最左边开始，不留侧栏
  await page.getByTestId('deploy-input-mode').getByRole('button', { name: '原文 YAML' }).click()
  await toStructured(page, PLACEHOLDER)
  const formBox = await box(page.getByTestId('stack-values-input'))
  const singleName = await box(page.getByTestId('stack-values-input-roles-field-name'))
  expect(singleName.x - formBox.x).toBeLessThan(40)
})

test('资源表：新增行只写填了值的那个桶；两个桶都空时不写入并报错；删除整行', async ({ page }) => {
  await openSubmit(page)
  await toStructured(page, MULTI_ROLE)
  const raw = page.getByTestId('stack-values-input-value')
  const form = page.getByTestId('stack-values-input')

  // 新增一行：只填 requests → limits 的键不写入
  await page.getByLabel('新资源键').fill('huawei.com/Ascend910')
  await page.getByLabel('requests 新资源数量').fill('8')
  await page.getByTestId('stack-values-input-roles-resources-add').click()
  await expect(raw).toHaveValue(/huawei.com\/Ascend910: "8"/)
  await expect(page.getByLabel('limits huawei.com/Ascend910 数量')).toHaveValue('')
  await expect(page.getByLabel('新资源键')).toHaveValue('')
  await expect(page.getByLabel('requests 新资源数量')).toHaveValue('')

  // 两个桶都空：不写入，报错
  await page.getByLabel('新资源键').fill('nvidia.com/gpu')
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

  // 「其他顶层字段」只列没有专用控件的键；角色树同理
  await page.getByTestId('stack-values-input-other').locator('summary').click()
  const rootTree = page.getByTestId('stack-values-input-root-tree')
  await expect(rootTree).not.toContainText('roles')
  await expect(rootTree).not.toContainText('service')
  await page.getByTestId('stack-values-input-roles-role-other').locator('summary').click()
  const roleTree = page.getByTestId('stack-values-input-roles-role-tree')
  await expect(roleTree).not.toContainText('image')
  await expect(roleTree).not.toContainText('replicas')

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
  await page.getByLabel('requests cpu 数量').fill('16')
  await expect(page.getByText('这次修改没有写入')).toBeVisible()
  await expect(raw).toHaveValue(/cpu: "8"/)
  await expect(raw).not.toHaveValue(/cpu: 16/)
})
