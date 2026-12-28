import { useMemo, useState } from 'react'
import { ChevronRight, Download, SkipForward } from 'lucide-react'
import { api } from '@/api'
import { toApiError } from '@/api/client'
import type { ApiErrorBody, RunnerExecution, TaskDetail, TaskEvent } from '@/api/types'
import { EventTimeline, type ConnectionState } from '@/components/app/EventTimeline'
import { RunnerFilesPanel, uniqueRunnerArtifacts } from '@/components/app/RunnerFilesPanel'
import { DeployWaitCard, useWaitUpdatedAt } from '@/components/app/DeployWaitCard'
import { RunnerInfoPanel } from '@/components/app/RunnerInfoPanel'
import { RUNNER_ROLE_LABEL } from '@/lib/roles'
import { RunnerLogPanel } from '@/components/app/RunnerLogPanel'
import { RunnerResultPanel } from '@/components/app/RunnerResultPanel'
import { RunnerStatusBadge } from '@/components/app/StatusBadge'
import { Button } from '@/components/ui/button'
import { Card, CardBody } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { EmptyState, ErrorState, LoadingBlock } from '@/components/ui/states'
import { Tabs, tabPanelProps } from '@/components/ui/tabs'
import { useAsync } from '@/hooks/useAsync'
import { useInterval } from '@/hooks/useInterval'
import { describeDeployWait } from '@/lib/deploy-wait'
import { isTerminalTask, runnerStatusMeta } from '@/lib/status'
import { errorCopy } from '@/lib/error-copy'
import { cn, formatDuration } from '@/lib/utils'

export type WorkspaceView = 'result' | 'logs' | 'files' | 'info'

function runnerDuration(runner: RunnerExecution): string {
  if (!runner.started_at) return '—'
  const start = new Date(runner.started_at).getTime()
  const end = runner.finished_at ? new Date(runner.finished_at).getTime() : Date.now()
  return formatDuration(Math.max(0, Math.round((end - start) / 1000)))
}

/**
 * 结论句拼接：先把每段按句子结束符拆成短句，再用 `；` 连接、最后补一个 `。`。
 * `errorCopy` 的 explain / next 本身可能带句号（以后也可能带分号），直接 join('；') 会出现「。；」。
 */
function joinClauses(parts: Array<string | null | undefined>): string {
  const clauses = parts
    .flatMap((part) => (part ?? '').split(/[。；;]+/))
    .map((part) => part.trim())
    .filter(Boolean)
  return clauses.length > 0 ? `${clauses.join('；')}。` : ''
}

/** 失败步骤的面向用户名称：不用 precheck / runner 等内部叫法。 */
function failedStageName(runner: RunnerExecution): string {
  if (runner.role === 'pre_check') return '服务就绪检查'
  if (runner.role === 'deploy') return '服务部署'
  if (runner.role === 'clean') return '服务清理'
  if (runner.role === 'test') return `测试步骤「${runner.name}」`
  return runner.name
}

/** 失败 message 只有是可读中文才进主文案；英文/错误原文留给折叠诊断。 */
function humanMessage(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed && /[\u3400-\u9fff]/.test(trimmed) ? trimmed : null
}

