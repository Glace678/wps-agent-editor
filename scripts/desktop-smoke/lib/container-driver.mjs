import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const REPORT_SCHEMA_VERSION = 1

export const PROOF_LEVELS = Object.freeze({
  NONE: 'none',
  STARTUP_ONLY: 'startup-only',
  IPC_VERIFIED: 'ipc-verified',
})

export const EXIT_CODES = Object.freeze({
  OK: 0,
  SCENARIO_FAILED: 1,
  INVALID_ARGS: 2,
  MISSING_PREREQUISITE: 3,
})

export const DEFAULT_APP_IDENTIFIER = 'com.officeagentic.editor'
export const DEFAULT_BINARY_BASENAME = 'office-agentic'

const WEBVIEW_PROCESS_PATTERNS = [
  /webkitwebprocess/i,
  /webkitnetworkprocess/i,
  /webkitgpuprocess/i,
  /msedgewebview2/i,
  /com\.apple\.webkit/i,
]

const CSP_VIOLATION_PATTERNS = [
  /content security policy/i,
  /refused to (?:load|execute|connect|evaluate|apply|frame)/i,
  /violates the following content security policy directive/i,
]

/**
 * Loads and validates the production CSP and app metadata from src-tauri/tauri.conf.json.
 */
export function loadTauriConfig(repoRoot) {
  const configPath = path.join(repoRoot, 'src-tauri', 'tauri.conf.json')
  if (!existsSync(configPath)) {
    throw new Error(`Missing Tauri configuration file: ${configPath}`)
  }

  const rawText = readFileSync(configPath, 'utf8')
  const parsed = JSON.parse(rawText)
  const csp = parsed?.app?.security?.csp
  if (typeof csp !== 'string' || csp.trim().length === 0) {
    throw new Error(`Missing or empty app.security.csp in ${configPath}`)
  }

  const identifier = typeof parsed?.identifier === 'string' && parsed.identifier.trim().length > 0
    ? parsed.identifier.trim()
    : DEFAULT_APP_IDENTIFIER
  const devUrl = typeof parsed?.build?.devUrl === 'string' && parsed.build.devUrl.trim().length > 0
    ? parsed.build.devUrl.trim()
    : 'http://127.0.0.1:24321'
  const cspSha256 = createHash('sha256').update(csp, 'utf8').digest('hex')

  return {
    configPath,
    identifier,
    devUrl,
    csp,
    cspSha256,
  }
}

/**
 * Resolves the git HEAD commit SHA for report provenance.
 */
export function resolveGitCommit(repoRoot) {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
    }).trim()
    if (sha.length > 0) {
      return sha
    }
    return 'unknown'
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return `unknown (${reason.split(/\r?\n/)[0]})`
  }
}

/**
 * Maps process.platform to a canonical platform metadata descriptor.
 */
export function describePlatform(platform = process.platform, arch = process.arch, displayMode = 'headless') {
  let osName = platform
  let webviewEngine = 'unknown'

  if (platform === 'linux') {
    osName = 'linux'
    webviewEngine = 'webkit2gtk'
  } else if (platform === 'win32') {
    osName = 'windows'
    webviewEngine = 'webview2'
  } else if (platform === 'darwin') {
    osName = 'macos'
    webviewEngine = 'wkwebview'
  }

  return {
    os: osName,
    nodePlatform: platform,
    arch,
    displayMode,
    webviewEngine,
  }
}

/**
 * Lists platforms not verified by the current host run, explicitly marked as
 * pending so real-machine Windows WebView2 / macOS WKWebView results are never fabricated.
 */
export function buildUnverifiedPlatforms(platform = process.platform) {
  const allTargets = [
    {
      nodePlatform: 'linux',
      platform: 'linux',
      webviewEngine: 'webkit2gtk',
      reason: 'Linux WebKit2GTK real-container verification was not executed on this host.',
    },
    {
      nodePlatform: 'win32',
      platform: 'windows',
      webviewEngine: 'webview2',
      reason: 'Windows WebView2 real-machine verification has not been executed on this host.',
    },
    {
      nodePlatform: 'darwin',
      platform: 'macos',
      webviewEngine: 'wkwebview',
      reason: 'macOS WKWebView real-machine verification has not been executed on this host.',
    },
  ]

  return allTargets
    .filter((entry) => entry.nodePlatform !== platform)
    .map((entry) => ({
      platform: entry.platform,
      webviewEngine: entry.webviewEngine,
      status: 'pending',
      verified: false,
      reason: entry.reason,
    }))
}

