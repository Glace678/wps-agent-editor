import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'

export function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

export async function waitForCondition(checkFn, options = {}) {
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 15_000
  const intervalMs = typeof options.intervalMs === 'number' ? options.intervalMs : 100
  const label = options.label ? String(options.label) : 'condition'
  const deadline = Date.now() + timeoutMs
  let lastError = null

  while (Date.now() < deadline) {
    try {
      const value = await checkFn()
      if (value) {
        return value
      }
      lastError = null
    } catch (error) {
      lastError = error
    }
    await sleep(intervalMs)
  }

  if (lastError) {
    throw new Error(
      `Timed out waiting for ${label} after ${timeoutMs}ms (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`,
    )
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`)
}

export async function withTimeout(promise, timeoutMs, label) {
  let timer = null
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Operation "${label}" timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  })
  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
  }
}

export function assertCondition(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`)
  }
}

export function createPendingRealDeviceCheck({
  id,
  platform,
  webview,
  status,
  symbols,
  reason,
}) {
  return {
    id,
    platform,
    webview,
    status,
    verified: false,
    symbols: Array.isArray(symbols) ? [...symbols] : [],
    reason,
  }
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
          reject(new Error('Failed to allocate TCP port for WebDriver'))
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
    headers: {
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let parsed = null
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`Invalid WebDriver JSON response (${response.status}) from ${endpoint}: ${text.slice(0, 200)}`)
    }
  }
  if (!response.ok) {
    const detail = parsed?.value?.message ?? text
    throw new Error(`WebDriver ${method} ${endpoint} failed (${response.status}): ${detail}`)
  }
  return parsed?.value
}

export function createWebDriverClient(baseUrl, sessionId) {
  const prefix = `/session/${sessionId}`

  return {
    sessionId,
    async executeScript(script, args = []) {
      return webdriverRequest(baseUrl, 'POST', `${prefix}/execute/sync`, { script, args })
    },
    async executeAsyncScript(script, args = []) {
      return webdriverRequest(baseUrl, 'POST', `${prefix}/execute/async`, { script, args })
    },
    async getWindowHandles() {
      const handles = await webdriverRequest(baseUrl, 'GET', `${prefix}/window/handles`)
      return Array.isArray(handles) ? handles : []
    },
    async switchToWindow(handle) {
      await webdriverRequest(baseUrl, 'POST', `${prefix}/window`, { handle })
    },
    async performActions(actions) {
      await webdriverRequest(baseUrl, 'POST', `${prefix}/actions`, { actions })
    },
    async releaseActions() {
      await webdriverRequest(baseUrl, 'DELETE', `${prefix}/actions`)
    },
    async deleteSession() {
      await webdriverRequest(baseUrl, 'DELETE', prefix)
    },
  }
}

export function isProcessAlive(pid) {
  if (typeof pid !== 'number' || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') {
      return false
    }
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EPERM') {
      return true
    }
    throw error
  }
}

export function commandExistsOnPath(commandName, env = process.env) {
  const probe = process.platform === 'win32' ? 'where' : 'which'
  const result = spawnSync(probe, [commandName], {
    env,
    stdio: 'ignore',
    timeout: 5_000,
  })
  return !result.error && result.status === 0
}

export function probeLinuxDesktopTools({
  headless = true,
  tauriDriverBin = 'tauri-driver',
  webkitDriverBin = 'WebKitWebDriver',
  xvfbBin = 'Xvfb',
  xdotoolBin = 'xdotool',
  dbusRunSessionBin = 'dbus-run-session',
  env = process.env,
  commandExistsFn = (cmd) => commandExistsOnPath(cmd, env),
} = {}) {
  const required = [
    { key: 'tauri-driver', bin: tauriDriverBin },
    { key: 'WebKitWebDriver', bin: webkitDriverBin },
    { key: 'xdotool', bin: xdotoolBin },
    { key: 'dbus-run-session', bin: dbusRunSessionBin },
  ]
  if (headless) {
    required.push({ key: 'Xvfb', bin: xvfbBin })
  }

  const available = {}
  const missing = []
  for (const item of required) {
    const ok = Boolean(commandExistsFn(item.bin))
    available[item.key] = ok
    if (!ok) {
      missing.push(item.bin)
    }
  }

  return {
    ok: missing.length === 0,
    available,
    missing,
  }
}

