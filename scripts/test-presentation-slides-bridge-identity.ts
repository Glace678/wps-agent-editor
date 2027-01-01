import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { afterEach, test } from 'node:test'
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { PptxViewer, type PresentationData } from '@aiden0z/pptx-renderer'
import { documentBridge } from '../src/lightweight-office/agent/document-bridge'
import { docVersionMatches } from '../src/lightweight-office/agent/readonly-locator'
import { PresentationFileSession } from '../src/lightweight-office/utils/presentation-file-session'
import { usePresentationSlides, type PresentationLoadError } from '../src/lightweight-office/editors/use-presentation-slides'

const require = createRequire(import.meta.url)

interface JsdomInstance {
  window: Window & typeof globalThis & {
    close(): void
    Element: typeof Element
    HTMLElement: typeof HTMLElement
    Node: typeof Node
    Event: typeof Event
    DOMParser: typeof DOMParser
    MutationObserver: typeof MutationObserver
  }
}

interface JsdomModule {
  JSDOM: new (html: string, options?: { url?: string; pretendToBeVisual?: boolean }) => JsdomInstance
}

const { JSDOM } = require('jsdom') as JsdomModule

interface HookSnapshot {
  loading: boolean
  loadError: PresentationLoadError
  slideCount: number
  currentSlide: number
}

interface HarnessProps {
  file: PresentationFileSession
  contentRevision: number
  retryToken?: number
  onSnapshot: (snapshot: HookSnapshot) => void
}

function SlideHookHarness({ file, contentRevision, retryToken = 0, onSnapshot }: HarnessProps) {
  const isPresentingRef = useRef(false)
  const state = usePresentationSlides({
    file,
    contentRevision,
    retryToken,
    isPresentingRef,
  })
  onSnapshot({
    loading: state.loading,
    loadError: state.loadError,
    slideCount: state.slideCount,
    currentSlide: state.currentSlide,
  })
  return createElement('div', { ref: state.slideHostRef })
}

function encodeSlideText(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

function createFakePresentationData(titleText: string): PresentationData {
  return {
    width: 960,
    height: 540,
    layouts: new Map(),
    masters: new Map(),
    themes: new Map(),
    slideToLayout: new Map(),
    layoutToMaster: new Map(),
    masterToTheme: new Map(),
    media: new Map(),
    charts: new Map(),
    isWps: false,
    slides: [
      {
        index: 0,
        layoutIndex: '0',
        rels: new Map(),
        slidePath: 'ppt/slides/slide1.xml',
        showMasterSp: true,
        sourceXml: '<sld/>',
        nodesMaterialized: true,
        placeholderInheritanceResolved: true,
        nodes: [
          {
            id: 'title-1',
            nodeType: 'shape',
            name: 'Title 1',
            position: { x: 0, y: 0 },
            size: { w: 400, h: 80 },
            rotation: 0,
            flipH: false,
            flipV: false,
            adjustments: new Map(),
            placeholder: { type: 'title' },
            textBody: {
              paragraphs: [
                {
                  level: 0,
                  runs: [{ text: titleText }],
                },
              ],
            },
          },
        ],
      },
    ],
  } as unknown as PresentationData
}

function installDomEnv() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })
  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const overrides: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    DOMParser: dom.window.DOMParser,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: NoopResizeObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  return {
    dom,
    cleanup() {
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete (globalThis as Record<string, unknown>)[key]
      }
      dom.window.close()
    },
  }
}

interface ViewerStubHandle {
  restore: () => void
}

function stubPptxViewer(onOpen?: (buffer: ArrayBuffer) => Promise<string> | string): ViewerStubHandle {
  const originalOpen = PptxViewer.prototype.open
  const originalDestroy = PptxViewer.prototype.destroy

  PptxViewer.prototype.open = async function patchedOpen(
    this: PptxViewer,
    input: ArrayBuffer | Uint8Array | Blob,
  ): Promise<void> {
    let buffer: ArrayBuffer
    if (input instanceof ArrayBuffer) {
      buffer = input
    } else if (input instanceof Uint8Array) {
      const copy = new Uint8Array(input.byteLength)
      copy.set(input)
      buffer = copy.buffer
    } else {
      buffer = await input.arrayBuffer()
    }
    const title = onOpen ? await onOpen(buffer) : new TextDecoder().decode(new Uint8Array(buffer))
    const presentation = createFakePresentationData(title)
    Object.defineProperties(this, {
      slideCount: { configurable: true, get: () => presentation.slides.length },
      currentSlideIndex: { configurable: true, get: () => 0 },
      slideWidth: { configurable: true, get: () => presentation.width },
      slideHeight: { configurable: true, get: () => presentation.height },
      presentationData: { configurable: true, get: () => presentation },
    })
  }

  PptxViewer.prototype.destroy = function patchedDestroy(): void {
    // No-op in headless unit tests.
  }

  return {
    restore() {
      PptxViewer.prototype.open = originalOpen
      PptxViewer.prototype.destroy = originalDestroy
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const cleanupFns: Array<() => void | Promise<void>> = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()
    await fn?.()
  }
  documentBridge.clear()
})

