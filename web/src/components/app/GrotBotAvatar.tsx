/**
 * 用户头像生成器 —— 保留 GrotBot 的静态 SVG 眼睛/表情渲染，
 * 形状灵感来自 BotStyle Studio（Apache-2.0）与 Fei-Craft/DS-Bot（Apache-2.0）的
 * whale / star / moon / cloud / spark / bear / puppy / kitty / bunny / octopus /
 * sprout / bloom / acorn / gumdrop / peanut / saucer / beacon / pebbles / plus 等角色，
 * 其余形状为本项目为 Argus 手绘。DS-Bot 的模型是 3D 剪影；这里全部用正脸、小尺寸
 * 友好的原创 SVG 路径重新绘制，不复用其资源。
 *
 * 组合维度：形状 × 主体颜色 × 表情 × 眼睛几何，共 AVATAR_VARIANT_COUNT 套（>1 万）。
 * 颜色只使用干净的高饱和冷暖色/中性蓝灰，**刻意不含棕色、褐色或土黄色**。
 * 同一用户同一天稳定；跨天轮换。纯内联 SVG，零网络、零依赖。
 */

/** 32 种正脸轮廓（原 GrotBot 14 种 + 本轮新增 18 种）。 */
export type BlobShape =
  | 'squircle'
  | 'cloud'
  | 'hexagon'
  | 'teardrop'
  | 'starburst'
  | 'clover'
  | 'starfish'
  | 'tri_bread'
  | 'rocket'
  | 'heart'
  | 'star5'
  | 'apple'
  | 'pebble'
  | 'capsule'
  | 'whale'
  | 'moon'
  | 'spark'
  | 'bear'
  | 'puppy'
  | 'kitty'
  | 'bunny'
  | 'octopus'
  | 'sprout'
  | 'bloom'
  | 'acorn'
  | 'gumdrop'
  | 'peanut'
  | 'saucer'
  | 'beacon'
  | 'pebbles'
  | 'plus'
  | 'gem'

export type Expression = 'normal' | 'happy' | 'wink' | 'curious' | 'shocked' | 'sleepy' | 'hearts'

/** 作者预设的精简投影：只保留头像用得到的字段（数值原样照搬）。 */
export interface BotStyle {
  shape: BlobShape
  bodyColor: string
  expression: Expression
  eyeColor: string
  eyeSlant: number
  eyeSpacing: number
  eyeWidth: number
  eyeHeight: number
  eyeRoundness: number
}

export const AVATAR_SHAPES: readonly BlobShape[] = [
  'whale', 'star5', 'moon', 'cloud', 'spark', 'bear', 'puppy', 'kitty', 'bunny', 'octopus',
  'sprout', 'bloom', 'acorn', 'squircle', 'gumdrop', 'peanut', 'saucer', 'beacon', 'pebbles', 'plus',
  'starburst', 'teardrop', 'hexagon', 'clover', 'pebble', 'starfish', 'tri_bread', 'rocket',
  'heart', 'apple', 'capsule', 'gem',
]

/** 精心挑选的干净亮色/冷色与蓝灰中性色；不含任何棕色或土黄色。 */
export const AVATAR_COLORS: readonly string[] = [
  '#FF5C7A', '#FF4D8D', '#F43F5E', '#E11D48', '#FB7185', '#FF99C8',
  '#FACC15', '#FDE047',
  '#A3E635', '#84CC16', '#22C55E', '#10B981', '#4ADE80',
  '#14B8A6', '#2DD4BF', '#06B6D4', '#0EA5E9', '#38BDF8',
  '#3B82F6', '#2563EB', '#6366F1', '#818CF8',
  '#7C3AED', '#A855F7', '#C026D3', '#EC4899', '#F472B6',
  '#94A3B8', '#64748B', '#1E293B', '#0F172A',
]

export const AVATAR_EXPRESSIONS: readonly Expression[] = ['normal', 'happy', 'wink', 'curious', 'shocked', 'sleepy', 'hearts']

