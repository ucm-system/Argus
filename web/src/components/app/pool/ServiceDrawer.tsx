import { lazy, Suspense, useEffect, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { api, toApiError } from '@/api'
import type { ApiErrorBody, PGItem, PoolStatus, ServiceDetail } from '@/api/types'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Drawer } from '@/components/ui/drawer'
import { Banner, LoadingBlock } from '@/components/ui/states'
import { Table, TableWrap, TBody, TD, TH, THead, TR } from '@/components/ui/table'
import { useToast } from '@/components/ui/toast'
import { useIdentity } from '@/hooks/useIdentity'
import { hasRole } from '@/lib/roles'
import { formatClock, truncate } from '@/lib/utils'
import { BlockedReasonRow } from './BlockedReason'
import { ServiceUsageDetail } from './ServiceUsage'

/**
 * 服务（Genet 部署）详情抽屉：阻塞原因、池节点资源占用、Pod / 调度记录 / 集群事件 / 原始 JSON。
 * 按需加载：点击服务卡片时才 import 本模块（含 CodeMirror 原始 JSON 的二次懒加载）。
 */

/** CodeMirror 体积大，只在这个抽屉的「Genet 原始 JSON」里用到；展开时才加载。 */
const RawJsonViewer = lazy(() => import('@/components/app/RawJsonViewer'))

function cancelDeployError(error: ApiErrorBody): string {
  const reason = (error.detail as { reason?: string } | null | undefined)?.reason
  switch (reason) {
    case 'task_running':
      return '任务仍在运行：请先在 Task 详情页取消 Task，再回来清理服务。'
    case 'no_deploy':
      return '该任务没有部署记录，无法取消部署。'
    case 'nothing_to_clean':
      return '该任务没有可清理的部署资源。'
    case 'clean_replay_in_progress':
      return '已有清理正在执行，请稍后再试。'
    case 'clean_already_verified':
      return '清理已完成；如需再次清理请重试。'
    default:
      return error.message
  }
}

