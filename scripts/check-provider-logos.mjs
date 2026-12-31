import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const LOGO_LIMITS = Object.freeze({
  maxFileBytes: 24 * 1024,
  maxTotalBytes: 400 * 1024,
  maxBitmapDimensionPx: 128,
})

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function readPngDimensions(buffer) {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('invalid PNG signature or truncated header')
  }
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('missing PNG IHDR chunk')
  }
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  if (width <= 0 || height <= 0) {
    throw new Error(`invalid PNG dimensions ${width}x${height}`)
  }
  return { width, height }
}

function readWebpDimensions(buffer) {
  if (
    buffer.length < 20
    || buffer.toString('ascii', 0, 4) !== 'RIFF'
    || buffer.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    throw new Error('invalid WebP RIFF/WEBP header')
  }
  const chunkType = buffer.toString('ascii', 12, 16)
  if (chunkType === 'VP8 ') {
    if (buffer.length < 30 || buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) {
      throw new Error('invalid WebP VP8 keyframe header')
    }
    const width = buffer.readUInt16LE(26) & 0x3fff
    const height = buffer.readUInt16LE(28) & 0x3fff
    if (width <= 0 || height <= 0) {
      throw new Error(`invalid WebP VP8 dimensions ${width}x${height}`)
    }
    return { width, height }
  }
  if (chunkType === 'VP8L') {
    if (buffer.length < 25 || buffer[20] !== 0x2f) {
      throw new Error('invalid WebP VP8L header')
    }
    const bits = buffer.readUInt32LE(21)
    const width = (bits & 0x3fff) + 1
    const height = ((bits >> 14) & 0x3fff) + 1
    return { width, height }
  }
  if (chunkType === 'VP8X') {
    if (buffer.length < 30) {
      throw new Error('truncated WebP VP8X header')
    }
    const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16))
    const height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16))
    return { width, height }
  }
  throw new Error(`unsupported WebP chunk type ${JSON.stringify(chunkType)}`)
}

function readIsoBmffBoxes(buffer, start, end) {
  const boxes = []
  let offset = start
  while (offset + 8 <= end) {
    const size32 = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    let headerSize = 8
    let boxSize = size32
    if (size32 === 1) {
      if (offset + 16 > end) {
        throw new Error(`truncated 64-bit ISO BMFF box ${type}`)
      }
      const bigSize = buffer.readBigUInt64BE(offset + 8)
      if (bigSize > BigInt(end - offset)) {
        throw new Error(`out-of-bounds 64-bit ISO BMFF box ${type}`)
      }
      boxSize = Number(bigSize)
      headerSize = 16
    } else if (size32 === 0) {
      boxSize = end - offset
    }
    if (boxSize < headerSize || offset + boxSize > end) {
      throw new Error(`malformed ISO BMFF box ${type} (size=${boxSize})`)
    }
    boxes.push({
      type,
      payloadStart: offset + headerSize,
      payloadEnd: offset + boxSize,
    })
    offset += boxSize
  }
  return boxes
}

function readAvifDimensions(buffer) {
  const topBoxes = readIsoBmffBoxes(buffer, 0, buffer.length)
  const ftyp = topBoxes.find((box) => box.type === 'ftyp')
  if (!ftyp || ftyp.payloadEnd - ftyp.payloadStart < 8) {
    throw new Error('missing AVIF ftyp box')
  }
  const brandsText = buffer.toString('ascii', ftyp.payloadStart, ftyp.payloadEnd)
  if (!/(?:avif|avis|mif1)/.test(brandsText)) {
    throw new Error('ftyp box does not declare an AVIF/HEIF brand')
  }

  let maxWidth = 0
  let maxHeight = 0
  for (const meta of topBoxes.filter((box) => box.type === 'meta')) {
    if (meta.payloadEnd - meta.payloadStart < 4) {
      continue
    }
    const metaChildren = readIsoBmffBoxes(buffer, meta.payloadStart + 4, meta.payloadEnd)
    for (const iprp of metaChildren.filter((box) => box.type === 'iprp')) {
      const iprpChildren = readIsoBmffBoxes(buffer, iprp.payloadStart, iprp.payloadEnd)
      for (const ipco of iprpChildren.filter((box) => box.type === 'ipco')) {
        const ipcoChildren = readIsoBmffBoxes(buffer, ipco.payloadStart, ipco.payloadEnd)
        for (const ispe of ipcoChildren.filter((box) => box.type === 'ispe')) {
          if (ispe.payloadEnd - ispe.payloadStart < 12) {
            throw new Error('truncated AVIF ispe box')
          }
          const width = buffer.readUInt32BE(ispe.payloadStart + 4)
          const height = buffer.readUInt32BE(ispe.payloadStart + 8)
          if (width > maxWidth) {
            maxWidth = width
          }
          if (height > maxHeight) {
            maxHeight = height
          }
        }
      }
    }
  }
  if (maxWidth <= 0 || maxHeight <= 0) {
    throw new Error('missing AVIF ispe spatial extents box')
  }
  return { width: maxWidth, height: maxHeight }
}