function setupHarness(onOpen?: (buffer: ArrayBuffer) => Promise<string> | string) {
  const env = installDomEnv()
  const viewerStub = stubPptxViewer(onOpen)
  const host = document.getElementById('root')!
  const root: Root = createRoot(host)
  let latestSnapshot: HookSnapshot = {
    loading: true,
    loadError: null,
    slideCount: 0,
    currentSlide: 0,
  }
  let unmounted = false

  const unmount = async () => {
    if (unmounted) return
    unmounted = true
    await act(async () => {
      root.unmount()
    })
  }

  cleanupFns.push(async () => {
    await unmount()
    viewerStub.restore()
    env.cleanup()
  })

  const render = async (props: Omit<HarnessProps, 'onSnapshot'>) => {
    await act(async () => {
      root.render(
        createElement(SlideHookHarness, {
          ...props,
          onSnapshot: (snapshot) => {
            latestSnapshot = snapshot
          },
        }),
      )
    })
    await flushMicrotasks()
  }

  return {
    render,
    unmount,
    getSnapshot: () => latestSnapshot,
  }
}

test('keeps documentBridge identity and readDocument valid across same-file contentRevision reloads', async () => {
  const harness = setupHarness()
  const filePath = '/decks/quarterly-review.pptx'
  const file = new PresentationFileSession(filePath)
  file.open()
  file.bytes = encodeSlideText('Slide One v1')

  await harness.render({ file, contentRevision: 0 })
  assert.equal(harness.getSnapshot().loading, false)
  assert.equal(harness.getSnapshot().slideCount, 1)

  const runId = 'run-same-file-reload'
  documentBridge.beginRun(runId, filePath)
  cleanupFns.push(() => documentBridge.endRun(runId))

  const beforeReload = await documentBridge.execute({
    action: 'readDocument',
    runId,
  }) as { success: boolean; content?: string; stale?: boolean; error?: string }
  assert.equal(beforeReload.success, true)
  assert.match(beforeReload.content ?? '', /Slide One v1/)

  let identityResets = 0
  const unsubscribe = documentBridge.subscribeIdentityReset(() => {
    identityResets += 1
  })
  cleanupFns.push(unsubscribe)

  // Simulate editing a slide on the same file and bumping contentRevision.
  file.bytes = encodeSlideText('Slide One v2')
  await harness.render({ file, contentRevision: 1 })
  assert.equal(harness.getSnapshot().loading, false)

  assert.equal(identityResets, 0, 'same-file contentRevision reload must not reset documentBridge identity')

  const afterReload = await documentBridge.execute({
    action: 'readDocument',
    runId,
  }) as { success: boolean; content?: string; stale?: boolean; error?: string }
  assert.equal(afterReload.success, true)
  assert.notEqual(afterReload.stale, true)
  assert.notEqual(afterReload.error, 'STALE_DOCUMENT_TARGET')
  assert.match(afterReload.content ?? '', /Slide One v2/)
})

test('clears documentBridge when switching filePath', async () => {
  const harness = setupHarness()
  const fileA = new PresentationFileSession('/decks/deck-a.pptx')
  fileA.open()
  fileA.bytes = encodeSlideText('Deck A')

  await harness.render({ file: fileA, contentRevision: 0 })
  assert.equal(documentBridge.getState().filePath, '/decks/deck-a.pptx')

  const runId = 'run-deck-a'
  documentBridge.beginRun(runId, '/decks/deck-a.pptx')
  cleanupFns.push(() => documentBridge.endRun(runId))

  let clearCalls = 0
  const originalClear = documentBridge.clear
  documentBridge.clear = () => {
    clearCalls += 1
    originalClear()
  }
  cleanupFns.push(() => {
    documentBridge.clear = originalClear
  })

  const fileB = new PresentationFileSession('/decks/deck-b.pptx')
  fileB.open()
  fileB.bytes = encodeSlideText('Deck B')

  await harness.render({ file: fileB, contentRevision: 0 })

  assert.equal(clearCalls, 1, 'switching filePath must clear documentBridge once')
  assert.equal(documentBridge.getState().kind, 'presentation')
  assert.equal(documentBridge.getState().filePath, '/decks/deck-b.pptx')
  const readB = await documentBridge.execute({ action: 'readDocument' }) as { success: boolean; content?: string }
  assert.equal(readB.success, true)
  assert.match(readB.content ?? '', /Deck B/)

  const staleResult = await documentBridge.execute({
    action: 'readDocument',
    runId,
  }) as { success: boolean; stale?: boolean; error?: string }
  assert.equal(staleResult.success, false)
  assert.equal(staleResult.error, 'STALE_DOCUMENT_TARGET')
})

