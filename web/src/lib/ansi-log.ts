/**
 * 终端日志的轻量 ANSI / 回车 / 退格解析（纯函数，无第三方依赖）。
 *
 * 只负责「把原始日志变成可画的样式段 + 纯文本」：
 *  - SGR：前景 / 背景 16 色、粗体、斜体、下划线、重置；
 *  - `\r` 回到行首覆盖、`\b` 退格（tqdm 进度行），后续字符写回当前行；
 *  - SGR 状态跨行延续，调用方把上一段返回的 `finalState` 传给下一段即可跨 entry 延续；
 *  - 不完整的转义序列（块边界被截断）原样保留为普通文本，不吞掉后面的字。
 *
 * 颜色只存 ANSI 编号 0–15，具体色值由日志主题 CSS 变量决定（见 index.css 的 `.log-terminal`）。
 */
export interface AnsiStyle {
  /** 0–7 标准色，8–15 亮色；null 表示使用主题默认前景 */
  fg: number | null
  /** 0–7 标准背景，8–15 亮背景；null 表示透明（沿用主题底） */
  bg: number | null
  bold: boolean
  italic: boolean
  underline: boolean
}

export interface AnsiSegment {
  text: string
  style: AnsiStyle
}

export interface AnsiLine {
  segments: AnsiSegment[]
  /** 去掉转义、按终端语义处理过回车 / 退格后的纯文本（筛选与语义着色都基于它） */
  plain: string
  /** 该行结束时的 SGR 状态 */
  style: AnsiStyle
}

export interface ParsedAnsiLog {
  lines: AnsiLine[]
  finalState: AnsiStyle
}

export function emptyAnsiStyle(): AnsiStyle {
  return { fg: null, bg: null, bold: false, italic: false, underline: false }
}

export function isDefaultAnsiStyle(style: AnsiStyle): boolean {
  return style.fg === null && style.bg === null && !style.bold && !style.italic && !style.underline
}

function sameStyle(a: AnsiStyle, b: AnsiStyle): boolean {
  return a.fg === b.fg && a.bg === b.bg && a.bold === b.bold && a.italic === b.italic && a.underline === b.underline
}

function cloneStyle(style: AnsiStyle): AnsiStyle {
  return { ...style }
}

/** 应用一条 SGR（`ESC [ params m`）。未知代码忽略；38/48 扩展色跳过参数，不当成 16 色。 */
function applySgr(style: AnsiStyle, params: string): AnsiStyle {
  const codes = params === '' ? [0] : params.split(';').map((part) => (part === '' ? 0 : Number(part)))
  let next = cloneStyle(style)
  for (let index = 0; index < codes.length; index += 1) {
    const code = codes[index]
    if (code === undefined || !Number.isFinite(code)) continue
    if (code === 0) next = emptyAnsiStyle()
    else if (code === 1) next.bold = true
    else if (code === 3) next.italic = true
    else if (code === 4) next.underline = true
    else if (code === 22) next.bold = false
    else if (code === 23) next.italic = false
    else if (code === 24) next.underline = false
    else if (code === 39) next.fg = null
    else if (code === 49) next.bg = null
    else if (code >= 30 && code <= 37) next.fg = code - 30
    else if (code >= 90 && code <= 97) next.fg = code - 90 + 8
    else if (code >= 40 && code <= 47) next.bg = code - 40
    else if (code >= 100 && code <= 107) next.bg = code - 100 + 8
    else if (code === 38 || code === 48) {
      // 扩展色：`38;5;n` / `38;2;r;g;b` 不是 16 色模式的一部分；跳过参数，别把 n 当成别的 SGR。
      const mode = codes[index + 1]
      if (mode === 5) index += 2
      else if (mode === 2) index += 4
      else if (mode !== undefined) index += 1
    }
  }
  return next
}

type EscapeResult = { kind: 'sequence'; end: number; params?: string; sgr: boolean } | { kind: 'incomplete'; end: number }

/**
 * 从 `start`（指向 ESC）识别一个转义序列。`end` 是序列最后一个字符的下标 + 1。
 * 找不到合法终止符时返回 incomplete：`end` 指向这段残缺序列的末尾（遇到换行等非法字符前），
 * 调用方把 `[start, end)` 原样当普通文本输出。
 */
