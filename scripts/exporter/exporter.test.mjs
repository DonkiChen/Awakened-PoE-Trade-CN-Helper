import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import * as zlib from 'zlib'
import * as crypto from 'crypto'
import { ZipReader, normalizeZipEntryPath, normalizeOverlayBundlePath } from './zip-reader.mjs'
import {
  OverlayBundleLoader,
  VirtualFilesOverlayFileLoader,
  SharedCdnBundleLoader,
  NoFileInfoError
} from './loaders.mjs'
import {
  fetchPoeDbPatch,
  fetchLatestIntlPatchVersion,
  extractVersionFromPatchFilename
} from './poedb-client.mjs'
import { parseArgs } from './export.mjs'

/**
 * Builds a minimal valid ZIP buffer supporting STORE (0) and DEFLATE (8).
 * @param {Array<{ name: string, data: Buffer | string, deflate?: boolean }>} entries
 */
function buildZip (entries) {
  const localChunks = []
  const centralChunks = []
  let offset = 0

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8')
    const rawData = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data, 'utf8')
    const method = item.deflate ? 8 : 0
    const compData = item.deflate ? zlib.deflateRawSync(rawData) : rawData

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 flag
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(0, 14) // CRC unused by reader
    local.writeUInt32LE(compData.length, 18)
    local.writeUInt32LE(rawData.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localChunks.push(local, nameBuf, compData)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(0, 16)
    central.writeUInt32LE(compData.length, 20)
    central.writeUInt32LE(rawData.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt32LE(offset, 42)
    centralChunks.push(central, nameBuf)

    offset += local.length + nameBuf.length + compData.length
  }

  const centralBuf = Buffer.concat(centralChunks)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localChunks, centralBuf, eocd])
}

async function withTempDir (fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'poe-overlay-test-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test('normalizeZipEntryPath and normalizeOverlayBundlePath validate paths', () => {
  assert.equal(normalizeZipEntryPath('Data/Traditional Chinese/ClientStrings.datc64'), 'Data/Traditional Chinese/ClientStrings.datc64')
  assert.equal(normalizeOverlayBundlePath('PathOfExile/Bundles2/Art.bundle.bin'), 'Art.bundle.bin')
  assert.equal(normalizeOverlayBundlePath('Bundles2/_.index.bin'), '_.index.bin')

  assert.throws(() => normalizeZipEntryPath('../escape.bin'))
  assert.throws(() => normalizeZipEntryPath('/leading/slash'))
  assert.throws(() => normalizeZipEntryPath('back\\slash'))
  assert.throws(() => normalizeOverlayBundlePath('Data/Mods.datc64'))
})

test('ZipReader reads STORE and DEFLATE entries and detects ZIP kinds', async () => {
  await withTempDir(async (dir) => {
    const amscoZipPath = path.join(dir, 'amsco.zip')
    await fs.writeFile(amscoZipPath, buildZip([
      { name: 'PathOfExile/Bundles2/_.index.bin', data: 'INDEX-DATA', deflate: true },
      { name: 'PathOfExile/Bundles2/Art.bundle.bin', data: 'ART-BUNDLE', deflate: false }
    ]))

    const amsco = await ZipReader.open(amscoZipPath)
    try {
      assert.equal(amsco.detectKind(), 'amsco-overlay')
      const bundles = amsco.getOverlayBundles()
      assert.deepEqual([...bundles.keys()].sort(), ['_.index.bin', 'art.bundle.bin'])
      assert.equal(Buffer.from(await amsco.readEntry(bundles.get('_.index.bin').entry)).toString('utf8'), 'INDEX-DATA')
      assert.equal(Buffer.from(await amsco.readEntry(bundles.get('art.bundle.bin').entry)).toString('utf8'), 'ART-BUNDLE')
    } finally {
      await amsco.close()
    }

    const poedbZipPath = path.join(dir, 'poedb.zip')
    await fs.writeFile(poedbZipPath, buildZip([
      { name: 'data/traditional chinese/clientstrings.datc64', data: 'CS-PATCHED', deflate: true },
      { name: 'metadata/statdescriptions/stat_descriptions.csd', data: 'CSD-PATCHED', deflate: true }
    ]))

    const poedb = await ZipReader.open(poedbZipPath)
    try {
      assert.equal(poedb.detectKind(), 'virtual-files')
      const entry = poedb.getEntry('Data/Traditional Chinese/ClientStrings.datc64')
      assert.ok(entry)
      assert.equal(Buffer.from(await poedb.readEntry(entry)).toString('utf8'), 'CS-PATCHED')
    } finally {
      await poedb.close()
    }
  })
})

