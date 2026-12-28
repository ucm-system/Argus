import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ChevronDown, ChevronRight, Search } from 'lucide-react'
import { api } from '@/api'
import type { Runner, RunnerRole } from '@/api/types'
import { RunnerDrawer } from '@/components/app/RunnerDrawer'
import { PageHeader } from '@/components/app/PageHeader'
import { RUNNER_FAILURE_LABEL, RUNNER_ROLE_LABEL } from '@/lib/roles'
import { Badge, Tag } from '@/components/ui/badge'
import { Card } from '@/components/ui/card'
import { Segmented } from '@/components/ui/segmented'
import { TableSkeleton } from '@/components/ui/skeleton'
import { Input } from '@/components/ui/input'
import { EmptyState, ErrorState } from '@/components/ui/states'
import { Table, TBody, TD, TH, THead, TR, TableWrap } from '@/components/ui/table'
import { useAsync } from '@/hooks/useAsync'
import { cn } from '@/lib/utils'

/** 版本比较：`0.10.0 > 0.9.0`（按数字段比，别用字符串排序） */
function compareVersion(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((part) => Number.parseInt(part, 10))
  const pb = b.split(/[.-]/).map((part) => Number.parseInt(part, 10))
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = Number.isNaN(pa[i]) ? 0 : (pa[i] ?? 0)
    const y = Number.isNaN(pb[i]) ? 0 : (pb[i] ?? 0)
    if (x !== y) return y - x // 大的在前
  }
  return 0
}

/**
 * 角色是元信息（不是状态）：用弱底 Tag + 一颗语义色点，而不是状态徽章。
 * 颜色只承担扫读锚点：deploy=蓝（服务来源）、clean=琥珀（自动注入）、pre_check=深蓝、test=中性。
 */
const ROLE_DOT: Record<RunnerRole, string> = {
  deploy: 'bg-primary',
  clean: 'bg-warn',
  pre_check: 'bg-primary',
  test: 'bg-fg-4',
}

const ROLE_FILTERS: Array<{ value: 'all' | RunnerRole; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'test', label: '测试' },
  { value: 'deploy', label: '部署' },
  { value: 'clean', label: '清理' },
  { value: 'pre_check', label: '就绪检查' },
]

interface RunnerGroup {
  name: string
  /** 目录里的当前版本（后端默认只回最新；`latest` 缺省时按版本号取最大） */
  latest: Runner
  /** 历史版本（`?include_retired=true` 才会带回来） */
  older: Runner[]
}

/**
 * Runner 目录：**按 name 聚合**，一行一个 name；deploy / clean 与 test/pre_check 在同一个列表里
 * （v2：deploy 也是 runner，D-70/D-75 —— 角色徽章区分，role 筛选器过滤）。
 *
 * 票 #60 / D-60：`GET /runners` 会同时回 `aisbench-sla@0.1.0` 与 `@0.2.0`，并列展示时用户以为重复。
 * 主行只显示最新版本，历史版本收进「另有 N 个历史版本」——展开才看得到，并标 `已退役`。
 *
 * 历史 Task 的报告/详情里显示的 `name@version` **不改**：那是当时跑的版本，是对的。
 */
