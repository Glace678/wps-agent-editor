import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { clearTimeout as clearRealTimeout, setTimeout as realTimeout } from 'node:timers'
import { MuPdfClientError, MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import { resolvePdfRenderScope, type PdfWorkerRequest } from '../src/lightweight-office/pdf/mupdf-protocol'
import {
  MAX_ORGANIZER_THUMBNAILS,
  clearOrganizerThumbnailLru,
  evictOrganizerThumbnailLru,
  releaseOrganizerThumbnail,
  setOrganizerThumbnailLru,
  touchOrganizerThumbnailLru,
  type RenderedOrganizerThumbnail,
} from '../src/lightweight-office/editors/pdf-organizer-thumbnails'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeMockBitmap(
  id: string,
  closedIds: string[],
  width = 160,
  height = 226,
): ImageBitmap {
  return {
    width,
    height,
    close() {
      closedIds.push(id)
    },
  } as unknown as ImageBitmap
}

function makeThumbnail(
  id: string,
  renderId: number,
  closedIds: string[],
): RenderedOrganizerThumbnail {
  return {
    bitmap: makeMockBitmap(id, closedIds),
    width: 160,
    height: 226,
    renderId,
  }
}

function testThumbnailLruCapAndLifecycle(): void {
  assert.equal(MAX_ORGANIZER_THUMBNAILS, 40)

  const closedIds: string[] = []
  const cache = new Map<number, RenderedOrganizerThumbnail>()

  // Simulate scrolling through a 200-page PDF in 10-page visible windows.
  for (let start = 0; start < 200; start += 5) {
    const visible = new Set<number>()
    for (let i = start; i < Math.min(200, start + 10); i += 1) {
      visible.add(i)
    }
    for (const idx of visible) {
      if (!cache.has(idx)) {
        setOrganizerThumbnailLru(
          cache,
          idx,
          makeThumbnail(`p-${idx}`, idx + 1, closedIds),
          visible,
          MAX_ORGANIZER_THUMBNAILS,
        )
      } else {
        touchOrganizerThumbnailLru(cache, idx)
      }
    }
    evictOrganizerThumbnailLru(cache, visible, MAX_ORGANIZER_THUMBNAILS)
    assert.ok(
      cache.size <= MAX_ORGANIZER_THUMBNAILS,
      `Expected cache size <= ${MAX_ORGANIZER_THUMBNAILS}, got ${cache.size}`,
    )
    for (const idx of visible) {
      assert.ok(cache.has(idx), `Currently visible page ${idx} must never be evicted`)
    }
  }

  assert.equal(cache.size, MAX_ORGANIZER_THUMBNAILS)
  assert.ok(!cache.has(0), 'Oldest off-screen thumbnail 0 must be evicted')
  assert.ok(closedIds.includes('p-0'), 'Evicted thumbnail 0 ImageBitmap must be closed')
  assert.ok(cache.has(199), 'Most recent visible thumbnail 199 must remain cached')
  assert.ok(!closedIds.includes('p-199'), 'Retained visible thumbnail 199 must remain open')

  // Touching an older cached page promotes it to MRU so a newer untouched page evicts first.
  const keysBeforeTouch = [...cache.keys()]
  const oldestCached = keysBeforeTouch[0]!
  const secondOldestCached = keysBeforeTouch[1]!
  touchOrganizerThumbnailLru(cache, oldestCached)
  setOrganizerThumbnailLru(
    cache,
    500,
    makeThumbnail('p-500', 501, closedIds),
    new Set([500]),
    MAX_ORGANIZER_THUMBNAILS,
  )
  assert.ok(cache.has(oldestCached), 'Touched page should survive LRU eviction')
  assert.ok(!cache.has(secondOldestCached), 'Untouched older page should evict first')
  assert.ok(closedIds.includes(`p-${secondOldestCached}`), 'Evicted untouched page must close bitmap')

  // Replacing an existing entry closes the previous ImageBitmap immediately.
  const prevClosedCount = closedIds.length
  setOrganizerThumbnailLru(
    cache,
    500,
    makeThumbnail('p-500-v2', 502, closedIds),
    new Set([500]),
    MAX_ORGANIZER_THUMBNAILS,
  )
  assert.equal(closedIds.length, prevClosedCount + 1)
  assert.equal(closedIds[closedIds.length - 1], 'p-500')

  // Clear / unmount closes every retained bitmap and empties the cache.
  const retainedBeforeClear = cache.size
  assert.equal(clearOrganizerThumbnailLru(cache), true)
  assert.equal(cache.size, 0)
  assert.equal(closedIds.length, prevClosedCount + 1 + retainedBeforeClear)
  assert.ok(closedIds.includes('p-500-v2'))
  assert.equal(clearOrganizerThumbnailLru(cache), false)

  // releaseOrganizerThumbnail tolerates null/undefined and already-closed bitmaps.
  releaseOrganizerThumbnail(null)
  releaseOrganizerThumbnail(undefined)
  const throwingEntry: RenderedOrganizerThumbnail = {
    bitmap: {
      width: 0,
      height: 0,
      close() {
        throw new Error('already closed')
      },
    } as unknown as ImageBitmap,
    rgba: new ArrayBuffer(4),
    width: 1,
    height: 1,
    renderId: 999,
  }
  releaseOrganizerThumbnail(throwingEntry)
  assert.equal(throwingEntry.bitmap, undefined)
  assert.equal(throwingEntry.rgba, undefined)
}

function testRenderScopeResolution(): void {
  assert.equal(resolvePdfRenderScope({}), 'viewport')
  assert.equal(resolvePdfRenderScope({ scope: 'viewport' }), 'viewport')
  assert.equal(resolvePdfRenderScope({ scope: 'thumbnail', includeWaeAnnotations: true }), 'thumbnail')
  assert.equal(resolvePdfRenderScope({ includeWaeAnnotations: true }), 'exempt')
}

class MockWorkerPort extends EventTarget {
  static latest: MockWorkerPort | undefined
  static receive: ((request: PdfWorkerRequest, port: MockWorkerPort) => void) | undefined
  readonly requests: PdfWorkerRequest[] = []
  terminated = false

  constructor() {
    super()
    MockWorkerPort.latest = this
  }

  postMessage(request: PdfWorkerRequest, transfer: Transferable[]): void {
    const cloned = structuredClone(request, { transfer })
    this.requests.push(cloned)
    MockWorkerPort.receive?.(cloned, this)
  }

  respond(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }

  reply(request: PdfWorkerRequest, result: unknown): void {
    this.respond({ requestId: request.requestId, documentId: request.documentId, ok: true, result })
  }

  terminate(): void {
    this.terminated = true
  }
}

function deadline<T>(promise: Promise<T>, label: string, ms = 3_000): Promise<T> {
  let timer: ReturnType<typeof realTimeout>
  const limit = new Promise<never>((_, reject) => {
    timer = realTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms)
  })
  return Promise.race([promise, limit]).finally(() => clearRealTimeout(timer))
}

