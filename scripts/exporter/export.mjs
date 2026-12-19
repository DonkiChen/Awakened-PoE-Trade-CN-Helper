#!/usr/bin/env node

import * as fs from 'fs/promises'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { ZipReader } from './zip-reader.mjs'
import {
  FileLoader,
  CachingBundleLoader,
  SteamBundleLoader,
  SharedCdnBundleLoader,
  OverlayBundleLoader,
  createPatchOverlayFileLoader,
  inspectLocalGameIndex,
  BUNDLES_DIR
} from './loaders.mjs'
import {
  fetchPoeDbPatch,
  fetchLatestIntlPatchVersion,
  extractVersionFromPatchFilename
} from './poedb-client.mjs'
import { exportFiles } from '../../poe-dat-viewer/lib/dist/cli/export-files.js'
import { exportTables } from '../../poe-dat-viewer/lib/dist/cli/export-tables.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..', '..')

export const DEFAULT_PATTERNS = {
  intlRestore: /.*国际服\[EPIC\]还原包\.zip$/,
  intlPatch: /.*\[Poe1\]\[EPIC,解压覆盖同名文件\]国际服汉化\+功能补丁_\[方正准圆\]双切简体\(查价\)_v\d\.0\.zip$/,
  tencentRestore: /.*国服还原包\.zip$/,
  tencentPatch: /.*国服功能补丁\+简改\(v2\)\+查价_V.*_(正式版|抢先版)\.zip$/
}

const ALL_SOURCES = ['intl_amsco2', 'intl_poedb', 'tencent', 'tencent_amsco2']

function printHelp () {
  console.log(`Usage: node scripts/exporter/export.mjs [options]

Read-only PoE game data exporter with virtual patch overlays (never modifies game files).

Options:
  --check                         Validate template, patch ZIPs, and execution plan without exporting
  --sources <list>                Comma-separated subset of: ${ALL_SOURCES.join(',')}
  --intl-mode <auto|cdn|local>    Baseline mode for intl sources (default: auto)
                                    auto:  use local --intl-game-path if present, otherwise CDN
                                    cdn:   fetch baseline bundles from patch.poecdn.com (no local intl client needed)
                                    local: read local --intl-game-path only (read-only)
  --intl-game-path <dir>          Local international PoE installation directory (optional in cdn/auto mode)
  --tencent-game-path <dir>       Local Tencent PoE installation directory (read-only)
  --intl-amsco-version <ver>      Override PoE CDN version for intl_amsco2 (auto-parsed from ZIP filename)
  --intl-poedb-version <ver>      Override PoE CDN version for intl_poedb (defaults to poedb pin_cn.json version)
  --intl-patch-zip <file>         Explicit intl Amsco patch ZIP path
  --intl-restore-zip <file>       Optional intl restore ZIP (read-only clean baseline overlay for local mode)
  --tencent-patch-zip <file>      Explicit Tencent Amsco patch ZIP path
  --tencent-restore-zip <file>    Optional Tencent restore ZIP (read-only clean baseline overlay for local mode)
  --poedb-zip <file>              Optional local poedb patch ZIP (skips downloading from poedb.tw)
  --patch-dir <dir>               Directory containing patch/restore ZIPs (default: scripts/patch)
  --exported-dir <dir>            Output root directory (default: data_repo/exported)
  --cache-dir <dir>               Cache directory for CDN bundles and poedb ZIPs (default: data_repo/exported/.cache)
  --template <file>               Config template JSON path (default: data_repo/exported/config.template.json)
  -h, --help                      Show this help message
`)
}

