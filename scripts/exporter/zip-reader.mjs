import * as fs from 'fs/promises'
import * as zlib from 'zlib'

const SIG_EOCD = 0x06054b50
const SIG_ZIP64_EOCD_LOCATOR = 0x07064b50
const SIG_ZIP64_EOCD = 0x06064b50
const SIG_CENTRAL_DIR = 0x02014b50
const SIG_LOCAL_HEADER = 0x04034b50
const EXTRA_ZIP64 = 0x0001

const METHOD_STORE = 0
const METHOD_DEFLATE = 8

const MAX_U16 = 0xffff
const MAX_U32 = 0xffffffff

export function normalizeZipEntryPath (entryName) {
  if (typeof entryName !== 'string' || entryName.trim() === '' || entryName.includes('\\') || entryName.startsWith('/')) {
    throw new Error(`Invalid ZIP entry path: ${entryName}`)
  }
  const segments = entryName.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some(s => s === '.' || s === '..')) {
    throw new Error(`Invalid ZIP entry path: ${entryName}`)
  }
  return segments.join('/')
}

export function normalizeOverlayBundlePath (entryName) {
  const normalized = normalizeZipEntryPath(entryName)
  const segments = normalized.split('/')
  const bundlesIndex = segments.findIndex(s => s.toLowerCase() === 'bundles2')
  if (bundlesIndex < 0 || bundlesIndex === segments.length - 1) {
    throw new Error(`Overlay ZIP entry is outside Bundles2: ${entryName}`)
  }
  return segments.slice(bundlesIndex + 1).join('/')
}

async function readExact (fh, position, length) {
  const buf = Buffer.allocUnsafe(length)
  let totalRead = 0
  while (totalRead < length) {
    const { bytesRead } = await fh.read(buf, totalRead, length - totalRead, position + totalRead)
    if (bytesRead === 0) {
      throw new Error(`Unexpected EOF while reading ZIP at offset ${position + totalRead}`)
    }
    totalRead += bytesRead
  }
  return buf
}

function parseZip64Extra (extra, compressedSize, uncompressedSize, localHeaderOffset) {
  let offset = 0
  while (offset + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(offset)
    const dataSize = extra.readUInt16LE(offset + 2)
    offset += 4
    if (offset + dataSize > extra.length) break
    if (headerId === EXTRA_ZIP64) {
      let fieldOff = offset
      if (uncompressedSize === MAX_U32 && fieldOff + 8 <= offset + dataSize) {
        uncompressedSize = Number(extra.readBigUInt64LE(fieldOff))
        fieldOff += 8
      }
      if (compressedSize === MAX_U32 && fieldOff + 8 <= offset + dataSize) {
        compressedSize = Number(extra.readBigUInt64LE(fieldOff))
        fieldOff += 8
      }
      if (localHeaderOffset === MAX_U32 && fieldOff + 8 <= offset + dataSize) {
        localHeaderOffset = Number(extra.readBigUInt64LE(fieldOff))
      }
      break
    }
    offset += dataSize
  }
  return { compressedSize, uncompressedSize, localHeaderOffset }
}

export class ZipReader {
  /**
   * @param {fs.FileHandle} fh
   * @param {Array<{
   *   name: string,
   *   method: number,
   *   compressedSize: number,
   *   uncompressedSize: number,
   *   localHeaderOffset: number
   * }>} entries
   */
  constructor (fh, entries) {
    this._fh = fh
    this.entries = entries
    this._byLowerName = new Map()
    for (const entry of entries) {
      this._byLowerName.set(entry.name.toLowerCase(), entry)
    }
  }

  static async open (zipPath) {
    const fh = await fs.open(zipPath, 'r')
    try {
      const stat = await fh.stat()
      const fileSize = stat.size
      if (fileSize < 22) {
        throw new Error(`ZIP file is too small: ${zipPath}`)
      }

      const tailLength = Math.min(fileSize, 65557)
      const tailOffset = fileSize - tailLength
      const tail = await readExact(fh, tailOffset, tailLength)

      let eocdInTail = -1
      for (let i = tail.length - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) === SIG_EOCD) {
          const commentLen = tail.readUInt16LE(i + 20)
          if (i + 22 + commentLen === tail.length) {
            eocdInTail = i
            break
          }
        }
      }
      if (eocdInTail < 0) {
        throw new Error(`Cannot locate ZIP End of Central Directory: ${zipPath}`)
      }

      let entryCount = tail.readUInt16LE(eocdInTail + 10)
      let cdSize = tail.readUInt32LE(eocdInTail + 12)
      let cdOffset = tail.readUInt32LE(eocdInTail + 16)

