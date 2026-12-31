import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'

const MAX_LOG_TAIL_CHARS = 8_192
const DEFAULT_DEV_URL = 'http://127.0.0.1:24321'
const DEFAULT_APP_IDENTIFIER = 'com.officeagentic.editor'

export function sha256File(filePath) {
  const bytes = readFileSync(filePath)
  return {
    bytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

export function loadTauriPerfConfig(repoRoot) {
  const configPath = path.join(repoRoot, 'src-tauri', 'tauri.conf.json')
  if (!existsSync(configPath)) {
    throw new Error(`Missing Tauri configuration file: ${configPath}`)
  }
  const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
  const csp = parsed?.app?.security?.csp
  if (typeof csp !== 'string' || csp.trim().length === 0) {
    throw new Error(`Missing or empty app.security.csp in ${configPath}`)
  }
  const identifier = typeof parsed?.identifier === 'string' && parsed.identifier.trim().length > 0
    ? parsed.identifier.trim()
    : DEFAULT_APP_IDENTIFIER
  const devUrl = typeof parsed?.build?.devUrl === 'string' && parsed.build.devUrl.trim().length > 0
    ? parsed.build.devUrl.trim()
    : DEFAULT_DEV_URL
  return {
    configPath,
    identifier,
    devUrl,
    csp,
    cspSha256: createHash('sha256').update(csp, 'utf8').digest('hex'),
  }
}

export function resolveRendererServerConfig({
  buildProfile,
  devUrl = DEFAULT_DEV_URL,
  rendererDir = '',
  repoRoot,
}) {
  if (buildProfile === 'release') {
    return {
      enabled: false,
      mode: 'embedded',
      url: null,
      host: null,
      port: null,
      rendererDir: null,
    }
  }
  const parsedUrl = new URL(devUrl)
  const host = parsedUrl.hostname || '127.0.0.1'
  const port = parsedUrl.port ? Number(parsedUrl.port) : 24321
  const resolvedRendererDir = rendererDir && rendererDir.trim().length > 0
    ? path.resolve(rendererDir.trim())
    : path.join(repoRoot, 'out', 'renderer')
  return {
    enabled: true,
    mode: 'serve-prod-renderer',
    url: `http://${host}:${port}`,
    host,
    port,
    rendererDir: resolvedRendererDir,
  }
}

function appendBoundedLog(current, chunk) {
  const combined = current + String(chunk)
  if (combined.length <= MAX_LOG_TAIL_CHARS) {
    return combined
  }
  return combined.slice(combined.length - MAX_LOG_TAIL_CHARS)
}

export function commandExists(commandName, platform = process.platform) {
  const probe = platform === 'win32' ? 'where' : 'which'
  const result = spawnSync(probe, [commandName], {
    stdio: 'ignore',
    timeout: 5_000,
  })
  return !result.error && result.status === 0
}

export function buildDesktopLaunchSpec({
  platform = process.platform,
  headless = true,
  command,
  args = [],
  env = process.env,
}) {
  const shouldWrapLinuxHeadless = platform === 'linux' && (headless || !env?.DISPLAY)
  if (shouldWrapLinuxHeadless) {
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
        command,
        ...args,
      ],
      detached: true,
      displayMode: 'xvfb-headless',
    }
  }
  return {
    command,
    args: [...args],
    detached: platform !== 'win32',
    displayMode: headless ? 'native-headless' : 'native-display',
  }
}

export function spawnManagedProcess(spec, { env, cwd }) {
  const child = spawn(spec.command, spec.args, {
    cwd,
    env,
    detached: spec.detached,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let stdoutTail = ''
  let stderrTail = ''
  if (child.stdout) {
    child.stdout.on('data', (chunk) => {
      stdoutTail = appendBoundedLog(stdoutTail, chunk)
    })
  }
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      stderrTail = appendBoundedLog(stderrTail, chunk)
    })
  }

  return {
    child,
    getLogs() {
      return { stdoutTail, stderrTail }
    },
  }
}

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

