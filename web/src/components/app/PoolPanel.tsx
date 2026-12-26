import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { api } from '@/api'
import type { ApiErrorBody, ObserveSourceState, PoolStatus, ServicesStatus } from '@/api/types'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardHeader } from '@/components/ui/card'
import { Banner } from '@/components/ui/states'
import { useInterval } from '@/hooks/useInterval'
import { cn, formatClock } from '@/lib/utils'
import { LazyDrawerFallback } from './pool/LazyFallback'
import { exclusivePoolNodes } from './pool/model'
import { NodePoolSection } from './pool/NodePoolSection'
import { ServiceSection } from './pool/ServiceSection'

/**
 * 服务详情抽屉按需加载：只有点击服务卡片时才下载对应 chunk（含 CodeMirror 的二次懒加载）。
 */
const ServiceDrawer = lazy(() => import('./pool/ServiceDrawer').then((m) => ({ default: m.ServiceDrawer })))

/**
 * 资源池面板（集群概览页 /clusters 主卡片）。
 *
 * 数据：/pool 与 /services 两路 30s 轮询（页面不可见自动暂停）；/podgroups 与 /blocked 不再由本页拉取
 * （阻塞原因下沉到对应服务抽屉 / Task 详情）。红线 #14：in-flight 标记——30s 周期内上一轮未完成就
 * 跳过，绝不叠请求；手动刷新落在 in-flight 窗口内时排队补一次。
 *
 * 版面：一张大卡内从上到下只有两块——池节点（独占池节点卡网格，可切矩阵、打开详情抽屉）→ 服务
 * （每服务一张卡：资源占用可视化 + 状态 / 端点 / 阻塞环节）。没有 hero、设备水位、调度队列与独立阻塞块。
 *
 * 双源状态 = 色点 + 文字；降级说明用左色条 Banner。
 *
 * 四态（观测指南 §5.3 硬要求）：
 *  - 正常：数字照常；
 *  - 单源降级：只降级对应区块，另一源数据保持正常；
 *  - 陈旧（stale）：卡头「上次获取」角标，数字照常但明确标注非实时；
 *  - 未知值（-1）：渲染 `—`，title 说明来源未提供。
 *
 * 红线：任何降级都不得显示 0 卡 /「无服务」/「无阻塞」；空列表区分语义（池内无可用节点 / 当前无服务 /
 * 服务清单不可用）分别出文案。
 */

const POOL_POLL_MS = 30_000

/* ================================================================ 降级文案（§5.3 映射） */

const DEGRADED_TEXT: Record<string, string> = {
  disabled: '未启用观测',
  auth_failed: 'Genet 认证失败（请检查 API Key）',
  tls_error: 'Genet 的证书不受信任（请检查 CA 证书配置）',
  unreachable: 'Genet 不可达',
  schema_error: 'Genet 返回的数据无法识别',
  forbidden: '缺少集群只读权限（请联系管理员开通）',
}

function degradedText(source: ObserveSourceState, which: 'genet' | 'k8s'): string {
  const detail = source.detail ?? 'unreachable'
  if (which === 'k8s' && detail === 'unreachable') return '集群观测不可达'
  if (which === 'k8s' && detail === 'disabled') return '未启用观测'
  return DEGRADED_TEXT[detail] ?? '观测暂不可用，请稍后重试'
}

/* ================================================================ 数据装配 */

interface PoolData {
  pool: PoolStatus
  svcs: ServicesStatus | null
}

function usePoolData(refreshKey: number) {
  const [data, setData] = useState<PoolData | null>(null)
  const [error, setError] = useState<ApiErrorBody | null>(null)
  const [loading, setLoading] = useState(true)
  const inflight = useRef(false)
  /** 手动刷新落在 in-flight 窗口内时记住它，等当前请求结束后顺序补一次（不并发叠加请求）。 */
  const refreshQueued = useRef(false)
  const [nonce, setNonce] = useState(0)
  const lastRefreshKey = useRef(refreshKey)

  const load = useCallback(() => {
    // 红线 #14：30s 周期内上一轮未完成就跳过（不用 AbortController 叠请求）；
    // 但用户手动刷新不能丢——记下来，等本轮完成后顺序补一次。
    if (inflight.current) {
      refreshQueued.current = true
      return
    }
    inflight.current = true
    refreshQueued.current = false
    setLoading(true)
    void Promise.allSettled([api.getPool(), api.getServices().catch(() => null)]).then(([pool, svcs]) => {
      inflight.current = false
      if (pool.status === 'rejected') {
        setError(pool.reason as ApiErrorBody)
        setData(null)
        setLoading(false)
      } else {
        setError(null)
        setData({ pool: pool.value, svcs: svcs.status === 'fulfilled' ? svcs.value : null })
        setLoading(false)
      }
      if (refreshQueued.current) {
        refreshQueued.current = false
        setNonce((n) => n + 1)
      }
    })
  }, [])

  useEffect(() => {
    load()
  }, [load, nonce])

  // 页头「刷新」带过来的信号：变化才重拉（挂载时 0 → 0 不重复请求）
  useEffect(() => {
    if (refreshKey !== lastRefreshKey.current) {
      lastRefreshKey.current = refreshKey
      setNonce((n) => n + 1)
    }
  }, [refreshKey])

  // 30s 轮询：useInterval 在页面不可见时不发；出错后停掉等手动刷新
  useInterval(load, error ? null : POOL_POLL_MS)

  return { data, error, loading, reload: () => setNonce((n) => n + 1) }
}

