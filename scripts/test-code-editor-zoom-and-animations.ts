import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CODE_FONT_LINE_HEIGHT_RATIO, CODE_FONT_SIZE_DEFAULT } from '../src/lightweight-office/utils/code-editor-constants'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const codeEditorSrc = fs.readFileSync(
  path.join(root, 'src', 'lightweight-office', 'editors', 'CodeEditor.tsx'),
  'utf8',
)
const monacoDocSrc = fs.readFileSync(
  path.join(root, 'src', 'lightweight-office', 'editors', 'use-monaco-document.tsx'),
  'utf8',
)

// ---------------------------------------------------------------------------
// 1. Source guards: native fontSize zoom without CSS transform scaling
// ---------------------------------------------------------------------------
assert.ok(
  !codeEditorSrc.includes('transform: `scale(') && !codeEditorSrc.includes('editorHostStyle'),
  'CodeEditor.tsx must not scale monaco-editor-host with CSS transform: scale()',
)
assert.ok(
  !/width:\s*`\$\{100\s*\/\s*editorZoom\}%`/.test(codeEditorSrc)
  && !/height:\s*`\$\{100\s*\/\s*editorZoom\}%`/.test(codeEditorSrc),
  'CodeEditor.tsx must not inflate monaco-editor-host with inverse width/height percentages',
)
assert.match(
  codeEditorSrc,
  /className="absolute inset-0"[\s\S]{0,120}data-testid="monaco-editor-host"[\s\S]{0,120}data-code-zoom=\{editorZoom\}/,
  'monaco-editor-host must use absolute inset-0 and preserve data-code-zoom={editorZoom}',
)
assert.ok(
  !/agentCursor\.x\s*\*\s*editorZoom/.test(codeEditorSrc)
  && !/agentCursor\.y\s*\*\s*editorZoom/.test(codeEditorSrc),
  'agent-live-cursor must not multiply Monaco coordinates by editorZoom',
)
assert.match(
  codeEditorSrc,
  /style=\{\{\s*left:\s*agentCursor\.x,\s*top:\s*agentCursor\.y\s*\}\}[\s\S]{0,80}data-testid="agent-live-cursor"/,
  'agent-live-cursor must align directly to Monaco native coordinates',
)
assert.match(
  monacoDocSrc,
  /editor\.updateOptions\(\{\s*fontSize,\s*lineHeight:\s*computeCodeLineHeight\(fontSize\),\s*\}\)/,
  'use-monaco-document.tsx must sync fontSize and lineHeight via editor.updateOptions',
)
assert.match(
  monacoDocSrc,
  /minimap:\s*\{\s*enabled:\s*true,\s*maxColumn:\s*100,\s*renderCharacters:\s*false\s*\}/,
  'minimap rendering must remain enabled during active editing',
)

// ---------------------------------------------------------------------------
// 2. Unit tests: computeCodeLineHeight, resolveMonacoAnimationOptions,
//    and installMonacoAnimationGuards
// ---------------------------------------------------------------------------
const mockMonacoModule = {
  Uri: { file: (p: string) => ({ toString: () => `file://${p}` }) },
  KeyMod: { CtrlCmd: 1, Shift: 2, Alt: 4 },
  KeyCode: { KeyS: 1, Tab: 2, KeyW: 3, KeyN: 4, F12: 5, KeyH: 6, KeyI: 7, F2: 8, KeyR: 9, F5: 10, F10: 11, F11: 12 },
  editor: {
    defineTheme: () => {},
    getModel: () => null,
    getModels: () => [],
    createModel: () => ({ uri: { toString: () => '' }, isDisposed: () => false, dispose: () => {} }),
    setModelLanguage: () => {},
    MouseTargetType: { GUTTER_GLYPH_MARGIN: 2, GUTTER_LINE_NUMBERS: 3 },
  },
  typescript: {
    ScriptTarget: { ESNext: 99 },
    ModuleKind: { ESNext: 99 },
    ModuleResolutionKind: { NodeJs: 2 },
    JsxEmit: { ReactJSX: 4 },
    typescriptDefaults: { getCompilerOptions: () => ({}), setCompilerOptions: () => {}, setEagerModelSync: () => {} },
    javascriptDefaults: { getCompilerOptions: () => ({}), setCompilerOptions: () => {}, setEagerModelSync: () => {} },
  },
  json: { jsonDefaults: { diagnosticsOptions: {}, setDiagnosticsOptions: () => {} } },
  css: {
    cssDefaults: { options: {}, setOptions: () => {} },
    scssDefaults: { options: {}, setOptions: () => {} },
    lessDefaults: { options: {}, setOptions: () => {} },
  },
  html: {
    htmlDefaults: { options: {}, setOptions: () => {} },
    handlebarDefaults: { options: {}, setOptions: () => {} },
    razorDefaults: { options: {}, setOptions: () => {} },
  },
}

