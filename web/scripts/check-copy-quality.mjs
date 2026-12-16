#!/usr/bin/env node
/**
 * 用户可见文案质量检查（#366）。
 *
 * 只检查会被用户读到的文案：TSX 文本节点、字符串字面量、模板字符串文本。
 * 注释、导入路径、类型字面量、对象键、JSX 技术属性（className / data-testid / href …）
 * 不参与检查，避免把内部文档与实现细节误判成用户文案。
 *
 * 用法：
 *   node scripts/check-copy-quality.mjs            # 当前可改范围（默认跳过其他 Agent 正在处理的文件）
 *   node scripts/check-copy-quality.mjs --all      # 连同暂缓文件一起检查（合并后应达到 0）
 *   node scripts/check-copy-quality.mjs --json     # 额外输出机器可读的违规列表
 *
 * 退出码：发现违规为 1；全部通过为 0。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const srcRoot = join(webRoot, 'src')

/**
 * 这些文件已分给其他 Issue 的 Agent（#362）处理；本分支不能修改它们。
 * 默认检查跳过，合并前由 lead 去掉此清单或运行 `--all` 复核。
 */
const FROZEN_BY_OTHER_OWNERS = new Set([
  'src/components/app/TaskWorkspace.tsx',
  'src/components/app/RunnerResultPanel.tsx',
])

/** mock 数据是测试夹具，不是界面文案；真实文案以 src 中组件为准。 */
const FIXTURE_FILES = new Set(['src/api/mock.ts'])

