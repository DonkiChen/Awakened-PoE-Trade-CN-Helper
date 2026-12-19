import * as fs from 'fs/promises'
import * as path from 'path'
import * as crypto from 'crypto'

export const POEDB_METADATA_URL = 'https://poedb.tw/fg/pin_cn.json'
export const LATEST_PATCH_VERSION_URL = 'https://raw.githubusercontent.com/poe-tool-dev/latest-patch-version/main/latest.txt'

function isMd5 (value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value)
}

async function computeFileMd5 (filePath) {
  const data = await fs.readFile(filePath)
  return crypto.createHash('md5').update(data).digest('hex')
}

/**
 * Queries poedb.tw metadata and ensures the verified ZIP exists in cacheDir.
 * @param {string} cacheDir
 * @param {{ fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<{ version: string, md5: string, zipPath: string, fromCache: boolean }>}
 */
export async function fetchPoeDbPatch (cacheDir, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const metaResp = await fetchImpl(POEDB_METADATA_URL)
  if (!metaResp.ok) {
    throw new Error(`Failed to fetch poedb metadata (${POEDB_METADATA_URL}): HTTP ${metaResp.status}`)
  }
  const meta = await metaResp.json()
  const version = typeof meta?.version === 'string' ? meta.version.trim() : ''
  const md5 = typeof meta?.md5 === 'string' ? meta.md5.trim().toLowerCase() : ''

  if (!version) {
    throw new Error('poedb metadata is missing "version"')
  }
  if (!isMd5(md5)) {
    throw new Error(`poedb metadata contains invalid "md5": ${meta?.md5}`)
  }

  const poedbCacheDir = path.join(cacheDir, 'poedb')
  await fs.mkdir(poedbCacheDir, { recursive: true })
  const zipPath = path.join(poedbCacheDir, `${md5}.zip`)

  try {
    const existingMd5 = await computeFileMd5(zipPath)
    if (existingMd5 === md5) {
      return { version, md5, zipPath, fromCache: true }
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err
  }

  const zipUrl = `https://poedb.tw/fg/${md5}.zip`
  console.log(`[INFO] Downloading poedb patch (${version}) from ${zipUrl}...`)
  const zipResp = await fetchImpl(zipUrl)
  if (!zipResp.ok) {
    throw new Error(`Failed to download poedb patch (${zipUrl}): HTTP ${zipResp.status}`)
  }
  const buf = Buffer.from(await zipResp.arrayBuffer())
  const actualMd5 = crypto.createHash('md5').update(buf).digest('hex')
  if (actualMd5 !== md5) {
    throw new Error(`poedb ZIP MD5 mismatch: expected ${md5}, actual ${actualMd5}`)
  }

  const tmpPath = `${zipPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(tmpPath, buf)
  await fs.rename(tmpPath, zipPath)
  return { version, md5, zipPath, fromCache: false }
}

/**
 * Fetches the latest international PoE1 patch version string (e.g. "3.30.0.9.2").
 * @param {{ fetchImpl?: typeof fetch }} [options]
 */
export async function fetchLatestIntlPatchVersion (options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const resp = await fetchImpl(LATEST_PATCH_VERSION_URL)
  if (!resp.ok) {
    throw new Error(`Failed to fetch latest patch version (${LATEST_PATCH_VERSION_URL}): HTTP ${resp.status}`)
  }
  const version = (await resp.text()).trim()
  if (!/^\d+\.\d+\.\d+\.\d+(?:\.\d+)?$/.test(version)) {
    throw new Error(`Unexpected latest patch version format: "${version}"`)
  }
  return version
}

/**
 * Extracts a PoE patch version such as "3.30.0.4.3" from an Amsco ZIP filename
 * like "3.30.0d_Hotfix_3(3.30.0.4.3)_[Poe1][EPIC,...].zip".
 * @param {string} zipPath
 * @returns {string | null}
 */
export function extractVersionFromPatchFilename (zipPath) {
  const base = path.basename(zipPath)
  const parenMatch = base.match(/\((\d+\.\d+\.\d+\.\d+(?:\.\d+)?)\)/)
  if (parenMatch) return parenMatch[1]
  const bareMatch = base.match(/(?:^|[^0-9.])(\d+\.\d+\.\d+\.\d+(?:\.\d+)?)(?:[^0-9.]|$)/)
  return bareMatch ? bareMatch[1] : null
}