const EYE_STYLES = [
  { eyeSlant: 24, eyeSpacing: 36, eyeWidth: 12, eyeHeight: 32, eyeRoundness: 6 },
  { eyeSlant: 18, eyeSpacing: 38, eyeWidth: 16, eyeHeight: 26, eyeRoundness: 8 },
  { eyeSlant: 28, eyeSpacing: 34, eyeWidth: 9, eyeHeight: 30, eyeRoundness: 3 },
  { eyeSlant: 12, eyeSpacing: 40, eyeWidth: 14, eyeHeight: 22, eyeRoundness: 9 },
] as const

/** 形状 × 主体色 × 表情 × 眼睛几何 = 32 × 31 × 7 × 4 = 27,776 种头像。 */
export const AVATAR_VARIANT_COUNT = AVATAR_SHAPES.length * AVATAR_COLORS.length * AVATAR_EXPRESSIONS.length * EYE_STYLES.length

/** FNV-1a 32-bit；大小写不敏感，避免大小写变体换脸。 */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** murmur3 fmix32：把 FNV 的低位打散，避免形状/颜色/表情之间出现相关性。 */
function mix32(input: number): number {
  let hash = input >>> 0
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x7feb352d)
  hash ^= hash >>> 15
  hash = Math.imul(hash, 0x846ca68b)
  hash ^= hash >>> 16
  return hash >>> 0
}

function pick<T>(items: readonly T[], key: string, salt: string): T {
  return items[mix32(fnv1a(`${key}#${salt}`)) % items.length]!
}

function eyeColorFor(hex: string): string {
  const rgb = hex.replace('#', '')
  const r = parseInt(rgb.slice(0, 2), 16) / 255
  const g = parseInt(rgb.slice(2, 4), 16) / 255
  const b = parseInt(rgb.slice(4, 6), 16) / 255
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
  return luminance < 0.38 ? '#FFFFFF' : '#18181B'
}

/** 用户 id + 日期 → 当天的一组（形状、颜色、表情、眼睛几何）组合，跨天自然轮换。 */
export function avatarStyleFor(seed: string, day = todayKey()): BotStyle {
  const key = `${seed.toLowerCase()}#${day}`
  const shape = pick(AVATAR_SHAPES, key, 'shape')
  const bodyColor = pick(AVATAR_COLORS, key, 'color')
  const expression = pick(AVATAR_EXPRESSIONS, key, 'face')
  const eyes = pick(EYE_STYLES, key, 'eyes')
  return { shape, bodyColor, expression, eyeColor: eyeColorFor(bodyColor), ...eyes }
}

/**
 * 当天日期键（本地时区 `YYYY-MM-DD`）：同一天内同一用户稳定，跨天自动换一个。
 * 页面开过午夜后下一次渲染生效，不需要定时器。
 */