const RULES = [
  { id: 'decision-id', label: '内部决策编号 D-xx', re: /\bD-\d+\b/ },
  { id: 'spec-section', label: '设计文档章节号 §N', re: /§\s*\d/ },
  { id: 'contract-id', label: '内部契约编号 C-x', re: /\bC-\d+(?:\.\d+)?\b/ },
  { id: 'issue-number', label: 'Issue / 票号', re: /(?:issue\s*#?\d+|票\s*#?\d+|#\d{1,4}\b)/i },
  { id: 'watchdog', label: '内部实现名 watchdog', re: /watchdog/i },
  { id: 'window-overrun', label: '内部行话「超窗」', re: /超窗/ },
  { id: 'replay-list', label: '内部行话「重放清单」', re: /重放清单/ },
  { id: 'appendix', label: '内部文档编号「附录 A–D」', re: /附录\s*[A-D]/ },
  { id: 'archive', label: '内部行话「落档」', re: /落档/ },
  { id: 'source-of-truth', label: '内部行话「真源」', re: /真源/ },
  { id: 'wrap-up', label: '内部行话「收口」', re: /收口/ },
  { id: 'execution-item', label: '内部行话「执行项」', re: /执行项/ },
  { id: 'system-step', label: '内部行话「系统步骤」', re: /系统步骤/ },
  { id: 'caliber', label: '内部行话「口径」', re: /口径/ },
  { id: 'minimal-loop', label: '内部行话「最小闭环」', re: /最小闭环/ },
  { id: 'persist', label: '内部行话「落库」', re: /落库/ },
  { id: 'evidence-verbatim', label: '内部行话「证据为原文」', re: /证据为原文/ },
  { id: 'slot', label: '内部术语「槽位」', re: /槽位/ },
  { id: 'lease', label: '内部术语「租约」', re: /租约/ },
  { id: 'schedulable', label: '内部术语「可调度」', re: /可调度/ },
  { id: 'supply', label: '内部术语「供给」', re: /供给/ },
  { id: 'placeholder', label: '内部行话「占位」', re: /占位(?!符)/ },
  { id: 'spec-first', label: '设计口吻「spec 先行」', re: /spec\s*先行/i },
  { id: 'agent-affinity', label: '内部定位「Agent 亲和」', re: /Agent\s*亲和/ },
  { id: 'punctuation', label: '标点拼接（。； / ；。 / 。。 / ；；）', re: /。；|；。|。。|；；/ },
]

/** JSX 属性中不是给用户读的技术属性；其余属性（title / aria-label / placeholder / alt 等）都要检查。 */
const TECHNICAL_JSX_ATTRS = new Set([
  'className', 'class', 'id', 'key', 'href', 'to', 'src', 'type', 'role', 'htmlFor', 'for',
  'target', 'rel', 'value', 'name', 'autoComplete', 'inputMode', 'pattern', 'method', 'action',
  'testId', 'testid', 'icon', 'tone', 'variant', 'size', 'as', 'side', 'align', 'orientation',
  'data-testid', 'data-slot', 'data-state', 'data-tone', 'data-chain-node',
])

/** 对象字面量里不是文案的技术键（例如路由的 to、图标的 icon、搜索 keywords）。 */
const TECHNICAL_OBJECT_KEYS = new Set(['to', 'href', 'icon', 'keywords', 'testId', 'testid', 'path', 'src'])

function pathOf(file) {
  return relative(webRoot, file).replace(/\\/g, '/')
}

function collectFiles(dir) {
  const files = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const stat = statSync(full)
    if (stat.isDirectory()) files.push(...collectFiles(full))
    else if (/\.(ts|tsx)$/.test(name) && !/\.d\.ts$/.test(name)) files.push(full)
  }
  return files
}

function isSkippedByContext(node) {
  let current = node
  while (current.parent) {
    const parent = current.parent
    if (ts.isImportDeclaration(parent) || ts.isImportEqualsDeclaration(parent) || ts.isExportDeclaration(parent)) return true
    if (ts.isTypeNode(parent)) return true
    if (ts.isLiteralTypeNode(parent)) return true
    if (ts.isPropertyAssignment(parent) && current === parent.name) return true
    if (ts.isPropertyDeclaration(parent) && current === parent.name) return true
    if (ts.isPropertySignature(parent) && current === parent.name) return true
    if (ts.isElementAccessExpression(parent) && current === parent.argumentExpression) return true
    if (ts.isCaseClause(parent) && current === parent.expression) return true
    if (
      ts.isBinaryExpression(parent) &&
      ['===', '!==', '==', '!='].includes(parent.operatorToken.getText()) &&
      (current === parent.left || current === parent.right)
    ) return true
    if (ts.isJsxAttribute(parent) && current === parent.initializer) {
      const attrName = parent.name.getText()
      if (TECHNICAL_JSX_ATTRS.has(attrName) || attrName.startsWith('data-')) return true
    }
    if (ts.isPropertyAssignment(parent) && current === parent.initializer && ts.isIdentifier(parent.name)) {
      if (TECHNICAL_OBJECT_KEYS.has(parent.name.text)) return true
    }
    current = parent
  }
  return false
}

function shouldSkipString(node, sourceFile) {
  if (isSkippedByContext(node)) return true
  const parent = node.parent
  if (parent && ts.isJsxAttribute(parent)) {
    const attrName = parent.name.getText()
    if (TECHNICAL_JSX_ATTRS.has(attrName) || attrName.startsWith('data-')) return true
  }
  // 形如 className={cn('...', ...)} 的类名长串不可能是面向用户的句子；仍按规则检查，避免漏掉误写进 class 的文案。
  void sourceFile
  return false
}

function lineAndColumn(sourceFile, node) {
  const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
  return { line: pos.line + 1, column: pos.character + 1 }
}

function scanFile(file) {
  const text = readFileSync(file, 'utf8')
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const violations = []
  let checked = 0

  const check = (value, node, kind) => {
    const trimmed = value.trim()
    if (!trimmed) return
    checked += 1
    const matched = RULES.filter((rule) => rule.re.test(trimmed))
    if (matched.length === 0) return
    const { line, column } = lineAndColumn(sourceFile, node)
    violations.push({
      file: pathOf(file),
      line,
      column,
      kind,
      text: trimmed.replace(/\s+/g, ' ').slice(0, 180),
      rules: matched.map((rule) => `${rule.id}（${rule.label}）`),
    })
  }

  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isExportDeclaration(node)) return
    if (ts.isTypeNode(node)) return
    if (ts.isJsxText(node)) {
      check(node.text, node, 'JSX 文本')
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (!shouldSkipString(node, sourceFile)) check(node.text, node, ts.isJsxAttribute(node.parent) ? 'JSX 属性' : '字符串字面量')
    } else if (ts.isTemplateExpression(node)) {
      check(node.head.text, node.head, '模板字符串')
      for (const span of node.templateSpans) check(span.literal.text, span.literal, '模板字符串')
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return { checked, violations }
}

const args = new Set(process.argv.slice(2))
const includeAll = args.has('--all')
const outputJson = args.has('--json')
const files = collectFiles(srcRoot).filter((file) => {
  const rel = pathOf(file)
  if (FIXTURE_FILES.has(rel)) return false
  if (!includeAll && FROZEN_BY_OTHER_OWNERS.has(rel)) return false
  return true
})

const skipped = [...FROZEN_BY_OTHER_OWNERS].filter((rel) => !includeAll)
const allViolations = []
let checkedTotal = 0
for (const file of files) {
  const { checked, violations } = scanFile(file)
  checkedTotal += checked
  allViolations.push(...violations)
}

console.log(`文案质量检查：扫描 ${files.length} 个源文件、${checkedTotal} 条用户可见字符串，发现 ${allViolations.length} 个违规。`)
if (skipped.length > 0) {
  console.log(`暂未检查 ${skipped.length} 个由其他 Agent 处理的文件（--all 可一并检查）：${skipped.join('、')}`)
}
if (allViolations.length > 0) {
  for (const item of allViolations) {
    console.error(`  ${item.file}:${item.line}:${item.column} [${item.kind}] ${JSON.stringify(item.text)}`)
    console.error(`    命中：${item.rules.join('；')}`)
  }
  if (outputJson) console.log(JSON.stringify(allViolations, null, 2))
  process.exit(1)
}
if (outputJson) console.log('[]')
