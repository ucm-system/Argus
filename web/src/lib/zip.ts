/**
 * 最小 ZIP 打包器（store 方法，无压缩）——只用于 mock 模式导出 Skill 包。
 * 真实环境由控制面 `GET .../package.zip` 用 Go archive/zip 生成；这边保持相同目录结构：
 * 根 SKILL.md + 附加文件按相对路径平铺。
 */

const encoder = new TextEncoder()

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i += 1) {
    c = (CRC_TABLE[(c ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

export interface ZipEntry {
  path: string
  content: string
  encoding?: 'utf-8' | 'base64'
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

/** 固定时间戳（2020-01-01 00:00）保证同内容 ZIP 字节稳定；文件名用 UTF-8（flag bit 11）。 */
const DOS_TIME = 0
const DOS_DATE = (40 << 9) | (1 << 5) | 1

export function makeZipBlob(entries: ZipEntry[]): Blob {
  const localChunks: Uint8Array[] = []
  const centralChunks: Uint8Array[] = []
  let offset = 0
  let centralSize = 0

  for (const entry of entries) {
    const name = encoder.encode(entry.path)
    const data = entry.encoding === 'base64' ? base64ToBytes(entry.content) : encoder.encode(entry.content)
    const crc = crc32(data)

    const local = new Uint8Array(30 + name.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, 0, true)
    lv.setUint16(10, DOS_TIME, true)
    lv.setUint16(12, DOS_DATE, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, data.length, true)
    lv.setUint32(22, data.length, true)
    lv.setUint16(26, name.length, true)
    lv.setUint16(28, 0, true)
    local.set(name, 30)
    localChunks.push(local, data)

    const central = new Uint8Array(46 + name.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 0, true)
    cv.setUint16(12, DOS_TIME, true)
    cv.setUint16(14, DOS_DATE, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, data.length, true)
    cv.setUint32(24, data.length, true)
    cv.setUint16(28, name.length, true)
    cv.setUint16(30, 0, true)
    cv.setUint16(32, 0, true)
    cv.setUint16(34, 0, true)
    cv.setUint16(36, 0, true)
    cv.setUint32(38, 0, true)
    cv.setUint32(42, offset, true)
    central.set(name, 46)
    centralChunks.push(central)
    centralSize += central.length

    offset += local.length + data.length
  }

  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)
  ev.setUint16(20, 0, true)

  return new Blob([...localChunks, ...centralChunks, end] as BlobPart[], { type: 'application/zip' })
}

export interface UnzippedEntry {
  path: string
  data: Uint8Array
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持解压该 ZIP（缺少 DecompressionStream）')
  }
  const copy = new Uint8Array(data)
  const stream = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(copy)
      controller.close()
    },
  }).pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/**
 * 读取标准 ZIP（支持 store / deflate-raw；拒绝加密、ZIP64 与多磁盘）——只用于导入上传的 Skill 包。
 * 从中央目录定位成员，校验 CRC 与解压后大小；总解压上限 4 MiB（真正的包限制由导入校验执行）。
 */
export async function unzipBytes(buffer: ArrayBuffer): Promise<UnzippedEntry[]> {
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  if (bytes.length < 22) throw new Error('不是有效的 ZIP 文件')
  let eocd = -1
  const min = Math.max(0, bytes.length - 22 - 65535)
  for (let i = bytes.length - 22; i >= min; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 文件（找不到目录结尾）')
  const disk = view.getUint16(eocd + 4, true)
  const cdDisk = view.getUint16(eocd + 6, true)
  const total = view.getUint16(eocd + 10, true)
  const cdSize = view.getUint32(eocd + 12, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  if (disk !== 0 || cdDisk !== 0) throw new Error('不支持分卷 ZIP')
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('不支持 ZIP64 格式；请用普通 ZIP 重新打包')
  }
  if (cdOffset + cdSize > bytes.length) throw new Error('ZIP 目录损坏')

  const out: UnzippedEntry[] = []
  let offset = cdOffset
  let totalSize = 0
  for (let i = 0; i < total; i += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error('ZIP 目录损坏')
    }
    const flags = view.getUint16(offset + 8, true)
    const method = view.getUint16(offset + 10, true)
    const crcExpected = view.getUint32(offset + 16, true)
    const compSize = view.getUint32(offset + 20, true)
    const uncompSize = view.getUint32(offset + 24, true)
    const nameLen = view.getUint16(offset + 28, true)
    const extraLen = view.getUint16(offset + 30, true)
    const commentLen = view.getUint16(offset + 32, true)
    const localOffset = view.getUint32(offset + 42, true)
    const nameStart = offset + 46
    const name = new TextDecoder().decode(bytes.subarray(nameStart, nameStart + nameLen))
    offset = nameStart + nameLen + extraLen + commentLen

    if (name.endsWith('/')) continue
    if (flags & 0x1) throw new Error('ZIP 已加密，无法导入')
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error(`ZIP 成员 ${name} 的本地头损坏`)
    }
    const localNameLen = view.getUint16(localOffset + 26, true)
    const localExtraLen = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    if (dataStart + compSize > bytes.length) throw new Error(`ZIP 成员 ${name} 数据不完整`)
    const compressed = bytes.subarray(dataStart, dataStart + compSize)
    let data: Uint8Array
    if (method === 0) data = compressed
    else if (method === 8) data = await inflateRaw(compressed)
    else throw new Error(`不支持的 ZIP 压缩方式（${method}）：${name}`)
    if (data.length !== uncompSize) throw new Error(`ZIP 成员 ${name} 解压后大小不一致`)
    if (crc32(data) !== crcExpected) throw new Error(`ZIP 成员 ${name} 校验失败，文件可能已损坏`)
    totalSize += data.length
    if (totalSize > 10 * 1024 * 1024) throw new Error('ZIP 解压后内容超过 10 MiB，不是有效的 Skill 包')
    out.push({ path: name.replace(/\\/g, '/').replace(/^\.\//, ''), data })
  }
  return out
}