export function parseArgs (argv) {
  const opts = {
    check: false,
    sources: null,
    intlMode: (process.env.INTL_MODE || 'auto').toLowerCase(),
    intlGamePath: process.env.INTL_GAME_PATH || '',
    tencentGamePath: process.env.TENCENT_GAME_PATH || '',
    intlAmscoVersion: process.env.INTL_AMSCO_VERSION || '',
    intlPoeDbVersion: process.env.INTL_POEDB_VERSION || '',
    intlPatchZip: '',
    intlRestoreZip: '',
    tencentPatchZip: '',
    tencentRestoreZip: '',
    poedbZip: '',
    patchDir: path.join(DEFAULT_ROOT_DIR, 'scripts', 'patch'),
    exportedDir: path.join(DEFAULT_ROOT_DIR, 'data_repo', 'exported'),
    cacheDir: '',
    templatePath: '',
    help: false
  }

  const readValue = (flag, i) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
      throw new Error(`Missing value for ${flag}`)
    }
    return argv[i + 1]
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true
        break
      case '--check':
        opts.check = true
        break
      case '--sources':
        opts.sources = readValue(arg, i++).split(',').map(s => s.trim()).filter(Boolean)
        break
      case '--intl-mode':
        opts.intlMode = readValue(arg, i++).toLowerCase()
        break
      case '--intl-game-path':
        opts.intlGamePath = readValue(arg, i++)
        break
      case '--tencent-game-path':
        opts.tencentGamePath = readValue(arg, i++)
        break
      case '--intl-amsco-version':
        opts.intlAmscoVersion = readValue(arg, i++)
        break
      case '--intl-poedb-version':
        opts.intlPoeDbVersion = readValue(arg, i++)
        break
      case '--intl-patch-zip':
        opts.intlPatchZip = readValue(arg, i++)
        break
      case '--intl-restore-zip':
        opts.intlRestoreZip = readValue(arg, i++)
        break
      case '--tencent-patch-zip':
        opts.tencentPatchZip = readValue(arg, i++)
        break
      case '--tencent-restore-zip':
        opts.tencentRestoreZip = readValue(arg, i++)
        break
      case '--poedb-zip':
        opts.poedbZip = readValue(arg, i++)
        break
      case '--patch-dir':
        opts.patchDir = path.resolve(readValue(arg, i++))
        break
      case '--exported-dir':
        opts.exportedDir = path.resolve(readValue(arg, i++))
        break
      case '--cache-dir':
        opts.cacheDir = path.resolve(readValue(arg, i++))
        break
      case '--template':
        opts.templatePath = path.resolve(readValue(arg, i++))
        break
      default:
        throw new Error(`Unknown option: ${arg}`)
    }
  }

  if (!['auto', 'cdn', 'local'].includes(opts.intlMode)) {
    throw new Error(`--intl-mode must be one of auto, cdn, local (got "${opts.intlMode}")`)
  }
  if (opts.sources) {
    for (const src of opts.sources) {
      if (!ALL_SOURCES.includes(src)) {
        throw new Error(`Unknown source "${src}". Supported: ${ALL_SOURCES.join(', ')}`)
      }
    }
  }

  if (!opts.cacheDir) {
    opts.cacheDir = path.join(opts.exportedDir, '.cache')
  }
  if (!opts.templatePath) {
    opts.templatePath = path.join(opts.exportedDir, 'config.template.json')
  }
  return opts
}

async function exists (targetPath) {
  if (!targetPath) return false
  try {
    await fs.access(targetPath)
    return true
  } catch {
    return false
  }
}

async function hasGameIndex (gameDir) {
  if (!gameDir) return false
  return await exists(path.join(gameDir, BUNDLES_DIR, '_.index.bin'))
}

async function findMatchingZip (patchDir, pattern, label) {
  if (!await exists(patchDir)) return ''
  const entries = await fs.readdir(patchDir, { withFileTypes: true })
  const matches = entries
    .filter(e => e.isFile() && e.name.toLowerCase().endsWith('.zip') && pattern.test(e.name))
    .map(e => path.join(patchDir, e.name))
  if (matches.length > 1) {
    throw new Error(`Multiple ${label} ZIPs matched in ${patchDir}:\n  ${matches.join('\n  ')}`)
  }
  return matches[0] || ''
}

