import type { HTMLAttributes, ReactNode } from 'react'
import { ArrowDown } from 'lucide-react'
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

/** 画 ANSI 样式段；纯默认样式的段直接输出文本，避免给长日志每行都套 span。 */
export function AnsiText({ segments }: { segments: readonly AnsiSegment[] }) {
  if (segments.length === 0) return null
  const only = segments.length === 1 ? segments[0] : undefined
  if (only && isPlain(only.style)) return <>{only.text}</>
  return (
    <>
      {segments.map((segment, index) =>
        isPlain(segment.style) ? (
          <span key={index}>{segment.text}</span>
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
            {segment.text}
          </span>
        ),
      )}
    </>
  )
}

export function AnsiLineContent({ line }: { line: AnsiLine }) {
  return <AnsiText segments={line.segments} />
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
  return (
    <div
      {...rest}
      data-log-theme={prefs.theme}
      data-theme={prefs.theme}
      data-log-wrap={prefs.wrap ? 'on' : 'off'}
      className={cn('log-terminal font-mono', className)}
      style={{ fontSize: `${prefs.fontSize}px`, lineHeight: `${Math.round(prefs.fontSize * 1.65)}px` }}
    >
      {children}
    </div>
  )
}

/** 日志行外壳：可选行号 + 自动换行 / 横向滚动开关。 */
export function LogLineRow({
  showLineNumbers,
  wrap,
  lineNumber,
  lineNumberWidthCh = 2,
  lineNumberTestId,
  testId,
  markerTone,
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
      className={cn('flex', wrap ? 'w-full' : 'w-max min-w-full', className)}
    >
      {showLineNumbers ? (
        <span
          aria-hidden="true"
          data-testid={lineNumberTestId}
          className="log-line-no sticky left-0 z-[1] shrink-0 select-none bg-terminal pr-3 text-right tabular-nums"
          style={{ width: `${Math.max(2, lineNumberWidthCh)}ch` }}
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
