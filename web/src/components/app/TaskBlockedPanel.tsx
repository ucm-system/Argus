import { useMemo } from 'react'
import { api } from '@/api'
import type { BlockedItem, TaskDetail } from '@/api/types'
import { BlockedReasonRow } from '@/components/app/pool/BlockedReason'
import { Card, CardBody, CardHeader } from '@/components/ui/card'
import { useAsync } from '@/hooks/useAsync'

/**
 * Task 详情里的「阻塞原因」区：把原集群概览的阻塞诊断下沉到对应 Task。
 *
 * 关联只认同一条发布链路上的可靠键：
 *  - 阻塞条目自带 task_id 时，只认 task_id 精确相等（不再按 release 名串到别的 Task）；
 *  - 条目没有 task_id 时，才退回按 deploy.release_name 与 subject 匹配，并在双方都有 namespace 时核对。
 *
 * 只在命中且双源可用时出现；未命中 / 数据源不可用 / 加载中一律不渲染（不谎报「无阻塞」）。
 * 数据跟随 Task 的 SSE version 刷新，避免阻塞首屏（本组件由 TaskDetailPage 按需 lazy 加载）。
 */

export interface TaskBlockedContext {
  taskId: string
  releaseName?: string | null
  namespace?: string | null
}

export function blockedItemsForTask(items: BlockedItem[], { taskId, releaseName, namespace }: TaskBlockedContext): BlockedItem[] {
  const release = (releaseName ?? '').trim()
  const ns = (namespace ?? '').trim()
  return items.filter((item) => {
    const owner = (item.task_id ?? '').trim()
    if (owner) return owner === taskId
    if (!release) return false
    if (item.subject !== release) return false
    if (ns && item.namespace && item.namespace !== ns) return false
    return true
  })
}

export function TaskBlockedPanel({
  taskId,
  detail,
  version = 0,
}: {
  taskId: string
  detail: TaskDetail
  version?: number
}) {
  const blocked = useAsync(() => api.getBlocked(), [taskId, version])
  const items = blocked.data?.items
  const sources = blocked.data?.sources
  const releaseName = detail.deploy?.release_name
  const namespace = detail.deploy?.namespace
  const matches = useMemo(
    () => blockedItemsForTask(items ?? [], { taskId, releaseName, namespace }),
    [items, taskId, releaseName, namespace],
  )

  // 不显示加载占位，也不在无命中 / 来源不可用时显示「无阻塞」——只有确实命中才渲染。
  if (blocked.error) return null
  if (!blocked.data || !sources || !sources.genet.available || !sources.k8s.available) return null
  if (matches.length === 0) return null

  return (
    <Card data-testid="task-blocked-panel" aria-label="阻塞原因">
      <CardHeader
        title="阻塞原因"
        sub={<span data-testid="task-blocked-summary">{matches.length} 条与当前任务相关 · 原始诊断可展开查看</span>}
      />
      <CardBody className="flex flex-col gap-2">
        {matches.map((item) => (
          <BlockedReasonRow
            key={`${item.layer}/${item.kind}/${item.subject}/${item.task_id ?? ''}`}
            item={item}
            testId="task-blocked-item"
          />
        ))}
      </CardBody>
    </Card>
  )
}