async function testScopedWorkerCancellation(): Promise<void> {
  const originalWorker = globalThis.Worker
  // @ts-expect-error test mock Worker constructor
  globalThis.Worker = MockWorkerPort
  MockWorkerPort.receive = undefined
  try {
    const client = new MuPdfWorkerClient('scoped-cancel-doc')
    const port = MockWorkerPort.latest!
    assert.ok(port)

    const viewportReq = client.render(0, 800, 0, { priority: 'high', epoch: 1 })
    const exportReq = client.render(1, 1200, 0, {
      priority: 'high',
      includeWaeAnnotations: true,
      format: 'png',
    })
    const thumbVisibleReq = client.render(2, 160, 0, {
      priority: 'low',
      epoch: 1,
      includeWaeAnnotations: true,
      format: 'bitmap',
      scope: 'thumbnail',
    })
    const thumbOffscreenReq = client.render(9, 160, 0, {
      priority: 'low',
      epoch: 1,
      includeWaeAnnotations: true,
      format: 'bitmap',
      scope: 'thumbnail',
    })

    // 1. Thumbnail-scoped cancellation cancels off-screen thumbnail (page 9) ONLY;
    //    visible thumbnail (page 2), main viewport (page 0), and PNG export (page 1) stay alive.
    client.cancelRenders({ keepPages: [2], minEpoch: 1, scope: 'thumbnail' })

    await assert.rejects(
      thumbOffscreenReq,
      (error: unknown) => error instanceof MuPdfClientError && error.code === 'render-superseded',
    )

    const cancelMsg = port.requests.find((r) => r.type === 'cancelRenders')
    assert.ok(cancelMsg && cancelMsg.type === 'cancelRenders')
    assert.equal(cancelMsg.scope, 'thumbnail')
    assert.deepEqual(cancelMsg.keepPages, [2])

    // 2. Main viewport cancellation (default scope 'viewport') cancels viewport page 0
    //    WITHOUT cancelling visible thumbnail page 2 or PNG export page 1.
    client.cancelRenders({ keepPages: [5], minEpoch: 2 })
    await assert.rejects(
      viewportReq,
      (error: unknown) => error instanceof MuPdfClientError && error.code === 'render-superseded',
    )

    const pngHeader = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]).buffer
    port.reply(port.requests[1]!, { pageIndex: 1, width: 1, height: 1, png: pngHeader })
    port.reply(port.requests[2]!, { pageIndex: 2, width: 1, height: 1, rgba: new ArrayBuffer(4) })

    const exportRes = await deadline(exportReq, 'export render')
    const thumbRes = await deadline(thumbVisibleReq, 'visible thumbnail render')
    assert.equal(exportRes.pageIndex, 1)
    assert.equal(thumbRes.pageIndex, 2)

    client.dispose()
  } finally {
    globalThis.Worker = originalWorker
  }
}

