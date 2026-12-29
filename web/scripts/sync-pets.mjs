// 把 web/pets/*.zip 中的 codex-pet 包自动解压到 web/public/pets/<id>/ 并生成 index.json。
//
// 目的：新增或删除预置宠物只需增删 web/pets/ 下的 .zip 文件，无需改动前端代码或手写列表。
// 零额外依赖：仅使用 Node 内置 fs/path/zlib 解压标准 ZIP（支持 store / deflate-raw，拒绝路径穿越）。
//
// 用法：node scripts/sync-pets.mjs（`pnpm dev` / `pnpm build` / `pnpm typecheck` 前自动跑）
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, normalize, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const petsDir = join(webRoot, 'pets')
const outRoot = join(webRoot, 'public/pets')

/** 希望默认排在第一位的宠物 ID */
const DEFAULT_PET_ID = 'argus-chan'

/** 像素风宠物：渲染时关闭平滑插值，保持清晰锐利的像素边缘 */
const PIXEL_PET_IDS = new Set(['clawd'])

function readZipEntries(buf) {
  if (buf.length < 22) throw new Error('ZIP 文件过短')
  let eocd = -1
  const min = Math.max(0, buf.length - 22 - 65535)
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('找不到 ZIP 中央目录结尾')
  const total = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const entries = new Map()

  let offset = cdOffset
  for (let i = 0; i < total; i += 1) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('ZIP 中央目录损坏')
    }
    const method = buf.readUInt16LE(offset + 10)
    const compSize = buf.readUInt32LE(offset + 20)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const localOffset = buf.readUInt32LE(offset + 42)
    const rawName = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    offset += 46 + nameLen + extraLen + commentLen

    const cleanName = rawName.replace(/\\/g, '/').replace(/^\.\//, '')
    if (!cleanName || cleanName.endsWith('/')) continue
    if (cleanName.startsWith('__MACOSX/')) continue
    const safePath = normalize(cleanName).replace(/\\/g, '/')
    if (safePath.startsWith('..') || safePath.startsWith('/')) {
      throw new Error(`ZIP 包含非法路径: ${rawName}`)
    }

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`ZIP 成员本地头损坏: ${rawName}`)
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const compressed = buf.subarray(dataStart, dataStart + compSize)
    let data
    if (method === 0) data = Buffer.from(compressed)
    else if (method === 8) data = inflateRawSync(compressed)
    else throw new Error(`不支持的 ZIP 压缩方式 (${method}): ${rawName}`)
    entries.set(safePath, data)
  }
  return entries
}

function sanitizeId(raw) {
  const id = String(raw || '').trim().replace(/[^a-zA-Z0-9._-]/g, '-')
  if (!id || id === '.' || id === '..') {
    throw new Error(`无效的宠物 ID: ${raw}`)
  }
  return id
}

function main() {
  rmSync(outRoot, { recursive: true, force: true })
  mkdirSync(outRoot, { recursive: true })

  if (!existsSync(petsDir)) {
    writeFileSync(join(outRoot, 'index.json'), JSON.stringify({ defaultPetId: '', pets: [] }, null, 2) + '\n', 'utf8')
    console.log('[sync-pets] 未找到 web/pets/ 目录，已写入空 index.json')
    return
  }

  const zipFiles = readdirSync(petsDir)
    .filter((name) => name.toLowerCase().endsWith('.zip'))
    .sort((a, b) => a.localeCompare(b))

  const pets = []
  const seenIds = new Set()

  for (const zipName of zipFiles) {
    const zipPath = join(petsDir, zipName)
    const entries = readZipEntries(readFileSync(zipPath))

    // 允许 pet.json 在根目录或单层子目录下
    const petJsonKey = [...entries.keys()].find((key) => key === 'pet.json' || key.endsWith('/pet.json'))
    if (!petJsonKey) {
      throw new Error(`[sync-pets] ${zipName} 缺少 pet.json`)
    }
    const basePrefix = petJsonKey === 'pet.json' ? '' : petJsonKey.slice(0, -'pet.json'.length)
    const manifest = JSON.parse(entries.get(petJsonKey).toString('utf8'))

    const id = sanitizeId(manifest.id || zipName.replace(/\.codex-pet\.zip$/i, '').replace(/\.zip$/i, ''))
    if (seenIds.has(id)) {
      throw new Error(`[sync-pets] 宠物 ID 重复: ${id} (${zipName})`)
    }
    seenIds.add(id)

    const sheetRel = String(manifest.spritesheetPath || 'spritesheet.webp').replace(/\\/g, '/').replace(/^\.\//, '')
    const sheetKey = `${basePrefix}${sheetRel}`
    const sheetData = entries.get(sheetKey) ?? entries.get(sheetRel)
    if (!sheetData) {
      throw new Error(`[sync-pets] ${zipName} 找不到精灵图 ${sheetRel}`)
    }
    const sheetFile = sheetRel.split('/').pop() || 'spritesheet.webp'

    const petOutDir = join(outRoot, id)
    mkdirSync(petOutDir, { recursive: true })
    writeFileSync(join(petOutDir, 'pet.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    writeFileSync(join(petOutDir, sheetFile), sheetData)

    const version = Number(manifest.spriteVersionNumber) === 2 ? 2 : 1
    const columns = Number.isInteger(manifest.columns) && manifest.columns > 0 ? manifest.columns : 8
    const rows = Number.isInteger(manifest.rows) && manifest.rows > 0 ? manifest.rows : version === 2 ? 11 : 9
    const frameWidth = Number.isInteger(manifest.frameWidth) && manifest.frameWidth > 0 ? manifest.frameWidth : 192
    const frameHeight = Number.isInteger(manifest.frameHeight) && manifest.frameHeight > 0 ? manifest.frameHeight : 208
    const pixelated = typeof manifest.pixelated === 'boolean' ? manifest.pixelated : PIXEL_PET_IDS.has(id)

    pets.push({
      id,
      displayName: String(manifest.displayName || id),
      description: String(manifest.description || ''),
      spritesheetUrl: `/pets/${id}/${sheetFile}`,
      spriteVersionNumber: version,
      columns,
      rows,
      frameWidth,
      frameHeight,
      pixelated,
      sourceZip: zipName,
    })
  }

  pets.sort((a, b) => {
    if (a.id === DEFAULT_PET_ID && b.id !== DEFAULT_PET_ID) return -1
    if (b.id === DEFAULT_PET_ID && a.id !== DEFAULT_PET_ID) return 1
    return a.displayName.localeCompare(b.displayName, 'zh-CN')
  })

  const defaultPetId = pets.some((p) => p.id === DEFAULT_PET_ID) ? DEFAULT_PET_ID : pets[0]?.id ?? ''
  writeFileSync(join(outRoot, 'index.json'), JSON.stringify({ defaultPetId, pets }, null, 2) + '\n', 'utf8')

  console.log(
    `[sync-pets] ${relative(webRoot, outRoot)} ← ${pets.length} 个宠物包` +
      (pets.length ? ` (${pets.map((p) => p.id).join(', ')})` : '') +
      ` · 默认 ${defaultPetId || '—'}`,
  )
}

main()
