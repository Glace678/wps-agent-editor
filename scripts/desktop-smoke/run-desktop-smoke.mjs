import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import {
  buildLaunchSpec,
  buildUnverifiedPlatforms,
  checkHostPrerequisites,
  collectProcessTree,
  commandExists,
  createIsolatedEnvironment,
  describePlatform,
  EXIT_CODES,
  extractCspViolations,
  loadTauriConfig,
  PROOF_LEVELS,
  REPORT_SCHEMA_VERSION,
  resolveBinaryPath,
  resolveGitCommit,
  startProdRendererServer,
  terminateProcessTree,
  validateSmokeReport,
  verifyBackendParticipation,
} from './lib/container-driver.mjs'
import { verifyProductionSecurityConfig } from './lib/isolation.mjs'
import { createLinuxTauriHarness } from './lib/webdriver.mjs'
import { ALL_EXTERNAL_SCENARIOS } from './scenarios/index.mjs'

export const DEFAULT_SCENARIO = 'container-startup'
export const ALL_SCENARIOS_TOKEN = 'all'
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
  const scenarioName = typeof definition.name === 'string' ? definition.name : definition.id
  if (typeof scenarioName !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(scenarioName) || scenarioName === ALL_SCENARIOS_TOKEN) {
    throw new Error(`Invalid scenario name: ${String(scenarioName)}`)
  }
  if (typeof definition.description !== 'string' || definition.description.trim().length === 0) {
    throw new Error(`Scenario "${scenarioName}" must provide a non-empty description`)
  }
  const driver = typeof definition.driver === 'string' ? definition.driver : 'container-process'
  if (driver === 'container-process') {
    if (typeof definition.evaluate !== 'function') {
      throw new Error(`Scenario "${scenarioName}" must provide an evaluate(context) function`)
    }
  } else if (typeof definition.run !== 'function') {
    throw new Error(`Scenario "${scenarioName}" (driver=${driver}) must provide a run(...) function`)
  }

  SCENARIO_REGISTRY.set(scenarioName, {
    name: scenarioName,
    id: scenarioName,
    driver,
    prGroup: typeof definition.prGroup === 'string' ? definition.prGroup : null,
    riskPriority: typeof definition.riskPriority === 'number' ? definition.riskPriority : null,
    description: definition.description.trim(),
    appArgs: Array.isArray(definition.appArgs) ? [...definition.appArgs] : [],
    evaluate: typeof definition.evaluate === 'function' ? definition.evaluate : null,
    run: typeof definition.run === 'function' ? definition.run : null,
    pendingRealDeviceChecks: Array.isArray(definition.pendingRealDeviceChecks)
      ? [...definition.pendingRealDeviceChecks]
      : [],
  })
}

export function listScenarios() {
  return Array.from(SCENARIO_REGISTRY.values()).map((item) => ({
    name: item.name,
    id: item.id,
    driver: item.driver,
    prGroup: item.prGroup,
    riskPriority: item.riskPriority,
    description: item.description,
    pendingRealDeviceChecks: item.pendingRealDeviceChecks,
  }))
}

export function getScenario(name) {
  return SCENARIO_REGISTRY.get(name) ?? null
}

