import { expect, test, type Page } from '@playwright/test'

/**
 * 重试 = 带参重新提交（D-76，用户 2026-11-11 裁决）：
 *  - 详情页「重试」按钮 → `/submit?retry=<taskId>`；
 *  - 提交原文（GET /tasks/{id}/manifest）回填进表单，**可修改**；
 *  - 提交后生成**新 Task（新 ID）**，原 Task 保留不动。
 *
 * attempt 级重放（§7.8 / D-69）仍保留在 API/CLI：UI 只暴露这一种「重试」语义。
 */

test.describe.configure({ mode: 'serial' })

async function openRetry(page: Page, taskId: string): Promise<void> {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto(`/submit?retry=${taskId}`)
  // 回填要等 runner 目录与 manifest 都到：以名字出现为准
  await expect(page.getByTestId('retry-banner')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByLabel('runner 1 Runner')).toContainText('aisbench', { timeout: 15_000 })
}

test('① 详情页终态的「修改并重新提交」回填原文（名字加 -copy 后缀）', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/tasks/t-20261105-0003')
  const retry = page.getByTestId('retry-task')
  await expect(retry).toBeVisible({ timeout: 20_000 })
  await retry.click()
  await expect(page).toHaveURL(/\/submit\?retry=t-20261105-0003$/)

  await openRetry(page, 't-20261105-0003')

  // 名字回填 + 后缀（D-58：不超 200 rune）
  await expect(page.getByLabel('Task 名称')).toHaveValue(/-copy$/)
  // 原 Task 名字在横幅里可见，可跳回原 Task
  await expect(page.getByTestId('retry-banner')).toContainText('t-20261105-0003')
})

test('② 回填的表单可修改；提交生成新 Task（新 ID），原 Task 不动', async ({ page }) => {
  await openRetry(page, 't-20261105-0003')

  // 改名字 + 改 runner 输入（回填内容是可编辑的普通表单）
  await page.getByLabel('Task 名称').fill('retry-edited-name')
  await page.getByLabel('runner 1 输入').fill('{"dataset":"/data/gsm8k.jsonl","limit":100}')

  await page.getByTestId('submit-task').click()

  // toast：新 Task（重试自原 Task）
  const toast = page.locator('[data-sonner-toaster]')
  await expect(toast).toContainText('已生成新 Task', { timeout: 15_000 })
  await expect(toast).toContainText('基于 t-20261105-0003')

  // 跳到新 Task 详情（URL 里的 id ≠ 原 id）
  await page.getByTestId('toast-open-task').click()
  await expect(page).toHaveURL(/\/tasks\/t-\d{8}-[A-Z0-9]{4}$/)
  const url = page.url()
  expect(url).not.toContain('t-20261105-0003')
  // 新 Task 的名字是改过的那个（页面内 h1；面包屑还有个「Task 详情」h1，用 name 精确匹配）
  await expect(page.getByRole('heading', { name: 'retry-edited-name', exact: true })).toBeVisible({ timeout: 20_000 })
})

test('③ retry=<不存在的 Task>：回填失败给错误横幅，不阻塞表单', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto('/submit?retry=t-99999999-XXXX')
  await expect(page.getByTestId('retry-banner-error')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('retry-banner-error')).toContainText('NOT_FOUND')
  // 表单仍然可用（默认空表单状态）
  await expect(page.getByTestId('submit-task')).toBeVisible()
})