const moduleWithLoad = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
const originalLoad = moduleWithLoad._load
moduleWithLoad._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request.endsWith('?worker')) {
    return { __esModule: true, default: class MockWorker { terminate() {} } }
  }
  if (request === 'monaco-editor' || request === 'monaco-editor/editor/editor.api') {
    return mockMonacoModule
  }
  if (request === 'monaco-editor/languages/features/typescript/register') {
    return mockMonacoModule.typescript
  }
  if (request === 'monaco-editor/languages/features/json/register') {
    return mockMonacoModule.json
  }
  if (request === 'monaco-editor/languages/features/css/register') {
    return mockMonacoModule.css
  }
  if (request === 'monaco-editor/languages/features/html/register') {
    return mockMonacoModule.html
  }
  if (
    request.startsWith('monaco-editor/features/')
    || request.startsWith('monaco-editor/editor/contrib/')
    || request.startsWith('monaco-editor/editor/common/services/')
  ) {
    return {}
  }
  if (request.startsWith('monaco-editor/languages/definitions/')) {
    return { conf: {}, language: { tokenizer: {} } }
  }
  return originalLoad.call(this, request, parent, isMain)
}

type MonacoDocExports = {
  computeCodeLineHeight: (fontSize: number) => number
  resolveMonacoAnimationOptions: (state: {
    reducedMotion: boolean
    documentHidden: boolean
    editorBlurred: boolean
  }) => {
    smoothScrolling: boolean
    cursorSmoothCaretAnimation: 'on' | 'off'
    cursorBlinking: 'smooth' | 'solid'
  }
  installMonacoAnimationGuards: (
    editor: {
      updateOptions: (options: Record<string, unknown>) => void
      onDidBlurEditorWidget?: (listener: () => void) => { dispose: () => void }
      onDidFocusEditorWidget?: (listener: () => void) => { dispose: () => void }
    },
    initialOptions?: {
      smoothScrolling: boolean
      cursorSmoothCaretAnimation: 'on' | 'off'
      cursorBlinking: 'smooth' | 'solid'
    },
    env?: {
      win?: { matchMedia?: (query: string) => unknown } | null
      doc?: {
        visibilityState: DocumentVisibilityState
        addEventListener: (type: string, listener: () => void) => void
        removeEventListener: (type: string, listener: () => void) => void
      } | null
    },
  ) => { dispose: () => void }
}

const MONACO_DOC_PATH = '../src/lightweight-office/editors/use-monaco-document'

