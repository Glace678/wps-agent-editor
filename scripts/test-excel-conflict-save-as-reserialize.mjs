import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import JSZip from 'jszip'

// ---------------------------------------------------------------------------
// 1. Minimal @fortune-sheet/react + CSS mocks for mounting ExcelEditor in JSDOM
// ---------------------------------------------------------------------------

let latestSheetsRef = []

const originalLoad = Module._load
Module._load = function patchedLoad(request, parent, isMain) {
  if (request.endsWith('.css')) {
    return {}
  }
  if (request.endsWith('/fortune-rendering') || request === '../utils/fortune-rendering') {
    return {
      __esModule: true,
      configureFortuneRendering: () => {},
      registerExcelRenderingShell: () => () => {},
    }
  }
  if (request === '@fortune-sheet/core') {
    return {
      __esModule: true,
      clearMeasureTextCache: () => {},
      defaultSettings: { cellContextMenu: ['copy', 'paste', 'chart'] },
      selectionCache: { isPasteAction: false },
    }
  }
  if (request === '@fortune-sheet/react') {
    const React = originalLoad.call(this, 'react', parent, false)
    const Workbook = React.forwardRef(function MockWorkbook(props, ref) {
      latestSheetsRef = props.data ?? []
      React.useImperativeHandle(ref, () => ({
        getAllSheets: () => latestSheetsRef,
        isEditingCell: () => false,
        getSelection: () => null,
        getSheet: () => latestSheetsRef[0] ?? null,
      }), [])
      return React.createElement('div', { 'data-testid': 'mock-fortune-workbook' })
    })
    return { __esModule: true, Workbook }
  }
  return originalLoad.call(this, request, parent, isMain)
}

// ---------------------------------------------------------------------------
// 2. DOM + synthetic filesystem helpers
// ---------------------------------------------------------------------------

function createDomEnv() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  let nextRaf = 1
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    matchMedia: () => ({
      matches: false,
      media: '',
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }),
    requestAnimationFrame: (cb) => {
      const id = nextRaf++
      queueMicrotask(() => cb(Date.now()))
      return id
    },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = new Map()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  return {
    window: dom.window,
    cleanup() {
      for (const [key, desc] of originals) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    },
  }
}

function statRealFile(filePath) {
  const extension = path.extname(filePath).slice(1).toLowerCase()
  try {
    const info = fs.statSync(filePath)
    return {
      exists: true,
      size: info.size,
      modifiedAt: Math.trunc(info.mtimeMs),
      createdAt: Math.trunc(info.birthtimeMs),
      extension,
    }
  } catch {
    return { exists: false, size: 0, modifiedAt: 0, createdAt: 0, extension }
  }
}