function readEscape(text: string, start: number): EscapeResult {
  const next = text[start + 1]
  if (next === undefined) return { kind: 'incomplete', end: start + 1 }

  if (next === '[') {
    let index = start + 2
    while (index < text.length) {
      const code = text.charCodeAt(index)
      if (code >= 0x30 && code <= 0x3f) index += 1
      else break
    }
    const paramsEnd = index
    while (index < text.length) {
      const code = text.charCodeAt(index)
      if (code >= 0x20 && code <= 0x2f) index += 1
      else break
    }
    if (index < text.length) {
      const final = text.charCodeAt(index)
      if (final >= 0x40 && final <= 0x7e) {
        const sgr = text[index] === 'm' && index === paramsEnd
        return { kind: 'sequence', end: index + 1, params: text.slice(start + 2, paramsEnd), sgr }
      }
    }
    return { kind: 'incomplete', end: index }
  }

  if (next === ']') {
    // OSC（标题 / 超链接）：到 BEL 或 ST（ESC \）为止；遇到换行视为未终止。
    let index = start + 2
    while (index < text.length) {
      const char = text[index]
      if (char === '\x07') return { kind: 'sequence', end: index + 1, sgr: false }
      if (char === '\x1b' && text[index + 1] === '\\') return { kind: 'sequence', end: index + 2, sgr: false }
      if (char === '\n' || char === '\r') return { kind: 'incomplete', end: index }
      index += 1
    }
    return { kind: 'incomplete', end: text.length }
  }

  if (next.charCodeAt(0) >= 0x20 && next.charCodeAt(0) <= 0x2f) {
    let index = start + 1
    while (index < text.length) {
      const code = text.charCodeAt(index)
      if (code >= 0x20 && code <= 0x2f) index += 1
      else break
    }
    if (index < text.length) {
      const final = text.charCodeAt(index)
      if (final >= 0x30 && final <= 0x7e) return { kind: 'sequence', end: index + 1, sgr: false }
    }
    return { kind: 'incomplete', end: index }
  }

  const nextCode = next.charCodeAt(0)
  if (nextCode >= 0x30 && nextCode <= 0x7e) return { kind: 'sequence', end: start + 2, sgr: false }

  // ESC 后面跟控制字符 / 非 ASCII：ESC 自身保留，后面字符继续正常处理。
  return { kind: 'incomplete', end: start + 1 }
}

/** 解析一段带 ANSI / 回车的文本；`initialState` 用于跨 entry 延续 SGR。 */
export function parseAnsiLines(text: string, initialState: AnsiStyle = emptyAnsiStyle()): ParsedAnsiLog {
  if (!text) return { lines: [], finalState: cloneStyle(initialState) }

  let style = cloneStyle(initialState)
  let cells: Array<{ char: string; style: AnsiStyle }> = []
  let cursor = 0
  let finalState = style
  const lines: AnsiLine[] = []

  const pushChar = (char: string) => {
    const cell = { char, style }
    if (cursor < cells.length) cells[cursor] = cell
    else cells.push(cell)
    cursor += 1
  }

  const flush = () => {
    const segments: AnsiSegment[] = []
    for (const cell of cells) {
      const previous = segments[segments.length - 1]
      if (previous && sameStyle(previous.style, cell.style)) previous.text += cell.char
      else segments.push({ text: cell.char, style: cloneStyle(cell.style) })
    }
    const plain = cells.map((cell) => cell.char).join('')
    lines.push({ segments, plain, style: cloneStyle(style) })
    cells = []
    cursor = 0
  }

  let index = 0
  while (index < text.length) {
    const char = text.charAt(index)

    if (char === '\n') {
      flush()
      index += 1
      continue
    }
    if (char === '\r') {
      if (text[index + 1] === '\n') {
        flush()
        index += 2
      } else {
        cursor = 0
        index += 1
      }
      continue
    }
    if (char === '\b') {
      cursor = Math.max(0, cursor - 1)
      index += 1
      continue
    }
    if (char === '\x1b') {
      const escape = readEscape(text, index)
      if (escape.kind === 'sequence') {
        if (escape.sgr) style = applySgr(style, escape.params ?? '')
        finalState = style
        index = escape.end
        continue
      }
      // 不完整转义：原样保留这些字符（ESC 自身不丢），后面继续按普通文本处理。
      for (let at = index; at < escape.end; at += 1) pushChar(text.charAt(at))
      index = escape.end
      continue
    }
    if (char === '\t') {
      pushChar(char)
      index += 1
      continue
    }
    const code = char.charCodeAt(0)
    if ((code < 0x20 && char !== '\t') || code === 0x7f) {
      // 其余 C0 控制字符（铃声等）不显示，也不占列。
      index += 1
      continue
    }
    pushChar(char)
    index += 1
  }

  // 与 `text.split('\n')` 同构：末尾没有换行也有一行；以换行结尾则最后是一个空行。
  flush()
  finalState = style
  return { lines, finalState }
}

/**
 * 只去掉完整的 ANSI 转义序列（不处理回车 / 退格，也不吞掉不完整的转义）。
 * 展示与筛选优先用 `parseAnsiLines(...).lines[].plain`，那里同时处理了 `\r` / `\b`。
 */
export function stripAnsi(text: string): string {
  let out = ''
  let index = 0
  while (index < text.length) {
    if (text[index] !== '\x1b') {
      out += text[index]
      index += 1
      continue
    }
    const escape = readEscape(text, index)
    if (escape.kind === 'sequence') {
      index = escape.end
    } else {
      for (let at = index; at < escape.end; at += 1) out += text[at]
      index = escape.end
    }
  }
  return out
}

/** 按纯文本字符下标切出后面的样式段（行首时间戳高亮用）。 */
export function sliceAnsiSegments(segments: AnsiSegment[], start: number): AnsiSegment[] {
  if (start <= 0) return segments
  const out: AnsiSegment[] = []
  let offset = 0
  for (const segment of segments) {
    const end = offset + segment.text.length
    if (end <= start) {
      offset = end
      continue
    }
    const from = Math.max(0, start - offset)
    if (from < segment.text.length) out.push({ text: segment.text.slice(from), style: segment.style })
    offset = end
  }
  return out
}
