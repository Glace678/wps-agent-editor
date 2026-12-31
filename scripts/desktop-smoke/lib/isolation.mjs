import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const APP_IDENTIFIER = 'com.officeagentic.editor'
export const WAE1_MAGIC = Buffer.from([0x57, 0x41, 0x45, 0x31])
export const WAE1_HEADER_BYTES = 8
export const MAX_WAE1_METADATA_BYTES = 1024 * 1024

const RESIDUAL_TEMP_PATTERNS = [
  /\.tmp$/i,
  /\.lock$/i,
  /^\.wae-/,
  /\.wae-tmp/i,
]

function sanitizeScenarioId(scenarioId) {
  const cleaned = String(scenarioId).replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (cleaned.length === 0) {
    throw new Error('Scenario ID must contain at least one alphanumeric character')
  }
  return cleaned
}

export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

export function normalizePathForComparison(filePath) {
  const resolved = path.resolve(filePath)
  try {
    return fs.realpathSync(resolved)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return resolved
    }
    throw new Error(`Failed to resolve canonical path for ${filePath}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function createScenarioIsolation(scenarioId, options = {}) {
  const safeId = sanitizeScenarioId(scenarioId)
  const platform = options.platform ?? process.platform
  const baseTempDir = options.baseTempDir ? path.resolve(options.baseTempDir) : os.tmpdir()
  const baseEnv = options.baseEnv ?? process.env
  fs.mkdirSync(baseTempDir, { recursive: true })

  const rootDir = fs.mkdtempSync(path.join(baseTempDir, `wae-desktop-smoke-${safeId}-`))
  const homeDir = path.join(rootDir, 'home')
  const workspaceDir = path.join(rootDir, 'workspace')
  const unauthorizedDir = path.join(rootDir, 'unauthorized')
  const directories = [homeDir, workspaceDir, unauthorizedDir]

  let xdgDataHome = null
  let xdgConfigHome = null
  let xdgCacheHome = null
  let appDataDir = ''
  const env = { ...baseEnv }

  if (platform === 'linux') {
    xdgDataHome = path.join(rootDir, 'xdg-data')
    xdgConfigHome = path.join(rootDir, 'xdg-config')
    xdgCacheHome = path.join(rootDir, 'xdg-cache')
    appDataDir = path.join(xdgDataHome, APP_IDENTIFIER)
    directories.push(xdgDataHome, xdgConfigHome, xdgCacheHome)
    env.HOME = homeDir
    env.XDG_DATA_HOME = xdgDataHome
    env.XDG_CONFIG_HOME = xdgConfigHome
    env.XDG_CACHE_HOME = xdgCacheHome
    env.NO_AT_BRIDGE = '1'
    env.WEBKIT_DISABLE_COMPOSITING_MODE = '1'
  } else if (platform === 'win32') {
    const appData = path.join(rootDir, 'AppData', 'Roaming')
    const localAppData = path.join(rootDir, 'AppData', 'Local')
    appDataDir = path.join(appData, APP_IDENTIFIER)
    directories.push(appData, localAppData)
    env.USERPROFILE = homeDir
    env.APPDATA = appData
    env.LOCALAPPDATA = localAppData
  } else if (platform === 'darwin') {
    const appSupport = path.join(homeDir, 'Library', 'Application Support')
    const cachesDir = path.join(homeDir, 'Library', 'Caches')
    appDataDir = path.join(appSupport, APP_IDENTIFIER)
    directories.push(appSupport, cachesDir)
    env.HOME = homeDir
  } else {
    xdgDataHome = path.join(rootDir, 'data')
    appDataDir = path.join(xdgDataHome, APP_IDENTIFIER)
    directories.push(xdgDataHome)
    env.HOME = homeDir
    env.XDG_DATA_HOME = xdgDataHome
  }

  const appDataV2Dir = path.join(appDataDir, 'v2')
  if (options.precreateV2Dir !== false) {
    directories.push(appDataV2Dir)
  }

  for (const dirPath of directories) {
    fs.mkdirSync(dirPath, { recursive: true })
  }

  function writeWorkspaceFixture(relativeName, content) {
    const targetPath = path.join(workspaceDir, relativeName)
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
      fs.writeFileSync(targetPath, Buffer.from(content))
    } else {
      fs.writeFileSync(targetPath, String(content), 'utf8')
    }
    return targetPath
  }

  function writeUnauthorizedFixture(relativeName, content) {
    const targetPath = path.join(unauthorizedDir, relativeName)
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
      fs.writeFileSync(targetPath, Buffer.from(content))
    } else {
      fs.writeFileSync(targetPath, String(content), 'utf8')
    }
    return targetPath
  }

  function cleanup() {
    if (options.keepTempDir === true) {
      return
    }
    fs.rmSync(rootDir, { recursive: true, force: true })
  }

  return {
    scenarioId: safeId,
    platform,
    rootDir,
    homeDir,
    xdgDataHome,
    xdgConfigHome,
    xdgCacheHome,
    appDataDir,
    workspaceDir,
    unauthorizedDir,
    appDataV2Dir,
    recentFilesPath: path.join(appDataV2Dir, 'recent-files.json'),
    fileSessionPath: path.join(appDataV2Dir, 'file-session.json'),
    env,
    writeWorkspaceFixture,
    writeUnauthorizedFixture,
    cleanup,
  }
}

export function encodeWae1Envelope(metadata, payload) {
  const metadataJson = JSON.stringify(metadata)
  const metadataBytes = Buffer.from(metadataJson, 'utf8')
  if (metadataBytes.byteLength > MAX_WAE1_METADATA_BYTES) {
    throw new Error(`WAE1 metadata exceeds ${MAX_WAE1_METADATA_BYTES} bytes`)
  }
  const payloadBuffer = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(payload)
  const header = Buffer.alloc(WAE1_HEADER_BYTES)
  WAE1_MAGIC.copy(header, 0)
  header.writeUInt32LE(metadataBytes.byteLength, 4)
  return Buffer.concat([header, metadataBytes, payloadBuffer])
}

export function decodeWae1Envelope(rawInput) {
  const buffer = Buffer.isBuffer(rawInput)
    ? rawInput
    : Buffer.from(rawInput)
  if (buffer.byteLength < WAE1_HEADER_BYTES) {
    throw new Error(`WAE1 envelope truncated: expected at least ${WAE1_HEADER_BYTES} bytes, got ${buffer.byteLength}`)
  }
  if (!buffer.subarray(0, 4).equals(WAE1_MAGIC)) {
    throw new Error(`WAE1 magic mismatch: got ${buffer.subarray(0, 4).toString('hex')}`)
  }
  const metadataLength = buffer.readUInt32LE(4)
  if (metadataLength > MAX_WAE1_METADATA_BYTES) {
    throw new Error(`WAE1 metadata length exceeds limit: ${metadataLength}`)
  }
  const payloadStart = WAE1_HEADER_BYTES + metadataLength
  if (payloadStart > buffer.byteLength) {
    throw new Error(`WAE1 metadata truncated: header declares ${metadataLength} bytes but buffer has ${buffer.byteLength}`)
  }
  const metadataText = buffer.subarray(WAE1_HEADER_BYTES, payloadStart).toString('utf8')
  let metadata
  try {
    metadata = JSON.parse(metadataText)
  } catch (error) {
    throw new Error(`WAE1 metadata is invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  const payload = buffer.subarray(payloadStart)
  return {
    magic: 'WAE1',
    metadataLength,
    metadata,
    payload,
  }
}

export function readRecentFilesProof(recentFilesPath, expectedFilePath) {
  if (!fs.existsSync(recentFilesPath)) {
    throw new Error(`Backend proof missing: ${recentFilesPath} does not exist`)
  }
  const raw = fs.readFileSync(recentFilesPath, 'utf8')
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Backend proof invalid JSON in ${recentFilesPath}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof parsed.version !== 'number' || !Array.isArray(parsed.entries)) {
    throw new Error(`Backend proof schema mismatch in ${recentFilesPath}: expected { version, entries[] }`)
  }
  const expectedCanonical = normalizePathForComparison(expectedFilePath)
  const matchingEntry = parsed.entries.find((entry) => {
    if (!entry || typeof entry.path !== 'string') {
      return false
    }
    return normalizePathForComparison(entry.path) === expectedCanonical
  })
  if (!matchingEntry) {
    throw new Error(`Backend proof failed: ${expectedCanonical} not found in ${recentFilesPath}`)
  }
  return {
    path: recentFilesPath,
    version: parsed.version,
    entryCount: parsed.entries.length,
    matchedPath: matchingEntry.path,
  }
}

