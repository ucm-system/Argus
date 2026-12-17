import { expect, test } from '@playwright/test'

/**
 * 日志阅读工作台（Kite 风格）回归：
 *  - Pod / Runner 日志共用主题、字号、换行、行号偏好（localStorage 持久化）；
 *  - ANSI 16 色 / 粗体 / reset、回车覆盖、退格；不完整转义保留原文；
 *  - 筛选大小写不敏感、计数、无匹配空态、清空与 Ctrl/Cmd+F；
 *  - 筛选不影响原始 .log 下载；
 *  - 暂停跟随后新日志未读数，加载更多 / 切换 Pod 不算未读。
 */

const LIVE_RUN = 't-20261105-0007'
const DONE_RUN = 't-20261105-0006'

async function asOperator(page: import('@playwright/test').Page, runId: string) {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto(`/tasks/${runId}`)
  await expect(page.getByTestId('task-result-panel')).toBeVisible({ timeout: 20_000 })
}

async function openDeployPods(page: import('@playwright/test').Page) {
  await page.getByTestId('runner-nav-1').click()
  await page.getByRole('tab', { name: '日志', exact: true }).click()
  await page.getByTestId('deploy-log-source').getByRole('button', { name: '服务 Pod 日志' }).click()
}

async function installPodLogs(page: import('@playwright/test').Page, lines: string[], pod = 'workbench-pod-0') {
  await page.evaluate(
    async ({ lines: textLines, pod: podName }) => {
      const mod = (await import('/src/api/mock.ts')) as unknown as {
        mockApi: Record<string, (...args: any[]) => Promise<unknown>>
      }
      mod.mockApi.getTaskDeploy = async (taskId: string) => ({
        task_id: taskId,
        deploy: { phase: 'ready' },
        pods: [{ name: podName, ready: true, restarts: 0, role: 'main' }],
      })
      mod.mockApi.getTaskDeployLogs = async (taskId: string) => ({
        task_id: taskId,
        pods: [{ name: podName, ready: true, restarts: 0, containers: [{ name: '' }] }],
        entries: [{
          pod: podName,
          container: '',
          offset: 0,
          line_count: textLines.length,
          text: textLines.join('\n'),
        }],
        gaps: [],
        window: 'full',
        truncated: false,
        next_offset: 0,
      })
    },
    { lines, pod },
  )
}

async function installRunnerLogs(page: import('@playwright/test').Page, payload: string) {
  await page.evaluate(async (text: string) => {
    const mod = (await import('/src/api/mock.ts')) as unknown as {
      mockApi: {
        getRunnerLogs: (taskId: string, seq: number, opts?: { offset?: number }) => Promise<unknown>
      }
    }
    mod.mockApi.getRunnerLogs = async (_taskId, _seq, opts = {}) => {
      const offset = Math.max(0, opts.offset ?? 0)
      const chunk = text.slice(offset, offset + 65_536)
      return { text: chunk, offset: offset + chunk.length, coverage: null }
    }
  }, payload)
}

const ANSI_LINES = [
  '\x1b[1;31mERROR\x1b[0m \x1b[32mready\x1b[0m 纯文本',
  '\x1b[33;44mwarn\x1b[0m tail',
  '10%|█ | 1/2\r100%|████| 2/2',
  'abc\bX',
  `LONG-${'x'.repeat(400)}`,
  'split \x1b[31',
]

