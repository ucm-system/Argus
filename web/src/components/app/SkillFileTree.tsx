import { useMemo, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  FileArchive,
  FileCode,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
} from 'lucide-react'
import { formatBytes } from '@/lib/download'
import { cn } from '@/lib/utils'

export interface SkillTreeEntry {
  index: number
  path: string
  sizeBytes: number
  encoding?: 'utf-8' | 'base64'
  hasError?: boolean
}

interface TreeFolder {
  kind: 'folder'
  name: string
  fullPath: string
  children: TreeNode[]
  fileCount: number
}

interface TreeFile {
  kind: 'file'
  name: string
  entry: SkillTreeEntry
}

type TreeNode = TreeFolder | TreeFile

export function skillFileIcon(path: string, encoding?: 'utf-8' | 'base64') {
  if (encoding === 'base64') {
    return /\.(png|jpe?g|gif|webp|svg|ico)$/i.test(path) ? (
      <FileImage className="size-3.5 shrink-0 text-fg-3" aria-hidden />
    ) : (
      <FileArchive className="size-3.5 shrink-0 text-fg-3" aria-hidden />
    )
  }
  if (/\.(md|markdown|txt)$/i.test(path)) return <FileText className="size-3.5 shrink-0 text-fg-3" aria-hidden />
  return <FileCode className="size-3.5 shrink-0 text-fg-3" aria-hidden />
}

function buildTree(entries: SkillTreeEntry[]): TreeNode[] {
  interface MutableFolder {
    name: string
    fullPath: string
    folders: Map<string, MutableFolder>
    files: TreeFile[]
  }

  const root: MutableFolder = { name: '', fullPath: '', folders: new Map(), files: [] }

  for (const entry of entries) {
    const clean = entry.path.trim().replace(/^\/+/, '')
    if (!clean) {
      root.files.push({ kind: 'file', name: `未命名文件 #${entry.index + 1}`, entry })
      continue
    }
    const parts = clean.split('/').filter(Boolean)
    const fileName = parts.pop() ?? clean
    let cursor = root
    let prefix = ''
    for (const seg of parts) {
      prefix = prefix ? `${prefix}/${seg}` : seg
      let next = cursor.folders.get(seg)
      if (!next) {
        next = { name: seg, fullPath: prefix, folders: new Map(), files: [] }
        cursor.folders.set(seg, next)
      }
      cursor = next
    }
    cursor.files.push({ kind: 'file', name: fileName, entry })
  }

  const finalize = (folder: MutableFolder): { nodes: TreeNode[]; count: number } => {
    const folderNodes: TreeFolder[] = []
    let count = folder.files.length
    const sortedFolders = [...folder.folders.values()].sort((a, b) => a.name.localeCompare(b.name))
    for (const sub of sortedFolders) {
      const built = finalize(sub)
      count += built.count
      folderNodes.push({
        kind: 'folder',
        name: sub.name,
        fullPath: sub.fullPath,
        children: built.nodes,
        fileCount: built.count,
      })
    }
    const sortedFiles = [...folder.files].sort((a, b) => {
      if (a.entry.path === 'SKILL.md') return -1
      if (b.entry.path === 'SKILL.md') return 1
      return a.name.localeCompare(b.name)
    })
    return { nodes: [...folderNodes, ...sortedFiles], count }
  }

  return finalize(root).nodes
}

/**
 * Skill 包目录文件树：预览页与编辑页共用。
 * 文件夹默认展开且支持折叠；点击文件切换右侧预览/编辑面板。
 */
export function SkillFileTree({
  entries,
  selectedIndex,
  onSelect,
  testIdPrefix,
  itemTestIdPrefix,
  className,
}: {
  entries: SkillTreeEntry[]
  selectedIndex: number
  onSelect: (index: number) => void
  testIdPrefix?: string
  itemTestIdPrefix?: string
  className?: string
}) {
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({})
  const nodes = useMemo(() => buildTree(entries), [entries])

  const toggleDir = (fullPath: string) =>
    setCollapsedDirs((prev) => ({ ...prev, [fullPath]: !prev[fullPath] }))

  const renderNodes = (list: TreeNode[], depth: number) =>
    list.map((node) => {
      const indentPx = 8 + depth * 14
      if (node.kind === 'folder') {
        const closed = Boolean(collapsedDirs[node.fullPath])
        return (
          <div key={`dir:${node.fullPath}`} role="group">
            <button
              type="button"
              onClick={() => toggleDir(node.fullPath)}
              aria-expanded={!closed}
              style={{ paddingLeft: `${indentPx}px` }}
              className="flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-xs text-fg-2 transition-colors hover:bg-surface-2 hover:text-fg"
            >
              {closed ? (
                <ChevronRight className="size-3.5 shrink-0 text-fg-3" aria-hidden />
              ) : (
                <ChevronDown className="size-3.5 shrink-0 text-fg-3" aria-hidden />
              )}
              {closed ? (
                <Folder className="size-3.5 shrink-0 text-fg-3" aria-hidden />
              ) : (
                <FolderOpen className="size-3.5 shrink-0 text-primary" aria-hidden />
              )}
              <span className="min-w-0 flex-1 truncate font-mono font-medium">{node.name}</span>
              <span className="shrink-0 text-2xs tabular-nums text-fg-3">{node.fileCount}</span>
            </button>
            {!closed ? <div className="flex flex-col gap-0.5">{renderNodes(node.children, depth + 1)}</div> : null}
          </div>
        )
      }

      const { entry, name } = node
      const active = entry.index === selectedIndex
      return (
        <button
          key={`file:${entry.index}:${entry.path}`}
          type="button"
          onClick={() => onSelect(entry.index)}
          aria-pressed={active}
          data-testid={itemTestIdPrefix ? `${itemTestIdPrefix}-${entry.index}` : undefined}
          data-path={entry.path}
          title={entry.path || name}
          style={{ paddingLeft: `${indentPx + 14}px` }}
          className={cn(
            'flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-xs transition-colors outline-none',
            'focus-visible:ring-2 focus-visible:ring-ring/50',
            active
              ? 'bg-primary-weak font-medium text-fg shadow-[inset_2px_0_0_var(--color-primary)]'
              : 'text-fg-2 hover:bg-surface-2 hover:text-fg',
            entry.hasError && !active && 'text-danger-text',
          )}
        >
          {skillFileIcon(entry.path, entry.encoding)}
          <span className="min-w-0 flex-1 truncate font-mono">
            {name}
            {entry.path && entry.path !== name ? <span className="sr-only"> ({entry.path})</span> : null}
          </span>
          {entry.hasError ? (
            <span className="size-1.5 shrink-0 rounded-full bg-danger" aria-label="路径有误" />
          ) : null}
          <span className="shrink-0 text-2xs tabular-nums text-fg-3">{formatBytes(entry.sizeBytes)}</span>
        </button>
      )
    })

  return (
    <div
      data-testid={testIdPrefix}
      className={cn('flex flex-col gap-0.5 p-2', className)}
    >
      {renderNodes(nodes, 0)}
    </div>
  )
}
