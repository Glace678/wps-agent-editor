import assert from 'node:assert/strict'
import {
  clearAllRegisteredCaches,
  evictIdleCaches,
  getRegisteredCacheParticipantIds,
} from '../src/lib/cache-lifecycle'
import {
  WordExportWorkerClient,
  type WordExportSnapshotPayload,
} from '../src/lightweight-office/word/word-export-worker-client'
import type {
  WordExportWorkerRequest,
  WordExportWorkerResponse,
} from '../src/lightweight-office/word/word-export.worker'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

class MockWorker extends EventTarget {
  static instances: MockWorker[] = []
  static onPostMessage: ((
    worker: MockWorker,
    request: WordExportWorkerRequest,
    transfer: Transferable[],
  ) => void) | null = null

  readonly requests: WordExportWorkerRequest[] = []
  terminated = false

  constructor(_url: URL | string, _options?: WorkerOptions) {
    super()
    MockWorker.instances.push(this)
  }

  postMessage(request: WordExportWorkerRequest, transfer: Transferable[] = []): void {
    this.requests.push(request)
    MockWorker.onPostMessage?.(this, request, transfer)
  }

  respondOk(id: number, bytes: Uint8Array = new Uint8Array([0x50, 0x4b, 0x03, 0x04])): void {
    const buffer = bytes.slice().buffer
    const payload: WordExportWorkerResponse = { id, ok: true, buffer }
    this.dispatchEvent(new MessageEvent('message', { data: payload }))
  }

  terminate(): void {
    this.terminated = true
  }
}

function createSnapshot(): WordExportSnapshotPayload {
  return {
    declaration: null,
    xmlParts: {},
    rawUpdatedDocs: {},
    stripSdSpacePaths: [],
    stripAttachedTemplateOnSettings: false,
    originalDocxFile: null,
    baseDocxEntries: null,
    media: {},
    fonts: null,
    compression: 'DEFLATE',
  }
}