export function allocateFreeX11Display({
  startDisplay = 99,
  maxDisplay = 199,
  existsSyncFn = fs.existsSync,
} = {}) {
  for (let displayNum = startDisplay; displayNum <= maxDisplay; displayNum += 1) {
    const lockPath = `/tmp/.X${displayNum}-lock`
    const socketPath = `/tmp/.X11-unix/X${displayNum}`
    if (!existsSyncFn(lockPath) && !existsSyncFn(socketPath)) {
      return {
        displayNum,
        display: `:${displayNum}`,
        lockPath,
        socketPath,
      }
    }
  }
  throw new Error(`No free X11 display found in range :${startDisplay}..:${maxDisplay}`)
}

function sendSignalSafe(targetPid, signal, killFn) {
  try {
    killFn(targetPid, signal)
    return { sent: true, missing: false, error: null }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') {
      return { sent: false, missing: true, error: null }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { sent: false, missing: false, error: message }
  }
}

export async function terminateDetachedProcessGroup(
  child,
  {
    graceMs = 2_000,
    killFn = (pid, sig) => process.kill(pid, sig),
    isAliveFn = isProcessAlive,
  } = {},
) {
  const pid = child?.pid ?? null
  const result = {
    pid,
    sentTerm: false,
    escalatedKill: false,
    stillAlive: false,
    errors: [],
  }
  if (typeof pid !== 'number' || pid <= 0) {
    return result
  }

  const groupTerm = sendSignalSafe(-pid, 'SIGTERM', killFn)
  if (groupTerm.sent) {
    result.sentTerm = true
  } else if (groupTerm.error) {
    result.errors.push(groupTerm.error)
  }

  if (isAliveFn(pid)) {
    const directTerm = sendSignalSafe(pid, 'SIGTERM', killFn)
    if (directTerm.sent) {
      result.sentTerm = true
    } else if (directTerm.error) {
      result.errors.push(directTerm.error)
    }
  }

  const deadline = Date.now() + graceMs
  while (Date.now() < deadline && isAliveFn(pid)) {
    await sleep(75)
  }

  if (isAliveFn(pid)) {
    result.escalatedKill = true
    const groupKill = sendSignalSafe(-pid, 'SIGKILL', killFn)
    if (groupKill.error) {
      result.errors.push(groupKill.error)
    }
    const directKill = sendSignalSafe(pid, 'SIGKILL', killFn)
    if (directKill.error) {
      result.errors.push(directKill.error)
    }
    await sleep(100)
  }

  result.stillAlive = isAliveFn(pid)
  return result
}

