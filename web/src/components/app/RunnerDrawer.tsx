import { useState } from 'react'
import { Link } from 'react-router-dom'
import { BookOpen, Check, Copy } from 'lucide-react'
import { api } from '@/api'
import type { RunnerParameter } from '@/api/types'
import { RelatedSkills } from '@/components/app/RelatedSkills'
import { Badge, Tag } from '@/components/ui/badge'
import { Drawer } from '@/components/ui/drawer'
import { MarkdownView } from '@/components/ui/markdown-view'
import { Table, TBody, TD, TH, THead, TR, TableWrap } from '@/components/ui/table'
import { LoadingBlock, ErrorState } from '@/components/ui/states'
import { useAsync } from '@/hooks/useAsync'
import { inputFormatLabel } from '@/lib/runner-format'
import { RUNNER_FAILURE_LABEL, RUNNER_ROLE_LABEL } from '@/lib/roles'
import { copyText } from '@/lib/utils'

const INPUT_FORMAT_TONE = { jsonl: 'primary', yaml: 'info', text: 'muted' } as const

/**
 * 参数 schema 表（附录 C v2）：`parameters[]` 是 **jsonl 输入的结构校验 schema** ——
 * 平台提交期校验**字段类型**与 **required 存在性**（D-67，报错带行号）；
 * 枚举值、范围、正则、跨字段约束仍归 Runner（§5.4），`default` / `minimum` 只是文档语义。
 */
export function RunnerParamTable({
  parameters,
  onCopy,
  copyTestId = 'copy-param',
}: {
  parameters: RunnerParameter[]
  onCopy?: (snippet: string, param: RunnerParameter) => void
  copyTestId?: string
}) {
  const [copied, setCopied] = useState<string | null>(null)
  if (parameters.length === 0)
    return <p className="text-2xs text-fg-3">没有声明参数。</p>

  return (
    <TableWrap>
      <Table>
        <THead>
          <TR className="hover:bg-transparent">
            <TH>参数</TH>
            <TH>类型</TH>
            <TH>说明</TH>
            {onCopy ? (
              <TH className="w-[5.5rem] text-right">
                <span className="sr-only">操作</span>
              </TH>
            ) : null}
          </TR>
        </THead>
        <TBody>
          {parameters.map((param) => {
            const snippet = jsonlSnippet(param)
            return (
              <TR key={param.name} className="hover:bg-transparent">
                <TD className="w-[13rem] align-top">
                  <span className="font-mono text-2xs text-fg">{param.name}</span>
                  <p className="mt-0.5 font-mono text-2xs text-fg-3">{snippet}</p>
                </TD>
                <TD className="align-top">
                  <span className="font-mono text-2xs text-fg-2">{param.type}</span>
                </TD>
                <TD className="align-top text-2xs leading-[16px] text-fg-3 whitespace-normal">
                  {/* description 是 markdown（**强调**、`代码`、列表）：紧凑渲染而不是裸文本 */}
                  {param.description ? <MarkdownView compact source={param.description} /> : '—'}
                  {param.required ? <Badge tone="warn" className="ml-1.5">必填</Badge> : null}
                </TD>
                {onCopy ? (
                  <TD className="align-top text-right whitespace-nowrap">
                    <button
                      type="button"
                      data-testid={copyTestId}
                      data-param={param.name}
                      aria-label={`复制参数 ${param.name}`}
                      title={`把 ${snippet} 加进输入框`}
                      onClick={() => {
                        onCopy(snippet, param)
                        setCopied(param.name)
                        window.setTimeout(() => setCopied((prev) => (prev === param.name ? null : prev)), 1500)
                      }}
                      className="inline-flex h-6 items-center gap-1 rounded-sm px-2 text-2xs text-fg-3 transition-colors hover:bg-line-soft hover:text-fg"
                    >
                      {copied === param.name ? (
                        <Check className="size-3 text-success" aria-hidden />
                      ) : (
                        <Copy className="size-3" aria-hidden />
                      )}
                      {copied === param.name ? '已加' : '复制'}
                    </button>
                  </TD>
                ) : null}
              </TR>
            )
          })}
        </TBody>
      </Table>
    </TableWrap>
  )
}

