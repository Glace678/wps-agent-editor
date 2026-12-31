import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import {
  bootstrapWarmCorpusGrants,
  createWebDriverSession,
  loadTauriPerfConfig,
  probeColdBootReadiness,
  resolveRendererServerConfig,
  runWarmFixtureRoundtrip,
  startDebugRendererServer,
} from './lib/container-session.mjs'
import { generateDesktopPerfFixtures } from './lib/fixtures.mjs'
import { createProcessTreeMonitor } from './lib/process-tree.mjs'
import {
  collectWithNoiseRetry,
  computeRobustStats,
  DEFAULT_SAMPLE_COUNT,
  evaluateMetricRegression,
  formatRegressionFailureReport,
  MIN_SAMPLE_COUNT,
  NOISY_RUN_EXTRA_SAMPLES,
  VALID_BUILD_PROFILES,
  validateBaselineKeyMatch,
} from './lib/regression-stats.mjs'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..', '..')
const baselinesDir = path.join(scriptDir, 'baselines')

const VALID_MODES = Object.freeze(['all', 'cold', 'warm', 'fixtures-only', 'check-report'])
const DEFAULT_WARMUP_COUNT = 1
const DEFAULT_BOOT_TIMEOUT_MS = 25_000
const WARM_FIXTURE_KEYS = Object.freeze(['txt', 'docx', 'xlsx'])
const APP_PROCESS_NAME = 'office-agentic'

export const REQUIRED_METRIC_KEYS = Object.freeze([
  'coldBoot.firstIndexHtmlMs',
  'coldBoot.firstWebKitWebProcessMs',
  'coldBoot.firstInteractiveMs',
  'coldBoot.peakVmHwmMiB',
  'warmOpenSave.warmOpenMs',
  'warmOpenSave.warmSaveMs',
  'warmOpenSave.open2MiBTextVmHwmMiB',
])

export function resolvePlatformDescriptor(platformOverride, nodePlatform = process.platform, nodeArch = process.arch) {
  if (platformOverride) {
    if (platformOverride === 'linux-x86_64-xvfb') {
      return { platformKey: 'linux-x86_64-xvfb', platform: 'linux', arch: 'x86_64' }
    }
    if (platformOverride === 'windows-x86_64-webview2') {
      return { platformKey: 'windows-x86_64-webview2', platform: 'win32', arch: 'x64' }
    }
    if (platformOverride === 'macos-aarch64-wkwebview') {
      return { platformKey: 'macos-aarch64-wkwebview', platform: 'darwin', arch: 'arm64' }
    }
    throw new Error(
      `Unknown platform key "${platformOverride}". Expected linux-x86_64-xvfb, windows-x86_64-webview2, or macos-aarch64-wkwebview`,
    )
  }
  if (nodePlatform === 'linux' && nodeArch === 'x64') {
    return { platformKey: 'linux-x86_64-xvfb', platform: 'linux', arch: 'x86_64' }
  }
  if (nodePlatform === 'win32' && nodeArch === 'x64') {
    return { platformKey: 'windows-x86_64-webview2', platform: 'win32', arch: 'x64' }
  }
  if (nodePlatform === 'darwin' && nodeArch === 'arm64') {
    return { platformKey: 'macos-aarch64-wkwebview', platform: 'darwin', arch: 'arm64' }
  }
  return {
    platformKey: `${nodePlatform}-${nodeArch}`,
    platform: nodePlatform,
    arch: nodeArch,
  }
}

