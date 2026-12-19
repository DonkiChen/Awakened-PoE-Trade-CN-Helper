import * as fs from 'fs/promises'
import * as path from 'path'
import * as crypto from 'crypto'
import { decompressSliceInBundle, decompressedBundleSize } from '../../poe-dat-viewer/lib/dist/bundles/bundle.js'
import { getFileInfo, readIndexBundle } from '../../poe-dat-viewer/lib/dist/bundles/index-bundle.js'
import { FileLoader, NoFileInfoError, toCdnUrl, BUNDLES_DIR } from '../../poe-dat-viewer/lib/dist/bundles/load-util.js'
import { CachingBundleLoader, SteamBundleLoader } from '../../poe-dat-viewer/lib/dist/cli/bundle-loaders.js'

export { FileLoader, CachingBundleLoader, SteamBundleLoader, NoFileInfoError, toCdnUrl, BUNDLES_DIR }

function delay (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export class SharedCdnBundleLoader {
  /**
   * @param {string} cacheDir
   * @param {string} patchVer
   * @param {{ fetchImpl?: typeof fetch, cdnBaseUrl?: string, retries?: number }} [options]
   */
  constructor (cacheDir, patchVer, options = {}) {
    this.cacheDir = cacheDir
    this.patchVer = patchVer
    this.fetchImpl = options.fetchImpl ?? fetch
    this.cdnBaseUrl = options.cdnBaseUrl ?? process.env.POE_CDN_BASE_URL ?? ''
    this.retries = options.retries ?? 2
    this.downloadedFiles = 0
    this.cachedHits = 0
  }

  static async create (cacheRoot, patchVer, options = {}) {
    const cacheDir = path.join(cacheRoot, 'cdn', patchVer)
    await fs.mkdir(cacheDir, { recursive: true })
    return new SharedCdnBundleLoader(cacheDir, patchVer, options)
  }

  _buildUrl (name) {
    if (this.cdnBaseUrl) {
      const base = this.cdnBaseUrl.replace(/\/+$/, '')
      return `${base}/${this.patchVer}/${BUNDLES_DIR}/${name}`
    }
    return toCdnUrl(this.patchVer, name)
  }

  async fetchFile (name) {
    const safeName = name.replace(/\\/g, '/').replace(/\//g, '@')
    const cachedFilePath = path.join(this.cacheDir, safeName)

    try {
      const cached = await fs.readFile(cachedFilePath)
      this.cachedHits++
      return new Uint8Array(cached.buffer, cached.byteOffset, cached.byteLength)
    } catch (err) {
      if (err && err.code !== 'ENOENT') throw err
    }

    const url = this._buildUrl(name)
    let lastError = null

    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt > 0) {
        await delay(500 * attempt)
      }
      try {
        console.log(`Loading from CDN: ${name} (${url})`)
        const response = await this.fetchImpl(url)
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} ${response.statusText} for ${url}`)
        }
        const arrayBuf = await response.arrayBuffer()
        const bundleBin = new Uint8Array(arrayBuf)

        const tmpPath = `${cachedFilePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
        await fs.writeFile(tmpPath, bundleBin)
        await fs.rename(tmpPath, cachedFilePath)
        this.downloadedFiles++
        return bundleBin
      } catch (err) {
        lastError = err
        if (err instanceof Error && /^HTTP 404\b/.test(err.message)) {
          break
        }
      }
    }

    const detail = lastError instanceof Error ? lastError.message : String(lastError)
    throw new Error(
      `Failed to fetch "${name}" from PoE CDN (${url}): ${detail}. ` +
      'If patch.poecdn.com is unreachable directly, configure HTTPS_PROXY/HTTP_PROXY (with NODE_USE_ENV_PROXY=1) ' +
      'or use --intl-mode local with an installed client.'
    )
  }
}

/**
 * Bundle-level read-only overlay. Useful for applying a restore ZIP on top of a
 * locally patched game directory so we can read clean unpatched data without
 * modifying any files on disk.
 */
export class OverlayBundleLoader {
  /**
   * @param {import('./zip-reader.mjs').ZipReader} zipReader
   * @param {{ fetchFile: (relPath: string) => Promise<Uint8Array> }} baseLoader
   */
  constructor (zipReader, baseLoader) {
    this._zipReader = zipReader
    this._baseLoader = baseLoader
    this._overlayBundles = zipReader.getOverlayBundles()
    this.overlayHits = 0
    this.baseHits = 0
  }

