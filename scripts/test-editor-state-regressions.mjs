import assert from 'node:assert/strict'
import { PresentationFileSession } from '../src/lightweight-office/utils/presentation-file-session.ts'
import { resolvePdfSaveTarget } from '../src/lightweight-office/pdf/pdf-save-target.ts'
import { PresentationMotionController, extractPresentationSlideXml } from '../src/lightweight-office/editors/presentation-animation.ts'
import { editableTextOnSlide } from '../src/lightweight-office/utils/presentation-editable-index.ts'
import { createNotepadPrintController } from '../src/lightweight-office/editors/text-editor/notepad-print-controller.ts'
import { pdfFitZoom } from '../src/lightweight-office/editors/pdf-view-layout.tsx'
import { makeSlideshow } from '../tests/e2e/support/minimal-slideshow.ts'
import { buildPresentationOutline } from '../src/lightweight-office/utils/presentation-outline.ts'
import { mock } from 'node:test'
import { JSDOM } from 'jsdom'
import ExcelJS from 'exceljs'
import { normalizeExcelToolbarColor } from '../src/lightweight-office/utils/excel-color.ts'
import { hexToRgb } from '../src/lightweight-office/components/ExcelCircularColorPicker.tsx'
import { fingerprintExcelSheets } from '../src/lightweight-office/utils/excel-dirty.ts'
import { sheetsToXlsxBuffer, sheetsToCsvBuffer } from '../src/lightweight-office/utils/xlsx-convert.ts'
import { findTextMatches, replaceTextMatches } from '../src/lightweight-office/editors/text-editor-utils.ts'
import { readImageHeaderDimensions } from '../src/lightweight-office/pdf/pdf-image-header.ts'
import { inferBlockAlign, textParagraphs } from '../src/lightweight-office/pdf/pdf-text-paragraphs.ts'
import { MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client.ts'
import { dedupeAgentAttachments } from '../src/lib/agent-attachments.ts'
import { isSamePath, normalizePath, parentDirectory, pathKey } from '../src/lib/path.ts'
import { useAgentStore } from '../src/stores/agent.store.ts'
import { AppError } from '../src/platform/app-error.ts'
import { documentBridge } from '../src/lightweight-office/agent/document-bridge.ts'
import { getDirectRows, insertTableRowAfter } from '../src/lightweight-office/editors/text-editor/table.ts'
import { findTableRegions, serializeTableElement } from '../src/lightweight-office/editors/notepad-tables.ts'
import { matchPdfBodyFont } from '../src/lightweight-office/pdf/pdf-body-font.ts'
import { NotepadHistory, initialNotepadHistory } from '../src/lightweight-office/editors/text-editor/history.ts'
import { preparePdfImage } from '../src/lightweight-office/pdf/pdf-image-import.ts'
import { isPdfTextInVisibleBand } from '../src/lightweight-office/editors/pdf-view-layout.tsx'
import { notepadFaceValue, preferredNotepadFace } from '../src/lightweight-office/editors/text-editor/font-choice.ts'
import { resolveNotepadTableCaret } from '../src/lightweight-office/editors/text-editor/table-caret.ts'

function originalTextRangesAndReplaceAll() {
  const sensitive = { matchCase: true, wrapAround: true }
  const insensitive = { ...sensitive, matchCase: false }
  for (const [text, query, options, expected] of [
    ['aAaA', 'aa', insensitive, [[0, 2], [2, 4]]],
    ['aAaA', 'aa', sensitive, []],
    ['😀İ A', 'i', insensitive, [[2, 3]]],
    ['😀A😀', '😀', sensitive, [[0, 2], [3, 5]]],
    ['one.*two.*', '.*', sensitive, [[3, 5], [8, 10]]],
    ['alpha', '', insensitive, []],
  ]) assert.deepEqual(findTextMatches(text, query, options).map(({ start, end }) => [start, end]), expected)
  const raw = 'aA\r\nİ😀 aa'
  assert.equal(replaceTextMatches(raw, findTextMatches(raw, 'aa', insensitive), '$&'), '$&\r\nİ😀 $&')
  assert.equal(replaceTextMatches(raw, [], '#'), raw)
  assert.equal(replaceTextMatches(raw, findTextMatches(raw, 'aa', insensitive), ''), '\r\nİ😀 ')
}

function inputColorsAndPaths() {
  assert.equal(normalizeExcelToolbarColor('#1a2b3c80'), '#1a2b3c')
  assert.equal(normalizeExcelToolbarColor('#abc0'), undefined)
  assert.equal(normalizeExcelToolbarColor('rgba(0, 0, 0, 0)'), undefined)
  assert.equal(normalizeExcelToolbarColor('rgb(1, 16, 255)'), '#0110ff')
  assert.equal(normalizeExcelToolbarColor('name1tag2tag3'), undefined)
  assert.deepEqual(hexToRgb('rgb(1, 16, 255)'), { r: 1, g: 16, b: 255 })
  assert.equal(parentDirectory('C:\\a.txt', true), 'C:\\')
  assert.equal(parentDirectory('D:/Users/', true), 'D:\\')
  assert.equal(parentDirectory('D:\\', true), null)
  assert.equal(parentDirectory('\\\\server\\share\\item.txt', true), '\\\\server\\share\\')
  assert.equal(parentDirectory('\\\\server\\share', true), null)
  assert.equal(parentDirectory('//server/share/item.txt', true), '\\\\server\\share\\')
  assert.equal(parentDirectory('//server/share', true), null)
  assert.equal(parentDirectory('/item.txt', false), '/')
  assert.equal(parentDirectory('/', false), null)
  // UNC prefix preservation in normalizePath + interior slash collapsing + edge cases
  assert.equal(normalizePath('\\\\fileserver\\shared\\budget.xlsx'), '//fileserver/shared/budget.xlsx')
  assert.equal(normalizePath('\\\\server\\share\\a\\\\b///c'), '//server/share/a/b/c')
  assert.equal(normalizePath('//server/share//a/b'), '//server/share/a/b')
  assert.equal(normalizePath(normalizePath('\\\\server\\share\\a\\\\b')), '//server/share/a/b')
  assert.equal(normalizePath('/fileserver/shared/budget.xlsx'), '/fileserver/shared/budget.xlsx')
  assert.equal(normalizePath('///foo//bar'), '/foo/bar')
  assert.equal(normalizePath('\\\\\\foo\\\\bar'), '/foo/bar')
  assert.equal(normalizePath('//'), '/')
  assert.equal(normalizePath('\\\\'), '/')
  assert.equal(normalizePath('C:\\workspace\\\\docs\\a.txt'), 'C:/workspace/docs/a.txt')
  assert.notEqual(
    pathKey('\\\\fileserver\\shared\\budget.xlsx'),
    pathKey('/fileserver/shared/budget.xlsx'),
  )
  assert.equal(
    isSamePath('\\\\fileserver\\shared\\budget.xlsx', '/fileserver/shared/budget.xlsx'),
    false,
  )
  const attach = (path) => ({ path, name: path, source: 'picker', grantId: 'temporary' })
  const filled = Array.from({ length: 12 }, (_, n) => attach(String(n)))
  assert.deepEqual(dedupeAgentAttachments(filled, [attach('later')]), filled)
  const platform = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  try {
    for (const [os, size] of [['Linux', 2], ['Darwin', 2], ['Win32', 1]]) {
      Object.defineProperty(globalThis, 'navigator', { value: { platform: os }, configurable: true })
      assert.equal(dedupeAgentAttachments([attach('a/A.txt')], [attach('a/a.txt')]).length, size)
    }
    Object.defineProperty(globalThis, 'navigator', { value: { platform: 'Win32' }, configurable: true })
    assert.equal(
      isSamePath('\\\\FILESERVER\\Shared\\Budget.xlsx', '//fileserver/shared//budget.xlsx'),
      true,
    )
    assert.equal(
      isSamePath('\\\\fileserver\\shared\\budget.xlsx', '/fileserver/shared/budget.xlsx'),
      false,
    )
  } finally {
    if (platform) Object.defineProperty(globalThis, 'navigator', platform)
    else delete globalThis.navigator
  }
  const nativeError = new Error('local error')
  assert.equal(AppError.from(nativeError).cause, nativeError)
  const tagged = Object.assign(new Error('tagged'), { code: 'invalid-path' })
  assert.equal(AppError.from(tagged).code, 'invalid-path')
}

async function workbook() {
  const stale = [{ r: 0, c: 0, v: { v: 'old' } }]
  const sheet = { name: 'Pulse', id: 's', celldata: stale, data: [[
    { v: 'current' }, { bg: '#123456' }, { ps: { value: 'note' } },
    { ct: { t: 'inlineStr', s: [{ v: 'rich' }] } },
  ]] }
  assert.notEqual(fingerprintExcelSheets([sheet]), fingerprintExcelSheets([{ ...sheet, data: undefined }]))
  assert.equal(fingerprintExcelSheets([{ ...sheet, data: undefined, celldata: [null, ...stale] }]),
    fingerprintExcelSheets([{ ...sheet, data: undefined }]))
  assert.equal(fingerprintExcelSheets([{ ...sheet, data: [] }]),
    fingerprintExcelSheets([{ ...sheet, data: undefined, celldata: [] }]))
  const csv = new TextDecoder().decode(sheetsToCsvBuffer([sheet]))
  assert.match(csv, /^current/)
  assert.doesNotMatch(csv, /old/)
  const exportFile = new ExcelJS.Workbook()
  await exportFile.xlsx.load(await sheetsToXlsxBuffer([sheet]))
  const ws = exportFile.worksheets[0]
  assert.equal(ws.getCell('A1').value, 'current')
  assert.equal(ws.getCell('B1').fill.fgColor.argb, 'FF123456')
  assert.ok(JSON.stringify(ws.getCell('C1').note).includes('note'))
  assert.equal(ws.getCell('D1').value.richText[0].text, 'rich')
}

function imageHeadersAndLayout() {
  const buffer = new Uint8Array(32)
  const png = buffer.subarray(5, 29)
  png.set([73, 72, 68, 82], 12)
  new DataView(png.buffer, png.byteOffset).setUint32(16, 0x80000001)
  new DataView(png.buffer, png.byteOffset).setUint32(20, 18)
  assert.deepEqual(readImageHeaderDimensions(png, 'image/png'), { width: 2147483649, height: 18 })
  const jpeg = Uint8Array.of(255,216,255,255,208,255,1,255,192,0,11,8,0,17,0,23,1,1,17,0)
  assert.deepEqual(readImageHeaderDimensions(jpeg, 'image/jpeg'), { width: 23, height: 17 })
  assert.equal(readImageHeaderDimensions(jpeg.slice(0, 12), 'image/jpeg'), null)
  for (const align of ['right', 'center']) {
    const width = [0.2, 0.6, 0.4]
    const lines = width.map((w, i) => ({
      x: align === 'right' ? 0.9 - w : 0.55 - w / 2, width: w,
      y: 0.2 + i * 0.015, height: 0.012, fontSize: 12, text: 'line',
    }))
    assert.equal(inferBlockAlign(lines, 700), align)
    const groups = textParagraphs(lines, 700, 1000, align)
    assert.equal(groups.length, 1)
    assert.equal(groups[0].firstLineIndent, 0)
  }
}

async function latePdfWrites() {
  let worker
  const previousWorker = globalThis.Worker
  globalThis.Worker = class extends EventTarget {
    requests = []
    constructor() { super(); worker = this }
    postMessage(message) { this.requests.push(message) }
    terminate() {}
  }
  mock.timers.enable({ apis: ['setTimeout'] })
  const client = new MuPdfWorkerClient('test-pdf')
  try {
    const observed = []
    client.onLateMutation((event) => observed.push(event.requestId))
    const queued = Promise.allSettled([client.extractText(), client.deleteAnnotation('a'), client.deleteAnnotation('b')])
    mock.timers.tick(120_000)
    assert.deepEqual((await queued).map((r) => r.status), ['rejected','rejected','rejected'])
    for (const req of worker.requests) {
      worker.dispatchEvent(new MessageEvent('message', { data: {
        requestId: req.requestId, documentId: 'test-pdf', ok: true,
        result: req.type === 'extractText' ? 'sample' : { canUndo: true, canRedo: false, dirty: true, annotations: [] },
      }}))
    }
    assert.deepEqual(observed, worker.requests.slice(1).map((r) => r.requestId))
  } finally {
    client.dispose()
    mock.timers.reset()
    if (previousWorker === undefined) delete globalThis.Worker
    else globalThis.Worker = previousWorker
  }
}

function scopedStreams() {
  const s = useAgentStore.getState()
  s.appendAssistantStream('agent', 'one', 'first-run', 'A')
  s.appendAssistantStream('agent', 'two', 'first-run', 'B')
  s.appendAssistantStream('agent', 'three', 'other-run', 'C')
  s.completeAssistantStream('agent', 'first-run', { role: 'assistant', content: 'done' })
  s.settleStreamingMessages('first-run', 'cancelled')
  const history = useAgentStore.getState().messages.agent
  assert.deepEqual(history.map((m) => [m.content, m.streamingRunId]),
    [['A', undefined], ['done', undefined], ['C', 'three']])
  s.settleStreamingMessages(null, 'error')
  assert.equal(useAgentStore.getState().messages.agent[2].streamingRunId, undefined)
}

async function documentSwitches() {
  documentBridge.setWord(null, 'a.docx')
  assert.equal((await documentBridge.execute({ action: 'insertText', text: 'not applied' })).success, false)
  documentBridge.markUserEdit()
  assert.equal(documentBridge.getState().revision, 1)
  const pending = documentBridge.execute({ action: 'appendParagraph', text: 'old' })
  documentBridge.setPlainText('new', 'b.txt', 'system')
  assert.equal((await pending).success, false)
  assert.equal(documentBridge.getState().plainText, 'new')
  assert.equal(documentBridge.getState().revision, 0)
  documentBridge.clear()
}

async function formattingStaysInsideItsDocument() {
  const { formatPreview, formatMarkdownLine, headingLevel, stripMarkdownLinePrefix } = await import('../src/lightweight-office/editors/text-editor/preview-format.ts')
  assert.deepEqual(['heading-1', 'subtitle', 'heading-6', 'anything'].map(headingLevel), [1, 2, 6, 0])
  assert.equal(formatMarkdownLine('heading-3', '- [ ] one', 0), '### one')
  assert.equal(formatMarkdownLine('number-list', '- [X] two', 3), '4. two')
  assert.equal(stripMarkdownLinePrefix('## header\n- [x] done\n4. four'), 'header\ndone\nfour')
  const dom = new JSDOM('<section id="mine"></section><section id="other" contenteditable="true">other document</section>')
  const before = Object.getOwnPropertyDescriptor(globalThis, 'Element')
  Object.defineProperty(globalThis, 'Element', { value: dom.window.Element, configurable: true })
  try {
    const doc = dom.window.document, root = doc.getElementById('mine'), selection = doc.getSelection()
    const other = doc.getElementById('other')
    const foreign = doc.createRange(); foreign.selectNodeContents(other)
    selection.addRange(foreign)
    const native = []
    doc.execCommand = (cmd, _ui, arg) => { native.push([cmd, arg, selection.toString()]); return true }
    assert.equal(formatPreview(root, foreign, 'bold', undefined, () => assert.fail('no owned selection')), null)
    assert.deepEqual(native, [])
    assert.equal(selection.toString(), 'other document')
    root.innerHTML = '<p data-notepad-text-region contenteditable="true">my document</p>'
    let commits = 0
    const range = formatPreview(root, null, 'section', undefined, () => commits++)
    assert.deepEqual(native.pop(), ['formatBlock', '<h5>', 'my document'])
    assert.equal(commits, 1)
    assert.equal(range.toString(), 'my document')
    const url = 'https://example.invalid/part?a=1&b=2'
    formatPreview(root, range, 'link', { url, text: '<literal & label>' }, () => commits++)
    const [command, markup] = native.pop()
    const check = doc.createElement('template'); check.innerHTML = markup
    assert.equal(command, 'insertHTML'); assert.equal(check.content.firstChild.textContent, '<literal & label>')
    assert.equal(check.content.firstChild.getAttribute('href'), url)
    assert.equal(other.textContent, 'other document')
  } finally {
    if (before) Object.defineProperty(globalThis, 'Element', before)
    else delete globalThis.Element
    dom.window.close()
  }
}

function tableInsertion() {
  const dom = new JSDOM('<table data-notepad-table-index="4" data-user-id="u"><thead><tr><th colspan="3">h</th></tr></thead><tbody><tr><td rowspan="2" colspan="2">a</td><td>b</td></tr><tr><td>c</td></tr><tr><td>d</td><td>e</td><td>f</td></tr></tbody></table>')
  const names = ['document','HTMLTableSectionElement','HTMLTableRowElement','HTMLTableColElement','HTMLElement','Node']
  const oldGlobals = new Map(names.map((key) => [key, globalThis[key]]))
  try {
    for (const name of names) globalThis[name] = dom.window[name]
    const table = document.querySelector('table')
    const body = table.tBodies[0]
    const spanning = body.rows[0].cells[0]
    assert.equal(insertTableRowAfter(body.rows[0]).cells.length, 1)
    assert.equal(spanning.rowSpan, 3)
    assert.equal(insertTableRowAfter(body.rows[2]).cells.length, 3)
    assert.equal(insertTableRowAfter(table.tHead.rows[0]).cells.length, 3)
    table.querySelector('thead tr').insertCell().textContent = 'head data'
    table.insertAdjacentHTML('beforeend', '<tbody data-team="b"><tr><td rowspan="0">second</td></tr></tbody><tfoot class="total"><tr><td>total</td></tr></tfoot>')
    const serialized = serializeTableElement(table)
    const saved = new JSDOM(serialized)
    const reopened = saved.window.document.querySelector('table')
    assert.equal(reopened.tBodies.length, 2)
    assert.equal(reopened.tBodies[1].dataset.team, 'b')
    assert.equal(reopened.tBodies[1].rows[0].cells[0].rowSpan, 0)
    assert.equal(reopened.tFoot.className, 'total')
    assert.equal(reopened.tFoot.textContent, 'total')
    assert.equal(reopened.tHead.rows[0].lastElementChild.tagName, 'TD')
    saved.window.close()
    assert.doesNotMatch(serialized, /data-notepad-/)
    assert.match(serialized, /data-user-id="u"/)
  } finally {
    for (const [name, value] of oldGlobals) {
      if (value === undefined) delete globalThis[name]
      else globalThis[name] = value
    }
    dom.window.close()
  }
}

async function fontAcksBelongToTheirWorker() {
  const { createWorkerFontTransfer } = await import('../src/lightweight-office/pdf/worker-font-transfer.ts')
  let reads = 0
  const transfer = createWorkerFontTransfer(async () => { reads++; return Uint8Array.from([11, 22, 33]) })
  const a = {}, b = {}
  const sent = Promise.withResolvers(), ack = Promise.withResolvers()
  const first = transfer(a, 'local-font', async bytes => {
    assert.deepEqual([...new Uint8Array(bytes)], [11, 22, 33])
    sent.resolve()
    return ack.promise
  })
  await sent.promise
  // A's last acknowledgment arrives after B exists. It cannot mark B as installed.
  ack.resolve('old file saved')
  assert.equal(await first, 'old file saved')
  assert.equal(await transfer(b, 'local-font', async bytes => bytes.byteLength), 3)
  assert.equal(await transfer(a, 'local-font', async bytes => bytes), undefined)
  assert.equal(await transfer(b, 'local-font', async bytes => bytes), undefined)
  assert.equal(reads, 2)

  const c = {}, buffers = []
  const concurrent = Array.from({ length: 2 }, () => transfer(c, 'new-font', async bytes => {
    buffers.push(bytes)
    return structuredClone(bytes, { transfer: [bytes] }).byteLength
  }))
  assert.deepEqual(await Promise.all(concurrent), [3, 3])
  assert.notEqual(buffers[0], buffers[1])
  assert.equal(reads, 3, 'one host read, two independently transferable buffers')
  await assert.rejects(transfer(c, 'retry-font', async () => { throw new Error('not installed') }), /not installed/)
  assert.equal(await transfer(c, 'retry-font', async bytes => bytes.byteLength), 3)
  assert.equal(reads, 5, 'failed application did not retain the source bytes')
  assert.equal(await transfer(c, 'builtin:helvetica', async bytes => bytes), undefined)
  assert.equal(reads, 5, 'built-in font does not read the OS font')
}

// Count actual reads of committed historical messages, not renders of the parent list.
async function unchangedChatHistoryStaysCold() {
  const dom = new JSDOM('<div id="messages"></div>', { url: 'http://localhost/' })
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true }
  const originals = Object.entries(globals).map(([key, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, descriptor]
  })
  // Node has no Vite asset loader; supply only its file URL. No icon or IPC is invoked here.
  const require = (await import('node:module')).createRequire(import.meta.url)
  const previousSvg = require.extensions['.svg']
  require.extensions['.svg'] = (module, filename) => { module.exports = filename }
  let root
  try {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { AgentMessageList } = await import('../src/components/agent/AgentMessageList.tsx')
    const host = document.querySelector('#messages')
    root = createRoot(host)
    let priorReads = 0
    const history = Array.from({ length: 160 }, (_, n) => ({
      id: String(n), role: 'assistant', get content() { priorReads++; return 'prior ' + n },
    }))
    const render = async (tail, rows = history, agentName = 'A') => {
      const messages = [...rows, { id: 'stable-stream', role: 'assistant', content: tail }]
      await act(() => root.render(createElement(AgentMessageList, { messages, agentName, agentColor: '#456789' })))
    }
    await render('0')
    assert.ok(priorReads >= history.length, 'initial render should visit history')
    const lastBubble = host.lastElementChild
    priorReads = 0
    for (let n = 1; n <= 8; n++) await render('delta ' + n)
    console.log('160 historical messages, 8 stream deltas: ' + priorReads + ' historical content reads')
    assert.equal(priorReads, 0, 'stream deltas must leave completed immutable rows alone')
    assert.equal(host.lastElementChild, lastBubble, 'stream node identity changed')
    assert.equal(lastBubble.querySelector('p').textContent, 'delta 8')
    await render('done', [{ ...history[0], content: 'edited history' }, ...history.slice(1)])
    assert.equal(host.firstElementChild.querySelector('p').textContent, 'edited history')
    await render('done', history, 'Renamed')
    assert.ok(host.firstElementChild.textContent.includes('Renamed'), 'config change must update old bubbles')
  } finally {
    if (previousSvg) require.extensions['.svg'] = previousSvg
    else delete require.extensions['.svg']
    if (root) { const { act } = await import('react'); await act(() => root.unmount()) }
    for (const [key, old] of originals) {
      if (old) Object.defineProperty(globalThis, key, old)
      else delete globalThis[key]
    }
    dom.window.close()
  }
}

