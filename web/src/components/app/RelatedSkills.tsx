import { Link } from 'react-router-dom'
import { BookOpen } from 'lucide-react'
import { api } from '@/api'
import type { SkillRefKind } from '@/api/types'
import { Tag } from '@/components/ui/badge'
import { useAsync } from '@/hooks/useAsync'

/**
 * 展示与当前上下文关联的**已发布** Skill（D-91）。
 *
 * - 传 `runners`：取适用 Runner 与给定集合有交集的已发布 Skill（提交页 / Runner 详情用）；
 * - 传 `refLink`：按已发布版本的 refs 精确查询（部署 YAML 条目详情用）。
 *
 * 没有匹配时不渲染（不占位、不写「暂无」）；加载失败也不挡提交页——Skill 是建议性知识，
 * 不是提交依赖。Agent 的权威读取路径仍是 `GET /skills/published*` / `argus skill`。
 */
export function RelatedSkills({
  runners,
  runnerVersion,
  refLink,
  limit = 4,
  className,
}: {
  runners?: string[]
  /** 单个 Runner 的版本（Runner 详情页用）：按 Skill 的 runner_version_range 过滤 */
  runnerVersion?: string
  refLink?: { kind: SkillRefKind; ref: string }
  limit?: number
  className?: string
}) {
  const runnerKey = (runners ?? []).join(',')
  const fetchKey = refLink
    ? `ref:${refLink.kind}:${refLink.ref}`
    : `runners:${runnerKey}:${runnerVersion ?? ''}`
  const state = useAsync(async () => {
    if (runners && runners.length > 0) {
      if (runners.length === 1 && runnerVersion) {
        return api.listPublishedSkills({ runner: runners[0], runner_version: runnerVersion })
      }
      const all = await api.listPublishedSkills()
      return all.filter((skill) => skill.runners.some((name) => runners.includes(name)))
    }
    if (refLink && refLink.ref) {
      return api.listPublishedSkills({ ref_kind: refLink.kind, ref: refLink.ref })
    }
    return []
  }, [fetchKey])

  const list = state.data ?? []
  if (list.length === 0) return null

  return (
    <section
      data-testid="related-skills"
      aria-label="相关 Skill"
      className={className ?? 'flex flex-col gap-1.5'}
    >
      <div className="flex items-center gap-1.5">
        <BookOpen className="size-3.5 shrink-0 text-fg-3" aria-hidden />
        <h3 className="text-xs font-medium text-fg-2">相关 Skill</h3>
      </div>
      <ul className="flex flex-col gap-1.5">
        {list.slice(0, limit).map((skill) => (
          <li key={skill.id} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
            <Link
              to={`/skills?open=${encodeURIComponent(skill.id)}`}
              data-testid={`related-skill-${skill.slug}`}
              className="min-w-0 font-medium text-primary-text underline underline-offset-2 hover:text-primary"
              title={skill.summary}
            >
              {skill.title}
            </Link>
            <Tag mono>v{skill.published_version ?? skill.latest_version}</Tag>
            <span className="text-2xs text-fg-3">owner {skill.owner}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}