/**
 * Creates an isolated runtime data directory and environment variables per OS so
 * the desktop container never touches the host user's profile or config files.
 */
export function createIsolatedEnvironment({
  platform = process.platform,
  baseTempDir = os.tmpdir(),
  identifier = DEFAULT_APP_IDENTIFIER,
  baseEnv = process.env,
} = {}) {
  mkdirSync(baseTempDir, { recursive: true })
  const rootDir = mkdtempSync(path.join(baseTempDir, 'wae-desktop-smoke-'))
  const env = { ...baseEnv }
  let appDataDir = ''

  if (platform === 'linux') {
    const dataHome = path.join(rootDir, 'xdg-data')
    const configHome = path.join(rootDir, 'xdg-config')
    const cacheHome = path.join(rootDir, 'xdg-cache')
    mkdirSync(dataHome, { recursive: true })
    mkdirSync(configHome, { recursive: true })
    mkdirSync(cacheHome, { recursive: true })
    env.XDG_DATA_HOME = dataHome
    env.XDG_CONFIG_HOME = configHome
    env.XDG_CACHE_HOME = cacheHome
    appDataDir = path.join(dataHome, identifier)
  } else if (platform === 'win32') {
    const appData = path.join(rootDir, 'AppData', 'Roaming')
    const localAppData = path.join(rootDir, 'AppData', 'Local')
    mkdirSync(appData, { recursive: true })
    mkdirSync(localAppData, { recursive: true })
    env.APPDATA = appData
    env.LOCALAPPDATA = localAppData
    appDataDir = path.join(appData, identifier)
  } else if (platform === 'darwin') {
    const isolatedHome = path.join(rootDir, 'macos-home')
    const appSupport = path.join(isolatedHome, 'Library', 'Application Support')
    const cachesDir = path.join(isolatedHome, 'Library', 'Caches')
    mkdirSync(appSupport, { recursive: true })
    mkdirSync(cachesDir, { recursive: true })
    env.HOME = isolatedHome
    appDataDir = path.join(appSupport, identifier)
  } else {
    const genericData = path.join(rootDir, 'data')
    mkdirSync(genericData, { recursive: true })
    env.XDG_DATA_HOME = genericData
    appDataDir = path.join(genericData, identifier)
  }

  const appDataV2Dir = path.join(appDataDir, 'v2')

  const cleanup = () => {
    if (!existsSync(rootDir)) {
      return { removed: true, error: null }
    }
    try {
      rmSync(rootDir, { recursive: true, force: true })
      return { removed: !existsSync(rootDir), error: null }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { removed: false, error: message }
    }
  }

  return {
    rootDir,
    appDataDir,
    appDataV2Dir,
    env,
    cleanup,
  }
}

/**
 * Resolves the target Tauri binary path from explicit CLI override or build profile.
 */
export function resolveBinaryPath({
  repoRoot,
  explicitBinary = '',
  profile = 'release',
  platform = process.platform,
}) {
  if (explicitBinary && explicitBinary.trim().length > 0) {
    return path.resolve(explicitBinary.trim())
  }

  const executableName = platform === 'win32'
    ? `${DEFAULT_BINARY_BASENAME}.exe`
    : DEFAULT_BINARY_BASENAME

  const profileDir = profile === 'debug' ? 'debug' : 'release'
  return path.join(repoRoot, 'src-tauri', 'target', profileDir, executableName)
}

/**
 * Checks whether a command is executable on PATH.
 */
export function commandExists(commandName, platform = process.platform) {
  const probe = platform === 'win32' ? 'where' : 'which'
  const result = spawnSync(probe, [commandName], {
    stdio: 'ignore',
    timeout: 5_000,
  })
  return !result.error && result.status === 0
}