async function staleRenderCannotDeleteOrBlameTheCurrentPdf() {
  const { usePdfVisibleRenders } = await import('../src/lightweight-office/editors/use-pdf-visible-renders.tsx')
  const dom = new JSDOM('<div id="host"></div>', { url: 'http://localhost/' })
  const env = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true }
  const old = Object.entries(env).map(([key, value]) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, previous]
  })
  const originalError = console.error, errors = []
  let root
  try {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    root = createRoot(document.querySelector('#host'))
    console.error = (...args) => {
      if (args[0] === '[PdfViewer] page render failed:') errors.push(args[2])
      else originalError(...args)
    }
    const first = Promise.withResolvers(), next = Promise.withResolvers()
    const ref = (current) => ({ current })
    const shared = {
      clientRef: ref({ render: () => first.promise }), pages: [{ index: 0 }], renderTargets: [0],
      renderTargetsRef: ref(new Set()), prevRenderConfigRef: ref({}), displayWidth: 256, rotation: 0,
      renderEpochRef: ref(0), inFlightRendersRef: ref(new Map()), renderedPagesRef: ref(new Map()),
      setRenderRevision() {}, devicePixelRatio: 1, forcedRerenderRef: ref(new Set()), renderSequenceRef: ref(new Map()),
    }
    function View({ tick }) { usePdfVisibleRenders({ ...shared, renderDispatchTick: tick }); return null }
    await act(() => root.render(createElement(View, { tick: 1 })))
    assert.equal(shared.inFlightRendersRef.current.size, 1)
    shared.renderEpochRef.current++
    shared.inFlightRendersRef.current.clear()
    shared.clientRef.current = { render: () => next.promise }
    await act(() => root.render(createElement(View, { tick: 2 })))
    const newSlot = shared.inFlightRendersRef.current.get(0)
    assert.ok(newSlot)
    await act(async () => { first.reject(new Error('old worker closed')); await Promise.resolve() })
    assert.equal(shared.inFlightRendersRef.current.get(0), newSlot)
    assert.deepEqual(errors, [])
    const realError = new Error('current bitmap failed')
    await act(async () => { next.reject(realError); await Promise.resolve() })
    assert.deepEqual(errors, [realError])
    assert.equal(shared.inFlightRendersRef.current.size, 0)
  } finally {
    console.error = originalError
    if (root) { const { act } = await import('react'); await act(() => root.unmount()) }
    for (const [key, desc] of old) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }
}