function summaryOf(task: TaskDetail, failed: RunnerExecution | null, active: RunnerExecution | null) {
  const counts = task.runner_counts
  if (!isTerminalTask(task.status)) {
    return {
      tone: 'info' as const,
      title: active ? `正在执行步骤「${active.name}」` : '任务等待调度',
      description: active ? '已定位正在运行的步骤，并显示它的最新日志。' : '步骤开始后会自动显示日志。',
    }
  }
  if (task.status === 'succeeded' && !failed) {
    const resultCount = task.runners.filter((runner) => runner.result_ref).length
    return {
      tone: 'ok' as const,
      title: `${counts?.total ?? task.runners.length} 个步骤已完成`,
      description: resultCount > 0 ? `${resultCount} 个步骤生成了结果，已为你打开主结果。` : '所有步骤均已完成。',
    }
  }
  if (task.status === 'canceled') return { tone: 'muted' as const, title: '任务已取消，结果不完整', description: '已生成的结果和日志仍然保留，可修改配置后重新提交。' }
  const failure = task.error ?? failed?.error ?? null
  // clean 失败不回溯 Task 终态（成功任务也可能带一个失败的清理步骤）：结论必须把这件事说出来。
  if (failed?.role === 'clean') {
    return {
      tone: 'err' as const,
      title: '服务清理失败，部署资源可能仍有残留',
      description: joinClauses([
        humanMessage(failure?.message) ?? '清理步骤没有成功完成，部署资源可能没有全部释放',
        counts?.skipped ? `后续 ${counts.skipped} 个步骤未运行` : null,
        '测试结果和日志仍然保留；可重新提交任务，或联系平台管理员继续清理',
      ]),
    }
  }
  const copy = errorCopy(failure?.code ?? 'RUNNER_NONZERO_EXIT', { detail: (failure?.detail as Record<string, unknown> | undefined) ?? null })
  return {
    tone: 'err' as const,
    title: failed ? `${failedStageName(failed)}失败` : copy.stage,
    description: joinClauses([
      copy.explain,
      counts?.skipped ? `后续 ${counts.skipped} 个步骤未运行` : null,
      copy.next,
      '修改配置后可以重新提交，原任务记录保留',
    ]),
  }
}

function stepSegmentClass(status: string): string {
  if (status === 'succeeded') return 'bg-success'
  if (status === 'failed') return 'bg-danger'
  if (status === 'running' || status === 'preparing') return 'bg-primary motion-safe:progress-shimmer'
  if (status === 'skipped' || status === 'canceled') return 'bg-fg-4/70'
  return 'bg-surface-3'
}

