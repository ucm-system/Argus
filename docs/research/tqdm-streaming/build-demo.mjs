#!/usr/bin/env node
// Build the self-contained research demo (works from file://, no server).
//   node docs/research/tqdm-streaming/build-demo.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(here, 'fixtures')

function flatten(rawBytes) {
  let text = rawBytes.toString('utf8')
  text = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  let out = ''
  for (const piece of text.replace(/\r\n/g, '\n').split('\r')) {
    if (piece.trim()) out += `${piece.replace(/\s+$/, '')}\n`
  }
  return out
}

const data = {}
for (const [key, name] of [
  ['monitor', 'monitor.raw'],
  ['two', 'two-rows.raw'],
]) {
  const raw = fs.readFileSync(path.join(fixtures, name))
  data[key] = { raw: raw.toString('utf8'), flat: flatten(raw) }
}

const modelSource = fs.readFileSync(path.join(here, 'prototype-terminal.mjs'), 'utf8')
const start = modelSource.indexOf('export class LineTerminal')
const end = modelSource.indexOf('function feedString')
if (start < 0 || end < 0) throw new Error('prototype-terminal.mjs 结构变了，无法提取 LineTerminal')
const model = modelSource.slice(start, end).replace('export class LineTerminal', 'class LineTerminal')

let html = fs.readFileSync(path.join(here, 'demo-template.html'), 'utf8')
html = html.replace('/*__DATA__*/', JSON.stringify(data).replace(/</g, '\\u003c'))
html = html.replace('/*__MODEL__*/', model)
fs.writeFileSync(path.join(here, 'demo.html'), html)
console.log(`wrote ${path.join(here, 'demo.html')} (${Buffer.byteLength(html)} bytes)`)