test('OverlayBundleLoader serves ZIP bundles first and falls back to base loader', async () => {
  await withTempDir(async (dir) => {
    const restoreZipPath = path.join(dir, 'restore.zip')
    await fs.writeFile(restoreZipPath, buildZip([
      { name: 'Bundles2/_.index.bin', data: 'CLEAN-INDEX', deflate: true },
      { name: 'Bundles2/Tiny_E.bundle.bin', data: 'CLEAN-TINY-E', deflate: false }
    ]))

    const baseFiles = new Map([
      ['_.index.bin', Buffer.from('DIRTY-INDEX')],
      ['Folders/D/data.datc64.bundle.bin', Buffer.from('BASE-DATA-BUNDLE')]
    ])
    const baseLoader = {
      async fetchFile (relPath) {
        const buf = baseFiles.get(relPath)
        if (!buf) throw new Error(`Missing ${relPath}`)
        return new Uint8Array(buf)
      }
    }

    const reader = await ZipReader.open(restoreZipPath)
    try {
      const overlay = new OverlayBundleLoader(reader, baseLoader)
      assert.equal(Buffer.from(await overlay.fetchFile('_.index.bin')).toString('utf8'), 'CLEAN-INDEX')
      assert.equal(Buffer.from(await overlay.fetchFile('Tiny_E.bundle.bin')).toString('utf8'), 'CLEAN-TINY-E')
      assert.equal(Buffer.from(await overlay.fetchFile('Folders/D/data.datc64.bundle.bin')).toString('utf8'), 'BASE-DATA-BUNDLE')
      assert.equal(overlay.overlayHits, 2)
      assert.equal(overlay.baseHits, 1)
    } finally {
      await reader.close()
    }
  })
})

test('VirtualFilesOverlayFileLoader intercepts patched virtual paths and falls back to baseline', async () => {
  await withTempDir(async (dir) => {
    const poedbZipPath = path.join(dir, 'poedb.zip')
    await fs.writeFile(poedbZipPath, buildZip([
      { name: 'data/traditional chinese/activeskills.datc64', data: 'PATCHED-SKILLS', deflate: true }
    ]))

    let cacheCleared = false
    const baseFiles = new Map([
      ['Data/ActiveSkills.datc64', new Uint8Array(Buffer.from('EN-SKILLS'))],
      ['Data/Traditional Chinese/ActiveSkills.datc64', new Uint8Array(Buffer.from('BASE-TC-SKILLS'))]
    ])
    const baseLoader = {
      bundleLoader: { clearBundleCache () { cacheCleared = true } },
      async tryGetFileContents (p) { return baseFiles.get(p) ?? null }
    }

    const reader = await ZipReader.open(poedbZipPath)
    try {
      const overlay = new VirtualFilesOverlayFileLoader(reader, baseLoader)
      assert.equal(
        Buffer.from(await overlay.getFileContents('Data/Traditional Chinese/ActiveSkills.datc64')).toString('utf8'),
        'PATCHED-SKILLS'
      )
      assert.equal(
        Buffer.from(await overlay.getFileContents('Data/ActiveSkills.datc64')).toString('utf8'),
        'EN-SKILLS'
      )
      assert.equal(await overlay.tryGetFileContents('Data/DoesNotExist.datc64'), null)
      await assert.rejects(() => overlay.getFileContents('Data/DoesNotExist.datc64'), NoFileInfoError)

      overlay.bundleLoader.clearBundleCache()
      assert.equal(cacheCleared, true)
      assert.equal(overlay.overlayHits, 1)
      assert.equal(overlay.baseHits, 1)
    } finally {
      await reader.close()
    }
  })
})