/** jsonl 参数片段（复制进输入框用）：`"name": <default|按类型的示例值>`，键和字符串值均正确转义。 */
function jsonlSnippet(param: RunnerParameter): string {
  const fallback = (): unknown => {
    const type = (param.type ?? 'string').trim()
    if (type === 'boolean') return true
    if (type === 'integer' || type === 'number') return 1
    if (type === 'array') return []
    if (type === 'object') return {}
    return 'value'
  }
  const value = param.default == null ? fallback() : param.default
  return `${JSON.stringify(param.name)}: ${JSON.stringify(value)}`
}

/**
 * Runner 详情抽屉（只读）：参数 schema、env 声明、placeholder、exports/consumes、镜像与 entry。
 *
 * **一个组件两处用**（`/runners?open=` 与提交页 runner 行的「详情」）：
 * 内容只写一份，差别只在 `onCopy` —— 给了就加入当前输入（结构化写字段、原文追加片段），没给就复制到剪贴板。
 */
export function RunnerDrawer({
  name,
  onClose,
  onCopyParam,
}: {
  name: string | null
  onClose: () => void
  onCopyParam?: (snippet: string, param?: RunnerParameter) => void
}) {
  const detail = useAsync(() => (name ? api.getRunner(name) : Promise.resolve(null)), [name])
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const copy = (snippet: string, param?: RunnerParameter) => {
    if (onCopyParam) {
      onCopyParam(snippet, param)
      setCopiedKey(snippet)
      window.setTimeout(() => setCopiedKey((prev) => (prev === snippet ? null : prev)), 1500)
      return
    }
    // 走共享 copyText（带 execCommand 兜底）：http 站点 / 权限被拒时不再静默失败还亮「已复制」
    void copyText(snippet).then((ok) => {
      if (!ok) return
      setCopiedKey(snippet)
      window.setTimeout(() => setCopiedKey((prev) => (prev === snippet ? null : prev)), 1500)
    })
  }

  return (
    <Drawer
      size="xl"
      open={name !== null}
      onClose={onClose}
      title={detail.data?.display_name ?? name ?? 'Runner'}
      description={name ?? undefined}
    >
      {detail.loading && !detail.data ? (
        <LoadingBlock label="加载 Runner 详情…" />
      ) : detail.error ? (
        <ErrorState error={detail.error} onRetry={detail.reload} />
      ) : detail.data ? (
        <div className="flex flex-col gap-4" data-testid="runner-drawer">
          {detail.data.description ? (
            <details className="rounded-md border border-line-soft bg-surface-2 px-3 py-2">
              <summary className="cursor-pointer text-xs text-fg-2">说明</summary>
              <div className="mt-2">
                <MarkdownView compact source={detail.data.description} />
              </div>
            </details>
          ) : null}

          {/* D-102：README 是站内文档页的独立渲染；没有 README 时后端 has_readme=false，这里不渲染链接。 */}
          {detail.data.has_readme ? (
            <div className="flex items-center gap-1.5 text-xs">
              <BookOpen className="size-3.5 shrink-0 text-fg-3" aria-hidden />
              <Link
                to={`/docs/runners/${encodeURIComponent(detail.data.name)}`}
                data-testid="runner-readme-link"
                aria-label={`查看 ${detail.data.display_name || detail.data.name} 的 README`}
                className="font-medium text-primary-text underline underline-offset-2 outline-none hover:text-primary focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                查看 README
              </Link>
            </div>
          ) : null}

          <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
            <dt className="text-fg-3">名称</dt>
            <dd className="font-mono text-fg-2">{detail.data.name}</dd>
            <dt className="text-fg-3">版本</dt>
            <dd className="font-mono text-fg-2">{detail.data.version}</dd>
            <dt className="text-fg-3">角色</dt>
            <dd>
              <Badge
                tone={detail.data.role === 'pre_check' ? 'primary' : detail.data.role === 'test' ? 'muted' : 'info'}
              >
                {RUNNER_ROLE_LABEL[detail.data.role]}
              </Badge>
              {detail.data.role === 'deploy' || detail.data.role === 'clean' ? (
                <span className="ml-2 text-2xs text-fg-3">内置（不可手动引用）</span>
              ) : null}
            </dd>
            <dt className="text-fg-3">失败策略</dt>
            <dd className="text-fg-2">
              {RUNNER_FAILURE_LABEL[detail.data.on_failure] ?? detail.data.on_failure}
              {/* 原始值留给排查：清单里写的是 continue / abort_task */}
              {RUNNER_FAILURE_LABEL[detail.data.on_failure] ? (
                <code className="ml-1.5 font-mono text-2xs text-fg-3">{detail.data.on_failure}</code>
              ) : null}
            </dd>
            <dt className="text-fg-3">输入格式</dt>
            <dd>
              <Badge tone={INPUT_FORMAT_TONE[detail.data.input_format]}>
                {inputFormatLabel(detail.data.input_format)}
              </Badge>
            </dd>
            <dt className="text-fg-3">独占服务端点</dt>
            <dd className="text-fg-2">{detail.data.exclusive ? '是' : '否'}</dd>
            <dt className="text-fg-3">镜像</dt>
            <dd className="break-all font-mono text-2xs text-fg-2">{detail.data.image}</dd>
            <dt className="text-fg-3">入口</dt>
            <dd className="break-all font-mono text-2xs text-fg-2">
              {detail.data.entry ? JSON.stringify(detail.data.entry) : '—'}
            </dd>
            <dt className="text-fg-3" title="Runner 执行结束后交给后续步骤的环境变量">导出参数（exports）</dt>
            <dd className="break-all font-mono text-2xs text-fg-2">{detail.data.exports?.join('、') || '—'}</dd>
            <dt className="text-fg-3" title="Runner 从上游步骤获取的参数">上游参数（consumes）</dt>
            <dd className="break-all font-mono text-2xs text-fg-2">{detail.data.consumes?.join('、') || '—'}</dd>
          </dl>

          {/* 相关 Skill（D-91）：已发布、适用本 Runner（按当前版本约束过滤）的操作指南。 */}
          {name ? (
            <RelatedSkills runners={[name]} className="flex flex-col gap-1.5 rounded-md border border-line-soft bg-surface-2 px-3 py-2" />
          ) : null}

          {detail.data.placeholder ? (
            <div>
              <div className="flex items-center gap-2">
                <p className="text-xs font-medium text-fg-2">输入示例（格式与输入格式一致）</p>
                <button
                  type="button"
                  data-testid="drawer-copy-placeholder"
                  aria-label="复制输入示例"
                  onClick={() => copy(detail.data?.placeholder ?? '')}
                  className="inline-flex h-6 items-center gap-1 rounded-sm px-2 text-2xs text-fg-3 transition-colors hover:bg-line-soft hover:text-fg"
                >
                  {copiedKey === detail.data.placeholder ? (
                    <Check className="size-3 text-success" aria-hidden />
                  ) : (
                    <Copy className="size-3" aria-hidden />
                  )}
                  {copiedKey === detail.data.placeholder ? (onCopyParam ? '已加入输入' : '已复制') : '复制'}
                </button>
              </div>
              <pre className="mt-1 overflow-x-auto rounded-md border border-line-soft bg-surface-2 px-2 py-1.5 font-mono text-2xs leading-[16px] text-fg-2">
                {detail.data.placeholder}
              </pre>
            </div>
          ) : null}

          <div>
            <p className="mb-1 text-xs font-medium text-fg-2">参数 schema（{detail.data.parameters.length}）</p>
            <RunnerParamTable parameters={detail.data.parameters} onCopy={copy} copyTestId="drawer-copy-param" />
          </div>

          <div>
            <p className="mb-1 text-xs font-medium text-fg-2">env 声明</p>
            {detail.data.env.length === 0 ? (
              <p className="text-2xs text-fg-3">没有声明环境变量。</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {detail.data.env.map((item) => (
                  <li key={item.name} className="flex flex-wrap items-center gap-2 text-2xs">
                    <Tag mono>{item.name}</Tag>
                    {item.secret ? <Badge tone="warn">凭据</Badge> : null}
                    {item.required ? <Badge tone="info">必填</Badge> : <span className="text-fg-3">可选</span>}
                    <span className="text-fg-3">{item.description}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </Drawer>
  )
}
