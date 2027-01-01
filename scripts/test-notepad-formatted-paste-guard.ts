/**
 * Regression tests for TextEditor formatted Markdown view:
 * - Boundary A: Cross-region selection pre-mapping to source offsets (no deleteContents
 *   before mapping, single-cell narrowing, fail-closed on detached/invalid ranges).
 * - Boundary B: Plain-text escaping in formatted Markdown view (plainTextOnly: true),
 *   without escaping in syntax view or plain-text files.
 * - Boundary C: Async clipboard session guard (cutSelection & paste abort cleanly when
 *   activeTabId / path / session token changes while clipboard I/O is pending).
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function run() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })

  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  if (!dom.window.PointerEvent) {
    class PointerEventPolyfill extends dom.window.MouseEvent {
      pointerId: number
      pointerType: string
      constructor(type: string, params: MouseEventInit & { pointerId?: number; pointerType?: string } = {}) {
        super(type, params)
        this.pointerId = params.pointerId ?? 1
        this.pointerType = params.pointerType ?? 'mouse'
      }
    }
    Object.defineProperty(dom.window, 'PointerEvent', {
      value: PointerEventPolyfill,
      configurable: true,
    })
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  dom.window.HTMLElement.prototype.hasPointerCapture = () => false
  dom.window.HTMLElement.prototype.setPointerCapture = () => {}
  dom.window.HTMLElement.prototype.releasePointerCapture = () => {}
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      media: '',
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return false },
    }),
  })
  Object.defineProperty(dom.window, 'ResizeObserver', {
    configurable: true,
    value: ResizeObserverStub,
  })

  const globalMap: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLTableElement: dom.window.HTMLTableElement,
    HTMLTableRowElement: dom.window.HTMLTableRowElement,
    HTMLTableSectionElement: dom.window.HTMLTableSectionElement,
    HTMLTableColElement: dom.window.HTMLTableColElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Range: dom.window.Range,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.PointerEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    CustomEvent: dom.window.CustomEvent,
    DOMRect: dom.window.DOMRect,
    ResizeObserver: ResizeObserverStub,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => dom.window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }

  for (const [key, value] of Object.entries(globalMap)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  // Dynamic imports after JSDOM globals are installed so DOMPurify uses real JSDOM Window.
  const { renderNotepadMarkdown } = await import('../src/lightweight-office/editors/text-editor/markdown')
  const { resolveNotepadFormattedRange } = await import('../src/lightweight-office/editors/text-editor/table-caret')
  const { escapeMarkdownLiteralText, spliceMarkdownPaste } = await import('../src/lightweight-office/editors/text-editor/clipboard-paste')
  const { findTableRegions } = await import('../src/lightweight-office/editors/notepad-tables')
  const { configureTauriBindings, desktopApi } = await import('../src/platform/index')
  const { documentBridge } = await import('../src/lightweight-office/agent/document-bridge')
  const { invokeOfficeAction } = await import('../src/lib/office-shortcuts/index')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { TextEditor } = await import('../src/lightweight-office/editors/TextEditor')

  // =========================================================================
  // Unit-level tests for Boundary A (resolveNotepadFormattedRange)
  // =========================================================================
  {
    const untouchedPipeTable = '| Keep1 | Keep2 |\n| --- | --- |\n| V1 | V2 |'
    const source = [
      'Before keep and drop',
      '',
      '<table class="notepad-md-table"><tbody><tr><td>CellA</td><td>CellB</td></tr></tbody></table>',
      '',
      'After tail text',
      '',
      untouchedPipeTable,
    ].join('\n')

    const preview = dom.window.document.createElement('article')
    preview.innerHTML = renderNotepadMarkdown(source)
    dom.window.document.body.appendChild(preview)

    // A1: Body tail -> table cell cross-region selection
    const body0Text = preview.querySelector('[data-notepad-markdown-region="0"] p')?.firstChild
    const cell0Text = preview.querySelector('table td')?.firstChild
    assert.ok(body0Text && cell0Text, 'body0 and table0 text nodes should exist')

    const rangeA1 = dom.window.document.createRange()
    rangeA1.setStart(body0Text, 'Before keep '.length)
    rangeA1.setEnd(cell0Text, 3)

    const resolvedA1 = resolveNotepadFormattedRange(source, preview, rangeA1, 'markdown')
    assert.ok(resolvedA1, 'A1 cross-region range should resolve')
    const splicedA1 = spliceMarkdownPaste(resolvedA1.source, resolvedA1.range, 'PASTED')
    assert.ok(!splicedA1.source.startsWith('PASTEDBefore'), 'A1 must NOT write at offset 0')
    assert.ok(splicedA1.source.startsWith('Before keep PASTED'), `A1 expected in-place insert, got: ${JSON.stringify(splicedA1.source)}`)
    assert.ok(!splicedA1.source.includes('and drop'), 'A1 selected body tail should be deleted')
    assert.ok(!splicedA1.source.includes('CellA'), 'A1 selected table should be deleted')
    assert.ok(splicedA1.source.includes('After tail text'), 'A1 text after table should remain')
    assert.ok(splicedA1.source.includes(untouchedPipeTable), 'A1 untouched pipe table must stay byte-identical')

    // A2: Table cell -> body after table
    const body1Text = preview.querySelector('[data-notepad-markdown-region="1"] p')?.firstChild
    assert.ok(body1Text, 'body1 text node should exist')
    const rangeA2 = dom.window.document.createRange()
    rangeA2.setStart(cell0Text, 0)
    rangeA2.setEnd(body1Text, 'After tail'.length)

    const resolvedA2 = resolveNotepadFormattedRange(source, preview, rangeA2, 'markdown')
    assert.ok(resolvedA2, 'A2 table-to-body range should resolve')
    const splicedA2 = spliceMarkdownPaste(resolvedA2.source, resolvedA2.range, 'PASTED')
    assert.ok(splicedA2.source.includes('PASTED'), 'A2 PASTED must not be lost')
    assert.ok(splicedA2.source.includes('Before keep and drop'), 'A2 text before table preserved')
    assert.ok(!splicedA2.source.includes('After tail'), 'A2 selected text after table deleted')
    assert.ok(splicedA2.source.includes(' text'), 'A2 unselected tail after selection preserved')
    assert.ok(!splicedA2.source.includes('CellA'), 'A2 selected table removed cleanly without partial column')
    assert.ok(splicedA2.source.includes(untouchedPipeTable), 'A2 untouched pipe table must stay byte-identical')

    // A2b: Cross two tables (table 0 -> table 1)
    const tables = preview.querySelectorAll('table')
    assert.equal(tables.length, 2, 'should have 2 rendered tables')
    const table1Cell = tables[1].querySelector('td')?.firstChild
    assert.ok(table1Cell, 'second table cell should exist')
    const rangeA2b = dom.window.document.createRange()
    rangeA2b.setStart(cell0Text, 0)
    rangeA2b.setEnd(table1Cell, 1)

    const resolvedA2b = resolveNotepadFormattedRange(source, preview, rangeA2b, 'markdown')
    assert.ok(resolvedA2b, 'A2b cross-two-tables range should resolve')
    const splicedA2b = spliceMarkdownPaste(resolvedA2b.source, resolvedA2b.range, 'PASTED')
    assert.ok(splicedA2b.source.includes('Before keep and drop'), 'A2b prefix preserved')
    assert.ok(splicedA2b.source.includes('PASTED'), 'A2b PASTED present')
    assert.equal(findTableRegions(splicedA2b.source).length, 0, 'A2b both selected tables replaced')

    // A4: Detached / invalid range returns null (never falls back to offset 0)
    const detachedDiv = dom.window.document.createElement('div')
    detachedDiv.textContent = 'Detached'
    const detachedRange = dom.window.document.createRange()
    detachedRange.setStart(detachedDiv.firstChild!, 0)
    detachedRange.setEnd(detachedDiv.firstChild!, 4)
    assert.equal(
      resolveNotepadFormattedRange(source, preview, detachedRange, 'markdown'),
      null,
      'A4 detached range must return null',
    )
    assert.equal(
      resolveNotepadFormattedRange(source, preview, null, 'markdown'),
      null,
      'A4 null range must return null',
    )

    preview.remove()
    console.log('PASS  Boundary A unit: resolveNotepadFormattedRange cross-region & fail-closed')
  }

  // =========================================================================
  // Unit-level tests for Boundary B (escapeMarkdownLiteralText)
  // =========================================================================
  {
    const literalSamples = [
      '**bold**',
      '[link](/docs/example)',
      '# title',
      '`inline code`',
      '~~strike~~ and _italic_',
      '> quote',
      'col1 | col2',
      '- bullet item\n1. ordered item\nPlain line 3',
      'C:\\temp\\notes.md',
    ]

    for (const sample of literalSamples) {
      const escaped = escapeMarkdownLiteralText(sample)
      const html = renderNotepadMarkdown(escaped)
      const container = dom.window.document.createElement('div')
      container.innerHTML = html
      assert.equal(container.querySelector('strong'), null, `must not render <strong> for: ${sample}`)
      assert.equal(container.querySelector('em'), null, `must not render <em> for: ${sample}`)
      assert.equal(container.querySelector('a'), null, `must not render <a> for: ${sample}`)
      assert.equal(container.querySelector('h1, h2, h3, h4, h5, h6'), null, `must not render heading for: ${sample}`)
      assert.equal(container.querySelector('code'), null, `must not render <code> for: ${sample}`)
      assert.equal(container.querySelector('del'), null, `must not render <del> for: ${sample}`)
      assert.equal(container.querySelector('blockquote'), null, `must not render <blockquote> for: ${sample}`)
      assert.equal(container.querySelector('ul, ol'), null, `must not render list for: ${sample}`)
      assert.equal(container.querySelector('table'), null, `must not render <table> for: ${sample}`)

      const renderedText = Array.from(container.querySelectorAll('p') as NodeListOf<HTMLElement>)
        .map((p) => {
          const clone = p.cloneNode(true) as HTMLElement
          clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'))
          return clone.textContent ?? ''
        })
        .join('\n\n')
        .trim()
      assert.equal(renderedText, sample.trim(), `literal text should survive render for: ${sample}`)
    }

    assert.equal(
      escapeMarkdownLiteralText('Ordinary text 123\nSecond line'),
      'Ordinary text 123\nSecond line',
      'ordinary text and newlines should remain unchanged',
    )
    console.log('PASS  Boundary B unit: escapeMarkdownLiteralText preserves literal rendering')
  }

  // =========================================================================
  // Component-level integration tests on real <TextEditor /> (A + B + C)
  // =========================================================================
  const docA = '/tmp/synthetic-paste-guard/doc-a.md'
  const docB = '/tmp/synthetic-paste-guard/doc-b.md'
  const plainDoc = '/tmp/synthetic-paste-guard/plain.txt'

  const untouchedTableHtml = '<table class="notepad-md-table" data-untouched="yes"><tbody><tr><td>KeepMe</td></tr></tbody></table>'
  const initialDocAContent = [
    'Before keep and drop',
    '',
    '<table class="notepad-md-table"><tbody><tr><td>Cell1</td><td>Cell2</td></tr></tbody></table>',
    '',
    'After tail',
    '',
    untouchedTableHtml,
  ].join('\n')
  const initialDocBContent = '# Document B\n\nSafe content in tab B.'
  const initialPlainContent = 'Plain start end'

  const syntheticContents = new Map<string, string>([
    [docA, initialDocAContent],
    [docB, initialDocBContent],
    [plainDoc, initialPlainContent],
  ])

  configureTauriBindings({
    invoke: (async (command: string, args?: unknown) => {
      const record = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      if (command === 'documents_read_file') {
        const filePath = String(record.path ?? '')
        return new TextEncoder().encode(syntheticContents.get(filePath) ?? '')
      }
      if (command === 'files_stat') {
        const filePath = String(record.path ?? '')
        const content = syntheticContents.get(filePath)
        if (content === undefined) return { exists: false, isDirectory: false, size: 0, modifiedAt: 0 }
        return { exists: true, isDirectory: false, size: content.length, modifiedAt: 1_788_825_600_000 }
      }
      if (command === 'files_get_recent') return []
      if (command === 'documents_list_fonts') return []
      if (command === 'app_dialog_alert') return { success: true }
      return null
    }) as <T>(command: string, args?: unknown) => Promise<T>,
  })
  desktopApi.files.registerGrant({ path: docA, grantId: 'grant-a' })
  desktopApi.files.registerGrant({ path: docB, grantId: 'grant-b' })
  desktopApi.files.registerGrant({ path: plainDoc, grantId: 'grant-plain' })

  let clipboardReadTextImpl: () => Promise<string> = async () => ''
  let clipboardWriteTextImpl: (text: string) => Promise<void> = async () => {}

  Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true,
    value: {
      readText: () => clipboardReadTextImpl(),
      writeText: (text: string) => clipboardWriteTextImpl(text),
    },
  })

  const host = dom.window.document.getElementById('root')!
  const root = createRoot(host)

  async function flush(ms = 20) {
    await act(async () => {
      await new Promise((resolve) => dom.window.setTimeout(resolve, ms))
    })
  }

  async function renderEditor(filePath: string, showTabBar = true) {
    await act(async () => {
      root.render(createElement(TextEditor, {
        filePath,
        showTabBar,
        onReady: () => {},
        onDirty: () => {},
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })
    await flush(30)
  }

  async function switchToMarkdownView(mode: 'formatted' | 'syntax') {
    const trigger = dom.window.document.querySelector('[data-testid="notepad-status-view-mode"]') as HTMLButtonElement | null
    assert.ok(trigger, 'view mode trigger should exist')
    await act(async () => {
      trigger.dispatchEvent(new dom.window.PointerEvent('pointerdown', { bubbles: true, button: 0 }))
      trigger.click()
    })
    await flush(20)
    const items = Array.from(dom.window.document.querySelectorAll('[role="menuitemcheckbox"]')) as HTMLElement[]
    assert.equal(items.length, 2, 'should have formatted and syntax menu items')
    const targetItem = mode === 'formatted' ? items[0] : items[1]
    await act(async () => {
      targetItem.click()
    })
    await flush(25)
  }

  async function setDomSelection(range: Range) {
    await act(async () => {
      const sel = dom.window.getSelection()!
      sel.removeAllRanges()
      sel.addRange(range)
      dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'))
    })
  }

  function firstNonEmptyTextNode(el: Element | null): Text | null {
    if (!el) return null
    const walker = dom.window.document.createTreeWalker(el, dom.window.NodeFilter.SHOW_TEXT)
    let node: Node | null
    while ((node = walker.nextNode())) {
      if ((node.textContent ?? '').length > 0) return node as Text
    }
    return null
  }

  try {
    // --- A1 + A3 + A4 integration in <TextEditor /> formatted view ---
    await renderEditor(docA, true)
    await switchToMarkdownView('formatted')

    const preview = dom.window.document.querySelector('[data-testid="text-editor-formatted-view"]') as HTMLElement | null
    assert.ok(preview, 'formatted preview should be rendered')

    // A3: Single-cell in-place paste keeps untouched table byte-identical
    {
      const cell1 = preview.querySelector('table td')
      assert.ok(cell1?.firstChild, 'first table cell should exist')
      const cellRange = dom.window.document.createRange()
      cellRange.setStart(cell1.firstChild, 0)
      cellRange.setEnd(cell1.firstChild, 'Cell1'.length)
      await setDomSelection(cellRange)
      await flush(10)

      clipboardReadTextImpl = async () => 'CELL_REPLACED'
      await act(async () => {
        invokeOfficeAction('paste', { source: 'menu' })
      })
      await flush(25)

      const synced = documentBridge.getState().plainText
      assert.ok(synced.includes('<td>CELL_REPLACED</td>'), `A3 cell should update in-place, got: ${synced}`)
      assert.ok(synced.includes(untouchedTableHtml), 'A3 untouched table must remain byte-identical')
      console.log('PASS  A3 integration: single-cell paste keeps untouched tables byte-identical')
    }

    // A1: Cross-region body -> table paste in <TextEditor />
    {
      const body0Text = firstNonEmptyTextNode(preview.querySelector('[data-notepad-markdown-region="0"] p'))
      const cell1Text = firstNonEmptyTextNode(preview.querySelector('table td'))
      assert.ok(body0Text && cell1Text, 'body0 and cell1 should exist')

      const crossRange = dom.window.document.createRange()
      crossRange.setStart(body0Text, 'Before keep '.length)
      crossRange.setEnd(cell1Text, 4)
      await setDomSelection(crossRange)
      await flush(10)

      clipboardReadTextImpl = async () => 'PASTED'
      await act(async () => {
        invokeOfficeAction('paste', { source: 'menu' })
      })
      await flush(25)

      const synced = documentBridge.getState().plainText
      assert.ok(!synced.startsWith('PASTEDBefore'), `A1 must not paste at offset 0, got: ${synced}`)
      assert.ok(synced.startsWith('Before keep PASTED'), `A1 should insert in place, got: ${synced}`)
      assert.ok(!synced.includes('and drop'), 'A1 selected body text should be removed')
      assert.ok(!synced.includes('CELL_REPLACED'), 'A1 selected table should be removed')
      assert.ok(synced.includes(untouchedTableHtml), 'A1 untouched table must remain byte-identical')
      console.log('PASS  A1 integration: cross-region body-to-table paste replaces range in-place')
    }

    // A4: Detached selection must NOT silently write to offset 0
    {
      const beforeText = documentBridge.getState().plainText
      const outside = dom.window.document.createElement('div')
      outside.textContent = 'Outside'
      dom.window.document.body.appendChild(outside)
      const outsideRange = dom.window.document.createRange()
      outsideRange.setStart(outside.firstChild!, 0)
      outsideRange.setEnd(outside.firstChild!, 3)
      await setDomSelection(outsideRange)
      await flush(10)

      clipboardReadTextImpl = async () => 'SHOULD_NOT_WRITE'
      await act(async () => {
        invokeOfficeAction('paste', { source: 'menu' })
      })
      await flush(25)

      const afterText = documentBridge.getState().plainText
      assert.equal(afterText, beforeText, 'A4 detached selection must leave document untouched')
      outside.remove()
      console.log('PASS  A4 integration: detached selection aborts without writing to offset 0')
    }

    // --- B1 + B2 integration: Plain-text paste escaping vs syntax/plain modes ---
    {
      const payload = '**bold** [link](/docs/example)\n# title'

      // B1: Formatted Markdown view + plainTextOnly: true -> escaped literal rendering
      const body0P = preview.querySelector('[data-notepad-markdown-region="0"] p')
      assert.ok(body0P?.firstChild, 'body0 paragraph should exist')
      const caretRange = dom.window.document.createRange()
      caretRange.setStart(body0P.firstChild, body0P.firstChild.textContent?.length ?? 0)
      caretRange.collapse(true)
      await setDomSelection(caretRange)
      await flush(10)

      clipboardReadTextImpl = async () => payload
      await act(async () => {
        invokeOfficeAction('pasteTextOnly', { source: 'keyboard' })
      })
      await flush(25)

      const formattedSynced = documentBridge.getState().plainText
      const reRendered = dom.window.document.createElement('div')
      reRendered.innerHTML = renderNotepadMarkdown(formattedSynced)
      assert.equal(reRendered.querySelector('strong'), null, 'B1 formatted plain-text paste must not produce <strong>')
      assert.equal(reRendered.querySelector('a'), null, 'B1 formatted plain-text paste must not produce <a>')
      assert.equal(reRendered.querySelector('h1'), null, 'B1 formatted plain-text paste must not produce <h1>')
      assert.ok((reRendered.textContent ?? '').includes('**bold**'), 'B1 literal **bold** preserved')
      assert.ok((reRendered.textContent ?? '').includes('[link](/docs/example)'), 'B1 literal link preserved')
      assert.ok((reRendered.textContent ?? '').includes('# title'), 'B1 literal # title preserved')
      console.log('PASS  B1 integration: formatted Markdown plainTextOnly paste preserves literal text')

      // B2a: Syntax view -> raw unescaped insert
      await switchToMarkdownView('syntax')
      const textarea = dom.window.document.querySelector('[data-testid="text-editor-input"]') as HTMLTextAreaElement | null
      assert.ok(textarea, 'syntax textarea should exist')
      await act(async () => {
        textarea.focus()
        textarea.setSelectionRange(0, 0)
        textarea.dispatchEvent(new dom.window.Event('select', { bubbles: true }))
      })
      await flush(10)

      clipboardReadTextImpl = async () => payload
      await act(async () => {
        invokeOfficeAction('pasteTextOnly', { source: 'keyboard' })
      })
      await flush(25)

      const syntaxSynced = documentBridge.getState().plainText
      assert.ok(syntaxSynced.startsWith(payload), `B2 syntax view must insert raw unescaped text, got: ${syntaxSynced.slice(0, 60)}`)
      console.log('PASS  B2a integration: syntax view inserts raw unescaped text')

      // B2b: Plain-text document -> raw unescaped insert
      await renderEditor(plainDoc, false)
      const plainTextarea = dom.window.document.querySelector('[data-testid="text-editor-input"]') as HTMLTextAreaElement | null
      assert.ok(plainTextarea, 'plain textarea should exist')
      await act(async () => {
        plainTextarea.focus()
        plainTextarea.setSelectionRange(0, 0)
        plainTextarea.dispatchEvent(new dom.window.Event('select', { bubbles: true }))
      })
      await flush(10)

      clipboardReadTextImpl = async () => payload
      await act(async () => {
        invokeOfficeAction('pasteTextOnly', { source: 'keyboard' })
      })
      await flush(25)

      const plainSynced = documentBridge.getState().plainText
      assert.ok(plainSynced.startsWith(payload), `B2 plain document must insert raw unescaped text, got: ${plainSynced.slice(0, 60)}`)
      console.log('PASS  B2b integration: plain-text document inserts raw unescaped text')
    }

    // --- C1 + C2 integration: Async clipboard tab-switch / reload session guard ---
    {
      // Open docA then docB in tabbed mode so both tabs exist
      await renderEditor(docA, true)
      await renderEditor(docB, true)
      // Switch back to docA
      await renderEditor(docA, true)

      const taA = dom.window.document.querySelector('[data-testid="text-editor-input"]') as HTMLTextAreaElement | null
      assert.ok(taA, 'docA textarea should exist')
      await act(async () => {
        taA.focus()
        taA.setSelectionRange(0, 6)
        taA.dispatchEvent(new dom.window.Event('select', { bubbles: true }))
      })
      await flush(10)

      // C1a: cutSelection pending -> switch to docB -> resolve writeText -> docB must remain intact
      const cutDeferred = createDeferred<void>()
      clipboardWriteTextImpl = () => cutDeferred.promise
      await act(async () => {
        invokeOfficeAction('cut', { source: 'menu' })
      })
      await flush(10)

      // Switch to docB while cut is in flight
      await renderEditor(docB, true)
      const taB = dom.window.document.querySelector('[data-testid="text-editor-input"]') as HTMLTextAreaElement | null
      assert.ok(taB, 'docB textarea should exist')
      await act(async () => {
        taB.focus()
        taB.setSelectionRange(2, 10)
        taB.dispatchEvent(new dom.window.Event('select', { bubbles: true }))
      })
      await flush(10)

      // Resolve cut from docA -> must NOT delete docB's selection!
      await act(async () => {
        cutDeferred.resolve()
      })
      await flush(25)

      assert.equal(documentBridge.getState().plainText, initialDocBContent, 'C1a docB content must not be polluted by stale cut')
      assert.equal(taB.selectionStart, 2, 'C1a docB selectionStart unchanged')
      assert.equal(taB.selectionEnd, 10, 'C1a docB selectionEnd unchanged')
      assert.equal(dom.window.document.querySelector('[data-testid="text-clipboard-error"]'), null, 'C1a no spurious clipboard error')

      // C1b: paste pending -> switch to docA -> resolve readText -> docA must remain intact
      const pasteDeferred = createDeferred<string>()
      clipboardReadTextImpl = () => pasteDeferred.promise
      await act(async () => {
        invokeOfficeAction('paste', { source: 'menu' })
      })
      await flush(10)

      // Switch to docA while paste is in flight
      await renderEditor(docA, true)
      const docABeforeResolve = documentBridge.getState().plainText

      await act(async () => {
        pasteDeferred.resolve('STALE_PASTE_PAYLOAD')
      })
      await flush(25)

      assert.equal(documentBridge.getState().plainText, docABeforeResolve, 'C1b docA must not receive stale paste from docB')
      assert.equal(dom.window.document.querySelector('[data-testid="text-clipboard-error"]'), null, 'C1b no spurious clipboard error')

      // C1c: paste pending -> switch to docB -> REJECT readText -> docB must NOT show stale clipboard error
      const rejectDeferred = createDeferred<string>()
      clipboardReadTextImpl = () => rejectDeferred.promise
      await act(async () => {
        invokeOfficeAction('paste', { source: 'menu' })
      })
      await flush(10)

      await renderEditor(docB, true)
      await act(async () => {
        rejectDeferred.reject(new Error('Permission denied'))
      })
      await flush(25)

      assert.equal(dom.window.document.querySelector('[data-testid="text-clipboard-error"]'), null, 'C1c stale rejection must not set clipboardIssue on new tab')
      console.log('PASS  C1 integration: async cut/paste abort cleanly on tab switch (resolve & reject)')

      // C2: Same document without switch -> cut/paste work and genuine error displays clipboardIssue
      const taBSame = dom.window.document.querySelector('[data-testid="text-editor-input"]') as HTMLTextAreaElement | null
      assert.ok(taBSame, 'docB textarea should exist')
      await act(async () => {
        taBSame.focus()
        taBSame.setSelectionRange(0, 0)
        taBSame.dispatchEvent(new dom.window.Event('select', { bubbles: true }))
      })
      await flush(10)

      clipboardReadTextImpl = async () => 'FRESH_'
      await act(async () => {
        invokeOfficeAction('paste', { source: 'menu' })
      })
      await flush(25)
      assert.ok(documentBridge.getState().plainText.startsWith('FRESH_'), 'C2 same-tab paste should succeed')

      clipboardReadTextImpl = async () => { throw new Error('Clipboard denied') }
      await act(async () => {
        invokeOfficeAction('paste', { source: 'menu' })
      })
      await flush(25)
      assert.ok(
        dom.window.document.querySelector('[data-testid="text-clipboard-error"]'),
        'C2 same-tab clipboard error must still display clipboardIssue banner',
      )
      console.log('PASS  C2 integration: same-tab paste succeeds and preserves error banner on failure')
    }
  } finally {
    await act(async () => {
      root.unmount()
    })
  }

  console.log('\nALL FORMATTED PASTE MAPPING, ESCAPING & ASYNC GUARD TESTS PASSED!')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
