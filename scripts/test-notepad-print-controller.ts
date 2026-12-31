import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import {
  buildNotepadPageRuleCss,
  createNotepadPrintController,
  createNotepadPrintElement,
  type NotepadPrintSnapshotData,
} from '../src/lightweight-office/editors/text-editor/notepad-print-controller'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeSnapshot(overrides: Partial<NotepadPrintSnapshotData> = {}): NotepadPrintSnapshotData {
  return {
    text: 'Line 1\nLine 2\nLine 3',
    lineEnding: 'lf',
    displayName: 'report.txt',
    pageSetup: {
      size: 'A4',
      orientation: 'portrait',
      margins: { top: 20, right: 15, bottom: 25, left: 10 },
      header: '&f',
      footer: 'Page &p',
    },
    ...overrides,
  }
}

function installFakeMatchMedia(win: Window, initialMatches = false) {
  let matches = initialMatches
  const listeners = new Set<(event: MediaQueryListEvent) => void>()

  const mediaQuery = {
    media: 'print',
    get matches() {
      return matches
    },
    addEventListener(type: string, listener: (event: MediaQueryListEvent) => void) {
      if (type === 'change') listeners.add(listener)
    },
    removeEventListener(type: string, listener: (event: MediaQueryListEvent) => void) {
      if (type === 'change') listeners.delete(listener)
    },
  }

  Object.assign(win, {
    matchMedia: (query: string) => {
      if (query === 'print') return mediaQuery
      return {
        media: query,
        matches: false,
        addEventListener() {},
        removeEventListener() {},
      }
    },
  })

  return {
    setMatches(next: boolean) {
      matches = next
      const event = { matches: next, media: 'print' } as MediaQueryListEvent
      for (const listener of [...listeners]) {
        listener(event)
      }
    },
    listenerCount() {
      return listeners.size
    },
  }
}