/** 在详情页先把 manifest 换成带 service 三元组（含 model_path）的历史原文，再点「修改并重新提交」。 */
async function openServiceRetry(page: Page, options: { withoutExistDeploy?: boolean } = {}): Promise<void> {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/tasks/t-20261105-0009')
  await expect(page.getByTestId('retry-task')).toBeVisible({ timeout: 20_000 })
  await page.evaluate(async (withoutExistDeploy) => {
    type Snapshot = {
      task_id: string
      manifest: {
        task: Record<string, unknown> & {
          service?: { url: string; model_name?: string; model_path?: string }
        }
      }
    }
    const mod = (await import('/src/api/mock.ts')) as unknown as {
      mockApi: {
        listRunners: () => Promise<Array<{ name: string }>>
        getTaskManifest: (id: string) => Promise<Snapshot>
      }
    }
    if (withoutExistDeploy) {
      const listRunners = mod.mockApi.listRunners.bind(mod.mockApi)
      mod.mockApi.listRunners = async () => (await listRunners()).filter((runner) => runner.name !== 'exist-deploy')
    }
    const original = mod.mockApi.getTaskManifest.bind(mod.mockApi)
    mod.mockApi.getTaskManifest = async (id) => {
      const snap = await original(id)
      if (id !== 't-20261105-0009') return snap
      return {
        ...snap,
        manifest: {
          task: {
            ...snap.manifest.task,
            service: {
              url: 'http://10.0.0.20:8000/v1',
              model_name: 'Qwen3-32B',
              model_path: '/models/Qwen3-32B',
            },
          },
        },
      }
    }
  }, Boolean(options.withoutExistDeploy))
  await page.getByTestId('retry-task').click()
  await expect(page.getByTestId('retry-banner')).toBeVisible({ timeout: 15_000 })
}

test('④ service 模式：回填到 exist-deploy 的 JSONL 输入，表单真实显示三元组', async ({ page }) => {
  await openServiceRetry(page)

  await expect(page.getByTestId('source-mode').getByRole('button', { name: '已有服务' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(page.getByTestId('service-exist-runner')).toBeVisible()
  await expect(page.getByTestId('deploy-input-url')).toHaveValue('http://10.0.0.20:8000/v1')
  await expect(page.getByTestId('deploy-input-model_name')).toHaveValue('Qwen3-32B')
  await expect(page.getByTestId('deploy-input-model_path')).toHaveValue('/models/Qwen3-32B')
  // 顶部「参数已回填」必须与表单/检查清单的真实状态一致
  await expect(page.getByTestId('retry-banner')).toContainText('参数已回填')
  await expect(page.getByTestId('submit-check-service')).toContainText('已有服务 · 接入参数已填')

  // 提交体是 exist-deploy 的 deploy 引用，输入里保留原值
  await page.getByTestId('submit-task').click()
  await expect(page).toHaveURL(/\/tasks\/t-\d{8}-[A-Z0-9]{4}$/, { timeout: 20_000 })
  const newId = new URL(page.url()).pathname.split('/').filter(Boolean).pop() ?? ''
  const deploy = await page.evaluate(async (id) => {
    const mod = (await import('/src/api/mock.ts')) as unknown as {
      mockApi: {
        getTaskManifest: (taskId: string) => Promise<{
          manifest: { task: { deploy?: { runner: string; input?: string } } }
        }>
      }
    }
    const snap = await mod.mockApi.getTaskManifest(id)
    return snap.manifest.task.deploy ?? null
  }, newId)
  expect(deploy?.runner).toBe('exist-deploy')
  expect(JSON.parse(deploy?.input ?? '{}')).toEqual({
    url: 'http://10.0.0.20:8000/v1',
    model_name: 'Qwen3-32B',
    model_path: '/models/Qwen3-32B',
  })
})

test('⑤ 目录没有 exist-deploy：仍回填 service 三元组（url / model_name / model_path）', async ({ page }) => {
  await openServiceRetry(page, { withoutExistDeploy: true })

  await expect(page.getByTestId('source-mode').getByRole('button', { name: '已有服务' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(page.getByTestId('service-exist-runner')).toHaveCount(0)
  await expect(page.getByLabel('服务 base URL')).toHaveValue('http://10.0.0.20:8000/v1')
  await expect(page.getByLabel('模型名')).toHaveValue('Qwen3-32B')
  await expect(page.getByTestId('model-path-input')).toHaveValue('/models/Qwen3-32B')
})