test('Pod 日志：ANSI / 回车覆盖 / 退格 / 筛选 / 行号 / 主题 / 字号 / 换行 / 原始下载', async ({ page }) => {
  await asOperator(page, LIVE_RUN)
  await installPodLogs(page, ANSI_LINES)
  await openDeployPods(page)
  const scroller = page.getByTestId('deploy-log-scroller')
  await expect(scroller).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('deploy-log-line')).toHaveCount(6)

  // ANSI：样式生效、reset 后面的字保持默认、完整转义串不出现在文本里。
  const firstLine = page.getByTestId('deploy-log-line').first()
  await expect(firstLine.locator('[data-ansi-fg="1"]')).toHaveText('ERROR')
  await expect(firstLine.locator('[data-ansi-fg="2"]')).toHaveText('ready')
  expect(await firstLine.locator('[data-ansi-fg="1"]').evaluate((el) => getComputedStyle(el).fontWeight)).toBe('700')
  expect(await firstLine.locator('[data-ansi-fg="1"]').evaluate((el) => getComputedStyle(el).color)).toBe('rgb(255, 123, 114)')
  const secondLine = page.getByTestId('deploy-log-line').nth(1)
  const colored = secondLine.locator('[data-ansi-fg="3"][data-ansi-bg="4"]')
  await expect(colored).toHaveText('warn')
  expect(await colored.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(29, 58, 99)')
  const raw = await scroller.evaluate((el) => el.textContent ?? '')
  expect(raw).not.toContain('\x1b[1;31m')
  expect(raw).not.toContain('\x1b[0m')
  expect(raw).not.toContain('\x1b[33;44m')

  // 回车覆盖 / tqdm：只显示最后一遍；退格后新字符覆盖原位置。
  const plainText = await scroller.innerText()
  expect(plainText).toContain('ERROR ready 纯文本')
  expect(plainText).toContain('warn tail')
  expect(plainText).toContain('100%|████| 2/2')
  expect(plainText).not.toContain('10%|█ | 1/2')
  expect(plainText).toContain('abX')
  const progressLine = page.locator('[data-log-progress="tqdm"]').first()
  await expect(progressLine).toContainText('100%|████| 2/2')

  // 不完整转义保留原文，不吞后面的字。
  expect(raw).toContain('split \x1b[31')

  // 阅读设置：主题 / 字号 / 换行 / 行号。
  const frame = scroller.locator('xpath=ancestor::*[@data-log-theme][1]')
  await expect(frame).toHaveAttribute('data-log-theme', 'argus-dark')
  expect(await frame.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(11, 18, 32)')
  await page.getByTestId('deploy-log-settings').click()
  await expect(page.getByTestId('log-theme-select')).toBeVisible()
  await page.getByTestId('log-theme-select').selectOption('github-light')
  await expect(frame).toHaveAttribute('data-log-theme', 'github-light')
  expect(await frame.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(255, 255, 255)')
  expect(await firstLine.locator('[data-ansi-fg="1"]').evaluate((el) => getComputedStyle(el).color)).toBe('rgb(207, 34, 46)')

  await page.getByTestId('log-font-size').fill('17')
  expect(await frame.evaluate((el) => getComputedStyle(el).fontSize)).toBe('17px')

  const longLine = page.getByTestId('deploy-log-line').filter({ hasText: 'LONG-' })
  await expect(page.getByTestId('log-line-wrap')).toBeChecked()
  await expect(frame).toHaveAttribute('data-log-wrap', 'on')
  expect(await longLine.locator('div').evaluate((el) => getComputedStyle(el).whiteSpace)).toBe('pre-wrap')
  expect(await scroller.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)

  await page.getByTestId('log-line-wrap').uncheck()
  await expect(frame).toHaveAttribute('data-log-wrap', 'off')
  expect(await longLine.locator('div').evaluate((el) => getComputedStyle(el).whiteSpace)).toBe('pre')
  expect(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)

  await expect(page.getByTestId('log-line-numbers')).not.toBeChecked()
  await expect(page.getByTestId('deploy-log-line-no')).toHaveCount(0)
  await page.getByTestId('log-line-numbers').check()
  await expect(page.getByTestId('deploy-log-line-no')).toHaveText(['1', '2', '3', '4', '5', '6'])

  // 筛选：大小写不敏感、命中计数、原行号保留、无匹配空态、清空、Ctrl/Cmd+F。
  const filter = page.getByTestId('log-filter-input')
  await expect(page.getByTestId('deploy-log-filter-count')).toHaveText('筛选后 6 / 共 6 行')
  await filter.fill('abx')
  await expect(page.getByTestId('deploy-log-line')).toHaveCount(1)
  await expect(page.getByTestId('deploy-log-filter-count')).toHaveText('筛选后 1 / 共 6 行')
  await expect(page.getByTestId('deploy-log-line-no')).toHaveText(['4'])
  await expect(scroller).toContainText('abX')
  await expect(scroller).not.toContainText('ERROR')

  await filter.fill('no-such-line-xyz')
  await expect(page.getByTestId('deploy-log-filter-empty')).toBeVisible()
  await expect(page.getByTestId('deploy-log-filter-empty')).toContainText('没有匹配')
  await expect(page.getByTestId('deploy-log-line')).toHaveCount(0)
  await expect(page.getByTestId('deploy-log-filter-count')).toHaveText('筛选后 0 / 共 6 行')
  await page.getByTestId('deploy-log-filter-empty-clear').click()
  await expect(filter).toHaveValue('')
  await expect(page.getByTestId('deploy-log-line')).toHaveCount(6)

  await filter.fill('WARN')
  await expect(page.getByTestId('deploy-log-filter-count')).toHaveText('筛选后 1 / 共 6 行')
  await page.getByTestId('deploy-log-filter-clear').click()
  await expect(filter).toHaveValue('')
  await expect(page.getByTestId('deploy-log-line')).toHaveCount(6)

  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  })
  await page.keyboard.press('Control+f')
  await expect(filter).toBeFocused()

  // 筛选不影响「下载原始 .log」：仍是当前 Pod 的落盘文件。
  await filter.fill('ERROR')
  await expect(page.getByTestId('deploy-log-line')).toHaveCount(1)
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('download-deploy-log').click()])
  expect(download.suggestedFilename()).toBe('workbench-pod-0.log')
  await expect(page.getByTestId('deploy-log-download-notice')).toContainText('已开始下载')
})