      if (entryCount === MAX_U16 || cdSize === MAX_U32 || cdOffset === MAX_U32) {
        const eocdAbsolute = tailOffset + eocdInTail
        const locatorOffset = eocdAbsolute - 20
        if (locatorOffset < 0) {
          throw new Error(`Invalid ZIP64 locator offset: ${zipPath}`)
        }
        const locator = await readExact(fh, locatorOffset, 20)
        if (locator.readUInt32LE(0) !== SIG_ZIP64_EOCD_LOCATOR) {
          throw new Error(`Missing ZIP64 End of Central Directory locator: ${zipPath}`)
        }
        const zip64EocdOffset = Number(locator.readBigUInt64LE(8))
        const zip64Eocd = await readExact(fh, zip64EocdOffset, 56)
        if (zip64Eocd.readUInt32LE(0) !== SIG_ZIP64_EOCD) {
          throw new Error(`Invalid ZIP64 End of Central Directory signature: ${zipPath}`)
        }
        entryCount = Number(zip64Eocd.readBigUInt64LE(32))
        cdSize = Number(zip64Eocd.readBigUInt64LE(40))
        cdOffset = Number(zip64Eocd.readBigUInt64LE(48))
      }

      const cdBuf = await readExact(fh, cdOffset, cdSize)
      const entries = []
      let pos = 0
      for (let i = 0; i < entryCount; i++) {
        if (pos + 46 > cdBuf.length || cdBuf.readUInt32LE(pos) !== SIG_CENTRAL_DIR) {
          throw new Error(`Corrupt ZIP central directory entry #${i}: ${zipPath}`)
        }
        const method = cdBuf.readUInt16LE(pos + 10)
        let compressedSize = cdBuf.readUInt32LE(pos + 20)
        let uncompressedSize = cdBuf.readUInt32LE(pos + 24)
        const nameLen = cdBuf.readUInt16LE(pos + 28)
        const extraLen = cdBuf.readUInt16LE(pos + 30)
        const commentLen = cdBuf.readUInt16LE(pos + 32)
        let localHeaderOffset = cdBuf.readUInt32LE(pos + 42)

        const rawName = cdBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
        const extra = cdBuf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen)

        if (compressedSize === MAX_U32 || uncompressedSize === MAX_U32 || localHeaderOffset === MAX_U32) {
          ;({ compressedSize, uncompressedSize, localHeaderOffset } = parseZip64Extra(
            extra, compressedSize, uncompressedSize, localHeaderOffset
          ))
        }

        pos += 46 + nameLen + extraLen + commentLen
        if (rawName.endsWith('/')) continue

        const name = normalizeZipEntryPath(rawName)
        entries.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset })
      }

      if (entries.length === 0) {
        throw new Error(`ZIP contains no file entries: ${zipPath}`)
      }
      return new ZipReader(fh, entries)
    } catch (err) {
      await fh.close()
      throw err
    }
  }

  getEntry (entryPath) {
    return this._byLowerName.get(entryPath.toLowerCase()) ?? null
  }

  async readEntry (entry) {
    const localHeader = await readExact(this._fh, entry.localHeaderOffset, 30)
    if (localHeader.readUInt32LE(0) !== SIG_LOCAL_HEADER) {
      throw new Error(`Corrupt ZIP local file header for ${entry.name}`)
    }
    const nameLen = localHeader.readUInt16LE(26)
    const extraLen = localHeader.readUInt16LE(28)
    const dataOffset = entry.localHeaderOffset + 30 + nameLen + extraLen
    const raw = await readExact(this._fh, dataOffset, entry.compressedSize)

    let data
    if (entry.method === METHOD_STORE) {
      data = raw
    } else if (entry.method === METHOD_DEFLATE) {
      data = zlib.inflateRawSync(raw)
    } else {
      throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`)
    }

    if (data.byteLength !== entry.uncompressedSize) {
      throw new Error(`ZIP entry size mismatch for ${entry.name}: expected ${entry.uncompressedSize}, got ${data.byteLength}`)
    }
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }

  getOverlayBundles () {
    const bundles = new Map()
    for (const entry of this.entries) {
      const relPath = normalizeOverlayBundlePath(entry.name)
      const key = relPath.toLowerCase()
      if (bundles.has(key)) {
        throw new Error(`Overlay ZIP contains duplicate bundle path: Bundles2/${relPath}`)
      }
      bundles.set(key, { relPath, entry })
    }
    if (!bundles.has('_.index.bin')) {
      throw new Error('Overlay ZIP does not contain Bundles2/_.index.bin')
    }
    return bundles
  }

  detectKind () {
    const hasIndex = this.entries.some(e => {
      const segments = e.name.split('/')
      const idx = segments.findIndex(s => s.toLowerCase() === 'bundles2')
      return idx >= 0 && segments.slice(idx + 1).join('/').toLowerCase() === '_.index.bin'
    })
    return hasIndex ? 'amsco-overlay' : 'virtual-files'
  }

  async close () {
    if (this._fh) {
      const fh = this._fh
      this._fh = null
      await fh.close()
    }
  }
}
