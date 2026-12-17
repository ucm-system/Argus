import type { SkillKind, SkillRefKind, SkillStatus } from '@/api/types'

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