export function TaskWorkspace({
  task,
  selectedSeq,
  view,
  onSelectRunner,
  onSelectView,
  onResubmit,
  resubmitBlocked,
  onSkip,
  skipBlocked,
  events,
  eventConnection,
  version,
}: {
  task: TaskDetail
  selectedSeq: number | null
  view: WorkspaceView
  onSelectRunner: (seq: number) => void
  onSelectView: (view: WorkspaceView) => void
  onResubmit: () => void
  resubmitBlocked: string | null
  onSkip: (runner: RunnerExecution) => void
  skipBlocked: string | null
  events: TaskEvent[]
  eventConnection: ConnectionState
  version: number
}) {
  const [query, setQuery] = useState('')
  const [downloadError, setDownloadError] = useState<ApiErrorBody | null>(null)
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null)
  const runner = task.runners.find((item) => item.seq === selectedSeq) ?? null
  const failed = task.runners.find((item) => item.status === 'failed') ?? null
  const active = task.runners.find((item) => item.status === 'running' || item.status === 'preparing') ?? null
  const summary = summaryOf(task, failed, active)
  const terminal = isTerminalTask(task.status)
  const deployRunner = task.runners.find((item) => item.role === 'deploy') ?? null
  const deployStillRunning = deployRunner != null && !['succeeded', 'failed', 'skipped', 'canceled'].includes(deployRunner.status)
  /** #373：任务还在等待部署时，顶层结论也给出统一等待阶段（队列水位 / Pod 调度 / 启动进度）。 */
  const deploySnapshot = useAsync(
    () => (!terminal && deployStillRunning ? api.getTaskDeploy(task.id) : Promise.resolve(null)),
    [task.id, version, terminal, deployStillRunning],
  )
  useInterval(() => void deploySnapshot.reload(), !terminal && deployStillRunning ? 5000 : null)
  const deployDoc = deploySnapshot.data?.deploy ?? task.deploy ?? null
  const deployPods = deploySnapshot.data?.pods ?? []
  const deployWait = !terminal && deployStillRunning
    ? describeDeployWait(deployDoc, deployPods, deployDoc?.waited_seconds ?? null)
    : null
  const deployWaitUpdatedAt = useWaitUpdatedAt(deploySnapshot.data)
  const waitIsCurrent = deployWait != null && (!active || active.role === 'deploy')
  const verdict = waitIsCurrent && deployWait
    ? { tone: deployWait.tone, title: deployWait.title, description: deployWait.description }
    : summary
  const verdictBorder = waitIsCurrent && deployWait
    ? deployWait.status === 'blocked'
      ? 'border-l-danger'
      : deployWait.status === 'waiting'
        ? 'border-l-warn'
        : deployWait.status === 'starting'
          ? 'border-l-primary'
          : 'border-l-success'
    : verdict.tone === 'err'
      ? 'border-l-danger'
      : verdict.tone === 'ok'
        ? 'border-l-success'
        : verdict.tone === 'info'
          ? 'border-l-primary'
          : 'border-l-fg-3'
  const artifacts = useAsync(
    () => runner ? api.listRunnerArtifacts(task.id, runner.seq) : Promise.resolve({ items: [] }),
    [task.id, runner?.seq, version],
  )
  const files = useMemo(() => uniqueRunnerArtifacts(artifacts.data?.items ?? [], runner?.seq ?? 0), [artifacts.data, runner?.seq])

  const downloadBundle = async () => {
    setDownloadError(null)
    setDownloadNotice(null)
    try {
      const blob = await api.downloadBundle(task.id)
      const href = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = href
      anchor.download = `${task.id}.zip`
      anchor.click()
      URL.revokeObjectURL(href)
      setDownloadNotice(`${task.id}.zip 已开始下载`)
    } catch (error) {
      setDownloadError(toApiError(error))
    }
  }

  const groups = [
    { label: '测试与检查', items: task.runners.filter((item) => item.role === 'test' || item.role === 'pre_check') },
    { label: '服务部署与清理', items: task.runners.filter((item) => item.role === 'deploy' || item.role === 'clean') },
  ]
  const canSkip = runner && !terminal && runner.role !== 'clean' && !['succeeded', 'failed', 'skipped', 'canceled'].includes(runner.status)

  return (
    <>
      <Card data-testid="task-result-verdict" className={waitIsCurrent && deployWait ? undefined : cn('border-l-[3px]', verdictBorder)}>
        <CardBody className="flex flex-wrap items-center gap-4">
          <div className="min-w-0 flex-1 basis-80">
            {waitIsCurrent && deployWait ? (
              <DeployWaitCard
                wait={deployWait}
                variant="compact"
                updatedAt={deployWaitUpdatedAt}
                polling={!terminal && deployStillRunning}
                showPodList
                testId="task-deploy-wait"
                diagnosticsTestId="task-deploy-diagnostics"
                headingLevel={2}
              />
            ) : (
              <>
                <h2 className="text-base font-semibold">{verdict.title}</h2>
                <p className="mt-1 text-xs text-fg-2">{verdict.description}</p>
              </>
            )}
            <p className="mt-2 text-xs tabular-nums text-fg-3">
              已结束 {(task.runner_counts?.succeeded ?? 0) + (task.runner_counts?.failed ?? 0) + (task.runner_counts?.skipped ?? 0) + (task.runner_counts?.canceled ?? 0)} / {task.runner_counts?.total ?? task.runners.length}
              {' · '}成功 {task.runner_counts?.succeeded ?? 0}
              {(task.runner_counts?.failed ?? 0) > 0 ? ` · 失败 ${task.runner_counts?.failed}` : ''}
              {(task.runner_counts?.skipped ?? 0) > 0 ? ` · 跳过 ${task.runner_counts?.skipped}` : ''}
              {(task.runner_counts?.canceled ?? 0) > 0 ? ` · 取消 ${task.runner_counts?.canceled}` : ''}
            </p>
            {task.runners.length > 0 && !(waitIsCurrent && deployWait) ? (
              <div
                data-testid="task-step-progress"
                role="group"
                aria-label="步骤执行进度"
                className="mt-1.5 flex max-w-xl items-center gap-1"
              >
                {task.runners.map((item) => {
                  const statusLabel = runnerStatusMeta(item.status).label
                  const current = item.seq === selectedSeq
                  return (
                    <button
                      key={item.seq}
                      type="button"
                      onClick={() => onSelectRunner(item.seq)}
                      title={`${item.name} · ${statusLabel} · ${runnerDuration(item)}`}
                      aria-label={`切换到步骤 ${item.name}（${statusLabel}）`}
                      className="group flex h-8 min-w-0 flex-1 items-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-surface"
                    >
                      <span
                        aria-hidden
                        className={cn(
                          'block h-2 w-full rounded-full transition-[opacity,box-shadow] duration-150 group-hover:opacity-90',
                          stepSegmentClass(item.status),
                          current && 'ring-2 ring-ring/65 ring-offset-1 ring-offset-surface',
                        )}
                      />
                    </button>
                  )
                })}
              </div>
            ) : null}
            {(task.error ?? failed?.error) ? (
              <details className="mt-2">
                <summary className="flex min-h-8 w-fit cursor-pointer items-center text-xs text-fg-3 hover:text-fg-2">查看诊断信息</summary>
                <p className="mt-1 break-all font-mono text-xs text-fg-3">{(task.error ?? failed?.error)?.code} · {(task.error ?? failed?.error)?.message}</p>
              </details>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" data-testid="download-bundle" icon={<Download className="size-3.5" aria-hidden />} onClick={() => void downloadBundle()}>打包下载</Button>
            {terminal ? <Button variant="secondary" data-testid="retry-task" disabled={Boolean(resubmitBlocked)} title={resubmitBlocked ?? '填入原配置，修改后可重新提交'} onClick={onResubmit}>修改并重新提交</Button> : null}
            {/* 禁用时 title 读不到：把原因显示出来 */}
            {terminal && resubmitBlocked ? <span className="self-center text-2xs text-fg-3">{resubmitBlocked}</span> : null}
          </div>
        </CardBody>
      </Card>
      {downloadError ? <ErrorState error={downloadError} compact /> : null}
      {downloadNotice ? <p role="status" className="text-xs text-fg-3">{downloadNotice}</p> : null}

      <section data-argus-glass="card" className="grid min-w-0 overflow-hidden rounded-xl border border-line bg-surface shadow-xs lg:grid-cols-[240px_minmax(0,1fr)]" data-testid="task-result-panel">
        <aside className="min-w-0 border-b border-line-soft bg-surface-2/40 p-3 lg:border-b-0 lg:border-r">
          <div className="flex items-center justify-between px-2 pb-3"><h2 className="text-sm font-semibold">步骤</h2><span className="text-xs text-fg-3">{task.runners.length} 个</span></div>
          <Input aria-label="筛选步骤" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="筛选名称或状态" className="mb-3 bg-surface" />
          <div className="flex gap-2 overflow-x-auto lg:flex-col lg:gap-4 lg:overflow-visible">
            {groups.map((group) => {
              const visible = group.items.filter((item) => `${item.name} ${item.status}`.toLowerCase().includes(query.trim().toLowerCase()))
              if (visible.length === 0) return null
              return (
                <div key={group.label} className="flex gap-2 lg:flex-col lg:gap-1">
                  <h3 className="hidden px-2 pb-1 text-xs font-medium text-fg-3 lg:block">{group.label}</h3>
                  {visible.map((item) => (
                    <button
                      key={item.seq} type="button" data-chain-node data-testid={`runner-nav-${item.seq}`}
                      aria-current={item.seq === selectedSeq ? 'true' : undefined}
                      onClick={() => onSelectRunner(item.seq)}
                      className={cn(
                        'w-52 shrink-0 rounded-md border-l-2 px-3 py-2.5 text-left transition-colors lg:w-full',
                        item.seq === selectedSeq ? 'border-primary bg-primary-weak' : 'border-transparent hover:bg-surface-2',
                      )}
                    >
                      <span className="flex items-center gap-2"><RunnerStatusBadge status={item.status} /><span className="truncate text-xs font-medium">{item.name}</span></span>
                      <span className="mt-1 block truncate pl-1 text-2xs text-fg-3">{RUNNER_ROLE_LABEL[item.role]} · {runnerDuration(item)}{item.result_ref ? ' · 有结果' : ''}</span>
                    </button>
                  ))}
                </div>
              )
            })}
          </div>
        </aside>

        <div className="min-w-0">
          {runner ? (
            <>
              <div className="px-5 pt-4">
                <div className="flex flex-wrap items-center gap-2">
                  <RunnerStatusBadge status={runner.status} />
                  <h2 className="text-base font-semibold">{runner.name}</h2>
                  {canSkip ? <Button size="sm" variant="secondary" icon={<SkipForward className="size-3.5" aria-hidden />} data-testid="skip-runner" disabled={Boolean(skipBlocked)} title={skipBlocked ?? '跳过当前步骤'} onClick={() => onSkip(runner)}>跳过</Button> : null}
                  {canSkip && skipBlocked ? <span className="text-2xs text-fg-3">{skipBlocked}</span> : null}
                </div>
                <p className="mt-1 text-xs text-fg-3">{RUNNER_ROLE_LABEL[runner.role]} · <span className="font-mono">{runner.runner_name}@{runner.runner_version}</span> · {runnerDuration(runner)}</p>
              </div>
              <Tabs<WorkspaceView>
                ariaLabel="当前步骤工作视图" idBase="runner-workspace" value={view} onChange={onSelectView}
                items={[
                  { value: 'result', label: '结果' }, { value: 'logs', label: '日志' },
                  { value: 'files', label: '文件', count: files.length }, { value: 'info', label: '执行信息' },
                ]}
                className="mt-3 gap-3 px-3"
              />
              <section {...tabPanelProps('runner-workspace', view)} className="min-w-0 p-5" data-testid="runner-workspace-panel">
                {artifacts.error ? <ErrorState error={artifacts.error} onRetry={artifacts.reload} compact /> : null}
                {artifacts.loading && !artifacts.data && view !== 'logs' && view !== 'info' ? <LoadingBlock label="加载当前步骤…" /> : null}
                {(!artifacts.loading || artifacts.data) && view === 'result' ? <RunnerResultPanel task={task} runner={runner} artifacts={artifacts.data?.items ?? []} version={version} onViewLogs={() => onSelectView('logs')} /> : null}
                {view === 'logs' ? <RunnerLogPanel task={task} runner={runner} live={!terminal} /> : null}
                {(!artifacts.loading || artifacts.data) && view === 'files' ? <RunnerFilesPanel taskId={task.id} runner={runner} artifacts={artifacts.data?.items ?? []} /> : null}
                {view === 'info' ? <RunnerInfoPanel task={task} runner={runner} /> : null}
              </section>
            </>
          ) : <EmptyState title="没有可显示的步骤" />}
        </div>
      </section>

      <details data-argus-glass="card" className="group rounded-xl border border-line bg-surface px-5 py-4 shadow-xs" data-testid="task-events-panel">
        {/* summary 的可点高度：≥32px（ui-audit 的可点元素下限），文字基线仍与标题一致 */}
        <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 text-sm font-medium [&::-webkit-details-marker]:hidden">
          <ChevronRight className="size-4 shrink-0 text-fg-3 transition-transform group-open:rotate-90" aria-hidden />
          <span>执行事件</span>
          <span className="text-xs font-normal tabular-nums text-fg-3">{events.length} 条</span>
          <span className="ml-auto text-xs font-medium text-primary-text group-open:hidden">展开</span>
          <span className="ml-auto hidden text-xs font-normal text-fg-3 group-open:inline">收起</span>
        </summary>
        <div className="mt-4"><EventTimeline events={events} connection={eventConnection} ended={terminal} runnerName={(seq) => task.runners.find((item) => item.seq === seq)?.name} /></div>
      </details>
    </>
  )
}
