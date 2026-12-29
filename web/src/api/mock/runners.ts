/**
 * mockApi 的「Runner 目录、Profile、共享挂载与镜像目录」部分；各域合并成完整的 Api（见 ../mock.ts）。
 */
import type { Api } from '../contract'
import { RUNNER_READMES, clone, delay, mockRelatedSkills, notFound, state } from './core'
import { ApiClientError } from '../client'
import type { ExecutionProfile, ImageTags, ImageTree, ImageTreeNode, ModelListing, Runner, RunnerListQuery, SharedMount } from '../types'
import { normalizeRunner } from '../normalize'

export const runnersHandlers: Pick<Api,
    | 'listRunners'
    | 'getRunner'
    | 'getRunnerReadme'
    | 'listProfiles'
    | 'listSharedMounts'
    | 'listModels'
    | 'listImages'
    | 'listImageTags'
  > = {
  async listRunners(query: RunnerListQuery = {}): Promise<Runner[]> {
    await delay(90)
    const visible = state.runners.filter((r) =>
      query.include_retired || query.orphaned ? true : !r.retired,
    )
    return visible
      .filter((r) => (query.role ? r.role === query.role : true))
      .filter((r) => (query.orphaned === undefined ? true : Boolean(r.orphaned) === query.orphaned))
      .map((r) => {
        const normalized = normalizeRunner(r)
        return { ...normalized, related_skills: mockRelatedSkills(normalized.name, normalized.version) }
      })
  },
  async getRunner(name: string): Promise<Runner> {
    await delay(80)
    const runner = state.runners.find((r) => r.name === name)
    if (!runner) notFound(`Runner ${name}`)
    const normalized = normalizeRunner(runner)
    return { ...normalized, related_skills: mockRelatedSkills(normalized.name, normalized.version) }
  },
  async getRunnerReadme(name: string): Promise<string> {
    await delay(80)
    const runner = state.runners.find((r) => r.name === name)
    if (!runner) notFound(`Runner ${name}`)
    const readme = normalizeRunner(runner).has_readme ? RUNNER_READMES[name] : undefined
    if (!readme) {
      throw new ApiClientError(404, {
        code: 'NOT_FOUND',
        message: `Runner ${name} 没有 README`,
        retryable: false,
      })
    }
    return readme
  },
  async listProfiles(): Promise<ExecutionProfile[]> {
    await delay(80)
    return clone(state.profiles)
  },

  /* ---------------------------------------------------------------- 共享挂载（D-65） */

  /** viewer+ 只读视图：只回启用中的行 */
  async listSharedMounts(): Promise<SharedMount[]> {
    await delay(90)
    return clone(state.sharedMounts.filter((mount) => mount.enabled))
  },

  /** admin 视图：含停用行 */
  async listModels(profile: string): Promise<ModelListing> {
    await delay(120)
    return {
      available: true,
      source: 'local',
      profile,
      namespace: 'argus',
      claim_name: 'argus-models',
      mount_path: '/models',
      models: ['/models/Qwen3-32B', '/models/Qwen3-0.6B', '/models/Qwen2.5-7B-Instruct'],
      probed_at: new Date().toISOString(),
    }
  },

  /**
   * `GET /images`：mock 模式给一份固定仓库树（与真实 API 同口径），让结构化视图的镜像选择器
   * 能走通。真环境未配置 Harbor 时回 `available:false`，前端退回手填（D-90）。
   */
  async listImages(keyword?: string, limit?: number): Promise<ImageTree> {
    await delay(120)
    const kw = (keyword ?? '').trim().toLowerCase()
    const all = [
      { key: 'flash_stor/vllm-ascend', title: 'vllm-ascend', image: 'flash_stor/vllm-ascend' },
      { key: 'flash_stor/vllm-ascend-cpu', title: 'vllm-ascend-cpu', image: 'flash_stor/vllm-ascend-cpu' },
      { key: 'team/base/cuda', title: 'cuda', image: 'team/base/cuda' },
    ]
    const matched = kw ? all.filter((item) => item.key.toLowerCase().includes(kw)) : all
    const capped = limit && limit > 0 ? matched.slice(0, limit) : matched
    const byPrefix = new Map<string, ImageTreeNode>()
    for (const item of capped) {
      const segments = item.key.split('/')
      const project = segments[0] ?? ''
      const group: ImageTreeNode = byPrefix.get(project) ?? {
        key: project,
        title: project,
        type: 'namespace',
        is_leaf: false,
        children: [],
      }
      group.children?.push({ key: item.key, title: item.title, type: 'image', image: item.image, is_leaf: true })
      byPrefix.set(project, group)
    }
    return {
      available: true,
      registry: 'https://harbor.example.com',
      nodes: [...byPrefix.values()],
      total: capped.length,
      limit: limit ?? 200,
      truncated: false,
      probed_at: new Date().toISOString(),
    }
  },

  /** `GET /images/tags`：mock 模式给固定标签（第一页满页时带 `next_page`，验证懒加载）。 */
  async listImageTags(image: string, page = 1): Promise<ImageTags> {
    await delay(120)
    return {
      available: true,
      registry: 'https://harbor.example.com',
      image,
      page,
      tags: page === 1 ? ['v0.30.0-ucm-0.9.1', 'latest'] : ['v0.29.0'],
      next_page: page === 1 ? 2 : undefined,
      probed_at: new Date().toISOString(),
    }
  },
}
