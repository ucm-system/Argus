/**
 * Mock 数据源 —— 后端未起时把页面填满（`VITE_USE_MOCK=1`，**默认关**）。
 *
 * 规则：
 *  - 实现的是 `Api` 接口，字段形状与 `server/api/openapi.yaml`（schema 2.0）一致；
 *    切真实接口时页面不改一行。
 *  - 数据有状态：提交 Task 会真的出现在列表里，取消走 cancelling → canceled（clean 收口），
 *    事件流（SSE）由 mock 按 runner 管道推进 —— 用来验收「事件流实时追加」这一条。
 *  - v2 形态：Task / attempt / runner 投影（`(task_id, attempt_no, seq)` 定位）、
 *    管道严格串行（service-deploy? → precheck → tests → service-clean?，D-70）、
 *    `result_ref` 可空（产物三选一 D-74）、没有 args / retry / cleanup.policy。
 */
import type { Api } from './contract'
import { identityAdminHandlers } from './mock/identity-admin'
import { tasksHandlers } from './mock/tasks'
import { artifactsHandlers } from './mock/artifacts'
import { runnersHandlers } from './mock/runners'
import { servicesDeployHandlers } from './mock/services-deploy'
import { skillsHandlers } from './mock/skills'

export { subscribeMockEvents } from './mock/core'

// 各域的 Partial 合并成一个对象；`Api` 类型保证没有漏掉任何方法。
export const mockApi: Api = {
  ...identityAdminHandlers,
  ...tasksHandlers,
  ...artifactsHandlers,
  ...runnersHandlers,
  ...servicesDeployHandlers,
  ...skillsHandlers,
}