/**
 * Verifies all host prerequisites before launching the desktop container.
 * Never silently skips missing tools or binaries.
 */
export function checkHostPrerequisites({
  platform = process.platform,
  headless = true,
  binaryPath,
  commandExistsFn = commandExists,
}) {
  const missing = []
  const diagnostics = []

  if (!binaryPath || !existsSync(binaryPath)) {
    missing.push('office-agentic-binary')
    diagnostics.push(
      `Compiled office-agentic binary not found at: ${binaryPath || '<unspecified>'}. `
      + 'Build it first (e.g. cargo build --manifest-path src-tauri/Cargo.toml --release) or pass --binary <path>.',
    )
  } else {
    const stats = statSync(binaryPath, { throwIfNoEntry: false })
    if (!stats || !stats.isFile()) {
      missing.push('office-agentic-binary')
      diagnostics.push(`Specified binary path is not a regular file: ${binaryPath}`)
    }
  }

  if (platform === 'linux' && headless) {
    if (!commandExistsFn('dbus-run-session', platform)) {
      missing.push('dbus-run-session')
      diagnostics.push('Missing required Linux headless dependency: dbus-run-session (install package dbus).')
    }
    if (!commandExistsFn('xvfb-run', platform)) {
      missing.push('xvfb-run')
      diagnostics.push('Missing required Linux headless dependency: xvfb-run (install package xvfb).')
    }
  }

  return {
    ok: missing.length === 0,
    missing,
    diagnostics,
  }
}

/**
 * Builds the OS-appropriate launch specification for the Tauri desktop binary.
 */
export function buildLaunchSpec({
  platform = process.platform,
  headless = true,
  binaryPath,
  appArgs = [],
}) {
  if (platform === 'linux' && headless) {
    return {
      command: 'dbus-run-session',
      args: [
        '--',
        'xvfb-run',
        '-a',
        '-s',
        '-screen 0 1440x900x24',
        'env',
        'NO_AT_BRIDGE=1',
        'WEBKIT_DISABLE_COMPOSITING_MODE=1',
        binaryPath,
        ...appArgs,
      ],
      displayMode: 'xvfb-headless',
    }
  }

  const displayMode = platform === 'linux' ? 'x11-display' : 'native-display'
  return {
    command: binaryPath,
    args: [...appArgs],
    displayMode,
  }
}

/**
 * Starts scripts/serve-prod-renderer.mjs for debug builds so the Tauri WebView
 * loads the production renderer bundle under the strict production CSP contract.
 */