export async function startManagedXvfb({
  xvfbBin = 'Xvfb',
  screenSpec = '1440x900x24',
  startupTimeoutMs = 10_000,
  startDisplay = 99,
  maxDisplay = 199,
} = {}) {
  const allocated = allocateFreeX11Display({ startDisplay, maxDisplay })
  const xvfbLogs = []
  const xvfbProcess = spawn(
    xvfbBin,
    [allocated.display, '-screen', '0', screenSpec, '-nolisten', 'tcp'],
    {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  xvfbProcess.stdout.on('data', (chunk) => {
    xvfbLogs.push(chunk.toString('utf8'))
  })
  xvfbProcess.stderr.on('data', (chunk) => {
    xvfbLogs.push(chunk.toString('utf8'))
  })

  try {
    await waitForCondition(
      async () => {
        if (xvfbProcess.exitCode !== null) {
          throw new Error(
            `Xvfb ${allocated.display} exited prematurely (${xvfbProcess.exitCode}): ${xvfbLogs.join('')}`,
          )
        }
        return fs.existsSync(allocated.socketPath)
      },
      { timeoutMs: startupTimeoutMs, intervalMs: 50, label: `Xvfb ${allocated.display} socket readiness` },
    )
  } catch (error) {
    await terminateDetachedProcessGroup(xvfbProcess)
    throw error
  }

  return {
    display: allocated.display,
    displayNum: allocated.displayNum,
    socketPath: allocated.socketPath,
    process: xvfbProcess,
    getLogs: () => xvfbLogs.join(''),
    async stop() {
      return terminateDetachedProcessGroup(xvfbProcess)
    },
  }
}

export function buildSingleGraphemeKeyActions(text) {
  const input = String(text ?? '')
  let graphemes
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    graphemes = Array.from(segmenter.segment(input), (entry) => entry.segment)
  } else {
    graphemes = Array.from(input)
  }

  const actions = []
  for (const grapheme of graphemes) {
    const codePoints = Array.from(grapheme)
    for (const unit of codePoints) {
      actions.push({ type: 'keyDown', value: unit })
      actions.push({ type: 'keyUp', value: unit })
    }
  }
  return {
    graphemes,
    actions,
  }
}

export function probeLinuxImeCapabilities(env = process.env, commandExistsFn = (cmd) => commandExistsOnPath(cmd, env)) {
  const gtkImModule = typeof env.GTK_IM_MODULE === 'string' && env.GTK_IM_MODULE.trim().length > 0
    ? env.GTK_IM_MODULE.trim()
    : null
  const qtImModule = typeof env.QT_IM_MODULE === 'string' && env.QT_IM_MODULE.trim().length > 0
    ? env.QT_IM_MODULE.trim()
    : null
  const xmodifiers = typeof env.XMODIFIERS === 'string' && env.XMODIFIERS.trim().length > 0
    ? env.XMODIFIERS.trim()
    : null
  const hasIbus = Boolean(commandExistsFn('ibus'))
  const hasFcitx5 = Boolean(commandExistsFn('fcitx5'))
  const hasFcitx = Boolean(commandExistsFn('fcitx'))

  const configuredFramework = gtkImModule ?? qtImModule ?? (xmodifiers ? 'xmodifiers' : null)
  const daemonAvailable = hasIbus || hasFcitx5 || hasFcitx

  return {
    platform: process.platform,
    gtkImModule,
    qtImModule,
    xmodifiers,
    hasIbus,
    hasFcitx5,
    hasFcitx,
    configuredFramework,
    nativeImeDaemonAvailable: Boolean(configuredFramework && daemonAvailable),
    mode: configuredFramework && daemonAvailable
      ? 'linux-native-ime-configured'
      : 'linux-xvfb-single-grapheme-and-dom-composition-guard',
  }
}

export function sendX11WindowClose({ windowName = 'Office Agentic', env }) {
  const display = env && typeof env.DISPLAY === 'string' ? env.DISPLAY.trim() : ''
  if (display.length === 0) {
    throw new Error('sendX11WindowClose requires env.DISPLAY to target the managed Xvfb/X11 server')
  }
  const search = spawnSync('xdotool', ['search', '--name', windowName], {
    encoding: 'utf8',
    env,
    timeout: 5_000,
  })
  if (search.error) {
    throw new Error(`xdotool search failed on DISPLAY=${display}: ${search.error.message}`)
  }
  const windowIds = search.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (windowIds.length === 0) {
    throw new Error(`No X11 window matched "${windowName}" on DISPLAY=${display} for native WM_DELETE_WINDOW close`)
  }
  const targetWindowId = windowIds[0]
  const closeResult = spawnSync('xdotool', ['windowclose', targetWindowId], {
    encoding: 'utf8',
    env,
    timeout: 5_000,
  })
  if (closeResult.error || closeResult.status !== 0) {
    const detail = closeResult.error ? closeResult.error.message : closeResult.stderr.trim()
    throw new Error(`xdotool windowclose ${targetWindowId} on DISPLAY=${display} failed: ${detail}`)
  }
  return targetWindowId
}

export function createLinuxTauriHarness(options = {}) {
  const binaryPath = options.binaryPath ? String(options.binaryPath) : process.env.WAE_TAURI_BINARY ?? ''
  const tauriDriverBin = options.tauriDriverBin ? String(options.tauriDriverBin) : 'tauri-driver'
  const webkitDriverBin = options.webkitDriverBin ? String(options.webkitDriverBin) : 'WebKitWebDriver'
  const xvfbBin = options.xvfbBin ? String(options.xvfbBin) : 'Xvfb'
  const xdotoolBin = options.xdotoolBin ? String(options.xdotoolBin) : 'xdotool'
  const dbusRunSessionBin = options.dbusRunSessionBin ? String(options.dbusRunSessionBin) : 'dbus-run-session'

  return {
    kind: 'linux-xvfb-tauri-driver',
    platform: process.platform,
    async launch({ args = [], env = process.env, startupTimeoutMs = 30_000 }) {
      if (process.platform !== 'linux') {
        throw new Error(`Linux Tauri container harness requires Linux, got ${process.platform}`)
      }
      if (!binaryPath || !fs.existsSync(binaryPath)) {
        throw new Error(
          `Compiled Tauri binary not found. Pass --binary <path> or set WAE_TAURI_BINARY (got "${binaryPath}")`,
        )
      }

      const needsManagedXvfb = !(typeof env.DISPLAY === 'string' && env.DISPLAY.trim().length > 0)
      const toolProbe = probeLinuxDesktopTools({
        headless: needsManagedXvfb,
        tauriDriverBin,
        webkitDriverBin,
        xvfbBin,
        xdotoolBin,
        dbusRunSessionBin,
        env,
      })
      if (!toolProbe.ok) {
        throw new Error(
          `Missing required Linux desktop WebDriver tool(s): ${toolProbe.missing.join(', ')}`,
        )
      }

      const driverPort = await allocateFreePort()
      const nativePort = await allocateFreePort()
      const baseUrl = `http://127.0.0.1:${driverPort}`
      const driverArgs = ['--port', String(driverPort), '--native-port', String(nativePort)]

      let managedXvfb = null
      let driverProcess = null
      const driverLogs = []

      try {
        const sessionEnv = { ...env }
        if (needsManagedXvfb) {
          managedXvfb = await startManagedXvfb({
            xvfbBin,
            startupTimeoutMs: Math.min(startupTimeoutMs, 10_000),
          })
          sessionEnv.DISPLAY = managedXvfb.display
        }

        driverProcess = spawn(
          dbusRunSessionBin,
          ['--', tauriDriverBin, ...driverArgs],
          {
            env: sessionEnv,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        )
        driverProcess.stdout.on('data', (chunk) => {
          driverLogs.push(chunk.toString('utf8'))
        })
        driverProcess.stderr.on('data', (chunk) => {
          driverLogs.push(chunk.toString('utf8'))
        })

        await waitForCondition(
          async () => {
            if (driverProcess.exitCode !== null) {
              throw new Error(`tauri-driver exited prematurely (${driverProcess.exitCode}): ${driverLogs.join('')}`)
            }
            try {
              const response = await fetch(`${baseUrl}/status`)
              return response.ok
            } catch (error) {
              if (error instanceof TypeError) {
                return false
              }
              throw error
            }
          },
          { timeoutMs: startupTimeoutMs, intervalMs: 150, label: 'tauri-driver readiness' },
        )

        const created = await webdriverRequest(baseUrl, 'POST', '/session', {
          capabilities: {
            alwaysMatch: {
              'tauri:options': {
                application: binaryPath,
                args,
              },
            },
          },
        })
        const sessionId = created?.sessionId
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw new Error('tauri-driver did not return a valid WebDriver sessionId')
        }

        const client = createWebDriverClient(baseUrl, sessionId)
        let exited = false
        let exitCode = null
        driverProcess.once('exit', (code) => {
          exited = true
          exitCode = code
        })

        return {
          sessionId,
          display: sessionEnv.DISPLAY,
          env: sessionEnv,
          client,
          getDriverLogs() {
            return driverLogs.join('')
          },
          async evaluate(fnSource, ...evalArgs) {
            return client.executeAsyncScript(
              `const done = arguments[arguments.length - 1];
               const userArgs = Array.prototype.slice.call(arguments, 0, -1);
               Promise.resolve()
                 .then(() => (${fnSource}).apply(null, userArgs))
                 .then((result) => done({ ok: true, value: result }))
                 .catch((err) => done({ ok: false, error: err && err.message ? err.message : String(err) }));`,
              evalArgs,
            ).then((outcome) => {
              if (!outcome || outcome.ok !== true) {
                throw new Error(outcome?.error ?? 'WebView evaluation failed')
              }
              return outcome.value
            })
          },
          async getWindowHandles() {
            return client.getWindowHandles()
          },
          async switchToWindow(handle) {
            await client.switchToWindow(handle)
          },
          async performActions(actions) {
            await client.performActions(actions)
          },
          async releaseActions() {
            await client.releaseActions()
          },
          async requestNativeClose() {
            return sendX11WindowClose({ env: sessionEnv })
          },
          async sendImeComposition(selector, sequence) {
            const composedText = String(sequence?.composedText ?? '')
            const result = await client.executeAsyncScript(
              `const done = arguments[arguments.length - 1];
               const targetSelector = arguments[0];
               const target = document.querySelector(targetSelector);
               if (!target) {
                 done({ ok: false, error: 'IME target element not found: ' + targetSelector });
                 return;
               }
               target.focus();
               done({ ok: true, focused: document.activeElement === target });`,
              [selector],
            )
            if (!result || result.ok !== true) {
              throw new Error(result?.error ?? 'Failed to focus IME target element')
            }

            const { graphemes, actions } = buildSingleGraphemeKeyActions(composedText)
            if (actions.length > 0) {
              await client.performActions([
                {
                  type: 'key',
                  id: 'keyboard',
                  actions,
                },
              ])
              await client.releaseActions()
            }

            return {
              focused: Boolean(result.focused),
              graphemes,
              imeCapabilities: probeLinuxImeCapabilities(sessionEnv),
            }
          },
          async isAlive() {
            if (exited) {
              return false
            }
            try {
              const handles = await client.getWindowHandles()
              return handles.length > 0
            } catch (error) {
              if (exited) {
                return false
              }
              throw error
            }
          },
          async waitForExit(timeoutMs = 15_000) {
            await waitForCondition(
              async () => {
                if (exited) {
                  return true
                }
                try {
                  const handles = await client.getWindowHandles()
                  return handles.length === 0
                } catch (error) {
                  const message = error instanceof Error ? error.message : String(error)
                  if (
                    message.includes('invalid session id')
                    || message.includes('ECONNREFUSED')
                    || message.includes('fetch failed')
                    || message.includes('no such window')
                  ) {
                    return true
                  }
                  throw error
                }
              },
              { timeoutMs, intervalMs: 150, label: 'Tauri window process exit' },
            )
            return { exitCode: exitCode === null ? 0 : exitCode }
          },
          async close() {
            try {
              await client.deleteSession()
            } catch (error) {
              if (!exited) {
                driverLogs.push(`deleteSession cleanup note: ${error instanceof Error ? error.message : String(error)}`)
              }
            }
            if (driverProcess) {
              await terminateDetachedProcessGroup(driverProcess)
            }
            if (managedXvfb) {
              await managedXvfb.stop()
            }
          },
        }
      } catch (error) {
        if (driverProcess) {
          await terminateDetachedProcessGroup(driverProcess)
        }
        if (managedXvfb) {
          await managedXvfb.stop()
        }
        throw error
      }
    },
  }
}
