#!/usr/bin/env node
// Feed the real tqdm captures through Argus's current production parser, and
// through the two runner-side transformations that precede the parser.
//
// Run with Node >= 24 (it imports the production .ts modules via type stripping):
//   node docs/research/tqdm-streaming/analyze.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseAnsiLines } from '../../../web/src/lib/ansi-log.ts'
import { countFoldedRevisions, isTqdmProgressLine } from '../../../web/src/lib/log-text.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(here, 'fixtures')

/**
 * Mirror run_acc.py:854-868 / run_perf.py:790-806 on the Linux runner image.
 * Both workers remove every CSI sequence, split on CR, and turn every non-empty
 * revision into its own newline-terminated line before writing platform stdout.
 */
function flattenForPlatform(rawBytes) {
  let text = rawBytes.toString('utf8')
  text = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  let out = ''
  for (const piece of text.replace(/\r\n/g, '\n').split('\r')) {
    if (piece.trim()) out += `${piece.replace(/\s+$/, '')}\n`
  }
  return out
}

function describe(name, text) {
  const parsed = parseAnsiLines(text)
  const visible = parsed.lines.filter((line) => line.plain.length > 0)
  const progress = visible.filter((line) => isTqdmProgressLine(line.plain))
  return {
    name,
    bytes: Buffer.byteLength(text),
    cr: (text.match(/\r/g) ?? []).length,
    progressRowsMatched: progress.length,
    parsedRows: visible.length,
    foldedRevisions: countFoldedRevisions(text),
    lastProgressRow: progress.at(-1)?.plain ?? null,
    nonEmptyRowsSample: visible.slice(0, 12).map((line) => line.plain),
    tailSample: visible.slice(-5).map((line) => line.plain),
  }
}

const monitorRaw = fs.readFileSync(path.join(fixtures, 'monitor.raw'))
const twoRowsRaw = fs.readFileSync(path.join(fixtures, 'two-rows.raw'))
const monitorFlat = flattenForPlatform(monitorRaw)
const twoRowsFlat = flattenForPlatform(twoRowsRaw)

const result = [
  describe('raw / monitor (what prefix + tee preserves)', monitorRaw.toString('utf8')),
  describe('flattened / monitor (what acc + perf put on platform stdout)', monitorFlat),
  describe('raw / two rows (what prefix + tee preserves)', twoRowsRaw.toString('utf8')),
  describe('flattened / two rows (what acc + perf put on platform stdout)', twoRowsFlat),
]

console.log(JSON.stringify(result, null, 2))
