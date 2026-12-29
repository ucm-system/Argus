import { parse as parseYaml } from 'yaml'
import type { ParamFieldCopy } from '@/components/app/RunnerParamForm'
import type { YamlEditorError } from '@/components/ui/yaml-editor'
import { SPEC_META } from '@/generated/spec-meta'

/**
 * 提交页的模块级辅助：草稿类型、纯函数（命名上限、重试名、YAML 语法校验）与分段标题组件。
 * 不持有任何页面状态，便于单独测试；页面本体见 ../SubmitPage.tsx。
 */
export type PrecheckMode = 'auto' | 'off'

/**
 * 参数表单的中文文案（D-81「清晰简洁」层）：label 用中文、参数名以 mono 小字跟在后面，
 * hint 只留一句——整段语义仍在 Runner 抽屉的「参数与详情」里。没映射的 runner 回退参数名。
 */
export const DEPLOY_FIELD_COPY: Record<string, Record<string, ParamFieldCopy>> = {
  'exist-deploy': {
    url: {
      label: '服务地址',
      placeholder: 'http://10.0.0.10:8000/v1',
      full: true,
      order: 1,
    },
    model_name: { label: '模型名', hint: '留空取首项', placeholder: 'Qwen3-32B', order: 2 },
    ready_timeout_seconds: { label: '就绪窗口（秒）', hint: '缺省 120', order: 3 },
    model_path: { label: '模型路径', order: 4 },
  },
}

/** runner 列表的一项草稿：**只有一个输入原文**；结构化/原文只是它的两种前端视图（D-88）。 */
export interface RunnerDraft {
  key: string
  name: string
  runner: string
  input: string
}

export interface KeyValueRow {
  key: string
  value: string
}

export let draftKey = 0
export function newKey(): string {
  draftKey += 1
  return `r${draftKey}`
}

/**
 * D-58：name 类字段上限按 **rune**（中文名 200 个字算 200，不是 600）。
 * 数值来自契约（`components.schemas.Task.properties.name.maxLength`），由 sync-spec 生成到
 * `src/generated/spec-meta.ts`——以前这里是硬编码的 200，契约改了前端不会跟着变。
 */
export const NAME_MAX_RUNES = SPEC_META.taskNameMaxLength

export function runeLength(value: string): number {
  return [...value].length
}

/** 重试回填的名字后缀截断：保住 200 rune 上限（D-58）。 */
export function retryName(name: string): string {
  const suffix = '-copy'
  const budget = NAME_MAX_RUNES - [...suffix].length
  const base = [...name].slice(0, Math.max(0, budget)).join('')
  return `${base}${suffix}`
}

/** 把一条被删掉的记录塞回**原位置**（撤销用）。 */
export function insertAt<T>(list: readonly T[], index: number, item: T): T[] {
  const next = [...list]
  next.splice(Math.min(Math.max(index, 0), next.length), 0, item)
  return next
}

/**
 * 把 YAML 文本解析成 deploy runner 的输入 —— **只做语法层**校验：
 * 平台不解析部署描述的语义（§10.1），前端也只保证"它是一段合法 YAML 映射"。
 */
export function parseDeployInput(text: string): { error: string | null; pos: YamlEditorError | null } {
  if (!text.trim()) return { error: null, pos: null } // 空输入交给后端按 runner 契约校验（400）
  try {
    const parsed = parseYaml(text)
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: '部署描述必须是一个 YAML 映射（model / replicas / resources…）', pos: { line: 1, col: 1 } }
    }
    return { error: null, pos: null }
  } catch (e) {
    // YAMLParseError 带 linePos[0] = { line, col }：编辑器靠它画红色波浪 + gutter 圆点
    const first = (e as { linePos?: Array<{ line: number; col: number }> }).linePos?.[0]
    return {
      error: `YAML 语法错误：${(e as Error).message}`,
      pos: first ? { line: first.line, col: first.col } : { line: 1, col: 1 },
    }
  }
}

/**
 * 主列卡片的统一分段标题：小号等宽序号 + 标题 + 一句说明。
 * 旧版把「01 · 选择服务来源」整串塞进卡头标题（字重和正文一样粗），章节像贴上去的标签；
 * 现在序号收进一个 24px 的浅描边圆点，标题与说明各归其位。
 */
export function SectionHeader({ step, title, description }: { step: string; title: string; description?: string }) {
  return (
    <header className="flex flex-wrap items-start gap-3 border-b border-line-soft px-5 py-4">
      <span
        aria-hidden
        className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full border border-line bg-surface-2 font-mono text-2xs font-medium leading-none tabular-nums text-fg-3"
      >
        {step}
      </span>
      <div className="min-w-0 flex-1">
        <h2 className="text-base font-semibold leading-6 tracking-[-0.012em] text-fg">{title}</h2>
        {description ? <p className="mt-0.5 text-xs leading-[19px] text-fg-3">{description}</p> : null}
      </div>
    </header>
  )
}