async function flushTicks(count = 12) {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function hasZipMagic(buf) {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04
}

async function buildSampleXlsx(sheetsToXlsxBuffer, sheets, extraZipEntries = {}) {
  const baseBuf = await sheetsToXlsxBuffer(sheets)
  if (Object.keys(extraZipEntries).length === 0) {
    return Buffer.from(baseBuf)
  }
  const zip = await JSZip.loadAsync(baseBuf)
  for (const [entryPath, content] of Object.entries(extraZipEntries)) {
    zip.file(entryPath, content)
  }
  const out = await zip.generateAsync({ type: 'nodebuffer' })
  return out
}

// ---------------------------------------------------------------------------
// 3. Test suite
// ---------------------------------------------------------------------------

async function runTests() {
  const env = createDomEnv()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-excel-conflict-reserialize-'))

  const { AppError, desktopApi } = await import('../src/platform/index.ts')
  const { configureDialogHandlers } = await import('../src/platform/dialogs.ts')
  const { registerFileGrant, getFileGrantId, forgetFileGrant } = await import('../src/platform/grants.ts')
  const { registerSaveConflictDialogHandler } = await import('../src/lightweight-office/utils/save-conflict.ts')
  const { invalidatePreparedFileCache } = await import('../src/lightweight-office/utils/file-io.ts')
  const { clearWorkbookSheetsCache } = await import('../src/lightweight-office/utils/xlsx-workbook-cache.ts')
  const { sheetsToXlsxBuffer } = await import('../src/lightweight-office/utils/xlsx-convert.ts')
  const { useEditorStore } = await import('../src/stores/editor.store.ts')
  const { t } = await import('../src/lib/i18n/translate.ts')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { ExcelEditor } = await import('../src/lightweight-office/editors/ExcelEditor.tsx')

  const origFiles = { ...desktopApi.files }
  const origDocs = { ...desktopApi.documents }

  let confirmHandler = async () => true
  const confirmMessages = []
  let nextSaveAsSelection = null
  let conflictOnPath = null
  const writtenBuffers = []

  const unregisterConflictHandler = registerSaveConflictDialogHandler(async () => 'save-as')

  configureDialogHandlers({
    confirm: async (message) => {
      const msg = String(message ?? '')
      confirmMessages.push(msg)
      return confirmHandler(msg)
    },
    alert: async () => {},
  })
  desktopApi.files.stat = async (p) => statRealFile(p)
  desktopApi.files.selectSaveFile = async () => {
    if (!nextSaveAsSelection) return null
    const sel = nextSaveAsSelection
    registerFileGrant({ path: sel.path, grantId: sel.grantId }, 'document')
    return { path: sel.path, name: path.basename(sel.path), grantId: sel.grantId }
  }
  desktopApi.files.open = async (p) => ({ path: p, grantId: getFileGrantId(p) ?? 'open-grant', recent: [] })
  desktopApi.files.getRecent = async () => []
  desktopApi.documents.readFile = async (p) => new Uint8Array(fs.readFileSync(p))
  desktopApi.documents.prepareSpreadsheet = async (p) => new Uint8Array(fs.readFileSync(p))
  desktopApi.documents.saveBinary = async (p, data, options) => {
    if (conflictOnPath && p === conflictOnPath && options?.expectedBaseline && !options?.forceOverwrite) {
      throw new AppError({
        code: 'file-conflict',
        message: 'Simulated external modification conflict',
      })
    }
    const bytes = data instanceof Uint8Array ? Buffer.from(data) : Buffer.from(new Uint8Array(data))
    fs.writeFileSync(p, bytes)
    writtenBuffers.push({ path: p, bytes })
    return { success: true }
  }

  const container = document.getElementById('root')
  const root = createRoot(container)
  let registeredSave = null
  let readyCount = 0
  let saveSuccessPaths = []

  const mountExcel = async (filePath) => {
    readyCount = 0
    registeredSave = null
    useEditorStore.setState({ currentFile: filePath, isDirty: false })
    await act(async () => {
      root.render(createElement(ExcelEditor, {
        key: filePath,
        filePath,
        onReady: () => { readyCount += 1 },
        onDirty: () => {},
        onSaveSuccess: (savedPath) => { saveSuccessPaths.push(savedPath) },
        onRegisterSave: (fn) => { registeredSave = fn },
      }))
    })
    const deadline = Date.now() + 5_000
    while (readyCount < 1 && Date.now() < deadline) {
      await act(async () => {
        await flushTicks(2)
      })
    }
    assert.ok(readyCount >= 1, `ExcelEditor should become ready for ${path.basename(filePath)}`)
    assert.ok(registeredSave, `ExcelEditor should register save handler for ${path.basename(filePath)}`)
  }

  const multiSheets = [
    {
      name: 'Summary',
      id: 'sheet-1',
      order: 0,
      status: 1,
      celldata: [
        { r: 0, c: 0, v: { v: 'Item', m: 'Item' } },
        { r: 0, c: 1, v: { v: 'Amount', m: 'Amount' } },
        { r: 1, c: 0, v: { v: 'Alpha', m: 'Alpha' } },
        { r: 1, c: 1, v: { v: 42, m: '42' } },
      ],
    },
    {
      name: 'Details',
      id: 'sheet-2',
      order: 1,
      status: 0,
      celldata: [
        { r: 0, c: 0, v: { v: 'Note', m: 'Note' } },
      ],
    },
  ]

  try {
    invalidatePreparedFileCache()
    clearWorkbookSheetsCache()

    // -----------------------------------------------------------------------
    // Case 1: .xlsx -> .csv conflict Save As (multi-sheet)
    // Must prompt csvMultiSheetSaveConfirm and write valid CSV text (not ZIP).
    // -----------------------------------------------------------------------
    const srcXlsx = path.join(tmpDir, 'budget.xlsx')
    const outCsv = path.join(tmpDir, 'budget-conflict-copy.csv')
    const xlsxBytes = await buildSampleXlsx(sheetsToXlsxBuffer, multiSheets)
    fs.writeFileSync(srcXlsx, xlsxBytes)
    registerFileGrant({ path: srcXlsx, grantId: 'grant-src-xlsx' }, 'document')

    await mountExcel(srcXlsx)
    confirmMessages.length = 0
    writtenBuffers.length = 0
    saveSuccessPaths.length = 0
    conflictOnPath = srcXlsx
    nextSaveAsSelection = { path: outCsv, grantId: 'grant-out-csv' }
    confirmHandler = async () => true

    await act(async () => {
      await registeredSave()
    })

    assert.ok(
      confirmMessages.includes(t('excelEditor.csvMultiSheetSaveConfirm')),
      `Expected csvMultiSheetSaveConfirm prompt on .xlsx -> .csv conflict Save As, got: ${JSON.stringify(confirmMessages)}`,
    )
    assert.equal(fs.existsSync(outCsv), true, 'Target .csv file must be written')
    const csvBytes = fs.readFileSync(outCsv)
    assert.equal(hasZipMagic(csvBytes), false, 'Target .csv must NOT contain ZIP magic bytes')
    const csvText = csvBytes.toString('utf8')
    assert.ok(csvText.includes('Item,Amount'), `Expected CSV header in output, got: ${csvText}`)
    assert.ok(csvText.includes('Alpha,42'), `Expected CSV data row in output, got: ${csvText}`)
    assert.deepEqual(saveSuccessPaths, [outCsv])

    // -----------------------------------------------------------------------
    // Case 2: .xlsx (with unmodeled parts) -> .csv conflict Save As
    // Must prompt unmodeledPartsSaveConfirm AND csvMultiSheetSaveConfirm.
    // -----------------------------------------------------------------------
    invalidatePreparedFileCache()
    clearWorkbookSheetsCache()
    const chartXlsx = path.join(tmpDir, 'with-chart.xlsx')
    const chartOutCsv = path.join(tmpDir, 'with-chart-copy.csv')
    const chartXlsxBytes = await buildSampleXlsx(sheetsToXlsxBuffer, multiSheets, {
      'xl/charts/chart1.xml': '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>',
    })
    fs.writeFileSync(chartXlsx, chartXlsxBytes)
    registerFileGrant({ path: chartXlsx, grantId: 'grant-chart-xlsx' }, 'document')

    await mountExcel(chartXlsx)
    confirmMessages.length = 0
    writtenBuffers.length = 0
    conflictOnPath = chartXlsx
    nextSaveAsSelection = { path: chartOutCsv, grantId: 'grant-chart-out-csv' }
    confirmHandler = async () => true

    await act(async () => {
      await registeredSave()
    })

    const unmodeledPromptCount = confirmMessages.filter((m) => (
      m.includes('chart') || m.includes('图表') || m === t('excelEditor.unsupportedChartsSaveConfirm')
    )).length
    assert.ok(
      unmodeledPromptCount >= 1,
      `Expected unmodeledPartsSaveConfirm when conflict Save As converts chart .xlsx to .csv, got: ${JSON.stringify(confirmMessages)}`,
    )
    assert.ok(
      confirmMessages.includes(t('excelEditor.csvMultiSheetSaveConfirm')),
      'Expected csvMultiSheetSaveConfirm when conflict Save As converts multi-sheet chart .xlsx to .csv',
    )
    const chartCsvBytes = fs.readFileSync(chartOutCsv)
    assert.equal(hasZipMagic(chartCsvBytes), false, 'Chart .xlsx -> .csv must write CSV text, not ZIP')
    assert.ok(chartCsvBytes.toString('utf8').includes('Alpha,42'))

    // -----------------------------------------------------------------------
    // Case 3: .csv -> .xlsx conflict Save As
    // Must re-serialize as valid ZIP (PK\x03\x04) containing xl/workbook.xml.
    // -----------------------------------------------------------------------
    invalidatePreparedFileCache()
    clearWorkbookSheetsCache()
    const srcCsv = path.join(tmpDir, 'report.csv')
    const outXlsx = path.join(tmpDir, 'report-conflict-copy.xlsx')
    fs.writeFileSync(srcCsv, 'ColA,ColB\nHello,99\n', 'utf8')
    registerFileGrant({ path: srcCsv, grantId: 'grant-src-csv' }, 'document')

    await mountExcel(srcCsv)
    confirmMessages.length = 0
    writtenBuffers.length = 0
    saveSuccessPaths.length = 0
    conflictOnPath = srcCsv
    nextSaveAsSelection = { path: outXlsx, grantId: 'grant-out-xlsx' }
    confirmHandler = async () => true

    await act(async () => {
      await registeredSave()
    })

    assert.equal(confirmMessages.length, 0, '.csv -> .xlsx should not prompt CSV loss confirmation')
    assert.equal(fs.existsSync(outXlsx), true, 'Target .xlsx file must be written')
    const outXlsxBytes = fs.readFileSync(outXlsx)
    assert.equal(hasZipMagic(outXlsxBytes), true, 'Target .xlsx must start with ZIP magic PK\\x03\\x04')
    const reopenedZip = await JSZip.loadAsync(outXlsxBytes)
    assert.ok(reopenedZip.file('xl/workbook.xml'), 'Re-serialized .xlsx must be a valid OOXML archive')
    assert.deepEqual(saveSuccessPaths, [outXlsx])

    // -----------------------------------------------------------------------
    // Case 4: .xlsx -> .xlsx same-extension conflict Save As
    // Must reuse existing buffer without extra format confirmations and write ZIP.
    // -----------------------------------------------------------------------
    invalidatePreparedFileCache()
    clearWorkbookSheetsCache()
    const sameSrcXlsx = path.join(tmpDir, 'same-ext.xlsx')
    const sameOutXlsx = path.join(tmpDir, 'same-ext-copy.xlsx')
    fs.writeFileSync(sameSrcXlsx, xlsxBytes)
    registerFileGrant({ path: sameSrcXlsx, grantId: 'grant-same-src' }, 'document')

    await mountExcel(sameSrcXlsx)
    confirmMessages.length = 0
    writtenBuffers.length = 0
    saveSuccessPaths.length = 0
    conflictOnPath = sameSrcXlsx
    nextSaveAsSelection = { path: sameOutXlsx, grantId: 'grant-same-out' }
    confirmHandler = async () => true

    await act(async () => {
      await registeredSave()
    })

    assert.equal(confirmMessages.length, 0, 'Same-extension .xlsx -> .xlsx conflict Save As must not prompt format confirm')
    const sameOutBytes = fs.readFileSync(sameOutXlsx)
    assert.equal(hasZipMagic(sameOutBytes), true, 'Same-extension .xlsx -> .xlsx must write valid ZIP')
    assert.deepEqual(saveSuccessPaths, [sameOutXlsx])

    // -----------------------------------------------------------------------
    // Case 5: User cancels format confirmation during .xlsx -> .csv conflict Save As
    // Must reject as cancelled, not write file, and release selected target grant.
    // -----------------------------------------------------------------------
    invalidatePreparedFileCache()
    clearWorkbookSheetsCache()
    const cancelSrcXlsx = path.join(tmpDir, 'cancel-confirm.xlsx')
    const cancelOutCsv = path.join(tmpDir, 'cancel-confirm-copy.csv')
    fs.writeFileSync(cancelSrcXlsx, xlsxBytes)
    registerFileGrant({ path: cancelSrcXlsx, grantId: 'grant-cancel-src' }, 'document')

    await mountExcel(cancelSrcXlsx)
    confirmMessages.length = 0
    writtenBuffers.length = 0
    conflictOnPath = cancelSrcXlsx
    nextSaveAsSelection = { path: cancelOutCsv, grantId: 'grant-cancel-out-csv' }
    confirmHandler = async () => false

    await assert.rejects(
      async () => {
        await act(async () => {
          await registeredSave()
        })
      },
      new RegExp(t('errors.cancelled').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      'Cancelling format confirmation must reject with cancelled error',
    )

    assert.equal(fs.existsSync(cancelOutCsv), false, 'Cancelled confirmation must not write target .csv')
    assert.equal(
      getFileGrantId(cancelOutCsv),
      undefined,
      'Temporary grant for cancelled conflict Save As target must be released',
    )
    assert.equal(
      getFileGrantId(cancelSrcXlsx),
      'grant-cancel-src',
      'Original source file grant must remain intact',
    )

    // -----------------------------------------------------------------------
    // Case 6: Document switched (!isCurrent()) while confirmation dialog is open
    // Must reject as cancelled, not write file, and release selected target grant.
    // -----------------------------------------------------------------------
    invalidatePreparedFileCache()
    clearWorkbookSheetsCache()
    const switchSrcXlsx = path.join(tmpDir, 'switch-confirm.xlsx')
    const switchOtherXlsx = path.join(tmpDir, 'switch-other.xlsx')
    const switchOutCsv = path.join(tmpDir, 'switch-confirm-copy.csv')
    fs.writeFileSync(switchSrcXlsx, xlsxBytes)
    fs.writeFileSync(switchOtherXlsx, xlsxBytes)
    registerFileGrant({ path: switchSrcXlsx, grantId: 'grant-switch-src' }, 'document')

    await mountExcel(switchSrcXlsx)
    confirmMessages.length = 0
    writtenBuffers.length = 0
    conflictOnPath = switchSrcXlsx
    nextSaveAsSelection = { path: switchOutCsv, grantId: 'grant-switch-out-csv' }
    confirmHandler = async () => {
      // Simulate user switching/closing tab while the confirmation dialog is open.
      await act(async () => {
        root.render(createElement('div', null, 'switched'))
      })
      return true
    }

    await assert.rejects(
      async () => {
        await registeredSave()
      },
      new RegExp(t('errors.cancelled').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      'Closing/switching document during format confirmation must reject with cancelled error',
    )

    assert.equal(fs.existsSync(switchOutCsv), false, 'Unmounted tab during confirmation must not write target .csv')
    assert.equal(
      getFileGrantId(switchOutCsv),
      undefined,
      'Temporary grant for target must be released when !isCurrent() during confirmation',
    )

    console.log('PASS  test-excel-conflict-save-as-reserialize: all 6 cross-format conflict Save As cases passed')
  } finally {
    unregisterConflictHandler()
    configureDialogHandlers(undefined)
    await act(async () => {
      root.unmount()
    })
    Object.assign(desktopApi.files, origFiles)
    Object.assign(desktopApi.documents, origDocs)
    for (const name of [
      'budget.xlsx', 'budget-conflict-copy.csv',
      'with-chart.xlsx', 'with-chart-copy.csv',
      'report.csv', 'report-conflict-copy.xlsx',
      'same-ext.xlsx', 'same-ext-copy.xlsx',
      'cancel-confirm.xlsx', 'cancel-confirm-copy.csv',
      'switch-confirm.xlsx', 'switch-other.xlsx', 'switch-confirm-copy.csv',
    ]) {
      forgetFileGrant(path.join(tmpDir, name))
    }
    env.cleanup()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

runTests().catch((error) => {
  console.error(error)
  process.exit(1)
})
