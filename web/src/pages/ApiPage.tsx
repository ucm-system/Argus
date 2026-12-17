import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, Download, Search } from 'lucide-react'
import { parse as parseYaml } from 'yaml'
import { PageHeader } from '@/components/app/PageHeader'
import { Button } from '@/components/ui/button'
import { Card, CardBody } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { saveBlob } from '@/lib/download'

/**
 * API 页（`/api`）。
 *
 * 数据**只来自** `server/api/openapi.yaml`：构建前由 `scripts/sync-spec.mjs` 单向投影到
 * `src/generated/openapi.yaml`，这里读进来用 `yaml` 解析 —— 页面里没有任何手抄的端点表，
 * 「下载 openapi.yaml」下发的也是同一份字节，所以展示与契约不会漂移。
 *
 * 契约文本用**动态 import** 按需加载：静态 `?raw` import 会把 298KB 的 spec 整份塞进本页的 JS chunk
 * （实测 chunk 304KB，其中 ~290KB 是 spec 文本），而页面自身只有 ~10KB。
 *
 * 展示粒度按用户要求：**按 tag 分组**列 `METHOD path — summary`，点行展开 parameters / responses 摘要
 * （不做完整 schema 树；要看全的下源文件）。
 */

interface Operation {
  method: string
  path: string
  summary: string
  operationId?: string
  tags: string[]
  parameters: Array<{ name: string; in?: string; required?: boolean; description?: string }>
  responses: Array<{ status: string; description?: string }>
}

const METHOD_ORDER = ['get', 'post', 'put', 'patch', 'delete']

/**
 * 方法徽标：等宽、定宽、弱染底。GET 保持中性（最常用的读操作不该满屏泛蓝），
 * 写操作才用语义色——颜色只做扫读锚点，文字（方法本身）始终是主语义。
 */
const METHOD_BADGE: Record<string, string> = {
  GET: 'border-line bg-surface-2 text-fg-2',
  POST: 'border-success/20 bg-success-weak text-success-text',
  PUT: 'border-warn/25 bg-warn-weak text-warn-text',
  PATCH: 'border-warn/25 bg-warn-weak text-warn-text',
  DELETE: 'border-danger/20 bg-danger-weak text-danger-text',
}

function MethodBadge({ method }: { method: string }) {
  return (
    <span
      className={cn(
        'inline-flex h-6 w-[4.25rem] shrink-0 items-center justify-center rounded-md border font-mono text-2xs font-medium uppercase tracking-[0.03em]',
        METHOD_BADGE[method] ?? 'border-line bg-surface-2 text-fg-3',
      )}
    >
      {method}
    </span>
  )
}

/** 响应状态码用了哪个语义色（2xx 成功 / 4xx 注意 / 其余危险）。 */
function statusTone(status: string): string {
  if (status.startsWith('2')) return 'text-success-text'
  if (status.startsWith('4')) return 'text-warn-text'
  return 'text-danger-text'
}

/** 端点锚点 id：方法 + 路径去掉花括号/斜杠。 */
function endpointAnchor(method: string, path: string): string {
  return `api-op-${method.toLowerCase()}-${path.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '')}`
}

/** 从 `#/components/...` 引用里取末段，给参数/响应摘要用 */
function refName(ref: string): string {
  return ref.split('/').pop() ?? ref
}

function describeSchema(schema: unknown): string {
  if (!schema || typeof schema !== 'object') return ''
  const record = schema as Record<string, unknown>
  if (typeof record.$ref === 'string') return refName(record.$ref)
  if (record.type) {
    const type = record.type
    if (Array.isArray(type)) return type.join(' | ')
    if (type === 'array' && record.items && typeof record.items === 'object') {
      return `${describeSchema(record.items)}[]`
    }
    return String(type)
  }
  return ''
}

function buildOperations(spec: Record<string, unknown>): Operation[] {
  const paths = (spec.paths ?? {}) as Record<string, Record<string, unknown>>
  const operations: Operation[] = []
  for (const [path, item] of Object.entries(paths)) {
    for (const method of METHOD_ORDER) {
      const operation = item[method]
      if (!operation || typeof operation !== 'object') continue
      const rec = operation as Record<string, unknown>
      const parametersRaw = (rec.parameters ?? []) as Array<Record<string, unknown>>
      const responsesRaw = (rec.responses ?? {}) as Record<string, Record<string, unknown>>
      operations.push({
        method: method.toUpperCase(),
        path,
        summary: String(rec.summary ?? ''),
        operationId: rec.operationId ? String(rec.operationId) : undefined,
        tags: Array.isArray(rec.tags) ? rec.tags.map(String) : ['未分组'],
        parameters: parametersRaw.map((parameter) => {
          if (typeof parameter.$ref === 'string') {
            return { name: refName(parameter.$ref), in: 'components' }
          }
          return {
            name: String(parameter.name ?? ''),
            in: parameter.in ? String(parameter.in) : undefined,
            required: parameter.required === true,
            description: parameter.description ? String(parameter.description) : undefined,
          }
        }),
        responses: Object.entries(responsesRaw).map(([status, response]) => ({
          status,
          description:
            (typeof response.description === 'string' && response.description) ||
            (typeof response.$ref === 'string' ? refName(response.$ref) : '') ||
            describeSchema((response.content as Record<string, unknown> | undefined)?.['application/json']),
        })),
      })
    }
  }
  return operations
}

