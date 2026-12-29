/**
 * Regression tests for ExcelEditor render-phase workbook identity guard:
 * binding loaded sheets to `{ path, reloadToken }` so switching Excel tabs or
 * incrementing `reloadToken` immediately returns `null` for `workbookData`
 * instead of mounting `<Workbook>` with stale sheets from the previous file,
 * while preserving live unsaved edits across `workbookLanguage` remounts.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MessageChannel } from 'node:worker_threads'
import ExcelJS from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import {
  isLoadedExcelWorkbookCurrent,
  resolveExcelWorkbookData,
  type LoadedExcelWorkbook,
} from '../src/lightweight-office/utils/excel-workbook-identity'
import {
  assertTransferableBufferNotCached,
  clearPreparedFileCache,
  getPreparedFileCacheStats,
  readSpreadsheetBuffer,
  readSpreadsheetBytes,
  readSpreadsheetTransferableBuffer,
} from '../src/lightweight-office/utils/file-io'
import {
  isXlsxWorkerCancelledError,
  XlsxWorkerClient,
  type XlsxWorkerLike,
} from '../src/lightweight-office/utils/xlsx-worker-client'
import { createEmptyUnmodeledPartCounts } from '../src/lightweight-office/utils/xlsx-charts'
import type { XlsxWorkerRequest, XlsxWorkerResponse } from '../src/lightweight-office/utils/xlsx-worker-protocol'
import { xlsxBufferToSheetsWithMetadata } from '../src/lightweight-office/utils/xlsx-convert'
import { AppError, desktopApi } from '../src/platform'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeSheet(name: string, cellValue: string): Sheet {
  return {
    id: `sheet-${name}`,
    name,
    status: 1,
    celldata: [{ r: 0, c: 0, v: { v: cellValue, m: cellValue } }],
  }
}

function makeLiveEditedSheet(name: string, editedValue: string, validSelection = true): Sheet {
  return {
    id: `sheet-${name}`,
    name,
    status: 1,
    data: [[{ v: editedValue, m: editedValue }]],
    luckysheet_select_save: validSelection
      ? [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
      : [{ row: [0, 0], column: [0, 0] }],
  }
}

// 1. Switching from /dirA/report.xlsx to /dirB/report.xlsx immediately returns null during render.
{
  const sheetA = makeSheet('SheetA', 'from-A')
  const loadedA: LoadedExcelWorkbook = {
    path: '/dirA/report.xlsx',
    reloadToken: 0,
    sheets: [sheetA],
  }

  // While on /dirA/report.xlsx (reloadToken 0), workbookData resolves to A's sheets.
  assert.equal(isLoadedExcelWorkbookCurrent(loadedA, '/dirA/report.xlsx', 0), true)
  const dataOnA = resolveExcelWorkbookData({
    loadedWorkbook: loadedA,
    filePath: '/dirA/report.xlsx',
    reloadToken: 0,
    ready: false,
    liveSheets: [],
  })
  assert.deepEqual(dataOnA, [sheetA])

  // Render immediately after switching to /dirB/report.xlsx (before useEffect clears state):
  // must return null so <Workbook> for B never mounts with SheetA.
  assert.equal(isLoadedExcelWorkbookCurrent(loadedA, '/dirB/report.xlsx', 0), false)
  const dataOnSwitchToB = resolveExcelWorkbookData({
    loadedWorkbook: loadedA,
    filePath: '/dirB/report.xlsx',
    reloadToken: 0,
    ready: true,
    liveSheets: [makeLiveEditedSheet('SheetA', 'unsaved-A')],
  })
  assert.equal(
    dataOnSwitchToB,
    null,
    'switching from /dirA/report.xlsx to /dirB/report.xlsx must immediately return null during render',
  )
}

// 2. Incrementing reloadToken on the same file immediately returns null during render.
{
  const sheetA = makeSheet('SheetA', 'v1')
  const loadedV1: LoadedExcelWorkbook = {
    path: '/dirA/report.xlsx',
    reloadToken: 0,
    sheets: [sheetA],
  }

  assert.equal(isLoadedExcelWorkbookCurrent(loadedV1, '/dirA/report.xlsx', 1), false)
  const dataAfterReloadIncrement = resolveExcelWorkbookData({
    loadedWorkbook: loadedV1,
    filePath: '/dirA/report.xlsx',
    reloadToken: 1,
    ready: true,
    liveSheets: [makeLiveEditedSheet('SheetA', 'unsaved-v1')],
  })
  assert.equal(
    dataAfterReloadIncrement,
    null,
    'incrementing reloadToken must immediately return null during render',
  )
}

// 3. Same file + same reloadToken switching workbookLanguage preserves projected live unsaved edits.
{
  const sheetA = makeSheet('SheetA', 'disk-value')
  const loadedA: LoadedExcelWorkbook = {
    path: '/dirA/report.xlsx',
    reloadToken: 0,
    sheets: [sheetA],
  }
  const liveEdited = makeLiveEditedSheet('SheetA', 'unsaved-edit', true)

  const projected = resolveExcelWorkbookData({
    loadedWorkbook: loadedA,
    filePath: '/dirA/report.xlsx',
    reloadToken: 0,
    ready: true,
    liveSheets: [liveEdited],
  })
  assert.ok(projected, 'same path + reloadToken must remain mounted across language switch')
  assert.equal(projected.length, 1)
  assert.equal(projected[0].name, 'SheetA')
  assert.equal('data' in projected[0], false, 'projected sheet must omit live `data` matrix')
  assert.deepEqual(projected[0].celldata, [{ r: 0, c: 0, v: { v: 'unsaved-edit', m: 'unsaved-edit' } }])
  assert.deepEqual(projected[0].luckysheet_select_save, [
    { row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 },
  ])

  // Invalid selection focus entries are stripped while preserving cell edits.
  const projectedInvalidSel = resolveExcelWorkbookData({
    loadedWorkbook: loadedA,
    filePath: '/dirA/report.xlsx',
    reloadToken: 0,
    ready: true,
    liveSheets: [makeLiveEditedSheet('SheetA', 'unsaved-edit-2', false)],
  })
  assert.ok(projectedInvalidSel)
  assert.equal('luckysheet_select_save' in projectedInvalidSel[0], false)
  assert.deepEqual(projectedInvalidSel[0].celldata, [
    { r: 0, c: 0, v: { v: 'unsaved-edit-2', m: 'unsaved-edit-2' } },
  ])
}

// 4. Path equivalence via isSamePath (normalized slashes) is respected; null loadedWorkbook returns null.
{
  const sheetA = makeSheet('SheetA', 'ok')
  const loadedA: LoadedExcelWorkbook = {
    path: '/dirA//report.xlsx',
    reloadToken: 2,
    sheets: [sheetA],
  }
  assert.equal(isLoadedExcelWorkbookCurrent(loadedA, '/dirA/report.xlsx', 2), true)
  assert.equal(isLoadedExcelWorkbookCurrent(null, '/dirA/report.xlsx', 0), false)
  assert.equal(
    resolveExcelWorkbookData({
      loadedWorkbook: null,
      filePath: '/dirA/report.xlsx',
      reloadToken: 0,
      ready: false,
      liveSheets: [sheetA],
    }),
    null,
  )
}

// 5. Structural wiring contract in ExcelEditor.tsx.
{
  const excelEditorSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/ExcelEditor.tsx'),
    'utf8',
  )
  assert.match(
    excelEditorSrc,
    /const \[loadedWorkbook, setLoadedWorkbook\] = useState<LoadedExcelWorkbook \| null>\(null\)/,
    'ExcelEditor must store loadedWorkbook bound to { path, reloadToken, sheets }',
  )
  assert.match(
    excelEditorSrc,
    /const workbookData = useMemo\(\(\) => resolveExcelWorkbookData\(\{[\s\S]*?loadedWorkbook,[\s\S]*?filePath,[\s\S]*?reloadToken,[\s\S]*?\}\), \[loadedWorkbook, filePath, reloadToken, workbookLanguage\]\)/,
    'workbookData useMemo must guard via resolveExcelWorkbookData with [loadedWorkbook, filePath, reloadToken, workbookLanguage]',
  )
  assert.match(
    excelEditorSrc,
    /const handleWorkbookRef = useCallback\([\s\S]*?isLoadedExcelWorkbookCurrent\(loadedWorkbookRef\.current, filePath, reloadToken\)[\s\S]*?documentBridge\.setExcel\(api, filePath\)/,
    'handleWorkbookRef must verify loadedWorkbook identity before registering documentBridge.setExcel',
  )
  assert.match(
    excelEditorSrc,
    /const handleChange = useCallback\(\(data: Sheet\[\]\) => \{[\s\S]*?isLoadedExcelWorkbookCurrent\(loadedWorkbookRef\.current, filePath, reloadToken\)/,
    'handleChange must verify loadedWorkbook identity before updating sheetsRef or marking dirty',
  )
}

// 6. Worker module graph purification: zero @/platform or DOM references in Worker graph.
{
  const cellFormatsSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/utils/xlsx-cell-formats.ts'),
    'utf8',
  )
  const xlsxDefaultsSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/utils/xlsx-defaults.ts'),
    'utf8',
  )
  const workerSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/utils/xlsx.worker.ts'),
    'utf8',
  )
  const protocolSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/utils/xlsx-worker-protocol.ts'),
    'utf8',
  )
  assert.match(
    cellFormatsSrc,
    /from '\.\/xlsx-defaults'/,
    'xlsx-cell-formats.ts must import default font constants from ./xlsx-defaults',
  )
  assert.match(
    xlsxDefaultsSrc,
    /from '\.\/office-font-defaults'/,
    'xlsx-defaults.ts must import DEFAULT_OFFICE_FONT_FAMILY from ./office-font-defaults',
  )
  assert.doesNotMatch(
    cellFormatsSrc,
    /from '\.\/system-fonts'/,
    'xlsx-cell-formats.ts must not import system-fonts.ts',
  )
  assert.doesNotMatch(
    xlsxDefaultsSrc,
    /from '\.\/system-fonts'/,
    'xlsx-defaults.ts must not import system-fonts.ts',
  )
  assert.doesNotMatch(workerSrc, /@\/platform/, 'xlsx.worker.ts must not import @/platform')
  assert.doesNotMatch(protocolSrc, /@\/platform/, 'xlsx-worker-protocol.ts must not import @/platform')
  assert.doesNotMatch(workerSrc, /\b(?:window|document)\b/, 'xlsx.worker.ts must not reference window or document')
}

interface MockWorkerRecord {
  worker: XlsxWorkerLike
  terminated: boolean
  requests: XlsxWorkerRequest[]
  emitMessage: (data: unknown) => void
  emitError: (message: string) => void
  emitMessageError: () => void
}

function createMockXlsxWorker(): MockWorkerRecord {
  const messageListeners = new Set<(event: MessageEvent<unknown>) => void>()
  const errorListeners = new Set<(event: ErrorEvent) => void>()
  const messageErrorListeners = new Set<() => void>()
  const record: MockWorkerRecord = {
    terminated: false,
    requests: [],
    emitMessage(data: unknown) {
      for (const listener of [...messageListeners]) {
        listener({ data } as MessageEvent<unknown>)
      }
    },
    emitError(message: string) {
      for (const listener of [...errorListeners]) {
        listener({ message } as ErrorEvent)
      }
    },
    emitMessageError() {
      for (const listener of [...messageErrorListeners]) {
        listener()
      }
    },
    worker: {
      postMessage(message: unknown) {
        record.requests.push(message as XlsxWorkerRequest)
      },
      terminate() {
        record.terminated = true
      },
      addEventListener(type: string, listener: unknown) {
        if (type === 'message') {
          messageListeners.add(listener as (event: MessageEvent<unknown>) => void)
        } else if (type === 'error') {
          errorListeners.add(listener as (event: ErrorEvent) => void)
        } else if (type === 'messageerror') {
          messageErrorListeners.add(listener as () => void)
        }
      },
      removeEventListener(type: string, listener: unknown) {
        if (type === 'message') {
          messageListeners.delete(listener as (event: MessageEvent<unknown>) => void)
        } else if (type === 'error') {
          errorListeners.delete(listener as (event: ErrorEvent) => void)
        } else if (type === 'messageerror') {
          messageErrorListeners.delete(listener as () => void)
        }
      },
    },
  }
  return record
}

async function runAsyncWorkerTests(): Promise<void> {
  // 7. Transferable ownership isolation: transferring readSpreadsheetTransferableBuffer
  //    must leave preparedFileCache intact (byteLength > 0), skipCache bypasses cache for
  //    large files, and assertTransferableBufferNotCached rejects shared cached buffers.
  {
    clearPreparedFileCache()
    const prevStat = desktopApi.files.stat
    const prevPrepare = desktopApi.documents.prepareSpreadsheet
    const smallPayload = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])
    const largePayload = new Uint8Array(64).fill(0x5a)
    let prepareCalls = 0
    try {
      desktopApi.files.stat = async (filePath: string) => ({
        exists: true,
        size: filePath.includes('large') ? 3 * 1024 * 1024 : smallPayload.byteLength,
        modifiedAt: 1_788_825_600_000,
        createdAt: 1_788_825_600_000,
        extension: 'xlsx',
      })
      desktopApi.documents.prepareSpreadsheet = async (filePath: string) => {
        prepareCalls += 1
        if (filePath.includes('large')) {
          return largePayload.slice()
        }
        return smallPayload.slice()
      }

      const smallPath = '/tmp/transfer-small.xlsx'
      const transferable = await readSpreadsheetTransferableBuffer(smallPath, {
        knownSizeBytes: smallPayload.byteLength,
      })
      assert.equal(transferable.byteLength, smallPayload.byteLength)
      assert.equal(getPreparedFileCacheStats().entries, 1)

      // Genuinely transfer ownership across a MessageChannel so `transferable` detaches.
      const channel = new MessageChannel()
      const received = new Promise<ArrayBuffer>((resolve) => {
        channel.port2.once('message', (msg: ArrayBuffer) => {
          resolve(msg)
        })
      })
      channel.port1.postMessage(transferable, [transferable])
      const receivedBuffer = await received
      channel.port1.close()
      channel.port2.close()

      assert.equal(transferable.byteLength, 0, 'transferred buffer must be detached on sender side')
      assert.equal(receivedBuffer.byteLength, smallPayload.byteLength)

      // Cached entry in preparedFileCache must remain completely intact and hit without re-reading.
      const cachedView = await readSpreadsheetBytes(smallPath)
      assert.equal(prepareCalls, 1, 'preparedFileCache must still hit after transferable clone was detached')
      assert.equal(cachedView.byteLength, smallPayload.byteLength, 'cached entry must not be detached')

      // Shared buffer returned by default readSpreadsheetBuffer must be rejected by ownership assertion.
      const sharedBuffer = await readSpreadsheetBuffer(smallPath)
      assert.throws(
        () => assertTransferableBufferNotCached(sharedBuffer),
        /preparedFileCache/,
        'assertTransferableBufferNotCached must refuse to transfer a shared cached ArrayBuffer',
      )

      // Large file above threshold must use skipCache and not populate preparedFileCache.
      clearPreparedFileCache()
      const largeBuf = await readSpreadsheetTransferableBuffer('/tmp/transfer-large.xlsx', {
        knownSizeBytes: 3 * 1024 * 1024,
      })
      assert.equal(largeBuf.byteLength, largePayload.byteLength)
      assert.equal(
        getPreparedFileCacheStats().entries,
        0,
        'large file transferable read must bypass preparedFileCache via skipCache',
      )
    } finally {
      desktopApi.files.stat = prevStat
      desktopApi.documents.prepareSpreadsheet = prevPrepare
      clearPreparedFileCache()
    }
  }

  // 8. XlsxWorkerClient AbortSignal terminates in-flight worker and lets next tab spawn a clean worker.
  {
    const spawned: MockWorkerRecord[] = []
    const client = new XlsxWorkerClient({
      createWorker: () => {
        const rec = createMockXlsxWorker()
        spawned.push(rec)
        return rec.worker
      },
      idleTtlMs: 60_000,
      defaultTimeoutMs: 5_000,
    })

    const abortA = new AbortController()
    const promiseA = client.importXlsx(new ArrayBuffer(16), { signal: abortA.signal })
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].requests.length, 1)

    // Simulate rapid tab switch: abort A and immediately start B.
    abortA.abort()
    await assert.rejects(
      promiseA,
      (err: unknown) => isXlsxWorkerCancelledError(err) && err instanceof AppError && err.code === 'cancelled',
    )
    assert.equal(spawned[0].terminated, true, 'aborting an in-flight import must immediately terminate worker')
    assert.equal(client.hasActiveWorker, false)

    const promiseB = client.importXlsx(new ArrayBuffer(16))
    assert.equal(spawned.length, 2, 'next import after abort must spawn a fresh worker')
    const reqB = spawned[1].requests[0]
    spawned[1].emitMessage({
      requestId: reqB.requestId,
      ok: true,
      type: 'importXlsx',
      result: {
        sheets: [makeSheet('TabB', 'fresh')],
        hasUnsupportedCharts: false,
        unsupportedChartCount: 0,
        hasUnmodeledParts: false,
        unmodeledPartCount: 0,
        counts: createEmptyUnmodeledPartCounts(),
      },
    } satisfies XlsxWorkerResponse)
    const resB = await promiseB
    assert.equal(resB.sheets[0].name, 'TabB')
    assert.equal(client.hasActiveWorker, true, 'healthy worker should stay parked in single-slot warm pool')
    client.dispose()
    assert.equal(spawned[1].terminated, true)
  }

  // 9. Watchdog timeout, worker crash, messageerror, and structured error propagation.
  {
    const spawned: MockWorkerRecord[] = []
    const client = new XlsxWorkerClient({
      createWorker: () => {
        const rec = createMockXlsxWorker()
        spawned.push(rec)
        return rec.worker
      },
      idleTtlMs: 60_000,
      defaultTimeoutMs: 25,
    })

    // 9a. Watchdog timeout terminates wedged worker and rejects with timeout.
    await assert.rejects(
      client.importXlsx(new ArrayBuffer(8)),
      (err: unknown) => err instanceof AppError && err.code === 'timeout',
    )
    assert.equal(spawned[0].terminated, true, 'watchdog timeout must terminate wedged worker')

    // 9b. Worker error crashes fail-closed and allows next call to rebuild.
    const crashPromise = client.importXlsx(new ArrayBuffer(8), { timeoutMs: 5_000 })
    assert.equal(spawned.length, 2)
    spawned[1].emitError('Simulated worker OOM')
    await assert.rejects(
      crashPromise,
      (err: unknown) => err instanceof AppError && err.code === 'conversion-failed',
    )
    assert.equal(spawned[1].terminated, true)

    // 9c. messageerror fails closed and allows next call to rebuild.
    const msgErrPromise = client.importXlsx(new ArrayBuffer(8), { timeoutMs: 5_000 })
    assert.equal(spawned.length, 3)
    spawned[2].emitMessageError()
    await assert.rejects(
      msgErrPromise,
      (err: unknown) => err instanceof AppError && err.code === 'conversion-failed',
    )
    assert.equal(spawned[2].terminated, true)

    // 9d. Structured AppError code (file-too-large) is preserved across worker boundary.
    const tooLargePromise = client.importXlsx(new ArrayBuffer(8), { timeoutMs: 5_000 })
    assert.equal(spawned.length, 4)
    spawned[3].emitMessage({
      requestId: spawned[3].requests[0].requestId,
      ok: false,
      error: {
        code: 'file-too-large',
        message: 'The spreadsheet file exceeds the maximum allowed size',
      },
    } satisfies XlsxWorkerResponse)
    await assert.rejects(
      tooLargePromise,
      (err: unknown) => err instanceof AppError && err.code === 'file-too-large',
    )
    // Structured error does not kill healthy worker; next call reuses warm slot.
    assert.equal(spawned[3].terminated, false)

    // 9e. Idle eviction terminates parked worker.
    assert.equal(client.evictIdle(0, Date.now() + 10), 1)
    assert.equal(spawned[3].terminated, true)
    assert.equal(client.hasActiveWorker, false)
  }

  // 10. Main-thread fallback when global Worker is unavailable produces identical results.
  {
    assert.equal(typeof Worker, 'undefined', 'Node test runtime has no global Worker')
    const workbook = new ExcelJS.Workbook()
    const ws = workbook.addWorksheet('FallbackSheet')
    ws.getCell('A1').value = 'MainThreadFallback'
    const raw = await workbook.xlsx.writeBuffer()
    const buffer = new Uint8Array(raw).slice().buffer

    const client = new XlsxWorkerClient()
    const viaClient = await client.importXlsx(buffer.slice(0))
    const direct = await xlsxBufferToSheetsWithMetadata(buffer.slice(0))
    assert.equal(viaClient.sheets.length, direct.sheets.length)
    assert.equal(viaClient.sheets[0].name, 'FallbackSheet')
    assert.equal(viaClient.sheets[0].celldata?.[0]?.v?.v, 'MainThreadFallback')

    const exported = await client.exportXlsx(viaClient.sheets)
    assert.ok(exported.byteLength > 0, 'main-thread fallback export must produce valid XLSX bytes')
    const roundtripped = await client.importXlsx(exported)
    assert.equal(roundtripped.sheets[0].celldata?.[0]?.v?.v, 'MainThreadFallback')

    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(
      client.importXlsx(buffer.slice(0), { signal: aborted.signal }),
      (err: unknown) => isXlsxWorkerCancelledError(err),
    )
  }
}

runAsyncWorkerTests()
  .then(() => {
    console.log('test-excel-workbook-identity: all assertions passed')
  })
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
