/**
 * 生产构建里替换 `./mock` 的空壳（vite.config.ts 在 `VITE_USE_MOCK` 非 1 时把 `./mock` 指到这里）。
 *
 * `api/index.ts` 与 `api/sse.ts` 静态 import 了 mock 数据源，仅靠 `USE_MOCK ? mockApi : realApi`
 * 的三元无法让打包器丢掉 5,000 多行的 mock 模块——生产包里此前带着整套 mock 状态机
 * （2026-12 审计 P3-01）。这里的导出只为满足类型；真实模式下 `USE_MOCK` 为 false，永远不会被调用。
 */
import type { Api } from './contract'
import type { TaskEvent } from './types'

function notBundled(what: string): never {
  throw new Error(`${what}：mock 数据源没有打进这个构建（需要 VITE_USE_MOCK=1）`)
}

export const mockApi: Api = new Proxy<Api>({} as Api, {
  get: (_target, prop) => () => notBundled(`mockApi.${String(prop)}`),
})

export function subscribeMockEvents(
  _taskId: string,
  _opts: {
    sinceSeq?: number
    onEvent: (event: TaskEvent) => void
    onOpen?: () => void
    onError?: (error: unknown) => void
  },
): () => void {
  return notBundled('subscribeMockEvents')
}