export function ServiceDrawer({
  name,
  onClose,
  nodes,
  k8sAvailable,
  onMutated,
}: {
  name: string
  onClose: () => void
  nodes: NonNullable<PoolStatus['pool']['nodes']['items']>
  k8sAvailable: boolean
  onMutated?: () => void
}) {
  const { auth } = useIdentity()
  const toast = useToast()
  const [detail, setDetail] = useState<ServiceDetail | null>(null)
  const [error, setError] = useState<ApiErrorBody | null>(null)
  const [loading, setLoading] = useState(true)
  /** 「Genet 原始 JSON」是否展开：展开才挂 lazy 的 CodeMirror */
  const [rawOpen, setRawOpen] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [cancelError, setCancelError] = useState<ApiErrorBody | null>(null)

  const canCancelDeploy = Boolean(detail && hasRole(auth, 'admin') && detail.owned_by === 'argus' && detail.task_id)

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    api
      .getService(name)
      .then(
        (d) => {
          if (alive) {
            setDetail(d)
            setLoading(false)
          }
        },
        (err: unknown) => {
          if (alive) {
            setError(err as ApiErrorBody)
            setLoading(false)
          }
        },
      )
    return () => {
      alive = false
    }
  }, [name])

  const confirmCancelDeploy = async () => {
    if (!detail?.task_id) return
    setCancelling(true)
    setCancelError(null)
    try {
      await api.replayClean(detail.task_id, { force: true })
      setConfirmOpen(false)
      toast({
        title: '已提交取消部署请求',
        description: '清理在后台执行，完成后服务会从列表中消失。',
        tone: 'ok',
      })
      onMutated?.()
      onClose()
    } catch (err) {
      setCancelError(toApiError(err))
    } finally {
      setCancelling(false)
    }
  }

  return (
    <>
      <Drawer
        open
        onClose={onClose}
        size="lg"
        title={<span className="font-mono">{name}</span>}
        description={detail ? `${detail.namespace} · ${detail.status || '—'} · ${detail.model || ''}` : undefined}
        footer={
          canCancelDeploy ? (
            <Button
              variant="dangerOutline"
              size="sm"
              data-testid="service-cancel-deploy"
              onClick={() => {
                setCancelError(null)
                setConfirmOpen(true)
              }}
            >
              取消部署
            </Button>
          ) : undefined
        }
      >
      {loading ? <LoadingBlock /> : null}
      {!loading && error ? (
        <Banner tone="err" role="alert" title={error.code === 'NOT_FOUND' ? '服务不存在' : '详情加载失败'}>
          {error.message}
        </Banner>
      ) : null}
      {detail ? (
        <div className="flex flex-col gap-4" data-testid="pool-drawer">
          {detail.blocked ? (
            <div>
              <h4 className="mb-1 text-xs font-medium text-fg-3">为什么阻塞</h4>
              <BlockedReasonRow item={{ layer: detail.blocked.layer, kind: detail.blocked.kind, subject: detail.name, namespace: detail.namespace, task_id: detail.task_id ?? '', blocked: detail.blocked }} />
            </div>
          ) : null}

          <ServiceUsageDetail service={detail} nodes={nodes} k8sAvailable={k8sAvailable} />

          {detail.pods.length > 0 ? (
            <div>
              <h4 className="mb-1 text-xs font-medium text-fg-3">
                Pod（就绪/总数 {detail.pods.filter((p) => p.ready).length}/{detail.pods.length}）
              </h4>
              <TableWrap>
                <Table>
                  <THead>
                    <TR className="hover:bg-transparent">
                      <TH>名称</TH>
                      <TH>节点</TH>
                      <TH>运行阶段</TH>
                      <TH>等待原因</TH>
                    </TR>
                  </THead>
                  <TBody>
                    {detail.pods.map((p) => (
                      <TR key={p.name}>
                        <TD className="font-mono text-xs">{truncate(p.name, 32)}</TD>
                        <TD className="text-xs">{p.node || '未调度'}</TD>
                        <TD className="text-xs">{p.phase || '—'}</TD>
                        <TD className="text-xs">{p.waiting_reason || '—'}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              </TableWrap>
            </div>
          ) : null}

          {detail.podgroups.length > 0 ? (
            <div>
              <h4 className="mb-1 text-xs font-medium text-fg-3">调度状态（原始记录）</h4>
              <TableWrap>
                <Table>
                  <THead>
                    <TR className="hover:bg-transparent">
                      <TH>类型</TH>
                      <TH>状态</TH>
                      <TH>说明</TH>
                      <TH>时间</TH>
                    </TR>
                  </THead>
                  <TBody>
                    {detail.podgroups.flatMap((pg: PGItem) =>
                      (pg.conditions ?? []).map((c, i) => (
                        <TR key={`${pg.name}/${i}`}>
                          <TD className="text-xs">{c.type}</TD>
                          <TD className="text-xs">{c.status}</TD>
                          <TD className="max-w-72 break-all font-mono text-xs leading-5 text-fg-2">{c.message || c.reason || '—'}</TD>
                          <TD className="whitespace-nowrap text-xs text-fg-3">{c.last_transition_time ? formatClock(c.last_transition_time) : '—'}</TD>
                        </TR>
                      )),
                    )}
                  </TBody>
                </Table>
              </TableWrap>
            </div>
          ) : null}

          {detail.events.length > 0 ? (
            <div>
              <h4 className="mb-1 text-xs font-medium text-fg-3">集群事件（原始信息）</h4>
              <ul className="flex flex-col divide-y divide-line-soft">
                {detail.events.map((e, i) => (
                  <li key={i} className="border-l-[3px] border-warn py-1 pl-3">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-fg-3">
                      <Badge tone="warn">{e.reason}</Badge>
                      <span className="font-mono">{e.object}</span>
                      {e.count ? <span>×{e.count}</span> : null}
                      {e.last_time ? <span>{formatClock(e.last_time)}</span> : null}
                    </div>
                    <p className="mt-0.5 break-all font-mono text-xs leading-5 text-fg-2">{e.message}</p>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {detail.failure_message ? (
            <div>
              <h4 className="mb-1 text-xs font-medium text-fg-3">安装失败原因（Genet 返回的原始信息）</h4>
              <pre className="max-h-48 overflow-auto rounded-md bg-surface-2 px-3 py-2 font-mono text-xs leading-5 text-fg-2">
                {detail.failure_message}
              </pre>
            </div>
          ) : null}

          {detail.raw != null ? (
            /* 展开时才挂 CodeMirror（lazy chunk）：抽屉打开本身不该触发 424KB 的下载 */
            <details onToggle={(event) => setRawOpen(event.currentTarget.open)}>
              <summary className="inline-flex h-8 cursor-pointer list-none items-center gap-1 text-xs text-fg-3 hover:text-fg-2 [&::-webkit-details-marker]:hidden">
                <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" aria-hidden />
                查看原始数据（JSON）
              </summary>
              {rawOpen ? (
                <div className="mt-2 overflow-hidden rounded-md" data-testid="pool-drawer-raw">
                  <Suspense
                    fallback={
                      <pre className="max-h-48 overflow-auto rounded-md bg-surface-2 px-3 py-2 font-mono text-xs leading-5 text-fg-2">
                        {JSON.stringify(detail.raw, null, 2)}
                      </pre>
                    }
                  >
                    <RawJsonViewer value={JSON.stringify(detail.raw, null, 2)} />
                  </Suspense>
                </div>
              ) : null}
            </details>
          ) : null}
        </div>
      ) : null}
      </Drawer>
      <Dialog
        open={confirmOpen}
        onClose={() => {
          if (!cancelling) setConfirmOpen(false)
        }}
        title={`取消部署 ${name}？`}
        description="将重新执行该服务的清理步骤，卸载 Helm release 并释放资源。"
        dismissible={!cancelling}
        footer={
          <>
            <Button onClick={() => setConfirmOpen(false)} disabled={cancelling}>
              不取消
            </Button>
            <Button
              variant="danger"
              loading={cancelling}
              data-testid="confirm-cancel-deploy"
              onClick={() => void confirmCancelDeploy()}
            >
              确认取消部署
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2 text-xs leading-5 text-fg-2">
          <p>
            关联 Task：<span className="font-mono">{detail?.task_id ?? '—'}</span>
          </p>
          <p>仅已结束的 Task 可以清理；如果任务仍在运行，请先在 Task 详情页取消 Task。</p>
          {cancelError ? (
            <Banner tone="err" role="alert" title="取消部署失败">
              {cancelDeployError(cancelError)}
            </Banner>
          ) : null}
        </div>
      </Dialog>
    </>
  )
}
