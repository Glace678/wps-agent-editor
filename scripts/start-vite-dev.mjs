import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import {
  computeRootHash,
  formatUrlHost,
  inspectPort,
  parsePort,
  toProbeHost,
} from './lib/dev-server-port.mjs'
import { ensureViteCacheFresh } from './clear-vite-cache.mjs'

const tauriConfig = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'))
const devServerUrl = new URL(tauriConfig.build.devUrl)
const DEFAULT_HOST = process.env.TAURI_DEV_HOST || devServerUrl.hostname
const DEFAULT_PORT = parsePort(process.env.OFFICE_AGENTIC_DEV_PORT) ?? Number(devServerUrl.port)

const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const projectRoot = realpathSync.native(resolve(scriptDirectory, '..'))
const expectedRootHash = computeRootHash(projectRoot)

function readServerTarget(args) {
  let host = DEFAULT_HOST
  let port = DEFAULT_PORT

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]

    if (argument === '--host') {
      const value = args[index + 1]
      if (value && !value.startsWith('-')) {
        host = value
        index += 1
      } else {
        host = '0.0.0.0'
      }
      continue
    }

    if (argument.startsWith('--host=')) {
      host = argument.slice('--host='.length) || '0.0.0.0'
      continue
    }

    if (argument === '--port' || argument === '-p') {
      port = Number(args[index + 1])
      index += 1
      continue
    }

    if (argument.startsWith('--port=')) {
      port = Number(argument.slice('--port='.length))
    }
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid Vite port: ${String(port)}`)
  }

  const probeHost = toProbeHost(host)
  return { host, port, probeHost }
}

function isProcessRunning(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function main() {
  const forwardedArgs = process.argv.slice(2)
  const { host, port, probeHost } = readServerTarget(forwardedArgs)
  const portCheck = await inspectPort({ host, probeHost, port, expectedRootHash })

  if (portCheck.status === 'same-project') {
    console.log(
      `[dev:web] Reusing this project's existing Vite server at http://${formatUrlHost(probeHost)}:${port}.`,
    )
    return
  }

  if (portCheck.status === 'blocked') {
    throw new Error(
      `Port ${port} on ${host} cannot be bound (${portCheck.code}: likely reserved by the OS or Windows Hyper-V/WinNAT). Run "npm run dev" for automatic port fallback, pass "--port <port>", or inspect "netsh interface ipv4 show excludedportrange protocol=tcp".`,
    )
  }

  if (portCheck.status === 'occupied') {
    throw new Error(
      `Port ${port} is already used by another process. It was left running because it could not be verified as this project's Vite server.`,
    )
  }

  if (portCheck.status === 'error') {
    throw new Error(
      `Failed to probe ${host}:${port} (${portCheck.code}: ${portCheck.message}).`,
    )
  }

  ensureViteCacheFresh()

  const require = createRequire(import.meta.url)
  const vitePackage = require.resolve('vite/package.json')
  const viteExecutable = resolve(dirname(vitePackage), 'bin/vite.js')
  const viteProcess = spawn(process.execPath, [viteExecutable, ...forwardedArgs], {
    cwd: projectRoot,
    env: { ...process.env, OFFICE_AGENTIC_DEV_PORT: String(port) },
    stdio: 'inherit',
    windowsHide: true,
  })

  let stopping = false
  let requestedExitCode = 0
  let forceStopTimer
  const parentPid = process.ppid

  const stop = (exitCode) => {
    if (stopping) return
    stopping = true
    requestedExitCode = exitCode
    clearInterval(parentWatcher)

    if (viteProcess.exitCode !== null || viteProcess.signalCode !== null) {
      process.exit(requestedExitCode)
    }

    viteProcess.kill('SIGTERM')
    forceStopTimer = setTimeout(() => {
      if (viteProcess.exitCode === null && viteProcess.signalCode === null) {
        viteProcess.kill('SIGKILL')
      }
    }, 2_000)
    forceStopTimer.unref()
  }

  const parentWatcher = setInterval(() => {
    if (parentPid > 1 && !isProcessRunning(parentPid)) {
      console.log('[dev:web] Parent process exited; stopping Vite.')
      stop(0)
    }
  }, 1_000)
  parentWatcher.unref()

  process.once('SIGINT', () => stop(130))
  process.once('SIGTERM', () => stop(143))
  process.once('SIGHUP', () => stop(129))

  viteProcess.once('error', (error) => {
    clearInterval(parentWatcher)
    console.error(`[dev:web] Failed to start Vite: ${error.message}`)
    process.exit(1)
  })

  viteProcess.once('exit', (code, signal) => {
    clearInterval(parentWatcher)
    if (forceStopTimer) clearTimeout(forceStopTimer)

    if (stopping) {
      process.exit(requestedExitCode)
    }

    if (typeof code === 'number') {
      process.exit(code)
    }

    console.error(`[dev:web] Vite exited after signal ${signal || 'unknown'}.`)
    process.exit(1)
  })
}

main().catch((error) => {
  console.error(`[dev:web] ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
