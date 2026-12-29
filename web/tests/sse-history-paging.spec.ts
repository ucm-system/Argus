import { expect, test } from '@playwright/test'

/**
 * 事件历史分页（2026-12 审计 P2-07）：
 *
 * `GET /tasks/{id}/events/history` 返回 `EventList{items,next_cursor,has_more}`，单页 ≤1000 条。
 * 此前 real client 只取第一页并丢掉 `has_more`，超过 1000 条事件的任务时间线会静默缺失。
 * 这里把 `window.fetch` 换成两页信封，断言 client 按 `next_cursor → since_seq` 翻页取完。
 */
test('client 契约：getEventsHistory 按 next_cursor/has_more 翻页取完', async ({ page }) => {
  await page.goto('/')

  const result = await page.evaluate(async () => {
    const real = (await import('/src/api/real.ts')) as {
      realApi: { getEventsHistory: (taskId: string, sinceSeq?: number) => Promise<Array<{ seq: number }>> }
    }
    const urls: string[] = []
    const original = window.fetch
    window.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      urls.push(url)
      const since = Number(new URL(url, location.origin).searchParams.get('since_seq') ?? '0')
      const first = since + 1
      const items = Array.from({ length: 1000 }, (_, i) => ({ seq: first + i, type: 'state_changed' }))
      const hasMore = since === 0
      return new Response(
        JSON.stringify({ items, has_more: hasMore, next_cursor: hasMore ? String(first + 999) : null }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof window.fetch
    try {
      const events = await real.realApi.getEventsHistory('t-20261228-PAGE', 0)
      const sorted = events.every((e, i) => {
        const prev = events[i - 1]
        return i === 0 || (prev !== undefined && e.seq > prev.seq)
      })
      return { count: events.length, urls, sorted }
    } finally {
      window.fetch = original
    }
  })

  expect(result.count).toBe(2000)
  expect(result.sorted).toBe(true)
  expect(result.urls).toHaveLength(2)
  expect(result.urls[0]).toContain('since_seq=0')
  expect(result.urls[1]).toContain('since_seq=1000')
})

/** has_more=false 时只请求一次；游标不前进时停止（防御服务端游标失效导致死循环）。 */
test('client 契约：getEventsHistory 单页只请求一次，游标不前进即停止', async ({ page }) => {
  await page.goto('/')

  const single = await collectHistoryCalls(page, () => ({ items: [{ seq: 1 }], has_more: false, next_cursor: null }))
  expect(single.calls).toBe(1)
  expect(single.events).toHaveLength(1)

  const stuck = await collectHistoryCalls(page, (since) => ({ items: [{ seq: since + 1 }], has_more: true, next_cursor: String(since) }))
  expect(stuck.calls).toBe(1)
  expect(stuck.events).toHaveLength(1)
})

/** 把 window.fetch 换成按 responder 应答的记录器，调用一次 getEventsHistory 并返回调用次数与结果。 */
async function collectHistoryCalls(
  page: import('@playwright/test').Page,
  responder: (since: number) => unknown,
): Promise<{ calls: number; events: unknown[] }> {
  return page.evaluate(async (respondSource: string) => {
    const real = (await import('/src/api/real.ts')) as {
      realApi: { getEventsHistory: (taskId: string, sinceSeq?: number) => Promise<unknown[]> }
    }
    const respond = new Function('since', `return (${respondSource})(since)`) as (since: number) => unknown
    let calls = 0
    const original = window.fetch
    window.fetch = (async (input: RequestInfo | URL) => {
      calls++
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const since = Number(new URL(url, location.origin).searchParams.get('since_seq') ?? '0')
      return new Response(JSON.stringify(respond(since)), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof window.fetch
    try {
      // 先拿到结果再读 calls：对象字面量按顺序求值，`{ calls, events: await … }` 会在 await 之前读 calls。
      const events = await real.realApi.getEventsHistory('t-20261228-PAGE2', 0)
      return { calls, events }
    } finally {
      window.fetch = original
    }
  }, responder.toString())
}