function readIcoDimensions(buffer) {
  if (buffer.length < 6) {
    throw new Error('truncated ICO header')
  }
  const reserved = buffer.readUInt16LE(0)
  const type = buffer.readUInt16LE(2)
  const count = buffer.readUInt16LE(4)
  if (reserved !== 0 || type !== 1 || count <= 0) {
    throw new Error(`invalid ICO header (reserved=${reserved}, type=${type}, count=${count})`)
  }
  if (buffer.length < 6 + count * 16) {
    throw new Error('truncated ICO directory entries')
  }
  let maxWidth = 0
  let maxHeight = 0
  for (let i = 0; i < count; i += 1) {
    const entryOffset = 6 + i * 16
    const width = buffer[entryOffset] === 0 ? 256 : buffer[entryOffset]
    const height = buffer[entryOffset + 1] === 0 ? 256 : buffer[entryOffset + 1]
    if (width > maxWidth) {
      maxWidth = width
    }
    if (height > maxHeight) {
      maxHeight = height
    }
  }
  return { width: maxWidth, height: maxHeight }
}

export function readBitmapDimensions(fileName, buffer) {
  const ext = path.extname(fileName).toLowerCase()
  if (ext === '.png') {
    return readPngDimensions(buffer)
  }
  if (ext === '.webp') {
    return readWebpDimensions(buffer)
  }
  if (ext === '.avif') {
    return readAvifDimensions(buffer)
  }
  if (ext === '.ico') {
    return readIcoDimensions(buffer)
  }
  throw new Error(`unsupported bitmap extension ${JSON.stringify(ext)}`)
}

