/**
 * Real-container desktop smoke scenario for WindowEvent::DragDrop single-file
 * least-privilege grants.
 *
 * Verifies:
 * 1. Real compiled `office-agentic` binary under Linux Xvfb + D-Bus executes
 *    the controlled `--wae-runtime-smoke` drag-drop grant check:
 *    - Positive: dropped regular file receives a single-file GrantSource::DragDrop
 *      grant for the target window and opens successfully via resolve_open_target.
 *    - Negative: sibling file in the same directory is rejected with access-denied;
 *      directory and sensitive symlink drops are rejected; cross-window grant reuse
 *      is rejected with access-denied; over-limit (> 20) batches are rejected.
 * 2. Least-privilege configuration invariants remain intact:
 *    - `src-tauri/tauri.conf.json` production CSP is not widened.
 *    - `src-tauri/capabilities/main.json` does not grant filesystem/directory scopes.
 *    - `src-tauri/src/lib.rs` handles `WindowEvent::DragDrop` and emits `app:files-dropped`
 *      strictly via `emit_to(label, ...)`.
 *    - `src/App.tsx` subscribes to `app:files-dropped` via the existing drain flow.
 * 3. Emits the cross-platform real-device verification checklist for OS-level
 *    drag gestures on Windows Explorer (WebView2) and macOS Finder (WKWebView).
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyProductionSecurityConfig } from '../lib/isolation.mjs'
import { createPendingRealDeviceCheck } from '../lib/webdriver.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

export const SCENARIO_ID = 'drag-drop-grant'

export const CROSS_PLATFORM_REAL_DEVICE_CHECKLIST = [
  {
    id: 'windows-webview2-explorer-drag-drop',
    platform: 'windows',
    webview: 'WebView2',
    sourceApp: 'Windows Explorer',
    status: 'pending-real-device',
    verified: false,
    steps: [
      'Drag a single .md/.docx file from Windows Explorer onto the main window and verify it opens without loosening CSP.',
      'Drag a file onto a secondary document-* window and verify it opens only in that window, not main.',
      'Drag a folder and a >20-file selection and verify both are safely ignored with no directory grant minted.',
    ],
  },
  {
    id: 'macos-wkwebview-finder-drag-drop',
    platform: 'macos',
    webview: 'WKWebView',
    sourceApp: 'macOS Finder',
    status: 'pending-real-device',
    verified: false,
    steps: [
      'Drag a single .md/.pdf file from Finder onto the main window and verify it opens via GrantSource::DragDrop.',
      'Drag a file onto a secondary document-* window and verify window-scoped delivery via window.label().',
      'Drag a folder or symlink to /etc/passwd and verify rejection without expanding permissions.',
    ],
  },
]

export const SCENARIO_METADATA = {
  id: SCENARIO_ID,
  prGroup: 'PR-E',
  riskPriority: 5,
  title: 'WindowEvent::DragDrop single-file least-privilege grant & runtime smoke',
  description:
    'Verifies static CSP/capabilities/Rust/frontend drag-drop wiring invariants and executes the real compiled office-agentic binary under --wae-runtime-smoke to confirm single-file GrantSource::DragDrop least-privilege grants and backend round-trips.',
  covers: [
    'src-tauri/tauri.conf.json',
    'src-tauri/capabilities/main.json',
    'src-tauri/src/lib.rs:WindowEvent::DragDrop',
    'src-tauri/src/runtime_smoke.rs',
    'src/App.tsx:app:files-dropped',
  ],
  requiresDisplay: true,
  pendingRealDeviceChecks: [
    createPendingRealDeviceCheck({
      id: 'windows-webview2-explorer-drag-drop',
      platform: 'windows',
      webview: 'WebView2',
      status: 'windows-webview2-pending',
      symbols: ['WindowEvent::DragDrop', 'GrantSource::DragDrop'],
      reason: 'OS-level Windows Explorer drag-drop onto WebView2 main and document-* windows requires verification on a real Windows host.',
    }),
    createPendingRealDeviceCheck({
      id: 'macos-wkwebview-finder-drag-drop',
      platform: 'macos',
      webview: 'WKWebView',
      status: 'macos-wkwebview-pending',
      symbols: ['WindowEvent::DragDrop', 'GrantSource::DragDrop'],
      reason: 'OS-level macOS Finder drag-drop onto WKWebView main and document-* windows requires verification on a real macOS host.',
    }),
  ],
}

function parseArgs(argv) {
  const parsed = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--executable' && argv[i + 1]) {
      parsed.executable = argv[++i]
    } else if (arg === '--report' && argv[i + 1]) {
      parsed.report = argv[++i]
    } else if (arg === '--skip-binary') {
      parsed.skipBinary = true
    }
  }
  return parsed
}

function resolveExecutable(explicitPath, repoRoot = root) {
  if (explicitPath) {
    const abs = path.resolve(explicitPath)
    if (!existsSync(abs)) {
      throw new Error(`Specified executable does not exist: ${abs}`)
    }
    return abs
  }
  const binaryName = process.platform === 'win32' ? 'office-agentic.exe' : 'office-agentic'
  const candidates = [
    path.join(repoRoot, 'src-tauri', 'target', 'debug', binaryName),
    path.join(repoRoot, 'src-tauri', 'target', 'release', binaryName),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

export function verifyStaticSecurityInvariants(repoRoot = root) {
  const securityConfig = verifyProductionSecurityConfig(repoRoot)
  assert.ok(!securityConfig.csp.includes('file:'), 'production CSP must not allow file: scheme')

  const capabilities = JSON.parse(readFileSync(path.join(repoRoot, 'src-tauri', 'capabilities', 'main.json'), 'utf8'))
  assert.deepEqual(
    capabilities.permissions,
    [
      'core:event:allow-listen',
      'core:event:allow-unlisten',
      'core:webview:deny-internal-toggle-devtools',
    ],
    'capabilities/main.json must keep its minimal permission set unchanged',
  )

  const libRs = readFileSync(path.join(repoRoot, 'src-tauri', 'src', 'lib.rs'), 'utf8')
  assert.ok(
    libRs.includes('tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. })'),
    'lib.rs must handle WindowEvent::DragDrop(DragDropEvent::Drop)',
  )
  assert.ok(
    libRs.includes('window.emit_to(label, commands::app::FILES_DROPPED_EVENT, ())'),
    'lib.rs must emit app:files-dropped strictly to the target window label',
  )

  const appTsx = readFileSync(path.join(repoRoot, 'src', 'App.tsx'), 'utf8')
  assert.ok(
    appTsx.includes("desktopApi.app.listen('app:files-dropped', onIncomingFiles)"),
    'App.tsx must subscribe to app:files-dropped reusing the incoming-file drain flow',
  )
}

export async function runBinaryRuntimeSmoke(
  executable,
  {
    platform = process.platform,
    headless = platform === 'linux',
    env: baseEnv = process.env,
    timeoutMs = 90_000,
  } = {},
) {
  const reportDirectory = path.resolve(tmpdir(), 'wae-runtime-smoke')
  const reportPath = path.resolve(reportDirectory, `${randomBytes(16).toString('hex')}.json`)
  await mkdir(reportDirectory, { recursive: true })

  const appArgs = ['--wae-runtime-smoke', `--wae-runtime-report=${reportPath}`]
  const env = { ...baseEnv, WAE_RUNTIME_SMOKE: '1' }
  const useLinuxHeadless = platform === 'linux' && headless
  const command = useLinuxHeadless ? 'dbus-run-session' : executable
  const commandArgs = useLinuxHeadless
    ? [
        '--',
        'xvfb-run',
        '-a',
        '-s',
        '-screen 0 1440x900x24',
        'env',
        'NO_AT_BRIDGE=1',
        'WEBKIT_DISABLE_COMPOSITING_MODE=1',
        executable,
        ...appArgs,
      ]
    : appArgs

  const startedAt = Date.now()
  try {
    const result = spawnSync(command, commandArgs, {
      encoding: 'utf8',
      env,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (result.error) {
      throw result.error
    }
    const report = JSON.parse(await readFile(reportPath, 'utf8'))
    if (result.status !== 0 || report.ok !== true) {
      throw new Error(
        `Runtime smoke failed (exit ${result.status}, code=${report.errorCode || 'unknown'}): ${report.errorMessage || result.stderr || result.stdout}`,
      )
    }
    assert.equal(
      report.dragDropSingleFileGrant,
      true,
      'Runtime smoke must confirm dragDropSingleFileGrant === true',
    )
    return {
      executable,
      exitCode: result.status,
      elapsedMs: Date.now() - startedAt,
      dragDropSingleFileGrant: report.dragDropSingleFileGrant,
      packageVersion: report.packageVersion,
      runtimeReport: report,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
    }
  } finally {
    await rm(reportPath, { force: true })
  }
}

export async function runScenario(options = {}) {
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : root
  const platform = options.platform ?? process.platform
  const headless = typeof options.headless === 'boolean' ? options.headless : platform === 'linux'

  verifyStaticSecurityInvariants(repoRoot)

  let binaryVerification = null
  if (!options.skipBinary) {
    const executable = resolveExecutable(options.binaryPath || options.executable, repoRoot)
    if (!executable) {
      throw new Error(
        'No compiled office-agentic binary found. Pass --binary <path> or build src-tauri first.',
      )
    }
    binaryVerification = await runBinaryRuntimeSmoke(executable, {
      platform,
      headless,
      env: options.env ?? process.env,
      timeoutMs: options.timeoutMs ?? 90_000,
    })
  }

  return {
    id: SCENARIO_ID,
    scenario: 'drag-drop-single-file-grant',
    ok: true,
    platform,
    staticSecurityInvariants: {
      productionCspUnchanged: true,
      minimalCapabilitiesUnchanged: true,
      rustWindowEventDragDropWired: true,
      frontendFilesDroppedListenerWired: true,
    },
    containerRuntimeSmoke: binaryVerification,
    crossPlatformRealDeviceChecklist: CROSS_PLATFORM_REAL_DEVICE_CHECKLIST,
    pendingRealDeviceChecks: SCENARIO_METADATA.pendingRealDeviceChecks,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const summary = await runScenario({
    executable: args.executable,
    skipBinary: args.skipBinary,
  })

  if (args.report) {
    const outPath = path.resolve(args.report)
    await mkdir(path.dirname(outPath), { recursive: true })
    await writeFile(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  }

  console.log(JSON.stringify(summary, null, 2))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