export function readFileSessionProof(fileSessionPath, expectedPaths) {
  if (!fs.existsSync(fileSessionPath)) {
    throw new Error(`Backend proof missing: ${fileSessionPath} does not exist`)
  }
  const raw = fs.readFileSync(fileSessionPath, 'utf8')
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Backend proof invalid JSON in ${fileSessionPath}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof parsed.version !== 'number' || !parsed.session || typeof parsed.session !== 'object') {
    throw new Error(`Backend proof schema mismatch in ${fileSessionPath}: expected { version, session }`)
  }
  const openFiles = Array.isArray(parsed.session.openFiles) ? parsed.session.openFiles : []
  const normalizedExpected = expectedPaths.map((item) => normalizePathForComparison(item))
  const normalizedOpen = openFiles
    .filter((entry) => entry && typeof entry.path === 'string')
    .map((entry) => normalizePathForComparison(entry.path))
  const activeFile = typeof parsed.session.activeFile === 'string'
    ? normalizePathForComparison(parsed.session.activeFile)
    : null

  const matchedOpen = normalizedExpected.some((candidate) => normalizedOpen.includes(candidate))
  const matchedActive = activeFile !== null && normalizedExpected.includes(activeFile)
  if (!matchedOpen && !matchedActive) {
    throw new Error(
      `Backend proof failed: none of [${normalizedExpected.join(', ')}] found in ${fileSessionPath}`,
    )
  }

  return {
    path: fileSessionPath,
    version: parsed.version,
    openFileCount: openFiles.length,
    activeFile: parsed.session.activeFile,
  }
}