async function main() {
  // 1. Semantic table DOM structure, header/footer template expansion, line endings, and XSS safety.
  {
    const dom = new JSDOM('<!doctype html><html><body></body></html>')
    try {
      const xss = '<script>window.__pwned=1</script><img src=x onerror=alert(1)>'
      const snapshot = makeSnapshot({
        text: `first\n${xss}`,
        lineEnding: 'crlf',
        displayName: '<b>notes & "1"</b>',
        pageSetup: {
          size: 'Letter',
          orientation: 'landscape',
          margins: { top: 12, right: 14, bottom: 16, left: 18 },
          header: '&f',
          footer: 'Footer && &f',
        },
      })

      const element = createNotepadPrintElement(snapshot, dom.window.document)
      assert.equal(element.className, 'notepad-print-root')
      assert.equal(element.getAttribute('data-notepad-print-container'), 'true')
      assert.equal(element.querySelectorAll('script').length, 0)
      assert.equal(element.querySelectorAll('img').length, 0)
      assert.equal(element.querySelector('table.notepad-print-table')?.tagName, 'TABLE')
      assert.equal(element.querySelector('thead th.notepad-print-header')?.textContent, '<b>notes & "1"</b>')
      assert.equal(element.querySelector('tbody pre.notepad-print-document')?.textContent, `first\r\n${xss}`)
      assert.equal(element.querySelector('tfoot td.notepad-print-footer')?.textContent, 'Footer & <b>notes & "1"</b>')

      assert.equal(
        buildNotepadPageRuleCss(snapshot.pageSetup),
        '@page { size: Letter landscape; margin: 12mm 14mm 16mm 18mm; }',
      )

      // Empty header and footer omit thead / tfoot completely.
      const minimalElement = createNotepadPrintElement(
        makeSnapshot({
          pageSetup: {
            size: 'A4',
            orientation: 'portrait',
            margins: { top: 20, right: 20, bottom: 20, left: 20 },
            header: '   ',
            footer: '',
          },
        }),
        dom.window.document,
      )
      assert.equal(minimalElement.querySelector('thead'), null)
      assert.equal(minimalElement.querySelector('tfoot'), null)
      assert.equal(minimalElement.querySelector('tbody pre.notepad-print-document')?.textContent, 'Line 1\nLine 2\nLine 3')
    } finally {
      dom.window.close()
    }
  }

  // 2. Controller lifecycle: prepareForPrint, beforeprint, afterprint, matchMedia('print'),
  //    triggerPrint fallback timer, deduplication, and dispose.
  {
    const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root">app</div></body></html>')
    const prior = ['window', 'document', 'HTMLElement', 'Event'].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(globalThis, k),
    ] as const)

    let printCalls = 0
    const rafCallbacks: Array<() => void> = []
    let nextRafId = 1

    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Event: dom.window.Event,
    })
    Object.assign(dom.window, {
      print: () => {
        printCalls += 1
      },
      requestAnimationFrame: (cb: () => void) => {
        rafCallbacks.push(cb)
        return nextRafId++
      },
      cancelAnimationFrame: () => {},
    })

    const media = installFakeMatchMedia(dom.window as unknown as Window, false)
    let snapshot = makeSnapshot({ text: 'Initial content' })

    const controller = createNotepadPrintController({
      getSnapshot: () => snapshot,
      fallbackRestoreMs: 25,
    })

    try {
      // Idle state: no print container or @page rule mounted.
      assert.equal(dom.window.document.querySelector('[data-notepad-print-container="true"]'), null)
      assert.equal(dom.window.document.querySelector('style[data-notepad-print-page-rules="true"]'), null)

      // beforeprint mounts container and @page rule; afterprint removes both.
      dom.window.dispatchEvent(new dom.window.Event('beforeprint'))
      assert.equal(
        dom.window.document.querySelector('pre.notepad-print-document')?.textContent,
        'Initial content',
      )
      assert.equal(
        dom.window.document.querySelector('style[data-notepad-print-page-rules="true"]')?.textContent,
        '@page { size: A4 portrait; margin: 20mm 15mm 25mm 10mm; }',
      )

      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(dom.window.document.querySelector('[data-notepad-print-container="true"]'), null)
      assert.equal(dom.window.document.querySelector('style[data-notepad-print-page-rules="true"]'), null)

      // matchMedia('print') enter mounts without beforeprint; exit removes.
      snapshot = makeSnapshot({ text: 'Media query content' })
      media.setMatches(true)
      assert.equal(
        dom.window.document.querySelector('pre.notepad-print-document')?.textContent,
        'Media query content',
      )
      media.setMatches(false)
      assert.equal(dom.window.document.querySelector('[data-notepad-print-container="true"]'), null)
      assert.equal(dom.window.document.querySelector('style[data-notepad-print-page-rules="true"]'), null)

      // Repeated prepareForPrint never leaves duplicate containers or style tags.
      controller.prepareForPrint()
      controller.prepareForPrint()
      assert.equal(dom.window.document.querySelectorAll('[data-notepad-print-container="true"]').length, 1)
      assert.equal(dom.window.document.querySelectorAll('style[data-notepad-print-page-rules="true"]').length, 1)
      controller.restoreAfterPrint()

      // triggerPrint prepares synchronously before rAF, calls window.print() in rAF,
      // and fallback timer cleans up if afterprint never fires.
      snapshot = makeSnapshot({ text: 'Triggered print content' })
      controller.triggerPrint()
      assert.equal(
        dom.window.document.querySelector('pre.notepad-print-document')?.textContent,
        'Triggered print content',
      )
      assert.equal(rafCallbacks.length, 1)
      rafCallbacks.shift()?.()
      assert.equal(printCalls, 1)

      await new Promise((resolve) => setTimeout(resolve, 60))
      assert.equal(
        dom.window.document.querySelector('[data-notepad-print-container="true"]'),
        null,
        'fallback timer must remove print container when afterprint never fires',
      )
      assert.equal(
        dom.window.document.querySelector('style[data-notepad-print-page-rules="true"]'),
        null,
        'fallback timer must remove @page style when afterprint never fires',
      )

      // Fallback timer must NOT clean up while print media is still active.
      media.setMatches(true)
      controller.triggerPrint()
      rafCallbacks.shift()?.()
      await new Promise((resolve) => setTimeout(resolve, 60))
      assert.ok(
        dom.window.document.querySelector('[data-notepad-print-container="true"]'),
        'fallback timer must preserve print container while matchMedia("print") is active',
      )
      media.setMatches(false)
      assert.equal(dom.window.document.querySelector('[data-notepad-print-container="true"]'), null)

      // dispose removes listeners and cleans up any mounted nodes.
      controller.prepareForPrint()
      assert.ok(dom.window.document.querySelector('[data-notepad-print-container="true"]'))
      controller.dispose()
      assert.equal(dom.window.document.querySelector('[data-notepad-print-container="true"]'), null)
      assert.equal(dom.window.document.querySelector('style[data-notepad-print-page-rules="true"]'), null)
      assert.equal(media.listenerCount(), 0)

      // Events after dispose are ignored.
      dom.window.dispatchEvent(new dom.window.Event('beforeprint'))
      assert.equal(dom.window.document.querySelector('[data-notepad-print-container="true"]'), null)
    } finally {
      controller.dispose()
      for (const [k, desc] of prior) {
        if (desc) Object.defineProperty(globalThis, k, desc)
        else delete (globalThis as Record<string, unknown>)[k]
      }
      dom.window.close()
    }
  }

  // 2b. Async WebView window.print() keeps print DOM and @page style alive past 2000ms,
  //     ignores early focus jitter, cleans up both immediately on afterprint, and restores on post-grace focus/visibility.
  {
    const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root">app</div></body></html>')
    const prior = ['window', 'document', 'HTMLElement', 'Event'].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(globalThis, k),
    ] as const)
    let printCalls = 0
    const rafCallbacks: Array<() => void> = []
    let nextRafId = 1
    let visibilityState: DocumentVisibilityState = 'hidden'

    Object.defineProperty(dom.window.document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    })

    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Event: dom.window.Event,
    })
    Object.assign(dom.window, {
      print: () => {
        printCalls += 1
      },
      requestAnimationFrame: (cb: () => void) => {
        rafCallbacks.push(cb)
        return nextRafId++
      },
      cancelAnimationFrame: () => {},
    })

    const media = installFakeMatchMedia(dom.window as unknown as Window, false)
    const snapshot = makeSnapshot({ text: 'Async notepad print content' })

    const defaultController = createNotepadPrintController({
      getSnapshot: () => snapshot,
    })
    const focusController = createNotepadPrintController({
      getSnapshot: () => snapshot,
      focusGraceMs: 40,
    })

    try {
      defaultController.triggerPrint()
      rafCallbacks.shift()?.()
      assert.equal(printCalls, 1)

      await new Promise((resolve) => setTimeout(resolve, 100))
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.ok(
        dom.window.document.querySelector('[data-notepad-print-container="true"]'),
        'early focus event within grace window must not remove print container',
      )
      assert.ok(
        dom.window.document.querySelector('style[data-notepad-print-page-rules="true"]'),
        'early focus event within grace window must not remove @page style',
      )

      await new Promise((resolve) => setTimeout(resolve, 1950))
      assert.ok(
        dom.window.document.querySelector('[data-notepad-print-container="true"]'),
        'async window.print() must preserve print container after 2000ms',
      )
      assert.ok(
        dom.window.document.querySelector('style[data-notepad-print-page-rules="true"]'),
        'async window.print() must preserve @page style after 2000ms',
      )

      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(
        dom.window.document.querySelector('[data-notepad-print-container="true"]'),
        null,
        'afterprint must immediately remove print container',
      )
      assert.equal(
        dom.window.document.querySelector('style[data-notepad-print-page-rules="true"]'),
        null,
        'afterprint must immediately remove @page style',
      )
      defaultController.dispose()

      focusController.triggerPrint()
      rafCallbacks.shift()?.()
      assert.equal(printCalls, 2)
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.ok(dom.window.document.querySelector('[data-notepad-print-container="true"]'))
      assert.ok(dom.window.document.querySelector('style[data-notepad-print-page-rules="true"]'))

      await new Promise((resolve) => setTimeout(resolve, 70))
      visibilityState = 'hidden'
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      assert.ok(
        dom.window.document.querySelector('[data-notepad-print-container="true"]'),
        'hidden visibilitychange must not remove print container',
      )
      assert.ok(
        dom.window.document.querySelector('style[data-notepad-print-page-rules="true"]'),
        'hidden visibilitychange must not remove @page style',
      )

      media.setMatches(true)
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.ok(
        dom.window.document.querySelector('[data-notepad-print-container="true"]'),
        'focus while matchMedia("print") is active must preserve print container',
      )

      media.setMatches(false)
      assert.equal(dom.window.document.querySelector('[data-notepad-print-container="true"]'), null)
      assert.equal(dom.window.document.querySelector('style[data-notepad-print-page-rules="true"]'), null)

      focusController.triggerPrint()
      rafCallbacks.shift()?.()
      await new Promise((resolve) => setTimeout(resolve, 70))
      visibilityState = 'visible'
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      assert.equal(
        dom.window.document.querySelector('[data-notepad-print-container="true"]'),
        null,
        'visible visibilitychange after grace period must remove print container',
      )
      assert.equal(
        dom.window.document.querySelector('style[data-notepad-print-page-rules="true"]'),
        null,
        'visible visibilitychange after grace period must remove @page style together with container',
      )
    } finally {
      defaultController.dispose()
      focusController.dispose()
      for (const [k, desc] of prior) {
        if (desc) {
          Object.defineProperty(globalThis, k, desc)
        } else {
          delete (globalThis as Record<string, unknown>)[k]
        }
      }
      dom.window.close()
    }
  }

  // 3. Initial printMediaQuery.matches === true mounts immediately on creation.
  {
    const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root">app</div></body></html>')
    const prior = ['window', 'document'].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(globalThis, k),
    ] as const)
    Object.assign(globalThis, { window: dom.window, document: dom.window.document })
    installFakeMatchMedia(dom.window as unknown as Window, true)

    const controller = createNotepadPrintController({
      getSnapshot: () => makeSnapshot({ text: 'Already in print media' }),
    })

    try {
      assert.equal(
        dom.window.document.querySelector('pre.notepad-print-document')?.textContent,
        'Already in print media',
      )
    } finally {
      controller.dispose()
      for (const [k, desc] of prior) {
        if (desc) Object.defineProperty(globalThis, k, desc)
        else delete (globalThis as Record<string, unknown>)[k]
      }
      dom.window.close()
    }
  }

  // 4. Structural guards: TextEditor.tsx wiring, lazy notepad-print.css loading, & isolated static print layout.
  {
    const docEditorSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/LightweightDocumentEditor.tsx'),
      'utf8',
    )
    const textEditorSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/editors/TextEditor.tsx'),
      'utf8',
    )
    const indexCss = fs.readFileSync(path.join(root, 'src/index.css'), 'utf8')
    const notepadPrintCss = fs.readFileSync(
      path.join(root, 'src/lightweight-office/notepad-print.css'),
      'utf8',
    )
    const excelPrintCss = fs.readFileSync(
      path.join(root, 'src/lightweight-office/excel-print.css'),
      'utf8',
    )

    assert.match(
      docEditorSrc,
      /await\s+import\(['"]\.\/notepad-print\.css['"]\)/,
      'LightweightDocumentEditor must lazy-load ./notepad-print.css with TextEditor',
    )
    assert.match(textEditorSrc, /createNotepadPrintController/, 'TextEditor must use createNotepadPrintController')
    assert.match(textEditorSrc, /printControllerRef\.current\?\.triggerPrint\(\)/, 'printDocument must delegate to controller.triggerPrint()')
    assert.ok(!textEditorSrc.includes('NotepadPrintSnapshot'), 'TextEditor must not retain obsolete NotepadPrintSnapshot')
    assert.ok(!textEditorSrc.includes('@page {'), 'TextEditor must not render static @page style in JSX')

    assert.ok(indexCss.includes('@media print'), 'src/index.css must retain shared @media print baseline')
    const mediaPrintStart = notepadPrintCss.indexOf('@media print')
    assert.ok(mediaPrintStart >= 0, 'notepad-print.css must contain @media print')
    const beforePrint = notepadPrintCss.slice(0, mediaPrintStart)
    assert.ok(beforePrint.includes('.notepad-print-root'), 'notepad-print.css must hide .notepad-print-root outside @media print')
    assert.ok(beforePrint.includes('.notepad-print-document'), 'notepad-print.css must hide .notepad-print-document outside @media print')
    const mediaPrintBlock = notepadPrintCss.slice(mediaPrintStart)

    assert.ok(mediaPrintBlock.includes('html:has(.notepad-print-root)'), 'must reset html height/overflow when .notepad-print-root is mounted')
    assert.ok(mediaPrintBlock.includes('body:has(.notepad-print-root)'), 'must reset body height/overflow when .notepad-print-root is mounted')
    assert.match(
      mediaPrintBlock,
      /body:has\(\.notepad-print-root\)\s+#root\s*\{[\s\S]*?display:\s*none\s*!important/,
      'must hide #root when .notepad-print-root is mounted',
    )
    assert.match(
      mediaPrintBlock,
      /\.notepad-print-root\s*\{[\s\S]*?position:\s*static\s*!important/,
      '.notepad-print-root must use position: static !important',
    )
    assert.match(
      mediaPrintBlock,
      /\.notepad-print-document\s*\{[\s\S]*?position:\s*static\s*!important/,
      '.notepad-print-document must use position: static !important',
    )
    assert.ok(excelPrintCss.includes('.excel-print-document'), 'must preserve .excel-print-document print rules in excel-print.css')
  }

  console.log('notepad print controller & static flow layout: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