test('SharedCdnBundleLoader caches per version without wiping siblings and retries transient errors', async () => {
  await withTempDir(async (dir) => {
    const calls = new Map()
    const mockFetch = async (url) => {
      const count = (calls.get(url) ?? 0) + 1
      calls.set(url, count)
      if (url.includes('retry.bundle.bin') && count === 1) {
        return { ok: false, status: 503, statusText: 'Service Unavailable' }
      }
      if (url.includes('missing.bundle.bin')) {
        return { ok: false, status: 404, statusText: 'Not Found' }
      }
      const payload = Buffer.from(`PAYLOAD:${url}`)
      return { ok: true, status: 200, arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) }
    }

    const v1 = await SharedCdnBundleLoader.create(dir, '3.30.0.4.3', { fetchImpl: mockFetch, retries: 2 })
    const v2 = await SharedCdnBundleLoader.create(dir, '3.30.0.9.2', { fetchImpl: mockFetch, retries: 2 })

    const b1 = await v1.fetchFile('Folders/2/data.datc64.bundle.bin')
    assert.match(Buffer.from(b1).toString('utf8'), /3\.30\.0\.4\.3\/Bundles2\/Folders\/2\/data\.datc64\.bundle\.bin/)
    // Second fetch should come from cache
    const b1Cached = await v1.fetchFile('Folders/2/data.datc64.bundle.bin')
    assert.deepEqual(b1Cached, b1)
    assert.equal(v1.downloadedFiles, 1)
    assert.equal(v1.cachedHits, 1)

    // Fetching v2 must NOT delete v1 cache
    await v2.fetchFile('retry.bundle.bin')
    assert.equal(v2.downloadedFiles, 1)
    await fs.access(path.join(dir, 'cdn', '3.30.0.4.3', 'Folders@2@data.datc64.bundle.bin'))

    // 404 fails fast with proxy hint
    await assert.rejects(() => v2.fetchFile('missing.bundle.bin'), /HTTPS_PROXY/)
  })
})

test('poedb-client downloads, verifies MD5, caches, and extracts patch versions', async () => {
  assert.equal(
    extractVersionFromPatchFilename('3.30.0d_Hotfix_3(3.30.0.4.3)_[Poe1][EPIC,解压覆盖同名文件]国际服汉化+功能补丁_[方正准圆]双切简体(查价)_v3.0.zip'),
    '3.30.0.4.3'
  )
  assert.equal(extractVersionFromPatchFilename('no_version_here.zip'), null)

  await withTempDir(async (dir) => {
    const zipBytes = buildZip([{ name: 'data/traditional chinese/words.datc64', data: 'WORDS', deflate: true }])
    const md5 = crypto.createHash('md5').update(zipBytes).digest('hex')
    let zipFetchCount = 0

    const mockFetch = async (url) => {
      if (url.endsWith('/pin_cn.json')) {
        return { ok: true, status: 200, json: async () => ({ version: '3.30.0.9.2', md5 }) }
      }
      if (url.endsWith(`/${md5}.zip`)) {
        zipFetchCount++
        return { ok: true, status: 200, arrayBuffer: async () => zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength) }
      }
      if (url.endsWith('/latest.txt')) {
        return { ok: true, status: 200, text: async () => '3.30.0.9.2\n' }
      }
      return { ok: false, status: 404 }
    }

    const first = await fetchPoeDbPatch(dir, { fetchImpl: mockFetch })
    assert.equal(first.version, '3.30.0.9.2')
    assert.equal(first.fromCache, false)
    assert.equal(zipFetchCount, 1)

    const second = await fetchPoeDbPatch(dir, { fetchImpl: mockFetch })
    assert.equal(second.fromCache, true)
    assert.equal(zipFetchCount, 1)

    const latest = await fetchLatestIntlPatchVersion({ fetchImpl: mockFetch })
    assert.equal(latest, '3.30.0.9.2')
  })
})

test('parseArgs validates CLI options', () => {
  const parsed = parseArgs(['--check', '--intl-mode', 'cdn', '--sources', 'intl_poedb,tencent_amsco2'])
  assert.equal(parsed.check, true)
  assert.equal(parsed.intlMode, 'cdn')
  assert.deepEqual(parsed.sources, ['intl_poedb', 'tencent_amsco2'])

  assert.throws(() => parseArgs(['--intl-mode', 'bogus']))
  assert.throws(() => parseArgs(['--sources', 'unknown_source']))
  assert.throws(() => parseArgs(['--unknown-flag']))
})
