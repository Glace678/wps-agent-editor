export const MIN_SAMPLE_COUNT = 3
export const DEFAULT_SAMPLE_COUNT = 5
export const NOISY_RUN_MAD_RATIO = 0.25
export const NOISY_RUN_EXTRA_SAMPLES = 2

export const DEFAULT_TIME_TOLERANCE = Object.freeze({
  relTol: 0.20,
  absFloor: 150,
  unit: 'ms',
})

export const DEFAULT_MEMORY_TOLERANCE = Object.freeze({
  relTol: 0.15,
  absFloor: 32,
  unit: 'MiB',
})

export const VALID_BUILD_PROFILES = Object.freeze(['debug', 'release'])

function createCodedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function validateFiniteNumberArray(values, label, minLength) {
  if (!Array.isArray(values)) {
    throw createCodedError('INVALID_SAMPLES', `${label} must be an array of finite numbers`)
  }
  if (values.length < minLength) {
    throw createCodedError(
      'INSUFFICIENT_SAMPLES',
      `${label} requires at least ${minLength} samples (received ${values.length}); single-sample gating is forbidden`,
    )
  }
  const normalized = []
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw createCodedError(
        'INVALID_SAMPLE_VALUE',
        `${label}[${index}] must be a finite number (received ${String(value)})`,
      )
    }
    normalized.push(value)
  }
  return normalized
}

export function computeMedian(values) {
  const normalized = validateFiniteNumberArray(values, 'values', 1)
  const sorted = [...normalized].sort((left, right) => left - right)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) {
    return sorted[mid]
  }
  return (sorted[mid - 1] + sorted[mid]) / 2
}

export function computeTrimmedMean(values, trimFraction = 0.2) {
  const normalized = validateFiniteNumberArray(values, 'values', 1)
  if (typeof trimFraction !== 'number' || !Number.isFinite(trimFraction) || trimFraction < 0 || trimFraction >= 0.5) {
    throw createCodedError(
      'INVALID_TRIM_FRACTION',
      `trimFraction must be within [0, 0.5) (received ${String(trimFraction)})`,
    )
  }
  const sorted = [...normalized].sort((left, right) => left - right)
  const maxTrim = Math.floor((sorted.length - 1) / 2)
  const requestedTrim = Math.floor(sorted.length * trimFraction)
  const trimCount = Math.min(requestedTrim, maxTrim)
  const kept = sorted.slice(trimCount, sorted.length - trimCount)
  let sum = 0
  for (const value of kept) {
    sum += value
  }
  return sum / kept.length
}

export function computePercentile(sortedValues, percentile) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) {
    throw createCodedError('INVALID_SAMPLES', 'sortedValues must be a non-empty array')
  }
  if (typeof percentile !== 'number' || !Number.isFinite(percentile) || percentile < 0 || percentile > 1) {
    throw createCodedError('INVALID_PERCENTILE', `percentile must be within [0, 1] (received ${String(percentile)})`)
  }
  if (sortedValues.length === 1) {
    return sortedValues[0]
  }
  const rank = percentile * (sortedValues.length - 1)
  const lowerIndex = Math.floor(rank)
  const upperIndex = Math.ceil(rank)
  if (lowerIndex === upperIndex) {
    return sortedValues[lowerIndex]
  }
  const weight = rank - lowerIndex
  return sortedValues[lowerIndex] + (sortedValues[upperIndex] - sortedValues[lowerIndex]) * weight
}

export function computeRobustStats(samples, options = {}) {
  const minSamples = options.minSamples ?? MIN_SAMPLE_COUNT
  if (!Number.isInteger(minSamples) || minSamples < MIN_SAMPLE_COUNT) {
    throw createCodedError(
      'INVALID_MIN_SAMPLES',
      `minSamples must be an integer >= ${MIN_SAMPLE_COUNT} (received ${String(minSamples)})`,
    )
  }
  const rawSamples = validateFiniteNumberArray(samples, 'samples', minSamples)
  const sorted = [...rawSamples].sort((left, right) => left - right)
  const median = computeMedian(sorted)
  const trimmedMean = computeTrimmedMean(sorted)
  const absoluteDeviations = sorted.map((value) => Math.abs(value - median))
  const mad = computeMedian(absoluteDeviations)
  const q1 = computePercentile(sorted, 0.25)
  const q3 = computePercentile(sorted, 0.75)
  const iqr = q3 - q1
  const madToMedianRatio = median > 0 ? mad / median : 0
  const noisyRun = median > 0 && mad > NOISY_RUN_MAD_RATIO * median

  return {
    count: rawSamples.length,
    median,
    trimmedMean,
    mad,
    q1,
    q3,
    iqr,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    madToMedianRatio,
    noisyRun,
    rawSamples,
  }
}

