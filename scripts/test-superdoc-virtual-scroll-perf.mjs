import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const chunksDir = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')
const layoutChunks = readdirSync(chunksDir)
  .filter((name) => /^src-.*\.(?:es\.js|cjs)$/.test(name))
  .sort()

assert.equal(layoutChunks.length, 2, 'expected ESM and CJS superdoc layout chunks')

for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8').replace(/\r\n/g, '\n')

  // 1. bottomSpacerEl tail-node guard
  assert.ok(
    source.includes('if (this.mount.lastChild !== this.bottomSpacerEl)'),
    `${chunkName}: missing bottomSpacerEl lastChild guard`,
  )
  assert.ok(
    !source.includes('\n\t\tthis.mount.appendChild(this.bottomSpacerEl);\n'),
    `${chunkName}: unconditional bottomSpacerEl append must be removed`,
  )

  // 2. Scroll-idle DomPositionIndexObserverManager + ensureFreshIndex guardrails
  assert.ok(
    source.includes('markStaleAndDebounceScroll()'),
    `${chunkName}: missing markStaleAndDebounceScroll`,
  )
  assert.ok(
    source.includes('deferScrollIdleIfStale()'),
    `${chunkName}: missing deferScrollIdleIfStale`,
  )
  assert.ok(
    source.includes('flushIfStale(options)'),
    `${chunkName}: missing flushIfStale`,
  )
  assert.ok(
    source.includes('#ensureFreshIndex(options)'),
    `${chunkName}: missing #ensureFreshIndex`,
  )
  assert.ok(
    source.includes('onVirtualWindowChange: (_mounted, reason) => {'),
    `${chunkName}: missing onVirtualWindowChange hook in #ensurePainter`,
  )
  assert.ok(
    source.includes('addGuard(this.#visibleHost, "pointerdown", onRevealAndEnsureIndex, true);'),
    `${chunkName}: missing pointerdown ensureFreshIndex guard`,
  )
  assert.ok(
    source.includes('addGuard(this.#visibleHost, "keydown", onRevealAndEnsureIndex, true);'),
    `${chunkName}: missing keydown ensureFreshIndex guard`,
  )

  // 3. createLeadingCaretPlugin WeakMap cache
  assert.ok(
    source.includes('const decorationCache = /* @__PURE__ */ new WeakMap();'),
    `${chunkName}: missing WeakMap cache in createLeadingCaretPlugin`,
  )
  assert.ok(
    source.includes('if (doc && decorationCache.has(doc))'),
    `${chunkName}: missing WeakMap cache lookup in createLeadingCaretPlugin`,
  )

  // 4. Same-section read-only header/footer DOM template cache
  assert.ok(
    source.includes('this.decorationTemplateCache = /* @__PURE__ */ new Map();'),
    `${chunkName}: missing decorationTemplateCache initialization`,
  )
  assert.ok(
    source.includes('function hasPerPageNumberTokenInBlock(block)'),
    `${chunkName}: missing hasPerPageNumberTokenInBlock helper`,
  )
  assert.ok(
    source.includes('if (templateKey !== null && this.decorationTemplateCache.has(templateKey))'),
    `${chunkName}: missing decorationTemplateCache reuse branch`,
  )
}

// Executable unit checks against extracted ESM implementations
const esmSource = readFileSync(
  path.join(chunksDir, layoutChunks.find((name) => name.endsWith('.es.js'))),
  'utf8',
).replace(/\r\n/g, '\n')

function extractSlice(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker)
  assert.ok(start >= 0, `start marker not found: ${startMarker}`)
  const end = src.indexOf(endMarker, start)
  assert.ok(end > start, `end marker not found: ${endMarker}`)
  return src.slice(start, end)
}

// Test A: createLeadingCaretPlugin caches DecorationSet per state.doc reference
const leadingCaretCode = extractSlice(
  esmSource,
  'var shouldAddLeadingCaret =',
  'function createDropcapPlugin(',
)
let descendantsCalls = 0
let createdSets = 0
const leadingCaretCtx = vm.createContext({
  document: { createTextNode: (t) => ({ nodeValue: t }) },
  Plugin: class FakePlugin {
    constructor(spec) {
      this.props = spec.props
    }
  },
  Decoration: {
    widget: (pos, toDom, spec) => ({ pos, toDom, spec }),
  },
  DecorationSet: {
    create: (doc, decos) => {
      createdSets += 1
      return { doc, decos }
    },
  },
})
vm.runInContext(`${leadingCaretCode}; globalThis.__createLeadingCaretPlugin = createLeadingCaretPlugin;`, leadingCaretCtx)
const plugin = leadingCaretCtx.__createLeadingCaretPlugin()
const makeDoc = (hasField) => ({
  descendants(fn) {
    descendantsCalls += 1
    fn(
      {
        type: { name: 'paragraph' },
        childCount: hasField ? 1 : 0,
        child: () => ({ type: { name: 'fieldAnnotation' } }),
      },
      0,
    )
  },
})
const docA = makeDoc(true)
const res1 = plugin.props.decorations({ doc: docA })
const res2 = plugin.props.decorations({ doc: docA })
assert.strictEqual(res1, res2, 'repeated decorations(state) for same state.doc must return cached DecorationSet')
assert.equal(descendantsCalls, 1, 'state.doc.descendants must only run once per state.doc reference')
assert.equal(createdSets, 1, 'DecorationSet.create must only run once per state.doc reference')
const docB = makeDoc(false)
const res3 = plugin.props.decorations({ doc: docB })
const res4 = plugin.props.decorations({ doc: docB })
assert.equal(res3, null, 'doc without leading caret paragraphs returns null')
assert.equal(res4, null, 'cached null result is also reused')
assert.equal(descendantsCalls, 2, 'null result for unchanged docB must not re-walk descendants')

