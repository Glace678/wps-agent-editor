/**
 * Self-tests for the real Tauri v2 desktop container smoke harness:
 * - CLI argument parsing & validation
 * - JSON report schema validation
 * - Cross-platform isolated data directory creation, backendProof inspection & cleanup
 * - Process tree parsing, WebView child classification & SIGTERM -> SIGKILL teardown
 * - Host prerequisite diagnostics (explicit non-zero exit code 3, never silent skip)
 * - Production CSP contract loading & CSP violation extraction
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildLaunchSpec,
  buildUnverifiedPlatforms,
  checkHostPrerequisites,
  collectBackendProof,
  collectProcessTree,
  createIsolatedEnvironment,
  describePlatform,
  EXIT_CODES,
  extractCspViolations,
  extractDescendantTree,
  isPidAlive,
  loadTauriConfig,
  parseUnixProcessTable,
  parseWindowsProcessTable,
  PROOF_LEVELS,
  REPORT_SCHEMA_VERSION,
  resolveBinaryPath,
  terminateProcessTree,
  validateSmokeReport,
  verifyBackendParticipation,
} from './desktop-smoke/lib/container-driver.mjs'
import { validateProductionCsp, verifyProductionSecurityConfig } from './desktop-smoke/lib/isolation.mjs'
import {
  ALL_SCENARIOS_TOKEN,
  DEFAULT_SCENARIO,
  listScenarios,
  parseSmokeArgs,
  registerScenario,
  runDesktopSmoke,
} from './desktop-smoke/run-desktop-smoke.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 1. CLI argument parsing & validation
{
  const defaults = parseSmokeArgs([], { platform: 'linux', env: {} })
  assert.equal(defaults.scenario, DEFAULT_SCENARIO)
  assert.equal(defaults.profile, 'release')
  assert.equal(defaults.headless, true)
  assert.equal(defaults.observeMs, 8_000)
  assert.equal(defaults.timeoutMs, 60_000)

  const custom = parseSmokeArgs(
    [
      '--scenario',
      'container-startup',
      '--profile=debug',
      '--observe-ms',
      '1500',
      '--timeout-ms=10000',
      '--no-headless',
      '--keep-temp',
      '--report',
      '/tmp/smoke-out.json',
    ],
    { platform: 'linux', env: {} },
  )
  assert.equal(custom.profile, 'debug')
  assert.equal(custom.observeMs, 1500)
  assert.equal(custom.timeoutMs, 10_000)
  assert.equal(custom.headless, false)
  assert.equal(custom.keepTemp, true)
  assert.equal(custom.report, '/tmp/smoke-out.json')

  assert.throws(() => parseSmokeArgs(['--unknown-flag']), /Unknown or unsupported argument/)
  assert.throws(() => parseSmokeArgs(['--scenario', 'does-not-exist']), /Unknown --scenario/)
  assert.throws(() => parseSmokeArgs(['--profile', 'invalid']), /Invalid --profile/)
  assert.throws(() => parseSmokeArgs(['--observe-ms', '50']), /--observe-ms must be between/)
  assert.throws(() => parseSmokeArgs(['--observe-ms', '5000', '--timeout-ms', '4000']), /must be smaller than/)
  assert.throws(() => parseSmokeArgs(['--report']), /requires a value/)

  const scenarios = listScenarios()
  const scenarioNames = scenarios.map((item) => item.name)
  for (const expectedName of [
    'container-startup',
    'ipc-csp-menu',
    'unsaved-close-guard',
    'multi-window-path-locks',
    'real-ime-composition',
    'drag-drop-grant',
  ]) {
    assert.ok(scenarioNames.includes(expectedName), `Expected scenario "${expectedName}" to be registered`)
  }

  // --scenario all and non-Linux headless defaults
  const allParsed = parseSmokeArgs(['--scenario', ALL_SCENARIOS_TOKEN], { platform: 'linux' })
  assert.equal(allParsed.scenario, ALL_SCENARIOS_TOKEN)

  const winDefaults = parseSmokeArgs([], { platform: 'win32' })
  assert.equal(winDefaults.headless, false)
  const macDefaults = parseSmokeArgs([], { platform: 'darwin' })
  assert.equal(macDefaults.headless, false)

  const winLaunchSpec = buildLaunchSpec({ platform: 'win32', headless: true, binaryPath: 'C:\\office-agentic.exe' })
  assert.equal(winLaunchSpec.displayMode, 'native-display')
  const macLaunchSpec = buildLaunchSpec({ platform: 'darwin', headless: true, binaryPath: '/Applications/office-agentic' })
  assert.equal(macLaunchSpec.displayMode, 'native-display')
}

// 2. Production CSP contract, token-level unsafe-eval bypass guard & CSP violation scanner
{
  const tauriConfig = loadTauriConfig(repoRoot)
  assert.equal(tauriConfig.identifier, 'com.officeagentic.editor')
  assert.match(tauriConfig.csp, /default-src 'self'/)
  assert.equal(tauriConfig.cspSha256.length, 64)

  const secConfig = verifyProductionSecurityConfig(repoRoot)
  assert.equal(secConfig.withGlobalTauri, false)

  const strictBase = "default-src 'self'; object-src 'none'; frame-src 'none'; connect-src 'self' ipc: http://ipc.localhost"
  assert.doesNotThrow(() => validateProductionCsp(`${strictBase}; script-src 'self' 'wasm-unsafe-eval'`))
  assert.throws(
    () => validateProductionCsp(`${strictBase}; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'`),
    /must not allow 'unsafe-eval'/,
  )
  assert.throws(
    () => validateProductionCsp(`${strictBase}; script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'`),
    /must not allow 'unsafe-inline'/,
  )
  assert.throws(
    () => validateProductionCsp(`${strictBase}; script-src 'self' 'unsafe-eval'`),
    /must not allow 'unsafe-eval'/,
  )

  const cleanLogs = 'INFO app started\nINFO main window ready\n'
  assert.deepEqual(extractCspViolations(cleanLogs), [])

  const dirtyLogs = [
    'INFO app started',
    "CONSOLE ERROR Refused to load the script 'https://evil.example/x.js' because it violates the following Content Security Policy directive: \"script-src 'self'\".",
    'WARN Content Security Policy blocked inline eval',
  ].join('\n')
  const violations = extractCspViolations(dirtyLogs)
  assert.equal(violations.length, 2)
}

// 3. Cross-platform isolated environment, backendProof inspection & cleanup
{
  const tempParent = mkdtempSync(path.join(os.tmpdir(), 'wae-harness-test-'))
  try {
    const linuxIso = createIsolatedEnvironment({
      platform: 'linux',
      baseTempDir: tempParent,
      baseEnv: { PATH: '/usr/bin' },
    })
    assert.ok(existsSync(linuxIso.rootDir))
    assert.ok(linuxIso.env.XDG_DATA_HOME.startsWith(linuxIso.rootDir))
    assert.ok(linuxIso.env.XDG_CONFIG_HOME.startsWith(linuxIso.rootDir))
    assert.ok(linuxIso.env.XDG_CACHE_HOME.startsWith(linuxIso.rootDir))
    assert.ok(linuxIso.appDataV2Dir.endsWith(path.join('com.officeagentic.editor', 'v2')))

    // Before v2 dir exists, backendProof.verified must be false
    const beforeProof = verifyBackendParticipation(linuxIso.appDataV2Dir)
    assert.equal(beforeProof.v2DirExists, false)
    assert.equal(beforeProof.verified, false)
    assert.equal(beforeProof.proofLevel, PROOF_LEVELS.NONE)

    // Pre-created empty v2/ directory WITHOUT persisted files or IPC receipt must NOT pass
    mkdirSync(linuxIso.appDataV2Dir, { recursive: true })
    const emptyV2Proof = verifyBackendParticipation(linuxIso.appDataV2Dir)
    assert.equal(emptyV2Proof.v2DirExists, true)
    assert.equal(emptyV2Proof.hasPersistedFiles, false)
    assert.equal(emptyV2Proof.verified, false)
    assert.equal(emptyV2Proof.proofLevel, PROOF_LEVELS.NONE)

    // Populate v2 artifacts and verify backendProof (startup-only vs ipc-verified)
    const beforeWriteMs = Date.now()
    mkdirSync(path.join(linuxIso.appDataV2Dir, 'file-history'), { recursive: true })
    writeFileSync(path.join(linuxIso.appDataV2Dir, 'file-session.json'), JSON.stringify({ version: 1, tabs: [] }), 'utf8')
    writeFileSync(path.join(linuxIso.appDataV2Dir, 'recent-files.json'), JSON.stringify({ version: 1, items: [] }), 'utf8')
    writeFileSync(path.join(linuxIso.appDataV2Dir, 'file-history', 'entry-1.json'), '{}', 'utf8')

    const validProof = collectBackendProof(linuxIso.appDataV2Dir, { baselineTimestampMs: beforeWriteMs })
    assert.equal(validProof.v2DirExists, true)
    assert.equal(validProof.fileSession.exists, true)
    assert.equal(validProof.fileSession.validJson, true)
    assert.equal(validProof.recentFiles.exists, true)
    assert.equal(validProof.recentFiles.validJson, true)
    assert.equal(validProof.fileHistory.exists, true)
    assert.equal(validProof.fileHistory.isDirectory, true)
    assert.equal(validProof.fileHistory.entryCount, 1)
    assert.equal(validProof.timestampAdvanced, true)
    assert.equal(validProof.proofLevel, PROOF_LEVELS.STARTUP_ONLY)
    assert.equal(validProof.verified, true)

    // Stale files written before baselineTimestampMs must fail
    const staleProof = verifyBackendParticipation(linuxIso.appDataV2Dir, {
      baselineTimestampMs: Date.now() + 60_000,
    })
    assert.equal(staleProof.timestampAdvanced, false)
    assert.equal(staleProof.verified, false)
    assert.equal(staleProof.proofLevel, PROOF_LEVELS.NONE)

    // Real IPC receipt elevates proofLevel to ipc-verified
    const ipcProof = verifyBackendParticipation(linuxIso.appDataV2Dir, {
      ipcReceipt: { verified: true, source: 'runtime-smoke', detail: 'dragDropSingleFileGrant=true' },
    })
    assert.equal(ipcProof.proofLevel, PROOF_LEVELS.IPC_VERIFIED)
    assert.equal(ipcProof.verified, true)

    // requireIpc rejects startup-only proof
    const requireIpcProof = verifyBackendParticipation(linuxIso.appDataV2Dir, { requireIpc: true })
    assert.equal(requireIpcProof.proofLevel, PROOF_LEVELS.STARTUP_ONLY)
    assert.equal(requireIpcProof.verified, false)

    // Corrupt file-session.json must fail backendProof.verified
    writeFileSync(path.join(linuxIso.appDataV2Dir, 'file-session.json'), '{not-valid-json', 'utf8')
    const corruptProof = collectBackendProof(linuxIso.appDataV2Dir)
    assert.equal(corruptProof.fileSession.exists, true)
    assert.equal(corruptProof.fileSession.validJson, false)
    assert.equal(corruptProof.verified, false)
    assert.deepEqual(corruptProof.invalidJsonArtifacts, ['v2/file-session.json'])

    const cleanupResult = linuxIso.cleanup()
    assert.equal(cleanupResult.removed, true)
    assert.equal(existsSync(linuxIso.rootDir), false)

    // Windows isolation layout
    const winIso = createIsolatedEnvironment({
      platform: 'win32',
      baseTempDir: tempParent,
      baseEnv: {},
    })
    assert.ok(winIso.env.APPDATA.startsWith(winIso.rootDir))
    assert.ok(winIso.env.LOCALAPPDATA.startsWith(winIso.rootDir))
    assert.equal(winIso.cleanup().removed, true)

    // macOS isolation layout
    const macIso = createIsolatedEnvironment({
      platform: 'darwin',
      baseTempDir: tempParent,
      baseEnv: {},
    })
    assert.ok(macIso.env.HOME.startsWith(macIso.rootDir))
    assert.ok(macIso.appDataV2Dir.includes(path.join('Library', 'Application Support', 'com.officeagentic.editor', 'v2')))
    assert.equal(macIso.cleanup().removed, true)
  } finally {
    rmSync(tempParent, { recursive: true, force: true })
  }
}

// 4. Launch spec & prerequisite diagnostics (must fail with exit code 3, never silent skip)
{
  const linuxSpec = buildLaunchSpec({
    platform: 'linux',
    headless: true,
    binaryPath: '/opt/office-agentic',
    appArgs: ['--flag'],
  })
  assert.equal(linuxSpec.command, 'dbus-run-session')
  assert.equal(linuxSpec.displayMode, 'xvfb-headless')
  assert.deepEqual(linuxSpec.args, [
    '--',
    'xvfb-run',
    '-a',
    '-s',
    '-screen 0 1440x900x24',
    'env',
    'NO_AT_BRIDGE=1',
    'WEBKIT_DISABLE_COMPOSITING_MODE=1',
    '/opt/office-agentic',
    '--flag',
  ])

  const missingPrereqs = checkHostPrerequisites({
    platform: 'linux',
    headless: true,
    binaryPath: path.join(os.tmpdir(), 'non-existent-office-agentic-binary'),
    commandExistsFn: () => false,
  })
  assert.equal(missingPrereqs.ok, false)
  assert.deepEqual(missingPrereqs.missing, ['office-agentic-binary', 'dbus-run-session', 'xvfb-run'])
  assert.equal(missingPrereqs.diagnostics.length, 3)

  const missingRun = await runDesktopSmoke(
    parseSmokeArgs(['--binary', path.join(os.tmpdir(), 'definitely-missing-binary')]),
    {
      repoRoot,
      platform: 'linux',
      arch: 'x64',
      commandExistsFn: () => false,
    },
  )
  assert.equal(missingRun.exitCode, EXIT_CODES.MISSING_PREREQUISITE)
  assert.equal(missingRun.report.ok, false)
  assert.equal(validateSmokeReport(missingRun.report).valid, true)
  assert.ok(missingRun.report.diagnostics.missingPrerequisites.includes('office-agentic-binary'))

  const winBin = resolveBinaryPath({ repoRoot, profile: 'release', platform: 'win32' })
  assert.ok(winBin.endsWith('office-agentic.exe'))
}

// 5. Process tree parsing, WebView classification & real SIGTERM -> SIGKILL teardown
{
  const samplePs = [
    '  100     1 dbus-run-session dbus-run-session -- xvfb-run -a office-agentic',
    '  101   100 office-agentic /app/target/release/office-agentic',
    '  102   101 WebKitWebProcess /usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/WebKitWebProcess 12 18',
    '  103   101 WebKitNetworkProcess /usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/WebKitNetworkProcess 13 19',
    '  999     1 unrelated-daemon /usr/sbin/unrelated-daemon',
  ].join('\n')

  const rows = parseUnixProcessTable(samplePs)
  assert.equal(rows.length, 5)
  const tree = extractDescendantTree(100, rows)
  assert.deepEqual(tree.map((proc) => proc.pid), [100, 101, 102, 103])
  const webviewPids = tree.filter((proc) => proc.isWebView).map((proc) => proc.pid)
  assert.deepEqual(webviewPids, [102, 103])

  // Windows process table parsing & WebView2 child classification
  const sampleWinJson = JSON.stringify([
    { ProcessId: 400, ParentProcessId: 10, Name: 'office-agentic.exe', CommandLine: 'C:\\app\\office-agentic.exe' },
    { ProcessId: 401, ParentProcessId: 400, Name: 'msedgewebview2.exe', CommandLine: 'C:\\Program Files\\msedgewebview2.exe --type=renderer' },
    { ProcessId: 999, ParentProcessId: 10, Name: 'explorer.exe', CommandLine: 'C:\\Windows\\explorer.exe' },
  ])
  const winRows = parseWindowsProcessTable(sampleWinJson)
  assert.equal(winRows.length, 3)
  const winTree = collectProcessTree(400, { platform: 'win32', runPs: () => sampleWinJson })
  assert.equal(winTree.collectionError, null)
  assert.deepEqual(winTree.processes.map((proc) => proc.pid), [400, 401])
  assert.deepEqual(winTree.webviewProcesses.map((proc) => proc.pid), [401])

  // Unverified platforms metadata must explicitly mark non-host platforms as pending
  const linuxUnverified = buildUnverifiedPlatforms('linux')
  assert.deepEqual(
    linuxUnverified.map((entry) => ({ platform: entry.platform, status: entry.status, verified: entry.verified })),
    [
      { platform: 'windows', status: 'pending', verified: false },
      { platform: 'macos', status: 'pending', verified: false },
    ],
  )

  // Real process-group teardown test (Unix): child ignores SIGTERM and must be reaped by SIGKILL
  if (process.platform !== 'win32') {
    const stubborn = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); console.log("READY"); setInterval(() => {}, 1000);'],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error('Timed out waiting for stubborn child READY')), 5_000)
      stubborn.stdout.on('data', (chunk) => {
        if (String(chunk).includes('READY')) {
          clearTimeout(timer)
          resolveReady()
        }
      })
      stubborn.once('error', (error) => {
        clearTimeout(timer)
        rejectReady(error)
      })
    })
    assert.ok(Number.isInteger(stubborn.pid) && stubborn.pid > 0)
    const liveTree = collectProcessTree(stubborn.pid)
    assert.ok(liveTree.processes.some((proc) => proc.pid === stubborn.pid))

    const teardownResult = await terminateProcessTree(stubborn, {
      graceMs: 300,
      trackedPids: liveTree.processes.map((proc) => proc.pid),
    })
    assert.equal(teardownResult.sentTerm, true)
    assert.equal(teardownResult.escalatedKill, true)
    assert.deepEqual(teardownResult.residualPids, [])
    assert.equal(isPidAlive(stubborn.pid), false)
  }
}

// 6. Report Schema validation & custom scenario registration
{
  const validReport = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    ok: true,
    scenario: DEFAULT_SCENARIO,
    platform: describePlatform('linux', 'x64', 'xvfb-headless'),
    commit: 'abc1234',
    buildProfile: 'release',
    processTree: {
      rootPid: 100,
      observedAt: new Date().toISOString(),
      processes: [],
      webviewProcesses: [],
      residualPidsAfterTeardown: [],
    },
    backendProof: {
      appDataV2Dir: '/tmp/isolated/v2',
      v2DirExists: true,
      fileSession: { relativePath: 'v2/file-session.json', exists: true, validJson: true, bytes: 12, error: null },
      recentFiles: { relativePath: 'v2/recent-files.json', exists: true, validJson: true, bytes: 12, error: null },
      fileHistory: { relativePath: 'v2/file-history', exists: true, isDirectory: true, entryCount: 0, error: null },
      entries: ['file-history', 'file-session.json', 'recent-files.json'],
      hasPersistedFiles: true,
      verified: true,
      invalidJsonArtifacts: [],
    },
    cspViolations: [],
    elapsedMs: 1200,
  }
  assert.deepEqual(validateSmokeReport(validReport), { valid: true, errors: [] })

  const brokenReport = { ...validReport, schemaVersion: 99, elapsedMs: -5, cspViolations: 'none' }
  const brokenCheck = validateSmokeReport(brokenReport)
  assert.equal(brokenCheck.valid, false)
  assert.ok(brokenCheck.errors.length >= 3)

  registerScenario({
    name: 'harness-custom-probe',
    description: 'Synthetic scenario registered to verify Loop 10 extension contract.',
    appArgs: [],
    evaluate: () => ({ ok: true, failures: [] }),
  })
  const parsedCustomScenario = parseSmokeArgs(['--scenario', 'harness-custom-probe'])
  assert.equal(parsedCustomScenario.scenario, 'harness-custom-probe')
}

// 7. End-to-end report file writing check with a synthetic stub executable
if (process.platform !== 'win32') {
  const tempRunDir = mkdtempSync(path.join(os.tmpdir(), 'wae-smoke-e2e-stub-'))
  try {
    const stubBin = path.join(tempRunDir, 'stub-app.sh')
    const reportFile = path.join(tempRunDir, 'out', 'smoke-report.json')
    writeFileSync(
      stubBin,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'v2_dir="$XDG_DATA_HOME/com.officeagentic.editor/v2"',
        'mkdir -p "$v2_dir/file-history"',
        'printf \'{"version":1,"tabs":[]}\' > "$v2_dir/file-session.json"',
        'printf \'{"version":1,"items":[]}\' > "$v2_dir/recent-files.json"',
        'sleep 10',
      ].join('\n'),
      { mode: 0o755 },
    )

    const result = await runDesktopSmoke(
      parseSmokeArgs([
        '--scenario',
        'container-startup',
        '--binary',
        stubBin,
        '--no-headless',
        '--observe-ms',
        '600',
        '--timeout-ms',
        '5000',
        '--report',
        reportFile,
      ]),
      { repoRoot, platform: 'linux', arch: process.arch },
    )
    assert.equal(result.exitCode, EXIT_CODES.OK)
    assert.equal(result.report.ok, true)
    assert.equal(result.report.backendProof.verified, true)
    assert.equal(result.report.backendProof.proofLevel, PROOF_LEVELS.STARTUP_ONLY)
    assert.equal(result.report.backend_proof.verified, true)
    assert.deepEqual(
      result.report.unverified_platforms.map((item) => item.platform),
      ['windows', 'macos'],
    )
    assert.ok(result.report.unverified_platforms.every((item) => item.status === 'pending' && item.verified === false))
    assert.equal(result.report.backendProof.fileSession.exists, true)
    assert.equal(result.report.backendProof.recentFiles.exists, true)
    assert.equal(result.report.backendProof.fileHistory.isDirectory, true)
    assert.deepEqual(result.report.cspViolations, [])
    assert.deepEqual(result.report.processTree.residualPidsAfterTeardown, [])
    assert.ok(existsSync(reportFile))

    const persistedReport = JSON.parse(readFileSync(reportFile, 'utf8'))
    assert.equal(validateSmokeReport(persistedReport).valid, true)
    assert.equal(persistedReport.ok, true)

    // Empty-v2 stub must FAIL (no false-green on bare v2/ creation)
    const emptyV2Stub = path.join(tempRunDir, 'stub-empty-v2.sh')
    writeFileSync(
      emptyV2Stub,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'mkdir -p "$XDG_DATA_HOME/com.officeagentic.editor/v2"',
        'sleep 10',
      ].join('\n'),
      { mode: 0o755 },
    )
    const emptyV2Run = await runDesktopSmoke(
      parseSmokeArgs([
        '--scenario',
        'container-startup',
        '--binary',
        emptyV2Stub,
        '--no-headless',
        '--observe-ms',
        '400',
        '--timeout-ms',
        '5000',
      ]),
      { repoRoot, platform: 'linux', arch: process.arch },
    )
    assert.equal(emptyV2Run.exitCode, EXIT_CODES.SCENARIO_FAILED)
    assert.equal(emptyV2Run.report.ok, false)
    assert.equal(emptyV2Run.report.backendProof.v2DirExists, true)
    assert.equal(emptyV2Run.report.backendProof.verified, false)
    assert.equal(emptyV2Run.report.backendProof.proofLevel, PROOF_LEVELS.NONE)

    // drag-drop-grant stub via unified runDesktopSmoke entrypoint (ipc-verified)
    const dragDropStub = path.join(tempRunDir, 'stub-drag-drop.sh')
    const dragDropReportFile = path.join(tempRunDir, 'out', 'drag-drop-report.json')
    writeFileSync(
      dragDropStub,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'report_path=""',
        'for arg in "$@"; do',
        '  case "$arg" in',
        '    --wae-runtime-report=*) report_path="${arg#--wae-runtime-report=}" ;;',
        '  esac',
        'done',
        'printf \'{"schemaVersion":1,"packageVersion":"2.0.0-rc.1","ok":true,"dragDropSingleFileGrant":true}\' > "$report_path"',
      ].join('\n'),
      { mode: 0o755 },
    )
    const dragDropRun = await runDesktopSmoke(
      parseSmokeArgs([
        '--scenario',
        'drag-drop-grant',
        '--binary',
        dragDropStub,
        '--no-headless',
        '--timeout-ms',
        '10000',
        '--report',
        dragDropReportFile,
      ]),
      { repoRoot, platform: 'linux', arch: process.arch },
    )
    assert.equal(dragDropRun.exitCode, EXIT_CODES.OK)
    assert.equal(dragDropRun.report.ok, true)
    assert.equal(dragDropRun.report.scenario, 'drag-drop-grant')
    assert.equal(dragDropRun.report.backendProof.verified, true)
    assert.equal(dragDropRun.report.backendProof.proofLevel, PROOF_LEVELS.IPC_VERIFIED)
    assert.equal(dragDropRun.report.backend_proof.proofLevel, PROOF_LEVELS.IPC_VERIFIED)
    assert.deepEqual(
      dragDropRun.report.unverified_platforms.map((item) => item.platform),
      ['windows', 'macos'],
    )
    assert.ok(existsSync(dragDropReportFile))
  } finally {
    rmSync(tempRunDir, { recursive: true, force: true })
  }
}

console.log('PASS desktop-smoke-harness self-tests')
