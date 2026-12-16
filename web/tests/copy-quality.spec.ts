import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'

/**
 * #366 文案回归入口：
 *  - 脚本按 AST 扫描 TSX 文本 / 字符串 / 模板，跳过注释、导入路径与类型；
 *  - 浏览器侧再确认用户主流程（/docs）没有内部编号与行话。
 */

test('① 用户可见文案检查脚本通过（默认范围）', () => {
  const script = fileURLToPath(new URL('../scripts/check-copy-quality.mjs', import.meta.url))
  const output = execFileSync(process.execPath, [script], { encoding: 'utf8' })
  expect(output).toContain('发现 0 个违规')
  expect(output).toContain('暂未检查 2 个由其他 Agent 处理的文件')
})

test('② /docs 主流程没有内部编号、设计行话与标点拼接', async ({ page }) => {
  await page.goto('/docs')
  await expect(page.getByTestId('docs-page')).toBeVisible({ timeout: 20_000 })
  const body = await page.locator('main').innerText()
  const forbidden = [
    /\bD-\d+\b/,
    /§\s*\d/,
    /\bC-\d+(?:\.\d+)?\b/,
    /(?:issue\s*#?\d+|票\s*#?\d+|#\d{1,4}\b)/i,
    /watchdog/i,
    /超窗|重放清单|附录\s*[A-D]|落档|真源|收口|执行项|系统步骤|口径|最小闭环|落库|槽位|租约|可调度|供给|占位(?!符)/,
    /。；|；。|。。|；；/,
  ]
  for (const pattern of forbidden) {
    expect(body, `主流程不应出现内部话术或标点拼接：${pattern}`).not.toMatch(pattern)
  }
})
