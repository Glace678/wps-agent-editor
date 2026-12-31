import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import {
  buildLaunchSpec,
  checkHostPrerequisites,
  collectBackendProof,
  collectProcessTree,
  createIsolatedEnvironment,
  describePlatform,
  EXIT_CODES,
  extractCspViolations,
  loadTauriConfig,
  REPORT_SCHEMA_VERSION,
  resolveBinaryPath,
  resolveGitCommit,
  startProdRendererServer,
  terminateProcessTree,
  validateSmokeReport,
} from './lib/container-driver.mjs'
import { verifyPathNotPersistedInFileSession } from './lib/isolation.mjs'
import {
  runBinaryRuntimeSmoke,
  SCENARIO_ID as DRAG_DROP_SCENARIO_ID,
  SCENARIO_METADATA as DRAG_DROP_SCENARIO_METADATA,
  verifyStaticSecurityInvariants as verifyDragDropSecurityInvariants,
} from './scenarios/drag-drop-grant.mjs'

export const DEFAULT_SCENARIO = 'container-startup'
const VALID_PROFILES = new Set(['release', 'debug', 'bundle'])
const MAX_LOG_TAIL_CHARS = 8_192

const SCENARIO_REGISTRY = new Map()

/**
 * Registers a desktop smoke scenario for invocation via `--scenario <name>`.
 * Loop 10 and follow-up single-scenario PRs extend the harness through this API.
 */
export function registerScenario(definition) {
  if (!definition || typeof definition !== 'object') {
    throw new Error('Scenario definition must be an object')
  }
  if (typeof definition.name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(definition.name)) {
    throw new Error(`Invalid scenario name: ${String(definition.name)}`)
  }
  if (typeof definition.description !== 'string' || definition.description.trim().length === 0) {
    throw new Error(`Scenario "${definition.name}" must provide a non-empty description`)
  }
  if (typeof definition.evaluate !== 'function') {
    throw new Error(`Scenario "${definition.name}" must provide an evaluate(context) function`)
  }
  SCENARIO_REGISTRY.set(definition.name, {
    name: definition.name,
    description: definition.description.trim(),
    appArgs: Array.isArray(definition.appArgs) ? [...definition.appArgs] : [],
    beforeLaunch: typeof definition.beforeLaunch === 'function' ? definition.beforeLaunch : null,
    evaluate: definition.evaluate,
  })
}

export function listScenarios() {
  return Array.from(SCENARIO_REGISTRY.values()).map((item) => ({
    name: item.name,
    description: item.description,
  }))
}

export function getScenario(name) {
  return SCENARIO_REGISTRY.get(name) ?? null
}

registerScenario({
  name: DEFAULT_SCENARIO,
  description: 'Launches the real Tauri v2 container in an isolated data directory, verifies process survival, backend v2 persistence directory initialization, zero CSP violations, and clean teardown.',
  appArgs: [],
  evaluate(context) {
    const failures = []
    if (context.exitedPrematurely) {
      failures.push(
        `Desktop container exited prematurely during observation window (code=${context.exitCode}, signal=${context.signal})`,
      )
    }
    if (!context.backendProof.verified) {
      failures.push(
        `Backend proof failed for ${context.backendProof.appDataV2Dir} `
        + `(v2DirExists=${context.backendProof.v2DirExists}, invalidJson=${JSON.stringify(context.backendProof.invalidJsonArtifacts)})`,
      )
    }
    if (context.cspViolations.length > 0) {
      failures.push(`Detected ${context.cspViolations.length} production CSP violation(s)`)
    }
    if (context.teardown.residualPids.length > 0) {
      failures.push(`Residual orphan process(es) survived teardown: ${context.teardown.residualPids.join(', ')}`)
    }
    return {
      ok: failures.length === 0,
      failures,
    }
  },
})