// Test B: DomPositionIndexObserverManager scroll-idle debounce & immediate flushIfStale
const observerCode = extractSlice(
  esmSource,
  'var DomPositionIndexObserverManager = class {',
  'function computeSelectionRectsFromDom(',
)
let nextTimerId = 1
const timers = new Map()
let rebuildCount = 0
let lastRebuildOpts = null
const fakeWindow = {
  MutationObserver: class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
    }
    observe() {}
    disconnect() {}
  },
  setTimeout(fn, delay) {
    const id = nextTimerId++
    timers.set(id, { fn, delay })
    return id
  },
  clearTimeout(id) {
    timers.delete(id)
  },
  requestAnimationFrame(fn) {
    return this.setTimeout(fn, 16)
  },
  cancelAnimationFrame(id) {
    this.clearTimeout(id)
  },
}
const observerCtx = vm.createContext({
  debugLog: () => {},
})
vm.runInContext(`${observerCode}; globalThis.__DomPositionIndexObserverManager = DomPositionIndexObserverManager;`, observerCtx)
const mgr = new observerCtx.__DomPositionIndexObserverManager({
  windowRoot: fakeWindow,
  getPainterHost: () => ({ isConnected: true }),
  scrollIdleDelayMs: 100,
  onRebuild: (opts) => {
    rebuildCount += 1
    lastRebuildOpts = opts ?? null
  },
})
mgr.setup()
mgr.markStaleAndDebounceScroll()
assert.equal(mgr.isStale, true, 'markStaleAndDebounceScroll marks index stale')
assert.equal(rebuildCount, 0, 'no rebuild during active scroll')
assert.equal(timers.size, 1, 'exactly one scroll-idle timer scheduled')
mgr.deferScrollIdleIfStale()
assert.equal(timers.size, 1, 'deferScrollIdleIfStale resets to a single timer')
assert.equal(rebuildCount, 0, 'still zero rebuilds while scroll continues')
const flushed = mgr.flushIfStale({ skipSelectionRender: true })
assert.equal(flushed, true, 'flushIfStale returns true when stale')
assert.equal(mgr.isStale, false, 'flushIfStale clears stale flag')
assert.equal(rebuildCount, 1, 'flushIfStale synchronously triggers onRebuild once')
assert.deepEqual(lastRebuildOpts, { skipSelectionRender: true }, 'flushIfStale forwards options')
assert.equal(timers.size, 0, 'flushIfStale cancels pending scroll-idle timer')
assert.equal(mgr.flushIfStale(), false, 'second flushIfStale is a no-op')
mgr.markStaleAndDebounceScroll()
for (const { fn } of Array.from(timers.values())) {
  fn()
}
assert.equal(mgr.isStale, false, 'scroll-idle timer clears stale flag')
assert.equal(rebuildCount, 2, 'scroll-idle timer triggers onRebuild after scroll stops')
mgr.destroy()

// Test C: hasPerPageNumberTokenInBlock distinguishes PAGE from NUMPAGES/SECTIONPAGES
const tokenCode = extractSlice(
  esmSource,
  'function hasPerPageNumberTokenInShapeText(',
  'function hasPageContextTokenInBlock(',
)
const tokenCtx = vm.createContext({})
vm.runInContext(`${tokenCode}; globalThis.__hasPerPageNumberTokenInBlock = hasPerPageNumberTokenInBlock;`, tokenCtx)
assert.equal(
  tokenCtx.__hasPerPageNumberTokenInBlock({ kind: 'paragraph', runs: [{ token: 'pageNumber' }] }),
  true,
  'paragraph with pageNumber token is detected',
)
assert.equal(
  tokenCtx.__hasPerPageNumberTokenInBlock({ kind: 'paragraph', runs: [{ token: 'totalPageCount' }, { token: 'sectionPageCount' }] }),
  false,
  'totalPageCount/sectionPageCount are constant per section and safe to template-cache',
)
assert.equal(
  tokenCtx.__hasPerPageNumberTokenInBlock({
    kind: 'drawing',
    drawingKind: 'textboxShape',
    textContent: { parts: [{ fieldType: 'PAGE' }] },
  }),
  true,
  'drawing textbox with PAGE field is detected',
)
assert.equal(
  tokenCtx.__hasPerPageNumberTokenInBlock({
    kind: 'table',
    rows: [{ cells: [{ paragraph: { kind: 'paragraph', runs: [{ text: 'Static Header' }] } }] }],
  }),
  false,
  'static table header is safe to template-cache',
)
