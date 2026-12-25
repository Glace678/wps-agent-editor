import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import esbuild from 'esbuild'

const EDITOR_PRELOAD_URL = new URL(
  '../src/lightweight-office/utils/editor-preload.ts',
  import.meta.url,
)

const EDITOR_SPECIFIER_TO_KIND = {
  '../editors/WordEditor': 'word',
  '../editors/ExcelEditor': 'excel',
  '../editors/PresentationViewer': 'slide',
  '../editors/PdfViewer': 'pdf',
  '../editors/CodeEditor': 'code',
  '../editors/TextEditor': 'text',
}

function stubGetDocKind(filePath) {
  const lower = String(filePath).toLowerCase()
  if (lower.endsWith('.docx') || lower.endsWith('.doc') || lower.endsWith('.odt')) return 'word'
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls') || lower.endsWith('.csv') || lower.endsWith('.ods')) return 'excel'
  if (lower.endsWith('.pptx') || lower.endsWith('.ppt') || lower.endsWith('.odp')) return 'slide'
  if (lower.endsWith('.pdf')) return 'pdf'
  if (lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.js') || lower.endsWith('.json')) return 'code'
  if (lower.endsWith('.txt') || lower.endsWith('.md') || lower.endsWith('.log')) return 'text'
  return 'unknown'
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}

let instanceCounter = 0

async function createPreloadHarness({ withIdleCallback = true, resizing = false } = {}) {
  const saved = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    requestIdleCallback: globalThis.requestIdleCallback,
    cancelIdleCallback: globalThis.cancelIdleCallback,
    hasRequestIdleCallback: Object.prototype.hasOwnProperty.call(globalThis, 'requestIdleCallback'),
    hasCancelIdleCallback: Object.prototype.hasOwnProperty.call(globalThis, 'cancelIdleCallback'),
    document: globalThis.document,
    hasDocument: Object.prototype.hasOwnProperty.call(globalThis, 'document'),
  }

  let now = 0
  let nextTimerId = 1
  const timers = new Map()
  let nextIdleId = 1
  const idleCallbacks = new Map()
  let isResizing = resizing

  let activeLoads = 0
  let peakConcurrency = 0
  const loadCalls = []
  const pendingByKind = new Map()

  globalThis.setTimeout = (fn, delay = 0) => {
    const id = nextTimerId++
    timers.set(id, { id, fn, runAt: now + Math.max(0, Number(delay) || 0) })
    return id
  }
  globalThis.clearTimeout = (id) => {
    timers.delete(id)
  }

  if (withIdleCallback) {
    globalThis.requestIdleCallback = (fn, opts) => {
      const id = nextIdleId++
      idleCallbacks.set(id, { id, fn, timeout: opts?.timeout })
      return id
    }
    globalThis.cancelIdleCallback = (id) => {
      idleCallbacks.delete(id)
    }
  } else {
    delete globalThis.requestIdleCallback
    delete globalThis.cancelIdleCallback
  }

  globalThis.document = {
    querySelector(selector) {
      if (selector === '[data-panel-resizing="true"]') {
        return isResizing ? { dataset: { panelResizing: 'true' } } : null
      }
      return null
    },
  }

  const harnessKey = `__editorPreloadHarness_${++instanceCounter}`
  globalThis[harnessKey] = {
    getDocKind: stubGetDocKind,
    loadEditor(specifier) {
      const kind = EDITOR_SPECIFIER_TO_KIND[specifier]
      if (!kind) {
        throw new Error(`Unexpected editor specifier: ${specifier}`)
      }
      const deferred = createDeferred()
      activeLoads += 1
      if (activeLoads > peakConcurrency) {
        peakConcurrency = activeLoads
      }
      const record = { kind, deferred, settled: false }
      loadCalls.push(record)
      const list = pendingByKind.get(kind) ?? []
      list.push(record)
      pendingByKind.set(kind, list)
      return deferred.promise.finally(() => {
        activeLoads -= 1
        record.settled = true
      })
    },
  }

  const rawSource = readFileSync(EDITOR_PRELOAD_URL, 'utf8')
  const { code } = esbuild.transformSync(rawSource, {
    loader: 'ts',
    format: 'esm',
    target: 'es2022',
  })

  const rewritten = code
    .replace(
      /import\s*\{\s*getDocKind\s*\}\s*from\s*['"]\.\/file-io['"];?/,
      `const { getDocKind } = globalThis[${JSON.stringify(harnessKey)}];`,
    )
    .replace(
      /import\(\s*(['"]\.\.\/editors\/[^'"]+['"])\s*\)/g,
      `globalThis[${JSON.stringify(harnessKey)}].loadEditor($1)`,
    )

  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(`${rewritten}\n// instance ${instanceCounter}`).toString('base64')}`
  )

  function advanceTimersBy(ms) {
    const target = now + ms
    while (true) {
      let earliest = null
      for (const entry of timers.values()) {
        if (entry.runAt <= target && (!earliest || entry.runAt < earliest.runAt || (entry.runAt === earliest.runAt && entry.id < earliest.id))) {
          earliest = entry
        }
      }
      if (!earliest) break
      timers.delete(earliest.id)
      now = earliest.runAt
      earliest.fn()
    }
    now = target
  }

  function flushIdleCallbacks() {
    const entries = [...idleCallbacks.values()]
    idleCallbacks.clear()
    for (const entry of entries) {
      entry.fn({ didTimeout: false, timeRemaining: () => 50 })
    }
  }

  async function resolveLoad(kind) {
    const list = pendingByKind.get(kind)
    const entry = list?.find((item) => !item.settled)
    assert.ok(entry, `Expected an in-flight load for ${kind}`)
    entry.deferred.resolve({ default: () => null })
    await flushMicrotasks()
  }

  async function rejectLoad(kind, err = new Error(`boom:${kind}`)) {
    const list = pendingByKind.get(kind)
    const entry = list?.find((item) => !item.settled)
    assert.ok(entry, `Expected an in-flight load for ${kind}`)
    entry.deferred.reject(err)
    await flushMicrotasks()
  }

  function restore() {
    delete globalThis[harnessKey]
    globalThis.setTimeout = saved.setTimeout
    globalThis.clearTimeout = saved.clearTimeout
    if (saved.hasRequestIdleCallback) {
      globalThis.requestIdleCallback = saved.requestIdleCallback
    } else {
      delete globalThis.requestIdleCallback
    }
    if (saved.hasCancelIdleCallback) {
      globalThis.cancelIdleCallback = saved.cancelIdleCallback
    } else {
      delete globalThis.cancelIdleCallback
    }
    if (saved.hasDocument) {
      globalThis.document = saved.document
    } else {
      delete globalThis.document
    }
  }

  return {
    mod,
    setResizing(next) {
      isResizing = next
    },
    advanceTimersBy,
    flushIdleCallbacks,
    resolveLoad,
    rejectLoad,
    getLoadKinds() {
      return loadCalls.map((call) => call.kind)
    },
    getPeakConcurrency() {
      return peakConcurrency
    },
    getActiveLoads() {
      return activeLoads
    },
    getPendingTimerCount() {
      return timers.size
    },
    getPendingIdleCount() {
      return idleCallbacks.size
    },
    restore,
  }
}

test('4-type pointer sweep during active resize launches zero hover imports', async () => {
  const h = await createPreloadHarness({ withIdleCallback: true, resizing: true })
  try {
    const files = ['report.docx', 'budget.xlsx', 'manual.pdf', 'app.ts']
    for (const file of files) {
      h.mod.scheduleHoverEditorPreload(file)
      h.advanceTimersBy(120)
      h.flushIdleCallbacks()
    }
    assert.deepEqual(h.getLoadKinds(), [])
    assert.equal(h.getPeakConcurrency(), 0)

    // Also verify resize starting mid-dwell or mid-idle blocks the hover start.
    h.setResizing(false)
    h.mod.scheduleHoverEditorPreload('report.docx')
    h.advanceTimersBy(80)
    assert.equal(h.getPendingIdleCount(), 1)
    h.setResizing(true)
    h.flushIdleCallbacks()
    assert.deepEqual(h.getLoadKinds(), [])
  } finally {
    h.restore()
  }
})

test('hover preload waits for idle callback and respects concurrency cap of 1 across a 4-type sweep', async () => {
  const h = await createPreloadHarness({ withIdleCallback: true, resizing: false })
  try {
    // Dwell alone must not start the import before idle fires.
    h.mod.scheduleHoverEditorPreload('report.docx')
    h.advanceTimersBy(80)
    assert.deepEqual(h.getLoadKinds(), [])
    assert.equal(h.getPendingIdleCount(), 1)

    // Idle starts the first speculative import.
    h.flushIdleCallbacks()
    assert.deepEqual(h.getLoadKinds(), ['word'])
    assert.equal(h.getActiveLoads(), 1)

    // Sweep across excel, pdf, and code while word is still loading.
    for (const file of ['budget.xlsx', 'manual.pdf', 'app.ts']) {
      h.mod.scheduleHoverEditorPreload(file)
      h.advanceTimersBy(80)
      h.flushIdleCallbacks()
    }

    // Peak hover concurrency must remain 1; intermediate kinds were replaced in the single-slot queue.
    assert.deepEqual(h.getLoadKinds(), ['word'])
    assert.equal(h.getPeakConcurrency(), 1)

    // Completing word drains only the latest queued speculative kind (code) on the next idle slice.
    await h.resolveLoad('word')
    assert.deepEqual(h.getLoadKinds(), ['word'])
    h.flushIdleCallbacks()
    assert.deepEqual(h.getLoadKinds(), ['word', 'code'])
    assert.equal(h.getPeakConcurrency(), 1)
  } finally {
    h.restore()
  }
})

test('cancelHoverEditorPreload cancels dwell timers, idle callbacks, and queued speculative kinds', async () => {
  const h = await createPreloadHarness({ withIdleCallback: true, resizing: false })
  try {
    // 1. Cancel during dwell timer.
    h.mod.scheduleHoverEditorPreload('report.docx')
    h.mod.cancelHoverEditorPreload()
    h.advanceTimersBy(200)
    h.flushIdleCallbacks()
    assert.deepEqual(h.getLoadKinds(), [])

    // 2. Cancel during pending idle callback.
    h.mod.scheduleHoverEditorPreload('report.docx')
    h.advanceTimersBy(80)
    assert.equal(h.getPendingIdleCount(), 1)
    h.mod.cancelHoverEditorPreload()
    assert.equal(h.getPendingIdleCount(), 0)
    h.flushIdleCallbacks()
    assert.deepEqual(h.getLoadKinds(), [])

    // 3. Cancel queued-but-unstarted speculative kind while another hover load is in flight.
    h.mod.scheduleHoverEditorPreload('report.docx')
    h.advanceTimersBy(80)
    h.flushIdleCallbacks()
    assert.deepEqual(h.getLoadKinds(), ['word'])

    h.mod.scheduleHoverEditorPreload('budget.xlsx')
    h.advanceTimersBy(80)
    h.flushIdleCallbacks()
    assert.deepEqual(h.getLoadKinds(), ['word'])

    h.mod.cancelHoverEditorPreload()
    await h.resolveLoad('word')
    h.advanceTimersBy(200)
    h.flushIdleCallbacks()
    assert.deepEqual(h.getLoadKinds(), ['word'])
  } finally {
    h.restore()
  }
})

test('preloadEditorForPath executes immediately and promotes queued hover kinds without duplicating', async () => {
  const h = await createPreloadHarness({ withIdleCallback: true, resizing: true })
  try {
    // Immediate even during active panel resize.
    h.mod.preloadEditorForPath('manual.pdf')
    assert.deepEqual(h.getLoadKinds(), ['pdf'])
    await h.resolveLoad('pdf')

    // Start a speculative hover load for word, queue excel behind it, then explicitly open excel.
    h.setResizing(false)
    h.mod.scheduleHoverEditorPreload('report.docx')
    h.advanceTimersBy(80)
    h.flushIdleCallbacks()
    assert.deepEqual(h.getLoadKinds(), ['pdf', 'word'])

    h.mod.scheduleHoverEditorPreload('budget.xlsx')
    h.advanceTimersBy(80)
    h.flushIdleCallbacks()
    assert.deepEqual(h.getLoadKinds(), ['pdf', 'word'])

    // Explicit open promotes queued excel immediately.
    h.mod.preloadEditorForPath('budget.xlsx')
    assert.deepEqual(h.getLoadKinds(), ['pdf', 'word', 'excel'])

    // Settling both loads must not trigger a duplicate excel import.
    await h.resolveLoad('word')
    h.advanceTimersBy(200)
    h.flushIdleCallbacks()
    await h.resolveLoad('excel')
    assert.deepEqual(h.getLoadKinds(), ['pdf', 'word', 'excel'])
  } finally {
    h.restore()
  }
})

test('falls back to setTimeout when requestIdleCallback is unavailable and retries failed loads', async () => {
  const h = await createPreloadHarness({ withIdleCallback: false, resizing: false })
  try {
    // Fallback timer is cancellable before firing.
    h.mod.scheduleHoverEditorPreload('report.docx')
    h.advanceTimersBy(80)
    assert.deepEqual(h.getLoadKinds(), [])
    assert.equal(h.getPendingTimerCount(), 1)
    h.mod.cancelHoverEditorPreload()
    assert.equal(h.getPendingTimerCount(), 0)
    h.advanceTimersBy(200)
    assert.deepEqual(h.getLoadKinds(), [])

    // When not cancelled, fallback timer starts the hover load.
    h.mod.scheduleHoverEditorPreload('report.docx')
    h.advanceTimersBy(80)
    assert.deepEqual(h.getLoadKinds(), [])
    h.advanceTimersBy(100)
    assert.deepEqual(h.getLoadKinds(), ['word'])

    // Failed import can be retried cleanly without blocking future opens.
    await h.rejectLoad('word')
    h.mod.preloadEditorForPath('report.docx')
    assert.deepEqual(h.getLoadKinds(), ['word', 'word'])
    await h.resolveLoad('word')
  } finally {
    h.restore()
  }
})
