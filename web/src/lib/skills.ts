import type { SkillKind, SkillRefKind, SkillStatus } from '@/api/types'
import { parse as parseYaml } from 'yaml'

/** Skill 类型的中文标签（枚举值仍按契约的英文 token 传输）。 */
export const SKILL_KIND_LABEL: Record<SkillKind, string> = {
  runner: 'Runner 使用',
  deploy: '部署',
  'test-design': '测试设计',
  troubleshooting: '排障',
}

/** Skill 生命周期状态的中文标签：draft / published / deprecated。 */
export const SKILL_STATUS_LABEL: Record<SkillStatus, string> = {
  draft: '草稿',
  published: '已发布',
  deprecated: '已废弃',
}

/** Skill 关联对象类型的中文标签。 */
export const SKILL_REF_KIND_LABEL: Record<SkillRefKind, string> = {
  deploy_yaml: '部署 YAML',
  runner: 'Runner',
  issue: 'Issue',
  profile: 'Profile',
  dataset: '数据集',
  url: '链接',
}

/**
 * 按 Agent Skills 规范拆分 SKILL.md：YAML frontmatter（--- ... ---）+ Markdown 正文。
 * 仅用于展示（frontmatter 的严格校验在服务端）；解析失败时 frontmatter=null、body=原文。
 */
export function splitSkillMarkdown(raw: string): {
  frontmatter: Record<string, unknown> | null
  body: string
} {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if ((lines[0] ?? '').trimEnd() !== '---') return { frontmatter: null, body: raw }
  let end = -1
  for (let i = 1; i < lines.length; i += 1) {
    if ((lines[i] ?? '').trimEnd() === '---') {
      end = i
      break
    }
  }
  if (end < 0) return { frontmatter: null, body: raw }
  try {
    const parsed = parseYaml(lines.slice(1, end).join('\n')) as unknown
    const frontmatter =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    return { frontmatter, body: lines.slice(end + 1).join('\n').replace(/^\n+/, '') }
  } catch {
    return { frontmatter: null, body: raw }
  }
}
