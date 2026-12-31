import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import {
  buildCodePrintModel,
  createCodePrintController,
  createCodePrintElement,
  formatCodeTruncationNotice,
} from '../src/lightweight-office/code-print'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function main() {
  // 1. Multi-line code rendering with line numbers, indentation, blank lines, and CRLF normalization.
  {
    const source = 'function greet(name: string) {\r\n  // indented comment\r\n\r\n  return `Hello, ${name}!`\r\n}'
    const dom = new JSDOM('<!doctype html><html><body></body></html>')
    try {
      const { element, model } = createCodePrintElement(source, 'greet.ts', dom.window.document)
      assert.equal(model.title, 'greet.ts')
      assert.equal(model.includeTitle, true)
      assert.equal(model.showLineNumbers, true)
      assert.equal(model.isEmpty, false)
      assert.equal(model.truncated, false)
      assert.equal(model.totalLines, 5)
      assert.equal(model.renderedLines, 5)

      assert.equal(element.className, 'code-print-document')
      assert.equal(element.getAttribute('data-code-print-container'), 'true')
      assert.equal(element.getAttribute('aria-hidden'), 'true')
      assert.equal(element.querySelector('.code-print-title')?.textContent, 'greet.ts')

      const rows = Array.from(element.querySelectorAll('tr.code-print-line'))
      assert.equal(rows.length, 5)
      assert.deepEqual(
        rows.map((row) => row.querySelector('.code-print-line-number')?.textContent),
        ['1', '2', '3', '4', '5'],
      )
      assert.deepEqual(
        rows.map((row) => row.querySelector('.code-print-line-code')?.textContent),
        [
          'function greet(name: string) {',
          '  // indented comment',
          '',
          '  return `Hello, ${name}!`',
          '}',
        ],
      )
      assert.equal(element.querySelector('.code-print-truncation-notice'), null)
    } finally {
      dom.window.close()
    }
  }

  // 2. Special HTML/XSS characters are rendered strictly as plain text via DOM textContent.
  {
    const xssPayload = '<script>window.__pwned=1</script><img src=x onerror=alert(1)> & "\'<>'
    const dom = new JSDOM('<!doctype html><html><body></body></html>')
    try {
      const { element } = createCodePrintElement(xssPayload, '<b>evil & "file".tsx</b>', dom.window.document)
      assert.equal(element.querySelectorAll('script').length, 0)
      assert.equal(element.querySelectorAll('img').length, 0)
      assert.equal(element.querySelector('.code-print-title')?.textContent, '<b>evil & "file".tsx</b>')
      assert.equal(element.querySelector('.code-print-line-code')?.textContent, xssPayload)
    } finally {
      dom.window.close()
    }
  }

  // 3. Large file truncation by maxLines and by maxChars with notice.
  {
    const manyLines = Array.from({ length: 12 }, (_, idx) => `const line${idx + 1} = ${idx + 1}`).join('\n')
    const lineModel = buildCodePrintModel(manyLines, 'large.ts', { maxLines: 5 })
    assert.equal(lineModel.totalLines, 12)
    assert.equal(lineModel.renderedLines, 5)
    assert.equal(lineModel.truncated, true)
    assert.equal(lineModel.truncationReason, 'lines')
    assert.ok(formatCodeTruncationNotice(lineModel).includes('showing 5 of 12 lines'))

    const dom = new JSDOM('<!doctype html><html><body></body></html>')
    try {
      const { element } = createCodePrintElement(manyLines, 'large.ts', dom.window.document, { maxLines: 5 })
      assert.equal(element.querySelectorAll('tr.code-print-line').length, 5)
      const notice = element.querySelector('.code-print-truncation-notice')
      assert.ok(notice, 'truncated output must include .code-print-truncation-notice')
      assert.ok(notice.textContent?.includes('showing 5 of 12 lines'))

      const longLine = 'a'.repeat(100) + '\n' + 'b'.repeat(100)
      const { element: charElement, model: charModel } = createCodePrintElement(
        longLine,
        'minified.js',
        dom.window.document,
        { maxChars: 60 },
      )
      assert.equal(charModel.truncated, true)
      assert.equal(charModel.truncationReason, 'chars')
      assert.equal(charModel.renderedChars, 60)
      assert.equal(charElement.querySelector('.code-print-line-code')?.textContent?.length, 60)
      assert.ok(charElement.querySelector('.code-print-truncation-notice')?.textContent?.includes('limit 60 characters'))
    } finally {
      dom.window.close()
    }
  }

  // 4. Empty file handling renders safe empty notice without throwing.
  {
    const dom = new JSDOM('<!doctype html><html><body></body></html>')
    try {
      const { element, model } = createCodePrintElement('', 'empty.py', dom.window.document)
      assert.equal(model.isEmpty, true)
      assert.equal(model.totalLines, 0)
      assert.equal(model.renderedLines, 0)
      assert.equal(model.truncated, false)
      assert.equal(element.querySelector('.code-print-table'), null)
      assert.ok(element.querySelector('.code-print-empty')?.textContent)
    } finally {
      dom.window.close()
    }
  }

  // 5. Controller lifecycle: null/throwing content, beforeprint, afterprint, matchMedia, triggerPrint fallback, dispose.
  {
    const dom = new JSDOM('<!doctype html><html><body><div id="root">app</div></body></html>')
    let printCalls = 0
    const rafCallbacks: Array<() => void> = []
    let nextRafId = 1
    let printMediaMatches = false
    const mediaListeners = new Set<(event: MediaQueryListEvent) => void>()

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
      matchMedia: (query: string) => ({
        matches: query === 'print' ? printMediaMatches : false,
        media: query,
        addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
          if (query === 'print') mediaListeners.add(cb)
        },
        removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
          if (query === 'print') mediaListeners.delete(cb)
        },
      }),
    })

    let currentContent: string | null = null
    let shouldThrow = false
    const controller = createCodePrintController({
      getContent: () => {
        if (shouldThrow) throw new Error('model disposed')
        return currentContent
      },
      getTitle: () => 'sample.ts',
      fallbackRestoreMs: 25,
    })

    try {
      // Null content (loading/error state) safely returns false without mounting.
      assert.equal(controller.prepareForPrint(), false)
      assert.equal(dom.window.document.querySelector('.code-print-document'), null)

      // Throwing getter safely returns false without throwing.
      shouldThrow = true
      assert.equal(controller.prepareForPrint(), false)
      assert.equal(dom.window.document.querySelector('.code-print-document'), null)
      shouldThrow = false

      // Valid content: beforeprint mounts .code-print-document, afterprint removes it.
      currentContent = 'const a = 1\nconst b = 2'
      dom.window.dispatchEvent(new dom.window.Event('beforeprint'))
      const mounted = dom.window.document.querySelector('.code-print-document')
      assert.ok(mounted, 'beforeprint must mount .code-print-document')
      assert.equal(mounted.querySelectorAll('tr.code-print-line').length, 2)

      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(
        dom.window.document.querySelector('.code-print-document'),
        null,
        'afterprint must remove temporary .code-print-document',
      )

      // matchMedia('print') change mounts on enter and cleans up on exit.
      printMediaMatches = true
      for (const listener of mediaListeners) {
        listener({ matches: true } as MediaQueryListEvent)
      }
      assert.ok(dom.window.document.querySelector('.code-print-document'))

      printMediaMatches = false
      for (const listener of mediaListeners) {
        listener({ matches: false } as MediaQueryListEvent)
      }
      assert.equal(dom.window.document.querySelector('.code-print-document'), null)

      // triggerPrint mounts container, calls window.print() in RAF, and fallback timer cleans up.
      controller.triggerPrint()
      assert.ok(dom.window.document.querySelector('.code-print-document'))
      assert.equal(rafCallbacks.length, 1)
      rafCallbacks.shift()?.()
      assert.equal(printCalls, 1)

      await new Promise((resolve) => setTimeout(resolve, 60))
      assert.equal(
        dom.window.document.querySelector('.code-print-document'),
        null,
        'fallback timer must clean up .code-print-document when afterprint does not fire',
      )

      // After dispose(), listeners are detached and prepareForPrint returns false.
      controller.dispose()
      dom.window.dispatchEvent(new dom.window.Event('beforeprint'))
      assert.equal(dom.window.document.querySelector('.code-print-document'), null)
      assert.equal(controller.prepareForPrint(), false)
    } finally {
      controller.dispose()
      dom.window.close()
    }
  }

  // 5b. Async WebView window.print() keeps .code-print-document alive past 2000ms, ignores early focus jitter,
  //     cleans up immediately on afterprint, and restores on post-grace focus/visibility return.
  {
    const dom = new JSDOM('<!doctype html><html><body><div id="root">app</div></body></html>')
    const prior = ['window', 'document', 'HTMLElement', 'Event'].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(globalThis, k),
    ] as const)
    let printCalls = 0
    const rafCallbacks: Array<() => void> = []
    let nextRafId = 1
    let printMediaMatches = false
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
      matchMedia: (query: string) => ({
        matches: query === 'print' ? printMediaMatches : false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    })

    const defaultController = createCodePrintController({
      getContent: () => 'export const answer = 42\n',
      getTitle: () => 'async-print.ts',
    })
    const focusController = createCodePrintController({
      getContent: () => 'export const answer = 42\n',
      getTitle: () => 'async-print.ts',
      focusGraceMs: 40,
    })

    try {
      defaultController.triggerPrint()
      rafCallbacks.shift()?.()
      assert.equal(printCalls, 1)

      await new Promise((resolve) => setTimeout(resolve, 100))
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.ok(
        dom.window.document.querySelector('.code-print-document'),
        'early focus event within grace window must not remove .code-print-document',
      )

      await new Promise((resolve) => setTimeout(resolve, 1950))
      assert.ok(
        dom.window.document.querySelector('.code-print-document'),
        'async window.print() must preserve .code-print-document after 2000ms',
      )

      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(
        dom.window.document.querySelector('.code-print-document'),
        null,
        'afterprint must immediately remove .code-print-document',
      )
      defaultController.dispose()

      focusController.triggerPrint()
      rafCallbacks.shift()?.()
      assert.equal(printCalls, 2)
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.ok(dom.window.document.querySelector('.code-print-document'))

      await new Promise((resolve) => setTimeout(resolve, 70))
      visibilityState = 'hidden'
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      assert.ok(
        dom.window.document.querySelector('.code-print-document'),
        'hidden visibilitychange must not remove .code-print-document',
      )

      printMediaMatches = true
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.ok(
        dom.window.document.querySelector('.code-print-document'),
        'focus while matchMedia("print") is active must not remove .code-print-document',
      )

      printMediaMatches = false
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.equal(
        dom.window.document.querySelector('.code-print-document'),
        null,
        'focus after grace period must clean up .code-print-document when print media is inactive',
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

  // 6. Source wiring guards in CodeEditor, LightweightDocumentEditor, use-monaco-document, and code-print.css.
  {
    const docEditorSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/LightweightDocumentEditor.tsx'),
      'utf8',
    )
    const codeEditorSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/editors/CodeEditor.tsx'),
      'utf8',
    )
    const monacoDocSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/editors/use-monaco-document.tsx'),
      'utf8',
    )
    const indexCss = fs.readFileSync(path.join(root, 'src/index.css'), 'utf8')
    const codePrintCss = fs.readFileSync(
      path.join(root, 'src/lightweight-office/code-print.css'),
      'utf8',
    )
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
      /await\s+import\(['"]\.\/code-print\.css['"]\)/,
      'LightweightDocumentEditor must lazy-load ./code-print.css with CodeEditor',
    )
    assert.match(
      docEditorSrc,
      /<CodeEditor[\s\S]*?onRegisterPrint=\{handleRegisterPrint\}/,
      'LightweightDocumentEditor must pass onRegisterPrint to CodeEditor',
    )
    assert.match(
      docEditorSrc,
      /codeHandlers\s*=\s*useMemo[\s\S]*?print:\s*\(\)\s*=>\s*\{[\s\S]*?printRef\.current/,
      'LightweightDocumentEditor codeHandlers must register print shortcut handler',
    )
    assert.match(
      codeEditorSrc,
      /onRegisterPrint\?:\s*\(print:\s*\(\(\)\s*=>\s*void\)\s*\|\s*null\)\s*=>\s*void/,
      'CodeEditorProps must define optional onRegisterPrint',
    )
    assert.match(
      codeEditorSrc,
      /createCodePrintController/,
      'CodeEditor must use createCodePrintController',
    )
    assert.match(
      codeEditorSrc,
      /onRegisterPrint\?\.\(controller\.triggerPrint\)/,
      'CodeEditor must register controller.triggerPrint via onRegisterPrint',
    )
    assert.match(
      monacoDocSrc,
      /office-agentic\.code\.print[\s\S]*?monaco\.KeyMod\.CtrlCmd\s*\|\s*monaco\.KeyCode\.KeyP/,
      'use-monaco-document must bind Ctrl/Cmd+P print action when printCurrentRef is provided',
    )

    assert.ok(indexCss.includes('@media print'), 'src/index.css must retain shared @media print baseline')
    const mediaPrintStart = codePrintCss.indexOf('@media print')
    assert.ok(mediaPrintStart >= 0, 'code-print.css must contain @media print')
    const beforePrint = codePrintCss.slice(0, mediaPrintStart)
    assert.ok(
      beforePrint.includes('.code-print-document'),
      'code-print.css must hide .code-print-document outside @media print',
    )
    const mediaPrintBlock = codePrintCss.slice(mediaPrintStart)
    assert.ok(
      notepadPrintCss.includes('.notepad-print-document'),
      'notepad-print.css must preserve .notepad-print-document print rules',
    )
    assert.ok(
      excelPrintCss.includes('.excel-print-document'),
      'excel-print.css must preserve .excel-print-document print rules',
    )
    assert.ok(
      mediaPrintBlock.includes('body:has(.code-print-document) #root'),
      'code-print.css @media print must hide #root when .code-print-document is mounted',
    )
    assert.match(
      mediaPrintBlock,
      /\.code-print-document[\s\S]*?visibility:\s*visible\s*!important/,
      '.code-print-document must explicitly override body * visibility: hidden',
    )
    assert.match(
      mediaPrintBlock,
      /\.code-print-line-code[\s\S]*?white-space:\s*pre-wrap[\s\S]*?overflow-wrap:\s*anywhere/,
      '.code-print-line-code must preserve indentation and wrap long lines',
    )
  }

  console.log('code print controller & layout generator: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