test('阅读偏好刷新后保留、Runner 与 Pod 日志共用，可重置', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'operator'))
  await page.goto(`/tasks/${DONE_RUN}`)
  // 只在首屏种一次偏好：后续 reload 验证的是应用自己持久化下来的值。
  await page.evaluate(() => {
    window.localStorage.setItem(
      'argus:log-view-prefs',
      JSON.stringify({ theme: 'github-light', fontSize: 17, wrap: false, lineNumbers: true }),
    )
  })
  await expect(page.getByTestId('task-result-panel')).toBeVisible({ timeout: 20_000 })
  await page.getByRole('tab', { name: '日志', exact: true }).click()
  const runnerScroller = page.getByTestId('runner-log-scroller')
  await expect(runnerScroller).toBeVisible({ timeout: 20_000 })
  const runnerFrame = runnerScroller.locator('xpath=ancestor::*[@data-log-theme][1]')
  await expect(runnerFrame).toHaveAttribute('data-log-theme', 'github-light')
  expect(await runnerFrame.evaluate((el) => getComputedStyle(el).fontSize)).toBe('17px')
  await expect(runnerFrame).toHaveAttribute('data-log-wrap', 'off')
  await expect(page.getByTestId('runner-log-line-no').first()).toBeVisible()

  // 同一份偏好也作用在服务 Pod 日志上。
  await page.goto(`/tasks/${LIVE_RUN}`)
  await expect(page.getByTestId('task-result-panel')).toBeVisible({ timeout: 20_000 })
  await openDeployPods(page)
  const deployScroller = page.getByTestId('deploy-log-scroller')
  await expect(deployScroller).toBeVisible({ timeout: 20_000 })
  const deployFrame = deployScroller.locator('xpath=ancestor::*[@data-log-theme][1]')
  await expect(deployFrame).toHaveAttribute('data-log-theme', 'github-light')
  expect(await deployFrame.evaluate((el) => getComputedStyle(el).fontSize)).toBe('17px')
  await expect(deployFrame).toHaveAttribute('data-log-wrap', 'off')

  // 重置阅读设置 → 回到默认：Argus 深色 / 13px / 换行开 / 行号关。
  await page.getByTestId('deploy-log-settings').click()
  await page.getByTestId('log-settings-reset').click()
  await expect(deployFrame).toHaveAttribute('data-log-theme', 'argus-dark')
  await expect(deployFrame).toHaveAttribute('data-log-wrap', 'on')
  expect(await deployFrame.evaluate((el) => getComputedStyle(el).fontSize)).toBe('13px')
  await expect(page.getByTestId('deploy-log-line-no')).toHaveCount(0)
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('argus:log-view-prefs') ?? '{}') as unknown),
  ).toEqual({ theme: 'argus-dark', fontSize: 13, wrap: true, lineNumbers: false })

  // 刷新后仍是重置后的偏好。
  await page.reload()
  await expect(page.getByTestId('task-result-panel')).toBeVisible({ timeout: 20_000 })
  await openDeployPods(page)
  const afterReload = page.getByTestId('deploy-log-scroller').locator('xpath=ancestor::*[@data-log-theme][1]')
  await expect(afterReload).toHaveAttribute('data-log-theme', 'argus-dark')
  expect(await afterReload.evaluate((el) => getComputedStyle(el).fontSize)).toBe('13px')
})