export function validateLogoBudgets(assetDir, assetFiles, limits = LOGO_LIMITS) {
  const issues = []
  let totalBytes = 0
  let maxFileBytes = 0
  let maxFileName = ''

  for (const file of assetFiles) {
    const buffer = fs.readFileSync(path.join(assetDir, file))
    const byteLength = buffer.byteLength
    totalBytes += byteLength
    if (byteLength > maxFileBytes) {
      maxFileBytes = byteLength
      maxFileName = file
    }
    if (byteLength > limits.maxFileBytes) {
      issues.push(
        `${file}: file size ${byteLength} B exceeds limit ${limits.maxFileBytes} B`,
      )
    }
    if (!/\.svg$/i.test(file)) {
      try {
        const { width, height } = readBitmapDimensions(file, buffer)
        if (width > limits.maxBitmapDimensionPx || height > limits.maxBitmapDimensionPx) {
          issues.push(
            `${file}: bitmap dimensions ${width}x${height} exceed max ${limits.maxBitmapDimensionPx}px`,
          )
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        issues.push(`${file}: failed to parse bitmap dimensions (${message})`)
      }
    }
  }

  if (totalBytes > limits.maxTotalBytes) {
    issues.push(
      `total provider logo size ${totalBytes} B exceeds budget ${limits.maxTotalBytes} B`,
    )
  }

  return { totalBytes, maxFileBytes, maxFileName, issues }
}

export function parseProviderAssetAliases(sourceText) {
  const match = sourceText.match(
    /export\s+const\s+PROVIDER_ASSET_ALIASES\b[^=]*=\s*Object\.freeze\(\s*\{([\s\S]*?)\}\s*\)/,
  )
  if (!match) {
    throw new Error('PROVIDER_ASSET_ALIASES export not found in src/lib/provider-logos.ts')
  }
  const body = match[1].replace(/\/\/[^\n]*/g, '')
  const aliases = Object.create(null)
  const entryPattern = /(?:(['"])([A-Za-z0-9_-]+)\1|([A-Za-z0-9_-]+))\s*:\s*(['"])([A-Za-z0-9_-]+)\4\s*,?/g
  let lastIndex = 0
  for (const entryMatch of body.matchAll(entryPattern)) {
    const gap = body.slice(lastIndex, entryMatch.index).trim()
    if (gap.length > 0) {
      throw new Error(`unexpected token in PROVIDER_ASSET_ALIASES: ${JSON.stringify(gap)}`)
    }
    const key = entryMatch[2] ?? entryMatch[3]
    const target = entryMatch[5]
    if (Object.prototype.hasOwnProperty.call(aliases, key)) {
      throw new Error(`duplicate key in PROVIDER_ASSET_ALIASES: ${key}`)
    }
    aliases[key] = target
    lastIndex = entryMatch.index + entryMatch[0].length
  }
  const trailing = body.slice(lastIndex).trim()
  if (trailing.length > 0) {
    throw new Error(`unexpected trailing token in PROVIDER_ASSET_ALIASES: ${JSON.stringify(trailing)}`)
  }
  return Object.freeze(aliases)
}

export function validateProviderAssetMappings({
  assetFiles,
  knownIds,
  providers,
  aliasAssets,
  providerAssetAliases,
}) {
  const assetsById = new Map()
  for (const file of assetFiles) {
    const stem = file.replace(/\.[^.]+$/, '')
    const files = assetsById.get(stem) ?? []
    files.push(file)
    assetsById.set(stem, files)
  }

  const duplicates = [...assetsById.entries()].filter(([, files]) => files.length > 1)
  const assetFileSet = new Set(assetFiles)
  const referencedAssetFiles = new Set()
  const missing = []
  const mappingIssues = []

  for (const id of knownIds) {
    const source = providers[id] ?? aliasAssets[id]
    if (!source) {
      continue
    }
    const assetFile = source.assetFile
    const isSafeBasename = typeof assetFile === 'string'
      && assetFile.length > 0
      && path.basename(assetFile) === assetFile
      && !assetFile.includes('/')
      && !assetFile.includes('\\')
    if (!isSafeBasename || !assetFileSet.has(assetFile)) {
      missing.push(`${id} (${assetFile ?? 'missing assetFile'})`)
      continue
    }
    referencedAssetFiles.add(assetFile)
    const assetStem = assetFile.replace(/\.[^.]+$/, '')
    if (assetStem !== id) {
      const mappedTarget = Object.prototype.hasOwnProperty.call(providerAssetAliases, id)
        ? providerAssetAliases[id]
        : undefined
      if (mappedTarget !== assetStem) {
        mappingIssues.push(
          `${id}: shared assetFile ${assetFile} requires PROVIDER_ASSET_ALIASES["${id}"] = "${assetStem}" (got ${JSON.stringify(mappedTarget)})`,
        )
      }
    }
  }

  const extra = assetFiles.filter((file) => !referencedAssetFiles.has(file)).sort()

  for (const [aliasId, targetId] of Object.entries(providerAssetAliases)) {
    if (!knownIds.has(aliasId)) {
      mappingIssues.push(`${aliasId}: PROVIDER_ASSET_ALIASES key is not a known provider or alias id`)
      continue
    }
    if (!assetsById.has(targetId)) {
      mappingIssues.push(`${aliasId}: PROVIDER_ASSET_ALIASES target "${targetId}" does not exist on disk`)
    }
    const source = providers[aliasId] ?? aliasAssets[aliasId]
    if (source && typeof source.assetFile === 'string') {
      const expectedStem = source.assetFile.replace(/\.[^.]+$/, '')
      if (expectedStem !== targetId) {
        mappingIssues.push(
          `${aliasId}: PROVIDER_ASSET_ALIASES target "${targetId}" conflicts with sources.json assetFile ${source.assetFile}`,
        )
      }
    }
  }

  return {
    missing: missing.sort(),
    extra,
    duplicates,
    mappingIssues,
  }
}

function runProviderLogoCheck() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const catalogPath = path.join(root, 'src-tauri', 'resources', 'provider-catalog.json')
  const assetDir = path.join(root, 'src', 'assets', 'provider-logos')
  const providerLogoComponentPath = path.join(root, 'src', 'components', 'agent', 'ProviderLogo.tsx')
  const providerLogosLibPath = path.join(root, 'src', 'lib', 'provider-logos.ts')
  const sourceManifestPath = path.join(assetDir, 'sources.json')
  const providerIds = JSON.parse(fs.readFileSync(catalogPath, 'utf8')).map((provider) => provider.id)
  // Detect non-empty-string and duplicate provider ids BEFORE collapsing them into a
  // Set: a Set silently folds duplicates, which would under-report the success count
  // and let a duplicated catalog id pass missing/extra/source validation.
  const idIssues = []
  const seenProviderIds = new Set()
  for (const id of providerIds) {
    if (typeof id !== 'string' || id.trim() === '') {
      idIssues.push(`provider catalog contains a non-empty-string provider id (got ${JSON.stringify(id)})`)
    } else if (seenProviderIds.has(id)) {
      idIssues.push(`duplicate provider id in catalog: ${id}`)
    } else {
      seenProviderIds.add(id)
    }
  }
  if (idIssues.length) {
    for (const issue of idIssues) {
      console.error(issue)
    }
    process.exit(1)
  }
  const expectedIds = new Set(['ollama', ...providerIds])
  const assetFiles = fs.readdirSync(assetDir).filter((file) => /\.(?:svg|png|ico|webp|avif)$/i.test(file))

  // Logo assets registered for name-alias resolution only (see PROVIDER_NAME_ALIASES in
  // src/lib/provider-logos.ts): they have no provider id in the catalog, so the manifest
  // is the source of truth for which extra asset files are allowed.
  const manifestExists = fs.existsSync(sourceManifestPath)
  const manifest = manifestExists ? JSON.parse(fs.readFileSync(sourceManifestPath, 'utf8')) : {}
  const aliasAssets = manifest?.aliasAssets ?? {}
  const aliasIds = new Set(Object.keys(aliasAssets))
  // Everything the checker considers a legitimately registered logo id.
  const knownIds = new Set([...expectedIds, ...aliasIds])

  // Provenance URLs must be absolute, https, with a host, and must not carry
  // credentials or control characters. A bare truthy check accepted relative paths,
  // whitespace, or ftp:/file:/javascript: and similar unapproved schemes.
  function isHttpsUrl(value) {
    if (typeof value !== 'string' || value.trim() === '') {
      return false
    }
    if (/[\u0000-\u001F\u007F]/.test(value)) {
      return false
    }
    let parsed
    try {
      parsed = new URL(value)
    } catch {
      return false
    }
    if (parsed.protocol !== 'https:') {
      return false
    }
    if (parsed.username || parsed.password) {
      return false
    }
    if (!parsed.hostname) {
      return false
    }
    return true
  }

  let missing = []
  let extra = []
  let duplicates = []
  const unsafe = []
  const sourceIssues = []

  const providerLogoComponent = fs.readFileSync(providerLogoComponentPath, 'utf8')
  if (/dangerouslySetInnerHTML/.test(providerLogoComponent)) {
    unsafe.push('ProviderLogo.tsx: SVG markup must render as an isolated image')
  }

  let providerAssetAliases = Object.freeze(Object.create(null))
  try {
    providerAssetAliases = parseProviderAssetAliases(fs.readFileSync(providerLogosLibPath, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    sourceIssues.push(`provider-logos.ts: ${message}`)
  }

  if (!manifestExists) {
    sourceIssues.push('sources.json is missing')
  } else {
    const providers = manifest?.providers ?? {}
    const sourceIds = new Set(Object.keys(providers))
    for (const id of aliasIds) {
      if (providers[id]) {
        sourceIssues.push(`${id}: alias asset id must not also be a provider id`)
      }
    }
    for (const id of knownIds) {
      const source = providers[id] ?? aliasAssets[id]
      if (!source) {
        sourceIssues.push(`${id}: missing source metadata`)
        continue
      }
      if (typeof source.officialColor !== 'boolean') {
        sourceIssues.push(`${id}: officialColor must be boolean`)
      }
      if (!/^official-/.test(source.sourceType ?? '')) {
        sourceIssues.push(`${id}: invalid sourceType ${source.sourceType ?? '(missing)'}`)
      }
      for (const field of ['sourceUrl', 'pageUrl']) {
        const value = source[field]
        if (!isHttpsUrl(value)) {
          sourceIssues.push(`${id}: ${field} must be a non-empty absolute https:// URL with a host and no credentials/control characters (got ${JSON.stringify(value)})`)
        }
      }
      if (/lobe-icons|simple-icons|models\.dev|seeklogo/i.test(`${source.sourceUrl} ${source.pageUrl}`)) {
        sourceIssues.push(`${id}: community or logo-aggregator source is forbidden`)
      }
      if (source.parentProviderId && !expectedIds.has(source.parentProviderId)) {
        sourceIssues.push(`${id}: unknown parentProviderId ${source.parentProviderId}`)
      }
      if (source.presentationColor && !/^#[0-9a-f]{6}$/i.test(source.presentationColor)) {
        sourceIssues.push(`${id}: invalid presentationColor ${source.presentationColor}`)
      }
      if (source.presentationColor && !source.presentationColorSource) {
        sourceIssues.push(`${id}: presentationColorSource is required`)
      }
    }
    for (const id of sourceIds) {
      if (!knownIds.has(id)) {
        sourceIssues.push(`${id}: unexpected source metadata`)
      }
    }

    const mappingResult = validateProviderAssetMappings({
      assetFiles,
      knownIds,
      providers,
      aliasAssets,
      providerAssetAliases,
    })
    missing = mappingResult.missing
    extra = mappingResult.extra
    duplicates = mappingResult.duplicates
    sourceIssues.push(...mappingResult.mappingIssues)
  }

  // The asset glob above is case-insensitive, so uppercase ".SVG" files are accepted
  // as assets; every accepted SVG must run through the same content scan regardless
  // of extension casing (previously `endsWith('.svg')` silently skipped them).
  for (const file of assetFiles.filter((name) => /\.svg$/i.test(name))) {
    const svg = fs.readFileSync(path.join(assetDir, file), 'utf8')
    if (!/^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg\b/i.test(svg)) {
      unsafe.push(`${file}: invalid SVG root`)
    }
    if (/<\s*(?:script|foreignObject|iframe|object|embed|image)\b/i.test(svg)) {
      unsafe.push(`${file}: forbidden embedded element`)
    }
    if (/\bon[a-z]+\s*=/i.test(svg)) {
      unsafe.push(`${file}: inline event handler`)
    }
    if (/currentColor/i.test(svg)) {
      unsafe.push(`${file}: theme-dependent currentColor`)
    }
    if (/(?:href|xlink:href)\s*=\s*["']\s*(?!#)(?:https?:|\/\/|data:|javascript:)/i.test(svg)) {
      unsafe.push(`${file}: external reference`)
    }
    if (/url\(\s*["']?(?:https?:|\/\/|data:|javascript:)/i.test(svg)) {
      unsafe.push(`${file}: external CSS reference`)
    }
  }

  const budgetResult = validateLogoBudgets(assetDir, assetFiles)

  if (
    missing.length
    || extra.length
    || duplicates.length
    || unsafe.length
    || sourceIssues.length
    || budgetResult.issues.length
  ) {
    if (missing.length) {
      console.error('Missing provider logos:', missing.join(', '))
    }
    if (extra.length) {
      console.error('Unexpected provider logos:', extra.join(', '))
    }
    for (const [id, files] of duplicates) {
      console.error(`Duplicate provider logo ${id}: ${files.join(', ')}`)
    }
    for (const issue of unsafe) {
      console.error(`Unsafe provider logo: ${issue}`)
    }
    for (const issue of sourceIssues) {
      console.error(`Invalid provider logo source: ${issue}`)
    }
    for (const issue of budgetResult.issues) {
      console.error(`Provider logo budget/dimension violation: ${issue}`)
    }
    process.exit(1)
  }

  console.log(
    `Provider logo check passed: ${expectedIds.size} providers, ${aliasIds.size} alias assets, ${assetFiles.length} asset files, total ${budgetResult.totalBytes} B (max ${budgetResult.maxFileName}: ${budgetResult.maxFileBytes} B)`,
  )
}

const isMain = Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  runProviderLogoCheck()
}
