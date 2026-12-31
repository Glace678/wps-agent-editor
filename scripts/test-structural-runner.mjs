// Verifies the controlled multi-process worker pool in scripts/run-structural-tests.mjs:
// - Concurrency calculation (CPU + memory bounds, valid overrides, fail-fast on invalid env)
// - Longest-first priority ordering without duplicates or drops
// - Fault injection parity between serial (concurrency=1) and concurrent (concurrency=3) modes:
//   passing assertions, assertion failure (exit 1), zero-assertion silent exit (exit 0 without
//   STRUCTURAL_OK), and timeout SIGKILL
// - SIGTERM cleanup of in-flight child processes (no orphan Node processes left behind)
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  orderTestsForPool,
  parseAssertionCount,
  parseCliArgs,
  requiresIsolatedProcess,
  resolveCompileCacheDir,
  resolveConcurrency,
  runStructuralTests,
  WORKER_MEMORY_BUDGET_BYTES,
} from './run-structural-tests.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const runnerModuleUrl = pathToFileURL(path.join(root, 'scripts', 'run-structural-tests.mjs')).href

// 1. Concurrency resolution: CPU + memory bounds and fail-fast env validation.
assert.equal(
  resolveConcurrency({
    envValue: undefined,
    availableParallelism: 4,
    totalMemBytes: 8 * 1024 * 1024 * 1024,
  }),
  4,
)
assert.equal(
  resolveConcurrency({
    envValue: undefined,
    availableParallelism: 16,
    totalMemBytes: 2 * 1024 * 1024 * 1024,
  }),
  Math.floor((2 * 1024 * 1024 * 1024) / WORKER_MEMORY_BUDGET_BYTES),
)
assert.equal(
  resolveConcurrency({
    envValue: undefined,
    availableParallelism: 4,
    totalMemBytes: 256 * 1024 * 1024,
  }),
  1,
)
assert.equal(
  resolveConcurrency({
    envValue: '1',
    availableParallelism: 8,
    totalMemBytes: 16 * 1024 * 1024 * 1024,
  }),
  1,
)
assert.equal(
  resolveConcurrency({
    envValue: ' 3 ',
    availableParallelism: 8,
    totalMemBytes: 16 * 1024 * 1024 * 1024,
  }),
  3,
)

for (const bad of ['', '   ', '0', '-1', '1.5', 'abc', '2abc', 'NaN', 'Infinity']) {
  assert.throws(
    () => resolveConcurrency({ envValue: bad, availableParallelism: 4, totalMemBytes: 8e9 }),
    /Invalid WAE_STRUCTURAL_CONCURRENCY/,
    `expected invalid concurrency value ${JSON.stringify(bad)} to throw`,
  )
}

// 2. Priority ordering preserves all tests with priority items first.
assert.deepEqual(
  orderTestsForPool(['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs'], ['c.mjs', 'missing.mjs', 'a.mjs', 'c.mjs']),
  ['c.mjs', 'a.mjs', 'b.mjs', 'd.mjs'],
)

// 3. Assertion marker parsing, compile cache path resolution, and CLI parsing.
assert.equal(parseAssertionCount('hello\nSTRUCTURAL_OK: 42 assertions\n'), 42)
assert.equal(parseAssertionCount('no marker here'), 0)

assert.equal(
  resolveCompileCacheDir({}, '/repo', 'v22.23.5'),
  path.join('/repo', 'node_modules', '.cache', 'structural-compile-cache', 'v22.23.5'),
)
assert.equal(
  resolveCompileCacheDir({ NODE_COMPILE_CACHE: ' /tmp/custom-cache ' }, '/repo', 'v22.23.5'),
  '/tmp/custom-cache',
)
assert.equal(
  resolveCompileCacheDir({ WAE_DISABLE_COMPILE_CACHE: '1' }, '/repo', 'v22.23.5'),
  null,
)