export function resolveToleranceConfig(metricKind, override) {
  let defaults
  if (metricKind === 'time') {
    defaults = DEFAULT_TIME_TOLERANCE
  } else if (metricKind === 'memory') {
    defaults = DEFAULT_MEMORY_TOLERANCE
  } else {
    throw createCodedError('INVALID_METRIC_KIND', `metricKind must be "time" or "memory" (received ${String(metricKind)})`)
  }

  const relTol = override?.relTol ?? defaults.relTol
  const absFloor = override?.absFloor ?? defaults.absFloor
  const unit = override?.unit ?? defaults.unit

  if (typeof relTol !== 'number' || !Number.isFinite(relTol) || relTol < 0) {
    throw createCodedError('INVALID_TOLERANCE', `relTol must be a finite non-negative number (received ${String(relTol)})`)
  }
  if (typeof absFloor !== 'number' || !Number.isFinite(absFloor) || absFloor < 0) {
    throw createCodedError('INVALID_TOLERANCE', `absFloor must be a finite non-negative number (received ${String(absFloor)})`)
  }
  return { relTol, absFloor, unit }
}

export function evaluateMetricRegression({
  metricName,
  metricKind,
  samples,
  baselineMedian,
  tolerance,
  processBreakdown = [],
  minSamples = MIN_SAMPLE_COUNT,
}) {
  if (typeof metricName !== 'string' || metricName.trim().length === 0) {
    throw createCodedError('INVALID_METRIC_NAME', 'metricName must be a non-empty string')
  }
  if (typeof baselineMedian !== 'number' || !Number.isFinite(baselineMedian) || baselineMedian < 0) {
    throw createCodedError(
      'INVALID_BASELINE',
      `baselineMedian for ${metricName} must be a finite non-negative number (received ${String(baselineMedian)})`,
    )
  }

  const stats = computeRobustStats(samples, { minSamples })
  const resolvedTolerance = resolveToleranceConfig(metricKind, tolerance)
  const relativeAllowance = baselineMedian * resolvedTolerance.relTol
  const madAllowance = 3 * stats.mad
  const toleranceBand = Math.max(relativeAllowance, resolvedTolerance.absFloor, madAllowance)
  const threshold = baselineMedian + toleranceBand
  const delta = stats.median - baselineMedian
  const regressed = stats.median > threshold

  return {
    metricName,
    metricKind,
    unit: resolvedTolerance.unit,
    baselineMedian,
    observedMedian: stats.median,
    observedTrimmedMean: stats.trimmedMean,
    observedMad: stats.mad,
    q1: stats.q1,
    q3: stats.q3,
    iqr: stats.iqr,
    min: stats.min,
    max: stats.max,
    count: stats.count,
    relTol: resolvedTolerance.relTol,
    absFloor: resolvedTolerance.absFloor,
    relativeAllowance,
    madAllowance,
    toleranceBand,
    threshold,
    delta,
    madToMedianRatio: stats.madToMedianRatio,
    noisyRun: stats.noisyRun,
    regressed,
    passed: !regressed,
    rawSamples: stats.rawSamples,
    processBreakdown: Array.isArray(processBreakdown) ? processBreakdown : [],
  }
}

export async function collectWithNoiseRetry(sampleFn, options = {}) {
  if (typeof sampleFn !== 'function') {
    throw createCodedError('INVALID_SAMPLER', 'sampleFn must be a function')
  }
  const targetSamples = options.targetSamples ?? DEFAULT_SAMPLE_COUNT
  if (!Number.isInteger(targetSamples) || targetSamples < MIN_SAMPLE_COUNT) {
    throw createCodedError(
      'INVALID_SAMPLE_COUNT',
      `targetSamples must be an integer >= ${MIN_SAMPLE_COUNT} (received ${String(targetSamples)})`,
    )
  }
  const extraSamplesOnNoise = options.extraSamplesOnNoise ?? NOISY_RUN_EXTRA_SAMPLES
  if (!Number.isInteger(extraSamplesOnNoise) || extraSamplesOnNoise < 0) {
    throw createCodedError(
      'INVALID_EXTRA_SAMPLES',
      `extraSamplesOnNoise must be a non-negative integer (received ${String(extraSamplesOnNoise)})`,
    )
  }
  const extractValues = options.extractValues ?? ((records) => records)

  const records = []
  for (let index = 0; index < targetSamples; index += 1) {
    const record = await sampleFn(index, { isExtraResample: false })
    records.push(record)
  }

  const initialValues = extractValues(records)
  const initialStats = computeRobustStats(initialValues, { minSamples: MIN_SAMPLE_COUNT })
  let extraSamplesAdded = 0

  if (initialStats.noisyRun && extraSamplesOnNoise > 0) {
    for (let offset = 0; offset < extraSamplesOnNoise; offset += 1) {
      const record = await sampleFn(targetSamples + offset, { isExtraResample: true })
      records.push(record)
      extraSamplesAdded += 1
    }
  }

  const finalValues = extractValues(records)
  const finalStats = computeRobustStats(finalValues, { minSamples: MIN_SAMPLE_COUNT })

  return {
    records,
    values: finalValues,
    initialStats,
    finalStats,
    initialNoisyRun: initialStats.noisyRun,
    finalNoisyRun: finalStats.noisyRun,
    noisyRun: initialStats.noisyRun || finalStats.noisyRun,
    extraSamplesAdded,
  }
}