async function loadConfigTemplate (templatePath) {
  const raw = await fs.readFile(templatePath, 'utf8')
  const config = JSON.parse(raw)
  if (config.steam !== '__GAME_PATH__' || !Array.isArray(config.translations) || config.translations[1] !== '__TARGET_LANGUAGE__') {
    throw new Error(`Config template is missing expected placeholders (__GAME_PATH__ / __TARGET_LANGUAGE__): ${templatePath}`)
  }
  return config
}

function buildSourceConfig (template, { targetLanguage, gamePath, cdnVersion }) {
  const config = structuredClone(template)
  config.translations[1] = targetLanguage
  if (cdnVersion) {
    delete config.steam
    config.patch = cdnVersion
  } else {
    delete config.patch
    config.steam = gamePath
  }
  return config
}

async function validateZipFile (zipPath, expectedKind, label) {
  const reader = await ZipReader.open(zipPath)
  try {
    const kind = reader.detectKind()
    if (expectedKind && kind !== expectedKind) {
      throw new Error(`${label} (${path.basename(zipPath)}) has unexpected ZIP kind "${kind}", expected "${expectedKind}"`)
    }
    let bundleKeys = []
    if (kind === 'amsco-overlay') {
      bundleKeys = [...reader.getOverlayBundles().keys()]
    }
    return { kind, fileCount: reader.entries.length, bundleKeys }
  } finally {
    await reader.close()
  }
}

async function resolveRestoreOverlayForLocalGame ({ gamePath, explicitRestoreZip, discoveredRestoreZip, suspectBundleKeys, label }) {
  if (explicitRestoreZip) {
    await validateZipFile(explicitRestoreZip, 'amsco-overlay', `${label} restore ZIP`)
    return explicitRestoreZip
  }
  if (!discoveredRestoreZip) {
    if (suspectBundleKeys.length > 0) {
      const { isPatched } = await inspectLocalGameIndex(gamePath, suspectBundleKeys)
      if (isPatched) {
        console.warn(
          `[WARN] Local ${label} game appears to have an Amsco patch applied on disk, ` +
          `and no ${label} restore ZIP was found in scripts/patch/. Clean baseline tables/CSDs may reflect patched files.`
        )
      }
    }
    return ''
  }
  const restoreReader = await ZipReader.open(discoveredRestoreZip)
  try {
    if (restoreReader.detectKind() !== 'amsco-overlay') {
      throw new Error(`${label} restore ZIP (${path.basename(discoveredRestoreZip)}) is not a valid overlay ZIP`)
    }
    const bundleKeys = [...restoreReader.getOverlayBundles().keys()]
    const { isPatched, restoreCompatible } = await inspectLocalGameIndex(gamePath, bundleKeys, restoreReader)
    if (!isPatched) {
      console.log(`[INFO] Local ${label} game is already clean on disk; skipping restore ZIP ${path.basename(discoveredRestoreZip)}.`)
      return ''
    }
    if (!restoreCompatible) {
      console.warn(
        `[WARN] Local ${label} game has an Amsco patch applied, but ${path.basename(discoveredRestoreZip)} ` +
        'does not match the installed game version (skipping restore overlay to avoid bundle offset mismatch).'
      )
      return ''
    }
    console.log(`[INFO] Detected Amsco patch on local ${label} game; will use ${path.basename(discoveredRestoreZip)} as read-only clean baseline overlay.`)
    return discoveredRestoreZip
  } finally {
    await restoreReader.close()
  }
}

async function createBaselineLoader ({ mode, gamePath, restoreZipPath, cdnVersion, cacheDir }) {
  let restoreReader = null
  let cdnLoader = null
  try {
    let rawBundleLoader
    if (mode === 'cdn') {
      cdnLoader = await SharedCdnBundleLoader.create(cacheDir, cdnVersion)
      rawBundleLoader = cdnLoader
    } else {
      const steamLoader = new SteamBundleLoader(gamePath)
      if (restoreZipPath) {
        restoreReader = await ZipReader.open(restoreZipPath)
        rawBundleLoader = new OverlayBundleLoader(restoreReader, steamLoader)
      } else {
        rawBundleLoader = steamLoader
      }
    }
    const cachingLoader = new CachingBundleLoader(rawBundleLoader)
    const fileLoader = await FileLoader.create(cachingLoader)
    return {
      fileLoader,
      cdnLoader,
      async close () {
        cachingLoader.clearBundleCache()
        if (restoreReader) await restoreReader.close()
      }
    }
  } catch (err) {
    if (restoreReader) await restoreReader.close()
    throw err
  }
}

