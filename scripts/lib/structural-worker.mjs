// Controlled long-lived worker process for scripts/run-structural-tests.mjs.
//
// Spawned with `--import tsx --import <structural-assert-register.mjs>` and an
// IPC channel. Executes one script at a time via dynamic `import()`, reusing
// V8/tsx/jsdom/React module caches across safe scripts while preserving strict
// per-script assertion counting, stdout/stderr attribution, process.exit
// interception, JSDOM/globalThis cleanup, and RSS-bounded recycling.
import { createRequire } from 'node:module'
import { formatWithOptions } from 'node:util'
import { pathToFileURL } from 'node:url'

const ASSERT_STATE_SYMBOL = Symbol.for('wae.structuralAssertState')
const assertState = globalThis[ASSERT_STATE_SYMBOL]
if (!assertState) {
  throw new Error('structural-worker.mjs requires --import structural-assert-register.mjs')
}
assertState.pooled = true

const cjsRequire = createRequire(import.meta.url)

// Capture immutable references to real process streams and exit before any
// test script runs.
const origStdoutWrite = process.stdout.write.bind(process.stdout)
const origStderrWrite = process.stderr.write.bind(process.stderr)
const origProcessExit = process.exit.bind(process)

// Snapshot baseline globalThis keys & descriptors so any globals added or
// mutated by a test script (e.g. JSDOM window/document/navigator/HTMLElement)
// are restored between scripts.
const baselineNames = new Set(Object.getOwnPropertyNames(globalThis))
const baselineSymbols = new Set(Object.getOwnPropertySymbols(globalThis))
const baselineDescriptors = new Map()
for (const key of baselineNames) {
  const desc = Object.getOwnPropertyDescriptor(globalThis, key)
  if (desc && desc.configurable) {
    baselineDescriptors.set(key, desc)
  }
}

class WorkerScriptExit extends Error {
  constructor(code) {
    super(`Script invoked process.exit(${code})`)
    this.name = 'WorkerScriptExit'
    this.exitCode = code
  }
}

function formatError(err) {
  if (err instanceof Error) {
    return `${err.stack || err.message}\n`
  }
  return `${formatWithOptions({ colors: false }, err)}\n`
}

function normalizeChunk(chunk, encoding) {
  if (typeof chunk === 'string') return chunk
  if (Buffer.isBuffer(chunk)) return chunk.toString(typeof encoding === 'string' ? encoding : 'utf8')
  if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString(typeof encoding === 'string' ? encoding : 'utf8')
  return String(chunk)
}

function cleanupGlobals() {
  // Close any JSDOM window left on globalThis before restoring globals.
  try {
    const win = globalThis.window
    if (win && typeof win.close === 'function') {
      win.close()
    }
  } catch {
    // Best-effort JSDOM cleanup.
  }

  for (const key of Object.getOwnPropertyNames(globalThis)) {
    if (!baselineNames.has(key) && !key.startsWith('$libmupdf_')) {
      const desc = Object.getOwnPropertyDescriptor(globalThis, key)
      if (desc && desc.configurable) {
        try {
          Reflect.deleteProperty(globalThis, key)
        } catch {
          // Ignore non-deletable properties.
        }
      }
    }
  }

  for (const sym of Object.getOwnPropertySymbols(globalThis)) {
    if (!baselineSymbols.has(sym)) {
      const desc = Object.getOwnPropertyDescriptor(globalThis, sym)
      if (desc && desc.configurable) {
        try {
          Reflect.deleteProperty(globalThis, sym)
        } catch {
          // Ignore non-deletable symbols.
        }
      }
    }
  }

  for (const [key, desc] of baselineDescriptors) {
    try {
      const current = Object.getOwnPropertyDescriptor(globalThis, key)
      if (
        !current
        || current.value !== desc.value
        || current.get !== desc.get
        || current.set !== desc.set
      ) {
        Object.defineProperty(globalThis, key, desc)
      }
    } catch {
      // Ignore properties that cannot be redefined.
    }
  }

  process.exitCode = undefined
}

let running = false

