import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Cell, Sheet } from '@fortune-sheet/core'
import {
  DEFAULT_SPREADSHEET_FONT,
  DEFAULT_SPREADSHEET_FONT_SIZE,
  applyFortuneCellStyle,
  hasVisibleExplicitStyle,
} from '../src/lightweight-office/utils/xlsx-cell-formats'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
  xlsxBufferToSheetsWithMetadata,
} from '../src/lightweight-office/utils/xlsx-convert'
import {
  extractXlsxExportSnapshot,
  type XlsxExportWorkerRequest,
  type XlsxExportWorkerResponse,
} from '../src/lightweight-office/utils/xlsx-export-snapshot'
import {
  XLSX_EXPORT_WORKER_MIN_CELLS,
  XlsxExportWorkerError,
  disposeXlsxExportWorker,
  exportSheetsToXlsxBuffer,
  type XlsxExportWorkerLike,
} from '../src/lightweight-office/utils/xlsx-export-worker-client'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function read(relPath: string): string {
  return readFileSync(path.join(root, relPath), 'utf8')
}

async function verifyUnstyledCellFastPath(): Promise<void> {
  // hasVisibleExplicitStyle stays consistent with the unstyled fast-path predicate.
  assert.equal(hasVisibleExplicitStyle({ v: 'plain' }), false)
  assert.equal(
    hasVisibleExplicitStyle({
      v: 42,
      ff: DEFAULT_SPREADSHEET_FONT,
      fs: DEFAULT_SPREADSHEET_FONT_SIZE,
      ct: { fa: 'General', t: 'n' },
    }),
    false,
  )
  assert.equal(hasVisibleExplicitStyle({ ct: { fa: '  general  ', t: 'g' } }), false)
  assert.equal(hasVisibleExplicitStyle({ ct: { fa: '', t: 'g' } }), false)
  assert.equal(hasVisibleExplicitStyle({ ct: { fa: '0.00', t: 'n' } }), true)
  assert.equal(hasVisibleExplicitStyle({ bl: 1 }), true)
  assert.equal(hasVisibleExplicitStyle({ fc: '#FF0000' }), true)
  assert.equal(hasVisibleExplicitStyle({ bg: '#EEEEEE' }), true)
  assert.equal(hasVisibleExplicitStyle({ ht: 0 }), true)
  assert.equal(hasVisibleExplicitStyle({ ff: 'Arial' }), true)
  assert.equal(hasVisibleExplicitStyle({ fs: 14 }), true)

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('FastPath')

  const plainA = ws.getCell('A1')
  plainA.value = 'alpha'
  applyFortuneCellStyle(plainA, { v: 'alpha', m: 'alpha', ct: { fa: 'General', t: 'g' } })

  const plainB = ws.getCell('A2')
  plainB.value = 123
  applyFortuneCellStyle(plainB, {
    v: 123,
    m: '123',
    ff: DEFAULT_SPREADSHEET_FONT,
    fs: DEFAULT_SPREADSHEET_FONT_SIZE,
    ct: { fa: 'General', t: 'n' },
  })

  // Slow-path cell that resolves to identical default style shares the same cached style object.
  const defaultViaSlowPath = ws.getCell('A3')
  defaultViaSlowPath.value = 'gamma'
  applyFortuneCellStyle(defaultViaSlowPath, {
    v: 'gamma',
    bl: '0' as unknown as number,
    ct: { fa: 'general', t: 'g' },
  })

  assert.equal(plainA.style, plainB.style, 'unstyled cells must share the single per-workbook defaultStyle')
  assert.equal(plainA.font, plainB.font, 'unstyled cells must share the single per-workbook defaultFont')
  assert.equal(plainA.style, defaultViaSlowPath.style, 'slow-path default cell should share the seeded defaultStyle')
  assert.equal(plainA.font?.name, DEFAULT_SPREADSHEET_FONT)
  assert.equal(plainA.font?.size, DEFAULT_SPREADSHEET_FONT_SIZE)
  assert.equal(plainA.font?.bold, false)

  // Unstyled Date cell must NOT share defaultStyle with non-Date cells so ExcelJS
  // date numFmt mutation during serialization never leaks to plain cells.
  const dateCell = ws.getCell('B1')
  dateCell.value = new Date('2026-04-01T00:00:00.000Z')
  applyFortuneCellStyle(dateCell, { v: 46113, ct: { fa: 'General', t: 'd' } })
  assert.notEqual(dateCell.style, plainA.style, 'Date cells must not share defaultStyle with non-Date cells')
  assert.equal(dateCell.font, plainA.font, 'Date cell still shares defaultFont')

  // Styled cell must not share defaultStyle.
  const styledCell = ws.getCell('C1')
  styledCell.value = 'bold'
  applyFortuneCellStyle(styledCell, { v: 'bold', bl: 1, bg: '#E8EEF5' })
  assert.notEqual(styledCell.style, plainA.style)
  assert.equal(styledCell.font?.bold, true)

  // Pre-bordered unstyled cell keeps its border and gets defaultFont without mutating defaultStyle.
  const borderedCell = ws.getCell('D1')
  borderedCell.value = 'boxed'
  borderedCell.border = { top: { style: 'thin', color: { argb: 'FF000000' } } }
  applyFortuneCellStyle(borderedCell, { v: 'boxed' })
  assert.ok(borderedCell.border?.top, 'existing border must be preserved')
  assert.equal(borderedCell.font, plainA.font)
  assert.equal(plainA.border, undefined, 'defaultStyle must not be mutated by bordered cell')

  // Separate workbook gets its own independent defaultStyle instance.
  const wb2 = new ExcelJS.Workbook()
  const ws2 = wb2.addWorksheet('Other')
  const otherPlain = ws2.getCell('A1')
  otherPlain.value = 'other'
  applyFortuneCellStyle(otherPlain, { v: 'other' })
  assert.notEqual(otherPlain.style, plainA.style)

  // Standalone mock cell without a workbook falls back cleanly to a fresh font object.
  const mockCellA = { value: 'm1' } as ExcelJS.Cell
  const mockCellB = { value: 'm2' } as ExcelJS.Cell
  applyFortuneCellStyle(mockCellA, { v: 'm1' })
  applyFortuneCellStyle(mockCellB, { v: 'm2' })
  assert.equal(mockCellA.font?.name, DEFAULT_SPREADSHEET_FONT)
  assert.equal(mockCellA.font?.size, DEFAULT_SPREADSHEET_FONT_SIZE)
  assert.notEqual(mockCellA.font, mockCellB.font)
}