export function parseCliArgs(argv) {
  const options = {
    mode: 'all',
    buildProfile: 'debug',
    platformKey: null,
    binaryPath: null,
    samples: DEFAULT_SAMPLE_COUNT,
    warmup: DEFAULT_WARMUP_COUNT,
    fixturesDir: path.join(os.tmpdir(), 'wae-desktop-perf-fixtures'),
    rendererDir: '',
    baselinePath: null,
    reportPath: null,
    bootTimeoutMs: DEFAULT_BOOT_TIMEOUT_MS,
    headless: process.platform === 'linux',
    strictBaseline: false,
    allowUnverifiedBaseline: false,
    help: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = argv[index + 1]
    if (arg === '--mode' && next) {
      options.mode = next
      index += 1
    } else if (arg === '--profile' && next) {
      options.buildProfile = next
      index += 1
    } else if (arg === '--platform' && next) {
      options.platformKey = next
      index += 1
    } else if (arg === '--binary' && next) {
      options.binaryPath = path.resolve(next)
      index += 1
    } else if (arg === '--samples' && next) {
      options.samples = Number.parseInt(next, 10)
      index += 1
    } else if (arg === '--warmup' && next) {
      options.warmup = Number.parseInt(next, 10)
      index += 1
    } else if (arg === '--fixtures-dir' && next) {
      options.fixturesDir = path.resolve(next)
      index += 1
    } else if (arg === '--renderer-dir' && next) {
      options.rendererDir = path.resolve(next)
      index += 1
    } else if (arg === '--baseline' && next) {
      options.baselinePath = path.resolve(next)
      index += 1
    } else if (arg === '--report' && next) {
      options.reportPath = path.resolve(next)
      index += 1
    } else if (arg === '--boot-timeout-ms' && next) {
      options.bootTimeoutMs = Number.parseInt(next, 10)
      index += 1
    } else if (arg === '--headless') {
      options.headless = true
    } else if (arg === '--no-headless') {
      options.headless = false
    } else if (arg === '--strict-baseline') {
      options.strictBaseline = true
    } else if (arg === '--allow-unverified-baseline') {
      options.allowUnverifiedBaseline = true
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else {
      throw new Error(`Unknown or incomplete CLI argument: ${arg}`)
    }
  }

  if (!VALID_MODES.includes(options.mode)) {
    throw new Error(`--mode must be one of ${VALID_MODES.join(', ')} (received ${options.mode})`)
  }
  if (!VALID_BUILD_PROFILES.includes(options.buildProfile)) {
    throw new Error(`--profile must be one of ${VALID_BUILD_PROFILES.join(', ')} (received ${options.buildProfile})`)
  }
  if (!Number.isInteger(options.samples) || options.samples < MIN_SAMPLE_COUNT) {
    throw new Error(`--samples must be an integer >= ${MIN_SAMPLE_COUNT} (received ${String(options.samples)})`)
  }
  if (!Number.isInteger(options.warmup) || options.warmup < 1) {
    throw new Error(`--warmup must be an integer >= 1 (received ${String(options.warmup)})`)
  }
  if (!Number.isInteger(options.bootTimeoutMs) || options.bootTimeoutMs < 1_000) {
    throw new Error(`--boot-timeout-ms must be an integer >= 1000 (received ${String(options.bootTimeoutMs)})`)
  }

  return options
}

export function createIsolatedUserEnv(baseEnv, sandboxRoot, platform = process.platform) {
  const xdgConfig = path.join(sandboxRoot, 'xdg-config')
  const xdgData = path.join(sandboxRoot, 'xdg-data')
  const xdgCache = path.join(sandboxRoot, 'xdg-cache')
  const xdgState = path.join(sandboxRoot, 'xdg-state')
  const homeDir = path.join(sandboxRoot, 'user-root')

  for (const dir of [xdgConfig, xdgData, xdgCache, xdgState, homeDir]) {
    mkdirSync(dir, { recursive: true })
  }

  const env = {
    ...baseEnv,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    XDG_STATE_HOME: xdgState,
  }
  if (platform === 'win32') {
    env.APPDATA = xdgConfig
    env.LOCALAPPDATA = xdgData
    env.USERPROFILE = homeDir
  } else {
    env.HOME = homeDir
    env.NO_AT_BRIDGE = '1'
    env.WEBKIT_DISABLE_COMPOSITING_MODE = '1'
  }
  return env
}

function resolveDefaultBinaryPath(buildProfile, platform = process.platform) {
  const executableName = platform === 'win32' ? 'office-agentic.exe' : 'office-agentic'
  return path.join(repoRoot, 'src-tauri', 'target', buildProfile, executableName)
}

function resolveAppDataV2Dir(sandboxRoot, identifier, platform = process.platform) {
  if (platform === 'win32') {
    return path.join(sandboxRoot, 'xdg-config', identifier, 'v2')
  }
  if (platform === 'darwin') {
    return path.join(sandboxRoot, 'user-root', 'Library', 'Application Support', identifier, 'v2')
  }
  return path.join(sandboxRoot, 'xdg-data', identifier, 'v2')
}

function summarizeSampleSeries(seriesMap) {
  const summary = {}
  for (const [key, values] of Object.entries(seriesMap)) {
    if (Array.isArray(values) && values.length >= MIN_SAMPLE_COUNT) {
      const stats = computeRobustStats(values)
      summary[key] = {
        count: stats.count,
        median: stats.median,
        trimmedMean: stats.trimmedMean,
        mad: stats.mad,
        q1: stats.q1,
        q3: stats.q3,
        iqr: stats.iqr,
        min: stats.min,
        max: stats.max,
        noisyRun: stats.noisyRun,
      }
    }
  }
  return summary
}

async function runSingleColdBootSample({
  binaryPath,
  bootTimeoutMs,
  headless,
  identifier,
  webdriverBaseUrl = null,
}) {
  const sandboxRoot = mkdtempSync(path.join(os.tmpdir(), 'wae-perf-cold-'))
  let session = null
  let monitor = null
  try {
    const env = createIsolatedUserEnv(process.env, sandboxRoot)
    const startTimeMs = performance.now()
    session = await createWebDriverSession({
      binaryPath,
      appArgs: [],
      env,
      headless,
      startupTimeoutMs: bootTimeoutMs,
      webdriverBaseUrl,
      repoRoot,
    })

    if (session.driverProcess && session.driverProcess.pid) {
      monitor = createProcessTreeMonitor(session.driverProcess.pid, {
        startTimeMs,
        pollIntervalMs: 25,
        appProcessName: APP_PROCESS_NAME,
      })
      monitor.start()
    }

    const readiness = await probeColdBootReadiness(session, {
      startTimeMs,
      timeoutMs: bootTimeoutMs,
    })

    const memoryResult = monitor
      ? monitor.stop()
      : {
          peakVmRssMiB: 0,
          peakVmHwmMiB: 0,
          firstWebKitWebProcessMs: null,
          processBreakdown: [],
        }

    const trackedPids = memoryResult.processBreakdown.map((proc) => proc.pid)
    const teardown = await session.close(trackedPids)
    session = null
    if (teardown.residualPids.length > 0) {
      throw new Error(
        `Cold-boot sample left residual orphan process(es): ${teardown.residualPids.join(', ')}`,
      )
    }

    const appDataV2Dir = resolveAppDataV2Dir(sandboxRoot, identifier)
    const v2Stats = statSync(appDataV2Dir, { throwIfNoEntry: false })
    const firstWebKitWebProcessMs = memoryResult.firstWebKitWebProcessMs ?? readiness.firstIndexHtmlMs

    return {
      firstWebKitWebProcessMs,
      firstIndexHtmlMs: readiness.firstIndexHtmlMs,
      firstInteractiveMs: readiness.firstInteractiveMs,
      peakVmRssMiB: memoryResult.peakVmRssMiB,
      peakVmHwmMiB: memoryResult.peakVmHwmMiB,
      processBreakdown: memoryResult.processBreakdown,
      backendProof: {
        ...readiness.backendProof,
        appDataV2DirExists: Boolean(v2Stats && v2Stats.isDirectory()),
      },
      teardown,
    }
  } finally {
    if (monitor) {
      monitor.stop()
    }
    if (session) {
      await session.close()
    }
    rmSync(sandboxRoot, { recursive: true, force: true })
  }
}

async function runWarmOpenSaveSuite({
  binaryPath,
  bootTimeoutMs,
  headless,
  warmupCount,
  sampleCount,
  identifier,
  webdriverBaseUrl = null,
}) {
  const warmSandboxRoot = mkdtempSync(path.join(os.tmpdir(), 'wae-perf-warm-'))
  const sharedEnv = createIsolatedUserEnv(process.env, warmSandboxRoot)
  const corpusDirName = 'perf-corpus'
  const corpusDir = path.join(warmSandboxRoot, 'user-root', corpusDirName)
  const corpusManifest = generateDesktopPerfFixtures(corpusDir)

  let session = null
  let monitor = null
  try {
    const startTimeMs = performance.now()
    session = await createWebDriverSession({
      binaryPath,
      appArgs: [],
      env: sharedEnv,
      headless,
      startupTimeoutMs: bootTimeoutMs,
      webdriverBaseUrl,
      repoRoot,
    })

    if (session.driverProcess && session.driverProcess.pid) {
      monitor = createProcessTreeMonitor(session.driverProcess.pid, {
        startTimeMs,
        pollIntervalMs: 25,
        appProcessName: APP_PROCESS_NAME,
      })
      monitor.start()
    }

    await probeColdBootReadiness(session, {
      startTimeMs,
      timeoutMs: bootTimeoutMs,
    })

    const grants = await bootstrapWarmCorpusGrants(session, { corpusDirName })
    const fixtureEntries = {}
    for (const fixtureKey of WARM_FIXTURE_KEYS) {
      const fileName = corpusManifest.files[fixtureKey].fileName
      const entry = grants.files[fileName]
      if (!entry) {
        throw new Error(`Rust IPC files_list did not expose fixture "${fileName}" under ${corpusDir}`)
      }
      fixtureEntries[fixtureKey] = entry
    }

    const executeWarmIteration = async (iterationIndex) => {
      const perFormat = {}
      for (const fixtureKey of WARM_FIXTURE_KEYS) {
        perFormat[fixtureKey] = await runWarmFixtureRoundtrip(session, {
          fixtureKey,
          entry: fixtureEntries[fixtureKey],
          iterationIndex,
        })
      }
      const memorySnapshot = monitor
        ? monitor.stop()
        : {
            peakVmRssMiB: 0,
            peakVmHwmMiB: 0,
            processBreakdown: [],
          }
      if (monitor) {
        monitor.start()
      }
      return {
        warmOpenMs: perFormat.txt.warmOpenMs,
        warmSaveMs: perFormat.txt.warmSaveMs,
        open2MiBTextVmRssMiB: memorySnapshot.peakVmRssMiB,
        open2MiBTextVmHwmMiB: memorySnapshot.peakVmHwmMiB,
        processBreakdown: memorySnapshot.processBreakdown,
        byFormat: perFormat,
      }
    }

    for (let warmupIdx = 0; warmupIdx < warmupCount; warmupIdx += 1) {
      await executeWarmIteration(-(warmupIdx + 1))
    }

    const warmCollection = await collectWithNoiseRetry(
      (sampleIndex) => executeWarmIteration(sampleIndex),
      {
        targetSamples: sampleCount,
        extraSamplesOnNoise: NOISY_RUN_EXTRA_SAMPLES,
        extractValues: (records) => records.map((item) => item.warmOpenMs),
      },
    )

    const finalMemory = monitor
      ? monitor.stop()
      : {
          peakVmRssMiB: 0,
          peakVmHwmMiB: 0,
          processBreakdown: [],
        }
    monitor = null

    const trackedPids = finalMemory.processBreakdown.map((proc) => proc.pid)
    const teardown = await session.close(trackedPids)
    session = null
    if (teardown.residualPids.length > 0) {
      throw new Error(
        `Warm open/save session left residual orphan process(es): ${teardown.residualPids.join(', ')}`,
      )
    }

    const appDataV2Dir = resolveAppDataV2Dir(warmSandboxRoot, identifier)
    const recentFilesPath = path.join(appDataV2Dir, 'recent-files.json')
    const recentStats = statSync(recentFilesPath, { throwIfNoEntry: false })

    const samples = {
      warmOpenMs: warmCollection.records.map((item) => item.warmOpenMs),
      warmSaveMs: warmCollection.records.map((item) => item.warmSaveMs),
      open2MiBTextVmRssMiB: warmCollection.records.map((item) => item.open2MiBTextVmRssMiB),
      open2MiBTextVmHwmMiB: warmCollection.records.map((item) => item.open2MiBTextVmHwmMiB),
    }

    const byFormat = {}
    for (const fixtureKey of WARM_FIXTURE_KEYS) {
      const formatSamples = {
        warmOpenMs: warmCollection.records.map((item) => item.byFormat[fixtureKey].warmOpenMs),
        warmSaveMs: warmCollection.records.map((item) => item.byFormat[fixtureKey].warmSaveMs),
      }
      byFormat[fixtureKey] = {
        fileName: corpusManifest.files[fixtureKey].fileName,
        samples: formatSamples,
        summary: summarizeSampleSeries(formatSamples),
        backendProofs: warmCollection.records.map((item) => item.byFormat[fixtureKey].backendProof),
      }
    }

    return {
      persistentSession: true,
      discardedWarmups: warmupCount,
      sampleCount: warmCollection.records.length,
      noisyRun: warmCollection.noisyRun,
      initialNoisyRun: warmCollection.initialNoisyRun,
      extraSamplesAdded: warmCollection.extraSamplesAdded,
      samples,
      summary: summarizeSampleSeries(samples),
      byFormat,
      backendProof: {
        recentFilesExists: Boolean(recentStats && recentStats.isFile()),
        allSavesVerifiedDiskHashChange: warmCollection.records.every((record) => (
          WARM_FIXTURE_KEYS.every((key) => record.byFormat[key].backendProof.hashChanged === true)
        )),
      },
      teardown,
      peakProcessBreakdown: selectPeakProcessBreakdown(warmCollection.records, 'open2MiBTextVmHwmMiB'),
    }
  } finally {
    if (monitor) {
      monitor.stop()
    }
    if (session) {
      await session.close()
    }
    rmSync(warmSandboxRoot, { recursive: true, force: true })
  }
}

export function evaluateMeasurementReport(report, baseline, expectedDescriptor, options = {}) {
  const strictBaseline = options.strictBaseline === true
  const profileBaseline = validateBaselineKeyMatch(baseline, expectedDescriptor)
  const metricConfigs = profileBaseline.metrics ?? {}
  const evaluations = []
  const missingBaselineMetrics = []
  const warnings = []

  const mappings = [
    {
      baselineKey: 'coldBoot.firstIndexHtmlMs',
      metricKind: 'time',
      samples: report.coldBoot?.samples?.firstIndexHtmlMs,
      processBreakdown: report.coldBoot?.peakProcessBreakdown ?? [],
    },
    {
      baselineKey: 'coldBoot.firstWebKitWebProcessMs',
      metricKind: 'time',
      samples: report.coldBoot?.samples?.firstWebKitWebProcessMs,
      processBreakdown: report.coldBoot?.peakProcessBreakdown ?? [],
    },
    {
      baselineKey: 'coldBoot.firstInteractiveMs',
      metricKind: 'time',
      samples: report.coldBoot?.samples?.firstInteractiveMs,
      processBreakdown: report.coldBoot?.peakProcessBreakdown ?? [],
    },
    {
      baselineKey: 'coldBoot.peakVmHwmMiB',
      metricKind: 'memory',
      samples: report.coldBoot?.samples?.peakVmHwmMiB,
      processBreakdown: report.coldBoot?.peakProcessBreakdown ?? [],
    },
    {
      baselineKey: 'warmOpenSave.warmOpenMs',
      metricKind: 'time',
      samples: report.warmOpenSave?.samples?.warmOpenMs,
      processBreakdown: report.warmOpenSave?.peakProcessBreakdown ?? [],
    },
    {
      baselineKey: 'warmOpenSave.warmSaveMs',
      metricKind: 'time',
      samples: report.warmOpenSave?.samples?.warmSaveMs,
      processBreakdown: report.warmOpenSave?.peakProcessBreakdown ?? [],
    },
    {
      baselineKey: 'warmOpenSave.open2MiBTextVmHwmMiB',
      metricKind: 'memory',
      samples: report.warmOpenSave?.samples?.open2MiBTextVmHwmMiB,
      processBreakdown: report.warmOpenSave?.peakProcessBreakdown ?? [],
    },
  ]

  for (const mapping of mappings) {
    const hasSamples = Array.isArray(mapping.samples) && mapping.samples.length > 0
    const baselineMetric = metricConfigs[mapping.baselineKey]
    const hasVerifiedBaseline = Boolean(
      baselineMetric
      && baselineMetric.status !== 'unverified'
      && typeof baselineMetric.median === 'number'
      && Number.isFinite(baselineMetric.median),
    )

    if (hasSamples && !hasVerifiedBaseline) {
      const reason = baselineMetric ? 'unverified_baseline' : 'missing_baseline'
      const observedStats = mapping.samples.length >= MIN_SAMPLE_COUNT
        ? computeRobustStats(mapping.samples)
        : null
      const entry = {
        metricName: mapping.baselineKey,
        reason,
        sampleCount: mapping.samples.length,
        observedMedian: observedStats ? observedStats.median : null,
        observedTrimmedMean: observedStats ? observedStats.trimmedMean : null,
      }
      missingBaselineMetrics.push(entry)
      warnings.push(
        `Metric "${mapping.baselineKey}" has ${mapping.samples.length} measured sample(s) but baseline entry is ${reason}; refusing to silently skip.`,
      )
      continue
    }

    if (!hasSamples) {
      if (hasVerifiedBaseline) {
        warnings.push(
          `Baseline metric "${mapping.baselineKey}" was not present in the measurement report samples.`,
        )
      }
      continue
    }

    const evaluation = evaluateMetricRegression({
      metricName: mapping.baselineKey,
      metricKind: baselineMetric.kind ?? mapping.metricKind,
      samples: mapping.samples,
      baselineMedian: baselineMetric.median,
      tolerance: baselineMetric.tolerance,
      processBreakdown: mapping.processBreakdown,
    })
    evaluations.push(evaluation)
  }

  const regressed = evaluations.filter((item) => item.regressed)
  const failedStrictBaseline = strictBaseline && missingBaselineMetrics.length > 0
  const passed = regressed.length === 0 && !failedStrictBaseline

  let failureReport = formatRegressionFailureReport(evaluations)
  if (failedStrictBaseline) {
    const missingLines = missingBaselineMetrics.map(
      (item) => `- ${item.metricName}: ${item.reason} (samples=${item.sampleCount}, observedMedian=${String(item.observedMedian)})`,
    )
    failureReport = `${failureReport}\nStrict baseline gate failed for ${missingBaselineMetrics.length} unconfigured/unverified metric(s):\n${missingLines.join('\n')}`
  }

  return {
    passed,
    evaluations,
    regressedCount: regressed.length,
    missingBaselineMetrics,
    warnings,
    failureReport,
  }
}

function selectPeakProcessBreakdown(records, memoryKey) {
  let peakValue = -1
  let peakBreakdown = []
  for (const record of records) {
    const value = record[memoryKey]
    if (typeof value === 'number' && value > peakValue && Array.isArray(record.processBreakdown)) {
      peakValue = value
      peakBreakdown = record.processBreakdown
    }
  }
  return peakBreakdown
}

function loadBaselineFile(platformKey, overridePath) {
  const baselinePath = overridePath ?? path.join(baselinesDir, `${platformKey}.json`)
  if (!existsSync(baselinePath)) {
    throw new Error(
      `No baseline file found at ${baselinePath}. Check scripts/desktop-perf/baselines/README.md for platform status.`,
    )
  }
  return {
    baselinePath,
    baseline: JSON.parse(readFileSync(baselinePath, 'utf8')),
  }
}

function printHelp() {
  const lines = [
    'Usage: npm run test:desktop:perf -- [options]',
    '',
    'Options:',
    '  --mode <all|cold|warm|fixtures-only|check-report>  Execution mode (default: all)',
    '  --profile <debug|release>                          Build profile (default: debug)',
    '  --platform <platformKey>                           Platform key (e.g. linux-x86_64-xvfb)',
    '  --binary <path>                                    Path to compiled Tauri binary',
    '  --samples <n>                                      Sample count >= 3 (default: 5)',
    '  --warmup <n>                                       Discarded warmups for warm mode (default: 1)',
    '  --fixtures-dir <dir>                               Output directory for deterministic fixtures',
    '  --renderer-dir <dir>                               Override out/renderer dir for debug profile',
    '  --baseline <path>                                  Override baseline JSON file',
    '  --report <path>                                    Write or read JSON measurement report',
    '  --boot-timeout-ms <ms>                             Timeout per container readiness probe (default: 25000)',
    '  --headless / --no-headless                         Enable or disable Linux dbus+xvfb wrapper',
    '  --strict-baseline                                  Fail if any measured metric lacks a verified baseline',
    '  --allow-unverified-baseline                        Record report without failing when profile baseline is unverified',
  ]
  console.log(lines.join('\n'))
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }

  const descriptor = resolvePlatformDescriptor(options.platformKey)

  if (options.mode === 'fixtures-only') {
    const manifest = generateDesktopPerfFixtures(options.fixturesDir)
    console.log(JSON.stringify(manifest, null, 2))
    return
  }

  if (options.mode === 'check-report') {
    if (!options.reportPath || !existsSync(options.reportPath)) {
      throw new Error('--mode check-report requires an existing --report <path> JSON file')
    }
    const report = JSON.parse(readFileSync(options.reportPath, 'utf8'))
    const { baseline } = loadBaselineFile(descriptor.platformKey, options.baselinePath)
    const gateResult = evaluateMeasurementReport(
      report,
      baseline,
      {
        platformKey: descriptor.platformKey,
        platform: descriptor.platform,
        arch: descriptor.arch,
        buildProfile: options.buildProfile,
      },
      { strictBaseline: options.strictBaseline },
    )
    console.log(JSON.stringify(gateResult, null, 2))
    if (gateResult.warnings.length > 0) {
      for (const warning of gateResult.warnings) {
        console.warn(`[desktop-perf] WARNING: ${warning}`)
      }
    }
    if (!gateResult.passed) {
      console.error(gateResult.failureReport)
      process.exit(1)
    }
    return
  }

  const binaryPath = options.binaryPath ?? resolveDefaultBinaryPath(options.buildProfile)
  if (!existsSync(binaryPath)) {
    throw new Error(
      `Desktop binary not found at ${binaryPath}. Build the Tauri binary first or pass --binary <path>.`,
    )
  }

  const tauriConfig = loadTauriPerfConfig(repoRoot)
  const rendererConfig = resolveRendererServerConfig({
    buildProfile: options.buildProfile,
    devUrl: tauriConfig.devUrl,
    rendererDir: options.rendererDir,
    repoRoot,
  })
  const fixtures = generateDesktopPerfFixtures(options.fixturesDir)

  const report = {
    schemaVersion: 2,
    platformKey: descriptor.platformKey,
    platform: descriptor.platform,
    arch: descriptor.arch,
    buildProfile: options.buildProfile,
    recordedAt: new Date().toISOString(),
    rendererServerMode: rendererConfig.mode,
    cspSha256: tauriConfig.cspSha256,
    fixtures,
    noisyRun: false,
    coldBoot: null,
    warmOpenSave: null,
  }

  let debugRendererServer = null
  try {
    if (rendererConfig.enabled) {
      debugRendererServer = await startDebugRendererServer({
        repoRoot,
        devUrl: tauriConfig.devUrl,
        expectedCsp: tauriConfig.csp,
        rendererDir: options.rendererDir,
      })
    }

    if (options.mode === 'all' || options.mode === 'cold') {
      const coldCollection = await collectWithNoiseRetry(
        () => runSingleColdBootSample({
          binaryPath,
          bootTimeoutMs: options.bootTimeoutMs,
          headless: options.headless,
          identifier: tauriConfig.identifier,
        }),
        {
          targetSamples: options.samples,
          extraSamplesOnNoise: NOISY_RUN_EXTRA_SAMPLES,
          extractValues: (records) => records.map((item) => item.firstInteractiveMs),
        },
      )
      const coldSamples = {
        firstWebKitWebProcessMs: coldCollection.records.map((item) => item.firstWebKitWebProcessMs),
        firstIndexHtmlMs: coldCollection.records.map((item) => item.firstIndexHtmlMs),
        firstInteractiveMs: coldCollection.records.map((item) => item.firstInteractiveMs),
        peakVmRssMiB: coldCollection.records.map((item) => item.peakVmRssMiB),
        peakVmHwmMiB: coldCollection.records.map((item) => item.peakVmHwmMiB),
      }
      report.coldBoot = {
        sampleCount: coldCollection.records.length,
        noisyRun: coldCollection.noisyRun,
        initialNoisyRun: coldCollection.initialNoisyRun,
        extraSamplesAdded: coldCollection.extraSamplesAdded,
        samples: coldSamples,
        summary: summarizeSampleSeries(coldSamples),
        backendProofs: coldCollection.records.map((item) => item.backendProof),
        peakProcessBreakdown: selectPeakProcessBreakdown(coldCollection.records, 'peakVmHwmMiB'),
      }
      if (coldCollection.noisyRun) {
        report.noisyRun = true
      }
    }

    if (options.mode === 'all' || options.mode === 'warm') {
      const warmResult = await runWarmOpenSaveSuite({
        binaryPath,
        bootTimeoutMs: options.bootTimeoutMs,
        headless: options.headless,
        warmupCount: options.warmup,
        sampleCount: options.samples,
        identifier: tauriConfig.identifier,
      })
      report.warmOpenSave = warmResult
      if (warmResult.noisyRun) {
        report.noisyRun = true
      }
    }
  } finally {
    if (debugRendererServer) {
      await debugRendererServer.stop()
    }
  }

  if (options.reportPath) {
    mkdirSync(path.dirname(options.reportPath), { recursive: true })
    writeFileSync(options.reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }

  const { baseline } = loadBaselineFile(descriptor.platformKey, options.baselinePath)
  let gateResult = null
  try {
    gateResult = evaluateMeasurementReport(
      report,
      baseline,
      {
        platformKey: descriptor.platformKey,
        platform: descriptor.platform,
        arch: descriptor.arch,
        buildProfile: options.buildProfile,
      },
      { strictBaseline: options.strictBaseline },
    )
  } catch (error) {
    if (options.allowUnverifiedBaseline && error && error.code === 'BASELINE_UNVERIFIED') {
      gateResult = {
        passed: true,
        baselineStatus: 'unverified',
        evaluations: [],
        regressedCount: 0,
        missingBaselineMetrics: REQUIRED_METRIC_KEYS.map((metricName) => ({
          metricName,
          reason: 'profile_baseline_unverified',
        })),
        warnings: [error.message],
        failureReport: 'Profile baseline is unverified; sampling recorded without regression gating.',
      }
    } else {
      throw error
    }
  }

  console.log(JSON.stringify({ report, gateResult }, null, 2))
  if (gateResult.warnings.length > 0) {
    for (const warning of gateResult.warnings) {
      console.warn(`[desktop-perf] WARNING: ${warning}`)
    }
  }
  if (!gateResult.passed) {
    console.error(gateResult.failureReport)
    process.exit(1)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