export function ApiPage() {
  /** 契约文本（按需加载的独立 chunk）；null = 还没到 */
  const [specSource, setSpecSource] = useState<string | null>(null)
  const [specError, setSpecError] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)

  useEffect(() => {
    let alive = true
    setSpecError(null)
    import('@/generated/openapi.yaml?raw')
      .then((mod) => {
        if (alive) setSpecSource(mod.default)
      })
      .catch((error: unknown) => {
        if (alive) setSpecError(error instanceof Error ? error.message : String(error))
      })
    return () => {
      alive = false
    }
  }, [reloadToken])

  const { operations, info } = useMemo(() => {
    if (specSource == null) return { operations: [] as Operation[], info: {} as { title?: string; version?: string } }
    const spec = parseYaml(specSource) as Record<string, unknown>
    return {
      operations: buildOperations(spec),
      info: (spec.info ?? {}) as { title?: string; version?: string },
    }
  }, [specSource])

  const [keyword, setKeyword] = useState('')
  const [expanded, setExpanded] = useState<string | null>(null)

  const groups = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    const filtered = kw
      ? operations.filter(
          (operation) =>
            operation.path.toLowerCase().includes(kw) ||
            operation.summary.toLowerCase().includes(kw) ||
            operation.method.toLowerCase().includes(kw) ||
            (operation.operationId ?? '').toLowerCase().includes(kw),
        )
      : operations
    const byTag = new Map<string, Operation[]>()
    for (const operation of filtered) {
      const tag = operation.tags[0] ?? '未分组'
      byTag.set(tag, [...(byTag.get(tag) ?? []), operation])
    }
    return [...byTag.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [operations, keyword])

  const shown = groups.reduce((sum, [, items]) => sum + items.length, 0)

  const download = () => {
    if (specSource == null) return
    saveBlob(new Blob([specSource], { type: 'application/yaml' }), 'openapi.yaml')
  }

  return (
    <div className="flex min-w-0 flex-col gap-5" data-testid="api-page">
      <PageHeader
        title="API 参考"
        description={
          specSource == null && !specError
            ? '正在加载接口定义…'
            : `${info.title ?? 'openapi.yaml'}${info.version ? ` · v${info.version}` : ''}`
        }
      />

      <Card>
        <div className="flex flex-col gap-3 px-4 py-3 sm:px-5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="relative w-full min-w-0 sm:w-64">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3"
                aria-hidden
              />
              <Input
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="按路径 / 摘要过滤"
                aria-label="按路径或摘要过滤端点"
                className="h-9 w-full pl-8"
              />
            </div>
            {/* 契约还没到时不能显示「共 0 个端点」——那是把加载态说成空结果 */}
            <span
              data-testid="api-endpoint-count"
              className="inline-flex h-7 items-center rounded-full border border-line bg-surface-2/60 px-2.5 text-2xs font-medium tabular-nums text-fg-2"
            >
              {specSource == null && !specError ? '正在加载 openapi.yaml…' : `共 ${operations.length} 个端点`}
            </span>
            <span className="text-xs tabular-nums text-fg-3">
              {groups.length} 个分组
              {keyword ? ` · 当前匹配 ${shown} 个` : ''}
            </span>
            <Button
              variant="primary"
              className="sm:ml-auto"
              data-testid="download-openapi"
              icon={<Download className="size-4" aria-hidden />}
              disabled={specSource == null}
              onClick={download}
            >
              下载 openapi.yaml
            </Button>
          </div>
          {groups.length > 0 ? (
            <nav aria-label="API 分组" className="flex flex-wrap gap-1.5 border-t border-line-soft pt-3">
              {groups.map(([tag, items]) => (
                <a
                  key={tag}
                  href={`#api-group-${tag}`}
                  className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 font-mono text-2xs text-fg-2 transition-colors duration-150 hover:border-line-strong hover:bg-surface-2 hover:text-fg focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                >
                  <span className="truncate">{tag}</span>
                  <span className="shrink-0 tabular-nums text-fg-3">{items.length}</span>
                </a>
              ))}
            </nav>
          ) : null}
          <p className="border-t border-line-soft pt-2.5 text-2xs leading-5 text-fg-3">
            路径含 attempts 的接口只用于查看旧记录；新集成请使用 Task 下的 Runner 接口。
          </p>
        </div>
      </Card>

      {groups.length === 0 ? (
        <Card>
          <CardBody>
            {/* 契约还没到 / 加载失败时别闪「没有匹配的端点」——那会把加载态说成空结果 */}
            {specError ? (
              <div className="flex flex-col items-center gap-3 py-8">
                <p className="text-center text-sm text-danger-text" data-testid="api-spec-error">
                  接口定义加载失败：{specError}
                </p>
                <Button size="sm" variant="secondary" onClick={() => setReloadToken((token) => token + 1)}>
                  重试
                </Button>
              </div>
            ) : specSource == null ? (
              <p className="py-8 text-center text-sm text-fg-3" data-testid="api-spec-loading">
                正在加载 openapi.yaml…
              </p>
            ) : (
              <p className="py-8 text-center text-sm text-fg-3" data-testid="api-empty">
                没有匹配「{keyword}」的端点
              </p>
            )}
          </CardBody>
        </Card>
      ) : (
        groups.map(([tag, items]) => (
          <Card key={tag} id={`api-group-${tag}`} data-testid={`api-group-${tag}`} className="scroll-mt-4">
            <header className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-line-soft px-5 py-3.5">
              <h2 className="min-w-0 text-sm font-semibold leading-5 tracking-[-0.01em] text-fg">
                {tag === 'attempts' ? '历史记录接口（attempts）' : tag}
              </h2>
              <span className="inline-flex h-5 items-center rounded-full bg-surface-3 px-2 text-2xs tabular-nums text-fg-3">
                {items.length} 个端点
              </span>
            </header>
            <ul className="divide-y divide-line-soft">
              {items.map((operation) => {
                const key = `${operation.method} ${operation.path}`
                const open = expanded === key
                const detailId = endpointAnchor(operation.method, operation.path)
                return (
                  <li key={key}>
                    <button
                      type="button"
                      data-testid="api-endpoint-row"
                      aria-expanded={open}
                      aria-controls={open ? detailId : undefined}
                      onClick={() => setExpanded(open ? null : key)}
                      className={cn(
                        'grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-5 py-2.5 text-left outline-none transition-colors duration-150 lg:flex',
                        'focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/50',
                        open ? 'bg-surface-2/50' : 'hover:bg-surface-2/60',
                      )}
                    >
                      <MethodBadge method={operation.method} />
                      {/* 路径最长 ~510px：窄屏若坚持不换行，会被 Card 的 overflow-hidden 裁掉、
                          连带把展开箭头挤出卡片。lg（1024）以下允许折行，够宽再回到单行。 */}
                      <code className="min-w-0 break-all font-mono text-xs leading-5 text-fg lg:shrink-0 lg:break-normal">{operation.path}</code>
                      <span
                        className="col-span-2 col-start-2 row-start-2 min-w-0 text-xs leading-5 text-fg-3 lg:flex-1 lg:truncate"
                        title={operation.summary}
                      >
                        {operation.summary}
                      </span>
                      <ChevronDown
                        className={cn('col-start-3 row-start-1 size-3.5 shrink-0 text-fg-3 transition-transform duration-150', open && 'rotate-180')}
                        aria-hidden
                      />
                    </button>

                    {open ? (
                      <div
                        id={detailId}
                        className="flex flex-col gap-4 border-t border-line-soft bg-surface-2/40 px-5 py-4 text-2xs"
                      >
                        {operation.operationId ? (
                          <p className="flex flex-wrap items-baseline gap-1.5 text-fg-3">
                            <span>operationId</span>
                            <code className="font-mono text-fg-2">{operation.operationId}</code>
                          </p>
                        ) : null}
                        <div className="grid gap-4 lg:grid-cols-2">
                          <div className="min-w-0">
                            <p className="mb-2 font-medium text-fg-2">参数（{operation.parameters.length}）</p>
                            {operation.parameters.length === 0 ? (
                              <p className="text-fg-3">无</p>
                            ) : (
                              <ul className="flex flex-col divide-y divide-line-soft overflow-hidden rounded-lg border border-line-soft bg-surface">
                                {operation.parameters.map((parameter) => (
                                  <li
                                    key={`${parameter.name}-${parameter.in ?? ''}`}
                                    className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-2"
                                  >
                                    <code className="font-mono text-fg">{parameter.name}</code>
                                    {parameter.in ? <span className="text-fg-3">{parameter.in}</span> : null}
                                    {parameter.required ? (
                                      <span className="rounded-sm bg-warn-weak px-1 py-px font-medium text-warn-text">必填</span>
                                    ) : null}
                                    {parameter.description ? (
                                      <span className="min-w-0 flex-1 text-fg-3">{parameter.description}</span>
                                    ) : null}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                          <div className="min-w-0">
                            <p className="mb-2 font-medium text-fg-2">响应（{operation.responses.length}）</p>
                            <ul className="flex flex-col divide-y divide-line-soft overflow-hidden rounded-lg border border-line-soft bg-surface">
                              {operation.responses.map((response) => (
                                <li key={response.status} className="flex items-baseline gap-2 px-3 py-2">
                                  <span
                                    className={cn(
                                      'w-8 shrink-0 font-mono font-medium tabular-nums',
                                      statusTone(response.status),
                                    )}
                                  >
                                    {response.status}
                                  </span>
                                  <span className="min-w-0 flex-1 text-fg-3">{response.description}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        </div>
                      </div>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          </Card>
        ))
      )}
    </div>
  )
}