function todayKey(now = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 用户 id + 日期 → 当天的预设。 */
function Body({ style }: { style: BotStyle }) {
  const { shape, bodyColor } = style
  switch (shape) {
    case 'squircle':
      return (
        <rect x="90" y="90" width="140" height="140" rx="34" fill={bodyColor} />
      )
    case 'cloud':
      return (
        <path
          d="M 115,115 C 95,115 76,132 76,155 C 66,172 70,192 84,204 C 96,218 116,222 136,221 C 152,225 178,225 196,215 C 216,220 236,208 244,188 C 252,172 248,150 238,138 C 238,118 220,102 198,105 C 182,95 158,95 142,104 C 130,98 120,105 115,115 Z"
          fill={bodyColor}
        />
      )
    case 'hexagon':
      return (
        <path
          d="M 125,88 L 195,88 C 204,88 212,93 216,101 L 246,153 C 251,161 251,171 246,179 L 216,231 C 212,239 204,244 195,244 L 125,244 C 116,244 108,239 104,231 L 74,179 C 69,171 69,161 74,153 L 104,101 C 108,93 116,88 125,88 Z"
          fill={bodyColor}
        />
      )
    case 'teardrop':
      return (
        <path
          d="M 154,82 C 142,94 92,142 92,182 C 92,222 122,246 160,246 C 198,246 228,222 228,182 C 228,142 178,94 166,82 C 162,78 158,78 154,82 Z"
          fill={bodyColor}
        />
      )
    case 'starburst':
      return (
        <path
          d="M 160,82 C 168,82 173,99 184,98 C 195,97 206,85 215,92 C 224,99 217,112 225,121 C 233,130 248,131 248,143 C 248,155 233,160 227,171 C 221,182 228,197 218,205 C 208,213 197,204 186,211 C 175,218 172,238 160,238 C 148,238 145,218 134,211 C 123,204 112,213 102,205 C 92,197 99,182 93,171 C 87,160 72,155 72,143 C 72,131 87,130 95,121 C 103,112 96,99 105,92 C 114,85 125,97 136,98 C 147,99 152,82 160,82 Z"
          fill={bodyColor}
        />
      )
    case 'clover':
      return (
        <g fill={bodyColor}>
          <path d="M 160,110 C 138,82 92,98 94,136 C 66,158 82,204 120,202 C 142,230 188,214 186,176 C 214,154 198,108 160,110 Z" />
          <circle cx="128" cy="128" r="42" />
          <circle cx="192" cy="132" r="42" />
          <circle cx="132" cy="192" r="42" />
          <circle cx="190" cy="190" r="42" />
          <rect x="120" y="120" width="80" height="80" rx="20" />
        </g>
      )
    case 'pebble':
      return (
        <path
          d="M 120,95 C 170,82 225,105 235,145 C 245,185 215,235 165,242 C 115,249 78,215 75,175 C 72,135 90,103 120,95 Z"
          fill={bodyColor}
        />
      )
    case 'capsule':
      return <rect x="100" y="80" width="120" height="160" rx="60" fill={bodyColor} />
    case 'starfish':
      return (
        <path
          d="M 160,78 C 168,78 176,116 188,124 C 200,132 236,120 242,126 C 248,132 222,160 220,174 C 218,188 238,220 232,226 C 226,232 194,212 182,216 C 170,220 166,244 160,244 C 154,244 150,220 138,216 C 126,212 94,232 88,226 C 82,220 102,188 100,174 C 98,160 72,132 78,126 C 84,120 120,132 132,124 C 144,116 152,78 160,78 Z"
          fill={bodyColor}
        />
      )
    case 'tri_bread':
      return (
        <g>
          <path
            d="M 160,82 C 174,82 188,104 228,186 C 240,210 228,238 196,238 L 124,238 C 92,238 80,210 92,186 C 132,104 146,82 160,82 Z"
            fill={bodyColor}
          />
          <path d="M 146,96 Q 160,92 174,96" stroke="#ffffff" strokeWidth="3" strokeLinecap="round" opacity="0.3" />
        </g>
      )
    case 'rocket':
      return (
        <g>
          <path d="M 108,184 C 84,186 68,216 66,242 C 86,244 104,234 108,222 Z" fill={bodyColor} opacity="0.9" />
          <path d="M 212,184 C 236,186 252,216 254,242 C 234,244 216,234 212,222 Z" fill={bodyColor} opacity="0.9" />
          <path
            d="M 160,72 C 178,72 214,124 214,204 C 214,232 202,242 186,242 L 134,242 C 118,242 106,232 106,204 C 106,124 142,72 160,72 Z"
            fill={bodyColor}
          />
        </g>
      )
    case 'heart':
      return (
        <path
          d="M 160,116 C 142,80 88,82 88,132 C 88,172 134,208 160,240 C 186,208 232,172 232,132 C 232,82 178,80 160,116 Z"
          fill={bodyColor}
        />
      )
    case 'star5':
      return (
        <path
          d="M 160,76 C 166,76 174,106 184,112 C 194,118 226,112 232,118 C 238,124 216,148 214,160 C 212,172 228,202 222,208 C 216,214 188,198 178,202 C 168,206 164,236 160,236 C 156,236 152,206 142,202 C 132,198 104,214 98,208 C 92,202 108,172 106,160 C 104,148 82,124 88,118 C 94,112 126,118 136,112 C 146,106 154,76 160,76 Z"
          fill={bodyColor}
        />
      )
    case 'apple':
      return (
        <g>
          <path d="M 160,108 C 160,92 166,78 174,70" fill="none" stroke="#15803D" strokeWidth="4" strokeLinecap="round" />
          <path d="M 170,82 C 186,74 192,84 184,94 Z" fill="#4ADE80" />
          <path
            d="M 160,110 C 152,94 132,88 112,88 C 82,88 70,116 70,162 C 70,214 106,244 142,244 C 154,244 158,238 160,238 C 162,238 166,244 178,244 C 214,244 250,214 250,162 C 250,116 238,88 208,88 C 188,88 168,94 160,110 Z"
            fill={bodyColor}
          />
        </g>
      )
    case 'whale':
      return (
        <g fill={bodyColor}>
          <path d="M214,150 C240,136 250,108 242,88 C228,98 218,116 214,132 C208,114 194,104 182,100 C184,124 196,144 214,150 Z" />
          <ellipse cx="146" cy="166" rx="84" ry="67" />
          <path d="M88,180 C66,190 58,214 72,228 C88,226 102,212 110,194 Z" />
          <path d="M204,182 C224,188 236,210 226,224 C212,224 200,208 194,192 Z" />
        </g>
      )
    case 'moon':
      return (
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M160,86 A78,78 0 1,0 160,242 A78,78 0 1,0 160,86 Z M216,72 A42,42 0 1,0 216,156 A42,42 0 1,0 216,72 Z"
          fill={bodyColor}
        />
      )
    case 'spark':
      return (
        <path
          d="M160,76 C167,116 180,136 238,146 C180,156 167,178 160,242 C153,178 140,156 82,146 C140,136 153,116 160,76 Z"
          fill={bodyColor}
        />
      )
    case 'bear':
      return (
        <g fill={bodyColor}>
          <circle cx="92" cy="105" r="32" />
          <circle cx="228" cy="105" r="32" />
          <ellipse cx="160" cy="170" rx="86" ry="78" />
        </g>
      )
    case 'puppy':
      return (
        <g fill={bodyColor}>
          <ellipse cx="160" cy="166" rx="78" ry="74" />
          <path d="M90,110 C64,118 58,170 66,206 C70,230 92,236 104,216 C110,190 112,150 106,122 Z" />
          <path d="M230,110 C256,118 262,170 254,206 C250,230 228,236 216,216 C210,190 208,150 214,122 Z" />
        </g>
      )
    case 'kitty':
      return (
        <g fill={bodyColor}>
          <path d="M93,122 L82,68 L128,94 Z" />
          <path d="M227,122 L238,68 L192,94 Z" />
          <ellipse cx="160" cy="174" rx="86" ry="72" />
        </g>
      )
    case 'bunny':
      return (
        <g fill={bodyColor}>
          <ellipse cx="126" cy="88" rx="24" ry="60" transform="rotate(-8 126 88)" />
          <ellipse cx="194" cy="88" rx="24" ry="60" transform="rotate(8 194 88)" />
          <ellipse cx="160" cy="184" rx="74" ry="64" />
        </g>
      )
    case 'octopus':
      return (
        <g fill={bodyColor}>
          <ellipse cx="160" cy="152" rx="76" ry="68" />
          <path d="M92,186 C72,206 70,228 84,232 C100,234 110,212 118,190 Z" />
          <path d="M126,196 C116,224 124,242 138,236 C150,230 150,212 148,194 Z" />
          <path d="M194,196 C206,226 202,240 188,236 C174,230 172,212 174,194 Z" />
          <path d="M224,184 C242,206 246,228 232,232 C218,232 208,212 200,190 Z" />
        </g>
      )
    case 'sprout':
      return (
        <g fill={bodyColor}>
          <path d="M158,112 C154,92 158,74 168,64" stroke={bodyColor} strokeWidth="10" strokeLinecap="round" fill="none" />
          <path d="M166,86 C194,56 222,62 234,80 C214,102 186,102 166,86 Z" />
          <path d="M154,92 C126,62 98,70 88,88 C108,110 136,108 154,92 Z" />
          <ellipse cx="160" cy="174" rx="76" ry="66" />
        </g>
      )
    case 'bloom':
      return (
        <g fill={bodyColor}>
          <circle cx="160" cy="116" r="44" />
          <circle cx="202" cy="142" r="44" />
          <circle cx="202" cy="194" r="44" />
          <circle cx="160" cy="220" r="44" />
          <circle cx="118" cy="194" r="44" />
          <circle cx="118" cy="142" r="44" />
          <circle cx="160" cy="168" r="50" />
        </g>
      )
    case 'acorn':
      return (
        <g fill={bodyColor}>
          <path d="M158,88 C162,72 174,62 188,60" stroke={bodyColor} strokeWidth="10" fill="none" strokeLinecap="round" />
          <path d="M84,132 C88,94 120,74 160,74 C200,74 232,94 236,132 C218,148 190,154 160,154 C130,154 102,148 84,132 Z" />
          <path d="M100,150 C82,174 82,208 104,228 C124,246 196,246 216,228 C238,208 238,174 220,150 C202,164 186,168 160,168 C134,168 118,164 100,150 Z" />
        </g>
      )
    case 'gumdrop':
      return (
        <path
          d="M108,228 C88,204 84,160 98,126 C112,96 134,82 160,82 C186,82 208,96 222,126 C236,160 232,204 212,228 C198,242 122,242 108,228 Z"
          fill={bodyColor}
        />
      )
    case 'peanut':
      return (
        <g fill={bodyColor}>
          <circle cx="160" cy="124" r="56" />
          <circle cx="160" cy="196" r="66" />
        </g>
      )
    case 'saucer':
      return (
        <g fill={bodyColor}>
          <ellipse cx="160" cy="204" rx="98" ry="34" />
          <path d="M106,198 C110,156 130,122 160,122 C190,122 210,156 214,198 Z" />
        </g>
      )
    case 'beacon':
      return (
        <g fill={bodyColor}>
          <path d="M160,86 L160,54" stroke={bodyColor} strokeWidth="8" strokeLinecap="round" />
          <circle cx="160" cy="54" r="13" />
          <rect x="104" y="88" width="112" height="146" rx="26" />
        </g>
      )
    case 'pebbles':
      return (
        <g fill={bodyColor}>
          <path d="M120,112 C170,100 225,122 235,162 C245,202 215,242 165,246 C115,250 78,220 75,180 C72,140 90,118 120,112 Z" />
          <circle cx="196" cy="106" r="30" />
        </g>
      )
    case 'plus':
      return (
        <path
          d="M120,88 H200 Q208,88 208,96 V128 H240 Q248,128 248,136 V184 Q248,192 240,192 H208 V224 Q208,232 200,232 H120 Q112,232 112,224 V192 H80 Q72,192 72,184 V136 Q72,128 80,128 H112 V96 Q112,88 120,88 Z"
          fill={bodyColor}
        />
      )
    case 'gem':
      return <path d="M128,96 L192,96 L236,146 L160,238 L84,146 Z" fill={bodyColor} />
    default:
      return null
  }
}

function Eyes({ style }: { style: BotStyle }) {
  const { expression, eyeColor, eyeSlant, eyeSpacing, eyeWidth, eyeHeight, eyeRoundness } = style
  const leftX = 160 - eyeSpacing / 2
  const rightX = 160 + eyeSpacing / 2
  const slit = (x: number, y = 160, rotate = 0, w = eyeWidth, h = eyeHeight, rx = eyeRoundness) => (
    <g transform={`translate(${x}, ${y}) rotate(${rotate})`}>
      <rect x={-w / 2} y={-h / 2} width={w} height={h} rx={rx} fill={eyeColor} />
    </g>
  )
  const arch = (x: number, y = 158) => (
    <g transform={`translate(${x}, ${y})`}>
      <path
        d={`M ${-eyeHeight / 2.2},${eyeWidth / 1.5} Q 0,${-eyeHeight / 2.2} ${eyeHeight / 2.2},${eyeWidth / 1.5}`}
        fill="none"
        stroke={eyeColor}
        strokeWidth={eyeWidth}
        strokeLinecap="round"
      />
    </g>
  )
  switch (expression) {
    case 'happy':
      return (
        <g>
          {arch(leftX)}
          {arch(rightX)}
        </g>
      )
    case 'wink':
      return (
        <g>
          {arch(leftX)}
          {slit(rightX)}
        </g>
      )
    case 'curious':
      return (
        <g>
          <g transform={`translate(${leftX}, 162) rotate(${eyeSlant - 6})`}>
            <rect x={-eyeWidth / 2} y={-eyeHeight / 2} width={eyeWidth * 1.15} height={eyeHeight * 1.1} rx={eyeRoundness} fill={eyeColor} />
          </g>
          <g transform={`translate(${rightX}, 152) rotate(${eyeSlant + 10})`}>
            <rect x={-eyeWidth / 2} y={-eyeHeight / 2} width={eyeWidth * 0.9} height={eyeHeight * 0.9} rx={eyeRoundness} fill={eyeColor} />
          </g>
        </g>
      )
    case 'shocked':
      return (
        <g>
          {[leftX, rightX].map((x) => (
            <g key={x} transform={`translate(${x}, 160) rotate(${eyeSlant * 0.3})`}>
              <rect x={-eyeWidth} y={-eyeHeight * 0.65} width={eyeWidth * 2} height={eyeHeight * 1.3} rx={eyeWidth} fill={eyeColor} />
              <circle cx="3" cy="-4" r="3" fill="#ffffff" opacity="0.9" />
            </g>
          ))}
        </g>
      )
    case 'sleepy':
      return (
        <g>
          {[leftX, rightX].map((x) => (
            <g key={x} transform={`translate(${x}, 166) rotate(6)`}>
              <rect x={-eyeHeight / 2.2} y={-eyeWidth / 3} width={eyeHeight} height={eyeWidth * 0.8} rx={eyeRoundness} fill={eyeColor} />
            </g>
          ))}
        </g>
      )
    case 'hearts':
      return (
        <g fill="#FF2D85">
          {[leftX, rightX].map((x) => (
            <g key={x} transform={`translate(${x}, 158) scale(1.1)`}>
              <path d="M 0,4 C -6,-6 -14,2 -6,10 L 0,16 L 6,10 C 14,2 6,-6 0,4 Z" />
            </g>
          ))}
        </g>
      )
    default:
      return (
        <g>
          {slit(leftX, 160, eyeSlant)}
          {slit(rightX, 160, eyeSlant)}
        </g>
      )
  }
}

export interface GrotBotAvatarProps {
  /** 用户名：决定形状与配色（同一用户稳定） */
  seed: string
  size?: number
  className?: string
}

/**
 * 用户头像：GrotBot 风格 blob 吉祥物（照搬 BotStyle Studio 的形状与预设配色）。
 * 纯内联 SVG，零网络、零新依赖；装饰性质，权限仍以 `/me` 与 403 为准。
 */
export function GrotBotAvatar({ seed, size = 26, className }: GrotBotAvatarProps) {
  const style = avatarStyleFor(seed)
  return (
    <svg
      viewBox="58 60 200 200"
      width={size}
      height={size}
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      className={className}
      data-testid="grotbot-avatar"
      data-avatar-shape={style.shape}
      data-avatar-color={style.bodyColor}
      data-avatar-expression={style.expression}
      data-avatar-variants={AVATAR_VARIANT_COUNT}
    >
      <Body style={style} />
      <Eyes style={style} />
    </svg>
  )
}