export async function terminateProcessGroupSafely(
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

  const candidatePids = Array.from(
    new Set([rootPid, ...trackedPids].filter((pid) => Number.isInteger(pid) && pid > 0)),
  )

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

export async function startDebugRendererServer({
  repoRoot,
  devUrl = DEFAULT_DEV_URL,
  expectedCsp,
  rendererDir = '',
  timeoutMs = 15_000,
}) {
  const config = resolveRendererServerConfig({
    buildProfile: 'debug',
    devUrl,
    rendererDir,
    repoRoot,
  })
  const serverScript = path.join(repoRoot, 'scripts', 'serve-prod-renderer.mjs')
  if (!existsSync(serverScript)) {
    throw new Error(`Missing production renderer server script: ${serverScript}`)
  }

  const args = [
    serverScript,
    '--host',
    config.host,
    '--port',
    String(config.port),
    '--root',
    config.rendererDir,
  ]
  const managed = spawnManagedProcess(
    {
      command: process.execPath,
      args,
      detached: process.platform !== 'win32',
    },
    { env: process.env, cwd: repoRoot },
  )

  const stop = async () => {
    await terminateProcessGroupSafely(managed.child, {
      platform: process.platform,
      graceMs: 3_000,
    })
  }

  const deadline = Date.now() + timeoutMs
  let lastError = 'serve-prod-renderer.mjs did not respond'
  while (Date.now() < deadline) {
    if (managed.child.exitCode !== null || managed.child.signalCode !== null) {
      const logs = managed.getLogs()
      throw new Error(
        `serve-prod-renderer.mjs exited prematurely (code=${String(managed.child.exitCode)}, signal=${String(managed.child.signalCode)}): ${logs.stderrTail.trim()}`,
      )
    }
    try {
      const response = await fetch(config.url, { method: 'HEAD' })
      if (response.ok) {
        const headerCsp = response.headers.get('content-security-policy') || ''
        if (expectedCsp && headerCsp !== expectedCsp) {
          await stop()
          throw new Error(
            `Production renderer CSP mismatch on ${config.url}: expected "${expectedCsp}" but received "${headerCsp}"`,
          )
        }
        const contentType = response.headers.get('content-type') || ''
        if (!contentType.toLowerCase().includes('text/html')) {
          await stop()
          throw new Error(
            `Production renderer Content-Type mismatch on ${config.url}: expected text/html but received "${contentType}"`,
          )
        }
        return {
          url: config.url,
          host: config.host,
          port: config.port,
          pid: managed.child.pid ?? null,
          cspVerified: true,
          contentType,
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
  throw new Error(`Timed out waiting for serve-prod-renderer.mjs at ${config.url}: ${lastError}`)
}

async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => {
          reject(new Error('Failed to allocate free TCP port for WebDriver'))
        })
        return
      }
      const { port } = address
      server.close((closeError) => {
        if (closeError) {
          reject(closeError)
          return
        }
        resolve(port)
      })
    })
  })
}

