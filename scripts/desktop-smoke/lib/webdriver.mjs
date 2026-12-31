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
    throw error
  }
}

export function sendX11WindowClose({ windowName = 'Office Agentic', env }) {
  const search = spawnSync('xdotool', ['search', '--name', windowName], {
    encoding: 'utf8',
    env,
    timeout: 5_000,
  })
  if (search.error) {
    throw new Error(`xdotool search failed: ${search.error.message}`)
  }
  const windowIds = search.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (windowIds.length === 0) {
    throw new Error(`No X11 window matched "${windowName}" for native WM_DELETE_WINDOW close`)
  }
  const targetWindowId = windowIds[0]
  const closeResult = spawnSync('xdotool', ['windowclose', targetWindowId], {
    encoding: 'utf8',
    env,
    timeout: 5_000,
  })
  if (closeResult.error || closeResult.status !== 0) {
    const detail = closeResult.error ? closeResult.error.message : closeResult.stderr.trim()
    throw new Error(`xdotool windowclose ${targetWindowId} failed: ${detail}`)
  }
  return targetWindowId
}

export function createLinuxTauriHarness(options = {}) {
  const binaryPath = options.binaryPath ? String(options.binaryPath) : process.env.WAE_TAURI_BINARY ?? ''
  const tauriDriverBin = options.tauriDriverBin ? String(options.tauriDriverBin) : 'tauri-driver'

  return {
    kind: 'linux-xvfb-tauri-driver',
    platform: process.platform,
    binaryPath,
    async launch({ args = [], env, startupTimeoutMs = 30_000 }) {
      if (process.platform !== 'linux') {
        throw new Error(`Linux Tauri container harness requires Linux, got ${process.platform}`)
      }
      if (!binaryPath || !fs.existsSync(binaryPath)) {
        throw new Error(
          `Compiled Tauri binary not found. Pass --binary <path> or set WAE_TAURI_BINARY (got "${binaryPath}")`,
        )
      }

      const driverPort = await allocateFreePort()
      const nativePort = await allocateFreePort()
      const baseUrl = `http://127.0.0.1:${driverPort}`
      const driverArgs = ['--port', String(driverPort), '--native-port', String(nativePort)]

      const useXvfb = !env.DISPLAY
      const spawnCommand = useXvfb ? 'xvfb-run' : tauriDriverBin
      const spawnArgs = useXvfb
        ? ['-a', '-s', '-screen 0 1440x900x24', tauriDriverBin, ...driverArgs]
        : driverArgs

      const driverProcess = spawn(spawnCommand, spawnArgs, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const driverLogs = []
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
        driverProcess.kill('SIGTERM')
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
        env,
        client,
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
        async requestNativeClose() {
          return sendX11WindowClose({ env })
        },
        async sendImeComposition(selector, sequence) {
          const composedText = String(sequence.composedText ?? '')
          const result = await client.executeAsyncScript(
            `const done = arguments[arguments.length - 1];
             const targetSelector = arguments[0];
             const text = arguments[1];
             const target = document.querySelector(targetSelector);
             if (!target) {
               done({ ok: false, error: 'IME target element not found: ' + targetSelector });
               return;
             }
             target.focus();
             done({ ok: true, focused: document.activeElement === target, textLength: text.length });`,
            [selector, composedText],
          )
          if (!result || result.ok !== true) {
            throw new Error(result?.error ?? 'Failed to focus IME target element')
          }
          await client.performActions([
            {
              type: 'key',
              id: 'keyboard',
              actions: [
                { type: 'keyDown', value: composedText },
                { type: 'keyUp', value: composedText },
              ],
            },
          ])
          await client.releaseActions()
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
          if (!exited && driverProcess.exitCode === null) {
            driverProcess.kill('SIGTERM')
            await sleep(250)
            if (driverProcess.exitCode === null) {
              driverProcess.kill('SIGKILL')
            }
          }
        },
      }
    },
  }
}