test('Runner 日志：ANSI 与筛选（共享阅读控件）', async ({ page }) => {
  await asOperator(page, DONE_RUN)
  await installRunnerLogs(page, 'alpha\n\x1b[32mOK\x1b[0m beta\nGamma\n\x1b[1;34mINFO\x1b[0m done')
  await page.getByRole('tab', { name: '日志', exact: true }).click()
  const scroller = page.getByTestId('runner-log-scroller')
  await expect(scroller).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('runner-log-line')).toHaveCount(4)

  const okLine = page.getByTestId('runner-log-line').nth(1)
  await expect(okLine.locator('[data-ansi-fg="2"]')).toHaveText('OK')
  await expect(okLine).toContainText('OK beta')
  const infoLine = page.getByTestId('runner-log-line').nth(3)
  await expect(infoLine.locator('[data-ansi-fg="4"]')).toHaveText('INFO')
  expect(await infoLine.locator('[data-ansi-fg="4"]').evaluate((el) => getComputedStyle(el).fontWeight)).toBe('700')
  const raw = await scroller.evaluate((el) => el.textContent ?? '')
  expect(raw).not.toContain('\x1b[')
  expect(raw).not.toContain('\x1b[32m')

  const filter = page.getByTestId('log-filter-input')
  await filter.fill('gamma')
  await expect(page.getByTestId('runner-log-line')).toHaveCount(1)
  await expect(page.getByTestId('runner-log-filter-count')).toHaveText('筛选后 1 / 共 4 行')
  await expect(scroller).toContainText('Gamma')

  await filter.fill('not-there')
  await expect(page.getByTestId('runner-log-filter-empty')).toBeVisible()
  await expect(page.getByTestId('runner-log-line')).toHaveCount(0)
  await page.getByTestId('runner-log-filter-empty-clear').click()
  await expect(page.getByTestId('runner-log-line')).toHaveCount(4)

  await page.getByTestId('runner-log-settings').click()
  await page.getByTestId('log-theme-select').selectOption('solarized-dark')
  const frame = scroller.locator('xpath=ancestor::*[@data-log-theme][1]')
  await expect(frame).toHaveAttribute('data-log-theme', 'solarized-dark')
  expect(await frame.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(0, 43, 54)')
})

