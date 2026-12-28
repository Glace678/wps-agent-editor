/**
 * Unit tests for desktop performance Median+MAD regression gate, noisy-run
 * auto-resampling, strict platform+buildProfile matching, deterministic
 * fixture generation, and cross-platform process-tree memory parsing.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_TEXT_BYTES,
  generateDesktopPerfFixtures,
} from './desktop-perf/lib/fixtures.mjs'
import {
  buildProcessTree,
  createProcessTreeMonitor,
  isWebViewContentProcess,
  parseLinuxProcStatus,
  parseMacosPsOutput,
  parseWindowsProcessList,
} from './desktop-perf/lib/process-tree.mjs'
import {
  collectWithNoiseRetry,
  computeMedian,
  computeRobustStats,
  DEFAULT_MEMORY_TOLERANCE,
  DEFAULT_TIME_TOLERANCE,
  evaluateMetricRegression,
  formatRegressionFailureReport,
  MIN_SAMPLE_COUNT,
  validateBaselineKeyMatch,
} from './desktop-perf/lib/regression-stats.mjs'
import {
  createIsolatedUserEnv,
  evaluateMeasurementReport,
  parseCliArgs,
  resolvePlatformDescriptor,
} from './desktop-perf/run-desktop-perf.mjs'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const linuxBaselinePath = path.join(scriptDir, 'desktop-perf', 'baselines', 'linux-x86_64-xvfb.json')
const linuxBaseline = JSON.parse(readFileSync(linuxBaselinePath, 'utf8'))

// 1. Median, MAD, Q1, Q3, IQR on unsorted odd & even arrays
assert.equal(computeMedian([30, 10, 20]), 20)
assert.equal(computeMedian([40, 10, 30, 20]), 25)

const stableStats = computeRobustStats([972, 974, 976, 974, 978])
assert.equal(stableStats.count, 5)
assert.equal(stableStats.median, 974)
assert.equal(stableStats.mad, 2)
assert.equal(stableStats.q1, 974)
assert.equal(stableStats.q3, 976)
assert.equal(stableStats.iqr, 2)
assert.equal(stableStats.noisyRun, false)
assert.deepEqual(stableStats.rawSamples, [972, 974, 976, 974, 978])

// 2. Single-sample and under-sampled inputs are strictly rejected
assert.throws(
  () => computeRobustStats([974]),
  (error) => error && error.code === 'INSUFFICIENT_SAMPLES',
)
assert.throws(
  () => computeRobustStats([974, 976]),
  (error) => error && error.code === 'INSUFFICIENT_SAMPLES',
)
assert.throws(
  () => computeRobustStats([974, Number.NaN, 976]),
  (error) => error && error.code === 'INVALID_SAMPLE_VALUE',
)
assert.equal(MIN_SAMPLE_COUNT, 3)

// 3. Time regression formula: baselineMedian + Math.max(baselineMedian * 0.20, 150, 3 * observedMad)
assert.equal(DEFAULT_TIME_TOLERANCE.relTol, 0.20)
assert.equal(DEFAULT_TIME_TOLERANCE.absFloor, 150)

// 3a. Passes within relative tolerance (974 * 0.20 = 194.8 => threshold = 1168.8)
const timePassRelative = evaluateMetricRegression({
  metricName: 'coldBoot.firstIndexHtmlMs',
  metricKind: 'time',
  samples: [1150, 1160, 1165, 1162, 1158],
  baselineMedian: 974,
})
assert.equal(timePassRelative.passed, true)
assert.equal(timePassRelative.regressed, false)
assert.equal(timePassRelative.toleranceBand, 974 * 0.20)
assert.equal(timePassRelative.threshold, 974 + 974 * 0.20)

// 3b. Passes via absFloor (150ms) when baseline is small (200 * 0.20 = 40 < 150 => threshold = 350)
const timePassFloor = evaluateMetricRegression({
  metricName: 'warmOpenSave.warmSaveMs',
  metricKind: 'time',
  samples: [338, 340, 342, 341, 339],
  baselineMedian: 200,
})
assert.equal(timePassFloor.passed, true)
assert.equal(timePassFloor.toleranceBand, 150)
assert.equal(timePassFloor.threshold, 350)

// 3c. Passes via 3 * observedMad when MAD band dominates
const timePassMad = evaluateMetricRegression({
  metricName: 'coldBoot.firstIndexHtmlMs',
  metricKind: 'time',
  samples: [1100, 1180, 1200, 1300, 1320],
  baselineMedian: 974,
})
// sorted: [1100, 1180, 1200, 1300, 1320], median = 1200, abs devs = [0, 20, 100, 100, 120] => mad = 100
// 3 * mad = 300 > 194.8 => threshold = 1274 => 1200 <= 1274
assert.equal(timePassMad.observedMedian, 1200)
assert.equal(timePassMad.observedMad, 100)
assert.equal(timePassMad.toleranceBand, 300)
assert.equal(timePassMad.passed, true)

// 3d. Fails when observedMedian > threshold, preserving rawSamples & processBreakdown
const sampleProcesses = [
  { pid: 100, ppid: 1, name: 'office-agentic', vmRssMiB: 120.5, vmHwmMiB: 135.0 },
  { pid: 101, ppid: 100, name: 'WebKitWebProcess', vmRssMiB: 310.2, vmHwmMiB: 340.8 },
]
const timeFail = evaluateMetricRegression({
  metricName: 'coldBoot.firstIndexHtmlMs',
  metricKind: 'time',
  samples: [1220, 1230, 1225, 1228, 1222],
  baselineMedian: 974,
  processBreakdown: sampleProcesses,
})
assert.equal(timeFail.passed, false)
assert.equal(timeFail.regressed, true)
assert.deepEqual(timeFail.rawSamples, [1220, 1230, 1225, 1228, 1222])
assert.equal(timeFail.processBreakdown.length, 2)

const failureText = formatRegressionFailureReport([timeFail])
assert.match(failureText, /coldBoot\.firstIndexHtmlMs/)
assert.match(failureText, /rawSamples \(5\): \[1220, 1230, 1225, 1228, 1222\]/)
assert.match(failureText, /WebKitWebProcess/)

// 4. Memory regression formula: relTol = 0.15, absFloor = 32 MiB
assert.equal(DEFAULT_MEMORY_TOLERANCE.relTol, 0.15)
assert.equal(DEFAULT_MEMORY_TOLERANCE.absFloor, 32)

// 392.4 * 0.15 = 58.86 => threshold = 451.26
const memPass = evaluateMetricRegression({
  metricName: 'coldBoot.peakVmHwmMiB',
  metricKind: 'memory',
  samples: [392.0, 392.4, 392.8, 392.4, 393.0],
  baselineMedian: 392.4,
})
assert.equal(memPass.passed, true)
assert.equal(memPass.observedMedian, 392.4)

const memFail = evaluateMetricRegression({
  metricName: 'warmOpenSave.open2MiBTextVmHwmMiB',
  metricKind: 'memory',
  samples: [560.0, 562.0, 561.0, 563.0, 559.0],
  baselineMedian: 474.4,
  processBreakdown: sampleProcesses,
})
// 474.4 * 1.15 = 545.56 < 561.0 => regressed
assert.equal(memFail.passed, false)
assert.equal(memFail.regressed, true)

// 5. High-noise run detection (observedMad > 0.25 * observedMedian) & auto +2 resample
const noisySequence = [100, 100, 1000, 1500, 2000, 1010, 1020]
let callCount = 0
const noisyCollection = await collectWithNoiseRetry(
  async (index, meta) => {
    callCount += 1
    if (index >= 5) {
      assert.equal(meta.isExtraResample, true)
    } else {
      assert.equal(meta.isExtraResample, false)
    }
    return noisySequence[index]
  },
  { targetSamples: 5, extraSamplesOnNoise: 2 },
)
assert.equal(callCount, 7)
assert.equal(noisyCollection.initialNoisyRun, true)
assert.equal(noisyCollection.noisyRun, true)
assert.equal(noisyCollection.extraSamplesAdded, 2)
assert.equal(noisyCollection.values.length, 7)

// Quiet sequence should NOT trigger extra resamples
const quietSequence = [972, 974, 975, 973, 976]
let quietCalls = 0
const quietCollection = await collectWithNoiseRetry(
  async (index) => {
    quietCalls += 1
    return quietSequence[index]
  },
  { targetSamples: 5, extraSamplesOnNoise: 2 },
)
assert.equal(quietCalls, 5)
assert.equal(quietCollection.initialNoisyRun, false)
assert.equal(quietCollection.noisyRun, false)
assert.equal(quietCollection.extraSamplesAdded, 0)

// 6. Strict platform + buildProfile baseline matching
const verifiedProfile = validateBaselineKeyMatch(linuxBaseline, {
  platformKey: 'linux-x86_64-xvfb',
  platform: 'linux',
  arch: 'x86_64',
  buildProfile: 'debug',
})
assert.equal(verifiedProfile.status, 'verified')
assert.equal(verifiedProfile.metrics['coldBoot.firstIndexHtmlMs'].median, 974)
assert.equal(verifiedProfile.metrics['coldBoot.peakVmHwmMiB'].median, 392.4)
assert.equal(verifiedProfile.metrics['warmOpenSave.open2MiBTextVmHwmMiB'].median, 474.4)

// Cross-platform comparison must be rejected
assert.throws(
  () => validateBaselineKeyMatch(linuxBaseline, {
    platformKey: 'windows-x86_64-webview2',
    platform: 'win32',
    arch: 'x64',
    buildProfile: 'debug',
  }),
  (error) => error && error.code === 'BASELINE_PLATFORM_MISMATCH',
)

// Unverified release profile must be rejected rather than falling back to debug
assert.throws(
  () => validateBaselineKeyMatch(linuxBaseline, {
    platformKey: 'linux-x86_64-xvfb',
    platform: 'linux',
    arch: 'x86_64',
    buildProfile: 'release',
  }),
  (error) => error && error.code === 'BASELINE_UNVERIFIED',
)

// Invalid profile name must be rejected
assert.throws(
  () => validateBaselineKeyMatch(linuxBaseline, {
    platformKey: 'linux-x86_64-xvfb',
    platform: 'linux',
    arch: 'x86_64',
    buildProfile: 'nightly',
  }),
  (error) => error && error.code === 'BASELINE_PROFILE_MISMATCH',
)

// End-to-end report evaluation against linux-x86_64-xvfb debug baseline
const passingReport = {
  coldBoot: {
    samples: {
      firstIndexHtmlMs: [970, 974, 976, 972, 975],
      peakVmHwmMiB: [391.8, 392.4, 392.6, 392.2, 392.8],
    },
    peakProcessBreakdown: sampleProcesses,
  },
  warmOpenSave: {
    samples: {
      open2MiBTextVmHwmMiB: [473.8, 474.4, 475.0, 474.2, 474.8],
    },
    peakProcessBreakdown: sampleProcesses,
  },
}
const reportResult = evaluateMeasurementReport(passingReport, linuxBaseline, {
  platformKey: 'linux-x86_64-xvfb',
  platform: 'linux',
  arch: 'x86_64',
  buildProfile: 'debug',
})
assert.equal(reportResult.passed, true)
assert.equal(reportResult.evaluations.length, 3)

// 7. Deterministic fixture generation (exact 2 MiB text + valid DOCX/XLSX/PDF + identical SHA-256)
const fixtureDirA = mkdtempSync(path.join(os.tmpdir(), 'wae-perf-fix-a-'))
const fixtureDirB = mkdtempSync(path.join(os.tmpdir(), 'wae-perf-fix-b-'))
try {
  const manifestA = generateDesktopPerfFixtures(fixtureDirA)
  const manifestB = generateDesktopPerfFixtures(fixtureDirB)

  assert.equal(manifestA.files.txt.bytes, DEFAULT_TEXT_BYTES)
  assert.equal(manifestA.files.txt.sha256, manifestB.files.txt.sha256)
  assert.equal(manifestA.files.docx.sha256, manifestB.files.docx.sha256)
  assert.equal(manifestA.files.xlsx.sha256, manifestB.files.xlsx.sha256)
  assert.equal(manifestA.files.pdf.sha256, manifestB.files.pdf.sha256)

  const docxBytes = readFileSync(manifestA.files.docx.path)
  assert.equal(docxBytes[0], 0x50)
  assert.equal(docxBytes[1], 0x4b)

  const xlsxBytes = readFileSync(manifestA.files.xlsx.path)
  assert.equal(xlsxBytes[0], 0x50)
  assert.equal(xlsxBytes[1], 0x4b)

  const pdfText = readFileSync(manifestA.files.pdf.path, 'utf8')
  assert.ok(pdfText.startsWith('%PDF-1.4\n'))
  assert.ok(pdfText.includes('/Count 20'))
  assert.ok(pdfText.trimEnd().endsWith('%%EOF'))
} finally {
  rmSync(fixtureDirA, { recursive: true, force: true })
  rmSync(fixtureDirB, { recursive: true, force: true })
}

// 8. Cross-platform process-tree parsing & monitor
const linuxStatusRoot = [
  'Name:\toffice-agentic',
  'PPid:\t1',
  'VmHWM:\t102400 kB',
  'VmRSS:\t81920 kB',
].join('\n')
const linuxStatusWebKit = [
  'Name:\tWebKitWebProcess',
  'PPid:\t500',
  'VmHWM:\t204800 kB',
  'VmRSS:\t163840 kB',
].join('\n')
const linuxStatusUnrelated = [
  'Name:\tbash',
  'PPid:\t1',
  'VmHWM:\t51200 kB',
  'VmRSS:\t25600 kB',
].join('\n')

const procMap = new Map([
  [500, parseLinuxProcStatus(linuxStatusRoot, 500)],
  [501, parseLinuxProcStatus(linuxStatusWebKit, 501)],
  [999, parseLinuxProcStatus(linuxStatusUnrelated, 999)],
])
const tree = buildProcessTree(500, procMap)
assert.equal(tree.processCount, 2)
assert.equal(tree.totalVmRssMiB, 240)
assert.equal(tree.totalVmHwmMiB, 300)

const winMap = parseWindowsProcessList(JSON.stringify([
  { ProcessId: 10, ParentProcessId: 1, Name: 'office-agentic.exe', WorkingSetSize: 104857600, PeakWorkingSetSize: 125829120 },
  { ProcessId: 11, ParentProcessId: 10, Name: 'msedgewebview2.exe', WorkingSetSize: 209715200, PeakWorkingSetSize: 251658240 },
]))
const winTree = buildProcessTree(10, winMap)
assert.equal(winTree.processCount, 2)
assert.equal(winTree.totalVmRssMiB, 300)
assert.equal(winTree.totalVmHwmMiB, 360)

const macMap = parseMacosPsOutput([
  '  200     1 102400 /Applications/OfficeAgentic.app/Contents/MacOS/office-agentic',
  '  201   200 204800 /System/Library/Frameworks/WebKit.framework/XPCServices/com.apple.WebKit.WebContent',
].join('\n'))
const macTree = buildProcessTree(200, macMap)
assert.equal(macTree.processCount, 2)
assert.equal(macTree.totalVmRssMiB, 300)

assert.equal(isWebViewContentProcess('WebKitWebProcess', 'linux'), true)
assert.equal(isWebViewContentProcess('msedgewebview2.exe', 'win32'), true)
assert.equal(isWebViewContentProcess('com.apple.WebKit.WebContent', 'darwin'), true)

const monitor = createProcessTreeMonitor(500, {
  platform: 'linux',
  pollIntervalMs: 50,
  sampler: () => tree,
})
monitor.start()
const monitorSnapshot = monitor.stop()
assert.equal(monitorSnapshot.peakVmHwmMiB, 300)
assert.ok(typeof monitorSnapshot.firstWebKitWebProcessMs === 'number')
assert.equal(monitorSnapshot.processBreakdown.length, 2)

// 9. CLI parser & isolated env helpers
const parsedCli = parseCliArgs(['--mode', 'cold', '--profile', 'release', '--samples', '5'])
assert.equal(parsedCli.mode, 'cold')
assert.equal(parsedCli.buildProfile, 'release')
assert.equal(parsedCli.samples, 5)
assert.throws(() => parseCliArgs(['--samples', '1']))

const resolvedLinux = resolvePlatformDescriptor(null, 'linux', 'x64')
assert.equal(resolvedLinux.platformKey, 'linux-x86_64-xvfb')

const envSandbox = mkdtempSync(path.join(os.tmpdir(), 'wae-perf-env-'))
try {
  const isolatedEnv = createIsolatedUserEnv({}, envSandbox, 'linux')
  assert.ok(isolatedEnv.XDG_CONFIG_HOME.startsWith(envSandbox))
  assert.ok(isolatedEnv.XDG_DATA_HOME.startsWith(envSandbox))
  assert.ok(isolatedEnv.XDG_CACHE_HOME.startsWith(envSandbox))
  assert.ok(isolatedEnv.XDG_STATE_HOME.startsWith(envSandbox))
} finally {
  rmSync(envSandbox, { recursive: true, force: true })
}

console.log('PASS desktop-perf-stats regression checks')