export function findResidualLockOrTempFiles(directories) {
  const residuals = []
  for (const dirPath of directories) {
    if (!fs.existsSync(dirPath)) {
      continue
    }
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name)
      if (entry.isDirectory()) {
        const nested = findResidualLockOrTempFiles([fullPath])
        for (const item of nested) {
          residuals.push(item)
        }
      } else if (RESIDUAL_TEMP_PATTERNS.some((pattern) => pattern.test(entry.name))) {
        residuals.push(fullPath)
      }
    }
  }
  return residuals
}

export function validateProductionCsp(csp) {
  const normalizedCsp = String(csp ?? '')
  const requiredCspDirectives = [
    "default-src 'self'",
    "object-src 'none'",
    "frame-src 'none'",
    "connect-src 'self' ipc: http://ipc.localhost",
  ]
  for (const directive of requiredCspDirectives) {
    if (!normalizedCsp.includes(directive)) {
      throw new Error(`Production CSP missing required directive: ${directive}`)
    }
  }

  const directives = normalizedCsp
    .split(';')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)

  let scriptSrcTokens = null
  for (const segment of directives) {
    const parts = segment.split(/\s+/).filter((token) => token.length > 0)
    if (parts.length > 0 && parts[0].toLowerCase() === 'script-src') {
      scriptSrcTokens = parts.slice(1)
      break
    }
  }

  if (!scriptSrcTokens || scriptSrcTokens.length === 0) {
    throw new Error(`Production CSP missing required script-src directive: ${normalizedCsp}`)
  }

  for (const rawToken of scriptSrcTokens) {
    const token = rawToken.toLowerCase()
    if (token === "'unsafe-eval'" || token === 'unsafe-eval') {
      throw new Error(`Production CSP script-src must not allow 'unsafe-eval': ${normalizedCsp}`)
    }
    if (token === "'unsafe-inline'" || token === 'unsafe-inline') {
      throw new Error(`Production CSP script-src must not allow 'unsafe-inline': ${normalizedCsp}`)
    }
  }

  const normalizedTokens = scriptSrcTokens.map((token) => token.toLowerCase())
  if (!normalizedTokens.includes("'self'")) {
    throw new Error(`Production CSP script-src must include 'self': ${normalizedCsp}`)
  }

  return {
    csp: normalizedCsp,
    scriptSrcTokens,
  }
}

export function verifyProductionSecurityConfig(repoRoot) {
  const tauriConfigPath = path.join(repoRoot, 'src-tauri', 'tauri.conf.json')
  const capabilitiesPath = path.join(repoRoot, 'src-tauri', 'capabilities', 'main.json')

  const tauriConfig = JSON.parse(fs.readFileSync(tauriConfigPath, 'utf8'))
  const capabilities = JSON.parse(fs.readFileSync(capabilitiesPath, 'utf8'))

  if (tauriConfig?.app?.withGlobalTauri !== false) {
    throw new Error('Production security violation: app.withGlobalTauri must remain false')
  }

  const { csp } = validateProductionCsp(tauriConfig?.app?.security?.csp)

  if (capabilities?.local !== true) {
    throw new Error('Production capabilities violation: local must remain true')
  }
  const windows = Array.isArray(capabilities?.windows) ? capabilities.windows : []
  if (!windows.includes('main') || !windows.includes('document-*')) {
    throw new Error('Production capabilities must target main and document-* windows')
  }
  const permissions = Array.isArray(capabilities?.permissions) ? capabilities.permissions : []
  if (!permissions.includes('core:webview:deny-internal-toggle-devtools')) {
    throw new Error('Production capabilities must retain core:webview:deny-internal-toggle-devtools')
  }

  return {
    withGlobalTauri: false,
    csp,
    capabilitiesIdentifier: capabilities.identifier,
    windows,
    permissions,
  }
}