function executeScript({ id, scriptPath, maxRssBytes }) {
  if (running) {
    throw new Error('structural-worker received overlapping run request')
  }
  running = true
  assertState.count = 0
  process.exitCode = undefined

  let stdoutBuf = ''
  let stderrBuf = ''
  let settled = false

  function makeWriter(append) {
    return function interceptedWrite(chunk, encodingOrCb, maybeCb) {
      const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined
      const cb = typeof encodingOrCb === 'function' ? encodingOrCb : maybeCb
      append(normalizeChunk(chunk, encoding))
      if (typeof cb === 'function') {
        cb()
      }
      return true
    }
  }

  process.stdout.write = makeWriter((text) => { stdoutBuf += text })
  process.stderr.write = makeWriter((text) => { stderrBuf += text })

  function settle(exitCode, forceRecycle) {
    if (settled) return
    settled = true

    process.off('beforeExit', onBeforeExit)
    process.off('uncaughtException', onUncaughtException)
    process.off('unhandledRejection', onUnhandledRejection)
    process.stdout.write = origStdoutWrite
    process.stderr.write = origStderrWrite
    process.exit = origProcessExit

    if (process.channel && typeof process.channel.ref === 'function') {
      process.channel.ref()
    }

    const assertionCount = assertState.count
    if (exitCode === 0 && assertionCount > 0) {
      stdoutBuf += `STRUCTURAL_OK: ${assertionCount} assertions\n`
    }

    cleanupGlobals()

    const rssBytes = process.memoryUsage().rss
    const recycle = Boolean(forceRecycle || exitCode !== 0 || (maxRssBytes > 0 && rssBytes > maxRssBytes))
    running = false

    const payload = {
      type: 'result',
      id,
      exitCode,
      assertionCount,
      stdout: stdoutBuf,
      stderr: stderrBuf,
      rssBytes,
      recycle,
    }

    if (recycle) {
      process.send(payload, () => {
        origProcessExit(0)
      })
    } else {
      process.send(payload)
    }
  }

  function onBeforeExit() {
    const code = typeof process.exitCode === 'number' ? process.exitCode : 0
    settle(code, false)
  }

  function onUncaughtException(err) {
    if (err instanceof WorkerScriptExit) {
      settle(err.exitCode, true)
      return
    }
    stderrBuf += formatError(err)
    settle(1, true)
  }

  function onUnhandledRejection(reason) {
    if (reason instanceof WorkerScriptExit) {
      settle(reason.exitCode, true)
      return
    }
    stderrBuf += formatError(reason)
    settle(1, true)
  }

  process.exit = (code) => {
    const numericCode = code === undefined
      ? (typeof process.exitCode === 'number' ? process.exitCode : 0)
      : Number(code) || 0
    // Settle immediately and recycle the worker so any lingering timers or
    // in-flight async work from the script cannot leak into future runs.
    settle(numericCode, true)
    throw new WorkerScriptExit(numericCode)
  }

  process.once('beforeExit', onBeforeExit)
  process.on('uncaughtException', onUncaughtException)
  process.on('unhandledRejection', onUnhandledRejection)

  // Clear CJS cache entry for the script itself in case the same fixture path
  // is re-executed across runs.
  try {
    delete cjsRequire.cache[scriptPath]
  } catch {
    // Ignore if not in CJS cache.
  }

  // Unref the IPC channel while the script runs so Node emits `beforeExit`
  // as soon as the script's own event loop (sync + top-level await + unawaited
  // `main()` promises/timers) drains.
  if (process.channel && typeof process.channel.unref === 'function') {
    process.channel.unref()
  }

  const moduleUrl = `${pathToFileURL(scriptPath).href}?waeRun=${id}`
  import(moduleUrl).catch((err) => {
    if (err instanceof WorkerScriptExit) {
      settle(err.exitCode, true)
      return
    }
    stderrBuf += formatError(err)
    settle(1, true)
  })
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'run') {
    executeScript(msg)
  } else if (msg.type === 'shutdown') {
    origProcessExit(0)
  }
})

process.on('disconnect', () => {
  origProcessExit(0)
})

if (typeof process.send === 'function') {
  process.send({ type: 'ready', pid: process.pid })
}