test('暂停跟随：新日志显示未读数，点击后恢复跟随', async ({ page }) => {
  await asOperator(page, LIVE_RUN)
  await expect(page.getByTestId('runner-nav-2')).toHaveAttribute('aria-current', 'true')
  const scroller = page.getByTestId('runner-log-scroller')
  await expect(scroller).toBeVisible({ timeout: 20_000 })

  await scroller.evaluate((element) => {
    element.scrollTop = 0
  })
  await expect(page.getByTestId('runner-log-follow-paused')).toBeVisible()

  const newLogs = page.getByTestId('runner-log-new-logs')
  await expect(newLogs).toBeVisible({ timeout: 8_000 })
  await expect(newLogs).toContainText(/^\d+ 条新日志$/)
  const count = Number((await newLogs.innerText()).match(/(\d+)/)?.[1] ?? 0)
  expect(count).toBeGreaterThan(0)

  await newLogs.click()
  await expect(newLogs).toHaveCount(0)
  await expect(page.getByTestId('runner-log-follow-paused')).toHaveCount(0)
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight), {
      timeout: 3_000,
    })
    .toBeLessThan(30)
})

test('加载更多与切换 Pod 不产生未读提示', async ({ page }) => {
  await asOperator(page, LIVE_RUN)
  await page.evaluate(async () => {
    const mod = (await import('/src/api/mock.ts')) as unknown as {
      mockApi: Record<string, (...args: any[]) => Promise<unknown>>
    }
    const pods = [
      { name: 'pod-a', ready: true, restarts: 0, role: 'main' },
      { name: 'pod-b', ready: true, restarts: 0, role: 'main' },
    ]
    const entry = (pod: string, offset: number, count: number, prefix: string) => ({
      pod,
      container: '',
      offset,
      line_count: count,
      text: Array.from({ length: count }, (_, index) => `${prefix}-${offset + index}`).join('\n'),
    })
    mod.mockApi.getTaskDeploy = async (taskId: string) => ({ task_id: taskId, deploy: { phase: 'ready' }, pods })
    mod.mockApi.getTaskDeployLogs = async (taskId: string, query: Record<string, unknown>) => {
      const pod = String(query.pod ?? 'pod-a')
      const offset = Number(query.offset ?? 0)
      const base = {
        task_id: taskId,
        pods: pods.map((item) => ({ ...item, containers: [{ name: '' }] })),
        gaps: [],
        window: 'full',
      }
      if (offset === 0) {
        return { ...base, entries: [entry(pod, 0, 80, `${pod}-line`)], truncated: true, next_offset: 80 }
      }
      if (offset === 80) {
        return { ...base, entries: [entry(pod, 80, 5, `${pod}-more`)], truncated: false, next_offset: 85 }
      }
      return { ...base, entries: [], truncated: false, next_offset: 0 }
    }
  })
  await openDeployPods(page)
  const scroller = page.getByTestId('deploy-log-scroller')
  await expect(scroller).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('deploy-log-line')).toHaveCount(80)

  await scroller.evaluate((element) => {
    element.scrollTop = 0
  })
  await expect(page.getByTestId('deploy-log-follow-paused')).toBeVisible()

  // 加载更多：追加的是历史行，不是新日志。
  await page.getByTestId('deploy-log-load-more').click()
  await expect(scroller).toContainText('pod-a-more-80')
  await expect(page.getByTestId('deploy-log-line')).toHaveCount(85)
  await page.waitForTimeout(500)
  await expect(page.getByTestId('deploy-log-new-logs')).toHaveCount(0)

  // 切换 Pod：首屏加载不算新日志，未读保持为 0。
  await page.getByTestId('deploy-log-pod-tab').filter({ hasText: 'pod-b' }).click()
  await expect(scroller).toContainText('pod-b-line-0', { timeout: 20_000 })
  await expect(page.getByTestId('deploy-log-line')).toHaveCount(80)
  await page.waitForTimeout(500)
  await expect(page.getByTestId('deploy-log-new-logs')).toHaveCount(0)
})

