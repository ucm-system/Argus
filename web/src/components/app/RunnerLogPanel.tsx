import { useMemo, useState } from 'react'
import { api } from '@/api'
import type { DeployPod, RunnerExecution, TaskDetail } from '@/api/types'
import { DeployLogsPanel } from '@/components/app/DeployLogsPanel'
import { DeployWaitCard, useWaitUpdatedAt } from '@/components/app/DeployWaitCard'
import { LogViewer, isLogNotReady } from '@/components/app/LogViewer'
import { Segmented } from '@/components/ui/segmented'
import { useInterval } from '@/hooks/useInterval'
import { useLogTail } from '@/hooks/useLogTail'
import { useAsync } from '@/hooks/useAsync'
import { describeDeployWait } from '@/lib/deploy-wait'
import { podPendingEvents, podPendingLines } from '@/lib/runner-pod'
import { fileViewerUrl } from '@/lib/file-viewer'

/** 运行中刷新部署 Pod 清单的周期：Pod 会从无到有、从少到多，清单不能只在打开页签时加载一次。 */
export const DEPLOY_PODS_POLL_INTERVAL_MS = 5_000

export function RunnerLogPanel({ task, runner, live }: { task: TaskDetail; runner: RunnerExecution; live: boolean }) {
  const [source, setSource] = useState<'runner' | 'pods'>('runner')
  const isDeploy = runner.role === 'deploy'
  const runnerLive = live && (runner.status === 'running' || runner.status === 'preparing')
  const logs = useLogTail({
    streamKey: `${task.id}:${runner.seq}`,
    live: runnerLive && (!isDeploy || source === 'runner'),
    load: (offset) => api.getRunnerLogs(task.id, runner.seq, { offset }),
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
  const deployDoc = deploy.data?.deploy ?? task.deploy ?? null
  const deployPods = (deploy.data?.pods ?? []) as DeployPod[]
  /** #373：Runner 日志页与 Pod 日志页共用同一套等待阶段（队列水位 / 未调度 / 启动中 / 就绪）。 */
  const wait = useMemo(
    () => (isDeploy ? describeDeployWait(deployDoc, deployPods) : null),
    [isDeploy, deployDoc, deployPods],
  )
  const waitUpdatedAt = useWaitUpdatedAt(deploy.data)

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
      {isDeploy && live && wait && (source === 'runner' || wait.pods.length > 0) ? (
        <DeployWaitCard
          wait={wait}
          variant="compact"
          updatedAt={waitUpdatedAt}
          polling={live}
          showPods={false}
          testId="deploy-log-wait-banner"
        />
      ) : null}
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