  async fetchFile (name) {
    const normalized = name.replace(/\\/g, '/').toLowerCase()
    const match = this._overlayBundles.get(normalized)
    if (match) {
      this.overlayHits++
      return await this._zipReader.readEntry(match.entry)
    }
    this.baseHits++
    return await this._baseLoader.fetchFile(name)
  }
}

/**
 * File-level read-only virtual overlay for Amsco overlay ZIPs (which contain
 * Bundles2/_.index.bin + one or more repacked bundle files like Art.bundle.bin
 * or Tiny_E.bundle.bin).
 *
 * Only virtual file paths whose index entry points to a bundle actually present
 * inside the ZIP are served from the ZIP; all other paths fall back to the
 * baseline FileLoader (using the baseline's own _.index.bin and bundles).
 */
export class AmscoOverlayFileLoader {
  /**
   * @param {import('./zip-reader.mjs').ZipReader} zipReader
   * @param {{ bundlesInfo: Uint8Array, filesInfo: Uint8Array }} patchIndex
   * @param {Map<string, { relPath: string, entry: any }>} patchBundles
   * @param {FileLoader} baseLoader
   */
  constructor (zipReader, patchIndex, patchBundles, baseLoader) {
    this._zipReader = zipReader
    this._patchIndex = patchIndex
    this._patchBundles = patchBundles
    this._baseLoader = baseLoader
    this._bundleCache = new Map()
    this.overlayHits = 0
    this.baseHits = 0
    this.bundleLoader = {
      clearBundleCache: () => {
        if (typeof this._baseLoader.bundleLoader?.clearBundleCache === 'function') {
          this._baseLoader.bundleLoader.clearBundleCache()
        }
      }
    }
  }

  static async create (zipReader, baseLoader) {
    const allBundles = zipReader.getOverlayBundles()
    const indexRecord = allBundles.get('_.index.bin')
    if (!indexRecord) {
      throw new Error('Amsco overlay ZIP is missing Bundles2/_.index.bin')
    }
    const indexBin = await zipReader.readEntry(indexRecord.entry)
    const indexDecompressed = new Uint8Array(decompressedBundleSize(indexBin))
    decompressSliceInBundle(indexBin, 0, indexDecompressed)
    const parsedIndex = readIndexBundle(indexDecompressed)

    const patchBundles = new Map()
    for (const [key, val] of allBundles.entries()) {
      if (key !== '_.index.bin') {
        patchBundles.set(key, val)
      }
    }
    if (patchBundles.size === 0) {
      throw new Error('Amsco overlay ZIP contains _.index.bin but no patched .bundle.bin files')
    }

    return new AmscoOverlayFileLoader(zipReader, parsedIndex, patchBundles, baseLoader)
  }

  async _getPatchBundle (bundleKey) {
    let cached = this._bundleCache.get(bundleKey)
    if (!cached) {
      const record = this._patchBundles.get(bundleKey)
      cached = await this._zipReader.readEntry(record.entry)
      this._bundleCache.set(bundleKey, cached)
    }
    return cached
  }

  async tryGetFileContents (fullPath) {
    const location = getFileInfo(fullPath, this._patchIndex.bundlesInfo, this._patchIndex.filesInfo)
    if (location) {
      const bundleKey = location.bundle.replace(/\\/g, '/').toLowerCase()
      if (this._patchBundles.has(bundleKey)) {
        const bundleBin = await this._getPatchBundle(bundleKey)
        const contents = new Uint8Array(location.size)
        decompressSliceInBundle(bundleBin, location.offset, contents)
        this.overlayHits++
        return contents
      }
    }
    const result = await this._baseLoader.tryGetFileContents(fullPath)
    if (result !== null) this.baseHits++
    return result
  }

  async getFileContents (fullPath) {
    const contents = await this.tryGetFileContents(fullPath)
    if (!contents) throw new NoFileInfoError(fullPath)
    return contents
  }

  clearOverlayCache () {
    this._bundleCache.clear()
  }
}

/**
 * File-level read-only virtual overlay for PoeDB-style ZIPs containing raw
 * virtual game files (e.g. data/traditional chinese/*.datc64, metadata/.../*.csd).
 */