export function validateBaselineKeyMatch(baseline, expected) {
  if (!baseline || typeof baseline !== 'object') {
    throw createCodedError('INVALID_BASELINE', 'baseline must be an object')
  }
  if (!expected || typeof expected !== 'object') {
    throw createCodedError('INVALID_EXPECTED_KEY', 'expected platform/buildProfile descriptor must be an object')
  }
  if (typeof expected.platform !== 'string' || expected.platform.trim().length === 0) {
    throw createCodedError('INVALID_EXPECTED_KEY', 'expected.platform must be a non-empty string')
  }
  if (!VALID_BUILD_PROFILES.includes(expected.buildProfile)) {
    throw createCodedError(
      'BASELINE_PROFILE_MISMATCH',
      `buildProfile must be one of ${VALID_BUILD_PROFILES.join(', ')} (received ${String(expected.buildProfile)})`,
    )
  }
  if (baseline.platform !== expected.platform) {
    throw createCodedError(
      'BASELINE_PLATFORM_MISMATCH',
      `Cross-platform baseline comparison forbidden: expected platform "${expected.platform}" but baseline is "${String(baseline.platform)}"`,
    )
  }
  if (expected.platformKey && baseline.platformKey !== expected.platformKey) {
    throw createCodedError(
      'BASELINE_PLATFORM_MISMATCH',
      `Cross-platform baseline comparison forbidden: expected platformKey "${expected.platformKey}" but baseline is "${String(baseline.platformKey)}"`,
    )
  }
  if (expected.arch && baseline.arch && baseline.arch !== expected.arch) {
    throw createCodedError(
      'BASELINE_PLATFORM_MISMATCH',
      `Cross-arch baseline comparison forbidden: expected arch "${expected.arch}" but baseline is "${String(baseline.arch)}"`,
    )
  }

  const profiles = baseline.profiles
  if (!profiles || typeof profiles !== 'object') {
    throw createCodedError('BASELINE_PROFILE_MISMATCH', 'baseline.profiles must be an object')
  }
  const profileEntry = profiles[expected.buildProfile]
  if (!profileEntry || typeof profileEntry !== 'object') {
    throw createCodedError(
      'BASELINE_PROFILE_MISMATCH',
      `Baseline "${String(baseline.platformKey ?? baseline.platform)}" does not define buildProfile "${expected.buildProfile}"`,
    )
  }
  if (profileEntry.status !== 'verified') {
    throw createCodedError(
      'BASELINE_UNVERIFIED',
      `Baseline "${String(baseline.platformKey ?? baseline.platform)}" profile "${expected.buildProfile}" is marked "${String(profileEntry.status)}" and cannot be gated until verified on target hardware`,
    )
  }

  return profileEntry
}

export function formatRegressionFailureReport(evaluations) {
  const regressed = evaluations.filter((entry) => entry.regressed)
  if (regressed.length === 0) {
    return 'No performance regressions detected.'
  }

  const lines = [
    `Desktop performance regression detected in ${regressed.length} metric(s):`,
  ]
  for (const entry of regressed) {
    lines.push(
      `- ${entry.metricName}: observedMedian=${entry.observedMedian.toFixed(2)} ${entry.unit} > threshold=${entry.threshold.toFixed(2)} ${entry.unit} `
      + `(baseline=${entry.baselineMedian.toFixed(2)} ${entry.unit}, MAD=${entry.observedMad.toFixed(2)} ${entry.unit}, IQR=${entry.iqr.toFixed(2)} ${entry.unit}, noisyRun=${String(entry.noisyRun)})`,
    )
    lines.push(`  rawSamples (${entry.rawSamples.length}): [${entry.rawSamples.map((value) => Number(value.toFixed(2))).join(', ')}]`)
    if (entry.processBreakdown.length > 0) {
      lines.push('  processMemoryBreakdown:')
      for (const proc of entry.processBreakdown) {
        const rss = typeof proc.vmRssMiB === 'number' ? proc.vmRssMiB.toFixed(2) : 'n/a'
        const hwm = typeof proc.vmHwmMiB === 'number' ? proc.vmHwmMiB.toFixed(2) : 'n/a'
        lines.push(`    - pid=${proc.pid} ppid=${proc.ppid} name=${proc.name} VmRSS=${rss} MiB VmHWM=${hwm} MiB`)
      }
    }
  }
  return lines.join('\n')
}