registerScenario({
  name: DEFAULT_SCENARIO,
  driver: 'container-process',
  prGroup: 'PR-0',
  riskPriority: 0,
  description: 'Launches the real Tauri v2 container in an isolated data directory, verifies process survival, real backend v2 persistence/IPC participation, zero CSP violations, and clean teardown.',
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
        + `(proofLevel=${context.backendProof.proofLevel}, v2DirExists=${context.backendProof.v2DirExists}, `
        + `hasPersistedFiles=${context.backendProof.hasPersistedFiles}, invalidJson=${JSON.stringify(context.backendProof.invalidJsonArtifacts)})`,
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

for (const externalScenario of ALL_EXTERNAL_SCENARIOS) {
  registerScenario({
    name: externalScenario.id,
    driver: externalScenario.driver,
    prGroup: externalScenario.prGroup,
    riskPriority: externalScenario.riskPriority,
    description: externalScenario.description,
    run: externalScenario.run,
    pendingRealDeviceChecks: externalScenario.pendingRealDeviceChecks,
  })
}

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
export function parseSmokeArgs(argv, { platform = process.platform } = {}) {
  const defaultHeadless = platform === 'linux'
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
    if (options.scenario !== ALL_SCENARIOS_TOKEN && !getScenario(options.scenario)) {
      const available = listScenarios().map((item) => item.name).join(', ')
      throw new Error(`Unknown --scenario "${options.scenario}"; registered scenarios: ${available}, ${ALL_SCENARIOS_TOKEN}`)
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
    v2DirMtimeMs: null,
    existedBeforeLaunch: null,
    fileSession: {
      relativePath: 'v2/file-session.json',
      exists: false,
      validJson: false,
      bytes: 0,
      mtimeMs: null,
      error: null,
    },
    recentFiles: {
      relativePath: 'v2/recent-files.json',
      exists: false,
      validJson: false,
      bytes: 0,
      mtimeMs: null,
      error: null,
    },
    fileHistory: {
      relativePath: 'v2/file-history',
      exists: false,
      isDirectory: false,
      entryCount: 0,
      mtimeMs: null,
      latestEntryMtimeMs: null,
      error: null,
    },
    entries: [],
    hasPersistedFiles: false,
    timestampAdvanced: false,
    ipcReceipt: null,
    proofLevel: PROOF_LEVELS.NONE,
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
    `  --scenario <name|all>    Scenario to run or "all" (default: ${DEFAULT_SCENARIO})`,
    '  --binary <path>          Explicit path to compiled office-agentic binary or AppRun',
    '  --profile <mode>         Build profile: release | debug | bundle (default: release)',
    '  --report <path>          Write JSON report to file path in addition to stdout',
    '  --observe-ms <ms>        Startup observation window in ms (default: 8000)',
    '  --timeout-ms <ms>        Hard execution timeout in ms (default: 60000)',
    '  --renderer-dir <path>    Override renderer dist directory for debug profile',
    '  --headless               Force headless wrapper on Linux (dbus-run-session + xvfb-run)',
    '  --no-headless            Launch directly against existing desktop display',
    '  --keep-temp              Preserve isolated temp data directory after run',
    '  --list-scenarios         Print all registered scenarios as JSON and exit 0',
    '  --help, -h               Show this help message',
  ].join('\n')
}

function checkScenarioPrerequisites({ scenario, platform, headless, binaryPath, commandExistsFn, webdriverHarness }) {
  const checkFn = typeof commandExistsFn === 'function' ? commandExistsFn : commandExists
  const base = checkHostPrerequisites({
    platform,
    headless,
    binaryPath,
    commandExistsFn: checkFn,
  })
  const missing = [...base.missing]
  const diagnostics = [...base.diagnostics]

  if (scenario.driver === 'webdriver' && !webdriverHarness) {
    if (!checkFn('tauri-driver', platform)) {
      missing.push('tauri-driver')
      diagnostics.push('Missing required WebDriver dependency: tauri-driver (install via cargo install tauri-driver).')
    }
  }

  return {
    ok: missing.length === 0,
    missing,
    diagnostics,
  }
}

function buildMissingPrereqReport({
  scenarioName,
  platformInfo,
  unverifiedPlatforms,
  commit,
  options,
  binaryPath,
  tauriConfig,
  prerequisites,
  pendingRealDeviceChecks,
  startedAt,
}) {
  const emptyProof = buildEmptyBackendProof('<not-created>')
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    ok: false,
    scenario: scenarioName,
    platform: platformInfo,
    unverified_platforms: unverifiedPlatforms,
    pendingRealDeviceChecks,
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
    backendProof: emptyProof,
    backend_proof: emptyProof,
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
}

async function runRuntimeSmokeScenario(scenario, options, ctx) {
  const {
    repoRoot,
    platform,
    platformInfo,
    unverifiedPlatforms,
    commit,
    binaryPath,
    tauriConfig,
    startedAt,
  } = ctx

  const isolated = createIsolatedEnvironment({
    platform,
    identifier: tauriConfig.identifier,
  })
  const existedBeforeLaunch = existsSync(isolated.appDataV2Dir)
  const launchStartedAtMs = Date.now()
  let stdoutTail = ''
  let stderrTail = ''
  let outcome = null
  const errors = []

  try {
    outcome = await scenario.run({
      repoRoot,
      binaryPath,
      platform,
      headless: options.headless,
      env: isolated.env,
      timeoutMs: options.timeoutMs,
    })
    if (outcome?.containerRuntimeSmoke?.stdout) {
      stdoutTail = appendBoundedLog(stdoutTail, outcome.containerRuntimeSmoke.stdout)
    }
    if (outcome?.containerRuntimeSmoke?.stderr) {
      stderrTail = appendBoundedLog(stderrTail, outcome.containerRuntimeSmoke.stderr)
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  }

  try {
    const runtimeVerified = Boolean(
      outcome
      && outcome.ok === true
      && outcome.containerRuntimeSmoke
      && outcome.containerRuntimeSmoke.dragDropSingleFileGrant === true,
    )
    const backendProof = verifyBackendParticipation(isolated.appDataV2Dir, {
      baselineTimestampMs: launchStartedAtMs,
      existedBeforeLaunch,
      ipcReceipt: runtimeVerified
        ? {
            verified: true,
            source: 'runtime-smoke',
            detail: `dragDropSingleFileGrant=true (version=${outcome.containerRuntimeSmoke.packageVersion})`,
          }
        : null,
    })
    const cspViolations = extractCspViolations(`${stdoutTail}\n${stderrTail}`)
    if (cspViolations.length > 0) {
      errors.push(`Detected ${cspViolations.length} production CSP violation(s)`)
    }
    if (!backendProof.verified && errors.length === 0) {
      errors.push(`Backend participation proof failed (proofLevel=${backendProof.proofLevel})`)
    }
    const ok = errors.length === 0 && backendProof.verified

    const report = {
      schemaVersion: REPORT_SCHEMA_VERSION,
      ok,
      scenario: scenario.name,
      platform: platformInfo,
      unverified_platforms: unverifiedPlatforms,
      pendingRealDeviceChecks: scenario.pendingRealDeviceChecks,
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
      backendProof,
      backend_proof: backendProof,
      cspViolations,
      scenarioOutcome: outcome,
      elapsedMs: Date.now() - startedAt,
      diagnostics: {
        exitCode: outcome?.containerRuntimeSmoke?.exitCode ?? (ok ? 0 : 1),
        signal: null,
        missingPrerequisites: [],
        errors,
        stdoutTail,
        stderrTail,
      },
    }

    const schemaCheck = validateSmokeReport(report)
    if (!schemaCheck.valid) {
      throw new Error(`Internal report schema violation: ${schemaCheck.errors.join('; ')}`)
    }
    return {
      exitCode: ok ? EXIT_CODES.OK : EXIT_CODES.SCENARIO_FAILED,
      report,
    }
  } finally {
    if (!options.keepTemp) {
      const cleanupResult = isolated.cleanup()
      if (!cleanupResult.removed && cleanupResult.error) {
        console.error(`[desktop-smoke] Failed to remove isolated temp directory ${isolated.rootDir}: ${cleanupResult.error}`)
      }
    }
  }
}

async function runWebDriverScenario(scenario, options, ctx) {
  const {
    repoRoot,
    platformInfo,
    unverifiedPlatforms,
    commit,
    binaryPath,
    tauriConfig,
    startedAt,
    webdriverHarness,
  } = ctx

  const harness = webdriverHarness ?? createLinuxTauriHarness({ binaryPath })
  const errors = []
  let outcome = null

  try {
    outcome = await scenario.run(harness, {
      repoRoot,
      keepTempDir: options.keepTemp === true,
      timeoutMs: options.timeoutMs,
    })
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  }

  const passed = errors.length === 0 && Boolean(outcome && outcome.status === 'passed')
  const backendProof = verifyBackendParticipation('<webdriver-isolated-v2>', {
    ipcReceipt: passed
      ? {
          verified: true,
          source: harness.kind || 'webdriver',
          detail: `scenario=${scenario.name} passed with ${Array.isArray(outcome?.assertions) ? outcome.assertions.length : 0} assertions`,
        }
      : null,
  })
  const ok = passed && backendProof.verified

  const report = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    ok,
    scenario: scenario.name,
    platform: platformInfo,
    unverified_platforms: unverifiedPlatforms,
    pendingRealDeviceChecks: scenario.pendingRealDeviceChecks,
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
    backendProof,
    backend_proof: backendProof,
    cspViolations: [],
    scenarioOutcome: outcome,
    elapsedMs: Date.now() - startedAt,
    diagnostics: {
      exitCode: ok ? 0 : 1,
      signal: null,
      missingPrerequisites: [],
      errors,
      stdoutTail: '',
      stderrTail: '',
    },
  }

  const schemaCheck = validateSmokeReport(report)
  if (!schemaCheck.valid) {
    throw new Error(`Internal report schema violation: ${schemaCheck.errors.join('; ')}`)
  }
  return {
    exitCode: ok ? EXIT_CODES.OK : EXIT_CODES.SCENARIO_FAILED,
    report,
  }
}

/**
 * Executes a registered desktop container smoke scenario (or "all") and returns { exitCode, report }.
 */
export async function runDesktopSmoke(options, {
  repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
  platform = process.platform,
  arch = process.arch,
  commandExistsFn = undefined,
  webdriverHarness = null,
} = {}) {
  const startedAt = Date.now()

  verifyProductionSecurityConfig(repoRoot)
  const tauriConfig = loadTauriConfig(repoRoot)
  const commit = resolveGitCommit(repoRoot)
  const binaryPath = resolveBinaryPath({
    repoRoot,
    explicitBinary: options.binary,
    profile: options.profile,
    platform,
  })
  const unverifiedPlatforms = buildUnverifiedPlatforms(platform)

  if (options.scenario === ALL_SCENARIOS_TOKEN) {
    const scenariosToRun = Array.from(SCENARIO_REGISTRY.values())
    const results = []
    let worstExitCode = EXIT_CODES.OK
    const aggregatedErrors = []
    const allPending = []

    for (const item of scenariosToRun) {
      const subOptions = { ...options, scenario: item.name, report: '' }
      const subRun = await runDesktopSmoke(subOptions, {
        repoRoot,
        platform,
        arch,
        commandExistsFn,
        webdriverHarness,
      })
      results.push(subRun.report)
      if (subRun.exitCode !== EXIT_CODES.OK) {
        if (worstExitCode === EXIT_CODES.OK || subRun.exitCode === EXIT_CODES.MISSING_PREREQUISITE) {
          worstExitCode = subRun.exitCode
        }
        aggregatedErrors.push(`${item.name}: exitCode=${subRun.exitCode}`)
      }
      for (const pending of item.pendingRealDeviceChecks) {
        allPending.push({ scenarioId: item.name, ...pending })
      }
    }

    const launchSpec = buildLaunchSpec({ platform, headless: options.headless, binaryPath, appArgs: [] })
    const platformInfo = describePlatform(platform, arch, launchSpec.displayMode)
    const allPassed = results.length > 0 && results.every((entry) => entry.ok === true)
    const anyIpcVerified = results.some((entry) => entry.backendProof?.proofLevel === PROOF_LEVELS.IPC_VERIFIED)
    let aggregateProofLevel = PROOF_LEVELS.NONE
    if (allPassed) {
      aggregateProofLevel = anyIpcVerified ? PROOF_LEVELS.IPC_VERIFIED : PROOF_LEVELS.STARTUP_ONLY
    }
    const aggregateProof = {
      ...buildEmptyBackendProof('<multi-scenario>'),
      proofLevel: aggregateProofLevel,
      verified: allPassed,
    }

    const aggregateReport = {
      schemaVersion: REPORT_SCHEMA_VERSION,
      ok: allPassed,
      scenario: ALL_SCENARIOS_TOKEN,
      platform: platformInfo,
      unverified_platforms: unverifiedPlatforms,
      pendingRealDeviceChecks: allPending,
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
      backendProof: aggregateProof,
      backend_proof: aggregateProof,
      cspViolations: results.flatMap((entry) => entry.cspViolations ?? []),
      totalScenarios: results.length,
      passedScenarios: results.filter((entry) => entry.ok === true).length,
      failedScenarios: results.filter((entry) => entry.ok !== true).length,
      results,
      elapsedMs: Date.now() - startedAt,
      diagnostics: {
        exitCode: worstExitCode,
        signal: null,
        missingPrerequisites: Array.from(
          new Set(results.flatMap((entry) => entry.diagnostics?.missingPrerequisites ?? [])),
        ),
        errors: aggregatedErrors,
        stdoutTail: '',
        stderrTail: '',
      },
    }

    const schemaCheck = validateSmokeReport(aggregateReport)
    if (!schemaCheck.valid) {
      throw new Error(`Internal report schema violation: ${schemaCheck.errors.join('; ')}`)
    }
    writeReportIfRequested(options.report, aggregateReport)
    return {
      exitCode: allPassed ? EXIT_CODES.OK : worstExitCode,
      report: aggregateReport,
    }
  }

  const scenario = getScenario(options.scenario)
  if (!scenario) {
    throw new Error(`Unknown scenario: ${options.scenario}`)
  }

  const launchSpec = buildLaunchSpec({
    platform,
    headless: options.headless,
    binaryPath,
    appArgs: scenario.appArgs,
  })
  const platformInfo = describePlatform(platform, arch, launchSpec.displayMode)

  const prerequisites = checkScenarioPrerequisites({
    scenario,
    platform,
    headless: options.headless,
    binaryPath,
    commandExistsFn,
    webdriverHarness,
  })

  if (!prerequisites.ok) {
    const report = buildMissingPrereqReport({
      scenarioName: scenario.name,
      platformInfo,
      unverifiedPlatforms,
      commit,
      options,
      binaryPath,
      tauriConfig,
      prerequisites,
      pendingRealDeviceChecks: scenario.pendingRealDeviceChecks,
      startedAt,
    })
    writeReportIfRequested(options.report, report)
    return { exitCode: EXIT_CODES.MISSING_PREREQUISITE, report }
  }

  if (scenario.driver === 'runtime-smoke') {
    const outcome = await runRuntimeSmokeScenario(scenario, options, {
      repoRoot,
      platform,
      platformInfo,
      unverifiedPlatforms,
      commit,
      binaryPath,
      tauriConfig,
      startedAt,
    })
    writeReportIfRequested(options.report, outcome.report)
    return outcome
  }

  if (scenario.driver === 'webdriver') {
    const outcome = await runWebDriverScenario(scenario, options, {
      repoRoot,
      platform,
      platformInfo,
      unverifiedPlatforms,
      commit,
      binaryPath,
      tauriConfig,
      startedAt,
      webdriverHarness,
    })
    writeReportIfRequested(options.report, outcome.report)
    return outcome
  }

  const isolated = createIsolatedEnvironment({
    platform,
    identifier: tauriConfig.identifier,
  })
  const existedBeforeLaunch = existsSync(isolated.appDataV2Dir)
  const launchStartedAtMs = Date.now()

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

  try {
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

    const backendProof = verifyBackendParticipation(isolated.appDataV2Dir, {
      baselineTimestampMs: launchStartedAtMs,
      existedBeforeLaunch,
    })
    const cspViolations = extractCspViolations(combinedOutput)
    const evaluation = scenario.evaluate({
      exitedPrematurely,
      exitCode: processExitCode,
      signal: processSignal,
      processTree: processTreeSnapshot,
      backendProof,
      cspViolations,
      teardown,
    })

    const allErrors = [...runtimeErrors, ...teardown.errors, ...evaluation.failures]
    const ok = evaluation.ok && runtimeErrors.length === 0

    const report = {
      schemaVersion: REPORT_SCHEMA_VERSION,
      ok,
      scenario: scenario.name,
      platform: platformInfo,
      unverified_platforms: unverifiedPlatforms,
      pendingRealDeviceChecks: scenario.pendingRealDeviceChecks,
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
      backend_proof: backendProof,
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