async function verifyFusedPostExportZipPatchesAndSharedImport(): Promise<void> {
  // 1. Plain sheet with zero post-export patches round-trips cleanly.
  const plainSheet: Sheet = {
    name: 'Plain',
    id: 'plain_0',
    order: 0,
    status: 1,
    row: 100,
    column: 20,
    celldata: [
      { r: 0, c: 0, v: { v: 'Header', m: 'Header', bl: 1, bg: '#DDEEFF' } },
      { r: 0, c: 1, v: { v: 'Amount', m: 'Amount', bl: 1, bg: '#DDEEFF' } },
      { r: 1, c: 0, v: { v: 'Item A', m: 'Item A', ct: { fa: 'General', t: 'g' } } },
      { r: 1, c: 1, v: { v: 123.45, m: '123.45', ct: { fa: 'General', t: 'n' } } },
    ],
  }
  const plainBuf = await sheetsToXlsxBuffer([plainSheet])
  const importedPlain = await xlsxBufferToSheets(plainBuf)
  assert.equal(importedPlain.length, 1)
  assert.equal(importedPlain[0].celldata?.find((c) => c.r === 1 && c.c === 0)?.v?.v, 'Item A')
  assert.equal(importedPlain[0].celldata?.find((c) => c.r === 1 && c.c === 1)?.v?.v, 123.45)

  // 2. Combined sheet requiring ALL THREE post-export ZIP patches (duplicateValues CF,
  // visible comment, active AutoFilter criteria) + data validation (for shared import JSZip).
  const combinedSheet: Sheet = {
    name: 'Combined',
    id: 'combined_0',
    order: 0,
    status: 1,
    row: 84,
    column: 60,
    celldata: [
      { r: 0, c: 0, v: { v: 'Category', m: 'Category', bl: 1 } },
      { r: 0, c: 1, v: { v: 'Score', m: 'Score', bl: 1 } },
      {
        r: 1,
        c: 0,
        v: {
          v: 'Alpha',
          m: 'Alpha',
          ps: { left: null, top: null, width: null, height: null, value: 'Pinned note', isShow: true },
        },
      },
      { r: 1, c: 1, v: { v: 10, m: '10' } },
      { r: 2, c: 0, v: { v: 'Beta', m: 'Beta' } },
      { r: 2, c: 1, v: { v: 10, m: '10' } },
      { r: 3, c: 0, v: { v: 'Alpha', m: 'Alpha' } },
      { r: 3, c: 1, v: { v: 20, m: '20' } },
    ],
    config: {
      rowhidden: { '2': 0 },
    },
    filter_select: {
      row: [0, 3],
      column: [0, 1],
    },
    filter: {
      '0': {
        caljs: {},
        rowhidden: { '2': 0 },
        optionstate: true,
        str: 0,
        edr: 3,
        cindex: 0,
        stc: 0,
        edc: 1,
      },
    },
    dataVerification: {
      '1_1': {
        type: 'number_integer',
        type2: 'between',
        value1: '0',
        value2: '100',
        prohibitInput: true,
        hintShow: false,
      },
    } as Sheet['dataVerification'],
    luckysheet_conditionformat_save: [
      {
        type: 'default',
        conditionName: 'duplicateValue',
        conditionValue: ['0'],
        cellrange: [{ row: [1, 3], column: [1, 1] }],
        format: { textColor: '#9C0006', cellColor: '#FFC7CE' },
      },
    ],
  }

  const combinedBuf = await sheetsToXlsxBuffer([combinedSheet])

  // Verify raw OOXML inside the single-pass patched archive.
  const zip = await JSZip.loadAsync(combinedBuf)
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(sheetXml, 'sheet1.xml must exist')
  assert.match(sheetXml, /<cfRule\b[^>]*type="duplicateValues"/, 'duplicateValues CF rule must be patched')
  assert.match(sheetXml, /<filterColumn\b[^>]*colId="0"/, 'AutoFilter criteria must be patched')
  const vmlXml = await zip.file('xl/drawings/vmlDrawing1.vml')?.async('string')
  assert.ok(vmlXml, 'vmlDrawing1.vml must exist')
  assert.match(vmlXml, /<x:Visible\/>/, 'visible comment VML marker must be patched')

  // Round-trip import verifies shared JSZip path restores comments, autofilter, DV, and CF.
  const reimported = await xlsxBufferToSheets(combinedBuf)
  assert.equal(reimported.length, 1)
  const reSheet = reimported[0]
  const commentCell = reSheet.celldata?.find((c) => c.r === 1 && c.c === 0)?.v as Cell | undefined
  assert.equal(commentCell?.ps?.value, 'Pinned note')
  assert.equal(commentCell?.ps?.isShow, true)
  assert.ok(reSheet.filter && reSheet.filter['0'], 'AutoFilter criteria must round-trip')
  assert.ok(reSheet.dataVerification && (reSheet.dataVerification as Record<string, unknown>)['1_1'], 'dataVerification must round-trip')
  assert.ok(
    reSheet.luckysheet_conditionformat_save?.some((rule) => rule.conditionName === 'duplicateValue'),
    'duplicateValue conditional format must round-trip',
  )
}

