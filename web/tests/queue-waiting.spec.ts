import { expect, test } from '@playwright/test'

/**
 * #342 Web 侧契约：queue-status 的 waiting.by_reason 固定包含全部 5 个 WaitingReason
 * （含平台全局并发等待 global_limit），每个排队 runner 的 waiting_reason 都必须落在其中。
 */
test('queue-status 的 waiting 原因覆盖全部 5 值（含 global_limit）', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('argus:mock-role', 'viewer'))
  await page.goto('/')
  const result = await page.evaluate(async () => {
    const mock = (await import('/src/api/mock.ts')) as unknown as {
      mockApi: {
        getQueueStatus: () => Promise<{
          waiting: {
            by_reason: Record<string, number>
            runners?: Array<{ waiting_reason: string }>
          }
        }>
      }
    }
    const status = (await import('/src/lib/status.ts')) as unknown as {
      WAITING_REASON_CN: Record<string, string>
    }
    const queue = await mock.mockApi.getQueueStatus()
    return {
      keys: Object.keys(queue.waiting.by_reason).sort(),
      globalLimit: queue.waiting.by_reason.global_limit,
      label: status.WAITING_REASON_CN.global_limit,
      reasons: (queue.waiting.runners ?? []).map((runner) => runner.waiting_reason),
    }
  })

  expect(result.keys).toEqual([
    'gang_pending',
    'global_limit',
    'insufficient_resources',
    'queue_full',
    'slot_waiting',
  ])
  expect(result.globalLimit).toBe(0)
  expect(result.label).toBe('全局并发已满')
  for (const reason of result.reasons) expect(result.keys).toContain(reason)
})