async function openedDocumentSurvivesRecentRefresh() {
  const { desktopApi } = await import('../src/platform/desktop.ts')
  const { configureTauriBindings } = await import('../src/platform/transport.ts')
  const path = '/test-only/opened.txt'
  const neighbor = '/test-only/neighbor.txt'
  const listing = (path) => ({ path, grantId: 'browse:' + path, name: 'fixture', openedAt: 0 })
  const writes = []
  configureTauriBindings({ invoke: async (command, args) => {
    if (command === 'files_get_recent' || command === 'files_list') return [listing(path), listing(neighbor)]
    if (command === 'files_open') return { path, grantId: 'from-explicit-open', recent: [listing(path)] }
    if (command === 'documents_save_text') {
      if (args.grantId !== 'from-explicit-open' || args.path !== path) throw new Error('The grant is read-only')
      writes.push(args.text)
      return { success: true }
    }
    throw Error('Unexpected command ' + command)
  } })
  try {
    await desktopApi.files.getRecent()
    await assert.rejects(desktopApi.documents.saveText(neighbor, 'not allowed'), /read-only/)
    await desktopApi.files.open(path)
    await desktopApi.files.getRecent()
    await desktopApi.files.list(neighbor)
    await desktopApi.documents.saveText(path, 'explicit document write')
    assert.deepEqual(writes, ['explicit document write'])
    assert.equal(desktopApi.files.getGrantId(neighbor), 'browse:' + neighbor)
    const { releaseDocumentGrant } = await import('../src/platform/grants.ts')
    // A passive echo of the current ticket must not become the close fallback.
    desktopApi.files.registerGrant({ path, grantId: 'from-explicit-open' })
    releaseDocumentGrant(path)
    assert.equal(desktopApi.files.getGrantId(path), 'browse:' + path)
    await assert.rejects(desktopApi.documents.saveText(path, 'closed tab'), /read-only/)
    await desktopApi.files.open(path)
    await desktopApi.documents.saveText(path, 'explicit reopen')
    assert.deepEqual(writes, ['explicit document write', 'explicit reopen'])
    desktopApi.files.forgetGrant(path)
    assert.equal(desktopApi.files.getGrantId(path), undefined)
    await desktopApi.files.getRecent()
    await assert.rejects(desktopApi.documents.saveText(path, 'only recent now'), /read-only/)
    // UNC vs POSIX grant isolation (kept after desktop.ts loads so tsx shares one grants module instance).
    const platform = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    try {
      Object.defineProperty(globalThis, 'navigator', { value: { platform: 'Win32' }, configurable: true })
      desktopApi.files.registerGrant({ path: '\\\\fileserver\\shared\\budget.xlsx', grantId: 'unc-grant' }, 'document')
      desktopApi.files.registerGrant({ path: '/fileserver/shared/budget.xlsx', grantId: 'posix-grant' }, 'document')
      assert.equal(desktopApi.files.getGrantId('//FILESERVER/Shared/Budget.xlsx'), 'unc-grant')
      assert.equal(desktopApi.files.getGrantId('/fileserver/shared/budget.xlsx'), 'posix-grant')
    } finally {
      desktopApi.files.forgetGrant('\\\\fileserver\\shared\\budget.xlsx')
      desktopApi.files.forgetGrant('/fileserver/shared/budget.xlsx')
      if (platform) Object.defineProperty(globalThis, 'navigator', platform)
      else delete globalThis.navigator
    }
  } finally {
    desktopApi.files.forgetGrant(path)
    desktopApi.files.forgetGrant(neighbor)
    configureTauriBindings(undefined)
  }
}

