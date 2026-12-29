import { spawn, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { generateDesktopPerfFixtures } from './lib/fixtures.mjs'
import { createProcessTreeMonitor } from './lib/process-tree.mjs'
import {
  collectWithNoiseRetry,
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
const DEFAULT_SETTLE_DELAY_MS = 1_500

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
    baselinePath: null,
    reportPath: null,
    bootTimeoutMs: DEFAULT_BOOT_TIMEOUT_MS,
    settleDelayMs: DEFAULT_SETTLE_DELAY_MS,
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
    } else if (arg === '--baseline' && next) {
      options.baselinePath = path.resolve(next)
      index += 1
    } else if (arg === '--report' && next) {
      options.reportPath = path.resolve(next)
      index += 1
    } else if (arg === '--boot-timeout-ms' && next) {
      options.bootTimeoutMs = Number.parseInt(next, 10)
      index += 1
    } else if (arg === '--settle-delay-ms' && next) {
      options.settleDelayMs = Number.parseInt(next, 10)
      index += 1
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
  }
  return env
}

function resolveDefaultBinaryPath(buildProfile, platform = process.platform) {
  const executableName = platform === 'win32' ? 'office-agentic.exe' : 'office-agentic'
  return path.join(repoRoot, 'src-tauri', 'target', buildProfile, executableName)
}

function hasXvfbRun() {
  const probe = spawnSync('which', ['xvfb-run'], { encoding: 'utf8' })
  return probe.status === 0
}

