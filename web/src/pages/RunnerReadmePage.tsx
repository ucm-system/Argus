import { Link, useParams } from 'react-router-dom'
import { BookOpen } from 'lucide-react'
import { api } from '@/api'
import { PageHeader } from '@/components/app/PageHeader'
import { Card } from '@/components/ui/card'
import { MarkdownView } from '@/components/ui/markdown-view'
import { EmptyState, ErrorState, LoadingBlock } from '@/components/ui/states'
import { useAsync } from '@/hooks/useAsync'
import { DOC_PROSE } from '@/lib/doc-prose'
import { RUNNER_ROLE_LABEL } from '@/lib/roles'

const REPO_BLOB = 'https://github.com/ucm-system/argus/blob/main'
const REPO_TREE = 'https://github.com/ucm-system/argus/tree/main'

/**
 * Runner README 内的相对链接按「README 位于 runners/<name>/README.md」解析：
 *  - `../<runner>/README.md` → 站内对应 Runner 的 README 页；
 *  - 其它相对路径 → 仓库里的对应文件 / 目录（内网无法访问时只是外链，不会拼出坏的本站路由）。
 * 绝对链接、锚点与非 http(s) scheme 原样保留。
 */
export function resolveReadmeHref(runnerName: string, rawHref: string): string | undefined {
  if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(rawHref)) {
    return rawHref
  }
  const hashAt = rawHref.indexOf('#')
  const pathPart = hashAt >= 0 ? rawHref.slice(0, hashAt) : rawHref
  const hash = hashAt >= 0 ? rawHref.slice(hashAt) : ''
  const sibling = pathPart.match(/^(?:\.\.\/)+([a-z0-9-]+)\/README\.md$/)
  if (sibling?.[1]) {
    return `/docs/runners/${encodeURIComponent(sibling[1])}${hash}`
  }
  const resolved: string[] = []
  for (const segment of ['runners', runnerName, ...pathPart.split('/')]) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      resolved.pop()
      continue
    }
    resolved.push(segment)
  }
  const repoPath = resolved.join('/')
  const base = pathPart.endsWith('/') ? REPO_TREE : REPO_BLOB
  return `${base}/${repoPath}${hash}`
}

/**
 * Runner README 文档页（`/docs/runners/:name`，D-102）。
 *
 * 正文来自注册表保存的 Runner 根目录 README.md 原文（与 Agent 的 `GET /runners/{name}/readme` 同源），
 * 用 MarkdownView 按不可信 Markdown 渲染（不执行原始 HTML）。没有 README 的 Runner 不渲染正文，
 * 只给出说明；正常入口（/docs 目录与 Runner 详情抽屉的链接）只在 has_readme=true 时出现。
 */
export function RunnerReadmePage() {
  const { name = '' } = useParams<{ name: string }>()
  const state = useAsync(async () => {
    const runner = await api.getRunner(name)
    if (!runner.has_readme) return { runner, readme: null }
    return { runner, readme: await api.getRunnerReadme(name) }
  }, [name])

  const data = state.data

  return (
    <>
      <PageHeader
        eyebrow="Runner README"
        title={data ? data.runner.display_name || data.runner.name : name || 'Runner README'}
        meta={
          data ? (
            <>
              <span className="font-mono">
                {data.runner.name}@{data.runner.version}
              </span>
              <span>{RUNNER_ROLE_LABEL[data.runner.role]}</span>
            </>
          ) : undefined
        }
        actions={
          <Link
            to={`/runners?open=${encodeURIComponent(name)}`}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-line bg-surface px-3 text-xs text-fg-2 outline-none transition-colors hover:bg-surface-2 hover:text-fg focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            Runner 参数与详情
          </Link>
        }
      />

      {state.loading && !data ? (
        <Card>
          <LoadingBlock label="加载 Runner README…" />
        </Card>
      ) : state.error ? (
        <Card className="p-4">
          <ErrorState error={state.error} onRetry={state.reload} />
        </Card>
      ) : data ? (
        data.readme === null ? (
          <Card>
            <EmptyState
              icon={<BookOpen aria-hidden />}
              title="这个 Runner 没有 README"
              description="Runner 目录里没有 README.md，因此这里不渲染说明文档。"
              action={
                <Link
                  to={`/runners?open=${encodeURIComponent(data.runner.name)}`}
                  className="text-xs text-primary-text underline underline-offset-2"
                >
                  查看 Runner 参数与详情
                </Link>
              }
              data-testid="runner-readme-empty"
            />
          </Card>
        ) : (
          <Card data-testid="runner-readme">
            <div className="px-5 py-6 sm:px-8" data-testid="runner-readme-source">
              <MarkdownView
                source={data.readme}
                className={DOC_PROSE}
                resolveLink={(href) => resolveReadmeHref(data.runner.name, href)}
                data-testid="runner-readme-markdown"
              />
            </div>
          </Card>
        )
      ) : null}
    </>
  )
}