async function main(): Promise<void> {
  const mod = (await import(MONACO_DOC_PATH)) as MonacoDocExports

  // Line height computation matches Math.round(fontSize * CODE_FONT_LINE_HEIGHT_RATIO)
  for (const size of [8, 10, CODE_FONT_SIZE_DEFAULT, 18, 24, 32]) {
    assert.equal(mod.computeCodeLineHeight(size), Math.round(size * CODE_FONT_LINE_HEIGHT_RATIO))
  }

  // Active normal state keeps smooth animations enabled
  assert.deepEqual(
    mod.resolveMonacoAnimationOptions({ reducedMotion: false, documentHidden: false, editorBlurred: false }),
    { smoothScrolling: true, cursorSmoothCaretAnimation: 'on', cursorBlinking: 'smooth' },
  )

  // Reduced motion disables smooth scrolling, smooth caret, and blinking
  assert.deepEqual(
    mod.resolveMonacoAnimationOptions({ reducedMotion: true, documentHidden: false, editorBlurred: false }),
    { smoothScrolling: false, cursorSmoothCaretAnimation: 'off', cursorBlinking: 'solid' },
  )

  // Hidden document or blurred editor pauses cursor blinking without disabling smooth scrolling
  assert.deepEqual(
    mod.resolveMonacoAnimationOptions({ reducedMotion: false, documentHidden: true, editorBlurred: false }),
    { smoothScrolling: true, cursorSmoothCaretAnimation: 'on', cursorBlinking: 'solid' },
  )
  assert.deepEqual(
    mod.resolveMonacoAnimationOptions({ reducedMotion: false, documentHidden: false, editorBlurred: true }),
    { smoothScrolling: true, cursorSmoothCaretAnimation: 'on', cursorBlinking: 'solid' },
  )

  // Dynamic guard lifecycle: matchMedia, visibilitychange, blur/focus, and disposal
  const updates: Record<string, unknown>[] = []
  const listeners: {
    motion: ((event?: { matches: boolean }) => void) | null
    visibility: (() => void) | null
    blur: (() => void) | null
    focus: (() => void) | null
  } = {
    motion: null,
    visibility: null,
    blur: null,
    focus: null,
  }
  let blurDisposed = false
  let focusDisposed = false

  const mediaQuery = {
    matches: false,
    addEventListener(type: string, listener: (event?: { matches: boolean }) => void) {
      if (type === 'change') listeners.motion = listener
    },
    removeEventListener(type: string, listener: (event?: { matches: boolean }) => void) {
      if (type === 'change' && listeners.motion === listener) listeners.motion = null
    },
  }
  const fakeDoc = {
    visibilityState: 'visible' as DocumentVisibilityState,
    addEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange') listeners.visibility = listener
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange' && listeners.visibility === listener) listeners.visibility = null
    },
  }
  const fakeEditor = {
    updateOptions(options: Record<string, unknown>) {
      updates.push(options)
    },
    onDidBlurEditorWidget(listener: () => void) {
      listeners.blur = listener
      return { dispose: () => { blurDisposed = true; listeners.blur = null } }
    },
    onDidFocusEditorWidget(listener: () => void) {
      listeners.focus = listener
      return { dispose: () => { focusDisposed = true; listeners.focus = null } }
    },
  }

  const guard = mod.installMonacoAnimationGuards(
    fakeEditor,
    { smoothScrolling: true, cursorSmoothCaretAnimation: 'on', cursorBlinking: 'smooth' },
    {
      win: { matchMedia: () => mediaQuery },
      doc: fakeDoc,
    },
  )

  // 1) Tab becomes hidden -> cursorBlinking switches to 'solid'
  fakeDoc.visibilityState = 'hidden'
  listeners.visibility?.()
  assert.deepEqual(updates.at(-1), {
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    cursorBlinking: 'solid',
  })

  // 2) Duplicate hidden event does not emit redundant updateOptions
  const countAfterHidden = updates.length
  listeners.visibility?.()
  assert.equal(updates.length, countAfterHidden)

  // 3) Tab returns visible -> cursorBlinking restores to 'smooth'
  fakeDoc.visibilityState = 'visible'
  listeners.visibility?.()
  assert.deepEqual(updates.at(-1), {
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    cursorBlinking: 'smooth',
  })

  // 4) Editor blur -> 'solid'; editor focus -> 'smooth'
  listeners.blur?.()
  assert.deepEqual(updates.at(-1), {
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    cursorBlinking: 'solid',
  })
  listeners.focus?.()
  assert.deepEqual(updates.at(-1), {
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    cursorBlinking: 'smooth',
  })

  // 5) Reduced motion turns on -> all animations off; focus does not re-enable blinking
  mediaQuery.matches = true
  listeners.motion?.({ matches: true })
  assert.deepEqual(updates.at(-1), {
    smoothScrolling: false,
    cursorSmoothCaretAnimation: 'off',
    cursorBlinking: 'solid',
  })
  const countDuringReduced = updates.length
  listeners.blur?.()
  listeners.focus?.()
  assert.equal(updates.length, countDuringReduced)

  // 6) Reduced motion turns off while visible & focused -> smooth animations restore
  mediaQuery.matches = false
  listeners.motion?.({ matches: false })
  assert.deepEqual(updates.at(-1), {
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    cursorBlinking: 'smooth',
  })

  // 7) Disposal cleans up all listeners
  guard.dispose()
  assert.equal(listeners.motion, null)
  assert.equal(listeners.visibility, null)
  assert.equal(blurDisposed, true)
  assert.equal(focusDisposed, true)

  // 8) Undefined window.matchMedia falls back cleanly to standard motion defaults
  const fallbackUpdates: Record<string, unknown>[] = []
  let fallbackVisibility: (() => void) | null = null
  const fallbackDoc = {
    visibilityState: 'visible' as DocumentVisibilityState,
    addEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange') fallbackVisibility = listener
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange' && fallbackVisibility === listener) fallbackVisibility = null
    },
  }
  const fallbackGuard = mod.installMonacoAnimationGuards(
    { updateOptions: (opts) => fallbackUpdates.push(opts) },
    undefined,
    { win: {}, doc: fallbackDoc },
  )
  fallbackDoc.visibilityState = 'hidden'
  ;(fallbackVisibility as (() => void) | null)?.()
  assert.deepEqual(fallbackUpdates.at(-1), {
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    cursorBlinking: 'solid',
  })
  fallbackGuard.dispose()
  assert.equal(fallbackVisibility, null)

  // ---------------------------------------------------------------------------
  // 3. Fixed vertical scrollbar hot-path caching & translate3d positioning
  // ---------------------------------------------------------------------------
  const codeDebugCss = fs.readFileSync(
    path.join(root, 'src', 'lightweight-office', 'editors', 'code-debug.css'),
    'utf8',
  )
  const thumbRuleMatch = codeDebugCss.match(/\.officeagentic-code-fixed-scrollbar-thumb\s*\{([\s\S]*?)\}/)
  assert.ok(thumbRuleMatch, 'code-debug.css must define .officeagentic-code-fixed-scrollbar-thumb')
  assert.match(thumbRuleMatch[1], /\btop:\s*0\s*;/, '.officeagentic-code-fixed-scrollbar-thumb must anchor top: 0')
  assert.ok(
    !/\bwill-change\b/.test(thumbRuleMatch[1]),
    '.officeagentic-code-fixed-scrollbar-thumb must not set static will-change',
  )

  type FixedScrollbarExports = {
    installFixedVerticalScrollbar: (
      editor: unknown,
      host: HTMLElement,
    ) => { dispose: () => void }
  }
  const { installFixedVerticalScrollbar } = (await import(
    '../src/lightweight-office/utils/code-fixed-scrollbar'
  )) as FixedScrollbarExports

  interface FakeClassList {
    add: (cls: string) => void
    remove: (cls: string) => void
    has: (cls: string) => boolean
  }

  function createFakeClassList(): FakeClassList {
    const classes = new Set<string>()
    return {
      add(cls: string) {
        classes.add(cls)
      },
      remove(cls: string) {
        classes.delete(cls)
      },
      has(cls: string) {
        return classes.has(cls)
      },
    }
  }

  const globals = globalThis as unknown as Record<string, unknown>
  const prevDocument = globals.document
  const prevRaf = globals.requestAnimationFrame
  const prevCancelRaf = globals.cancelAnimationFrame
  const prevResizeObserver = globals.ResizeObserver
  const prevMutationObserver = globals.MutationObserver

  try {
    let nextRafId = 1
    const rafQueue = new Map<number, () => void>()
    const flushRaf = () => {
      const pending = Array.from(rafQueue.entries())
      rafQueue.clear()
      for (const [, cb] of pending) {
        cb()
      }
    }

    const resizeCallbacks: Array<() => void> = []
    class FakeResizeObserver {
      private cb: () => void
      constructor(cb: () => void) {
        this.cb = cb
        resizeCallbacks.push(cb)
      }
      observe() {}
      disconnect() {
        const idx = resizeCallbacks.indexOf(this.cb)
        if (idx >= 0) {
          resizeCallbacks.splice(idx, 1)
        }
      }
    }

    class FakeMutationObserver {
      constructor(_cb: () => void) {}
      observe() {}
      disconnect() {}
    }

    globals.requestAnimationFrame = (cb: () => void) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    }
    globals.cancelAnimationFrame = (id: number) => {
      rafQueue.delete(id)
    }
    globals.ResizeObserver = FakeResizeObserver
    globals.MutationObserver = FakeMutationObserver

    let trackHeightValue = 448
    let editorRootHeightValue = 448
    let trackClientHeightReads = 0
    let trackHiddenWrites = 0
    let thumbHeightWrites = 0
    let thumbTransformWrites = 0
    let thumbTopWrites = 0
    let createdCount = 0

    let currentTrack: {
      hidden: boolean
      removed: boolean
    } | null = null
    let currentThumbStyle: {
      height: string
      transform: string
      top: string
    } | null = null

    globals.document = {
      createElement(_tag: string) {
        createdCount += 1
        const isTrack = createdCount % 2 === 1
        if (isTrack) {
          let hiddenState = false
          const trackEl = {
            className: '',
            dataset: {} as Record<string, string>,
            removed: false,
            get hidden() {
              return hiddenState
            },
            set hidden(val: boolean) {
              trackHiddenWrites += 1
              hiddenState = val
            },
            get clientHeight() {
              trackClientHeightReads += 1
              return hiddenState ? 0 : trackHeightValue
            },
            setAttribute() {},
            appendChild() {},
            addEventListener() {},
            removeEventListener() {},
            remove() {
              this.removed = true
            },
          }
          currentTrack = trackEl
          return trackEl
        }

        let heightVal = ''
        let transformVal = ''
        let topVal = ''
        const styleObj = {
          get height() {
            return heightVal
          },
          set height(val: string) {
            thumbHeightWrites += 1
            heightVal = val
          },
          get transform() {
            return transformVal
          },
          set transform(val: string) {
            thumbTransformWrites += 1
            transformVal = val
          },
          get top() {
            return topVal
          },
          set top(val: string) {
            thumbTopWrites += 1
            topVal = val
          },
        }
        currentThumbStyle = styleObj
        return {
          className: '',
          dataset: {} as Record<string, string>,
          classList: createFakeClassList(),
          style: styleObj,
          addEventListener() {},
          removeEventListener() {},
          setPointerCapture() {},
        }
      },
    }

    let querySelectorAllCalls = 0
    let nativeSlider = {
      isConnected: true,
      classList: createFakeClassList(),
    }
    const nativeScrollbar = {
      clientHeight: 448,
      querySelector(selector: string) {
        if (selector === ':scope > .slider') {
          return nativeSlider
        }
        return null
      },
    }
    const fakeEditorRoot = {
      get clientHeight() {
        return editorRootHeightValue
      },
      appendChild() {},
      querySelectorAll(selector: string) {
        if (selector === '.monaco-scrollable-element > .scrollbar.vertical') {
          querySelectorAllCalls += 1
          return [nativeScrollbar]
        }
        return []
      },
    }

    let scrollTop = 0
    let scrollHeight = 2448
    let layoutHeight = 448
    const scrollbarListeners: {
      scroll: (() => void) | null
      layout: (() => void) | null
      content: (() => void) | null
    } = {
      scroll: null,
      layout: null,
      content: null,
    }

    const fakeMonacoEditor = {
      getDomNode: () => fakeEditorRoot,
      getScrollTop: () => scrollTop,
      setScrollTop: (v: number) => {
        scrollTop = v
      },
      getScrollHeight: () => scrollHeight,
      getLayoutInfo: () => ({ height: layoutHeight }),
      onDidScrollChange: (cb: () => void) => {
        scrollbarListeners.scroll = cb
        return {
          dispose: () => {
            scrollbarListeners.scroll = null
          },
        }
      },
      onDidLayoutChange: (cb: () => void) => {
        scrollbarListeners.layout = cb
        return {
          dispose: () => {
            scrollbarListeners.layout = null
          },
        }
      },
      onDidChangeModelContent: (cb: () => void) => {
        scrollbarListeners.content = cb
        return {
          dispose: () => {
            scrollbarListeners.content = null
          },
        }
      },
    }

    const scrollbarDisposable = installFixedVerticalScrollbar(
      fakeMonacoEditor,
      {} as HTMLElement,
    )

    // Initial rAF runs refreshGeometry + syncScrollPosition once
    flushRaf()
    assert.equal(querySelectorAllCalls, 1)
    assert.equal(trackClientHeightReads, 1)
    assert.equal(nativeSlider.classList.has('officeagentic-code-native-scrollbar-thumb'), true)
    assert.equal(currentTrack!.hidden, false)
    assert.equal(currentThumbStyle!.height, '48px')
    assert.equal(currentThumbStyle!.transform, 'translate3d(0, 0px, 0)')
    assert.equal(thumbTopWrites, 0)

    const hiddenWritesAfterInit = trackHiddenWrites
    const heightWritesAfterInit = thumbHeightWrites

    // Consecutive scroll frames must not query DOM, read track.clientHeight, or rewrite unchanged styles
    for (const [nextScrollTop, expectedY] of [
      [500, 100],
      [1000, 200],
      [1500, 300],
      [2000, 400],
    ] as const) {
      scrollTop = nextScrollTop
      scrollbarListeners.scroll?.()
      flushRaf()
      assert.equal(currentThumbStyle!.transform, `translate3d(0, ${expectedY}px, 0)`)
    }
    assert.equal(querySelectorAllCalls, 1, 'scroll frames must not call querySelectorAll')
    assert.equal(trackClientHeightReads, 1, 'scroll frames must not read track.clientHeight')
    assert.equal(trackHiddenWrites, hiddenWritesAfterInit, 'scroll frames must skip unchanged track.hidden')
    assert.equal(thumbHeightWrites, heightWritesAfterInit, 'scroll frames must skip unchanged thumb.style.height')
    assert.equal(thumbTopWrites, 0, 'scroll frames must never write thumb.style.top')

    // Duplicate scrollTop skips redundant transform write
    const transformWritesBeforeDup = thumbTransformWrites
    scrollbarListeners.scroll?.()
    flushRaf()
    assert.equal(thumbTransformWrites, transformWritesBeforeDup)

    // Layout change refreshes cachedTrackHeight and recalculates thumb transform
    trackHeightValue = 648
    editorRootHeightValue = 648
    layoutHeight = 648
    scrollHeight = 2648
    scrollTop = 1000
    scrollbarListeners.layout?.()
    flushRaf()
    assert.equal(querySelectorAllCalls, 2, 'onDidLayoutChange must refresh geometry')
    assert.equal(trackClientHeightReads, 2, 'onDidLayoutChange must refresh cachedTrackHeight')
    assert.equal(currentThumbStyle!.transform, 'translate3d(0, 300px, 0)')

    // Detached native slider triggers re-query on next sync and hides replacement slider
    nativeSlider.isConnected = false
    const replacementSlider = {
      isConnected: true,
      classList: createFakeClassList(),
    }
    nativeSlider = replacementSlider
    scrollTop = 1500
    scrollbarListeners.scroll?.()
    flushRaf()
    assert.equal(querySelectorAllCalls, 3, 'detached native thumb must trigger refreshGeometry')
    assert.equal(replacementSlider.classList.has('officeagentic-code-native-scrollbar-thumb'), true)

    // Model content change uses cached geometry without DOM query
    scrollHeight = 3648
    scrollbarListeners.content?.()
    flushRaf()
    assert.equal(querySelectorAllCalls, 3, 'onDidChangeModelContent must not trigger querySelectorAll')

    scrollbarDisposable.dispose()
    assert.equal(replacementSlider.classList.has('officeagentic-code-native-scrollbar-thumb'), false)
    assert.equal(currentTrack!.removed, true)

    // Hidden-tab mount (track.clientHeight === 0) recovers when ResizeObserver fires after becoming visible
    trackHeightValue = 0
    editorRootHeightValue = 0
    layoutHeight = 400
    scrollHeight = 2400
    scrollTop = 500
    const hiddenTabDisposable = installFixedVerticalScrollbar(
      fakeMonacoEditor,
      {} as HTMLElement,
    )
    flushRaf()
    assert.equal(currentTrack!.hidden, true, 'scrollbar starts hidden when container height is 0')

    trackHeightValue = 448
    editorRootHeightValue = 448
    for (const cb of [...resizeCallbacks]) {
      cb()
    }
    flushRaf()
    assert.equal(currentTrack!.hidden, false, 'scrollbar must recover visibility after ResizeObserver')
    assert.equal(currentThumbStyle!.height, '48px')
    assert.equal(currentThumbStyle!.transform, 'translate3d(0, 100px, 0)')

    hiddenTabDisposable.dispose()
  } finally {
    globals.document = prevDocument
    globals.requestAnimationFrame = prevRaf
    globals.cancelAnimationFrame = prevCancelRaf
    globals.ResizeObserver = prevResizeObserver
    globals.MutationObserver = prevMutationObserver
  }

  console.log('code editor native zoom and animation guards: ok')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
