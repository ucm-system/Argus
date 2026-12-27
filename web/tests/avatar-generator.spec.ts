import { expect, test } from '@playwright/test'

/**
 * 用户头像生成器：形状/配色/表情/眼睛几何组合 >= 1 万，
 * 全部颜色必须避开棕色/土黄色，同一用户同一天确定且大小写不敏感。
 */
test('头像库：32 种形状、27,776 个组合、无棕色、同用户稳定', async ({ page }) => {
  await page.goto('/')
  const info = await page.evaluate(async () => {
    const mod = (await import('/src/components/app/GrotBotAvatar.tsx')) as unknown as {
      AVATAR_VARIANT_COUNT: number
      AVATAR_SHAPES: readonly string[]
      AVATAR_COLORS: readonly string[]
      AVATAR_EXPRESSIONS: readonly string[]
      avatarStyleFor: (seed: string, day?: string) => {
        shape: string
        bodyColor: string
        expression: string
        eyeColor: string
        eyeWidth: number
        eyeHeight: number
        eyeSpacing: number
      }
    }
    const brown = (hex: string): boolean => {
      const n = parseInt(hex.slice(1), 16)
      const r = ((n >> 16) & 255) / 255
      const g = ((n >> 8) & 255) / 255
      const b = (n & 255) / 255
      const max = Math.max(r, g, b)
      const min = Math.min(r, g, b)
      const l = (max + min) / 2
      const d = max - min
      if (d === 0) return false
      const s = d / (1 - Math.abs(2 * l - 1))
      let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
      h = (h * 60 + 360) % 360
      return h >= 15 && h <= 45 && s >= 0.15 && s < 0.8 && l < 0.62
    }
    const day = '2026-12-16'
    const shapes = new Set<string>()
    const colors = new Set<string>()
    const expressions = new Set<string>()
    const signatures = new Set<string>()
    for (let i = 0; i < 3000; i += 1) {
      const style = mod.avatarStyleFor(`user-${i}`, day)
      shapes.add(style.shape)
      colors.add(style.bodyColor)
      expressions.add(style.expression)
      signatures.add(`${style.shape}|${style.bodyColor}|${style.expression}|${style.eyeWidth}|${style.eyeHeight}|${style.eyeSpacing}`)
    }
    return {
      count: mod.AVATAR_VARIANT_COUNT,
      shapeCount: mod.AVATAR_SHAPES.length,
      colorCount: mod.AVATAR_COLORS.length,
      expressionCount: mod.AVATAR_EXPRESSIONS.length,
      colors: mod.AVATAR_COLORS,
      browns: mod.AVATAR_COLORS.filter(brown),
      sampleShapes: shapes.size,
      sampleColors: colors.size,
      sampleExpressions: expressions.size,
      sampleSignatures: signatures.size,
      stable: JSON.stringify(mod.avatarStyleFor('Dev', day)) === JSON.stringify(mod.avatarStyleFor('dev', day)),
      // 页面头像按“今天”轮换；固定 day 只用于上面的组合统计，这里取组件同一默认日期。
      devColor: mod.avatarStyleFor('dev').bodyColor,
    }
  })
  expect(info.count).toBeGreaterThanOrEqual(10000)
  expect(info.count).toBe(27776)
  expect(info.shapeCount).toBeGreaterThanOrEqual(32)
  expect(info.colorCount).toBeGreaterThanOrEqual(24)
  expect(info.browns, `不应包含棕色/土黄色：${info.browns.join(', ')}`).toEqual([])
  expect(info.sampleShapes).toBe(info.shapeCount)
  expect(info.sampleColors).toBe(info.colorCount)
  expect(info.sampleExpressions).toBe(info.expressionCount)
  expect(info.sampleSignatures).toBeGreaterThanOrEqual(2500)
  expect(info.stable).toBe(true)
  expect(info.colors).not.toContain('#9E6534')
  expect(info.colors).not.toContain('#E6A15C')
  expect(info.colors).not.toContain('#8B5A2B')
  await expect(page.getByTestId('grotbot-avatar').first()).toHaveAttribute('data-avatar-variants', String(info.count))
  await expect(page.getByTestId('grotbot-avatar').first()).toHaveAttribute('data-avatar-color', info.devColor)
})