async function webdriverRequest(baseUrl, method, endpoint, body) {
  const response = await fetch(`${baseUrl}${endpoint}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let parsed = null
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`Invalid WebDriver JSON (${response.status}) from ${endpoint}: ${detail}`)
    }
  }
  if (!response.ok) {
    const detail = parsed?.value?.message ?? text
    throw new Error(`WebDriver ${method} ${endpoint} failed (${response.status}): ${detail}`)
  }
  return parsed?.value
}

export async function createWebDriverSession({
  binaryPath,
  appArgs = [],
  env,
  platform = process.platform,
  headless = true,
  tauriDriverBin = 'tauri-driver',
  startupTimeoutMs = 30_000,
  webdriverBaseUrl = null,
  repoRoot = process.cwd(),
}) {
  let baseUrl = webdriverBaseUrl
  let managed = null

  if (!baseUrl) {
    if (!commandExists(tauriDriverBin, platform)) {
      throw new Error(
        `Missing required WebDriver bridge "${tauriDriverBin}". Install tauri-driver (cargo install tauri-driver) and WebKitWebDriver (webkit2gtk-driver) to run real container measurements.`,
      )
    }
    if (platform === 'linux' && (headless || !env?.DISPLAY)) {
      if (!commandExists('dbus-run-session', platform)) {
        throw new Error('Missing required Linux headless dependency: dbus-run-session')
      }
      if (!commandExists('xvfb-run', platform)) {
        throw new Error('Missing required Linux headless dependency: xvfb-run')
      }
    }

    const driverPort = await allocateFreePort()
    const nativePort = await allocateFreePort()
    baseUrl = `http://127.0.0.1:${driverPort}`
    const driverArgs = ['--port', String(driverPort), '--native-port', String(nativePort)]
    const launchSpec = buildDesktopLaunchSpec({
      platform,
      headless,
      command: tauriDriverBin,
      args: driverArgs,
      env,
    })
    managed = spawnManagedProcess(launchSpec, { env, cwd: repoRoot })

    const deadline = Date.now() + startupTimeoutMs
    let lastError = 'tauri-driver did not become ready'
    let driverReady = false
    while (Date.now() < deadline) {
      if (managed.child.exitCode !== null || managed.child.signalCode !== null) {
        const logs = managed.getLogs()
        throw new Error(
          `tauri-driver exited prematurely (code=${String(managed.child.exitCode)}, signal=${String(managed.child.signalCode)}): ${logs.stderrTail.trim()}`,
        )
      }
      try {
        const statusResp = await fetch(`${baseUrl}/status`)
        if (statusResp.ok) {
          driverReady = true
          break
        }
        lastError = `HTTP ${statusResp.status}`
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      await delay(100)
    }

    if (!driverReady) {
      await terminateProcessGroupSafely(managed.child, { platform, graceMs: 2_000 })
      throw new Error(`Timed out waiting for tauri-driver readiness at ${baseUrl}: ${lastError}`)
    }
  }

  let sessionId = null
  try {
    const created = await webdriverRequest(baseUrl, 'POST', '/session', {
      capabilities: {
        alwaysMatch: {
          'tauri:options': {
            application: binaryPath,
            args: appArgs,
          },
        },
      },
    })
    sessionId = created?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('WebDriver did not return a valid sessionId')
    }
  } catch (error) {
    if (managed) {
      await terminateProcessGroupSafely(managed.child, { platform, graceMs: 2_000 })
    }
    throw error
  }

  const prefix = `/session/${sessionId}`

  async function executeAsyncScript(script, args = []) {
    return webdriverRequest(baseUrl, 'POST', `${prefix}/execute/async`, { script, args })
  }

  async function evaluate(fnSource, ...evalArgs) {
    const outcome = await executeAsyncScript(
      `const done = arguments[arguments.length - 1];
       const userArgs = Array.prototype.slice.call(arguments, 0, -1);
       Promise.resolve()
         .then(() => (${fnSource}).apply(null, userArgs))
         .then((value) => done({ ok: true, value }))
         .catch((err) => done({ ok: false, error: err && err.message ? err.message : String(err) }));`,
      evalArgs,
    )
    if (!outcome || outcome.ok !== true) {
      throw new Error(outcome?.error ?? 'WebView script evaluation failed')
    }
    return outcome.value
  }

  async function close(trackedPids = []) {
    let deleteError = null
    try {
      await webdriverRequest(baseUrl, 'DELETE', prefix)
    } catch (error) {
      deleteError = error instanceof Error ? error.message : String(error)
    }
    let teardown = {
      rootPid: null,
      sentTerm: false,
      escalatedKill: false,
      residualPids: [],
      errors: [],
    }
    if (managed) {
      teardown = await terminateProcessGroupSafely(managed.child, {
        platform,
        graceMs: 3_000,
        trackedPids,
      })
    }
    if (deleteError && teardown.residualPids.length > 0) {
      teardown.errors.push(`deleteSession note: ${deleteError}`)
    }
    return teardown
  }

  return {
    sessionId,
    baseUrl,
    driverProcess: managed ? managed.child : null,
    executeAsyncScript,
    evaluate,
    getLogs() {
      if (!managed) {
        return { stdoutTail: '', stderrTail: '' }
      }
      return managed.getLogs()
    },
    close,
  }
}