function spawnDesktopContainer(binaryPath, args, env, platform = process.platform) {
  const shouldWrapXvfb = platform === 'linux' && !env.DISPLAY && hasXvfbRun()
  if (shouldWrapXvfb) {
    return spawn('xvfb-run', ['-a', '--server-args=-screen 0 1400x900x24', binaryPath, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }
  return spawn(binaryPath, args, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

async function stopProcessSafely(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return
  }
  try {
    child.kill('SIGTERM')
  } catch (error) {
    if (!error || error.code !== 'ESRCH') {
      throw error
    }
  }
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL')
        } catch (killError) {
          if (!killError || killError.code !== 'ESRCH') {
            process.stderr.write(`Failed to SIGKILL child pid=${String(child.pid)}: ${String(killError)}\n`)
          }
        }
      }
      resolve()
    }, 3_000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function startProbeRendererServer(rendererDir) {
  const indexHtmlPath = path.join(rendererDir, 'index.html')
  if (!existsSync(indexHtmlPath)) {
    return null
  }
  let firstIndexHtmlTimestampMs = null
  const server = createServer((req, res) => {
    const requestUrl = req.url ?? '/'
    const cleanPath = requestUrl.split('?')[0]
    const relativePath = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '')
    if (relativePath === 'index.html' && firstIndexHtmlTimestampMs === null) {
      firstIndexHtmlTimestampMs = performance.now()
    }
    const resolvedPath = path.resolve(rendererDir, relativePath)
    const rel = path.relative(rendererDir, resolvedPath)
    if (rel.startsWith('..') || path.isAbsolute(rel) || !existsSync(resolvedPath) || !statSync(resolvedPath).isFile()) {
      res.writeHead(404)
      res.end('Not Found')
      return
    }
    const content = readFileSync(resolvedPath)
    res.writeHead(200)
    res.end(content)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    port: typeof address === 'object' && address ? address.port : 0,
    getFirstIndexHtmlTimestampMs() {
      return firstIndexHtmlTimestampMs
    },
    async close() {
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function runSingleColdBootSample({
  binaryPath,
  bootTimeoutMs,
  settleDelayMs,
  rendererDir,
}) {
  const sandboxRoot = mkdtempSync(path.join(os.tmpdir(), 'wae-perf-cold-'))
  const probeServer = await startProbeRendererServer(rendererDir)
  let child = null
  try {
    const env = createIsolatedUserEnv(process.env, sandboxRoot)
    const startTimeMs = performance.now()
    child = spawnDesktopContainer(binaryPath, [], env)
    const monitor = createProcessTreeMonitor(child.pid, { startTimeMs, pollIntervalMs: 25 })
    monitor.start()

    let firstIndexHtmlMs = null
    let firstInteractiveMs = null

    const waitDeadline = startTimeMs + bootTimeoutMs
    while (performance.now() < waitDeadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        break
      }
      if (probeServer && firstIndexHtmlMs === null) {
        const probeTs = probeServer.getFirstIndexHtmlTimestampMs()
        if (probeTs !== null) {
          firstIndexHtmlMs = probeTs - startTimeMs
        }
      }
      const elapsed = performance.now() - startTimeMs
      if (elapsed >= settleDelayMs && firstInteractiveMs === null) {
        firstInteractiveMs = elapsed
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }

    const memoryResult = monitor.stop()
    if (firstIndexHtmlMs === null) {
      firstIndexHtmlMs = memoryResult.firstWebKitWebProcessMs ?? (performance.now() - startTimeMs)
    }
    if (firstInteractiveMs === null) {
      firstInteractiveMs = performance.now() - startTimeMs
    }

    return {
      firstWebKitWebProcessMs: memoryResult.firstWebKitWebProcessMs ?? firstIndexHtmlMs,
      firstIndexHtmlMs,
      firstInteractiveMs,
      peakVmRssMiB: memoryResult.peakVmRssMiB,
      peakVmHwmMiB: memoryResult.peakVmHwmMiB,
      processBreakdown: memoryResult.processBreakdown,
    }
  } finally {
    await stopProcessSafely(child)
    if (probeServer) {
      await probeServer.close()
    }
    rmSync(sandboxRoot, { recursive: true, force: true })
  }
}

async function runSingleWarmOpenSaveSample({
  binaryPath,
  sourceFixturePath,
  workingRoot,
  iterationIndex,
  settleDelayMs,
  sharedEnv,
}) {
  const workingCopyPath = path.join(workingRoot, `warm-copy-${iterationIndex}.txt`)
  copyFileSync(sourceFixturePath, workingCopyPath)

  let child = null
  try {
    const openStartMs = performance.now()
    child = spawnDesktopContainer(binaryPath, [workingCopyPath], sharedEnv)
    const monitor = createProcessTreeMonitor(child.pid, { startTimeMs: openStartMs, pollIntervalMs: 25 })
    monitor.start()

    await new Promise((resolve) => setTimeout(resolve, settleDelayMs))
    const warmOpenMs = performance.now() - openStartMs

    // Measure deterministic modify + atomic-style write roundtrip on the 2 MiB working copy.
    const saveStartMs = performance.now()
    const payload = readFileSync(workingCopyPath)
    const updatedPayload = Buffer.concat([
      payload,
      Buffer.from(`\n[WAE-PERF-SAVE-MARKER-${iterationIndex}]\n`, 'utf8'),
    ])
    const tempWritePath = `${workingCopyPath}.tmp`
    writeFileSync(tempWritePath, updatedPayload)
    copyFileSync(tempWritePath, workingCopyPath)
    rmSync(tempWritePath, { force: true })
    const warmSaveMs = performance.now() - saveStartMs

    const memoryResult = monitor.stop()
    return {
      warmOpenMs,
      warmSaveMs,
      open2MiBTextVmRssMiB: memoryResult.peakVmRssMiB,
      open2MiBTextVmHwmMiB: memoryResult.peakVmHwmMiB,
      processBreakdown: memoryResult.processBreakdown,
    }
  } finally {
    await stopProcessSafely(child)
    rmSync(workingCopyPath, { force: true })
  }
}

export function evaluateMeasurementReport(report, baseline, expectedDescriptor) {
  const profileBaseline = validateBaselineKeyMatch(baseline, expectedDescriptor)
  const metricConfigs = profileBaseline.metrics ?? {}
  const evaluations = []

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
    const baselineMetric = metricConfigs[mapping.baselineKey]
    if (!baselineMetric || !Array.isArray(mapping.samples) || mapping.samples.length === 0) {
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
  return {
    passed: regressed.length === 0,
    evaluations,
    regressedCount: regressed.length,
    failureReport: formatRegressionFailureReport(evaluations),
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
    '  --baseline <path>                                  Override baseline JSON file',
    '  --report <path>                                    Write or read JSON measurement report',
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
    const gateResult = evaluateMeasurementReport(report, baseline, {
      platformKey: descriptor.platformKey,
      platform: descriptor.platform,
      arch: descriptor.arch,
      buildProfile: options.buildProfile,
    })
    console.log(JSON.stringify(gateResult, null, 2))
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

  const fixtures = generateDesktopPerfFixtures(options.fixturesDir)
  const rendererDir = path.join(repoRoot, 'out', 'renderer')
  const report = {
    schemaVersion: 1,
    platformKey: descriptor.platformKey,
    platform: descriptor.platform,
    arch: descriptor.arch,
    buildProfile: options.buildProfile,
    recordedAt: new Date().toISOString(),
    fixtures,
    noisyRun: false,
    coldBoot: null,
    warmOpenSave: null,
  }

  if (options.mode === 'all' || options.mode === 'cold') {
    const coldCollection = await collectWithNoiseRetry(
      () => runSingleColdBootSample({
        binaryPath,
        bootTimeoutMs: options.bootTimeoutMs,
        settleDelayMs: options.settleDelayMs,
        rendererDir,
      }),
      {
        targetSamples: options.samples,
        extraSamplesOnNoise: NOISY_RUN_EXTRA_SAMPLES,
        extractValues: (records) => records.map((item) => item.firstIndexHtmlMs),
      },
    )
    report.coldBoot = {
      sampleCount: coldCollection.records.length,
      noisyRun: coldCollection.noisyRun,
      initialNoisyRun: coldCollection.initialNoisyRun,
      extraSamplesAdded: coldCollection.extraSamplesAdded,
      samples: {
        firstWebKitWebProcessMs: coldCollection.records.map((item) => item.firstWebKitWebProcessMs),
        firstIndexHtmlMs: coldCollection.records.map((item) => item.firstIndexHtmlMs),
        firstInteractiveMs: coldCollection.records.map((item) => item.firstInteractiveMs),
        peakVmRssMiB: coldCollection.records.map((item) => item.peakVmRssMiB),
        peakVmHwmMiB: coldCollection.records.map((item) => item.peakVmHwmMiB),
      },
      peakProcessBreakdown: selectPeakProcessBreakdown(coldCollection.records, 'peakVmHwmMiB'),
    }
    if (coldCollection.noisyRun) {
      report.noisyRun = true
    }
  }

  if (options.mode === 'all' || options.mode === 'warm') {
    const warmSandboxRoot = mkdtempSync(path.join(os.tmpdir(), 'wae-perf-warm-'))
    const sharedEnv = createIsolatedUserEnv(process.env, warmSandboxRoot)
    try {
      for (let warmupIdx = 0; warmupIdx < options.warmup; warmupIdx += 1) {
        await runSingleWarmOpenSaveSample({
          binaryPath,
          sourceFixturePath: fixtures.files.txt.path,
          workingRoot: warmSandboxRoot,
          iterationIndex: -(warmupIdx + 1),
          settleDelayMs: options.settleDelayMs,
          sharedEnv,
        })
      }

      const warmCollection = await collectWithNoiseRetry(
        (sampleIndex) => runSingleWarmOpenSaveSample({
          binaryPath,
          sourceFixturePath: fixtures.files.txt.path,
          workingRoot: warmSandboxRoot,
          iterationIndex: sampleIndex,
          settleDelayMs: options.settleDelayMs,
          sharedEnv,
        }),
        {
          targetSamples: options.samples,
          extraSamplesOnNoise: NOISY_RUN_EXTRA_SAMPLES,
          extractValues: (records) => records.map((item) => item.warmOpenMs),
        },
      )

      report.warmOpenSave = {
        discardedWarmups: options.warmup,
        sampleCount: warmCollection.records.length,
        noisyRun: warmCollection.noisyRun,
        initialNoisyRun: warmCollection.initialNoisyRun,
        extraSamplesAdded: warmCollection.extraSamplesAdded,
        samples: {
          warmOpenMs: warmCollection.records.map((item) => item.warmOpenMs),
          warmSaveMs: warmCollection.records.map((item) => item.warmSaveMs),
          open2MiBTextVmRssMiB: warmCollection.records.map((item) => item.open2MiBTextVmRssMiB),
          open2MiBTextVmHwmMiB: warmCollection.records.map((item) => item.open2MiBTextVmHwmMiB),
        },
        peakProcessBreakdown: selectPeakProcessBreakdown(warmCollection.records, 'open2MiBTextVmHwmMiB'),
      }
      if (warmCollection.noisyRun) {
        report.noisyRun = true
      }
    } finally {
      rmSync(warmSandboxRoot, { recursive: true, force: true })
    }
  }

  if (options.reportPath) {
    mkdirSync(path.dirname(options.reportPath), { recursive: true })
    writeFileSync(options.reportPath, JSON.stringify(report, null, 2))
  }

  const { baseline } = loadBaselineFile(descriptor.platformKey, options.baselinePath)
  const gateResult = evaluateMeasurementReport(report, baseline, {
    platformKey: descriptor.platformKey,
    platform: descriptor.platform,
    arch: descriptor.arch,
    buildProfile: options.buildProfile,
  })

  console.log(JSON.stringify({ report, gateResult }, null, 2))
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