function verifySourceContracts(): void {
  const formatsSrc = read('src/lightweight-office/utils/xlsx-cell-formats.ts')
  assert.match(
    formatsSrc,
    /if \(!hasVisibleExplicitStyle\(cell\) && !\(excelCell\.value instanceof Date\)\)/,
    'applyFortuneCellStyle must guard the unstyled non-Date fast path with hasVisibleExplicitStyle',
  )

  const convertSrc = read('src/lightweight-office/utils/xlsx-convert.ts')
  assert.match(
    convertSrc,
    /activeRow = worksheet\.getRow\(entry\.r \+ 1\)/,
    'sheetsToXlsxBuffer must cache activeRow per row index',
  )
  assert.match(
    convertSrc,
    /pendingDupCf\.size === 0\s*&& !hasCommentPatches\s*&& pendingAutoFilters\.size === 0\s*&& !hasHyperlinksToPatch\s*&& !hasDefinedNamesToPatch/,
    'sheetsToXlsxBuffer must return rawBuffer directly when no post-export ZIP patches apply',
  )
  assert.doesNotMatch(
    convertSrc,
    /patchDuplicateValueRulesInXlsxBuffer|patchVisibleCommentsInXlsxBuffer|patchCommentsInXlsxBuffer|patchAutoFilterCriteriaInXlsxBuffer|patchHyperlinksInXlsxBuffer|patchDefinedNamesInXlsxBuffer/,
    'sheetsToXlsxBuffer must use fused single-pass ZIP patching instead of sequential buffer patchers',
  )

  const workerSrc = read('src/lightweight-office/utils/xlsx.worker.ts')
  assert.match(
    workerSrc,
    /self\.postMessage\(response, \{ transfer \}\)/,
    'xlsx.worker.ts must transfer the exported ArrayBuffer zero-copy',
  )
  assert.match(
    workerSrc,
    /\[buffer\]/,
    'xlsx.worker.ts must pass [buffer] in the Transferable list',
  )
  assert.match(
    workerSrc,
    /\[payloadBuffer\]/,
    'xlsx.worker.ts must pass [payloadBuffer] in the Transferable list for import',
  )
  assert.match(
    workerSrc,
    /candidate\.type === 'import-xlsx'/,
    'xlsx.worker.ts must route import-xlsx requests',
  )
  assert.match(
    workerSrc,
    /candidate\.type === 'export-xlsx'/,
    'xlsx.worker.ts must route export-xlsx requests',
  )

  const editorSrc = read('src/lightweight-office/editors/ExcelEditor.tsx')
  assert.match(
    editorSrc,
    /await exportSheetsToXlsxBuffer\(/,
    'ExcelEditor.tsx must delegate XLSX export to exportSheetsToXlsxBuffer',
  )
  assert.match(
    editorSrc,
    /exportOptions\.signal = lifecycleSignal/,
    'ExcelEditor.tsx must pass lifecycle AbortSignal to exportSheetsToXlsxBuffer',
  )
  assert.match(
    editorSrc,
    /sheetsToCsvBuffer\(snapshot\)/,
    'ExcelEditor.tsx must keep CSV export path intact',
  )
}

async function verifySparseSnapshotAndWorkerClient(): Promise<void> {
  // 1. Sparse snapshot pruning strips volatile UI fields & dense data while keeping export metadata.
  const denseData: (Cell | null)[][] = [
    [
      { v: 'Title', m: 'Title', bl: 1, bg: '#D9E1F2' },
      null,
      { v: 46127, m: '2026-04-15', ct: { fa: 'yyyy-mm-dd', t: 'd' } },
    ],
    [
      { v: 100, m: '100', ct: { fa: '#,##0.00', t: 'n' } },
      { f: '=A2*2', v: 200, m: '200' },
      {
        v: 'NoteCell',
        m: 'NoteCell',
        ps: { left: 10, top: 10, width: 120, height: 60, value: 'Export note', isShow: false },
      },
    ],
    [null, null, null],
  ]

  const noisySheet: Sheet & Record<string, unknown> = {
    name: 'Report',
    id: 'sheet_report',
    order: 0,
    status: 1,
    hide: 0,
    row: 100,
    column: 30,
    color: '#1F4E79',
    showGridLines: 0,
    defaultRowHeight: 24,
    defaultColWidth: 88,
    data: denseData,
    config: {
      merge: {
        '0_0': { r: 0, c: 0, rs: 1, cs: 2 },
      },
    },
    frozen: { type: 'row' },
    visibledatarow: [20, 40, 60],
    visibledatacolumn: [80, 160, 240],
    ch_width: 2400,
    rh_height: 2000,
    scrollLeft: 120,
    scrollTop: 340,
    zoomRatio: 1.25,
    luckysheet_select_save: [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }],
    luckysheet_selection_range: [],
    jfgird_select_save: [],
    pageSetup: { orientation: 'landscape' },
    headerFooter: { oddHeader: 'Quarterly Report' },
  }

  const pruned = extractXlsxExportSnapshot([noisySheet])
  assert.equal(pruned.length, 1)
  const prunedRecord = pruned[0] as Sheet & Record<string, unknown>
  assert.equal(prunedRecord.data, undefined, 'dense data matrix must be stripped')
  assert.equal(prunedRecord.visibledatarow, undefined, 'visibledatarow must be stripped')
  assert.equal(prunedRecord.visibledatacolumn, undefined, 'visibledatacolumn must be stripped')
  assert.equal(prunedRecord.ch_width, undefined, 'ch_width must be stripped')
  assert.equal(prunedRecord.rh_height, undefined, 'rh_height must be stripped')
  assert.equal(prunedRecord.scrollLeft, undefined, 'scrollLeft must be stripped')
  assert.equal(prunedRecord.scrollTop, undefined, 'scrollTop must be stripped')
  assert.equal(prunedRecord.zoomRatio, undefined, 'zoomRatio must be stripped')
  assert.equal(prunedRecord.luckysheet_select_save, undefined, 'luckysheet_select_save must be stripped')
  assert.equal(pruned[0].celldata?.length, 5, 'only the 5 authored cells should be kept')
  assert.equal(pruned[0].color, '#1F4E79')
  assert.equal(pruned[0].showGridLines, 0)
  assert.deepEqual(prunedRecord.pageSetup, { orientation: 'landscape' })
  assert.deepEqual(prunedRecord.headerFooter, { oddHeader: 'Quarterly Report' })

  const metadata = {
    definedNames: [{ name: 'BaseAmount', formula: 'Report!$A$2' }],
    importedSheetNames: { sheet_report: 'Report' },
  }

  // 2. No-Worker fallback (Node environment) exports identically and round-trips cleanly.
  const fallbackBuffer = await exportSheetsToXlsxBuffer([noisySheet], { workbookMetadata: metadata })
  const reimported = await xlsxBufferToSheetsWithMetadata(fallbackBuffer)
  assert.equal(reimported.sheets.length, 1)
  assert.ok(reimported.definedNames, 'reimported definedNames must be present')
  assert.equal(reimported.definedNames.length, 1)
  assert.equal(reimported.definedNames[0].name, 'BaseAmount')
  const formulaCell = reimported.sheets[0].celldata?.find((c) => c.r === 1 && c.c === 1)?.v
  assert.equal(formulaCell?.f, '=A2*2')
  const noteCell = reimported.sheets[0].celldata?.find((c) => c.r === 1 && c.c === 2)?.v
  assert.equal(noteCell?.ps?.value, 'Export note')

  // 3. Mock worker verifies sparse snapshot delivery, zero-copy result handoff, and error/timeout recovery.
  const createMockWorker = (
    handler: (
      request: XlsxExportWorkerRequest,
      emit: (type: 'message' | 'error' | 'messageerror', event: Event) => void,
    ) => void,
  ): { worker: XlsxExportWorkerLike; isTerminated: () => boolean } => {
    const listeners: Record<'message' | 'error' | 'messageerror', Set<(event: Event) => void>> = {
      message: new Set(),
      error: new Set(),
      messageerror: new Set(),
    }
    let terminated = false
    const emit = (type: 'message' | 'error' | 'messageerror', event: Event): void => {
      for (const listener of listeners[type]) {
        listener(event)
      }
    }
    const worker: XlsxExportWorkerLike = {
      postMessage(message: unknown) {
        handler(message as XlsxExportWorkerRequest, emit)
      },
      terminate() {
        terminated = true
      },
      addEventListener(type, listener) {
        listeners[type].add(listener)
      },
      removeEventListener(type, listener) {
        listeners[type].delete(listener)
      },
    }
    return { worker, isTerminated: () => terminated }
  }

  // 3a. Successful worker export.
  let capturedRequest: XlsxExportWorkerRequest | null = null
  const okMock = createMockWorker((request, emit) => {
    capturedRequest = request
    void sheetsToXlsxBuffer(
      request.sheets,
      request.workbookMetadata ? { workbookMetadata: request.workbookMetadata } : undefined,
    ).then((buffer) => {
      const response: XlsxExportWorkerResponse = {
        type: 'export-xlsx-result',
        requestId: request.requestId,
        ok: true,
        buffer,
      }
      emit('message', { data: response } as MessageEvent<XlsxExportWorkerResponse>)
    })
  })
  const workerBuffer = await exportSheetsToXlsxBuffer([noisySheet], {
    workbookMetadata: metadata,
    workerFactory: () => okMock.worker,
  })
  assert.ok(workerBuffer.byteLength > 0, 'worker export must return non-empty ArrayBuffer')
  assert.ok(capturedRequest, 'worker must receive export request')
  assert.equal((capturedRequest as XlsxExportWorkerRequest).sheets[0].data, undefined)
  assert.equal(okMock.isTerminated(), true, 'non-shared injected worker must be cleaned up')

  // 3b. Worker export-failed error response.
  const failMock = createMockWorker((request, emit) => {
    const response: XlsxExportWorkerResponse = {
      type: 'export-xlsx-result',
      requestId: request.requestId,
      ok: false,
      error: { code: 'export-failed', message: 'Simulated ExcelJS failure' },
    }
    emit('message', { data: response } as MessageEvent<XlsxExportWorkerResponse>)
  })
  await assert.rejects(
    () => exportSheetsToXlsxBuffer([noisySheet], { workerFactory: () => failMock.worker }),
    (err: unknown) => err instanceof XlsxExportWorkerError
      && err.code === 'export-failed'
      && err.message.includes('Simulated ExcelJS failure'),
  )

  // 3c. Worker crash error event terminates worker and throws worker-error.
  const crashMock = createMockWorker((_request, emit) => {
    emit('error', { message: 'Worker crashed unexpectedly' } as ErrorEvent)
  })
  await assert.rejects(
    () => exportSheetsToXlsxBuffer([noisySheet], { workerFactory: () => crashMock.worker }),
    (err: unknown) => err instanceof XlsxExportWorkerError && err.code === 'worker-error',
  )
  assert.equal(crashMock.isTerminated(), true, 'crashed worker must be terminated')

  // 3d. Worker timeout terminates worker and throws worker-timeout.
  const hangMock = createMockWorker(() => {
    // Intentionally never respond.
  })
  await assert.rejects(
    () => exportSheetsToXlsxBuffer([noisySheet], {
      workerFactory: () => hangMock.worker,
      timeoutMs: 25,
    }),
    (err: unknown) => err instanceof XlsxExportWorkerError && err.code === 'worker-timeout',
  )
  assert.equal(hangMock.isTerminated(), true, 'timed-out worker must be terminated')

  // 3e. Worker construction failure automatically falls back to main thread.
  const ctorFallbackBuffer = await exportSheetsToXlsxBuffer([noisySheet], {
    workbookMetadata: metadata,
    workerFactory: () => {
      throw new Error('Simulated CSP Worker construction failure')
    },
  })
  assert.ok(ctorFallbackBuffer.byteLength > 0, 'worker construction failure must fall back to main thread')
  const reimportedFallback = await xlsxBufferToSheetsWithMetadata(ctorFallbackBuffer)
  assert.equal(reimportedFallback.sheets.length, 1)
  assert.equal(reimportedFallback.definedNames?.[0]?.name, 'BaseAmount')

  // 3f. Export supports AbortSignal (pre-aborted and mid-flight abort) and terminates worker immediately.
  const preAborted = new AbortController()
  preAborted.abort()
  let preAbortedFactoryCalled = false
  await assert.rejects(
    () => exportSheetsToXlsxBuffer([noisySheet], {
      signal: preAborted.signal,
      workerFactory: () => {
        preAbortedFactoryCalled = true
        return hangMock.worker
      },
    }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  )
  assert.equal(preAbortedFactoryCalled, false, 'pre-aborted export must not construct a worker')

  const midFlightAbort = new AbortController()
  const abortMock = createMockWorker(() => {
    setTimeout(() => {
      midFlightAbort.abort()
    }, 10)
  })
  await assert.rejects(
    () => exportSheetsToXlsxBuffer([noisySheet], {
      signal: midFlightAbort.signal,
      workerFactory: () => abortMock.worker,
    }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  )
  assert.equal(abortMock.isTerminated(), true, 'aborted export must immediately terminate its worker')

  // 3g. Single-slot warm pool: single export timeout does NOT affect concurrent exports,
  //     subsequent export reuses the parked warm worker, and small workbooks stay on main thread.
  const originalWorker = globalThis.Worker
  try {
    disposeXlsxExportWorker()
    let constructedCount = 0
    const createdTerminated: boolean[] = []

    class FakeGlobalWorker {
      readonly index: number
      private readonly listeners: Record<'message' | 'error' | 'messageerror', Set<(event: Event) => void>> = {
        message: new Set(),
        error: new Set(),
        messageerror: new Set(),
      }

      constructor() {
        this.index = constructedCount
        constructedCount += 1
        createdTerminated.push(false)
      }

      addEventListener(type: 'message' | 'error' | 'messageerror', listener: (event: Event) => void): void {
        this.listeners[type].add(listener)
      }

      removeEventListener(type: 'message' | 'error' | 'messageerror', listener: (event: Event) => void): void {
        this.listeners[type].delete(listener)
      }

      terminate(): void {
        createdTerminated[this.index] = true
      }

      postMessage(message: unknown): void {
        const request = message as XlsxExportWorkerRequest
        if (this.index === 0) {
          // First worker intentionally hangs to trigger timeout on Request A.
          return
        }
        const delayMs = this.index === 1 ? 45 : 5
        setTimeout(() => {
          if (createdTerminated[this.index]) {
            return
          }
          void sheetsToXlsxBuffer(request.sheets).then((buffer) => {
            if (createdTerminated[this.index]) {
              return
            }
            const response: XlsxExportWorkerResponse = {
              type: 'export-xlsx-result',
              requestId: request.requestId,
              ok: true,
              buffer,
            }
            for (const listener of this.listeners.message) {
              listener({ data: response } as MessageEvent<XlsxExportWorkerResponse>)
            }
          })
        }, delayMs)
      }
    }

    globalThis.Worker = FakeGlobalWorker as unknown as typeof Worker

    // Small workbook (5 cells <= 2,500) must take main-thread fast path without spawning a Worker.
    assert.equal(XLSX_EXPORT_WORKER_MIN_CELLS, 2_500)
    const smallBuf = await exportSheetsToXlsxBuffer([noisySheet])
    assert.ok(smallBuf.byteLength > 0, 'small workbook export must succeed on main thread')
    assert.equal(constructedCount, 0, 'small workbook export must not spawn a Worker')

    // Launch two concurrent exports forcing worker usage: Request A times out on Worker #0,
    // Request B runs on isolated Worker #1 and must succeed unaffected.
    const exportA = exportSheetsToXlsxBuffer([noisySheet], { forceWorker: true, timeoutMs: 15 })
    const exportB = exportSheetsToXlsxBuffer([noisySheet], { forceWorker: true, timeoutMs: 2_000 })

    const [resultA, resultB] = await Promise.allSettled([exportA, exportB])
    assert.equal(resultA.status, 'rejected', 'hung Request A must reject')
    assert.ok(
      resultA.status === 'rejected'
      && resultA.reason instanceof XlsxExportWorkerError
      && resultA.reason.code === 'worker-timeout',
      'hung Request A must reject with worker-timeout',
    )
    assert.equal(resultB.status, 'fulfilled', 'concurrent Request B must not be affected by Request A timeout')
    assert.ok(resultB.status === 'fulfilled' && resultB.value.byteLength > 0)
    assert.equal(constructedCount, 2, 'concurrent exports should allocate isolated workers')
    assert.equal(createdTerminated[0], true, 'timed-out Worker #0 must be terminated')
    assert.equal(createdTerminated[1], false, 'healthy Worker #1 must be parked warm for reuse')

    // Next export must reuse the warm parked Worker #1 instead of constructing Worker #2.
    const exportC = await exportSheetsToXlsxBuffer([noisySheet], { forceWorker: true, timeoutMs: 2_000 })
    assert.ok(exportC.byteLength > 0)
    assert.equal(constructedCount, 2, 'warm Worker #1 must be reused by subsequent export')

    disposeXlsxExportWorker()
    assert.equal(createdTerminated[1], true, 'disposeXlsxExportWorker must terminate parked warm worker')
  } finally {
    disposeXlsxExportWorker()
    globalThis.Worker = originalWorker
  }
}

async function main(): Promise<void> {
  await verifyUnstyledCellFastPath()
  await verifyFusedPostExportZipPatchesAndSharedImport()
  await verifySparseSnapshotAndWorkerClient()
  verifySourceContracts()
  console.log('xlsx-export-fast-path tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
