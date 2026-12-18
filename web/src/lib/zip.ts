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

const MAX_UNCOMPRESSED_BYTES = 10 * 1024 * 1024
/** 压缩文件自身的上传上限（解压后总字节另有 10 MiB 上限；流式解压时逐块计数，不信任头部声明）。 */
export const MAX_SKILL_ZIP_BYTES = 11 * 1024 * 1024

async function inflateRaw(data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持解压该 ZIP（缺少 DecompressionStream）')
  }
  const copy = new Uint8Array(data)
  // 不能把整个压缩成员一次 enqueue 给 DecompressionStream：Chrome 会先把该输入块完整 inflate
  // 才让 read() 返回，从而在超限检查 / cancel 之前就物化整个炸弹。按 16 KiB 分块拉取输入，
  // 配合输出累计上限，才能在约 10 MiB 处真正停止解压、不再继续消费剩余输入。
  const INPUT_CHUNK_BYTES = 16 * 1024
  let inputOffset = 0
  const stream = new ReadableStream<BufferSource>({
    pull(controller) {
      if (inputOffset >= copy.length) {
        controller.close()
        return
      }
      const end = Math.min(inputOffset + INPUT_CHUNK_BYTES, copy.length)
      controller.enqueue(copy.subarray(inputOffset, end))
      inputOffset = end
    },
  }).pipeThrough(new DecompressionStream('deflate-raw'))
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new Error('ZIP 解压后内容超过 10 MiB，不是有效的 Skill 包')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/**
 * 读取标准 ZIP（支持 store / deflate-raw；拒绝加密、ZIP64 与多磁盘）——只用于导入上传的 Skill 包。
 * 从中央目录定位成员，校验 CRC 与解压后大小；流式解压按实际块累计，超过 10 MiB 立即中止（防 ZIP 炸弹）。
 */
export async function unzipBytes(buffer: ArrayBuffer): Promise<UnzippedEntry[]> {
  const bytes = new Uint8Array(buffer)
  if (bytes.length > MAX_SKILL_ZIP_BYTES) throw new Error('ZIP 文件超过 11 MiB 上传上限')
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
    const remaining = MAX_UNCOMPRESSED_BYTES - totalSize
    if (uncompSize > remaining) throw new Error('ZIP 解压后内容超过 10 MiB，不是有效的 Skill 包')
    if (method === 0) {
      if (compSize > remaining) throw new Error('ZIP 解压后内容超过 10 MiB，不是有效的 Skill 包')
      data = compressed
    } else if (method === 8) data = await inflateRaw(compressed, remaining)
    else throw new Error(`不支持的 ZIP 压缩方式（${method}）：${name}`)
    if (data.length !== uncompSize) throw new Error(`ZIP 成员 ${name} 解压后大小不一致`)
    if (crc32(data) !== crcExpected) throw new Error(`ZIP 成员 ${name} 校验失败，文件可能已损坏`)
    totalSize += data.length
    if (totalSize > MAX_UNCOMPRESSED_BYTES) throw new Error('ZIP 解压后内容超过 10 MiB，不是有效的 Skill 包')
    out.push({ path: name.replace(/\\/g, '/').replace(/^\.\//, ''), data })
  }
  return out
}