test('clears documentBridge when unmounting the hook', async () => {
  const harness = setupHarness()
  const file = new PresentationFileSession('/decks/unmount.pptx')
  file.open()
  file.bytes = encodeSlideText('Before Unmount')

  await harness.render({ file, contentRevision: 0 })
  assert.equal(documentBridge.getState().kind, 'presentation')
  assert.equal(documentBridge.getState().filePath, '/decks/unmount.pptx')

  let clearCalls = 0
  const originalClear = documentBridge.clear
  documentBridge.clear = () => {
    clearCalls += 1
    originalClear()
  }
  cleanupFns.push(() => {
    documentBridge.clear = originalClear
  })

  await harness.unmount()

  assert.equal(clearCalls, 1, 'unmounting usePresentationSlides must clear documentBridge')
  assert.equal(documentBridge.getState().kind, 'none')
  assert.equal(documentBridge.getState().filePath, null)
})

test('clears documentBridge when loading fails with a non-abort error', async () => {
  const harness = setupHarness((buffer) => {
    const text = new TextDecoder().decode(new Uint8Array(buffer))
    if (text === 'TRIGGER_ERROR') {
      throw new Error('corrupted deck')
    }
    return text
  })

  const file = new PresentationFileSession('/decks/corrupt.pptx')
  file.open()
  file.bytes = encodeSlideText('Healthy Slide')

  await harness.render({ file, contentRevision: 0 })
  assert.equal(documentBridge.getState().kind, 'presentation')
  assert.equal(documentBridge.getState().filePath, '/decks/corrupt.pptx')

  let clearCalls = 0
  const originalClear = documentBridge.clear
  documentBridge.clear = () => {
    clearCalls += 1
    originalClear()
  }
  cleanupFns.push(() => {
    documentBridge.clear = originalClear
  })

  const originalConsoleError = console.error
  console.error = () => {}
  cleanupFns.push(() => {
    console.error = originalConsoleError
  })

  file.bytes = encodeSlideText('TRIGGER_ERROR')
  await harness.render({ file, contentRevision: 1 })

  assert.equal(clearCalls, 1, 'a genuine load error must clear documentBridge')
  assert.equal(documentBridge.getState().kind, 'none')
  assert.equal(documentBridge.getState().filePath, null)
  assert.equal(harness.getSnapshot().loadError, 'document')
})

test('bumps revision and rejects stale expectedVersion after same-file contentRevision reload', async () => {
  const harness = setupHarness()
  const filePath = '/decks/revision-bump.pptx'
  const file = new PresentationFileSession(filePath)
  file.open()
  file.bytes = encodeSlideText('Slide One v1')

  await harness.render({ file, contentRevision: 0 })
  const versionBefore = documentBridge.getDocVersion()
  assert.equal(versionBefore.revision, 0)

  const revisionEvents: Array<{ revision?: number; message?: string }> = []
  const unsubscribe = documentBridge.subscribeDocumentEvents((event) => {
    if (event.type === 'revision-changed') {
      revisionEvents.push({ revision: event.revision, message: event.message })
    }
  })
  cleanupFns.push(unsubscribe)

  // Re-rendering without changing contentRevision or filePath must not bump revision.
  await harness.render({ file, contentRevision: 0 })
  assert.equal(documentBridge.getDocVersion().revision, 0)
  assert.equal(revisionEvents.length, 0)

  // Editing the slide and bumping contentRevision re-registers provider for the same path.
  file.bytes = encodeSlideText('Slide One v2')
  await harness.render({ file, contentRevision: 1 })

  const versionAfter = documentBridge.getDocVersion()
  assert.equal(versionAfter.documentGeneration, versionBefore.documentGeneration)
  assert.equal(versionAfter.revision, 1)
  assert.equal(docVersionMatches(versionAfter, versionBefore), false)
  assert.deepEqual(revisionEvents, [{ revision: 1, message: 'user-edit' }])

  const staleRead = await documentBridge.execute({
    action: 'readDocument',
    expectedVersion: versionBefore,
  }) as { success: boolean; errorCode?: string; currentVersion?: { documentGeneration: number; revision: number } }
  assert.equal(staleRead.success, false)
  assert.equal(staleRead.errorCode, 'STALE_VERSION')
  assert.equal(staleRead.currentVersion?.revision, 1)

  const freshRead = await documentBridge.execute({
    action: 'readDocument',
    expectedVersion: versionAfter,
  }) as { success: boolean; content?: string }
  assert.equal(freshRead.success, true)
  assert.match(freshRead.content ?? '', /Slide One v2/)
})