export function RunnersPage() {
  /**
   * 抽屉状态进 URL（C1）：打开写 `?open=<name>`，关闭删掉。
   * 直接访问 `/runners?open=aisbench-acc` 也会打开 —— 分享/刷新可复现。
   */
  const [params, setParams] = useSearchParams()
  const openName = params.get('open')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [roleFilter, setRoleFilter] = useState<'all' | RunnerRole>('all')
  const [query, setQuery] = useState('')

  const setOpenName = (name: string | null) => {
    const next = new URLSearchParams(params)
    if (name) next.set('open', name)
    else next.delete('open')
    setParams(next, { replace: true })
  }

  const runners = useAsync(() => api.listRunners({ include_retired: true }), [])
  const list: Runner[] = runners.data ?? []

  const allGroups = useMemo<RunnerGroup[]>(() => {
    const byName = new Map<string, Runner[]>()
    for (const runner of list) {
      byName.set(runner.name, [...(byName.get(runner.name) ?? []), runner])
    }
    const all = [...byName.entries()]
      .map(([name, versions]) => {
        const sorted = [...versions].sort((a, b) => compareVersion(a.version, b.version))
        const latest = sorted.find((item) => item.latest) ?? sorted.find((item) => !item.retired) ?? sorted[0]!
        return {
          name,
          latest,
          older: sorted.filter((item) => item.version !== latest.version),
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
    return all
  }, [list])
  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return allGroups.filter((group) =>
      (roleFilter === 'all' || group.latest.role === roleFilter) &&
      (!needle || `${group.name} ${group.latest.display_name}`.toLowerCase().includes(needle)),
    )
  }, [allGroups, roleFilter, query])
  const retiredCount = allGroups.filter((group) => group.latest.retired).length
  const availableCount = allGroups.length - retiredCount
  const filtered = roleFilter !== 'all' || query.trim() !== ''

  return (
    <>
      <PageHeader
        title="Runner 目录"
        meta={
          <div className="flex flex-wrap items-center gap-2">
            <span
              data-testid="runner-available-count"
              className="inline-flex h-7 items-center gap-2 rounded-full border border-line bg-surface px-2.5 text-2xs text-fg-2 shadow-xs"
            >
              <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden />
              <span className="tabular-nums">{filtered ? `${groups.length} 个匹配` : `${availableCount} 个可用`}</span>
            </span>
            {filtered ? (
              <span className="text-2xs tabular-nums text-fg-3">共 {availableCount} 个可用</span>
            ) : null}
            {retiredCount > 0 ? (
              <span className="text-2xs tabular-nums text-fg-3">{retiredCount} 个已退役</span>
            ) : null}
          </div>
        }
      />
      <Card>
        <div className="flex flex-col gap-2.5 border-b border-line-soft px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:px-5">
          <div className="relative w-full min-w-0 sm:w-60">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3"
              aria-hidden
            />
            <Input
              aria-label="搜索 Runner"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索名称或说明"
              className="h-9 w-full pl-8"
            />
          </div>
          <Segmented<'all' | RunnerRole>
            ariaLabel="按角色筛选"
            testId="runner-role-filter"
            value={roleFilter}
            onChange={setRoleFilter}
            options={ROLE_FILTERS}
          />
          <span className="ml-auto hidden text-2xs text-fg-3 md:inline">按名称排序</span>
        </div>
        {/* 刷新失败：保留已有列表，只加一条错误条（`useAsync` 出错不再清空 data） */}
        {runners.error ? (
          <div className="p-4">
            <ErrorState error={runners.error} onRetry={runners.reload} />
          </div>
        ) : null}
        {runners.loading && list.length === 0 ? (
          <TableSkeleton rows={4} cols={8} />
        ) : groups.length === 0 ? (
          /* 首次加载失败（完全没有数据）时上面已经有错误条，别再谎报「目录里还没有 Runner」；
             已有数据时刷新失败仍显示空态 */
          runners.error && !runners.data ? null : (
          <EmptyState
            illustration={query || roleFilter !== 'all' ? 'search' : 'ready'}
            title={query ? `没有匹配「${query}」的 Runner` : roleFilter === 'all' ? '目录里还没有 Runner' : `没有${RUNNER_ROLE_LABEL[roleFilter]}角色的 Runner`}
            description={
              roleFilter === 'all'
                ? '把 Runner 文件放进 runners/<name>/，重启平台后自动发现。'
                : '换一个角色看看；deploy / clean 仅平台内置。'
            }
          />
          )
        ) : (
          <TableWrap>
            <Table className="min-w-[56rem]">
              <THead>
                <TR className="hover:bg-transparent">
                  <TH>Runner</TH>
                  <TH>版本</TH>
                  <TH>角色</TH>
                  <TH>失败后</TH>
                  <TH>输入</TH>
                  <TH>独占服务</TH>
                  <TH>参数</TH>
                  <TH className="w-8">
                    <span className="sr-only">打开</span>
                  </TH>
                </TR>
              </THead>
              <TBody>
                {groups.map((group) => {
                  const runner = group.latest
                  const isOpen = Boolean(expanded[group.name])
                  return [
                    /* 整行可点（鼠标）+ 名称格是键盘 / 读屏入口（accessible name 带「详情」） */
                    <TR
                      key={`${group.name}-latest`}
                      className="cursor-pointer"
                      onClick={(event) => {
                        const target = event.target as HTMLElement | null
                        if (target?.closest('button, a, input, label')) return
                        setOpenName(group.name)
                      }}
                    >
                      <TD className="min-w-[14rem]">
                        <button
                          type="button"
                          onClick={() => setOpenName(group.name)}
                          aria-label={`查看 ${runner.display_name || group.name} 详情`}
                          title={`查看 ${runner.display_name || group.name} 的参数与详情`}
                          className="group block max-w-[18rem] rounded-md text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                        >
                          <span className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-medium leading-5 text-fg group-hover:text-primary-text group-hover:underline">
                              {runner.display_name || group.name}
                            </span>
                            {runner.retired ? <Badge tone="warn">已退役</Badge> : null}
                          </span>
                          <span className="block truncate font-mono text-2xs font-normal leading-4 text-fg-3">
                            {group.name}
                          </span>
                        </button>
                      </TD>
                      <TD className="whitespace-nowrap">
                        {/* 版本号只是这一行的属性：不再做成按钮（键盘已有名称入口，行热区覆盖鼠标），
                            免得每行多一个 Tab 站；点它仍然冒泡到整行热区打开抽屉 */}
                        <span
                          data-testid="runner-version"
                          className="inline-flex h-8 items-center font-mono text-xs tabular-nums text-fg-2"
                        >
                          {runner.version}
                        </span>
                        {group.older.length > 0 ? (
                          <button
                            type="button"
                            data-testid="toggle-older-versions"
                            aria-expanded={isOpen}
                            onClick={() => setExpanded((prev) => ({ ...prev, [group.name]: !prev[group.name] }))}
                            className="ml-2 inline-flex h-8 items-center gap-1 text-2xs text-fg-3 hover:text-fg"
                          >
                            <ChevronDown
                              className={cn('size-3 transition-transform duration-150', isOpen && 'rotate-180')}
                              aria-hidden
                            />
                            另有 {group.older.length} 个历史版本
                          </button>
                        ) : null}
                      </TD>
                      <TD>
                        <Tag data-testid="runner-role" className="gap-1.5 text-fg-2">
                          <span className={cn('size-1.5 shrink-0 rounded-full', ROLE_DOT[runner.role])} aria-hidden />
                          {RUNNER_ROLE_LABEL[runner.role]}
                        </Tag>
                        {runner.clean_runner ? (
                          <span className="ml-2 whitespace-nowrap text-2xs text-fg-3" data-testid="runner-clean-pair">
                            clean: {runner.clean_runner}
                          </span>
                        ) : null}
                      </TD>
                      <TD className={cn('text-xs', runner.on_failure === 'abort_task' ? 'font-medium text-warn-text' : 'text-fg-2')}>
                        {RUNNER_FAILURE_LABEL[runner.on_failure]}
                      </TD>
                      <TD className="text-xs text-fg-2">{runner.input_format}</TD>
                      <TD className="text-xs text-fg-3">{runner.exclusive ? '是' : '否'}</TD>
                      <TD className="tabular-nums text-xs text-fg-3">{runner.parameters.length}</TD>
                      <TD>
                        <span className="text-fg-3" aria-hidden>
                          <ChevronRight className="size-4" />
                        </span>
                      </TD>
                    </TR>,

                    ...(isOpen
                      ? group.older.map((old) => (
                          <TR key={`${group.name}-${old.version}`} className="bg-surface-2/60 hover:bg-transparent">
                            <TD className="pl-6 text-xs text-fg-3">↳ {group.name}</TD>
                            <TD>
                              <span className="font-mono text-xs text-fg-2">{old.version}</span>
                              {old.retired ? <span className="ml-1.5 text-2xs text-warn-text">已退役</span> : null}
                            </TD>
                            <TD>
                              <Tag className="gap-1.5 text-fg-3">
                                <span className={cn('size-1.5 shrink-0 rounded-full opacity-70', ROLE_DOT[old.role])} aria-hidden />
                                {RUNNER_ROLE_LABEL[old.role]}
                              </Tag>
                            </TD>
                            <TD className="text-xs text-fg-2">{RUNNER_FAILURE_LABEL[old.on_failure]}</TD>
                            <TD className="text-xs text-fg-2">{old.input_format}</TD>
                            <TD className="text-xs text-fg-3">{old.exclusive ? '是' : '否'}</TD>
                            <TD className="tabular-nums text-xs text-fg-3">{old.parameters.length}</TD>
                            <TD className="text-xs text-fg-3" colSpan={2}>
                              已从目录移除；历史 Task 仍按 name@version 引用
                            </TD>
                          </TR>
                        ))
                      : []),
                  ]
                })}
              </TBody>
            </Table>
          </TableWrap>
        )}
      </Card>

      {/* 与提交页 runner 行的「详情」是同一个组件（RunnerDrawer）：内容只写一份 */}
      <RunnerDrawer name={openName} onClose={() => setOpenName(null)} />
    </>
  )
}