async function testWorkerQueueScopedCancellation(): Promise<void> {
  // Exercise the real mupdf.worker.ts queue cancellation logic with a mock self scope.
  const scope = new EventTarget()
  const responses: Array<{ requestId: string; ok: boolean; error?: { code: string } }> = []
  let onCloseResponse: (() => void) | undefined
  Object.assign(scope, {
    postMessage(response: { requestId: string; ok: boolean; error?: { code: string } }) {
      responses.push(response)
      if (response.requestId === 'close-doc') {
        onCloseResponse?.()
      }
    },
  })

  const originalSelf = Object.getOwnPropertyDescriptor(globalThis, 'self')
  Object.defineProperty(globalThis, 'self', { value: scope, configurable: true })
  try {
    await import('../src/lightweight-office/pdf/mupdf.worker')

    const docId = 'worker-queue-scope-test'
    // Enqueue a viewport render, an export render, and two thumbnail renders before the macrotask drains.
    const post = (req: PdfWorkerRequest) => scope.dispatchEvent(new MessageEvent('message', { data: req }))
    post({
      type: 'render',
      requestId: 'vp-0',
      documentId: docId,
      pageIndex: 0,
      targetWidth: 800,
      rotation: 0,
      epoch: 1,
    })
    post({
      type: 'render',
      requestId: 'exp-1',
      documentId: docId,
      pageIndex: 1,
      targetWidth: 1200,
      rotation: 0,
      includeWaeAnnotations: true,
      format: 'png',
    })
    post({
      type: 'render',
      requestId: 'thumb-keep',
      documentId: docId,
      pageIndex: 2,
      targetWidth: 160,
      rotation: 0,
      priority: 'low',
      epoch: 1,
      includeWaeAnnotations: true,
      format: 'bitmap',
      scope: 'thumbnail',
    })
    post({
      type: 'render',
      requestId: 'thumb-drop',
      documentId: docId,
      pageIndex: 15,
      targetWidth: 160,
      rotation: 0,
      priority: 'low',
      epoch: 1,
      includeWaeAnnotations: true,
      format: 'bitmap',
      scope: 'thumbnail',
    })

    // Cancel off-screen thumbnail renders synchronously before the worker drains.
    post({
      type: 'cancelRenders',
      requestId: 'cancel-thumb',
      documentId: docId,
      keepPages: [2],
      minEpoch: 1,
      scope: 'thumbnail',
    })

    const cancelledIds = responses
      .filter((r) => !r.ok && r.error?.code === 'render-superseded')
      .map((r) => r.requestId)
    assert.deepEqual(
      cancelledIds,
      ['thumb-drop'],
      'Worker must cancel only off-screen thumbnail render without cancelling viewport or export renders',
    )

    // Clean up queued items and await the barrier close response before restoring self.
    const closed = new Promise<void>((resolve) => {
      onCloseResponse = resolve
    })
    post({
      type: 'close',
      requestId: 'close-doc',
      documentId: docId,
    })
    await deadline(closed, 'worker close-doc')
  } finally {
    if (originalSelf) {
      Object.defineProperty(globalThis, 'self', originalSelf)
    } else {
      delete (globalThis as { self?: unknown }).self
    }
  }
}

function testOrganizerSourceContracts(): void {
  const src = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/PdfPageOrganizer.tsx'),
    'utf8',
  )
  assert.ok(src.includes("format: 'bitmap'"), 'PdfPageOrganizer must request format: bitmap')
  assert.ok(src.includes('includeWaeAnnotations: true'), 'PdfPageOrganizer must bake WAE annotations')
  assert.ok(src.includes("scope: 'thumbnail'"), 'PdfPageOrganizer must use thumbnail render scope')
  assert.equal(src.includes("format: 'png'"), false, 'PdfPageOrganizer must not request PNG format')
  assert.equal(src.includes('URL.createObjectURL'), false, 'PdfPageOrganizer must not create Blob URLs')
  assert.equal(src.includes('setTimeout(resolve, 60)'), false, 'PdfPageOrganizer must not poll 60ms on render-superseded')
  assert.ok(src.includes('canvas.width = 0') && src.includes('canvas.height = 0'), 'Thumbnail canvas must release backing store on unmount')
  assert.ok(src.includes("contentVisibility: 'auto'"), 'Organizer cards must apply content-visibility: auto')
  assert.ok(src.includes('containIntrinsicSize'), 'Organizer cards must set explicit contain-intrinsic-size')
  assert.ok(src.includes('role="img"'), 'Thumbnail canvas must preserve role="img"')
}

async function main(): Promise<void> {
  testThumbnailLruCapAndLifecycle()
  testRenderScopeResolution()
  await testScopedWorkerCancellation()
  await testWorkerQueueScopedCancellation()
  testOrganizerSourceContracts()
  console.log('PDF organizer ImageBitmap LRU and scoped cancellation tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
