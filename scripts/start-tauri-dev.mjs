import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import {
  buildTauriDevConfigOverride,
  computeRootHash,
  formatUrlHost,
  isExpectedServer,
  parsePort,
  readIdentity,
  selectDevPort,
  toProbeHost,
} from './lib/dev-server-port.mjs'
import { ensureEsbuildSidecar } from './prepare-esbuild-sidecar.mjs'
import { ensureViteCacheFresh } from './clear-vite-cache.mjs'

const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const projectRoot = realpathSync.native(resolve(scriptDirectory, '..'))
const expectedRootHash = computeRootHash(projectRoot)
const tauriConfig = JSON.parse(
  readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'),
)
const require = createRequire(import.meta.url)

function isHelpOrVersionArgs(args) {
  return args.some((arg) => arg === '-h' || arg === '--help' || arg === '-V' || arg === '--version')
}

async function waitForViteReady(viteProcess, probeHost, port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (viteProcess.exitCode !== null || viteProcess.signalCode !== null) {
      throw new Error(`Vite exited before becoming ready (code=${viteProcess.exitCode}, signal=${viteProcess.signalCode})`)
    }
    if (isExpectedServer(await readIdentity(probeHost, port), expectedRootHash)) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for Vite dev server on ${probeHost}:${port}`)
}

async function main() {
  const forwardedArgs = process.argv.slice(2)
  let configArgs = []
  let childEnv = { ...process.env }
  let viteProcess = null

  const stopVite = () => {
    if (!viteProcess || viteProcess.exitCode !== null || viteProcess.signalCode !== null) return
    try { viteProcess.kill('SIGTERM') } catch { /* ignore */ }
  }

  if (!isHelpOrVersionArgs(forwardedArgs)) {
    await ensureEsbuildSidecar()
    ensureViteCacheFresh()

    const devServerUrl = new URL(tauriConfig.build.devUrl)
    const defaultPort = Number(devServerUrl.port)
    const preferredPort = parsePort(process.env.OFFICE_AGENTIC_DEV_PORT) ?? defaultPort
    const bindHost = process.env.TAURI_DEV_HOST || devServerUrl.hostname
    const probeHost = toProbeHost(bindHost)

    const selection = await selectDevPort({
      host: bindHost,
      preferredPort,
      expectedRootHash,
      requireHmrPort: Boolean(process.env.TAURI_DEV_HOST),
    })

    if (selection.fellBack) {
      const displayHost = formatUrlHost(probeHost)
      console.warn(
        `[dev] Port ${preferredPort} on ${bindHost} is unavailable (${selection.reason}); falling back to http://${displayHost}:${selection.port}.`,
      )
    }

    if (selection.port !== defaultPort) {
      const override = buildTauriDevConfigOverride(tauriConfig, defaultPort, selection.port)
      configArgs = ['--config', JSON.stringify(override)]
      childEnv.OFFICE_AGENTIC_DEV_PORT = String(selection.port)
    }

    // Pre-start Vite directly and wait until it listens BEFORE launching Tauri CLI.
    // On Windows loopback, if devUrl isn't listening when `tauri dev` probes it,
    // TcpStream::connect blocks ~2s in SYN-retry backoff before running `cargo run`.
    if (selection.status === 'free') {
      const viteExecutable = resolve(dirname(require.resolve('vite/package.json')), 'bin/vite.js')
      viteProcess = spawn(
        process.execPath,
        [viteExecutable, '--host', bindHost, '--port', String(selection.port), '--strictPort'],
        { cwd: projectRoot, env: { ...childEnv, OFFICE_AGENTIC_DEV_PORT: String(selection.port) }, stdio: 'inherit', windowsHide: true },
      )
      await waitForViteReady(viteProcess, probeHost, selection.port)
    }
  }

  const tauriExecutable = resolve(dirname(require.resolve('@tauri-apps/cli/package.json')), 'tauri.js')
  const tauriProcess = spawn(
    process.execPath,
    [tauriExecutable, 'dev', ...configArgs, ...forwardedArgs],
    { cwd: projectRoot, env: childEnv, stdio: 'inherit' },
  )

  const forwardSignal = (signal) => {
    stopVite()
    if (tauriProcess.exitCode === null && tauriProcess.signalCode === null) tauriProcess.kill(signal)
  }
  process.on('SIGINT', () => {
    stopVite()
    if (process.platform !== 'win32') forwardSignal('SIGINT')
  })
  process.on('SIGTERM', () => forwardSignal('SIGTERM'))
  process.on('SIGHUP', () => forwardSignal('SIGHUP'))

  tauriProcess.once('error', (error) => {
    stopVite()
    console.error(`[dev] Failed to start Tauri CLI: ${error.message}`)
    process.exit(1)
  })
  tauriProcess.once('exit', (code, signal) => {
    stopVite()
    if (typeof code === 'number') process.exit(code)
    console.error(`[dev] Tauri dev exited after signal ${signal || 'unknown'}.`)
    process.exit(1)
  })
}

main().catch((error) => {
  console.error(`[dev] ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