async function runExportForSource ({
  sourceName,
  targetLanguage,
  baselineMode,
  gamePath,
  restoreZipPath,
  cdnVersion,
  patchZipPath,
  template,
  exportedDir,
  cacheDir
}) {
  const sourceDir = path.join(exportedDir, sourceName)
  await fs.mkdir(sourceDir, { recursive: true })

  const sourceConfig = buildSourceConfig(template, { targetLanguage, gamePath, cdnVersion })
  const configPath = path.join(sourceDir, 'config.json')
  await fs.writeFile(configPath, JSON.stringify(sourceConfig, null, 2), 'utf8')

  const baselineDesc = baselineMode === 'cdn'
    ? `CDN (${cdnVersion})`
    : restoreZipPath
      ? `local read-only (${gamePath}) + restore overlay (${path.basename(restoreZipPath)})`
      : `local read-only (${gamePath})`
  const overlayDesc = patchZipPath ? path.basename(patchZipPath) : 'none'
  console.log(`\n[INFO] Exporting ${sourceName}...`)
  console.log(`       Baseline: ${baselineDesc}`)
  console.log(`       Overlay:  ${overlayDesc}`)

  const baseline = await createBaselineLoader({
    mode: baselineMode,
    gamePath,
    restoreZipPath,
    cdnVersion,
    cacheDir
  })

  let patchReader = null
  let activeLoader = baseline.fileLoader
  try {
    if (patchZipPath) {
      patchReader = await ZipReader.open(patchZipPath)
      activeLoader = await createPatchOverlayFileLoader(patchReader, baseline.fileLoader)
    }

    const prevCwd = process.cwd()
    process.chdir(sourceDir)
    try {
      await exportFiles(sourceConfig, path.join(sourceDir, 'files'), activeLoader)
      await exportTables(sourceConfig, path.join(sourceDir, 'tables'), activeLoader)
    } finally {
      process.chdir(prevCwd)
    }

    if (patchZipPath && typeof activeLoader.overlayHits === 'number') {
      console.log(`[INFO] ${sourceName} file reads: ${activeLoader.overlayHits} from patch ZIP, ${activeLoader.baseHits} from baseline`)
    }
    if (baseline.cdnLoader) {
      console.log(`[INFO] ${sourceName} CDN bundles: ${baseline.cdnLoader.downloadedFiles} downloaded, ${baseline.cdnLoader.cachedHits} from cache`)
    }
    console.log(`[INFO] Finished ${sourceName}.`)
  } finally {
    if (typeof activeLoader.clearOverlayCache === 'function') {
      activeLoader.clearOverlayCache()
    }
    if (patchReader) await patchReader.close()
    await baseline.close()
  }
}