export class VirtualFilesOverlayFileLoader {
  /**
   * @param {import('./zip-reader.mjs').ZipReader} zipReader
   * @param {FileLoader} baseLoader
   */
  constructor (zipReader, baseLoader) {
    this._zipReader = zipReader
    this._baseLoader = baseLoader
    this.overlayHits = 0
    this.baseHits = 0
    this.bundleLoader = {
      clearBundleCache: () => {
        if (typeof this._baseLoader.bundleLoader?.clearBundleCache === 'function') {
          this._baseLoader.bundleLoader.clearBundleCache()
        }
      }
    }
  }

  async tryGetFileContents (fullPath) {
    const normalized = fullPath.replace(/\\/g, '/')
    const entry = this._zipReader.getEntry(normalized)
    if (entry) {
      this.overlayHits++
      return await this._zipReader.readEntry(entry)
    }
    const result = await this._baseLoader.tryGetFileContents(fullPath)
    if (result !== null) this.baseHits++
    return result
  }

  async getFileContents (fullPath) {
    const contents = await this.tryGetFileContents(fullPath)
    if (!contents) throw new NoFileInfoError(fullPath)
    return contents
  }
}

export async function createPatchOverlayFileLoader (zipReader, baseLoader) {
  const kind = zipReader.detectKind()
  if (kind === 'amsco-overlay') {
    return await AmscoOverlayFileLoader.create(zipReader, baseLoader)
  }
  return new VirtualFilesOverlayFileLoader(zipReader, baseLoader)
}

const AMSCO_PROBE_PATHS = [
  'Metadata/StatDescriptions/stat_descriptions.csd',
  'Data/Traditional Chinese/ClientStrings.datc64',
  'Data/Simplified Chinese/ClientStrings.datc64'
]

const BASELINE_COMPAT_PROBE_PATHS = [
  'Data/Stats.datc64',
  'Data/Mods.datc64',
  'Data/ClientStrings.datc64'
]

function parseIndexFromBin (indexBin) {
  const indexDecompressed = new Uint8Array(decompressedBundleSize(indexBin))
  decompressSliceInBundle(indexBin, 0, indexDecompressed)
  return readIndexBundle(indexDecompressed)
}

/**
 * Inspects a local game's Bundles2/_.index.bin against suspect Amsco bundle
 * names (e.g. art.bundle.bin, tiny_e.bundle.bin) and an optional restore ZIP's
 * _.index.bin to determine:
 *   - isPatched: whether core localization files currently point to suspect bundles
 *   - restoreCompatible: whether untouched English tables share identical bundle
 *     locations between the local index and restore ZIP index
 *
 * @param {string} gameDir
 * @param {Iterable<string>} suspectBundleNames
 * @param {import('./zip-reader.mjs').ZipReader | null} [restoreZipReader]
 */
export async function inspectLocalGameIndex (gameDir, suspectBundleNames, restoreZipReader = null) {
  const suspects = new Set([...suspectBundleNames].map(s => s.replace(/\\/g, '/').toLowerCase()))
  suspects.delete('_.index.bin')

  const indexPath = path.join(gameDir, BUNDLES_DIR, '_.index.bin')
  const localIndex = parseIndexFromBin(await fs.readFile(indexPath))

  let isPatched = false
  if (suspects.size > 0) {
    for (const probePath of AMSCO_PROBE_PATHS) {
      const info = getFileInfo(probePath, localIndex.bundlesInfo, localIndex.filesInfo)
      if (info && suspects.has(info.bundle.replace(/\\/g, '/').toLowerCase())) {
        isPatched = true
        break
      }
    }
  }

  let restoreCompatible = false
  if (restoreZipReader) {
    const restoreIndexEntry = restoreZipReader.getOverlayBundles().get('_.index.bin')
    if (restoreIndexEntry) {
      const restoreIndex = parseIndexFromBin(await restoreZipReader.readEntry(restoreIndexEntry.entry))
      let matchedCount = 0
      restoreCompatible = true
      for (const probePath of BASELINE_COMPAT_PROBE_PATHS) {
        const localInfo = getFileInfo(probePath, localIndex.bundlesInfo, localIndex.filesInfo)
        const restoreInfo = getFileInfo(probePath, restoreIndex.bundlesInfo, restoreIndex.filesInfo)
        if (!localInfo || !restoreInfo) continue
        matchedCount++
        if (
          localInfo.bundle !== restoreInfo.bundle ||
          localInfo.offset !== restoreInfo.offset ||
          localInfo.size !== restoreInfo.size
        ) {
          restoreCompatible = false
          break
        }
      }
      if (matchedCount === 0) restoreCompatible = false
    }
  }

  return { isPatched, restoreCompatible }
}