export async function startProdRendererServer({
  repoRoot,
  devUrl,
  expectedCsp,
  rendererDir = '',
  timeoutMs = 15_000,
}) {
  const parsedUrl = new URL(devUrl)
  const host = parsedUrl.hostname || '127.0.0.1'
  const port = parsedUrl.port ? Number(parsedUrl.port) : 24321
  const serverScript = path.join(repoRoot, 'scripts', 'serve-prod-renderer.mjs')

  if (!existsSync(serverScript)) {
    throw new Error(`Missing production renderer server script: ${serverScript}`)
  }

  const args = [serverScript, '--host', host, '--port', String(port)]
  if (rendererDir && rendererDir.trim().length > 0) {
    args.push('--root', path.resolve(rendererDir.trim()))
  }

  const serverProcess = spawn(process.execPath, args, {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let stderrOutput = ''
  serverProcess.stderr.on('data', (chunk) => {
    stderrOutput += String(chunk)
  })

  const stop = async () => {
    if (serverProcess.exitCode !== null || serverProcess.signalCode !== null) {
      return
    }
    serverProcess.kill('SIGTERM')
    const stopDeadline = Date.now() + 3_000
    while (Date.now() < stopDeadline) {
      if (serverProcess.exitCode !== null || serverProcess.signalCode !== null) {
        return
      }
      await delay(50)
    }
    if (serverProcess.exitCode === null && serverProcess.signalCode === null) {
      serverProcess.kill('SIGKILL')
    }
  }

  const deadline = Date.now() + timeoutMs
  let lastError = 'server did not respond'
  while (Date.now() < deadline) {
    if (serverProcess.exitCode !== null || serverProcess.signalCode !== null) {
      throw new Error(
        `serve-prod-renderer.mjs exited prematurely (code=${serverProcess.exitCode}, signal=${serverProcess.signalCode}): ${stderrOutput.trim()}`,
      )
    }
    try {
      const response = await fetch(devUrl, { method: 'HEAD' })
      if (response.ok) {
        const headerCsp = response.headers.get('content-security-policy') || ''
        if (expectedCsp && headerCsp !== expectedCsp) {
          await stop()
          throw new Error(
            `Production renderer CSP mismatch: expected "${expectedCsp}" but received "${headerCsp}"`,
          )
        }
        return {
          url: devUrl,
          pid: serverProcess.pid ?? null,
          stop,
        }
      }
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await delay(100)
  }

  await stop()
  throw new Error(`Timed out waiting for serve-prod-renderer.mjs at ${devUrl}: ${lastError}`)
}

/**
 * Parses `ps -eo pid=,ppid=,comm=,args=` output into structured rows.
 */
export function parseUnixProcessTable(psOutput) {
  const rows = []
  const lines = String(psOutput || '').split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.length === 0) {
      continue
    }
    const match = /^(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line)
    if (!match) {
      continue
    }
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const command = match[3]
    const args = match[4] ? match[4].trim() : command
    rows.push({ pid, ppid, command, args })
  }
  return rows
}

/**
 * Classifies whether a process row represents a native WebView child process.
 */
export function isWebViewProcess(proc) {
  const haystack = `${proc.command || ''} ${proc.args || ''}`
  for (const pattern of WEBVIEW_PROCESS_PATTERNS) {
    if (pattern.test(haystack)) {
      return true
    }
  }
  return false
}

/**
 * Collects the root PID and all descendant processes from a process table snapshot.
 */
export function extractDescendantTree(rootPid, processRows) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return []
  }

  const byParent = new Map()
  const byPid = new Map()
  for (const row of processRows) {
    byPid.set(row.pid, row)
    if (!byParent.has(row.ppid)) {
      byParent.set(row.ppid, [])
    }
    byParent.get(row.ppid).push(row)
  }

  const visited = new Set()
  const collected = []
  const queue = [rootPid]

  while (queue.length > 0) {
    const currentPid = queue.shift()
    if (visited.has(currentPid)) {
      continue
    }
    visited.add(currentPid)
    const entry = byPid.get(currentPid)
    if (entry) {
      collected.push({
        ...entry,
        isWebView: isWebViewProcess(entry),
      })
    }
    const children = byParent.get(currentPid) || []
    for (const child of children) {
      if (!visited.has(child.pid)) {
        queue.push(child.pid)
      }
    }
  }

  return collected
}

/**
 * Parses PowerShell `Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress`
 * output into structured process rows matching parseUnixProcessTable.
 */
