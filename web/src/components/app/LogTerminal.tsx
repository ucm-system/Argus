import type { HTMLAttributes, ReactNode } from 'react'
import { ArrowDown } from 'lucide-react'
import { useTheme } from '@/hooks/use-theme'
import type { AnsiLine, AnsiSegment, AnsiStyle } from '@/lib/ansi-log'
import type { LogViewPrefs } from '@/lib/log-view-prefs'
import { cn } from '@/lib/utils'

/** 一段 ANSI 样式 → 内联样式；颜色取 `.log-terminal` 主题里的 CSS 变量。 */
export function ansiStyleToCss(style: AnsiStyle) {
  const css: Record<string, string> = {}
  if (style.fg !== null) css.color = `var(--ansi-fg-${style.fg})`
  if (style.bg !== null) css.backgroundColor = `var(--ansi-bg-${style.bg})`
  if (style.bold) css.fontWeight = '700'
  if (style.italic) css.fontStyle = 'italic'
  if (style.underline) css.textDecoration = 'underline'
  return css
}

function isPlain(style: AnsiStyle): boolean {
  return style.fg === null && style.bg === null && !style.bold && !style.italic && !style.underline
}

/** 大小写不敏感高亮匹配词；无匹配或空串直接返回原文，不新增多余节点。 */
function renderHighlighted(text: string, highlight?: string): ReactNode {
  if (!highlight) return text
  const needle = highlight.toLowerCase()
  const lower = text.toLowerCase()
  let index = lower.indexOf(needle)
  if (index === -1) return text
  const parts: ReactNode[] = []
  let cursor = 0
  let key = 0
  while (index !== -1) {
    if (index > cursor) parts.push(text.slice(cursor, index))
    parts.push(
      <mark key={key++} className="log-match">
        {text.slice(index, index + highlight.length)}
      </mark>,
    )
    cursor = index + highlight.length
    index = lower.indexOf(needle, cursor)
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}

/** 画 ANSI 样式段；纯默认样式的段直接输出文本，避免给长日志每行都套 span。 */
export function AnsiText({ segments, highlight }: { segments: readonly AnsiSegment[]; highlight?: string }) {
  if (segments.length === 0) return null
  const only = segments.length === 1 ? segments[0] : undefined
  if (only && isPlain(only.style)) return <>{renderHighlighted(only.text, highlight)}</>
  return (
    <>
      {segments.map((segment, index) =>
        isPlain(segment.style) ? (
          <span key={index}>{renderHighlighted(segment.text, highlight)}</span>
        ) : (
          <span
            key={index}
            data-ansi-fg={segment.style.fg ?? undefined}
            data-ansi-bg={segment.style.bg ?? undefined}
            className={cn(
              segment.style.bold && 'font-bold',
              segment.style.italic && 'italic',
              segment.style.underline && 'underline',
            )}
            style={ansiStyleToCss(segment.style)}
          >
            {renderHighlighted(segment.text, highlight)}
          </span>
        ),
      )}
    </>
  )
}

export function AnsiLineContent({ line, highlight }: { line: AnsiLine; highlight?: string }) {
  return <AnsiText segments={line.segments} highlight={highlight} />
}

/**
 * 终端主题外壳：亮 / 暗主题由 data-log-theme 选色，字号与行高从这里继承。
 * 工具条、页签留在外壳外面，继续用站点语义色。
 */
export function LogTerminalFrame({
  prefs,
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { prefs: LogViewPrefs }) {
  const { isDark } = useTheme()
  const effectiveTheme = prefs.theme === 'auto' ? (isDark ? 'argus-dark' : 'github-light') : prefs.theme
  return (
    <div
      {...rest}
      data-log-theme={effectiveTheme}
      data-theme={effectiveTheme}
      data-log-wrap={prefs.wrap ? 'on' : 'off'}
      className={cn('log-terminal font-mono', className)}
      style={{ fontSize: `${prefs.fontSize}px`, lineHeight: `${Math.round(prefs.fontSize * 1.65)}px` }}
    >
      {children}
    </div>
  )
}

export type LogRowTone = 'error' | 'warn' | 'ok'

/** 日志行外壳：可选行号（带右侧细分隔线）+ 自动换行 / 横向滚动开关 + 柔和级别微底色与行 hover。 */
export function LogLineRow({
  showLineNumbers,
  wrap,
  lineNumber,
  lineNumberWidthCh = 2,
  lineNumberTestId,
  testId,
  markerTone,
  rowTone,
  progress = false,
  className,
  contentClassName,
  children,
}: {
  showLineNumbers: boolean
  wrap: boolean
  lineNumber?: number
  lineNumberWidthCh?: number
  lineNumberTestId?: string
  testId?: string
  markerTone?: string | null
  rowTone?: LogRowTone
  progress?: boolean
  className?: string
  contentClassName?: string
  children: ReactNode
}) {
  return (
    <div
      data-testid={testId}
      data-marker-tone={markerTone ?? undefined}
      data-log-progress={progress ? 'tqdm' : undefined}
      className={cn(
        'flex rounded-[3px] px-1.5 -mx-1.5 transition-colors duration-75 hover:bg-terminal-fg/[0.045]',
        wrap ? 'w-full' : 'w-max min-w-full',
        rowTone === 'error' && 'border-l-2 border-log-error/80 bg-[color-mix(in_oklab,var(--log-error)_10%,transparent)] pl-2',
        rowTone === 'warn' && 'border-l-2 border-log-warn/80 bg-[color-mix(in_oklab,var(--log-warn)_9%,transparent)] pl-2',
        className,
      )}
    >
      {showLineNumbers ? (
        <span
          aria-hidden="true"
          data-testid={lineNumberTestId}
          className="log-line-no sticky left-0 z-[1] mr-3 shrink-0 select-none border-r border-terminal-fg/10 bg-terminal pr-2.5 text-right tabular-nums"
          style={{ width: `${Math.max(2, lineNumberWidthCh) + 1}ch` }}
        >
          {lineNumber}
        </span>
      ) : null}
      <div className={cn('min-w-0', wrap ? 'flex-1 whitespace-pre-wrap break-words' : 'whitespace-pre', contentClassName)}>
        {children}
      </div>
    </div>
  )
}

/** 暂停跟随时，终端右下角的未读提示：点击恢复跟随并回到底部。 */
export function LogNewLinesButton({
  count,
  onResume,
  testId,
  className,
}: {
  count: number
  onResume: () => void
  testId?: string
  className?: string
}) {
  if (count <= 0) return null
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onResume}
      className={cn(
        'absolute bottom-3 right-3 z-[2] inline-flex h-8 items-center gap-1.5 rounded-full border border-primary/30 bg-primary px-3 text-xs font-medium text-primary-fg shadow-overlay outline-none transition-colors duration-150 hover:bg-primary/90 focus-visible:ring-[3px] focus-visible:ring-ring/50',
        className,
      )}
    >
      <ArrowDown className="size-3.5" aria-hidden />
      {count} 条新日志
    </button>
  )
}
