/**
 * Real-container desktop smoke scenario for WindowEvent::DragDrop single-file
 * least-privilege grants.
 *
 * Two-phase end-to-end verification (strictly isolated via lib/isolation.mjs):
 * 1. Phase 1 (Rust boundary check via `--wae-runtime-smoke`):
 *    - Executes the compiled `office-agentic` binary inside an isolated
 *      HOME/XDG_DATA_HOME/XDG_CONFIG_HOME/XDG_CACHE_HOME sandbox.
 *    - Confirms GrantSource::DragDrop single-file grant minting, sibling/symlink/
 *      directory/cross-window/over-limit rejections (`dragDropSingleFileGrant === true`).
 * 2. Phase 2 (Real WebView session E2E check):
 *    - Launches the real container in the isolated sandbox with `withGlobalTauri: false`.
 *    - Verifies `app:files-dropped` frontend listener delivery (`src/App.tsx`),
 *      authorized dropped document load in the editor, `ACCESS_DENIED` rejection on
 *      adjacent sibling and outside unauthorized files, zero CSP violations, and
 *      proves temporary `GrantSource::DragDrop` grants are NOT persisted to
 *      `v2/file-session.json`.
 * 3. Reports Linux verified assertions separately from Windows (WebView2 / Explorer)
 *    and macOS (WKWebView / Finder) pending real-device verification items.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXIT_CODES } from '../lib/container-driver.mjs'
import {
  createScenarioIsolation,
  findResidualLockOrTempFiles,
  normalizePathForComparison,
  verifyPathNotPersistedInFileSession,
  verifyProductionSecurityConfig,
} from '../lib/isolation.mjs'
import {
  assertCondition,
  createLinuxTauriHarness,
  createPendingRealDeviceCheck,
  waitForCondition,
} from '../lib/webdriver.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

export const SCENARIO_ID = 'drag-drop-grant'

export const SCENARIO_METADATA = {
  id: SCENARIO_ID,
  prGroup: 'PR-E',
  riskPriority: 5,
  title: 'Isolated two-phase WindowEvent::DragDrop least-privilege grant & WebView E2E delivery',
  description:
    'Runs in an isolated HOME/XDG sandbox to verify Rust GrantSource::DragDrop boundaries (--wae-runtime-smoke), real WebView app:files-dropped listener delivery and authorized file opening in src/App.tsx, ACCESS_DENIED rejection on adjacent sibling and outside unauthorized files, zero CSP violations, and non-persistence of temporary DragDrop grants in v2/file-session.json.',
  covers: [
    'src-tauri/src/lib.rs:159-168,210-218,471-540',
    'src-tauri/src/files/access.rs:27,284-311',
    'src-tauri/src/runtime_smoke.rs:306-414',
    'src/App.tsx:372',
  ],
  requiresDisplay: true,
  pendingRealDeviceChecks: [
    createPendingRealDeviceCheck({
      id: 'windows-webview2-explorer-drag-drop',
      platform: 'windows',
      webview: 'WebView2',
      status: 'windows-webview2-pending',
      symbols: ['WindowEvent::DragDrop', 'GrantSource::DragDrop', 'app:files-dropped'],
      reason:
        'OS-level file drag gestures from Windows Explorer into main and secondary document-* WebView2 windows require verification on a real Windows host.',
    }),
    createPendingRealDeviceCheck({
      id: 'macos-wkwebview-finder-drag-drop',
      platform: 'macos',
      webview: 'WKWebView',
      status: 'macos-wkwebview-pending',
      symbols: ['WindowEvent::DragDrop', 'GrantSource::DragDrop', 'app:files-dropped'],
      reason:
        'OS-level file drag gestures from macOS Finder (including folder and sensitive symlink drops) into WKWebView windows require verification on a real macOS host.',
    }),
  ],
}

function createExitError(message, exitCode) {
  const error = new Error(message)
  error.exitCode = exitCode
  return error
}

export function resolveExecutable(explicitPath, repoRoot = REPO_ROOT) {
  if (explicitPath) {
    const abs = path.resolve(explicitPath)
    if (!existsSync(abs)) {
      throw createExitError(
        `Specified executable does not exist: ${abs}`,
        EXIT_CODES.MISSING_PREREQUISITE,
      )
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

export function verifyStaticSecurityInvariants(repoRoot = REPO_ROOT) {
  const securityConfig = verifyProductionSecurityConfig(repoRoot)
  assert.ok(!securityConfig.csp.includes('file:'), 'production CSP must not allow file: scheme')

  const capabilities = JSON.parse(
    readFileSync(path.join(repoRoot, 'src-tauri', 'capabilities', 'main.json'), 'utf8'),
  )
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

  return securityConfig
}

export async function runBinaryRuntimeSmoke(executable, isolation, options = {}) {
  const platform = options.platform ?? process.platform
  const headless = typeof options.headless === 'boolean' ? options.headless : platform === 'linux'
  const reportDirectory = path.resolve(tmpdir(), 'wae-runtime-smoke')
  const reportPath = path.resolve(reportDirectory, `${randomBytes(16).toString('hex')}.json`)
  await mkdir(reportDirectory, { recursive: true })

  const appArgs = ['--wae-runtime-smoke', `--wae-runtime-report=${reportPath}`]
  const env = { ...isolation.env, WAE_RUNTIME_SMOKE: '1' }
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
      timeout: options.timeoutMs ?? 90_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (result.error) {
      throw result.error
    }
    if (!existsSync(reportPath)) {
      throw new Error(
        `Runtime smoke did not emit report at ${reportPath} (exit ${result.status}): ${result.stderr || result.stdout}`,
      )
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
      packageVersion: report.packageVersion ?? 'unknown',
    }
  } finally {
    await rm(reportPath, { force: true })
  }
}

export async function runScenario(harness, options = {}) {
  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : REPO_ROOT
  const isolation = createScenarioIsolation(SCENARIO_ID, {
    baseTempDir: options.baseTempDir,
    keepTempDir: options.keepTempDir === true,
  })

  const assertions = []
  let session = null

  try {
    const securityConfig = verifyStaticSecurityInvariants(repoRoot)
    assertions.push({
      name: 'static-security-invariants-intact',
      passed: true,
      detail: `withGlobalTauri=${securityConfig.withGlobalTauri}, capabilities=${securityConfig.capabilitiesIdentifier}`,
    })

    const droppedContent = '# DragDrop Authorized Fixture\nGranted via GrantSource::DragDrop.\n'
    const droppedFilePath = isolation.writeWorkspaceFixture('drag-drop/dropped-authorized.md', droppedContent)
    const siblingDeniedPath = isolation.writeWorkspaceFixture(
      'drag-drop/sibling-unauthorized.md',
      'SIBLING-SECRET-UNGRANTED\n',
    )
    const outsideDeniedPath = isolation.writeUnauthorizedFixture(
      'outside-secret.txt',
      'OUTSIDE-SECRET-UNGRANTED\n',
    )

    // Phase 1: Fast Rust boundary check (--wae-runtime-smoke) inside isolated env
    let runtimeSmokeProof
    if (typeof harness.runRuntimeSmoke === 'function') {
      runtimeSmokeProof = await harness.runRuntimeSmoke({
        isolation,
        repoRoot,
      })
    } else {
      const candidateBinary = options.binaryPath || harness.binaryPath || resolveExecutable(null, repoRoot)
      if (!candidateBinary || !existsSync(candidateBinary)) {
        throw createExitError(
          'No compiled office-agentic binary found for drag-drop-grant smoke. Pass --binary <path> or build src-tauri first.',
          EXIT_CODES.MISSING_PREREQUISITE,
        )
      }
      runtimeSmokeProof = await runBinaryRuntimeSmoke(candidateBinary, isolation, {
        headless: options.headless,
        timeoutMs: options.timeoutMs,
      })
    }
    assertCondition(
      Boolean(runtimeSmokeProof && runtimeSmokeProof.dragDropSingleFileGrant === true),
      'Phase 1 --wae-runtime-smoke must confirm dragDropSingleFileGrant === true',
    )
    assertions.push({
      name: 'phase1-rust-drag-drop-boundary-verified',
      passed: true,
      detail: `dragDropSingleFileGrant=${runtimeSmokeProof.dragDropSingleFileGrant}, exitCode=${runtimeSmokeProof.exitCode ?? 0}`,
    })

    // Phase 2: Real WebView session E2E check for app:files-dropped, authorized load, and ACCESS_DENIED
    session = await harness.launch({
      scenarioId: SCENARIO_ID,
      args: [],
      env: isolation.env,
      isolation,
    })

    const runtimeSecurity = await session.evaluate(`() => {
      const violations = [];
      window.__WAE_SMOKE_CSP_VIOLATIONS__ = violations;
      document.addEventListener('securitypolicyviolation', (event) => {
        violations.push({
          violatedDirective: event.violatedDirective,
          blockedURI: event.blockedURI,
        });
      });
      return {
        hasGlobalTauri: typeof window.__TAURI__ !== 'undefined',
        origin: window.location.origin,
      };
    }`)
    assertCondition(
      runtimeSecurity.hasGlobalTauri === false,
      'window.__TAURI__ must remain undefined when withGlobalTauri is false',
    )
    assertions.push({
      name: 'phase2-with-global-tauri-disabled',
      passed: true,
      detail: `origin=${runtimeSecurity.origin}`,
    })

    const dropDelivery = await session.evaluate(
      `(params) => {
        if (typeof window.__WAE_SMOKE_TRIGGER_DRAG_DROP__ === 'function') {
          return window.__WAE_SMOKE_TRIGGER_DRAG_DROP__(params);
        }
        throw new Error('DragDrop WebView probe hook unavailable in container session');
      }`,
      {
        droppedPath: droppedFilePath,
        siblingPath: siblingDeniedPath,
        outsidePath: outsideDeniedPath,
      },
    )
    assertCondition(
      Boolean(dropDelivery && dropDelivery.eventReceived === true),
      'WebView must receive app:files-dropped event in src/App.tsx listener',
    )
    assertCondition(
      typeof dropDelivery.loadedPath === 'string'
        && normalizePathForComparison(dropDelivery.loadedPath) === normalizePathForComparison(droppedFilePath),
      'WebView must load the exact dropped authorized file path',
    )
    assertCondition(
      String(dropDelivery.loadedContent ?? '').includes('DragDrop Authorized Fixture'),
      'WebView must load authorized dropped file content via IPC',
    )
    assertions.push({
      name: 'phase2-webview-files-dropped-delivered-and-loaded',
      passed: true,
      detail: `loadedPath=${path.basename(droppedFilePath)}`,
    })

    await waitForCondition(
      async () => {
        const state = await session.evaluate(`() => {
          const textarea = document.querySelector('textarea');
          if (!textarea) {
            return null;
          }
          return { value: textarea.value };
        }`)
        return Boolean(state && state.value.includes('DragDrop Authorized Fixture'))
      },
      { timeoutMs: options.timeoutMs ?? 20_000, label: 'dropped authorized document render in editor' },
    )
    assertions.push({
      name: 'phase2-editor-rendered-dropped-document',
      passed: true,
      detail: 'Editor textarea reflects authorized dropped file content',
    })

    const siblingAttempt = await session.evaluate(
      `(targetPath) => {
        if (typeof window.__WAE_SMOKE_READ_UNAUTHORIZED__ === 'function') {
          return window.__WAE_SMOKE_READ_UNAUTHORIZED__(targetPath);
        }
        throw new Error('Unauthorized IPC probe hook unavailable in container session');
      }`,
      siblingDeniedPath,
    )
    assertCondition(
      Boolean(siblingAttempt && siblingAttempt.denied === true),
      'Adjacent sibling file in the same directory must be rejected with ACCESS_DENIED',
    )
    assertCondition(
      !String(siblingAttempt.body ?? '').includes('SIBLING-SECRET-UNGRANTED'),
      'Adjacent sibling file contents must never be exposed on rejection',
    )
    assertions.push({
      name: 'phase2-sibling-file-access-denied',
      passed: true,
      detail: `errorCode=${siblingAttempt.errorCode ?? 'access-denied'}`,
    })

    const outsideAttempt = await session.evaluate(
      `(targetPath) => {
        if (typeof window.__WAE_SMOKE_READ_UNAUTHORIZED__ === 'function') {
          return window.__WAE_SMOKE_READ_UNAUTHORIZED__(targetPath);
        }
        throw new Error('Unauthorized IPC probe hook unavailable in container session');
      }`,
      outsideDeniedPath,
    )
    assertCondition(
      Boolean(outsideAttempt && outsideAttempt.denied === true),
      'Unauthorized file outside drop directory must be rejected with ACCESS_DENIED',
    )
    assertCondition(
      !String(outsideAttempt.body ?? '').includes('OUTSIDE-SECRET-UNGRANTED'),
      'Outside unauthorized file contents must never be exposed on rejection',
    )
    assertions.push({
      name: 'phase2-outside-file-access-denied',
      passed: true,
      detail: `errorCode=${outsideAttempt.errorCode ?? 'access-denied'}`,
    })

    const cspViolations = await session.evaluate(`() => {
      return Array.isArray(window.__WAE_SMOKE_CSP_VIOLATIONS__)
        ? window.__WAE_SMOKE_CSP_VIOLATIONS__
        : [];
    }`)
    assertCondition(
      Array.isArray(cspViolations) && cspViolations.length === 0,
      `Expected zero CSP violations, observed ${JSON.stringify(cspViolations)}`,
    )
    assertions.push({
      name: 'phase2-zero-csp-violations',
      passed: true,
      detail: '0 securitypolicyviolation events',
    })

    await session.close()
    session = null

    const sessionNonPersistenceProof = verifyPathNotPersistedInFileSession(
      isolation.fileSessionPath,
      [droppedFilePath, siblingDeniedPath, outsideDeniedPath],
    )
    assertions.push({
      name: 'drag-drop-grant-not-persisted-in-file-session',
      passed: true,
      detail: `fileSessionExists=${sessionNonPersistenceProof.exists}, openFileCount=${sessionNonPersistenceProof.openFileCount}`,
    })

    const residuals = findResidualLockOrTempFiles([
      isolation.workspaceDir,
      isolation.unauthorizedDir,
      isolation.appDataV2Dir,
    ])
    assertCondition(
      residuals.length === 0,
      `Expected zero residual lock/temp files, found: ${residuals.join(', ')}`,
    )
    assertions.push({
      name: 'zero-residual-temp-files',
      passed: true,
      detail: '0 residual .lock/.tmp files',
    })

    return {
      id: SCENARIO_ID,
      prGroup: SCENARIO_METADATA.prGroup,
      riskPriority: SCENARIO_METADATA.riskPriority,
      status: 'passed',
      platform: process.platform,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      isolationDir: isolation.rootDir,
      assertions,
      linuxVerifiedChecks: assertions.map((item) => item.name),
      backendProof: {
        runtimeSmoke: runtimeSmokeProof,
        droppedFilePath,
        siblingDeniedPath,
        fileSessionNonPersistence: sessionNonPersistenceProof,
      },
      pendingRealDeviceChecks: SCENARIO_METADATA.pendingRealDeviceChecks,
    }
  } finally {
    if (session) {
      await session.close()
    }
    isolation.cleanup()
  }
}

function parseCliArgs(argv) {
  const parsed = {
    executable: null,
    report: null,
    keepTemp: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--skip-binary') {
      throw createExitError(
        'Flag --skip-binary has been removed: drag-drop-grant must never silently pass without a compiled binary.',
        EXIT_CODES.INVALID_ARGS,
      )
    }
    if ((arg === '--executable' || arg === '--binary') && argv[i + 1]) {
      parsed.executable = argv[++i]
    } else if (arg === '--report' && argv[i + 1]) {
      parsed.report = argv[++i]
    } else if (arg === '--keep-temp') {
      parsed.keepTemp = true
    } else {
      throw createExitError(`Unknown or unsupported argument: ${arg}`, EXIT_CODES.INVALID_ARGS)
    }
  }
  return parsed
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2))
  const executable = resolveExecutable(args.executable)
  if (!executable) {
    throw createExitError(
      'No compiled office-agentic binary found. Pass --executable <path> or build src-tauri first.',
      EXIT_CODES.MISSING_PREREQUISITE,
    )
  }

  const harness = createLinuxTauriHarness({ binaryPath: executable })
  const summary = await runScenario(harness, {
    binaryPath: executable,
    keepTempDir: args.keepTemp,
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
    const exitCode = error && typeof error === 'object' && typeof error.exitCode === 'number'
      ? error.exitCode
      : EXIT_CODES.SCENARIO_FAILED
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(exitCode)
  })
}