registerScenario({
  name: DRAG_DROP_SCENARIO_ID,
  description: DRAG_DROP_SCENARIO_METADATA.description,
  appArgs: [],
  async beforeLaunch({ repoRoot, binaryPath, isolated, options, platform }) {
    verifyDragDropSecurityInvariants(repoRoot)
    const runtimeSmoke = await runBinaryRuntimeSmoke(
      binaryPath,
      { env: isolated.env },
      {
        platform,
        headless: options.headless,
        timeoutMs: options.timeoutMs,
      },
    )
    return {
      runtimeSmoke,
      pendingRealDeviceChecks: DRAG_DROP_SCENARIO_METADATA.pendingRealDeviceChecks,
    }
  },
  evaluate(context) {
    const failures = []
    const runtimeSmoke = context.beforeLaunchResult?.runtimeSmoke ?? null
    if (!runtimeSmoke || runtimeSmoke.dragDropSingleFileGrant !== true) {
      failures.push('Phase 1 --wae-runtime-smoke did not confirm dragDropSingleFileGrant === true')
    }
    if (context.exitedPrematurely) {
      failures.push(
        `Desktop container exited prematurely during observation window (code=${context.exitCode}, signal=${context.signal})`,
      )
    }
    if (!context.backendProof.verified) {
      failures.push(
        `Backend proof failed for ${context.backendProof.appDataV2Dir} `
        + `(v2DirExists=${context.backendProof.v2DirExists}, invalidJson=${JSON.stringify(context.backendProof.invalidJsonArtifacts)})`,
      )
    }
    const fileSessionPath = path.join(context.backendProof.appDataV2Dir, 'file-session.json')
    try {
      verifyPathNotPersistedInFileSession(fileSessionPath, [
        path.join(context.isolatedRootDir, 'drag-drop-files', 'dropped.md'),
      ])
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error))
    }
    if (context.cspViolations.length > 0) {
      failures.push(`Detected ${context.cspViolations.length} production CSP violation(s)`)
    }
    if (context.teardown.residualPids.length > 0) {
      failures.push(`Residual orphan process(es) survived teardown: ${context.teardown.residualPids.join(', ')}`)
    }
    return {
      ok: failures.length === 0,
      failures,
    }
  },
})

