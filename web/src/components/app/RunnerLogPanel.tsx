import { useCallback, useMemo, useState } from 'react'
import { api } from '@/api'
import { toApiError } from '@/api/client'
import type { DeployPod, RunnerExecution, TaskDetail } from '@/api/types'
import { DeployLogsPanel } from '@/components/app/DeployLogsPanel'
import { LogViewer, isLogNotReady } from '@/components/app/LogViewer'
import { RunnerProgressCard } from '@/components/app/RunnerProgressCard'
import { Segmented } from '@/components/ui/segmented'
import { useToast } from '@/components/ui/toast'
import { useInterval } from '@/hooks/useInterval'
import { useLogTail } from '@/hooks/useLogTail'
import { useRunnerProgress } from '@/hooks/useRunnerProgress'
import { useAsync } from '@/hooks/useAsync'
import { formatBytes, saveBlob } from '@/lib/download'
import { podPendingEvents, podPendingLines } from '@/lib/runner-pod'
import { fileViewerUrl } from '@/lib/file-viewer'

/** 运行中刷新部署 Pod 清单的周期：Pod 会从无到有、从少到多，清单不能只在打开页签时加载一次。 */
export const DEPLOY_PODS_POLL_INTERVAL_MS = 5_000

export function RunnerLogPanel({ task, runner, live }: { task: TaskDetail; runner: RunnerExecution; live: boolean }) {
  const toast = useToast()
  const [source, setSource] = useState<'runner' | 'pods'>('runner')
  const [downloading, setDownloading] = useState(false)
  const isDeploy = runner.role === 'deploy'
  const runnerLive = live && (runner.status === 'running' || runner.status === 'preparing')
  const progress = useRunnerProgress({ taskId: task.id, seq: runner.seq, live: runnerLive })
  const logs = useLogTail({
    streamKey: `${task.id}:${runner.seq}`,
    live: runnerLive && (!isDeploy || source === 'runner'),
    load: (offset) => api.getRunnerLogs(task.id, runner.seq, { offset }),
    loadTail: (tail_bytes) => api.getRunnerLogs(task.id, runner.seq, { tail_bytes }),
    loadRange: (offset, limit) => api.getRunnerLogs(task.id, runner.seq, { offset, limit }),
  })
  const notReady = isLogNotReady(logs.error)
  const pod = useAsync(
    () => notReady ? api.getRunnerPod(task.id, runner.seq) : Promise.resolve(null),
    [task.id, runner.seq, notReady],
  )
  const pendingInfo = useMemo(() => podPendingLines(pod.data), [pod.data])
  // Runner 日志页也要显示任务级调度队列状态，所以两种日志来源都取部署快照（运行中轮询）。
  const shouldLoadDeploy = isDeploy && (live || source === 'pods')
  const deploy = useAsync(
    () => shouldLoadDeploy ? api.getTaskDeploy(task.id) : Promise.resolve(null),
    [task.id, runner.seq, source, isDeploy, live],
  )
  // 服务在 clean 之前一直在变（Pod 起来、扩缩、重启），而 DeployLogsPanel 只在 pods 非空时才发
  // 日志请求：打开页签时部署还在排队的话，清单不刷新就永远停在"排队中"。运行中（含取消中）
  // 按固定节奏重取，Pod 出现后下方的首屏 effect 会自动接上；Task 结束后不再轮询。
  const pollingDeploy = live && isDeploy
  useInterval(() => void deploy.reload(), pollingDeploy ? DEPLOY_PODS_POLL_INTERVAL_MS : null)
  const logPath = runner.log_ref ?? ''
  const downloadRunnerLog = useCallback(async () => {
    if (!logPath || downloading) return
    setDownloading(true)
    try {
      const blob = await api.downloadFile(task.id, logPath)
      const fileName = logPath.split('/').pop() || `${runner.name}.stdout.log`
      saveBlob(blob, fileName)
      toast({ title: `已开始下载（${formatBytes(blob.size)}）`, tone: 'ok' })
    } catch (e) {
      toast({ title: '下载失败', description: toApiError(e).message, tone: 'err' })
    } finally {
      setDownloading(false)
    }
  }, [downloading, logPath, runner.name, task.id, toast])
  const deployDoc = deploy.data?.deploy ?? task.deploy ?? null
  const deployPods = (deploy.data?.pods ?? []) as DeployPod[]
  return (
    <div className="flex flex-col gap-3">
      {isDeploy ? (
        <Segmented
          ariaLabel="部署日志来源"
          testId="deploy-log-source"
          value={source}
          onChange={setSource}
          options={[{ value: 'runner', label: 'Runner 日志' }, { value: 'pods', label: '服务 Pod 日志' }]}
        />
      ) : null}
      {progress ? <RunnerProgressCard progress={progress} /> : null}
      {!isDeploy || source === 'runner' ? (
        <LogViewer
          text={logs.text}
          loading={logs.loading}
          error={logs.error}
          coverage={logs.coverage}
          live={runnerLive}
          ended={!runnerLive}
          /* Task 还在跑、只是这个 Runner 结束了：别说「Task 已结束」（页头徽标还写着执行中） */
          endedLabel={live ? '该 Runner 已结束，日志不再更新' : undefined}
          lastUpdatedAt={logs.lastUpdatedAt}
          appended={logs.appended}
          truncated={logs.truncated}
          totalSize={logs.totalSize}
          windowStart={logs.windowStart}
          canLoadEarlier={logs.canLoadEarlier}
          loadingEarlier={logs.loadingEarlier}
          onLoadEarlier={() => void logs.loadEarlier()}
          onDownload={logPath ? () => void downloadRunnerLog() : undefined}
          downloading={downloading}
          onRetry={logs.reload}
          source={{ label: 'stdout.log', href: logPath ? fileViewerUrl(task.id, { path: logPath, seq: runner.seq }, window.location.search) : undefined, testId: 'runner-log-link' }}
          expandTitle={`${runner.name} · 日志`}
          pending={notReady ? { ...(pendingInfo ?? { title: '等待 Pod 就绪，暂无日志' }), events: podPendingEvents(pod.data) } : null}
          testIdPrefix="runner-log"
        />
      ) : deploy.error ? (
        <p role="alert" className="text-xs text-danger-text">{deploy.error.code}：{deploy.error.message}</p>
      ) : (
        <DeployLogsPanel
          taskId={task.id}
          deployState={task.deploy?.phase ?? null}
          pods={deployPods}
          deploy={deployDoc}
          podsMessage={deploy.data?.pods_message ?? null}
          live={live}
        />
      )}
    </div>
  )
}