test('Runner 进度卡：独立进度通道原地更新，进度行不进入日志', async ({ page }) => {
  await asOperator(page, LIVE_RUN)
  await installRunnerLogs(page, 'before\nplain log line\n')
  await page.evaluate(async () => {
    let tick = 0
    const mod = (await import('/src/api/mock.ts')) as unknown as {
      mockApi: Record<string, (...args: any[]) => Promise<unknown>>
    }
    mod.mockApi.getRunnerProgress = async (taskId: string, seq: number) => {
      tick += 1
      const percent = Math.min(100, 20 + tick * 20)
      return {
        task_id: taskId,
        attempt_no: 1,
        runner_seq: seq,
        progress: {
          version: 1,
          label: 'Progress',
          percent,
          rows: [`Progress: ${percent}%|█████| ${percent}/100`, `POST=${tick * 10} RECV=${tick * 9}`],
          updated_at: '2026-12-17T08:00:00.000Z',
          done: percent >= 100,
        },
      }
    }
  })

  const card = page.getByTestId('runner-progress-card')
  await expect(card).toBeVisible({ timeout: 5_000 })
  await expect(card.getByTestId('runner-progress-label')).toHaveText('Progress')
  await expect(card.getByTestId('runner-progress-row')).toHaveCount(2)
  const percent = card.getByTestId('runner-progress-percent')
  await expect(percent).not.toHaveText('20%') // 首帧 null 后的轮询已经推进
  const first = await percent.innerText()
  await expect.poll(async () => percent.innerText(), { timeout: 4_000 }).not.toBe(first)
  const value = Number((await percent.innerText()).replace('%', ''))
  expect(value).toBeGreaterThan(20)
  await expect(card.getByRole('progressbar')).toHaveAttribute('aria-valuenow', String(value))
  // 进度只在卡片里更新，不变成一行一行的 stdout 日志。
  const scroller = page.getByTestId('runner-log-scroller')
  await expect(scroller).not.toContainText('Progress:')
  await expect(scroller).not.toContainText('POST=')
})

test('Deploy Pod 日志：overlap 轮询刷新 CR 原地改写的尾行', async ({ page }) => {
  await asOperator(page, LIVE_RUN)
  await page.evaluate(async () => {
    const mod = (await import('/src/api/mock.ts')) as unknown as {
      mockApi: Record<string, (...args: any[]) => Promise<unknown>>
    }
    const pod = 'workbench-pod-0'
    mod.mockApi.getTaskDeploy = async (taskId: string) => ({
      task_id: taskId,
      deploy: { phase: 'ready' },
      pods: [{ name: pod, ready: true, restarts: 0, role: 'main' }],
    })
    let polls = 0
    mod.mockApi.getTaskDeployLogs = async (taskId: string, query: Record<string, unknown> = {}) => {
      const overlap = Number(query.overlap ?? 0)
      let text = 'Progress:  10%|#         | 1/10'
      if (overlap > 0) {
        polls += 1
        text = polls === 1
          ? 'Progress:  60%|######    | 6/10'
          : 'Progress: 100%|##########| 10/10'
      }
      return {
        task_id: taskId,
        pods: [{ name: pod, ready: true, restarts: 0, containers: [{ name: '' }] }],
        entries: [{ pod, container: '', offset: 0, line_count: 1, text }],
        gaps: [],
        window: 'full',
        truncated: false,
        next_offset: 0,
      }
    }
  })
  await openDeployPods(page)
  const scroller = page.getByTestId('deploy-log-scroller')
  await expect(scroller).toContainText('10%', { timeout: 20_000 })
  await expect(page.getByTestId('deploy-log-line')).toHaveCount(1)
  await expect(scroller).toContainText('60%', { timeout: 9_000 })
  await expect(scroller).not.toContainText('10%')
  await expect(page.getByTestId('deploy-log-line')).toHaveCount(1)
  await expect(scroller).toContainText('100%', { timeout: 9_000 })
  await expect(page.getByTestId('deploy-log-line')).toHaveCount(1)
})