function bodyFontMatching() {
  const face = (familyName, weight = 400, style = 'normal') => ({ familyName, displayName: familyName, weight, style })
  const normal = face('Consolas'), italic = face('Consolas', 400, 'italic'), simsun = face('SimSun')
  const first = face('DengXian'), duplicate = { ...first }
  const fonts = [normal, italic, simsun, first, duplicate]
  assert.equal(matchPdfBodyFont(fonts, { text: '汉', fontFamily: 'Consolas', fontItalic: true }), italic)
  assert.equal(matchPdfBodyFont(fonts, { text: '汉', fontMono: true }), normal)
  assert.equal(matchPdfBodyFont(fonts, { text: '汉' }), first)
  assert.equal(matchPdfBodyFont([simsun], { text: '汉' }), simsun)
  assert.ok(matchPdfBodyFont([], { text: 'Latin' }).fontId)
}

function previewTableCaretOwnership() {
  const fallback = { start: 2, end: 4 }
  const source = 'old\n\n<table><tr><td>one</td></tr></table>\n\nafter'
  assert.deepEqual(resolveNotepadTableCaret(source, fallback, null, null, 'plain'), { source, range: fallback })
  const dom = new JSDOM('<main><table data-notepad-table-index="0"><tr><td>one</td></tr></table></main><aside>outside</aside>')
  const names = ['window', 'document', 'Node', 'Element', 'HTMLElement']
  const saved = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
  try {
    for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, value: dom.window[name] })
    const root = document.querySelector('main'), foreign = document.createRange(), remembered = document.createRange()
    foreign.selectNodeContents(document.querySelector('aside'))
    remembered.selectNodeContents(root.querySelector('td'))
    window.getSelection().addRange(foreign)
    assert.deepEqual(resolveNotepadTableCaret(source, fallback, root, foreign, 'plain'), { source, range: fallback })
    const end = findTableRegions(source)[0].end
    assert.deepEqual(resolveNotepadTableCaret(source, fallback, root, remembered, 'plain'), { source, range: { start: end, end } })
    assert.equal(window.getSelection().toString(), 'outside')
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
    dom.window.close()
  }
}