export async function probeColdBootReadiness(session, { startTimeMs, timeoutMs = 25_000 }) {
  const deadline = startTimeMs + timeoutMs
  let lastReason = 'WebView not ready'

  while (performance.now() < deadline) {
    try {
      const probe = await session.evaluate(`async () => {
        const readyState = document.readyState;
        const root = document.querySelector('#root');
        const rootMounted = Boolean(root && root.childElementCount > 0);
        const internals = window.__TAURI_INTERNALS__;
        const hasInvoke = Boolean(internals && typeof internals.invoke === 'function');
        if (readyState !== 'complete' || !rootMounted || !hasInvoke) {
          return {
            ready: false,
            reason: 'waiting for DOM root mount and Tauri IPC bridge',
            readyState,
            rootMounted,
            hasInvoke,
          };
        }
        const homeGrant = await internals.invoke('files_get_home');
        if (!homeGrant || typeof homeGrant.path !== 'string' || typeof homeGrant.grantId !== 'string') {
          return {
            ready: false,
            reason: 'files_get_home returned invalid grant',
          };
        }
        const navEntries = typeof performance.getEntriesByType === 'function'
          ? performance.getEntriesByType('navigation')
          : [];
        const nav = Array.isArray(navEntries) && navEntries.length > 0 ? navEntries[0] : null;
        const navResponseEndMs = nav && typeof nav.responseEnd === 'number' && Number.isFinite(nav.responseEnd)
          ? nav.responseEnd
          : null;
        const navDomInteractiveMs = nav && typeof nav.domInteractive === 'number' && Number.isFinite(nav.domInteractive)
          ? nav.domInteractive
          : null;
        return {
          ready: true,
          readyState,
          rootChildCount: root.childElementCount,
          grantedHomePath: homeGrant.path,
          grantIdLength: homeGrant.grantId.length,
          navResponseEndMs,
          navDomInteractiveMs,
        };
      }`)

      if (probe && probe.ready === true) {
        const firstInteractiveMs = performance.now() - startTimeMs
        const firstIndexHtmlMs = typeof probe.navResponseEndMs === 'number' && probe.navResponseEndMs > 0
          ? Math.min(probe.navResponseEndMs, firstInteractiveMs)
          : firstInteractiveMs
        return {
          firstIndexHtmlMs,
          firstInteractiveMs,
          backendProof: {
            ipcCommand: 'files_get_home',
            grantedHomePath: probe.grantedHomePath,
            grantIdLength: probe.grantIdLength,
            rootChildCount: probe.rootChildCount,
            navResponseEndMs: probe.navResponseEndMs,
            navDomInteractiveMs: probe.navDomInteractiveMs,
          },
        }
      }
      if (probe && typeof probe.reason === 'string') {
        lastReason = probe.reason
      }
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error)
    }
    await delay(50)
  }

  throw new Error(`Timed out waiting for cold-boot WebView DOM + Rust IPC readiness after ${timeoutMs}ms (${lastReason})`)
}

