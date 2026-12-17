#!/usr/bin/env node
// Research prototype: a small incremental, line-oriented terminal model.
// It is deliberately NOT production code; it tests whether the sequences used
// by AISBench/tqdm (CR, LF, BS, CSI cursor-up/down, erase-line, SGR) are enough
// to keep a single logical progress row (or a two-row AISBench ProgressBar)
// updating in place while bytes arrive in arbitrary chunks.
//
// Run:
//   node docs/research/tqdm-streaming/prototype-terminal.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(here, 'fixtures')

export class LineTerminal {
  constructor() {
    this.rows = [[{ ch: ' ' }]]
    this.row = 0
    this.col = 0
    this.pending = ''
  }

  ensure(row = this.row) {
    while (this.rows.length <= row) this.rows.push([])
    return this.rows[row]
  }

  put(ch) {
    const cells = this.ensure()
    while (cells.length < this.col) cells.push({ ch: ' ' })
    this.cellsAt(cells, this.col).ch = ch
    this.col += 1
  }

  cellsAt(cells, col) {
    if (!cells[col]) cells[col] = { ch: ' ' }
    return cells[col]
  }

  eraseLine(mode) {
    const cells = this.ensure()
    if (mode === 2) {
      this.rows[this.row] = []
    } else if (mode === 1) {
      for (let col = 0; col <= this.col; col += 1) this.cellsAt(cells, col).ch = ' '
    } else {
      cells.length = Math.min(cells.length, this.col)
    }
  }

  eraseDisplay(mode) {
    if (mode === 2) {
      this.rows = [[]]
      this.row = 0
      this.col = 0
      return
    }
    if (mode === 0) {
      this.eraseLine(0)
      this.rows.length = this.row + 1
    } else if (mode === 1) {
      this.rows.slice(0, this.row).forEach((cells) => cells.fill({ ch: ' ' }))
      this.eraseLine(1)
    }
  }

  handleCsi(rawParams, final) {
    const params = rawParams.replace(/^[?]/, '').split(';').map((part) => Number(part) || 0)
    const first = params[0] || 1
    switch (final) {
      case 'A':
        this.row = Math.max(0, this.row - first)
        break
      case 'B':
        this.row += first
        this.ensure()
        break
      case 'C':
        this.col += first
        break
      case 'D':
        this.col = Math.max(0, this.col - first)
        break
      case 'E':
        this.row += first
        this.col = 0
        this.ensure()
        break
      case 'F':
        this.row = Math.max(0, this.row - first)
        this.col = 0
        break
      case 'G':
        this.col = Math.max(0, (params[0] || 1) - 1)
        break
      case 'K':
        this.eraseLine(params[0] || 0)
        break
      case 'J':
        this.eraseDisplay(params[0] || 0)
        break
      // SGR (m) and other mode/title sequences do not move the cursor or change
      // plain text. Styling cells is intentionally left to production code.
      default:
        break
    }
  }

  /** Feed decoded text; state survives arbitrary chunk boundaries. */
  feed(text) {
    const input = this.pending + text
    this.pending = ''
    let index = 0
    while (index < input.length) {
      const ch = input[index]
      if (ch === '\x1b') {
        const next = input[index + 1]
        if (next === undefined) {
          this.pending = input.slice(index)
          break
        }
        if (next === '[') {
          let cursor = index + 2
          while (cursor < input.length) {
            const code = input.charCodeAt(cursor)
            if (code >= 0x30 && code <= 0x3f) cursor += 1
            else break
          }
          const paramsEnd = cursor
          while (cursor < input.length) {
            const code = input.charCodeAt(cursor)
            if (code >= 0x20 && code <= 0x2f) cursor += 1
            else break
          }
          if (cursor >= input.length) {
            this.pending = input.slice(index)
            break
          }
          this.handleCsi(input.slice(index + 2, paramsEnd), input[cursor])
          index = cursor + 1
          continue
        }
        if (next === ']') {
          let cursor = index + 2
          let end = -1
          while (cursor < input.length) {
            if (input[cursor] === '\x07') {
              end = cursor + 1
              break
            }
            if (input[cursor] === '\x1b' && input[cursor + 1] === '\\') {
              end = cursor + 2
              break
            }
            cursor += 1
          }
          if (end < 0) {
            this.pending = input.slice(index)
            break
          }
          index = end
          continue
        }
        // Other two-byte ESC sequence.
        index += 2
        continue
      }
      if (ch === '\r') {
        this.col = 0
      } else if (ch === '\n') {
        // Argus consumes line-oriented logs, not a PTY with ONLCR. Treat LF as
        // newline + column 0, like a log reader/CRLF terminal.
        this.row += 1
        this.col = 0
        this.ensure()
      } else if (ch === '\b') {
        this.col = Math.max(0, this.col - 1)
      } else if (ch === '\t') {
        this.col = (Math.floor(this.col / 8) + 1) * 8
      } else {
        const code = ch.charCodeAt(0)
        if (code >= 0x20 && code !== 0x7f) this.put(ch)
      }
      index += 1
    }
    return this.displayRows()
  }

  /** Logical rows as shown after in-place terminal updates. */
  displayRows() {
    const out = this.rows.map((cells) => cells.map((cell) => cell.ch).join('').replace(/\s+$/, ''))
    while (out.length > 1 && out.at(-1) === '') out.pop()
    return out
  }

  nonEmptyRows() {
    return this.displayRows().filter((line) => line !== '')
  }
}

function feedString(text, chunkSizes) {
  const term = new LineTerminal()
  let index = 0
  let turn = 0
  let rows = term.feed('')
  while (index < text.length) {
    const size = chunkSizes[turn % chunkSizes.length]
    rows = term.feed(text.slice(index, index + size))
    index += size
    turn += 1
  }
  return { term, rows }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const monitor = fs.readFileSync(path.join(fixtures, 'monitor.raw'), 'utf8')
  const twoRows = fs.readFileSync(path.join(fixtures, 'two-rows.raw'), 'utf8')
  const cases = { 'monitor.raw': monitor, 'two-rows.raw': twoRows }
  const result = {}
  for (const [name, text] of Object.entries(cases)) {
    const whole = feedString(text, [text.length + 1])
    const incremental = feedString(text, [1, 2, 3, 5, 7, 11, 13])
    result[name] = {
      rows: whole.term.nonEmptyRows(),
      nonEmptyRowCount: whole.term.nonEmptyRows().length,
      matchesIncremental1: JSON.stringify(whole.rows) === JSON.stringify(incremental.rows),
    }
  }

  // Replay revisions one at a time: a tqdm bar must mutate an existing row,
  // not append a new row for every revision.
  const snapshots = monitor.split(/\r(?=\S)/).filter(Boolean)
  const term = new LineTerminal()
  const replay = []
  for (const snapshot of snapshots) {
    term.feed(snapshot)
    replay.push({ percent: snapshot.match(/(\d+)%/)?.[1], rows: term.nonEmptyRows().length })
  }
  result.monitorRevisions = { count: replay.length, observedRowCounts: [...new Set(replay.map((x) => x.rows))], steps: replay }
  console.log(JSON.stringify(result, null, 2))
}
