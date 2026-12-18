import type { SkillFileInput } from '@/api/types'
import { MAX_SKILL_ZIP_BYTES, unzipBytes } from './zip'

/**
 * 从上传的 ZIP / 文件夹读取标准 Agent Skills 包（D-96 / D-100）：
 * 根目录（或单层包装目录）下有 SKILL.md，其余文本文件作为附加文件；
 * 忽略 __MACOSX / .DS_Store / Thumbs.db；拒绝路径越界、二进制、超限（保存接口还会再权威校验）。
 */
export interface ImportedSkillPackage {
  skillMd: string
  files: SkillFileInput[]
}

const FILE_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/

function ignoredPath(path: string): boolean {
  const base = path.split('/').pop() ?? path
  return path === '__MACOSX' || path.startsWith('__MACOSX/') || base === '.DS_Store' || base === 'Thumbs.db'
}

function safePath(path: string): boolean {
  return (
    path.length <= 255 &&
    FILE_PATH_RE.test(path) &&
    path.split('/').every((segment) => segment !== '.' && segment !== '..')
  )
}

function assembleSkillEntries(raw: Array<{ path: string; data: Uint8Array }>): ImportedSkillPackage {
  const entries = raw
    .map((entry) => ({ ...entry, path: entry.path.replace(/\\/g, '/').replace(/^\/+/, '') }))
    .filter((entry) => entry.path !== '' && !ignoredPath(entry.path))

  // 允许根目录直接是 SKILL.md（Argus 下载的包），也允许 GitHub 常见的单层包装目录 foo/SKILL.md。
  const rootSkill = entries.filter((entry) => entry.path === 'SKILL.md')
  let prefix = ''
  if (rootSkill.length === 0) {
    const prefixes = new Set(
      entries
        .filter((entry) => /^[^/]+\/SKILL\.md$/.test(entry.path))
        .map((entry) => entry.path.slice(0, -'SKILL.md'.length)),
    )
    if (prefixes.size > 1) {
      throw new Error('ZIP / 文件夹内有多个顶层目录都含 SKILL.md，无法确定要导入哪个 Skill 包')
    }
    prefix = [...prefixes][0] ?? ''
  }
  if (prefix === '' && rootSkill.length === 0) {
    throw new Error('找不到 SKILL.md（标准 Skill 包需要根目录或单层目录下的 SKILL.md）')
  }

  const decoder = new TextDecoder('utf-8', { fatal: true })
  const decodeText = (data: Uint8Array, path: string): string | null => {
    try {
      const text = decoder.decode(data)
      if (text.includes('\u0000')) return null
      return text
    } catch {
      void path
      return null
    }
  }
  const encodeBase64 = (data: Uint8Array): string => {
    let binary = ''
    const chunk = 0x8000
    for (let i = 0; i < data.length; i += chunk) {
      binary += String.fromCharCode(...data.subarray(i, i + chunk))
    }
    return btoa(binary)
  }

  let skillMd: string | null = null
  let totalBytes = 0
  const files: SkillFileInput[] = []
  for (const entry of entries) {
    if (prefix && !entry.path.startsWith(prefix)) continue
    const path = prefix ? entry.path.slice(prefix.length) : entry.path
    if (!path) continue
    if (path === 'SKILL.md') {
      if (skillMd !== null) throw new Error('包内有重复的 SKILL.md')
      if (entry.data.length > 200 * 1024) throw new Error('SKILL.md 超过 200 KiB 上限')
      totalBytes += entry.data.length
      const decoded = decodeText(entry.data, path)
      if (decoded === null) throw new Error('SKILL.md 必须是 UTF-8 文本文件（不能含 NUL 字节）')
      skillMd = decoded
      continue
    }
    if (!safePath(path)) throw new Error(`包内有非法文件路径：${path}`)
    totalBytes += entry.data.length
    if (totalBytes > 10 * 1024 * 1024) throw new Error('Skill 包总大小超过 10 MiB 上限（SKILL.md + 附加文件）')
    const text = decodeText(entry.data, path)
    if (text !== null) files.push({ path, content: text })
    else files.push({ path, content: encodeBase64(entry.data), encoding: 'base64' })
  }
  if (skillMd === null) throw new Error('缺少根目录 SKILL.md')
  if (totalBytes > 10 * 1024 * 1024) throw new Error('Skill 包总大小超过 10 MiB 上限（SKILL.md + 附加文件）')
  files.sort((a, b) => a.path.localeCompare(b.path))
  return { skillMd, files }
}

export async function importSkillZip(input: ArrayBuffer): Promise<ImportedSkillPackage> {
  if (input.byteLength > MAX_SKILL_ZIP_BYTES) throw new Error('ZIP 文件超过 11 MiB 上传上限')
  return assembleSkillEntries(await unzipBytes(input))
}

/** 从 <input webkitdirectory> 选择的文件夹文件读取（相对路径来自 webkitRelativePath）。 */
export async function importSkillFolderFiles(files: File[]): Promise<ImportedSkillPackage> {
  const total = files.reduce((n, file) => n + file.size, 0)
  if (total > 10 * 1024 * 1024) throw new Error('Skill 包总大小超过 10 MiB 上限（SKILL.md + 附加文件）')
  const entries: Array<{ path: string; data: Uint8Array }> = []
  for (const file of files) {
    const path = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
    entries.push({ path, data: new Uint8Array(await file.arrayBuffer()) })
  }
  return assembleSkillEntries(entries)
}