export async function bootstrapWarmCorpusGrants(session, { corpusDirName }) {
  const result = await session.evaluate(
    `async (targetDirName) => {
      const internals = window.__TAURI_INTERNALS__;
      if (!internals || typeof internals.invoke !== 'function') {
        throw new Error('window.__TAURI_INTERNALS__.invoke unavailable');
      }
      const home = await internals.invoke('files_get_home');
      const homeEntries = await internals.invoke('files_list', {
        path: home.path,
        grantId: home.grantId,
      });
      const corpusDir = Array.isArray(homeEntries)
        ? homeEntries.find((entry) => entry && entry.isDirectory && entry.name === targetDirName)
        : null;
      if (!corpusDir) {
        throw new Error('Perf corpus directory not found under isolated HOME: ' + targetDirName);
      }
      const corpusFiles = await internals.invoke('files_list', {
        path: corpusDir.path,
        grantId: corpusDir.grantId,
      });
      const byName = {};
      for (const fileEntry of Array.isArray(corpusFiles) ? corpusFiles : []) {
        if (fileEntry && !fileEntry.isDirectory && typeof fileEntry.name === 'string') {
          byName[fileEntry.name] = {
            name: fileEntry.name,
            path: fileEntry.path,
            grantId: fileEntry.grantId,
            size: fileEntry.size,
          };
        }
      }
      return {
        homePath: home.path,
        corpusDirPath: corpusDir.path,
        files: byName,
      };
    }`,
    corpusDirName,
  )
  return result
}