async function main(): Promise<void> {
  const originalWorker = globalThis.Worker
  ;(globalThis as unknown as { Worker: typeof MockWorker }).Worker = MockWorker

  const clientsToDispose: WordExportWorkerClient[] = []
  const trackClient = (): WordExportWorkerClient => {
    const client = new WordExportWorkerClient()
    clientsToDispose.push(client)
    return client
  }

  try {
    // 1. Concurrent packageDocx where the 2nd postMessage throws DataCloneError:
    //    both in-flight promises must reject, pending must clear, worker must terminate,
    //    and a subsequent packageDocx call must spin up a new worker and succeed.
    {
      MockWorker.instances = []
      let postCallCount = 0
      MockWorker.onPostMessage = (_worker, _request) => {
        postCallCount += 1
        if (postCallCount === 2) {
          throw new DOMException('Failed to execute postMessage: Data cannot be cloned', 'DataCloneError')
        }
      }

      const client = trackClient()
      const firstExport = client.packageDocx(createSnapshot())
      const secondExport = client.packageDocx(createSnapshot())

      const [firstOutcome, secondOutcome] = await Promise.allSettled([firstExport, secondExport])
      assert.equal(firstOutcome.status, 'rejected', 'in-flight concurrent export must reject instead of hanging')
      assert.equal(secondOutcome.status, 'rejected', 'throwing export must reject')
      assert.match(String(firstOutcome.reason), /Data cannot be cloned/)
      assert.match(String(secondOutcome.reason), /Data cannot be cloned/)

      assert.equal(MockWorker.instances.length, 1, 'initial concurrent exports should share one worker')
      const firstWorker = MockWorker.instances[0]
      assert.equal(firstWorker.terminated, true, 'failed worker must be terminated')

      // Recovery: next export creates a fresh worker and resolves to a DOCX Blob.
      MockWorker.onPostMessage = (worker, request) => {
        queueMicrotask(() => worker.respondOk(request.id, new Uint8Array([1, 2, 3, 4])))
      }
      const recoveredBlob = await client.packageDocx(createSnapshot())
      assert.ok(recoveredBlob instanceof Blob, 'subsequent export after postMessage error must succeed')
      assert.equal(recoveredBlob.type, DOCX_MIME)
      assert.deepEqual(new Uint8Array(await recoveredBlob.arrayBuffer()), new Uint8Array([1, 2, 3, 4]))
      assert.equal(MockWorker.instances.length, 2, 'recovery export must create a new worker')
      assert.equal(MockWorker.instances[1].terminated, false)

      client.dispose()
    }

    // 2. Idle eviction via evictIdleCaches(maxAgeMs, now):
    //    retained before maxAgeMs elapses, terminated once maxAgeMs is reached.
    {
      MockWorker.instances = []
      MockWorker.onPostMessage = (worker, request) => {
        queueMicrotask(() => worker.respondOk(request.id))
      }

      const client = trackClient()
      const blob = await client.packageDocx(createSnapshot())
      assert.ok(blob instanceof Blob)
      assert.equal(MockWorker.instances.length, 1)
      const worker = MockWorker.instances[0]
      assert.equal(worker.terminated, false)

      const now = Date.now()
      const evictedEarly = evictIdleCaches(60_000, now + 5_000)
      assert.equal(evictedEarly, 0, 'worker must not be evicted before maxAgeMs elapses')
      assert.equal(worker.terminated, false, 'worker must remain alive before maxAgeMs')

      const evictedAfterTtl = evictIdleCaches(60_000, now + 60_001)
      assert.equal(evictedAfterTtl, 1, 'idle worker must be evicted once maxAgeMs elapses')
      assert.equal(worker.terminated, true, 'evictIdleCaches must terminate idle worker')

      // Repeat call returns 0 since worker is already terminated.
      assert.equal(evictIdleCaches(0, now + 60_002), 0)

      client.dispose()
    }

    // 3. Idle clearAllRegisteredCaches() immediately terminates the worker.
    {
      MockWorker.instances = []
      MockWorker.onPostMessage = (worker, request) => {
        queueMicrotask(() => worker.respondOk(request.id))
      }

      const client = trackClient()
      const blob = await client.packageDocx(createSnapshot())
      assert.ok(blob instanceof Blob)
      const worker = MockWorker.instances[0]
      assert.equal(worker.terminated, false)

      clearAllRegisteredCaches()
      assert.equal(worker.terminated, true, 'clearAllRegisteredCaches must terminate idle export worker immediately')

      client.dispose()
    }

    // 4. In-flight clearAllRegisteredCaches() does not abort the active export,
    //    and terminates the worker immediately once the in-flight export drains.
    //    Also verify a newly arriving export clears evictAfterDrain.
    {
      MockWorker.instances = []
      MockWorker.onPostMessage = null

      const client = trackClient()
      const inFlight = client.packageDocx(createSnapshot())
      await Promise.resolve()
      assert.equal(MockWorker.instances.length, 1)
      const worker = MockWorker.instances[0]
      assert.equal(worker.requests.length, 1)

      clearAllRegisteredCaches()
      assert.equal(worker.terminated, false, 'clearAllRegisteredCaches must not kill an in-flight export worker')

      worker.respondOk(worker.requests[0].id, new Uint8Array([9, 8, 7]))
      const blob = await inFlight
      assert.ok(blob instanceof Blob, 'in-flight export must still resolve after clearAllRegisteredCaches')
      assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), new Uint8Array([9, 8, 7]))
      assert.equal(worker.terminated, true, 'worker must be terminated immediately after in-flight export drains')

      // New export arriving while evictAfterDrain is pending must cancel deferred termination.
      const firstExport = client.packageDocx(createSnapshot())
      await Promise.resolve()
      assert.equal(MockWorker.instances.length, 2)
      const worker2 = MockWorker.instances[1]
      clearAllRegisteredCaches()
      assert.equal(worker2.terminated, false)

      const secondExport = client.packageDocx(createSnapshot())
      await Promise.resolve()
      assert.equal(worker2.requests.length, 2)

      worker2.respondOk(worker2.requests[0].id)
      worker2.respondOk(worker2.requests[1].id)
      const [blob1, blob2] = await Promise.all([firstExport, secondExport])
      assert.ok(blob1 instanceof Blob)
      assert.ok(blob2 instanceof Blob)
      assert.equal(worker2.terminated, false, 'new export arriving after clear() must clear evictAfterDrain')

      client.dispose()
    }

    // 5. Multiple instances register distinct participant IDs; dispose() unregisters
    //    its participant ID, resolves in-flight exports to null, and is idempotent.
    {
      MockWorker.instances = []
      MockWorker.onPostMessage = null

      const beforeIds = new Set(getRegisteredCacheParticipantIds())
      const clientA = trackClient()
      const clientB = trackClient()

      const afterIds = getRegisteredCacheParticipantIds().filter((id) => !beforeIds.has(id))
      assert.equal(afterIds.length, 2, 'two concurrent WordExportWorkerClient instances must have distinct participant IDs')
      assert.ok(afterIds.every((id) => id.startsWith('wordExportWorker:')))
      assert.notEqual(afterIds[0], afterIds[1])

      const pendingExport = clientA.packageDocx(createSnapshot())
      await Promise.resolve()
      clientA.dispose()
      const cancelledResult = await pendingExport
      assert.equal(cancelledResult, null, 'dispose() must resolve in-flight export to null')

      const remainingAfterA = getRegisteredCacheParticipantIds().filter((id) => !beforeIds.has(id))
      assert.equal(remainingAfterA.length, 1, 'disposing clientA must unregister only clientA')

      // Repeated dispose() must be idempotent and not affect clientB.
      clientA.dispose()
      const remainingAfterRepeatA = getRegisteredCacheParticipantIds().filter((id) => !beforeIds.has(id))
      assert.deepEqual(remainingAfterRepeatA, remainingAfterA)

      clientB.dispose()
      const remainingAfterB = getRegisteredCacheParticipantIds().filter((id) => !beforeIds.has(id))
      assert.equal(remainingAfterB.length, 0, 'disposing clientB must unregister clientB')
    }
  } finally {
    for (const client of clientsToDispose) {
      client.dispose()
    }
    MockWorker.onPostMessage = null
    ;(globalThis as unknown as { Worker: typeof Worker }).Worker = originalWorker
  }
}

main()
  .then(() => {
    console.log('test-word-export-worker-client: ok')
  })
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