export function parseWindowsProcessTable(rawOutput) {
  const trimmed = String(rawOutput || '').trim()
  if (trimmed.length === 0) {
    return []
  }

  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to parse Windows process table JSON: ${message}`)
  }

  const items = Array.isArray(parsed) ? parsed : [parsed]
  const rows = []
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue
    }
    const pid = Number(item.ProcessId ?? item.processId ?? item.pid)
    const ppid = Number(item.ParentProcessId ?? item.parentProcessId ?? item.ppid)
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) {
      continue
    }
    const command = typeof item.Name === 'string' && item.Name.trim().length > 0
      ? item.Name.trim()
      : String(item.command ?? 'unknown')
    const rawArgs = typeof item.CommandLine === 'string' && item.CommandLine.trim().length > 0
      ? item.CommandLine.trim()
      : command
    rows.push({ pid, ppid, command, args: rawArgs })
  }
  return rows
}

/**
 * Reads the live process table and returns the descendant tree for rootPid.
 */
export function collectProcessTree(rootPid, { platform = process.platform, runPs = null } = {}) {
  const observedAt = new Date().toISOString()
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return {
      rootPid: rootPid ?? null,
      observedAt,
      processes: [],
      webviewProcesses: [],
      collectionError: null,
    }
  }

  if (platform === 'win32') {
    try {
      const rawOutput = typeof runPs === 'function'
        ? runPs()
        : execFileSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress',
            ],
            {
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
              timeout: 5_000,
              windowsHide: true,
            },
          )
      const rows = parseWindowsProcessTable(rawOutput)
      const processes = extractDescendantTree(rootPid, rows)
      const webviewProcesses = processes.filter((proc) => proc.isWebView)
      return {
        rootPid,
        observedAt,
        processes,
        webviewProcesses,
        collectionError: null,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        rootPid,
        observedAt,
        processes: [],
        webviewProcesses: [],
        collectionError: message,
      }
    }
  }

  try {
    const rawOutput = typeof runPs === 'function'
      ? runPs()
      : execFileSync('ps', ['-eo', 'pid=,ppid=,comm=,args='], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 5_000,
        })
    const rows = parseUnixProcessTable(rawOutput)
    const processes = extractDescendantTree(rootPid, rows)
    const webviewProcesses = processes.filter((proc) => proc.isWebView)
    return {
      rootPid,
      observedAt,
      processes,
      webviewProcesses,
      collectionError: null,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      rootPid,
      observedAt,
      processes: [],
      webviewProcesses: [],
      collectionError: message,
    }
  }
}

/**
 * Checks if a PID is still alive on the current OS.
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'EPERM') {
      return true
    }
    return false
  }
}

function sendSignalSafely(targetPid, signal, killFn) {
  try {
    killFn(targetPid, signal)
    return { sent: true, missing: false, error: null }
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ESRCH') {
      return { sent: false, missing: true, error: null }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { sent: false, missing: false, error: message }
  }
}

/**
 * Terminates a spawned child process group with SIGTERM -> grace wait -> SIGKILL,
 * also reaping any tracked descendant PIDs so no WebKit/Tauri orphans survive.
 */
export async function terminateProcessTree(
  child,
  {
    platform = process.platform,
    graceMs = 3_000,
    trackedPids = [],
    killFn = (pid, sig) => process.kill(pid, sig),
    isAliveFn = isPidAlive,
  } = {},
) {
  const rootPid = child?.pid ?? null
  const result = {
    rootPid,
    sentTerm: false,
    escalatedKill: false,
    residualPids: [],
    errors: [],
  }

  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return result
  }

  const candidatePids = Array.from(new Set([rootPid, ...trackedPids].filter((pid) => Number.isInteger(pid) && pid > 0)))

  if (platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(rootPid), '/T'], {
        stdio: ['ignore', 'ignore', 'ignore'],
        timeout: 5_000,
      })
      result.sentTerm = true
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : String(error))
    }

    const deadline = Date.now() + graceMs
    while (Date.now() < deadline && isAliveFn(rootPid)) {
      await delay(100)
    }

    if (isAliveFn(rootPid)) {
      result.escalatedKill = true
      try {
        execFileSync('taskkill', ['/PID', String(rootPid), '/T', '/F'], {
          stdio: ['ignore', 'ignore', 'ignore'],
          timeout: 5_000,
        })
      } catch (error) {
        result.errors.push(error instanceof Error ? error.message : String(error))
      }
    }

    result.residualPids = candidatePids.filter((pid) => isAliveFn(pid))
    return result
  }

  // Unix: signal the entire process group (-rootPid) first, then any tracked descendants.
  const groupTerm = sendSignalSafely(-rootPid, 'SIGTERM', killFn)
  if (groupTerm.sent) {
    result.sentTerm = true
  } else if (groupTerm.error) {
    result.errors.push(groupTerm.error)
  }

  for (const pid of candidatePids) {
    if (isAliveFn(pid)) {
      const procTerm = sendSignalSafely(pid, 'SIGTERM', killFn)
      if (procTerm.sent) {
        result.sentTerm = true
      } else if (procTerm.error) {
        result.errors.push(procTerm.error)
      }
    }
  }

  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    const stillAlive = candidatePids.some((pid) => isAliveFn(pid))
    if (!stillAlive) {
      break
    }
    await delay(100)
  }

  const survivorsAfterTerm = candidatePids.filter((pid) => isAliveFn(pid))
  if (survivorsAfterTerm.length > 0) {
    result.escalatedKill = true
    const groupKill = sendSignalSafely(-rootPid, 'SIGKILL', killFn)
    if (groupKill.error) {
      result.errors.push(groupKill.error)
    }
    for (const pid of survivorsAfterTerm) {
      const procKill = sendSignalSafely(pid, 'SIGKILL', killFn)
      if (procKill.error) {
        result.errors.push(procKill.error)
      }
    }
    await delay(150)
  }

  result.residualPids = candidatePids.filter((pid) => isAliveFn(pid))
  return result
}

function inspectJsonArtifact(baseDir, fileName) {
  const fullPath = path.join(baseDir, fileName)
  const relativePath = `v2/${fileName}`
  const stats = statSync(fullPath, { throwIfNoEntry: false })
  if (!stats || !stats.isFile()) {
    return {
      relativePath,
      exists: false,
      validJson: false,
      bytes: 0,
      mtimeMs: null,
      error: null,
    }
  }

  try {
    const text = readFileSync(fullPath, 'utf8')
    JSON.parse(text)
    return {
      relativePath,
      exists: true,
      validJson: true,
      bytes: stats.size,
      mtimeMs: stats.mtimeMs,
      error: null,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      relativePath,
      exists: true,
      validJson: false,
      bytes: stats.size,
      mtimeMs: stats.mtimeMs,
      error: message,
    }
  }
}

function inspectDirectoryArtifact(baseDir, dirName) {
  const fullPath = path.join(baseDir, dirName)
  const relativePath = `v2/${dirName}`
  const stats = statSync(fullPath, { throwIfNoEntry: false })
  if (!stats || !stats.isDirectory()) {
    return {
      relativePath,
      exists: false,
      isDirectory: false,
      entryCount: 0,
      mtimeMs: null,
      latestEntryMtimeMs: null,
      error: null,
    }
  }

  try {
    const entries = readdirSync(fullPath)
    let latestEntryMtimeMs = null
    for (const entryName of entries) {
      const entryStats = statSync(path.join(fullPath, entryName), { throwIfNoEntry: false })
      if (entryStats && (latestEntryMtimeMs === null || entryStats.mtimeMs > latestEntryMtimeMs)) {
        latestEntryMtimeMs = entryStats.mtimeMs
      }
    }
    return {
      relativePath,
      exists: true,
      isDirectory: true,
      entryCount: entries.length,
      mtimeMs: stats.mtimeMs,
      latestEntryMtimeMs,
      error: null,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      relativePath,
      exists: true,
      isDirectory: true,
      entryCount: 0,
      mtimeMs: stats.mtimeMs,
      latestEntryMtimeMs: null,
      error: message,
    }
  }
}

function collectOtherPersistedFileMtimes(appDataV2Dir, entries) {
  const knownNames = new Set(['file-session.json', 'recent-files.json', 'file-history'])
  const mtimes = []
  for (const name of entries) {
    if (knownNames.has(name)) {
      continue
    }
    const entryStats = statSync(path.join(appDataV2Dir, name), { throwIfNoEntry: false })
    if (entryStats && entryStats.isFile() && entryStats.size > 0) {
      mtimes.push(entryStats.mtimeMs)
    }
  }
  return mtimes
}

/**
 * Inspects the isolated app_data_dir/v2 directory and optional real IPC receipt
 * to prove genuine Rust backend participation.
 *
 * Refuses to pass on an empty or pre-created `v2/` directory alone: requires
 * either a valid IPC receipt (`ipc-verified`) or valid persisted file writes
 * (with timestamp advancement when `baselineTimestampMs` is provided, `startup-only`).
 */
export function verifyBackendParticipation(
  appDataV2Dir,
  {
    baselineTimestampMs = null,
    existedBeforeLaunch = null,
    ipcReceipt = null,
    requireIpc = false,
  } = {},
) {
  const stats = statSync(appDataV2Dir, { throwIfNoEntry: false })
  const v2DirExists = Boolean(stats && stats.isDirectory())
  const v2DirMtimeMs = v2DirExists ? stats.mtimeMs : null

  let entries = []
  if (v2DirExists) {
    entries = readdirSync(appDataV2Dir).sort()
  }

  const fileSession = inspectJsonArtifact(appDataV2Dir, 'file-session.json')
  const recentFiles = inspectJsonArtifact(appDataV2Dir, 'recent-files.json')
  const fileHistory = inspectDirectoryArtifact(appDataV2Dir, 'file-history')
  const otherFileMtimes = v2DirExists ? collectOtherPersistedFileMtimes(appDataV2Dir, entries) : []

  const invalidJsonArtifacts = []
  if (fileSession.exists && !fileSession.validJson) {
    invalidJsonArtifacts.push(fileSession.relativePath)
  }
  if (recentFiles.exists && !recentFiles.validJson) {
    invalidJsonArtifacts.push(recentFiles.relativePath)
  }

  const persistedMtimes = []
  if (fileSession.exists && fileSession.validJson && fileSession.mtimeMs !== null) {
    persistedMtimes.push(fileSession.mtimeMs)
  }
  if (recentFiles.exists && recentFiles.validJson && recentFiles.mtimeMs !== null) {
    persistedMtimes.push(recentFiles.mtimeMs)
  }
  if (fileHistory.exists && fileHistory.isDirectory && fileHistory.entryCount > 0) {
    if (fileHistory.latestEntryMtimeMs !== null) {
      persistedMtimes.push(fileHistory.latestEntryMtimeMs)
    } else if (fileHistory.mtimeMs !== null) {
      persistedMtimes.push(fileHistory.mtimeMs)
    }
  }
  for (const mtime of otherFileMtimes) {
    persistedMtimes.push(mtime)
  }

  const hasPersistedFiles = persistedMtimes.length > 0
  const hasBaseline = typeof baselineTimestampMs === 'number' && Number.isFinite(baselineTimestampMs)
  const timestampThreshold = hasBaseline ? Math.floor(baselineTimestampMs) - 10 : null
  const timestampAdvanced = hasBaseline
    ? persistedMtimes.some((mtime) => mtime >= timestampThreshold)
    : false
  const hasValidIpcReceipt = Boolean(ipcReceipt && ipcReceipt.verified === true)

  let proofLevel = PROOF_LEVELS.NONE
  let verified = false
  if (invalidJsonArtifacts.length === 0) {
    if (hasValidIpcReceipt) {
      proofLevel = PROOF_LEVELS.IPC_VERIFIED
      verified = true
    } else if (hasPersistedFiles && (!hasBaseline || timestampAdvanced)) {
      proofLevel = PROOF_LEVELS.STARTUP_ONLY
      verified = !requireIpc
    }
  }

  return {
    appDataV2Dir,
    v2DirExists,
    v2DirMtimeMs,
    existedBeforeLaunch,
    fileSession,
    recentFiles,
    fileHistory,
    entries,
    hasPersistedFiles,
    timestampAdvanced,
    ipcReceipt: hasValidIpcReceipt
      ? {
          verified: true,
          source: typeof ipcReceipt.source === 'string' ? ipcReceipt.source : 'ipc',
          detail: typeof ipcReceipt.detail === 'string' ? ipcReceipt.detail : '',
        }
      : null,
    proofLevel,
    verified,
    invalidJsonArtifacts,
  }
}

/**
 * Backward-compatible alias for verifyBackendParticipation.
 */
export function collectBackendProof(appDataV2Dir, options = {}) {
  return verifyBackendParticipation(appDataV2Dir, options)
}

/**
 * Scans process stdout/stderr text for Content Security Policy violation messages.
 */
export function extractCspViolations(outputText) {
  const violations = []
  const lines = String(outputText || '').split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.length === 0) {
      continue
    }
    for (const pattern of CSP_VIOLATION_PATTERNS) {
      if (pattern.test(line)) {
        violations.push(line)
        break
      }
    }
  }
  return violations
}

/**
 * Validates that a desktop smoke report conforms to Schema v1.
 */
export function validateSmokeReport(report) {
  const errors = []
  if (!report || typeof report !== 'object') {
    return { valid: false, errors: ['Report must be a non-null object'] }
  }

  if (report.schemaVersion !== REPORT_SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${REPORT_SCHEMA_VERSION}`)
  }
  if (typeof report.ok !== 'boolean') {
    errors.push('ok must be a boolean')
  }
  if (typeof report.scenario !== 'string' || report.scenario.trim().length === 0) {
    errors.push('scenario must be a non-empty string')
  }
  if (!report.platform || typeof report.platform !== 'object') {
    errors.push('platform must be an object')
  } else {
    if (typeof report.platform.os !== 'string' || report.platform.os.length === 0) {
      errors.push('platform.os must be a non-empty string')
    }
    if (typeof report.platform.arch !== 'string' || report.platform.arch.length === 0) {
      errors.push('platform.arch must be a non-empty string')
    }
    if (typeof report.platform.displayMode !== 'string' || report.platform.displayMode.length === 0) {
      errors.push('platform.displayMode must be a non-empty string')
    }
  }
  if (typeof report.commit !== 'string' || report.commit.trim().length === 0) {
    errors.push('commit must be a non-empty string')
  }
  if (!['release', 'debug', 'bundle'].includes(report.buildProfile)) {
    errors.push('buildProfile must be one of: release, debug, bundle')
  }
  if (!report.processTree || typeof report.processTree !== 'object') {
    errors.push('processTree must be an object')
  } else {
    if (!Array.isArray(report.processTree.processes)) {
      errors.push('processTree.processes must be an array')
    }
    if (!Array.isArray(report.processTree.webviewProcesses)) {
      errors.push('processTree.webviewProcesses must be an array')
    }
    if (!Array.isArray(report.processTree.residualPidsAfterTeardown)) {
      errors.push('processTree.residualPidsAfterTeardown must be an array')
    }
  }
  if (!report.backendProof || typeof report.backendProof !== 'object') {
    errors.push('backendProof must be an object')
  } else {
    if (typeof report.backendProof.v2DirExists !== 'boolean') {
      errors.push('backendProof.v2DirExists must be a boolean')
    }
    if (!report.backendProof.fileSession || typeof report.backendProof.fileSession.exists !== 'boolean') {
      errors.push('backendProof.fileSession.exists must be a boolean')
    }
    if (!report.backendProof.recentFiles || typeof report.backendProof.recentFiles.exists !== 'boolean') {
      errors.push('backendProof.recentFiles.exists must be a boolean')
    }
    if (!report.backendProof.fileHistory || typeof report.backendProof.fileHistory.exists !== 'boolean') {
      errors.push('backendProof.fileHistory.exists must be a boolean')
    }
    if (typeof report.backendProof.verified !== 'boolean') {
      errors.push('backendProof.verified must be a boolean')
    }
  }
  if (!Array.isArray(report.cspViolations)) {
    errors.push('cspViolations must be an array')
  }
  if (report.unverified_platforms !== undefined) {
    if (!Array.isArray(report.unverified_platforms)) {
      errors.push('unverified_platforms must be an array when present')
    } else {
      for (const item of report.unverified_platforms) {
        if (!item || typeof item !== 'object' || typeof item.platform !== 'string' || item.status !== 'pending' || item.verified !== false) {
          errors.push('each unverified_platforms entry must have platform (string), status === "pending", and verified === false')
          break
        }
      }
    }
  }
  if (typeof report.elapsedMs !== 'number' || !Number.isFinite(report.elapsedMs) || report.elapsedMs < 0) {
    errors.push('elapsedMs must be a non-negative finite number')
  }

  return {
    valid: errors.length === 0,
    errors,
  }
}