assert.deepEqual(parseCliArgs([]), {
  isolated: process.env.WAE_STRUCTURAL_ISOLATED === '1',
  concurrencyOverride: undefined,
  order: 'default',
})
assert.deepEqual(parseCliArgs(['--isolated', '--concurrency=2', '--order=reverse']), {
  isolated: true,
  concurrencyOverride: '2',
  order: 'reverse',
})
assert.throws(() => parseCliArgs(['--order=invalid']), /Invalid --order/)
assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown option/)

// 4. Fault injection parity: serial vs concurrent modes.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-structural-runner-'))
try {
  fs.writeFileSync(
    path.join(tempDir, 'case-pass-a.mjs'),
    "import assert from 'node:assert/strict'\nassert.equal(1 + 1, 2)\nassert.equal(2 + 2, 4)\n",
  )
  fs.writeFileSync(
    path.join(tempDir, 'case-pass-b.mjs'),
    "import assert from 'node:assert/strict'\nassert.ok(true)\n",
  )
  fs.writeFileSync(
    path.join(tempDir, 'case-fail-assert.mjs'),
    "import assert from 'node:assert/strict'\nassert.equal(1, 2, 'deliberate assertion failure')\n",
  )
  fs.writeFileSync(
    path.join(tempDir, 'case-zero-assert.mjs'),
    "console.log('exiting cleanly without running any assertions')\n",
  )
  fs.writeFileSync(
    path.join(tempDir, 'case-timeout.mjs'),
    "setTimeout(() => {}, 30_000)\n",
  )

  fs.writeFileSync(
    path.join(tempDir, 'case-isolated-fail.mjs'),
    "import assert from 'node:assert/strict'\nimport Module from 'node:module'\nconst orig = Module._load\nModule._load = orig\nassert.equal('isolated', 'broken', 'deliberate isolated channel failure')\n",
  )
  fs.writeFileSync(
    path.join(tempDir, 'case-pollute-global.mjs'),
    "import assert from 'node:assert/strict'\nglobalThis.__WAE_LEAK_MARKER__ = 'leaked'\nassert.equal(globalThis.__WAE_LEAK_MARKER__, 'leaked')\n",
  )
  fs.writeFileSync(
    path.join(tempDir, 'case-check-clean-global.mjs'),
    "import assert from 'node:assert/strict'\nassert.equal('__WAE_LEAK_MARKER__' in globalThis, false, 'worker must clean up globalThis between scripts')\n",
  )

  assert.equal(requiresIsolatedProcess(path.join(tempDir, 'case-pass-a.mjs'), 'case-pass-a.mjs'), false)
  assert.equal(requiresIsolatedProcess(path.join(tempDir, 'case-isolated-fail.mjs'), 'case-isolated-fail.mjs'), true)

  const fixtureTests = [
    'case-pass-a.mjs',
    'case-pollute-global.mjs',
    'case-check-clean-global.mjs',
    'case-fail-assert.mjs',
    'case-zero-assert.mjs',
    'case-timeout.mjs',
    'case-isolated-fail.mjs',
    'case-pass-b.mjs',
  ]

  const commonOpts = {
    tests: fixtureTests,
    scriptsDir: tempDir,
    needsTsxSet: new Set(),
    priorityList: ['case-pass-b.mjs'],
    timeoutMs: 800,
    quiet: true,
    registerSignalHandlers: false,
  }

  const serialIsolatedSummary = await runStructuralTests({ ...commonOpts, concurrency: 1, isolated: true })
  const serialHybridSummary = await runStructuralTests({ ...commonOpts, concurrency: 1, isolated: false })
  const concurrentHybridSummary = await runStructuralTests({ ...commonOpts, concurrency: 3, isolated: false })

  for (const summary of [serialIsolatedSummary, serialHybridSummary, concurrentHybridSummary]) {
    assert.equal(summary.passedCount, 4)
    assert.equal(summary.failedCount, 4)
    assert.equal(summary.totalAssertions, 5)
    assert.deepEqual(
      summary.failed.map((f) => f.name),
      ['case-fail-assert.mjs', 'case-zero-assert.mjs', 'case-timeout.mjs', 'case-isolated-fail.mjs'],
    )
    const byName = new Map(summary.failed.map((f) => [f.name, f]))
    assert.match(byName.get('case-fail-assert.mjs').reason, /exit 1/)
    assert.match(byName.get('case-fail-assert.mjs').stderr, /deliberate assertion failure/)
    assert.match(byName.get('case-zero-assert.mjs').reason, /missing STRUCTURAL_OK marker/)
    assert.equal(byName.get('case-timeout.mjs').timedOut, true)
    assert.match(byName.get('case-timeout.mjs').reason, /timed out after 800ms \(SIGKILL\)/)
    assert.match(byName.get('case-isolated-fail.mjs').reason, /exit 1/)
    assert.match(byName.get('case-isolated-fail.mjs').stderr, /deliberate isolated channel failure/)
  }

  // Verify hybrid routing actually used pooled workers for safe scripts and
  // isolated processes for Module._load scripts.
  const hybridByName = new Map(serialHybridSummary.results.map((r) => [r.name, r]))
  assert.equal(hybridByName.get('case-pass-a.mjs').mode, 'pooled')
  assert.equal(hybridByName.get('case-fail-assert.mjs').mode, 'pooled')
  assert.equal(hybridByName.get('case-zero-assert.mjs').mode, 'pooled')
  assert.equal(hybridByName.get('case-timeout.mjs').mode, 'pooled')
  assert.equal(hybridByName.get('case-isolated-fail.mjs').mode, 'isolated')
  assert.equal(serialIsolatedSummary.isolatedCount, fixtureTests.length)
  assert.equal(serialIsolatedSummary.pooledCount, 0)

  assert.equal(concurrentHybridSummary.passedCount, serialIsolatedSummary.passedCount)
  assert.equal(concurrentHybridSummary.failedCount, serialIsolatedSummary.failedCount)
  assert.equal(concurrentHybridSummary.totalAssertions, serialIsolatedSummary.totalAssertions)
  assert.deepEqual(
    concurrentHybridSummary.failed.map((f) => f.name),
    serialIsolatedSummary.failed.map((f) => f.name),
  )

  // 5. SIGTERM cleanup: parent exits cleanly and leaves no orphan child process.
  const pidFile = path.join(tempDir, 'child.pid')
  fs.writeFileSync(
    path.join(tempDir, 'case-sleep-pid.mjs'),
    `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))\nsetTimeout(() => {}, 30_000)\n`,
  )
  const driverScript = path.join(tempDir, 'driver.mjs')
  fs.writeFileSync(
    driverScript,
    `import { runStructuralTests } from ${JSON.stringify(runnerModuleUrl)}
const summary = await runStructuralTests({
  tests: ['case-sleep-pid.mjs'],
  scriptsDir: ${JSON.stringify(tempDir)},
  needsTsxSet: new Set(),
  priorityList: [],
  concurrency: 1,
  timeoutMs: 30_000,
  quiet: true,
})
if (summary.abortedSignal) process.exit(143)
process.exit(0)
`,
  )

  const driver = spawn(process.execPath, [driverScript], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const deadline = Date.now() + 5_000
  while (!fs.existsSync(pidFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.equal(fs.existsSync(pidFile), true, 'child fixture did not write its PID in time')
  const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
  assert.ok(Number.isInteger(childPid) && childPid > 0)

  driver.kill('SIGTERM')
  const driverExit = await new Promise((resolve) => {
    driver.on('close', (code, signal) => resolve({ code, signal }))
  })
  assert.ok(driverExit.code !== 0 || driverExit.signal !== null)

  // Give the OS a brief moment to reap the SIGKILLed child process.
  await new Promise((r) => setTimeout(r, 100))
  let childStillAlive = true
  try {
    process.kill(childPid, 0)
  } catch (err) {
    if (err && err.code === 'ESRCH') {
      childStillAlive = false
    } else {
      throw err
    }
  }
  assert.equal(childStillAlive, false, `orphan child process ${childPid} survived SIGTERM`)
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true })
}