async function main () {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  const template = await loadConfigTemplate(opts.templatePath)

  const intlPatchZip = opts.intlPatchZip || await findMatchingZip(opts.patchDir, DEFAULT_PATTERNS.intlPatch, 'intl patch')
  const discoveredIntlRestoreZip = opts.intlRestoreZip ? '' : await findMatchingZip(opts.patchDir, DEFAULT_PATTERNS.intlRestore, 'intl restore')
  const tencentPatchZip = opts.tencentPatchZip || await findMatchingZip(opts.patchDir, DEFAULT_PATTERNS.tencentPatch, 'tencent patch')
  const discoveredTencentRestoreZip = opts.tencentRestoreZip ? '' : await findMatchingZip(opts.patchDir, DEFAULT_PATTERNS.tencentRestore, 'tencent restore')

  const hasIntlLocal = await hasGameIndex(opts.intlGamePath)
  const hasTencentLocal = await hasGameIndex(opts.tencentGamePath)

  let effectiveIntlMode = opts.intlMode
  if (effectiveIntlMode === 'auto') {
    effectiveIntlMode = hasIntlLocal ? 'local' : 'cdn'
  }

  const requestedSources = opts.sources ?? (() => {
    const auto = []
    if (intlPatchZip && (effectiveIntlMode === 'cdn' || hasIntlLocal)) {
      auto.push('intl_amsco2')
    }
    if (opts.poedbZip || effectiveIntlMode === 'cdn' || hasIntlLocal || intlPatchZip) {
      auto.push('intl_poedb')
    }
    if (hasTencentLocal) {
      auto.push('tencent')
      if (tencentPatchZip) {
        auto.push('tencent_amsco2')
      }
    }
    return auto
  })()

  if (requestedSources.length === 0) {
    throw new Error(
      'No exportable data sources found. Provide patch ZIPs, set --intl-mode cdn, or configure valid game directories.'
    )
  }

  const intlPatchInfo = (requestedSources.includes('intl_amsco2') && intlPatchZip)
    ? await validateZipFile(intlPatchZip, 'amsco-overlay', 'intl patch ZIP')
    : null
  const tencentPatchInfo = (requestedSources.includes('tencent_amsco2') && tencentPatchZip)
    ? await validateZipFile(tencentPatchZip, 'amsco-overlay', 'tencent patch ZIP')
    : null

  const needsIntlLocal = effectiveIntlMode === 'local' &&
    requestedSources.some(s => s === 'intl_amsco2' || s === 'intl_poedb')
  const needsTencentLocal = requestedSources.some(s => s === 'tencent' || s === 'tencent_amsco2')

  const effectiveIntlRestoreZip = (needsIntlLocal && hasIntlLocal)
    ? await resolveRestoreOverlayForLocalGame({
      gamePath: opts.intlGamePath,
      explicitRestoreZip: opts.intlRestoreZip,
      discoveredRestoreZip: discoveredIntlRestoreZip,
      suspectBundleKeys: intlPatchInfo?.bundleKeys ?? ['art.bundle.bin'],
      label: 'intl'
    })
    : ''

  const effectiveTencentRestoreZip = (needsTencentLocal && hasTencentLocal)
    ? await resolveRestoreOverlayForLocalGame({
      gamePath: opts.tencentGamePath,
      explicitRestoreZip: opts.tencentRestoreZip,
      discoveredRestoreZip: discoveredTencentRestoreZip,
      suspectBundleKeys: tencentPatchInfo?.bundleKeys ?? ['tiny_e.bundle.bin'],
      label: 'tencent'
    })
    : ''

  const plan = []
  for (const src of requestedSources) {
    if (src === 'intl_amsco2') {
      if (!intlPatchZip) {
        throw new Error('intl_amsco2 requires an intl Amsco patch ZIP in scripts/patch/ or --intl-patch-zip')
      }
      if (effectiveIntlMode === 'local' && !hasIntlLocal) {
        throw new Error(`intl_amsco2 in local mode requires a valid intl game directory (missing Bundles2/_.index.bin): ${opts.intlGamePath}`)
      }
      let cdnVersion = ''
      if (effectiveIntlMode === 'cdn') {
        cdnVersion = opts.intlAmscoVersion || extractVersionFromPatchFilename(intlPatchZip) || ''
      }
      plan.push({
        sourceName: 'intl_amsco2',
        targetLanguage: 'Traditional Chinese',
        baselineMode: effectiveIntlMode,
        gamePath: opts.intlGamePath,
        restoreZipPath: effectiveIntlRestoreZip,
        cdnVersion,
        patchZipPath: intlPatchZip
      })
    } else if (src === 'intl_poedb') {
      if (effectiveIntlMode === 'local' && !hasIntlLocal) {
        throw new Error(`intl_poedb in local mode requires a valid intl game directory (missing Bundles2/_.index.bin): ${opts.intlGamePath}`)
      }
      if (opts.poedbZip) {
        await validateZipFile(opts.poedbZip, 'virtual-files', 'poedb patch ZIP')
      }
      plan.push({
        sourceName: 'intl_poedb',
        targetLanguage: 'Traditional Chinese',
        baselineMode: effectiveIntlMode,
        gamePath: opts.intlGamePath,
        restoreZipPath: effectiveIntlRestoreZip,
        cdnVersion: opts.intlPoeDbVersion,
        patchZipPath: opts.poedbZip,
        needsPoeDbDownload: !opts.poedbZip
      })
    } else if (src === 'tencent') {
      if (!hasTencentLocal) {
        throw new Error(`tencent requires a valid local Tencent game directory (missing Bundles2/_.index.bin): ${opts.tencentGamePath}`)
      }
      plan.push({
        sourceName: 'tencent',
        targetLanguage: 'Simplified Chinese',
        baselineMode: 'local',
        gamePath: opts.tencentGamePath,
        restoreZipPath: effectiveTencentRestoreZip,
        cdnVersion: '',
        patchZipPath: ''
      })
    } else if (src === 'tencent_amsco2') {
      if (!hasTencentLocal) {
        throw new Error(`tencent_amsco2 requires a valid local Tencent game directory (missing Bundles2/_.index.bin): ${opts.tencentGamePath}`)
      }
      if (!tencentPatchZip) {
        throw new Error('tencent_amsco2 requires a Tencent Amsco patch ZIP in scripts/patch/ or --tencent-patch-zip')
      }
      plan.push({
        sourceName: 'tencent_amsco2',
        targetLanguage: 'Simplified Chinese',
        baselineMode: 'local',
        gamePath: opts.tencentGamePath,
        restoreZipPath: effectiveTencentRestoreZip,
        cdnVersion: '',
        patchZipPath: tencentPatchZip
      })
    }
  }

  console.log('[INFO] Read-only virtual overlay export plan (game files will NOT be modified):')
  for (const item of plan) {
    const baseInfo = item.baselineMode === 'cdn'
      ? `CDN (${item.cdnVersion || 'auto from poedb/latest'})`
      : item.restoreZipPath
        ? `local read-only + restore overlay (${path.basename(item.restoreZipPath)})`
        : 'local read-only'
    const patchInfo = item.patchZipPath
      ? path.basename(item.patchZipPath)
      : item.needsPoeDbDownload
        ? 'poedb online (pin_cn.json)'
        : 'none (clean)'
    console.log(`  - ${item.sourceName}: baseline=${baseInfo}, overlay=${patchInfo}`)
  }

  if (opts.check) {
    console.log('[INFO] Validation passed. Skipping game data export (--check).')
    return
  }

  for (const item of plan) {
    let patchZipPath = item.patchZipPath
    let cdnVersion = item.cdnVersion

    if (item.needsPoeDbDownload) {
      const poedb = await fetchPoeDbPatch(opts.cacheDir)
      console.log(`[INFO] Using poedb patch ${poedb.version} (${poedb.md5}, ${poedb.fromCache ? 'cached' : 'downloaded'})`)
      patchZipPath = poedb.zipPath
      if (item.baselineMode === 'cdn' && !cdnVersion) {
        cdnVersion = poedb.version
      }
    }

    if (item.baselineMode === 'cdn' && !cdnVersion) {
      cdnVersion = await fetchLatestIntlPatchVersion()
      console.log(`[INFO] Resolved latest international PoE version for ${item.sourceName}: ${cdnVersion}`)
    }

    await runExportForSource({
      sourceName: item.sourceName,
      targetLanguage: item.targetLanguage,
      baselineMode: item.baselineMode,
      gamePath: item.gamePath,
      restoreZipPath: item.restoreZipPath,
      cdnVersion,
      patchZipPath,
      template,
      exportedDir: opts.exportedDir,
      cacheDir: opts.cacheDir
    })
  }

  console.log('\n[INFO] All requested data sources were exported successfully (game files untouched).')
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === __filename
if (isMainModule) {
  main().catch(err => {
    console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
