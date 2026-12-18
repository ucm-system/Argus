import { useEffect, useMemo, useState } from 'react'
import { Search } from 'lucide-react'
import { api } from '@/api'
import type { DeployYamlEntry } from '@/api/types'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Drawer } from '@/components/ui/drawer'
import { Field, Input, Select } from '@/components/ui/input'
import { LoadingBlock } from '@/components/ui/states'
import { Table, TBody, TD, TH, THead, TR, TableWrap } from '@/components/ui/table'

type FacetKey = 'model' | 'framework' | 'ucm' | 'machine_type'
type FacetFilters = Record<FacetKey, string>

const FACETS: ReadonlyArray<{ key: FacetKey; label: string; allLabel: string; widthClass: string }> = [
  { key: 'model', label: '模型', allLabel: '全部模型', widthClass: 'w-40' },
  { key: 'framework', label: '框架', allLabel: '全部框架', widthClass: 'w-40' },
  { key: 'ucm', label: 'UCM 版本', allLabel: '全部 UCM', widthClass: 'w-40' },
  { key: 'machine_type', label: '机型（部署形态）', allLabel: '全部机型 / 部署形态', widthClass: 'w-56' },
]

const EMPTY_FILTERS: FacetFilters = { model: '', framework: '', ucm: '', machine_type: '' }

function metaOf(entry: DeployYamlEntry, key: FacetKey): string {
  return entry[key].trim()
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }) || a.localeCompare(b)
}

function matchesQuery(entry: DeployYamlEntry, tokens: string[]): boolean {
  if (tokens.length === 0) return true
  const haystack = [
    String(entry.seq),
    `#${entry.seq}`,
    metaOf(entry, 'model'),
    metaOf(entry, 'framework'),
    metaOf(entry, 'ucm'),
    metaOf(entry, 'machine_type'),
  ]
    .join(' ')
    .toLowerCase()
  return tokens.every((token) => haystack.includes(token))
}

/**
 * 从部署 YAML 库（D-89）选一份已跑通的部署描述填进 `deploy.input`。
 *
 * 库是平台内建的沉淀：条目 = 序号 / 模型 / 框架 / UCM / 机型 + 多版本 yaml（版本追加式不可变）。
 * 这里只做**读取与回填**，不写库（写库在「部署 YAML 库」页面）。选中后填的是最新版本的原文，
 * 用户可以继续改——提交仍然是同一个 `deploy.input` 字符串。
 *
 * 查找优化：搜索（空格分隔多关键字）+ 模型 / 框架 / UCM 版本 / 机型（部署形态）四维筛选 +
 * 按模型分组（组内按框架 → UCM → 机型排序），同一模型的多种配置对齐成同一张表。
 */