/* ================================================================ 面板 */

export function PoolPanel({ refreshKey = 0 }: { refreshKey?: number }) {
  const { data, error, loading, reload } = usePoolData(refreshKey)
  const [drawer, setDrawer] = useState<string | null>(null)

  if (loading && !data) {
    return (
      <Card aria-label="资源池" data-testid="pool-panel">
        <LoadingHeader />
        <CardBody className="flex flex-col gap-4">
          <p className="flex items-center gap-2 text-xs text-fg-3" role="status">
            <RefreshCw className="size-3.5 animate-spin" aria-hidden />
            加载资源池…
          </p>
        </CardBody>
      </Card>
    )
  }
  if (error) {
    return (
      <Card aria-label="资源池" data-testid="pool-panel">
        <CardHeader title="资源池" />
        <CardBody className="flex flex-wrap items-center gap-2 text-sm text-fg-2">
          <span role="alert">暂时无法读取资源池：{error.message}</span>
          <Button size="sm" variant="secondary" icon={<RefreshCw className="size-4" aria-hidden />} onClick={reload}>
            重试
          </Button>
        </CardBody>
      </Card>
    )
  }
  if (!data) return null

  const { pool, svcs } = data
  const sources = pool.sources
  const genetDown = !sources.genet.available
  const k8sDown = !sources.k8s.available
  const stale = sources.genet.stale || sources.k8s.stale
  const genetText = degradedText(sources.genet, 'genet')
  const k8sText = degradedText(sources.k8s, 'k8s')

  return (
    <Card aria-label="资源池" data-testid="pool-panel" className="overflow-hidden">
      {/* 卡头：标题 + 双源状态（色点+文字）+ stale 角标 / 重试 */}
      <CardHeader
        title="资源池"
        sub={
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1" data-testid="pool-sources">
            <SourceState name="Genet" state={sources.genet} which="genet" />
            <SourceState name="集群" state={sources.k8s} which="k8s" />
          </span>
        }
        actions={
          <>
            {pool.generated_at ? (
              <span
                className="text-xs tabular-nums text-fg-3"
                data-testid={stale ? 'pool-stale' : undefined}
                title={stale ? '页面显示的是上一次成功获取的数据，可能不是最新状态' : undefined}
              >
                {stale ? `上次获取 ${formatClock(pool.generated_at)}（不是最新）` : `更新于 ${formatClock(pool.generated_at)}`}
              </span>
            ) : null}
            {genetDown || k8sDown ? (
              <Button size="sm" variant="secondary" icon={<RefreshCw className="size-3.5" aria-hidden />} onClick={reload}>
                重试
              </Button>
            ) : null}
          </>
        }
      />

      <CardBody className="flex flex-col gap-0 p-0">
        {genetDown || k8sDown ? (
          <div className="px-5 pt-4 sm:px-6">
            <DegradedNotice sources={sources} genetText={genetText} k8sText={k8sText} />
          </div>
        ) : null}

        <NodePoolSection pool={pool} svcs={svcs} />
        <ServiceSection svcs={svcs} pool={pool} onOpen={setDrawer} />
      </CardBody>

      {drawer ? (
        <Suspense fallback={<LazyDrawerFallback label="加载服务详情…" />}>
          <ServiceDrawer
            name={drawer}
            onClose={() => setDrawer(null)}
            nodes={exclusivePoolNodes(pool.pool.nodes.items ?? [])}
            k8sAvailable={sources.k8s.available}
            onMutated={reload}
          />
        </Suspense>
      ) : null}
    </Card>
  )
}

function LoadingHeader() {
  return (
    <CardHeader
      title="资源池"
      sub={<span className="text-xs text-fg-3">正在读取 Genet 与集群观测…</span>}
    />
  )
}

/* ================================================================ 降级横幅 */

function DegradedNotice({
  sources,
  genetText,
  k8sText,
}: {
  sources: PoolStatus['sources']
  genetText: string
  k8sText: string
}) {
  const genetDown = !sources.genet.available
  const k8sDown = !sources.k8s.available
  if (!genetDown && !k8sDown) return null
  const bothDown = genetDown && k8sDown
  return (
    <Banner
      tone={bothDown ? 'err' : 'warn'}
      role="status"
      data-testid="pool-degraded"
      title={bothDown ? '观测暂不可用' : genetDown ? 'Genet 暂不可用' : '集群数据暂不可用'}
    >
      {bothDown
        ? `${genetText}；${k8sText}。未知值不代表 0。`
        : genetDown
          ? `${genetText}。服务清单暂无法确认；集群数据仍可用。`
          : `${k8sText}。节点与资源占用暂无法确认；Genet 服务清单仍可用。`}
    </Banner>
  )
}

/* ================================================================ 双源状态 */

/** 双源状态 = 色点 + 文字（源可用性是状态，不是徽章；长文本进胶囊会变成一行大色块） */
function SourceState({ name, state, which }: { name: string; state: ObserveSourceState; which: 'genet' | 'k8s' }) {
  const ok = state.available
  const detailTitle = state.detail ? ` · 诊断代码：${state.detail}` : ''
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-fg-2" title={ok ? undefined : `${degradedText(state, which)}${detailTitle}`}>
      <span className={cn('size-1.5 shrink-0 rounded-full', ok ? 'bg-success' : 'bg-warn')} aria-hidden />
      {name}
      {ok ? '正常' : '不可用'}
    </span>
  )
}