export async function runWarmFixtureRoundtrip(session, {
  fixtureKey,
  entry,
  iterationIndex,
}) {
  if (!existsSync(entry.path)) {
    throw new Error(`Working fixture file missing before roundtrip: ${entry.path}`)
  }
  const beforeDisk = sha256File(entry.path)

  const ipcOutcome = await session.evaluate(
    `async (kind, filePath, readGrantId, iterIndex) => {
      const internals = window.__TAURI_INTERNALS__;
      if (!internals || typeof internals.invoke !== 'function') {
        throw new Error('window.__TAURI_INTERNALS__.invoke unavailable');
      }

      const toUint8 = (raw) => {
        if (raw instanceof Uint8Array) {
          return raw;
        }
        if (raw instanceof ArrayBuffer) {
          return new Uint8Array(raw);
        }
        if (ArrayBuffer.isView(raw)) {
          return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        }
        if (Array.isArray(raw)) {
          return new Uint8Array(raw);
        }
        throw new Error('Unexpected binary IPC response type: ' + typeof raw);
      };

      const unwrapWae1Payload = (bytes) => {
        if (
          bytes.byteLength >= 8
          && bytes[0] === 0x57
          && bytes[1] === 0x41
          && bytes[2] === 0x45
          && bytes[3] === 0x31
        ) {
          const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          const metaLen = view.getUint32(4, true);
          return bytes.subarray(8 + metaLen);
        }
        return bytes;
      };

      const updateZipComment = (zipBytes, commentText) => {
        const commentBytes = new TextEncoder().encode(commentText);
        let eocdOffset = -1;
        const minOffset = Math.max(0, zipBytes.byteLength - 65557);
        for (let pos = zipBytes.byteLength - 22; pos >= minOffset; pos -= 1) {
          if (
            zipBytes[pos] === 0x50
            && zipBytes[pos + 1] === 0x4b
            && zipBytes[pos + 2] === 0x05
            && zipBytes[pos + 3] === 0x06
          ) {
            eocdOffset = pos;
            break;
          }
        }
        if (eocdOffset === -1) {
          throw new Error('ZIP End-Of-Central-Directory record not found in OOXML fixture');
        }
        const out = new Uint8Array(eocdOffset + 22 + commentBytes.byteLength);
        out.set(zipBytes.subarray(0, eocdOffset + 22), 0);
        const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
        view.setUint16(eocdOffset + 20, commentBytes.byteLength, true);
        out.set(commentBytes, eocdOffset + 22);
        return out;
      };

      const openStart = performance.now();
      const opened = await internals.invoke('files_open', {
        path: filePath,
        grantId: readGrantId,
      });
      if (!opened || typeof opened.grantId !== 'string') {
        throw new Error('files_open did not return a writable grantId');
      }

      let openCommand = '';
      let saveCommand = '';
      let updatedText = null;
      let updatedBinary = null;

      if (kind === 'txt') {
        openCommand = 'documents_read_file';
        saveCommand = 'documents_save_text';
        const rawBytes = toUint8(
          await internals.invoke(openCommand, {
            path: opened.path,
            grantId: opened.grantId,
          }),
        );
        const warmOpenMs = performance.now() - openStart;
        const decoded = new TextDecoder('utf-8').decode(rawBytes);
        const markerPrefix = '\\n[WAE-PERF-SAVE-MARKER-';
        const markerIdx = decoded.lastIndexOf(markerPrefix);
        const baseText = markerIdx >= 0 ? decoded.slice(0, markerIdx) : decoded;
        updatedText = baseText + markerPrefix + String(iterIndex) + ']\\n';

        const saveStart = performance.now();
        const saveRes = await internals.invoke(saveCommand, {
          path: opened.path,
          grantId: opened.grantId,
          text: updatedText,
          encoding: 'utf-8',
          forceOverwrite: true,
        });
        const warmSaveMs = performance.now() - saveStart;
        return {
          openCommand,
          saveCommand,
          warmOpenMs,
          warmSaveMs,
          openedBytes: rawBytes.byteLength,
          savedSuccess: Boolean(saveRes && saveRes.success !== false),
        };
      }

      if (kind === 'docx') {
        openCommand = 'documents_prepare_word';
      } else if (kind === 'xlsx') {
        openCommand = 'documents_prepare_spreadsheet';
      } else {
        throw new Error('Unsupported warm perf fixture kind: ' + String(kind));
      }
      saveCommand = 'documents_save_binary';

      const preparedRaw = toUint8(
        await internals.invoke(openCommand, {
          path: opened.path,
          grantId: opened.grantId,
        }),
      );
      const warmOpenMs = performance.now() - openStart;
      const ooxmlBytes = kind === 'docx' ? unwrapWae1Payload(preparedRaw) : preparedRaw;
      updatedBinary = updateZipComment(ooxmlBytes, 'WAE-PERF-ITER-' + String(iterIndex));

      const saveStart = performance.now();
      const saveRes = await internals.invoke(saveCommand, updatedBinary, {
        headers: {
          'x-wae-grant-id': opened.grantId,
          'x-wae-force-overwrite': 'true',
        },
      });
      const warmSaveMs = performance.now() - saveStart;

      return {
        openCommand,
        saveCommand,
        warmOpenMs,
        warmSaveMs,
        openedBytes: preparedRaw.byteLength,
        savedSuccess: Boolean(saveRes && saveRes.success !== false),
      };
    }`,
    fixtureKey,
    entry.path,
    entry.grantId,
    iterationIndex,
  )

  if (!ipcOutcome || ipcOutcome.savedSuccess !== true) {
    throw new Error(`Real Rust save IPC failed for ${fixtureKey} (${entry.path})`)
  }
  const diskStats = statSync(entry.path, { throwIfNoEntry: false })
  if (!diskStats || !diskStats.isFile() || diskStats.size <= 0) {
    throw new Error(`Target file missing or empty after Rust save IPC: ${entry.path}`)
  }
  const afterDisk = sha256File(entry.path)
  if (afterDisk.sha256 === beforeDisk.sha256) {
    throw new Error(
      `Disk persistence check failed for ${fixtureKey}: SHA-256 unchanged after ${ipcOutcome.saveCommand} (${afterDisk.sha256})`,
    )
  }

  return {
    fixtureKey,
    warmOpenMs: ipcOutcome.warmOpenMs,
    warmSaveMs: ipcOutcome.warmSaveMs,
    backendProof: {
      fixtureKey,
      path: entry.path,
      openCommand: ipcOutcome.openCommand,
      saveCommand: ipcOutcome.saveCommand,
      openedBytes: ipcOutcome.openedBytes,
      beforeBytes: beforeDisk.bytes,
      afterBytes: afterDisk.bytes,
      beforeSha256: beforeDisk.sha256,
      afterSha256: afterDisk.sha256,
      hashChanged: true,
    },
  }
}