export function DeployYamlLibraryPicker({
  open,
  onClose,
  onSelect,
}: {
  open: boolean
  onClose: () => void
  onSelect: (yaml: string, label: string) => void
}) {
  const [entries, setEntries] = useState<DeployYamlEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loadingId, setLoadingId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [filters, setFilters] = useState<FacetFilters>(EMPTY_FILTERS)

  useEffect(() => {
    if (!open) return
    let alive = true
    setEntries(null)
    setError(null)
    setLoadingId(null)
    setQuery('')
    setFilters(EMPTY_FILTERS)
    api
      .listDeployYamls()
      .then((items) => {
        // D-92：提交页只提供已发布版本；未发布条目 / 候选版本不在选择器里出现。
        if (alive) setEntries(items.filter((item) => item.published_version != null))
      })
      .catch((e: unknown) => {
        if (alive) setError((e as Error).message || '部署 YAML 库读取失败')
      })
    return () => {
      alive = false
    }
  }, [open])

  const list = useMemo(() => entries ?? [], [entries])

  const queryMatched = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return list.filter((entry) => matchesQuery(entry, tokens))
  }, [list, query])

  const filtered = useMemo(
    () =>
      queryMatched.filter((entry) =>
        FACETS.every((facet) => !filters[facet.key] || metaOf(entry, facet.key) === filters[facet.key]),
      ),
    [queryMatched, filters],
  )

  /** 每个维度有哪些可选值：只收全部条目，避免输入搜索词时筛选控件忽隐忽现。 */
  const facetValues = useMemo(() => {
    const out: Record<FacetKey, Set<string>> = {
      model: new Set(),
      framework: new Set(),
      ucm: new Set(),
      machine_type: new Set(),
    }
    for (const entry of list) {
      for (const facet of FACETS) out[facet.key].add(metaOf(entry, facet.key))
    }
    return out
  }, [list])

  /**
   * 筛选候选值 + 计数。计数按「搜索词 + 其它已选维度」计算（自己这维不参与自己的计数），
   * 当前选中值即使被其它条件筛成 0 也保留在下拉里，避免控件值凭空消失。
   */
  const optionsByFacet = useMemo(() => {
    const out = {} as Record<FacetKey, Array<{ value: string; count: number }>>
    for (const facet of FACETS) {
      const counts = new Map<string, number>()
      for (const entry of queryMatched) {
        const matchesOthers = FACETS.every((other) => {
          if (other.key === facet.key) return true
          const active = filters[other.key]
          return !active || metaOf(entry, other.key) === active
        })
        if (!matchesOthers) continue
        const value = metaOf(entry, facet.key)
        counts.set(value, (counts.get(value) ?? 0) + 1)
      }
      const selected = filters[facet.key]
      if (selected && !counts.has(selected)) counts.set(selected, 0)
      out[facet.key] = [...counts.entries()]
        .sort(([a], [b]) => compareText(a, b))
        .map(([value, count]) => ({ value, count }))
    }
    return out
  }, [queryMatched, filters])

  const groups = useMemo(() => {
    const byModel = new Map<string, DeployYamlEntry[]>()
    for (const entry of filtered) {
      const model = metaOf(entry, 'model')
      const bucket = byModel.get(model)
      if (bucket) bucket.push(entry)
      else byModel.set(model, [entry])
    }
    return [...byModel.entries()]
      .sort(([a], [b]) => compareText(a, b))
      .map(([model, items]) => ({
        model,
        items: [...items].sort(
          (a, b) =>
            compareText(metaOf(a, 'framework'), metaOf(b, 'framework')) ||
            compareText(metaOf(a, 'ucm'), metaOf(b, 'ucm')) ||
            compareText(metaOf(a, 'machine_type'), metaOf(b, 'machine_type')) ||
            a.seq - b.seq,
        ),
      }))
  }, [filtered])

  const visibleFacets = FACETS.filter(
    (facet) => facetValues[facet.key].size > 1 || filters[facet.key] !== '',
  )
  const hasActive = query.trim() !== '' || FACETS.some((facet) => filters[facet.key] !== '')

  const clearAll = () => {
    setQuery('')
    setFilters(EMPTY_FILTERS)
  }

  const pick = (entry: DeployYamlEntry) => {
    if (loadingId !== null) return
    setLoadingId(entry.id)
    setError(null)
    api
      .getPublishedDeployYaml(entry.id)
      .then((version) => {
        setLoadingId(null)
        const label = [
          `#${entry.seq}`,
          metaOf(entry, 'model'),
          metaOf(entry, 'framework'),
          `UCM ${metaOf(entry, 'ucm')}`,
          metaOf(entry, 'machine_type'),
          `v${version.version}`,
        ].join(' / ')
        onSelect(version.yaml ?? '', label)
        onClose()
      })
      .catch((e: unknown) => {
        setLoadingId(null)
        setError((e as Error).message || '读取该版本失败')
      })
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      size="xl"
      title="从部署 YAML 库选择"
      description="选一份已跑通的部署 YAML 填入服务来源，可继续修改。"
    >
      <div className="flex flex-col gap-3" data-testid="deploy-yaml-library-picker">
        {entries === null && !error ? <LoadingBlock label="正在读取部署 YAML 库…" /> : null}
        {error ? (
          <p role="alert" className="rounded-md border border-danger/25 bg-danger-weak px-3 py-2 text-xs text-danger-text">
            {error}
          </p>
        ) : null}

        {entries?.length === 0 ? (
          <p className="px-1 py-3 text-xs text-fg-3">
            库里还没有已发布条目；可在「部署 YAML 库」页面添加并发布。
          </p>
        ) : null}

        {entries && entries.length > 0 ? (
          <>
            <div className="flex flex-col gap-2">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3"
                  aria-hidden
                />
                <Input
                  aria-label="搜索部署 YAML 库"
                  data-testid="deploy-yaml-picker-search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索模型 / 框架 / UCM / 机型，空格分隔多个关键字"
                  className="pl-8"
                />
              </div>

              {visibleFacets.length > 0 ? (
                <div className="flex flex-wrap items-end gap-2">
                  {visibleFacets.map((facet) => (
                    <Field key={facet.key} label={facet.label} className={facet.widthClass}>
                      <Select
                        aria-label={`按${facet.label}筛选`}
                        data-testid={`deploy-yaml-filter-${facet.key}`}
                        value={filters[facet.key]}
                        onChange={(event) =>
                          setFilters((prev) => ({ ...prev, [facet.key]: event.target.value }))
                        }
                        className="h-8 text-xs"
                      >
                        <option value="">{facet.allLabel}</option>
                        {optionsByFacet[facet.key].map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.value}（{option.count}）
                          </option>
                        ))}
                      </Select>
                    </Field>
                  ))}
                </div>
              ) : null}

              <div className="flex items-center justify-between gap-2 text-2xs text-fg-3">
                <span data-testid="deploy-yaml-picker-summary">
                  {hasActive
                    ? `显示 ${filtered.length} / ${entries.length} 条 · 按模型分组`
                    : `共 ${entries.length} 条 · 按模型分组`}
                </span>
                {hasActive ? (
                  <Button size="sm" variant="ghost" data-testid="deploy-yaml-picker-clear" onClick={clearAll}>
                    清除条件
                  </Button>
                ) : null}
              </div>
            </div>

            {filtered.length === 0 ? (
              <div
                className="flex flex-col items-center rounded-md border border-line px-4 py-8 text-center"
                data-testid="deploy-yaml-picker-empty"
              >
                <p className="text-sm text-fg-2">没有匹配的条目</p>
                <p className="mt-1 text-xs text-fg-3">换个关键字，或者放宽上面的筛选条件。</p>
                <Button size="sm" variant="secondary" className="mt-3" onClick={clearAll}>
                  清除搜索和筛选
                </Button>
              </div>
            ) : (
              <TableWrap className="rounded-md border border-line">
                <Table>
                  <THead>
                    <TR className="hover:bg-transparent">
                      <TH className="w-16">序号</TH>
                      <TH>框架</TH>
                      <TH>UCM 版本</TH>
                      <TH>机型（部署形态）</TH>
                      <TH>部署 YAML</TH>
                      <TH className="w-28 text-right">选择</TH>
                    </TR>
                  </THead>
                  {groups.map((group) => (
                    <TBody key={group.model} data-testid="deploy-yaml-model-group" data-model={group.model}>
                      <TR className="bg-surface-2/70 hover:bg-surface-2/70">
                        <TD colSpan={6} className="py-2">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="text-sm font-semibold text-fg">{group.model}</span>
                            <span className="text-2xs text-fg-3">{group.items.length} 种配置</span>
                          </div>
                        </TD>
                      </TR>
                      {group.items.map((entry) => (
                        <TR key={entry.id} data-testid={`deploy-yaml-entry-${entry.seq}`}>
                          <TD className="font-mono text-xs tabular-nums text-fg-3">#{entry.seq}</TD>
                          <TD className="text-xs text-fg-2">{metaOf(entry, 'framework')}</TD>
                          <TD className="font-mono text-xs text-fg-2">{metaOf(entry, 'ucm')}</TD>
                          <TD className="text-xs text-fg-2">{metaOf(entry, 'machine_type')}</TD>
                          <TD>
                            <div className="flex items-center gap-2">
                              <Badge tone="muted" data-testid="deploy-yaml-picker-version">
                                v{entry.published_version ?? entry.latest_version}
                              </Badge>
                              {entry.version_count > 1 ? (
                                <span className="whitespace-nowrap text-2xs text-fg-3">
                                  共 {entry.version_count} 版
                                </span>
                              ) : null}
                            </div>
                          </TD>
                          <TD className="text-right">
                            <Button
                              size="sm"
                              variant="secondary"
                              loading={loadingId === entry.id}
                              disabled={loadingId !== null}
                              data-testid={`deploy-yaml-entry-${entry.seq}-pick`}
                              aria-label={`选择 #${entry.seq}：${metaOf(entry, 'model')} / ${metaOf(entry, 'framework')} / UCM ${metaOf(entry, 'ucm')} / ${metaOf(entry, 'machine_type')}，填入 v${entry.published_version ?? entry.latest_version}`}
                              onClick={() => pick(entry)}
                            >
                              {loadingId === entry.id ? '读取中…' : `填入 v${entry.published_version ?? entry.latest_version}`}
                            </Button>
                          </TD>
                        </TR>
                      ))}
                    </TBody>
                  ))}
                </Table>
              </TableWrap>
            )}
          </>
        ) : null}
      </div>
    </Drawer>
  )
}
