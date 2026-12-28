import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLinuxTauriHarness } from './lib/webdriver.mjs'
import {
  collectPendingRealDeviceChecks,
  DESKTOP_SMOKE_SCENARIOS,
  getScenarioById,
  getScenariosByPrGroup,
} from './scenarios/index.mjs'

function parseCliArgs(argv) {
  const parsed = {
    list: false,
    scenarioId: null,
    prGroup: null,
    binaryPath: null,
    reportPath: null,
    keepTempDir: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--list') {
      parsed.list = true
    } else if (arg === '--keep-temp-dir') {
      parsed.keepTempDir = true
    } else if (arg === '--scenario') {
      parsed.scenarioId = argv[index + 1] ?? null
      index += 1
    } else if (arg === '--pr-group') {
      parsed.prGroup = argv[index + 1] ?? null
      index += 1
    } else if (arg === '--binary') {
      parsed.binaryPath = argv[index + 1] ?? null
      index += 1
    } else if (arg === '--report') {
      parsed.reportPath = argv[index + 1] ?? null
      index += 1
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  return parsed
}

export function resolveSelectedScenarios({ scenarioId = null, prGroup = null } = {}) {
  if (scenarioId) {
    const matched = getScenarioById(scenarioId)
    if (!matched) {
      throw new Error(`Unknown desktop-smoke scenario: ${scenarioId}`)
    }
    return [matched]
  }
  if (prGroup) {
    const matched = getScenariosByPrGroup(prGroup)
    if (matched.length === 0) {
      throw new Error(`Unknown desktop-smoke PR group: ${prGroup}`)
    }
    return matched
  }
  return [...DESKTOP_SMOKE_SCENARIOS].sort((left, right) => left.riskPriority - right.riskPriority)
}

export async function runRegisteredScenarios(harness, options = {}) {
  const selected = resolveSelectedScenarios({
    scenarioId: options.scenarioId ?? null,
    prGroup: options.prGroup ?? null,
  })
  const results = []
  let failedCount = 0

  for (const scenario of selected) {
    try {
      const result = await scenario.run(harness, {
        repoRoot: options.repoRoot,
        baseTempDir: options.baseTempDir,
        keepTempDir: options.keepTempDir === true,
        timeoutMs: options.timeoutMs,
      })
      results.push(result)
    } catch (error) {
      failedCount += 1
      results.push({
        id: scenario.id,
        prGroup: scenario.prGroup,
        riskPriority: scenario.riskPriority,
        status: 'failed',
        platform: process.platform,
        errorMessage: error instanceof Error ? error.message : String(error),
        pendingRealDeviceChecks: scenario.pendingRealDeviceChecks,
      })
    }
  }

  return {
    schemaVersion: 1,
    harnessKind: harness.kind,
    platform: process.platform,
    ok: failedCount === 0,
    totalScenarios: selected.length,
    passedScenarios: selected.length - failedCount,
    failedScenarios: failedCount,
    results,
    pendingRealDeviceChecks: collectPendingRealDeviceChecks(selected),
  }
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2))
  if (args.list) {
    const listing = DESKTOP_SMOKE_SCENARIOS.map((scenario) => ({
      riskPriority: scenario.riskPriority,
      prGroup: scenario.prGroup,
      id: scenario.id,
      title: scenario.title,
      pendingRealDeviceChecks: scenario.pendingRealDeviceChecks.map((item) => ({
        id: item.id,
        status: item.status,
      })),
    }))
    console.log(JSON.stringify(listing, null, 2))
    return
  }

  const harness = createLinuxTauriHarness({
    binaryPath: args.binaryPath,
  })
  const report = await runRegisteredScenarios(harness, {
    scenarioId: args.scenarioId,
    prGroup: args.prGroup,
    keepTempDir: args.keepTempDir,
  })

  if (args.reportPath) {
    const resolvedReportPath = path.resolve(args.reportPath)
    fs.mkdirSync(path.dirname(resolvedReportPath), { recursive: true })
    fs.writeFileSync(resolvedReportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }

  console.log(JSON.stringify(report, null, 2))
  if (!report.ok) {
    process.exit(1)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exit(1)
  })
}