function parseBoundedInteger(rawValue, flagName, min, max) {
  if (typeof rawValue !== 'string' || !/^\d+$/.test(rawValue.trim())) {
    throw new Error(`${flagName} must be an integer between ${min} and ${max}; received ${JSON.stringify(rawValue)}`)
  }
  const parsed = Number(rawValue.trim())
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${flagName} must be between ${min} and ${max}; received ${parsed}`)
  }
  return parsed
}

function consumeFlagValue(argv, index, flagName) {
  const nextValue = argv[index + 1]
  if (nextValue === undefined || nextValue.startsWith('--')) {
    throw new Error(`Flag ${flagName} requires a value`)
  }
  return nextValue
}

/**
 * Parses and strictly validates CLI arguments for run-desktop-smoke.mjs.
 */
export function parseSmokeArgs(argv, { platform = process.platform, env = process.env } = {}) {
  const defaultHeadless = platform === 'linux' ? true : !env.DISPLAY
  const options = {
    scenario: DEFAULT_SCENARIO,
    binary: '',
    profile: 'release',
    report: '',
    observeMs: 8_000,
    timeoutMs: 60_000,
    rendererDir: '',
    headless: defaultHeadless,
    keepTemp: false,
    listScenarios: false,
    help: false,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--help' || token === '-h') {
      options.help = true
      continue
    }
    if (token === '--list-scenarios') {
      options.listScenarios = true
      continue
    }
    if (token === '--keep-temp') {
      options.keepTemp = true
      continue
    }
    if (token === '--headless') {
      options.headless = true
      continue
    }
    if (token === '--no-headless') {
      options.headless = false
      continue
    }

    let flagName = token
    let flagValue = null
    const eqIndex = token.indexOf('=')
    if (token.startsWith('--') && eqIndex !== -1) {
      flagName = token.slice(0, eqIndex)
      flagValue = token.slice(eqIndex + 1)
    }

    if (flagName === '--scenario') {
      const value = flagValue !== null ? flagValue : consumeFlagValue(argv, i, flagName)
      if (flagValue === null) {
        i += 1
      }
      options.scenario = value.trim()
      continue
    }
    if (flagName === '--binary') {
      const value = flagValue !== null ? flagValue : consumeFlagValue(argv, i, flagName)
      if (flagValue === null) {
        i += 1
      }
      options.binary = value.trim()
      continue
    }
    if (flagName === '--profile') {
      const value = flagValue !== null ? flagValue : consumeFlagValue(argv, i, flagName)
      if (flagValue === null) {
        i += 1
      }
      const normalized = value.trim()
      if (!VALID_PROFILES.has(normalized)) {
        throw new Error(`Invalid --profile "${normalized}"; expected one of: release, debug, bundle`)
      }
      options.profile = normalized
      continue
    }
    if (flagName === '--report') {
      const value = flagValue !== null ? flagValue : consumeFlagValue(argv, i, flagName)
      if (flagValue === null) {
        i += 1
      }
      options.report = value.trim()
      continue
    }
    if (flagName === '--renderer-dir') {
      const value = flagValue !== null ? flagValue : consumeFlagValue(argv, i, flagName)
      if (flagValue === null) {
        i += 1
      }
      options.rendererDir = value.trim()
      continue
    }
    if (flagName === '--observe-ms') {
      const value = flagValue !== null ? flagValue : consumeFlagValue(argv, i, flagName)
      if (flagValue === null) {
        i += 1
      }
      options.observeMs = parseBoundedInteger(value, '--observe-ms', 200, 120_000)
      continue
    }
    if (flagName === '--timeout-ms') {
      const value = flagValue !== null ? flagValue : consumeFlagValue(argv, i, flagName)
      if (flagValue === null) {
        i += 1
      }
      options.timeoutMs = parseBoundedInteger(value, '--timeout-ms', 1_000, 300_000)
      continue
    }

    throw new Error(`Unknown or unsupported argument: ${token}`)
  }

  if (!options.help && !options.listScenarios) {
    if (!getScenario(options.scenario)) {
      const available = listScenarios().map((item) => item.name).join(', ')
      throw new Error(`Unknown --scenario "${options.scenario}"; registered scenarios: ${available}`)
    }
    if (options.observeMs >= options.timeoutMs) {
      throw new Error(`--observe-ms (${options.observeMs}) must be smaller than --timeout-ms (${options.timeoutMs})`)
    }
  }

  return options
}

export function buildEmptyBackendProof(appDataV2Dir) {
  return {
    appDataV2Dir,
    v2DirExists: false,
    fileSession: {
      relativePath: 'v2/file-session.json',
      exists: false,
      validJson: false,
      bytes: 0,
      error: null,
    },
    recentFiles: {
      relativePath: 'v2/recent-files.json',
      exists: false,
      validJson: false,
      bytes: 0,
      error: null,
    },
    fileHistory: {
      relativePath: 'v2/file-history',
      exists: false,
      isDirectory: false,
      entryCount: 0,
      error: null,
    },
    entries: [],
    hasPersistedFiles: false,
    verified: false,
    invalidJsonArtifacts: [],
  }
}

function appendBoundedLog(buffer, chunk) {
  const combined = buffer + String(chunk)
  if (combined.length <= MAX_LOG_TAIL_CHARS) {
    return combined
  }
  return combined.slice(combined.length - MAX_LOG_TAIL_CHARS)
}

function writeReportIfRequested(reportPath, report) {
  if (!reportPath || reportPath.trim().length === 0) {
    return
  }
  const resolvedPath = path.resolve(reportPath)
  mkdirSync(path.dirname(resolvedPath), { recursive: true })
  writeFileSync(resolvedPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}

export function formatUsage() {
  return [
    'Usage: npm run test:desktop:smoke -- [options]',
    '',
    'Options:',
    `  --scenario <name>        Scenario to run (default: ${DEFAULT_SCENARIO})`,
    '  --binary <path>          Explicit path to compiled office-agentic binary or AppRun',
    '  --profile <mode>         Build profile: release | debug | bundle (default: release)',
    '  --report <path>          Write JSON report to file path in addition to stdout',
    '  --observe-ms <ms>        Startup observation window in ms (default: 8000)',
    '  --timeout-ms <ms>        Hard execution timeout in ms (default: 60000)',
    '  --renderer-dir <path>    Override renderer dist directory for debug profile',
    '  --headless               Force headless wrapper on Linux (dbus-run-session + xvfb-run)',
    '  --no-headless            Launch directly against existing desktop display',
    '  --keep-temp              Preserve isolated temp data directory after run',
    '  --list-scenarios         Print registered scenarios as JSON and exit 0',
    '  --help, -h               Show this help message',
  ].join('\n')
}

/**
 * Executes a registered desktop container smoke scenario and returns { exitCode, report }.
 */
export async function runDesktopSmoke(options, {
  repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
  platform = process.platform,
  arch = process.arch,
  commandExistsFn = undefined,
} = {}) {
  const startedAt = Date.now()
  const scenario = getScenario(options.scenario)
  if (!scenario) {
    throw new Error(`Unknown scenario: ${options.scenario}`)
  }

  const tauriConfig = loadTauriConfig(repoRoot)
  const commit = resolveGitCommit(repoRoot)
  const binaryPath = resolveBinaryPath({
    repoRoot,
    explicitBinary: options.binary,
    profile: options.profile,
    platform,
  })
  const launchSpec = buildLaunchSpec({
    platform,
    headless: options.headless,
    binaryPath,
    appArgs: scenario.appArgs,
  })
  const platformInfo = describePlatform(platform, arch, launchSpec.displayMode)

  const prereqArgs = {
    platform,
    headless: options.headless,
    binaryPath,
  }
  if (typeof commandExistsFn === 'function') {
    prereqArgs.commandExistsFn = commandExistsFn
  }
  const prerequisites = checkHostPrerequisites(prereqArgs)

  if (!prerequisites.ok) {
    const report = {
      schemaVersion: REPORT_SCHEMA_VERSION,
      ok: false,
      scenario: scenario.name,
      platform: platformInfo,
      commit,
      buildProfile: options.profile,
      binaryPath,
      cspContract: {
        source: 'src-tauri/tauri.conf.json',
        sha256: tauriConfig.cspSha256,
        enforcedVia: options.profile === 'debug' ? 'serve-prod-renderer' : 'embedded',
      },
      processTree: {
        rootPid: null,
        observedAt: new Date().toISOString(),
        processes: [],
        webviewProcesses: [],
        residualPidsAfterTeardown: [],
      },
      backendProof: buildEmptyBackendProof('<not-created>'),
      cspViolations: [],
      elapsedMs: Date.now() - startedAt,
      diagnostics: {
        exitCode: EXIT_CODES.MISSING_PREREQUISITE,
        signal: null,
        missingPrerequisites: prerequisites.missing,
        errors: prerequisites.diagnostics,
        stdoutTail: '',
        stderrTail: '',
      },
    }
    writeReportIfRequested(options.report, report)
    return { exitCode: EXIT_CODES.MISSING_PREREQUISITE, report }
  }

  const isolated = createIsolatedEnvironment({
    platform,
    identifier: tauriConfig.identifier,
  })

  let rendererServer = null
  let child = null
  let stdoutTail = ''
  let stderrTail = ''
  let combinedOutput = ''
  let processExitCode = null
  let processSignal = null
  let exitedPrematurely = false
  let processTreeSnapshot = {
    rootPid: null,
    observedAt: new Date().toISOString(),
    processes: [],
    webviewProcesses: [],
  }
  let teardown = {
    rootPid: null,
    sentTerm: false,
    escalatedKill: false,
    residualPids: [],
    errors: [],
  }
  const runtimeErrors = []
  let beforeLaunchResult = null

  try {
    if (scenario.beforeLaunch) {
      try {
        beforeLaunchResult = await scenario.beforeLaunch({
          repoRoot,
          binaryPath,
          isolated,
          options,
          platform,
        })
      } catch (error) {
        runtimeErrors.push(error instanceof Error ? error.message : String(error))
      }
    }

    if (options.profile === 'debug') {
      rendererServer = await startProdRendererServer({
        repoRoot,
        devUrl: tauriConfig.devUrl,
        expectedCsp: tauriConfig.csp,
        rendererDir: options.rendererDir,
        timeoutMs: Math.min(15_000, options.timeoutMs),
      })
    }

    child = spawn(launchSpec.command, launchSpec.args, {
      cwd: repoRoot,
      env: isolated.env,
      detached: platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    child.stdout.on('data', (chunk) => {
      const text = String(chunk)
      stdoutTail = appendBoundedLog(stdoutTail, text)
      combinedOutput += text
    })
    child.stderr.on('data', (chunk) => {
      const text = String(chunk)
      stderrTail = appendBoundedLog(stderrTail, text)
      combinedOutput += text
    })

    const exitPromise = new Promise((resolveExit) => {
      child.once('error', (error) => {
        runtimeErrors.push(`Failed to spawn desktop container: ${error.message}`)
        resolveExit({ code: null, signal: null, spawnError: true })
      })
      child.once('exit', (code, signal) => {
        resolveExit({ code, signal, spawnError: false })
      })
    })

    const observeDeadline = Date.now() + options.observeMs
    const hardDeadline = startedAt + options.timeoutMs
    let exitResult = null

    while (Date.now() < observeDeadline && Date.now() < hardDeadline) {
      const raceResult = await Promise.race([
        exitPromise.then((res) => ({ kind: 'exit', res })),
        delay(250).then(() => ({ kind: 'tick' })),
      ])

      if (raceResult.kind === 'exit') {
        exitResult = raceResult.res
        exitedPrematurely = true
        break
      }

      if (child.pid) {
        const snapshot = collectProcessTree(child.pid, { platform })
        if (snapshot.processes.length >= processTreeSnapshot.processes.length) {
          processTreeSnapshot = snapshot
        }
      }
    }

    if (Date.now() >= hardDeadline) {
      runtimeErrors.push(`Hard timeout of ${options.timeoutMs}ms reached while observing desktop container`)
    }

    if (exitResult) {
      processExitCode = exitResult.code
      processSignal = exitResult.signal
    } else if (child.pid) {
      const finalSample = collectProcessTree(child.pid, { platform })
      if (finalSample.processes.length > 0) {
        processTreeSnapshot = finalSample
      }
    }

    const trackedPids = processTreeSnapshot.processes.map((proc) => proc.pid)
    teardown = await terminateProcessTree(child, {
      platform,
      graceMs: 3_000,
      trackedPids,
    })

    if (!exitResult) {
      const settled = await Promise.race([
        exitPromise,
        delay(2_000).then(() => ({ code: child.exitCode, signal: child.signalCode, spawnError: false })),
      ])
      processExitCode = settled.code
      processSignal = settled.signal
    }

    const backendProof = collectBackendProof(isolated.appDataV2Dir)
    const cspViolations = extractCspViolations(combinedOutput)
    const evaluation = scenario.evaluate({
      exitedPrematurely,
      exitCode: processExitCode,
      signal: processSignal,
      processTree: processTreeSnapshot,
      backendProof,
      cspViolations,
      teardown,
      beforeLaunchResult,
      isolatedRootDir: isolated.rootDir,
    })

    const allErrors = [...runtimeErrors, ...teardown.errors, ...evaluation.failures]
    const ok = evaluation.ok && runtimeErrors.length === 0

    const report = {
      schemaVersion: REPORT_SCHEMA_VERSION,
      ok,
      scenario: scenario.name,
      platform: platformInfo,
      commit,
      buildProfile: options.profile,
      binaryPath,
      cspContract: {
        source: 'src-tauri/tauri.conf.json',
        sha256: tauriConfig.cspSha256,
        enforcedVia: options.profile === 'debug' ? 'serve-prod-renderer' : 'embedded',
      },
      processTree: {
        rootPid: processTreeSnapshot.rootPid,
        observedAt: processTreeSnapshot.observedAt,
        processes: processTreeSnapshot.processes,
        webviewProcesses: processTreeSnapshot.webviewProcesses,
        residualPidsAfterTeardown: teardown.residualPids,
      },
      backendProof,
      cspViolations,
      elapsedMs: Date.now() - startedAt,
      diagnostics: {
        exitCode: processExitCode,
        signal: processSignal,
        missingPrerequisites: [],
        errors: allErrors,
        stdoutTail,
        stderrTail,
      },
    }

    const schemaCheck = validateSmokeReport(report)
    if (!schemaCheck.valid) {
      throw new Error(`Internal report schema violation: ${schemaCheck.errors.join('; ')}`)
    }

    writeReportIfRequested(options.report, report)
    return {
      exitCode: ok ? EXIT_CODES.OK : EXIT_CODES.SCENARIO_FAILED,
      report,
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const trackedPids = processTreeSnapshot.processes.map((proc) => proc.pid)
      await terminateProcessTree(child, {
        platform,
        graceMs: 1_500,
        trackedPids,
      })
    }
    if (rendererServer) {
      await rendererServer.stop()
    }
    if (!options.keepTemp) {
      const cleanupResult = isolated.cleanup()
      if (!cleanupResult.removed && cleanupResult.error) {
        console.error(`[desktop-smoke] Failed to remove isolated temp directory ${isolated.rootDir}: ${cleanupResult.error}`)
      }
    }
  }
}

async function main() {
  let options
  try {
    options = parseSmokeArgs(process.argv.slice(2))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[desktop-smoke] Argument error: ${message}`)
    console.error(formatUsage())
    process.exit(EXIT_CODES.INVALID_ARGS)
  }

  if (options.help) {
    console.log(formatUsage())
    process.exit(EXIT_CODES.OK)
  }

  if (options.listScenarios) {
    console.log(JSON.stringify({ scenarios: listScenarios() }, null, 2))
    process.exit(EXIT_CODES.OK)
  }

  const { exitCode, report } = await runDesktopSmoke(options)
  console.log(JSON.stringify(report, null, 2))
  if (exitCode !== EXIT_CODES.OK && report.diagnostics.errors.length > 0) {
    for (const line of report.diagnostics.errors) {
      console.error(`[desktop-smoke] ${line}`)
    }
  }
  process.exit(exitCode)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[desktop-smoke] Unhandled error: ${message}`)
    process.exit(EXIT_CODES.SCENARIO_FAILED)
  })
}
