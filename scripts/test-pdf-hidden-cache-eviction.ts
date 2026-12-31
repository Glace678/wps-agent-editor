import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { createElement, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  clearAllRegisteredCaches,
  evictIdleCaches,
  getRegisteredCacheParticipantIds,
  notifyFileMutated,
} from '../src/lib/cache-lifecycle'
import { handleWindowOccludedEvent, resetWindowEventStateForTest } from '../src/lib/window-events'
import { DESKTOP_COMMANDS } from '../src/platform/commands'
import { desktopApi } from '../src/platform/desktop'
import { forgetFileGrant, registerFileGrant } from '../src/platform/grants'
import { configureTauriBindings } from '../src/platform/transport'
import { MuPdfClientError, MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import { validPdfResult, type PdfPageInfo, type PdfPageLink, type PdfStampPreviewResult, type PdfTextLayer, type PdfWorkerRequest } from '../src/lightweight-office/pdf/mupdf-protocol'
import {
  PdfViewStateCache,
  createDefaultPdfViewState,
  pdfViewStateCache,
} from '../src/lightweight-office/editors/pdf-view-state-cache'
import {
  registerPdfViewerCacheEviction,
  usePdfStampPreviewLoader,
  type PdfStampPreviewClient,
  type PdfUiAnnotation,
  type RenderedPage,
} from '../src/lightweight-office/editors/PdfViewer'
import type { StampPreviewInFlightToken } from '../src/lightweight-office/editors/pdf-stamp-preview-cache'
import { PdfPageOrganizer } from '../src/lightweight-office/editors/PdfPageOrganizer'

const { act } = React
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

class MockWorkerPort extends EventTarget {
  readonly requests: PdfWorkerRequest[] = []
  terminated = false

  postMessage(request: PdfWorkerRequest): void {
    this.requests.push(request)
  }

  respond(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }

  terminate(): void {
    this.terminated = true
  }
}

function makeMockBitmap(id: string, closedIds: string[], width = 800, height = 1100): ImageBitmap {
  return {
    width,
    height,
    close() {
      closedIds.push(id)
    },
  } as unknown as ImageBitmap
}

function makeRenderedPage(pageIndex: number, closedIds: string[]): RenderedPage {
  return {
    bitmap: makeMockBitmap(`page-${pageIndex}`, closedIds),
    renderId: pageIndex + 1,
    targetWidth: 800,
    rotation: 0,
    deviceScale: 2,
    width: 800,
    height: 1100,
    decodedBytes: 800 * 1100 * 4,
  }
}

function makeTextLayer(pageIndex: number): PdfTextLayer {
  return {
    pageIndex,
    lines: [],
    paragraphs: [],
    images: [],
  }
}

async function testPdfViewStateCacheMutationAndLifecycle(): Promise<void> {
  pdfViewStateCache.clear()
  assert.ok(
    getRegisteredCacheParticipantIds().includes('pdfViewStateCache'),
    'pdfViewStateCache must register with cache-lifecycle',
  )

  const snapA = { ...createDefaultPdfViewState(), currentPage: 12, scrollTop: 4800, zoom: 1.5 }
  const snapB = { ...createDefaultPdfViewState(), currentPage: 4, scrollTop: 900, zoom: 1.25 }
  pdfViewStateCache.set('/workspace/report.pdf', snapA, 1_000)
  pdfViewStateCache.set('/workspace/other.pdf', snapB, 1_000)

  // External file mutation invalidates only the affected path (normalized).
  notifyFileMutated('/workspace//report.pdf')
  assert.equal(pdfViewStateCache.peek('/workspace/report.pdf'), undefined, 'mutated path must be evicted immediately')
  assert.equal(pdfViewStateCache.peek('/workspace/other.pdf')?.currentPage, 4, 'unrelated path must remain cached')

  // Desktop file mutations (rename/delete/historyRestore) propagate via subscribeDesktopFileMutation bridge.
  configureTauriBindings({
    invoke: async <T>(command: string) => {
      if (command === DESKTOP_COMMANDS.files.rename) {
        return { success: true, path: '/workspace/renamed.pdf', grantId: 'grant-pdf-renamed' } as T
      }
      if (
        command === DESKTOP_COMMANDS.files.delete
        || command === DESKTOP_COMMANDS.files.historyRestore
      ) {
        return { success: true } as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })
  try {
    pdfViewStateCache.set('/workspace/src.pdf', snapA, 1_000)
    pdfViewStateCache.set('/workspace/renamed.pdf', snapB, 1_000)
    registerFileGrant({ path: '/workspace/src.pdf', grantId: 'grant-pdf-src' }, 'document')
    await desktopApi.files.rename('/workspace/src.pdf', 'renamed.pdf')
    assert.equal(pdfViewStateCache.peek('/workspace/src.pdf'), undefined, 'desktopApi.files.rename must evict source pdfViewStateCache')
    assert.equal(pdfViewStateCache.peek('/workspace/renamed.pdf'), undefined, 'desktopApi.files.rename must evict target pdfViewStateCache')
    forgetFileGrant('/workspace/renamed.pdf')

    pdfViewStateCache.set('/workspace/delete-me.pdf', snapA, 1_000)
    registerFileGrant({ path: '/workspace/delete-me.pdf', grantId: 'grant-pdf-del' }, 'document')
    await desktopApi.files.delete('/workspace/delete-me.pdf')
    assert.equal(pdfViewStateCache.peek('/workspace/delete-me.pdf'), undefined, 'desktopApi.files.delete must evict pdfViewStateCache')

    pdfViewStateCache.set('/workspace/restore-me.pdf', snapA, 1_000)
    registerFileGrant({ path: '/workspace/restore-me.pdf', grantId: 'grant-pdf-rest' }, 'document')
    await desktopApi.files.historyRestore('/workspace/restore-me.pdf', 'v1')
    assert.equal(pdfViewStateCache.peek('/workspace/restore-me.pdf'), undefined, 'desktopApi.files.historyRestore must evict pdfViewStateCache')
    forgetFileGrant('/workspace/restore-me.pdf')
  } finally {
    configureTauriBindings(undefined)
  }

  // Idle sweep evicts entries older than TTL while keeping recently accessed entries.
  pdfViewStateCache.set('/workspace/fresh.pdf', snapA, 50_000)
  const evicted = evictIdleCaches(10_000, 55_000)
  assert.ok(evicted >= 1, 'evictIdleCaches should evict stale pdfViewStateCache entries')
  assert.equal(pdfViewStateCache.peek('/workspace/other.pdf'), undefined, 'stale entry must be evicted by TTL')
  assert.equal(pdfViewStateCache.peek('/workspace/fresh.pdf')?.currentPage, 12, 'fresh entry must survive TTL sweep')

  // Hidden eviction clears remaining entries.
  clearAllRegisteredCaches()
  assert.equal(pdfViewStateCache.size, 0, 'clearAllRegisteredCaches must clear pdfViewStateCache')

  // Direct unit check on PdfViewStateCache.evictIdle touching lastAccessedAt via get().
  const localCache = new PdfViewStateCache(4)
  localCache.set('/a.pdf', snapA, 1_000)
  localCache.set('/b.pdf', snapB, 1_000)
  assert.equal(localCache.get('/a.pdf', 8_000)?.currentPage, 12)
  assert.equal(localCache.evictIdle(5_000, 10_000), 1)
  assert.equal(localCache.peek('/b.pdf'), undefined)
  assert.equal(localCache.peek('/a.pdf')?.currentPage, 12)
}

async function testWorkerClientTrimStoreAndCancelPageLinks(): Promise<void> {
  assert.equal(validPdfResult('trimStore', { trimmed: true }), true)
  assert.equal(validPdfResult('trimStore', { trimmed: false }), true)
  assert.equal(validPdfResult('trimStore', {}), false)
  assert.equal(validPdfResult('cancelPageLinks', {}), false)

  const port = new MockWorkerPort()
  const client = new MuPdfWorkerClient('doc-trim', { worker: port as unknown as Worker })

  // Queue two page-link loads (visible page 2, off-screen page 9) and cancel off-screen.
  const keepLinksPromise = client.loadPageLinks(2, 'high')
  const offscreenLinksPromise = client.loadPageLinks(9, 'low')
  const offscreenTextPromise = client.loadTextLayer(9, 'low')

  client.cancelPageLinks({ keepPages: [2] })
  await assert.rejects(
    offscreenLinksPromise,
    (error: unknown) => error instanceof MuPdfClientError && error.code === 'page-links-cancelled',
    'off-screen loadPageLinks must reject with page-links-cancelled',
  )
  const cancelLinksReq = port.requests.find((req) => req.type === 'cancelPageLinks')
  assert.ok(cancelLinksReq, 'client must forward cancelPageLinks to worker')
  assert.deepEqual(cancelLinksReq.keepPages, [2])

  // Complete remaining page-2 links and page-9 text layer, then prune off-screen client caches.
  const page2LinksReq = port.requests.find((req) => req.type === 'loadPageLinks' && req.pageIndex === 2)
  assert.ok(page2LinksReq)
  port.respond({
    requestId: page2LinksReq.requestId,
    documentId: 'doc-trim',
    ok: true,
    result: [],
  })
  assert.deepEqual(await keepLinksPromise, [])

  const page9TextReq = port.requests.find((req) => req.type === 'loadTextLayer' && req.pageIndex === 9)
  assert.ok(page9TextReq)
  port.respond({
    requestId: page9TextReq.requestId,
    documentId: 'doc-trim',
    ok: true,
    result: makeTextLayer(9),
  })
  await offscreenTextPromise

  const pruned = client.evictOffscreenCaches([2])
  assert.equal(pruned, 1, 'evictOffscreenCaches must prune off-screen page 9 metadata while keeping page 2')

  // Trigger trimStore and verify shrinkStoreCalls telemetry increments.
  assert.equal(client.memoryStats.shrinkStoreCalls, 0)
  const trimPromise = client.trimStore(0)
  const trimReq = port.requests.find((req) => req.type === 'trimStore')
  assert.ok(trimReq, 'client.trimStore must post a trimStore worker request')
  assert.equal(trimReq.percent, 0)
  port.respond({
    requestId: trimReq.requestId,
    documentId: 'doc-trim',
    ok: true,
    result: { trimmed: true },
    telemetry: { shrinkStoreCalls: 1 },
  })
  const trimResult = await trimPromise
  assert.deepEqual(trimResult, { trimmed: true })
  assert.equal(client.memoryStats.shrinkStoreCalls, 1, 'shrinkStoreCalls must increment after trimStore')

  client.dispose()
  // Calling trimStore on a disposed client resolves safely without throwing.
  assert.deepEqual(await client.trimStore(0), { trimmed: false })

  // Verify worker scheduling contract: trimStore is non-barrier and low priority.
  const workerSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/pdf/mupdf.worker.ts'),
    'utf8',
  )
  assert.ok(
    workerSrc.includes("request.type !== 'trimStore'"),
    'trimStore must be excluded from isBarrierRequest in mupdf.worker.ts',
  )
  assert.ok(
    /if \(request\.type === 'trimStore'\) return [67]/.test(workerSrc),
    'trimStore must run at low read priority in mupdf.worker.ts',
  )
}

async function testPdfViewerHiddenCacheEviction(): Promise<void> {
  const closedIds: string[] = []
  const revokedUrls: string[] = []
  const port = new MockWorkerPort()
  const client = new MuPdfWorkerClient('doc-viewer', { worker: port as unknown as Worker })

  const renderedPagesRef = {
    current: new Map<number, RenderedPage>([
      [0, makeRenderedPage(0, closedIds)],
      [4, makeRenderedPage(4, closedIds)],
      [5, makeRenderedPage(5, closedIds)],
      [10, makeRenderedPage(10, closedIds)],
    ]),
  }
  const inFlightRendersRef = {
    current: new Map<number, unknown>([
      [4, { width: 800, rotation: 0, sequence: 1 }],
      [6, { width: 800, rotation: 0, sequence: 2 }],
    ]),
  }
  const textLayersRef = {
    current: new Map<number, PdfTextLayer>([
      [0, makeTextLayer(0)],
      [4, makeTextLayer(4)],
      [5, makeTextLayer(5)],
      [10, makeTextLayer(10)],
    ]),
  }
  const pageLinksRef = {
    current: new Map<number, PdfPageLink[]>([
      [0, []],
      [4, []],
      [5, []],
      [10, []],
    ]),
  }
  const previewUrlsRef = {
    current: new Map<string, string>([
      ['stamp-visible', 'blob:visible'],
      ['stamp-offscreen', 'blob:offscreen'],
    ]),
  }
  const previewRectDimsRef = {
    current: new Map<string, string>([
      ['stamp-visible', '10x10'],
      ['stamp-offscreen', '20x20'],
    ]),
  }
  const annotations: PdfUiAnnotation[] = [
    {
      id: 'stamp-visible',
      type: 'image',
      pageIndex: 4,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
    {
      id: 'stamp-offscreen',
      type: 'image',
      pageIndex: 10,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
  ]

  let renderRevBumps = 0
  let textRevBumps = 0
  let linksRevBumps = 0
  let previewRevBumps = 0

  const unregister = registerPdfViewerCacheEviction({
    filePath: '/docs/60-pages.pdf',
    clientRef: { current: client },
    getVisiblePages: () => new Set([4]),
    getIdleProtectedPages: () => new Set([4, 5]),
    getPinnedSelectionSpan: () => null,
    getAnnotations: () => annotations,
    renderedPagesRef,
    inFlightRendersRef,
    textLayersRef,
    pageLinksRef,
    previewUrlsRef,
    previewRectDimsRef,
    onRenderedPagesChanged: () => { renderRevBumps += 1 },
    onTextLayersChanged: () => { textRevBumps += 1 },
    onPageLinksChanged: () => { linksRevBumps += 1 },
    onPreviewUrlsChanged: () => { previewRevBumps += 1 },
    revokeBlobUrl: (url) => { revokedUrls.push(url) },
  })

  try {
    // 1. Periodic idle sweep evicts pages outside renderTargets ([4, 5]), keeping [4, 5].
    evictIdleCaches(60_000, Date.now())
    assert.deepEqual([...renderedPagesRef.current.keys()].sort((a, b) => a - b), [4, 5])
    assert.ok(closedIds.includes('page-0') && closedIds.includes('page-10'))
    assert.ok(!closedIds.includes('page-4') && !closedIds.includes('page-5'))
    assert.deepEqual([...textLayersRef.current.keys()].sort((a, b) => a - b), [4, 5])
    assert.deepEqual([...pageLinksRef.current.keys()].sort((a, b) => a - b), [4, 5])
    assert.deepEqual(revokedUrls, ['blob:offscreen'])
    assert.equal(previewUrlsRef.current.has('stamp-visible'), true)
    assert.equal(previewRectDimsRef.current.has('stamp-offscreen'), false)
    assert.equal(
      port.requests.some((req) => req.type === 'trimStore'),
      false,
      'idle sweep should not trigger worker trimStore',
    )

    // 2. Hidden eviction (clearAllRegisteredCaches) evicts non-visible overscan page 5,
    // preserves visible page 4, cancels off-screen requests, and invokes trimStore.
    clearAllRegisteredCaches()

    assert.deepEqual([...renderedPagesRef.current.keys()], [4], 'only visible page 4 must remain in renderedPagesRef')
    assert.ok(closedIds.includes('page-5'), 'evicted overscan page 5 ImageBitmap must be closed')
    assert.ok(!closedIds.includes('page-4'), 'visible page 4 ImageBitmap must remain open')
    assert.deepEqual([...inFlightRendersRef.current.keys()], [4], 'off-screen in-flight render 6 must be dropped')
    assert.deepEqual([...textLayersRef.current.keys()], [4], 'non-visible textLayersRef must be cleared')
    assert.deepEqual([...pageLinksRef.current.keys()], [4], 'non-visible pageLinksRef must be cleared')
    assert.equal(renderRevBumps, 2)
    assert.equal(textRevBumps, 2)
    assert.equal(linksRevBumps, 2)
    assert.equal(previewRevBumps, 1)

    const cancelRendersReq = port.requests.find((req) => req.type === 'cancelRenders')
    const cancelTextReq = port.requests.find((req) => req.type === 'cancelTextLayers')
    const cancelLinksReq = port.requests.find((req) => req.type === 'cancelPageLinks')
    const trimReq = port.requests.find((req) => req.type === 'trimStore')
    assert.ok(cancelRendersReq && cancelRendersReq.scope === 'viewport')
    assert.deepEqual(cancelRendersReq.keepPages, [4])
    assert.ok(cancelTextReq)
    assert.deepEqual(cancelTextReq.keepPages, [4])
    assert.ok(cancelLinksReq)
    assert.deepEqual(cancelLinksReq.keepPages, [4])
    assert.ok(trimReq, 'hidden eviction must trigger worker trimStore')

    port.respond({
      requestId: trimReq.requestId,
      documentId: 'doc-viewer',
      ok: true,
      result: { trimmed: true },
      telemetry: { shrinkStoreCalls: 1 },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(client.memoryStats.shrinkStoreCalls, 1, 'shrinkStoreCalls must increment on hidden eviction')
  } finally {
    unregister()
    client.dispose()
  }
}

async function testPdfPageOrganizerHiddenEvictionAndRestore(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="org"></div></body></html>', {
    url: 'http://localhost/',
  })
  const keys = [
    'window',
    'document',
    'Element',
    'HTMLElement',
    'HTMLCanvasElement',
    'Node',
    'Event',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const previous = new Map(
    keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )
  let visibilityState: DocumentVisibilityState = 'visible'
  Object.defineProperty(dom.window.document, 'visibilityState', {
    configurable: true,
    get: () => visibilityState,
  })
  Object.defineProperty(dom.window.document, 'hidden', {
    configurable: true,
    get: () => visibilityState === 'hidden',
  })
  Object.defineProperty(dom.window.HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => ({
      clearRect() {},
      drawImage() {},
      putImageData() {},
    }),
  })
  const overrides: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLCanvasElement: dom.window.HTMLCanvasElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const closedIds: string[] = []
  const renderedPages: number[] = []
  const cancelCalls: Array<{ keepPages?: number[]; scope?: string }> = []
  const mockClient = {
    render(pageIndex: number) {
      renderedPages.push(pageIndex)
      return Promise.resolve({
        pageIndex,
        width: 160,
        height: 226,
        bitmap: makeMockBitmap(`thumb-${pageIndex}-v${renderedPages.length}`, closedIds, 160, 226),
      })
    },
    cancelRenders(options?: { keepPages?: number[]; scope?: string }) {
      cancelCalls.push(options ?? {})
    },
  } as unknown as MuPdfWorkerClient

  const pages: PdfPageInfo[] = [
    { index: 0, width: 612, height: 792 },
    { index: 1, width: 612, height: 792 },
    { index: 2, width: 612, height: 792 },
  ]
  const container = dom.window.document.getElementById('org')!
  const reactRoot = createRoot(container)
  const clientRef = { current: mockClient }

  try {
    await act(async () => {
      reactRoot.render(
        createElement(PdfPageOrganizer, {
          pages,
          currentPage: 1,
          selectedPages: [0],
          canAssemble: true,
          busy: false,
          clientRef,
          thumbnailVersion: 0,
          rotation: 0,
          onSelectPages: () => {},
          onGoToPage: () => {},
          onInsertBlankPage: () => {},
          onMergePdf: () => {},
          onRotatePages: () => {},
          onDeletePages: () => {},
          onReorderPages: () => {},
          onExportPages: () => {},
        }),
      )
      await new Promise((resolve) => setTimeout(resolve, 25))
    })

    assert.deepEqual(renderedPages, [0, 1, 2], 'organizer must render visible thumbnails on mount')
    assert.equal(closedIds.length, 0, 'rendered thumbnails must stay open while visible')

    // Simulate hidden eviction via cache-lifecycle.
    visibilityState = 'hidden'
    cancelCalls.length = 0
    await act(async () => {
      clearAllRegisteredCaches()
      await new Promise((resolve) => setTimeout(resolve, 10))
    })

    assert.equal(closedIds.length, 3, 'hidden eviction must close all 3 organizer thumbnail ImageBitmaps')
    assert.ok(
      cancelCalls.some((call) => call.scope === 'thumbnail' && Array.isArray(call.keepPages) && call.keepPages.length === 0),
      'hidden eviction must cancel all queued thumbnail renders',
    )

    // Returning to visible must re-render the visible thumbnails.
    const countBeforeRestore = renderedPages.length
    visibilityState = 'visible'
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
    assert.equal(
      renderedPages.length,
      countBeforeRestore + 3,
      'returning to visible must re-render visible organizer thumbnails after hidden eviction',
    )
  } finally {
    await act(async () => {
      reactRoot.unmount()
    })
    resetWindowEventStateForTest()
    for (const [key, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
}

async function testWarmPoolHiddenEvictionAndActiveWorkerIsolation(): Promise<void> {
  assert.ok(
    getRegisteredCacheParticipantIds().includes('mupdfWarmPool'),
    'mupdfWarmPool must register with cache-lifecycle on module load',
  )

  const createdPorts: MockWorkerPort[] = []
  class TrackedMockWorker extends MockWorkerPort {
    constructor() {
      super()
      createdPorts.push(this)
    }
  }

  const originalWorkerDesc = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
  Object.defineProperty(globalThis, 'Worker', {
    configurable: true,
    writable: true,
    value: TrackedMockWorker,
  })
  MuPdfWorkerClient.clearWarmPool()

  try {
    // 1. Idle TTL sweep leaves freshly parked warm worker alive, then evicts once past TTL.
    MuPdfWorkerClient.warmup()
    assert.equal(MuPdfWorkerClient.hasWarmWorker, true, 'warmup must park a standby warm worker')
    const idleWarmPort = createdPorts[createdPorts.length - 1]
    assert.ok(idleWarmPort, 'warmup must spawn a worker')
    assert.equal(idleWarmPort.terminated, false)

    const now = Date.now()
    evictIdleCaches(60_000, now + 5_000)
    assert.equal(MuPdfWorkerClient.hasWarmWorker, true, 'freshly parked warm worker must survive short idle sweep')
    assert.equal(idleWarmPort.terminated, false)

    const evictedCount = evictIdleCaches(60_000, now + 65_000)
    assert.ok(evictedCount >= 1, 'expired warm worker must be counted by evictIdleCaches')
    assert.equal(MuPdfWorkerClient.hasWarmWorker, false, 'expired warm worker must be evicted by idle TTL')
    assert.equal(idleWarmPort.terminated, true, 'expired warm worker must be terminated')

    // 2. Window-hidden clearAllRegisteredCaches() terminates only the parked warm worker
    //    and never terminates an active document worker executing a save or extractPages job.
    MuPdfWorkerClient.warmup()
    assert.equal(MuPdfWorkerClient.hasWarmWorker, true)
    const parkedPort = createdPorts[createdPorts.length - 1]
    assert.ok(parkedPort)

    const activePort = new MockWorkerPort()
    const activeClient = new MuPdfWorkerClient('active-save-doc', {
      worker: activePort as unknown as Worker,
    })
    try {
      const savePromise = activeClient.save()
      const saveReq = activePort.requests.find((req) => req.type === 'save')
      assert.ok(saveReq, 'active client must post save request')

      clearAllRegisteredCaches()

      assert.equal(MuPdfWorkerClient.hasWarmWorker, false, 'hidden eviction must immediately clear parked warm pool')
      assert.equal(parkedPort.terminated, true, 'parked standby worker must be terminated on hidden eviction')
      assert.equal(activePort.terminated, false, 'active worker executing save must never be terminated by warm pool clear')

      const savedPayload = new TextEncoder().encode('%PDF-1.7\nsaved').buffer
      activePort.respond({
        requestId: saveReq.requestId,
        documentId: 'active-save-doc',
        ok: true,
        result: { data: savedPayload },
      })
      const saved = await savePromise
      assert.equal(saved.data.byteLength, savedPayload.byteLength, 'in-flight save must complete after hidden warm pool clear')
    } finally {
      activeClient.dispose()
    }
  } finally {
    MuPdfWorkerClient.clearWarmPool()
    if (originalWorkerDesc) {
      Object.defineProperty(globalThis, 'Worker', originalWorkerDesc)
    } else {
      Reflect.deleteProperty(globalThis, 'Worker')
    }
  }
}

async function testPdfViewerStampPreviewEvictionAndHiddenRestore(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="stamp-host"></div></body></html>', {
    url: 'http://localhost/',
  })
  const keys = [
    'window',
    'document',
    'Element',
    'HTMLElement',
    'Node',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const previous = new Map(
    keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )
  let visibilityState: DocumentVisibilityState = 'visible'
  Object.defineProperty(dom.window.document, 'visibilityState', {
    configurable: true,
    get: () => visibilityState,
  })
  Object.defineProperty(dom.window.document, 'hidden', {
    configurable: true,
    get: () => visibilityState === 'hidden',
  })
  const overrides: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  resetWindowEventStateForTest()

  const renderCalls: Array<{ id: string; pageIndex: number | undefined }> = []
  const revokedUrls: string[] = []
  let nextBlobSeq = 0
  let deferredResizeResolve: ((result: PdfStampPreviewResult) => void) | null = null
  let deferFirstResize = false

  const mockClient: PdfStampPreviewClient = {
    renderStampPreview(annotationId: string, pageIndex?: number) {
      renderCalls.push({ id: annotationId, pageIndex })
      if (annotationId === 'stamp-resize' && deferFirstResize) {
        deferFirstResize = false
        return new Promise<PdfStampPreviewResult>((resolve) => {
          deferredResizeResolve = resolve
        })
      }
      return Promise.resolve({
        annotationId,
        previewPng: new Uint8Array([1, 2, 3, 4]).buffer,
      })
    },
  }

  let visiblePagesSet = new Set([4])
  const idleProtectedPagesSet = new Set([4, 5])
  const mountedPagesSet = new Set([4, 5, 6])

  const initialAnnotations: PdfUiAnnotation[] = [
    {
      id: 'stamp-visible',
      type: 'image',
      pageIndex: 4,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
    {
      id: 'stamp-overscan',
      type: 'image',
      pageIndex: 5,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
    {
      id: 'stamp-buffer',
      type: 'image',
      pageIndex: 6,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
  ]

  let previewRevBumps = 0
  let reloadTickBumps = 0
  const previewUrlsRef = { current: new Map<string, string>() }
  const previewRectDimsRef = { current: new Map<string, string>() }
  const inFlightStampPreviewsRef = { current: new Map<string, StampPreviewInFlightToken>() }
  const stampPreviewVersionRef = { current: new Map<string, number>() }
  const previewEpochRef = { current: 0 }
  const annotationsRef: { current: readonly PdfUiAnnotation[] } = { current: initialAnnotations }
  let setHostAnnotations: React.Dispatch<React.SetStateAction<readonly PdfUiAnnotation[]>> | null = null

  function StampPreviewHarness() {
    const [annotations, setAnnotations] = useState<readonly PdfUiAnnotation[]>(initialAnnotations)
    const [, setPreviewRevision] = useState(0)
    const [previewReloadTick, setPreviewReloadTick] = useState(0)
    const clientRef = useRef<PdfStampPreviewClient | null>(mockClient)
    const mountedPagesRef = useRef<ReadonlySet<number>>(mountedPagesSet)
    const renderedPagesRef = useRef(new Map<number, RenderedPage>())
    const inFlightRendersRef = useRef(new Map<number, unknown>())
    const textLayersRef = useRef(new Map<number, PdfTextLayer>())
    const pageLinksRef = useRef(new Map<number, PdfPageLink[]>())

    setHostAnnotations = setAnnotations
    annotationsRef.current = annotations

    const bumpPreviewRevision: React.Dispatch<React.SetStateAction<number>> = (updater) => {
      previewRevBumps += 1
      setPreviewRevision(updater)
    }
    const bumpReloadTick: React.Dispatch<React.SetStateAction<number>> = (updater) => {
      reloadTickBumps += 1
      setPreviewReloadTick(updater)
    }

    useEffect(() => registerPdfViewerCacheEviction({
      filePath: '/docs/stamps.pdf',
      clientRef: { current: null },
      getVisiblePages: () => visiblePagesSet,
      getIdleProtectedPages: () => idleProtectedPagesSet,
      getPinnedSelectionSpan: () => null,
      getAnnotations: () => annotationsRef.current,
      renderedPagesRef,
      inFlightRendersRef,
      textLayersRef,
      pageLinksRef,
      previewUrlsRef,
      previewRectDimsRef,
      onRenderedPagesChanged: () => {},
      onTextLayersChanged: () => {},
      onPageLinksChanged: () => {},
      onPreviewUrlsChanged: () => bumpPreviewRevision((value) => value + 1),
      onRestoreHiddenStampPreviews: () => bumpReloadTick((value) => value + 1),
      revokeBlobUrl: (url) => {
        revokedUrls.push(url)
      },
    }), [])

    usePdfStampPreviewLoader({
      clientRef,
      pagesLength: 10,
      annotations,
      annotationsRef,
      mountedPages: mountedPagesSet,
      mountedPagesRef,
      previewUrlsRef,
      previewRectDimsRef,
      inFlightStampPreviewsRef,
      stampPreviewVersionRef,
      previewEpochRef,
      previewReloadTick,
      setPreviewRevision: bumpPreviewRevision,
      setPreviewReloadTick: bumpReloadTick,
      createObjectUrl: () => {
        nextBlobSeq += 1
        return `blob:stamp-${nextBlobSeq}`
      },
    })

    return createElement('div', { 'data-preview-count': previewUrlsRef.current.size })
  }

  const container = dom.window.document.getElementById('stamp-host')!
  const reactRoot = createRoot(container)

  try {
    // 1. Initial mount renders all 3 mounted stamps.
    await act(async () => {
      reactRoot.render(createElement(StampPreviewHarness))
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.deepEqual(
      renderCalls.map((call) => call.id),
      ['stamp-visible', 'stamp-overscan', 'stamp-buffer'],
      'initial mount must lazily load all mounted stamp previews',
    )
    assert.equal(previewUrlsRef.current.size, 3)
    assert.equal(reloadTickBumps, 0)

    // 2. Periodic idle sweep evicts stamp-buffer (page 6), bumps view revision only,
    //    and MUST NOT re-trigger renderStampPreview (breaks 60s ping-pong loop).
    const callsBeforeIdle = renderCalls.length
    const revBeforeIdle = previewRevBumps
    await act(async () => {
      evictIdleCaches(60_000, Date.now())
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.equal(previewUrlsRef.current.has('stamp-buffer'), false, 'idle sweep must evict stamp-buffer')
    assert.equal(previewUrlsRef.current.has('stamp-visible'), true)
    assert.equal(previewUrlsRef.current.has('stamp-overscan'), true)
    assert.equal(revokedUrls.length, 1)
    assert.equal(previewRevBumps, revBeforeIdle + 1, 'idle sweep must bump previewRevision to repaint')
    assert.equal(reloadTickBumps, 0, 'idle sweep must not bump previewReloadTick')
    assert.equal(renderCalls.length, callsBeforeIdle, 'idle sweep must not re-trigger renderStampPreview')

    // Visibility event after idle-only eviction must not trigger hidden restore.
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.equal(reloadTickBumps, 0)
    assert.equal(renderCalls.length, callsBeforeIdle)

    // 3. Hidden clear() evicts stamp-overscan (page 5), bumps view revision only,
    //    and MUST NOT wake up worker while hidden.
    visibilityState = 'hidden'
    const revBeforeHiddenClear = previewRevBumps
    await act(async () => {
      clearAllRegisteredCaches()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.equal(previewUrlsRef.current.has('stamp-overscan'), false, 'hidden clear must evict stamp-overscan')
    assert.equal(previewUrlsRef.current.has('stamp-visible'), true, 'hidden clear must preserve visible stamp')
    assert.equal(previewRevBumps, revBeforeHiddenClear + 1, 'hidden clear must bump previewRevision')
    assert.equal(reloadTickBumps, 0, 'hidden clear must not bump previewReloadTick while hidden')
    assert.equal(renderCalls.length, callsBeforeIdle, 'hidden clear must not call renderStampPreview while hidden')

    // 4. Returning to visible restores evicted mounted stamp previews once.
    visibilityState = 'visible'
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.equal(reloadTickBumps, 1, 'visibility restore must bump previewReloadTick once')
    assert.deepEqual(
      renderCalls.slice(callsBeforeIdle).map((call) => call.id),
      ['stamp-overscan', 'stamp-buffer'],
      'visibility restore must re-render missing mounted stamps',
    )
    assert.equal(previewUrlsRef.current.size, 3)

    // Subsequent visibilitychange without a new hidden eviction is a no-op.
    const callsAfterVisibleRestore = renderCalls.length
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.equal(reloadTickBumps, 1)
    assert.equal(renderCalls.length, callsAfterVisibleRestore)

    // 5. Window occlusion clear() + un-occlusion restore follows the same gate.
    handleWindowOccludedEvent({ occluded: true })
    await act(async () => {
      clearAllRegisteredCaches()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.equal(previewUrlsRef.current.has('stamp-overscan'), false)
    assert.equal(previewUrlsRef.current.has('stamp-buffer'), false)
    assert.equal(reloadTickBumps, 1, 'occluded clear must not bump previewReloadTick while occluded')
    assert.equal(renderCalls.length, callsAfterVisibleRestore, 'occluded clear must not call renderStampPreview while occluded')

    await act(async () => {
      handleWindowOccludedEvent({ occluded: false })
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.equal(reloadTickBumps, 2, 'un-occluding window must bump previewReloadTick once')
    assert.deepEqual(
      renderCalls.slice(callsAfterVisibleRestore).map((call) => call.id),
      ['stamp-overscan', 'stamp-buffer'],
    )

    // 6. Hidden clear() that evicts 0 stamp previews must not arm the restore gate.
    visiblePagesSet = new Set([4, 5, 6])
    const callsBeforeZeroEvict = renderCalls.length
    visibilityState = 'hidden'
    await act(async () => {
      clearAllRegisteredCaches()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    visibilityState = 'visible'
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.equal(reloadTickBumps, 2, 'zero-eviction clear must not bump previewReloadTick on restore')
    assert.equal(renderCalls.length, callsBeforeZeroEvict)

    // 7. retryForUpdatedDims bumps previewReloadTick and triggers a second renderStampPreview
    //    when a stamp's rect dimensions change while its preview request is in flight.
    deferFirstResize = true
    const resizeStampInitial: PdfUiAnnotation = {
      id: 'stamp-resize',
      type: 'image',
      pageIndex: 4,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    }
    await act(async () => {
      setHostAnnotations?.([...initialAnnotations, resizeStampInitial])
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.ok(deferredResizeResolve, 'first stamp-resize renderStampPreview must be in flight')
    const resizeCallsAfterFirst = renderCalls.filter((call) => call.id === 'stamp-resize').length
    assert.equal(resizeCallsAfterFirst, 1)

    // Update live stamp rect dims before the in-flight response settles.
    annotationsRef.current = [
      ...initialAnnotations,
      {
        ...resizeStampInitial,
        rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 },
      },
    ]
    const reloadBeforeRetry = reloadTickBumps
    await act(async () => {
      deferredResizeResolve?.({
        annotationId: 'stamp-resize',
        previewPng: new Uint8Array([9, 9, 9]).buffer,
      })
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
    assert.equal(
      reloadTickBumps,
      reloadBeforeRetry + 1,
      'retryForUpdatedDims must bump previewReloadTick when dims changed in flight',
    )
    const resizeCallsAfterRetry = renderCalls.filter((call) => call.id === 'stamp-resize').length
    assert.equal(
      resizeCallsAfterRetry,
      2,
      'retryForUpdatedDims must trigger a follow-up renderStampPreview call',
    )
  } finally {
    await act(async () => {
      reactRoot.unmount()
    })
    resetWindowEventStateForTest()
    for (const [key, desc] of previous) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc)
      } else {
        Reflect.deleteProperty(globalThis, key)
      }
    }
    dom.window.close()
  }
}

async function main(): Promise<void> {
  await testPdfViewStateCacheMutationAndLifecycle()
  await testWorkerClientTrimStoreAndCancelPageLinks()
  await testPdfViewerHiddenCacheEviction()
  await testPdfViewerStampPreviewEvictionAndHiddenRestore()
  await testPdfPageOrganizerHiddenEvictionAndRestore()
  await testWarmPoolHiddenEvictionAndActiveWorkerIsolation()
  console.log('PDF hidden cache eviction, warm pool lifecycle, worker trimStore, and pdfViewStateCache lifecycle tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