async function imageReadsBelongToTheSelectedPdf() {
  const bytes = Uint8Array.of(137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,16,0,0,0,32)
  const target = { pageIndex: 2, width: 600, height: 800, rotation: 90 }
  let active = true, release
  const pending = { size: bytes.length, type: 'image/png', arrayBuffer: () => new Promise(resolve => { release = resolve }) }
  const obsolete = preparePdfImage(pending, 'en', target, () => active)
  active = false
  release(bytes.buffer)
  assert.equal(await obsolete, null)
  const current = await preparePdfImage(new File([bytes], 'size.png', { type: 'image/png' }), 'en', target, () => true)
  assert.equal(current.record.pageIndex, 2)
  assert.equal(current.record.mimeType, 'image/png')
  assert.deepEqual(new Uint8Array(current.data), bytes)
  await assert.rejects(preparePdfImage(new File([bytes], 'wrong.jpg', { type: 'image/jpeg' }), 'en', target, () => true))
}

function rotatedTextBandAndNotepadFace() {
  const rect = { x: 0.9, y: 0.2, width: 0.04, height: 0.06 }, band = { top: 100, height: 1000 }
  const seen = (rotation, top, bottom, overscan = 0) => isPdfTextInVisibleBand(rect, rotation, band, { top, bottom }, overscan)
  assert.equal(seen(0, 290, 305), true)
  assert.equal(seen(90, 290, 305), false)
  assert.equal(seen(90, 995, 1015), true)
  assert.equal(seen(180, 845, 875), true)
  assert.equal(seen(270, 165, 175), true)
  assert.equal(seen(90, 970, 980, 25), true)
  assert.equal(isPdfTextInVisibleBand(rect, 0, undefined, { top: 9999, bottom: 10000 }, 0), true)
  const normal = { faceName: '常规|100%', weight: 400, style: 'normal', stretch: 5 }
  const bold = { ...normal, weight: 700 }
  assert.equal(notepadFaceValue(normal), '400|normal|5|' + encodeURIComponent(normal.faceName))
  assert.equal(preferredNotepadFace([bold, normal]), normal)
  assert.equal(preferredNotepadFace([bold, normal], bold), bold)
}
function notepadUndoSnapshotsShareNoMutableEdits() {
  const model = new NotepadHistory(15, 600)
  model.reset('base')
  model.record('first', 1, 2, 1000)
  const parked = model.snapshot
  model.record('second', 2, 3, 1030)
  assert.equal(parked.currentText, 'first')
  assert.equal(parked.deltas[0].inserted, 'first')
  assert.deepEqual(model.current, { text: 'second', start: 1, end: 2, at: 1000 })
  assert.equal(model.snapshot.baseMeta, parked.baseMeta)
  model.record('third', 2, 4, 2000)
  assert.equal(model.move(-1).text, 'second')
  model.record('branch', 1, 1, 3000)
  assert.equal(model.canRedo, false)
  assert.equal(
    model.snapshot.characters,
    model.snapshot.deltas.reduce((n, d) => n + d.removed.length + d.inserted.length, 0),
  )
  model.restore(parked)
  assert.equal(model.current.text, 'first')
  assert.equal(model.move(-1).text, 'base')
  assert.equal(model.move(-1), undefined)
  assert.equal(model.move(1).text, 'first')
  const huge = '字'.repeat(20)
  model.record(huge, 1, 1, 4000)
  assert.equal(model.snapshot.deltas.length, 0)
  assert.equal(model.snapshot.characters, 0)
  assert.equal(model.current.text, huge)
  assert.equal(model.canUndo, false)
  model.restore(initialNotepadHistory('new'))
  assert.equal(model.canUndo, false)
  assert.equal(model.canRedo, false)
}
async function presentationWritesUseOneOrderedDocumentGeneration() {
  const f = new PresentationFileSession('sample.pptx')
  f.open(); f.bytes = Uint8Array.of(0).buffer
  let releaseEdit, releaseDisk, startFirst, startSave
  const waiting = new Promise(done => { startFirst = done }), saving = new Promise(done => { startSave = done })
  const edits = [], writes = [], events = []
  const add = async ({ data }) => {
    const n = new Uint8Array(data)[0]; edits.push(n)
    if (n === 0) { startFirst(); await new Promise(r => { releaseEdit = r }) }
    return { data: Uint8Array.of(n + 1), slideCount: 1, currentSlideIndex: 0 }
  }
  const op = { type: 'add', afterSlideIndex: 0 }
  const change = () => events.push('dirty')
  const busy = state => events.push('busy:' + state)
  const target = async path => path
  const first = f.edit(op, add, change, busy)
  await waiting
  const second = f.edit(op, add, change, busy)
  const save = f.save(target, async (path, b) => {
    writes.push([path, new Uint8Array(b)[0]]); startSave(); await new Promise(r => { releaseDisk = r })
  }, () => events.push('saved'))
  const third = f.edit(op, add, change, busy)
  assert.deepEqual(edits, [0])
  releaseEdit(); await saving
  assert.deepEqual(edits, [0, 1]); assert.deepEqual(writes, [['sample.pptx', 2]])
  releaseDisk(); await Promise.all([first, second, save, third])
  assert.deepEqual(edits, [0, 1, 2]); assert.equal(new Uint8Array(f.bytes)[0],3)
  assert.deepEqual(events.filter(x => x==='dirty' || x==='saved'), ['dirty','dirty','saved','dirty'])
  assert.equal(events.filter(x => x==='busy:false').length,1)
  await assert.rejects(f.edit(op, async () => { throw Error('conversion error') }, change, busy), /conversion error/)
  assert.equal(await f.save(target, async (_, b) => assert.equal(new Uint8Array(b)[0], 3), () => {}), 'sample.pptx')
  let releaseDialog, dialogStarted
  const dialog = new Promise(resolve => { dialogStarted = resolve })
  const late = f.save(async () => { dialogStarted(); return new Promise(r => { releaseDialog = r }) }, async () => assert.fail('stale dialog wrote a file'), () => assert.fail('stale dialog cleared dirty'))
  await dialog; f.close(); f.open(); f.bytes = Uint8Array.of(9).buffer
  releaseDialog('wrong.pptx'); assert.equal(await late, null)
  let releaseResult, started
  const dispatched = new Promise(resolve => { started=resolve })
  const obsolete = f.edit(op, async () => { started(); return new Promise(r => { releaseResult = r }) }, () => assert.fail('an older opening replaced this document'), () => {})
  await dispatched; f.close(); f.open(); f.bytes=Uint8Array.of(8).buffer
  releaseResult({data: Uint8Array.of(0), slideCount:1, currentSlideIndex:0})
  assert.equal(await obsolete, null);assert.equal(new Uint8Array(f.bytes)[0], 8)
  f.close()
}
async function pdfConflictAndCopyStayInTheirOriginalDocument() {
  let current = true, released, confirms = 0, chooses = 0
  const file = { size: 32, modifiedAt: 12 }
  const options = { path: 'a.pdf', baseline: file, signed: false, current: () => current,
    stat: () => new Promise(done => { released = done }), warnSigned: () => {},
    confirmReload: () => { confirms++; return true }, chooseCopy: async () => { chooses++; return 'copy.pdf' } }
  const stale = resolvePdfSaveTarget(options)
  current = false; released({size:33,modifiedAt:13})
  assert.deepEqual(await stale, {action:'stale'})
  assert.equal(confirms,0); assert.equal(chooses,0)
  current = true
  const direct=resolvePdfSaveTarget(options);released(file);assert.deepEqual(await direct,{action:'write',path:'a.pdf'})
  const reload=resolvePdfSaveTarget(options);released({...file,size:50});assert.deepEqual(await reload,{action:'reload'})
  let releasePicker, pickerStarted
  const pickerReady = new Promise(r => { pickerStarted = r })
  const lateDialog=resolvePdfSaveTarget({...options,signed:true,chooseCopy:()=>{pickerStarted();return new Promise(r=>{releasePicker=r})}})
  await pickerReady; current=false; releasePicker('outdated.pdf'); assert.deepEqual(await lateDialog,{action:'stale'})
  current=true
  assert.deepEqual(await resolvePdfSaveTarget({...options,signed:true}), {action:'write',path:'copy.pdf'})
  assert.deepEqual(await resolvePdfSaveTarget({...options,signed:true,chooseCopy:async()=>null}), {action:'cancelled'})
}
function repeatedSlidePreparationKeepsClickProgress() {
  const dom = new JSDOM('<style>.presentation-animation-target--entrance{animation-duration:360ms}.presentation-animation-target--exit{animation-duration:.32s}</style><main><div></div></main>')
  const globals = ['DOMParser','HTMLElement','CSS']
  const previous = new Map(globals.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]))
  try {
    for(const name of globals) Object.defineProperty(globalThis,name,{configurable:true,value:name==='CSS'?{escape:String}:dom.window[name]})
    const main=dom.window.document.querySelector('main')
    const xml='<sld><cTn nodeType="clickEffect" presetClass="entr"><spTgt spid="3"/></cTn><cTn nodeType="clickEffect" presetClass="exit"><spTgt spid="3"/></cTn></sld>'
    const viewer={presentationData:{slides:[{nodes:[{id:3}],sourceXml:xml}]}}
    let now=1000
    const motion=new PresentationMotionController(()=>now)
    const prepare=(element=main, repaint=false, active=true)=>motion.prepare(viewer,0,element,active,xml,repaint)
    prepare();assert.ok(main.firstChild.classList.contains('presentation-animation-target--pending'))
    assert.equal(motion.advance(), true)
    const entered=main.firstChild.className
    prepare();prepare(main,true)
    assert.equal(main.firstChild.className, entered)
    const redrawn=dom.window.document.createElement('div')
    now+=140
    main.replaceChildren(redrawn);prepare(main,true)
    assert.equal(redrawn.classList.contains('presentation-animation-target--pending'),false)
    assert.ok(redrawn.classList.contains('presentation-animation-target--entrance'), 'active entrance remains visible through a renderer replacement')
    assert.equal(redrawn.style.getPropertyValue('--presentation-object-resume-delay'),'-140ms')
    const finishedEntrance=dom.window.document.createElement('div')
    now+=250;main.replaceChildren(finishedEntrance);prepare(main,true)
    assert.equal(finishedEntrance.className,'','finished motion must not replay')
    assert.equal(finishedEntrance.style.getPropertyValue('--presentation-object-resume-delay'),'')
    assert.equal(motion.advance(),true);assert.ok(finishedEntrance.classList.contains('presentation-animation-target--exit'))
    now+=80;const activeExit=dom.window.document.createElement('div');main.replaceChildren(activeExit);prepare(main,true)
    assert.ok(activeExit.classList.contains('presentation-animation-target--exit'));assert.equal(activeExit.style.getPropertyValue('--presentation-object-resume-delay'),'-80ms')
    now+=400;const last=dom.window.document.createElement('div');main.replaceChildren(last);prepare(main,true)
    assert.ok(last.classList.contains('presentation-animation-target--already-exited'))
    assert.equal(motion.advance(),false)
    prepare(main,false,false);prepare()
    assert.ok(last.classList.contains('presentation-animation-target--pending'));assert.equal(motion.advance(),true)
    motion.clear();assert.equal(motion.advance(), false)
  } finally {
    for(const [name,desc] of previous){if(desc)Object.defineProperty(globalThis,name,desc);else delete globalThis[name]}
    dom.window.close()
  }
}
async function editHitsLeaveOffscreenSlidesLazy() {
  const dom = new JSDOM('<main/>')
  const names=['DOMParser','XMLSerializer','HTMLElement','Element','Node']
  const prior = new Map(names.map(n=>[n,Object.getOwnPropertyDescriptor(globalThis,n)]))
  try {
    for (const name of names) Object.defineProperty(globalThis,name,{configurable:true,value:dom.window[name]})
    const {parseZip,buildPresentation,buildTextIndex} = await import('@aiden0z/pptx-renderer')
    const bytes = Uint8Array.from(await makeSlideshow(80))
    const archive = await parseZip(bytes.buffer)
    const full=buildPresentation(archive,{lazySlides:true}), current=buildPresentation(archive,{lazySlides:true})
    const count=p=>p.slides.filter(slide=>slide.nodesMaterialized).length
    assert.equal(count(current),0)
    const fullStart=performance.now()
    const expected=buildTextIndex(full,{includeShapes:true,includeTables:false,includeGroups:false}).filter(row=>row.slideIndex===63)
    const fullMs=performance.now()-fullStart, limitedStart=performance.now()
    const observed=editableTextOnSlide(current,63), limitedMs=performance.now()-limitedStart
    assert.deepEqual(
      observed.map(({ occurrence: _occurrence, instanceKey: _instanceKey, ...base }) => base),
      expected,
    )
    assert.ok(observed.every(row => row.occurrence === 0 && row.instanceKey === `${row.nodePath}#0`))
    assert.ok(observed.some(row=>row.text==='Page 64 body' && row.nodePath.startsWith('slides/63/')))
    assert.equal(count(full),80);assert.equal(count(current),1)
    console.log('80-slide real OOXML hit-test: '+count(full)+' -> '+count(current)+' parsed slides; same rows and bounds; whole/single index ms '+fullMs.toFixed(2)+'/'+limitedMs.toFixed(2))
    const outline=buildPresentationOutline(current)
    assert.equal(outline.length,80);assert.equal(outline[63].title,'Page 64 body')
  } finally {
    for (const [k,desc] of prior){if(desc) Object.defineProperty(globalThis,k,desc);else delete globalThis[k]}
    dom.window.close()
  }
}
function printingAndFittingReadOnlyTheLiveSurface() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root">app</div></body></html>')
  const prior = ['window', 'document'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])
  Object.assign(globalThis, { window: dom.window, document: dom.window.document })
  try {
    let draft = 'a', reads = 0
    const controller = createNotepadPrintController({
      getSnapshot: () => {
        reads += 1
        return {
          text: draft,
          lineEnding: 'crlf',
          pageSetup: {
            size: 'A4',
            orientation: 'portrait',
            margins: { top: 20, right: 20, bottom: 20, left: 20 },
            header: '&f',
            footer: 'Page &p',
          },
          displayName: 'notes.txt',
        }
      },
    })
    draft = 'x'.repeat(120000) + '\nlatest'
    assert.equal(dom.window.document.querySelector('pre.notepad-print-document'), null)
    assert.equal(reads, 0)
    dom.window.dispatchEvent(new dom.window.Event('beforeprint'))
    assert.equal(
      dom.window.document.querySelector('pre.notepad-print-document')?.textContent,
      'x'.repeat(120000) + '\r\nlatest',
    )
    dom.window.dispatchEvent(new dom.window.Event('afterprint'))
    assert.equal(dom.window.document.querySelector('pre.notepad-print-document'), null)
    assert.equal(reads, 1)
    controller.dispose()
    dom.window.dispatchEvent(new dom.window.Event('beforeprint'))
    assert.equal(reads, 1)
  } finally {
    for (const [k, desc] of prior) {
      if (desc) Object.defineProperty(globalThis, k, desc)
      else delete globalThis[k]
    }
    dom.window.close()
  }
  const portrait={index:0,width:600,height:1000}, landscape={index:1,width:1000,height:600}
  const fit=(page,height,rotation=0,mode='page',layout='single')=>pdfFitZoom(mode,layout,rotation,page,900,height)
  assert.ok(fit(portrait,400)<fit(portrait,700));assert.ok(fit(portrait,700)<fit(landscape,700))
  assert.equal(fit(portrait,700,90),fit(landscape,700))
  assert.equal(fit(portrait,400,0,'width'),fit(portrait,800,0,'width'))
  assert.ok(fit(portrait,800,0,'width','two')<fit(portrait,800,0,'width'))
  assert.equal(fit(portrait,10),null)
}
await editHitsLeaveOffscreenSlidesLazy()
printingAndFittingReadOnlyTheLiveSurface()
repeatedSlidePreparationKeepsClickProgress()
await pdfConflictAndCopyStayInTheirOriginalDocument()
await presentationWritesUseOneOrderedDocumentGeneration()
notepadUndoSnapshotsShareNoMutableEdits()
await imageReadsBelongToTheSelectedPdf()
rotatedTextBandAndNotepadFace()
bodyFontMatching()
previewTableCaretOwnership()
originalTextRangesAndReplaceAll()
inputColorsAndPaths()
await openedDocumentSurvivesRecentRefresh()
await workbook()
imageHeadersAndLayout()
await latePdfWrites()
scopedStreams()
await documentSwitches()
await formattingStaysInsideItsDocument()
tableInsertion()
await unchangedChatHistoryStaysCold()
await fontAcksBelongToTheirWorker()
await staleRenderCannotDeleteOrBlameTheCurrentPdf()
await (async function presentationNamespacePrefixAndDirectTableRows() {
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('ppt/presentation.xml',
    '<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" rel:id="rId1"/><p:sldId id="257" rel:id="rId2"/></p:sldIdLst></p:presentation>')
  zip.file('ppt/_rels/presentation.xml.rels',
    '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>')
  zip.file('ppt/slides/slide1.xml', '<p:sld><p:cSld/></p:sld>')
  zip.file('ppt/slides/slide2.xml', '<p:sld><p:timing/></p:sld>')
  const buf = await zip.generateAsync({ type: 'arraybuffer' })
  const dom = new JSDOM('<table><tbody><tr><td>outer<table><tbody><tr><td>inner</td></tr></tbody></table></td></tr></tbody></table>')
  const prevParser = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser')
  const prevRow = Object.getOwnPropertyDescriptor(globalThis, 'HTMLTableRowElement')
  try {
    Object.defineProperty(globalThis, 'DOMParser', { value: dom.window.DOMParser, configurable: true })
    Object.defineProperty(globalThis, 'HTMLTableRowElement', { value: dom.window.HTMLTableRowElement, configurable: true })
    const slides = await extractPresentationSlideXml(buf, [0, 1])
    assert.equal(slides.length, 2)
    assert.match(slides[1], /<p:timing/)
    const outerTable = dom.window.document.querySelector('table')
    assert.equal(getDirectRows(outerTable).length, 1)
  } finally {
    if (prevParser) Object.defineProperty(globalThis, 'DOMParser', prevParser)
    else delete globalThis.DOMParser
    if (prevRow) Object.defineProperty(globalThis, 'HTMLTableRowElement', prevRow)
    else delete globalThis.HTMLTableRowElement
    dom.window.close()
  }
})()
await (async function editableTextOnSlideKeepsNormalShapeSharingFooterId() {
  const dom = new JSDOM('<main/>')
  const names = ['DOMParser', 'XMLSerializer', 'HTMLElement', 'Element', 'Node']
  const prior = new Map(names.map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)]))
  try {
    for (const name of names) {
      Object.defineProperty(globalThis, name, { configurable: true, value: dom.window[name] })
    }
    const JSZip = (await import('jszip')).default
    const { parseZip, buildPresentation } = await import('@aiden0z/pptx-renderer')
    const zip = new JSZip()
    zip.file(
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>',
    )
    zip.file(
      '_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>',
    )
    zip.file(
      'ppt/presentation.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>',
    )
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
    )
    zip.file(
      'ppt/slides/slide1.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Footer"/><p:cNvSpPr/><p:nvPr><p:ph type="ftr"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="6000000"/><a:ext cx="3000000" cy="400000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Footer Text</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="2" name="Editable Box"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="500000" y="1000000"/><a:ext cx="4000000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Editable Body</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    )
    const buf = await zip.generateAsync({ type: 'arraybuffer' })
    const archive = await parseZip(buf)
    const presentation = buildPresentation(archive, { lazySlides: true })
    const rows = editableTextOnSlide(presentation, 0)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].nodeId, '2')
    assert.equal(rows[0].text, 'Editable Body')
    assert.equal(rows[0].occurrence, 1)
    assert.equal(rows[0].instanceKey, 'slides/0/nodes/2#1')
  } finally {
    for (const [k, desc] of prior) {
      if (desc) Object.defineProperty(globalThis, k, desc)
      else delete globalThis[k]
    }
    dom.window.close()
  }
})()
console.log('Editor state, persistence and lifecycle regressions passed')
