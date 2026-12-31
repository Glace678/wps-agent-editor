/**
 * Regression suite for idle animation guards and Excel modal scrim:
 * 1. SSR safety in window-events when document is undefined.
 * 2. document.hidden / visibilitychange and native occlusion sync to
 *    :root[data-window-hidden] and :root[data-window-occluded].
 * 3. CSS & component contracts for reduced-motion, occlusion/hidden pause,
 *    and removal of full-viewport backdrop-filter blur on Excel modal container.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  handleWindowOccludedEvent,
  installNativeWindowEvents,
  isWindowEffectivelyHidden,
  resetWindowEventStateForTest,
  syncWindowHiddenAttribute,
} from '../src/lib/window-events'
import { installCacheVisibilityLifecycle } from '../src/lib/cache-lifecycle'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readSource = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8')

function testSsrSafety() {
  const prevDocument = globalThis.document
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: undefined,
  })
  try {
    resetWindowEventStateForTest()
    assert.equal(syncWindowHiddenAttribute(), false)
    assert.equal(isWindowEffectivelyHidden(), false)
    assert.equal(handleWindowOccludedEvent({ occluded: true }), true)
    assert.equal(isWindowEffectivelyHidden(), true)
    assert.equal(handleWindowOccludedEvent({ occluded: false }), true)
    const dispose = installNativeWindowEvents()
    dispose()
    resetWindowEventStateForTest()
  } finally {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: prevDocument,
    })
  }
}

function testVisibilityAndOcclusionAttributeSync() {
  const listeners = new Map<string, Set<() => void>>()
  let hiddenFlag = false
  let visibilityStateValue: DocumentVisibilityState = 'visible'
  const dataset: Record<string, string | undefined> = {}

  const fakeDocument = {
    get hidden() {
      return hiddenFlag
    },
    get visibilityState() {
      return visibilityStateValue
    },
    documentElement: { dataset },
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn)
    },
    dispatchVisibilityChange() {
      for (const fn of [...(listeners.get('visibilitychange') ?? [])]) {
        fn()
      }
    },
  }

  const prevDocument = globalThis.document
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: fakeDocument,
  })

  try {
    resetWindowEventStateForTest()
    const disposeEvents = installNativeWindowEvents()
    assert.equal(dataset.windowHidden, 'false')
    assert.equal(isWindowEffectivelyHidden(), false)

    // document.hidden === true updates data-window-hidden="true"
    hiddenFlag = true
    visibilityStateValue = 'hidden'
    fakeDocument.dispatchVisibilityChange()
    assert.equal(dataset.windowHidden, 'true')
    assert.equal(isWindowEffectivelyHidden(), true)

    // Returning to visible clears data-window-hidden to "false"
    hiddenFlag = false
    visibilityStateValue = 'visible'
    fakeDocument.dispatchVisibilityChange()
    assert.equal(dataset.windowHidden, 'false')
    assert.equal(isWindowEffectivelyHidden(), false)

    // Native occlusion updates data-window-occluded independently of document.hidden
    assert.equal(handleWindowOccludedEvent({ occluded: true }), true)
    assert.equal(dataset.windowOccluded, 'true')
    assert.equal(dataset.windowHidden, 'false')
    assert.equal(isWindowEffectivelyHidden(), true)

    assert.equal(handleWindowOccludedEvent({ occluded: false }), true)
    assert.equal(dataset.windowOccluded, 'false')
    assert.equal(isWindowEffectivelyHidden(), false)

    // Disposing native window events removes its visibilitychange listener
    disposeEvents()
    assert.equal(listeners.get('visibilitychange')?.size ?? 0, 0)

    // Cache lifecycle also syncs data-window-hidden on install & visibilitychange
    hiddenFlag = true
    visibilityStateValue = 'hidden'
    const stopCache = installCacheVisibilityLifecycle({ sweepIntervalMs: 60_000, hiddenEvictDelayMs: 60_000 })
    assert.equal(dataset.windowHidden, 'true')
    hiddenFlag = false
    visibilityStateValue = 'visible'
    fakeDocument.dispatchVisibilityChange()
    assert.equal(dataset.windowHidden, 'false')
    stopCache()

    resetWindowEventStateForTest()
    assert.equal(dataset.windowOccluded, undefined)
    assert.equal(dataset.windowHidden, undefined)
  } finally {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: prevDocument,
    })
  }
}

function testSourceContracts() {
  const indexCss = readSource('src/index.css')
  const notepadCss = readSource('src/lightweight-office/editors/notepad-editor.css')
  const transcriptTsx = readSource('src/components/agent/AgentChatTranscript.tsx')
  const fortuneCss = readSource('src/lightweight-office/fortune-sheet-theme.css')

  // 1. Reduced motion disables global animations in index.css and notepad-caret-blink in notepad-editor.css
  const indexReducedMotionBlocks = [...indexCss.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/g)]
    .map((m) => m[1])
  assert.ok(indexReducedMotionBlocks.length > 0, 'src/index.css must define @media (prefers-reduced-motion: reduce)')
  const notepadReducedMotionBlocks = [...notepadCss.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/g)]
    .map((m) => m[1])
  assert.ok(notepadReducedMotionBlocks.length > 0, 'notepad-editor.css must define @media (prefers-reduced-motion: reduce)')
  const caretReducedBlock = notepadReducedMotionBlocks.find((block) =>
    block.includes('.notepad-markdown-preview tr[data-notepad-row-insert-after="true"] > :last-child::after'),
  )
  assert.ok(caretReducedBlock, 'prefers-reduced-motion block must disable notepad-caret-blink')
  assert.match(caretReducedBlock, /animation:\s*none;/)
  assert.match(caretReducedBlock, /opacity:\s*1;/)

  // 2. Occluded / hidden selectors pause notepad caret blink, animate-ping, and pause-when-window-hidden
  assert.ok(
    notepadCss.includes(':root[data-window-occluded="true"] .notepad-markdown-preview tr[data-notepad-row-insert-after="true"] > :last-child::after'),
    'notepad-editor.css must pause notepad-caret-blink when data-window-occluded="true"',
  )
  assert.ok(
    notepadCss.includes(':root[data-window-hidden="true"] .notepad-markdown-preview tr[data-notepad-row-insert-after="true"] > :last-child::after'),
    'notepad-editor.css must pause notepad-caret-blink when data-window-hidden="true"',
  )
  assert.match(notepadCss, /animation-play-state:\s*paused;/)
  assert.ok(indexCss.includes(':root[data-window-occluded="true"] .animate-ping'))
  assert.ok(indexCss.includes(':root[data-window-hidden="true"] .animate-ping'))
  assert.ok(indexCss.includes(':root[data-window-occluded="true"] .pause-when-window-hidden'))
  assert.ok(indexCss.includes(':root[data-window-hidden="true"] .pause-when-window-hidden'))
  assert.match(indexCss, /animation-play-state:\s*paused;/)

  // 3. AgentChatTranscript pulsing dot includes motion-reduce:animate-none and pause-when-window-hidden
  const pingLine = transcriptTsx.split('\n').find((line) => line.includes('animate-ping'))
  assert.ok(pingLine, 'AgentChatTranscript.tsx must contain animate-ping status dot')
  assert.ok(pingLine.includes('motion-reduce:animate-none'), 'animate-ping dot must include motion-reduce:animate-none')
  assert.ok(pingLine.includes('pause-when-window-hidden'), 'animate-ping dot must include pause-when-window-hidden')

  // 4. Excel modal container removes backdrop-filter blur and preserves light/dark scrim backgrounds
  const modalBlockMatch = /(?:^|\n)\.excel-editor-shell\s+\.fortune-modal-container\s*\{([\s\S]*?)\}/.exec(fortuneCss)
  assert.ok(modalBlockMatch, 'fortune-sheet-theme.css must define .excel-editor-shell .fortune-modal-container')
  assert.ok(!/backdrop-filter/.test(modalBlockMatch[1]), '.fortune-modal-container must not apply backdrop-filter blur')
  assert.match(modalBlockMatch[1], /background:\s*rgba\(0,\s*0,\s*0,\s*0\.6\)\s*!important;/)
  assert.match(
    fortuneCss,
    /(?:^|\n)\.dark\s+\.excel-editor-shell\s+\.fortune-modal-container\s*\{[^}]*background:\s*rgba\(0,\s*0,\s*0,\s*0\.75\)\s*!important;/,
  )
  assert.ok(!/backdrop-filter\s*:\s*blur/.test(fortuneCss), 'fortune-sheet-theme.css must not use backdrop-filter: blur')
}

testSsrSafety()
testVisibilityAndOcclusionAttributeSync()
testSourceContracts()
console.log('idle animations and excel modal scrim structural checks: ok')
