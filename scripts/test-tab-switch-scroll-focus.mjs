/**
 * Behavioral + structural regression test for LightweightDocumentEditor
 * per-tab scroll-offset preservation and post-ready focus restoration.
 *
 * Run: node scripts/test-tab-switch-scroll-focus.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const localRequire = createRequire(import.meta.url)
const shellPath = path.join(root, 'src/lightweight-office/LightweightDocumentEditor.tsx')
const shellSource = fs.readFileSync(shellPath, 'utf8')

let passed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

/**
 * Bundles the real LightweightDocumentEditor.tsx in-memory with lightweight
 * test doubles for lazy editor engines and platform bindings so we can mount
 * and exercise the actual React component inside JSDOM under plain Node.
 */
async function loadRealShellBundle() {
  const virtualModules = {
    'virtual:platform': `
      export const isTauriAvailable = () => false
      export const desktopApi = {
        files: {
          selectFile: async () => null,
          open: async () => ({}),
          openExternal: async () => {},
        },
        documents: {
          setCurrentFile: async () => {},
        },
        app: {
          newWindow: async () => {},
        },
      }
    `,
    'virtual:grants': `
      export const releaseDocumentGrant = () => {}
    `,
    'virtual:close-guard': `
      export const registerCloseGuardHandler = () => () => {}
    `,
    'virtual:office-shortcuts': `
      export const useGlobalOfficeShortcutListener = () => {}
      export const useOfficeShortcuts = () => {}
    `,
    'virtual:i18n': `
      export const useTranslation = () => ({ t: (k) => k, language: 'en' })
    `,
    'virtual:animated-ellipsis': `
      import React from 'react'
      export const WaitingText = ({ text }) => React.createElement('span', null, text)
    `,
    'virtual:lucide': `
      import React from 'react'
      export const FileText = () => React.createElement('span', null, 'FileText')
      export const Keyboard = () => React.createElement('span', null, 'Keyboard')
    `,
    'virtual:file-io': `
      export function getDocKind(filePath) {
        const lower = String(filePath || '').toLowerCase()
        if (lower.endsWith('.docx') || lower.endsWith('.doc') || lower.endsWith('.odt')) return 'word'
        if (lower.endsWith('.xlsx') || lower.endsWith('.xls') || lower.endsWith('.csv')) return 'excel'
        if (lower.endsWith('.pptx') || lower.endsWith('.ppt')) return 'slide'
        if (lower.endsWith('.pdf')) return 'pdf'
        if (lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.js') || lower.endsWith('.rs')) return 'code'
        return 'text'
      }
      export const invalidatePreparedFileCache = () => {}
      export const isImageFile = () => false
    `,
    'virtual:editor-preload': `
      export const preloadEditorForPath = () => {}
    `,
    'virtual:tab-bar': `
      import React from 'react'
      export function DocumentTabBar({ tabs, activeTabId, onSelect, onClose, testId }) {
        return React.createElement(
          'div',
          { 'data-testid': testId || 'shell-document-tab-bar', role: 'tablist' },
          tabs.map((tab) =>
            React.createElement(
              'div',
              { key: tab.id, 'data-tab-id': tab.id, 'data-active': String(tab.id === activeTabId) },
              React.createElement(
                'button',
                {
                  type: 'button',
                  'data-testid': 'tab-select-' + tab.name,
                  onClick: () => onSelect(tab.id),
                },
                tab.name,
              ),
              React.createElement(
                'button',
                {
                  type: 'button',
                  'data-testid': 'tab-close-' + tab.name,
                  onClick: () => onClose(tab.id),
                },
                'x',
              ),
            ),
          ),
        )
      }
    `,
    'virtual:save-dialog': `
      import React from 'react'
      export function SaveConfirmDialog({ isOpen, fileName, onSave, onDontSave, onCancel }) {
        if (!isOpen) return null
        return React.createElement(
          'div',
          { role: 'dialog', 'data-testid': 'save-confirm-dialog', 'data-file': fileName },
          React.createElement('button', { type: 'button', 'data-testid': 'dialog-save', onClick: onSave }, 'Save'),
          React.createElement('button', { type: 'button', 'data-testid': 'dialog-dont-save', onClick: onDontSave }, 'DontSave'),
          React.createElement('button', { type: 'button', 'data-testid': 'dialog-cancel', onClick: onCancel }, 'Cancel'),
        )
      }
    `,
    'virtual:doc-shortcuts': `
      import React from 'react'
      export function ShortcutFloatButton({ onClick }) {
        return React.createElement('button', { type: 'button', 'data-testid': 'shortcut-float-btn', onClick }, 'Shortcuts')
      }
      export function ShortcutSettingsModal({ onClose }) {
        return React.createElement(
          'div',
          { role: 'dialog', 'data-testid': 'shortcut-settings-modal' },
          React.createElement('button', { type: 'button', 'data-testid': 'close-shortcut-settings', onClick: onClose }, 'Close'),
        )
      }
      export function useBinaryDocShortcuts(_kind, _saveRef, tabNav) {
        globalThis.__TEST_TAB_NAV__ = tabNav
      }
    `,
    'virtual:word-editor': `
      import React, { useEffect } from 'react'
      export function WordEditor({ filePath, onReady, onDirty }) {
        useEffect(() => {
          globalThis.__TEST_MARK_DIRTY__ = onDirty
          onReady()
        }, [filePath, onReady, onDirty])
        return React.createElement(
          'div',
          { className: 'super-editor-container contained', 'data-testid': 'word-scroller', style: { overflowY: 'auto', overflowX: 'auto' } },
          React.createElement('div', { contentEditable: 'true', suppressContentEditableWarning: true, 'data-testid': 'word-editable', tabIndex: 0 }, filePath),
        )
      }
    `,
    'virtual:text-editor': `
      import React, { useEffect, useRef } from 'react'
      export function TextEditor({ filePath, onReady, onDirty, onShellNextTab, onShellPreviousTab, onShellCloseTab }) {
        const readyOnceRef = useRef(false)
        useEffect(() => {
          globalThis.__TEST_MARK_DIRTY__ = onDirty
          globalThis.__TEST_TEXT_SHELL_NAV__ = { onShellNextTab, onShellPreviousTab, onShellCloseTab }
          if (!readyOnceRef.current) {
            readyOnceRef.current = true
            onReady()
          }
        }, [filePath, onReady, onDirty, onShellNextTab, onShellPreviousTab, onShellCloseTab])
        return React.createElement(
          'div',
          { className: 'notepad-root', 'data-testid': 'text-root' },
          React.createElement('textarea', { 'data-testid': 'text-area', defaultValue: filePath, style: { overflowY: 'auto' } }),
        )
      }
    `,
    'virtual:pdf-viewer': `
      import React, { useEffect } from 'react'
      export function PdfViewer({ filePath, onReady }) {
        useEffect(() => { onReady() }, [filePath, onReady])
        return React.createElement(
          'div',
          { className: 'relative min-h-0 flex-1 overflow-auto', 'data-testid': 'pdf-scroller', style: { overflowY: 'auto' } },
          React.createElement('div', null, 'PDF ' + filePath),
        )
      }
    `,
    'virtual:excel-editor': `
      import React, { useEffect } from 'react'
      export function ExcelEditor({ filePath, onReady }) {
        useEffect(() => { onReady() }, [filePath, onReady])
        return React.createElement(
          'div',
          { className: 'fortune-sheet-container overflow-auto', 'data-testid': 'excel-scroller', style: { overflow: 'auto' } },
          React.createElement('div', { role: 'textbox', tabIndex: 0, 'data-testid': 'excel-textbox' }, filePath),
        )
      }
    `,
    'virtual:code-editor': `
      import React, { useEffect } from 'react'
      export function CodeEditor({ filePath, onReady }) {
        useEffect(() => { onReady() }, [filePath, onReady])
        return React.createElement(
          'div',
          { className: 'monaco-scrollable-element', 'data-testid': 'code-scroller', style: { overflow: 'auto' } },
          React.createElement('textarea', { className: 'inputarea', 'data-testid': 'code-inputarea', defaultValue: filePath }),
        )
      }
    `,
    'virtual:slide-editor': `
      import React, { useEffect } from 'react'
      export function PresentationViewer({ filePath, onReady }) {
        useEffect(() => { onReady() }, [filePath, onReady])
        return React.createElement(
          'div',
          { className: 'presentation-stage overflow-auto', 'data-testid': 'slide-scroller', style: { overflow: 'auto' } },
          filePath,
        )
      }
    `,
  }

  const entrySource = `
    export { LightweightDocumentEditor } from './src/lightweight-office/LightweightDocumentEditor.tsx'
    export { useEditorStore } from './src/stores/editor.store.ts'
    export { useFileSessionStore } from '@/stores/file-session.store'
  `

  const result = await build({
    stdin: {
      contents: entrySource,
      resolveDir: root,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'zustand'],
    plugins: [
      {
        name: 'test-stubs',
        setup(b) {
          const mapExact = {
            '@/platform': 'virtual:platform',
            '@/platform/grants': 'virtual:grants',
            '@/lib/close-guard': 'virtual:close-guard',
            '@/lib/office-shortcuts': 'virtual:office-shortcuts',
            '@/lib/i18n/runtime': 'virtual:i18n',
            '@/components/ui/animated-ellipsis': 'virtual:animated-ellipsis',
            'lucide-react': 'virtual:lucide',
            './utils/file-io': 'virtual:file-io',
            './utils/editor-preload': 'virtual:editor-preload',
            './components/DocumentTabBar': 'virtual:tab-bar',
            './components/SaveConfirmDialog': 'virtual:save-dialog',
            './document-shortcuts': 'virtual:doc-shortcuts',
            './editors/WordEditor': 'virtual:word-editor',
            './editors/TextEditor': 'virtual:text-editor',
            './editors/PdfViewer': 'virtual:pdf-viewer',
            './editors/ExcelEditor': 'virtual:excel-editor',
            './editors/CodeEditor': 'virtual:code-editor',
            './editors/PresentationViewer': 'virtual:slide-editor',
          }
          b.onResolve({ filter: /.*/ }, (args) => {
            if (mapExact[args.path]) {
              return { path: mapExact[args.path], namespace: 'virtual' }
            }
            if (args.path.startsWith('@/')) {
              const base = path.join(root, 'src', args.path.slice(2))
              for (const ext of ['', '.ts', '.tsx', '/index.ts', '/index.tsx']) {
                const candidate = base + ext
                if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                  return { path: candidate }
                }
              }
            }
            return null
          })
          b.onLoad({ filter: /.*/, namespace: 'virtual' }, (args) => ({
            contents: virtualModules[args.path],
            loader: 'js',
          }))
        },
      },
    ],
  })

  const code = result.outputFiles[0].text
  const mod = { exports: {} }
  const evaluate = new Function('require', 'module', 'exports', code)
  evaluate(localRequire, mod, mod.exports)
  return mod.exports
}

let cachedBundlePromise = null
function getRealShellBundle() {
  if (!cachedBundlePromise) cachedBundlePromise = loadRealShellBundle()
  return cachedBundlePromise
}

async function withShellDom(fn) {
  const dom = new JSDOM(
    '<!doctype html><html><body>' +
      '<aside data-testid="agent-chat"><textarea data-testid="agent-chat-input"></textarea></aside>' +
      '<aside data-testid="file-manager"><input data-testid="file-manager-search" /></aside>' +
      '<section data-testid="terminal-pane"><textarea data-testid="terminal-input"></textarea></section>' +
      '<div id="root"></div>' +
      '</body></html>',
    {
      url: 'http://localhost/',
    },
  )
  const rafQueue = new Map()
  let nextRafId = 1
  const cancelledRafIds = []
  const scheduledRafIds = []
  const focusCalls = []
  let wildcardQueryAllCalls = 0
  let computedStyleCalls = 0
  let findScrollContainerCalls = 0

  const origFocus = dom.window.HTMLElement.prototype.focus
  dom.window.HTMLElement.prototype.focus = function trackedFocus(options) {
    focusCalls.push({
      element: this,
      testId: this.getAttribute('data-testid'),
      tagName: this.tagName,
      options,
    })
    return origFocus.call(this, options)
  }

  const origQuerySelectorAll = dom.window.Element.prototype.querySelectorAll
  dom.window.Element.prototype.querySelectorAll = function trackedQuerySelectorAll(selector) {
    if (String(selector).trim() === '*') wildcardQueryAllCalls += 1
    return origQuerySelectorAll.call(this, selector)
  }

  const origQuerySelector = dom.window.Element.prototype.querySelector
  dom.window.Element.prototype.querySelector = function trackedQuerySelector(selector) {
    if (selector === '.super-editor-container.contained') findScrollContainerCalls += 1
    return origQuerySelector.call(this, selector)
  }

  const origGetComputedStyle = dom.window.getComputedStyle.bind(dom.window)
  const trackedGetComputedStyle = (...args) => {
    computedStyleCalls += 1
    return origGetComputedStyle(...args)
  }
  dom.window.getComputedStyle = trackedGetComputedStyle

  const requestAnimationFrame = (cb) => {
    const id = nextRafId++
    scheduledRafIds.push(id)
    rafQueue.set(id, cb)
    return id
  }
  const cancelAnimationFrame = (id) => {
    cancelledRafIds.push(id)
    rafQueue.delete(id)
  }
  const flushAnimationFrames = () => {
    const entries = [...rafQueue.entries()]
    rafQueue.clear()
    for (const [, cb] of entries) cb(performance.now())
  }

  dom.window.requestAnimationFrame = requestAnimationFrame
  dom.window.cancelAnimationFrame = cancelAnimationFrame

  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    getComputedStyle: trackedGetComputedStyle,
    requestAnimationFrame,
    cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = new Map(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const bundle = await getRealShellBundle()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { LightweightDocumentEditor, useEditorStore, useFileSessionStore } = bundle

  useEditorStore.setState({ currentFile: null, fileName: null, editorReady: false, isDirty: false })
  useFileSessionStore.setState({ hydrated: true, openFiles: [], activeFile: null })

  const host = dom.window.document.getElementById('root')
  const rootInstance = createRoot(host)

  const mount = async () => {
    await act(async () => {
      rootInstance.render(createElement(LightweightDocumentEditor))
    })
    // Allow lazy() React.Suspense promises to settle
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  const settle = async () => {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  const flushRaf = async () => {
    await act(async () => {
      flushAnimationFrames()
    })
  }

  try {
    await mount()
    await fn({
      dom,
      document: dom.window.document,
      act,
      settle,
      flushRaf,
      rafQueue,
      scheduledRafIds,
      cancelledRafIds,
      focusCalls,
      getPerfCounters: () => ({
        wildcardQueryAllCalls,
        computedStyleCalls,
        findScrollContainerCalls,
      }),
      resetPerfCounters: () => {
        wildcardQueryAllCalls = 0
        computedStyleCalls = 0
        findScrollContainerCalls = 0
      },
      useEditorStore,
      unmount: async () => {
        await act(async () => {
          rootInstance.unmount()
        })
      },
    })
  } finally {
    await act(async () => {
      rootInstance.unmount()
    })
    delete globalThis.__TEST_MARK_DIRTY__
    delete globalThis.__TEST_TAB_NAV__
    delete globalThis.__TEST_TEXT_SHELL_NAV__
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }
}

await test('structural guardrails: editorHostRef, scrollPositionsRef, Fragment boundary, no .document-zoom-target', async () => {
  assert.match(shellSource, /\beditorHostRef\b/, 'LightweightDocumentEditor must define editorHostRef')
  assert.match(shellSource, /\bscrollPositionsRef\b/, 'LightweightDocumentEditor must define scrollPositionsRef')
  assert.match(
    shellSource,
    /<Fragment key=\{\(kind \?\? 'empty'\) \+ ':' \+ editorReset\}>\{renderContent\(\)\}<\/Fragment>/,
    'Must keep the kind:editorReset Fragment boundary intact',
  )
  assert.doesNotMatch(
    shellSource,
    /className=["'][^"']*document-zoom-target/,
    'Shell must never add .document-zoom-target',
  )
  assert.match(shellSource, /focus\(\{\s*preventScroll:\s*true\s*\}\)/, 'Must use focus({ preventScroll: true })')
  assert.doesNotMatch(
    shellSource,
    /querySelectorAll\s*(?:<[^>]+>)?\s*\(\s*['"]\*['"]\s*\)/,
    'Shell must never run querySelectorAll("*")',
  )
  assert.doesNotMatch(
    shellSource,
    /\bgetComputedStyle\b/,
    'Shell must never call getComputedStyle during tab switches',
  )
})

await test('cross-kind switch: Word scrollTop=1420 -> Text -> Word restores 1420 and focuses editor', async () => {
  await withShellDom(async ({ document, act, settle, flushRaf, focusCalls, useEditorStore }) => {
    // Open Word tab and Text tab
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/report.docx', 'report.docx')
    })
    await settle()
    await flushRaf()

    // Scroll Word viewport to scrollTop=1420, scrollLeft=48
    const wordScroller = document.querySelector('[data-testid="word-scroller"]')
    assert.ok(wordScroller, 'Word scroll container should be mounted')
    wordScroller.scrollTop = 1420
    wordScroller.scrollLeft = 48

    // Open Text tab (cross-kind transition via external store call while unfocused)
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/notes.txt', 'notes.txt')
    })
    await settle()
    await flushRaf()

    const textArea = document.querySelector('[data-testid="text-area"]')
    assert.ok(textArea, 'TextEditor textarea should be mounted')
    assert.ok(document.activeElement === document.body, 'External store open must not steal focus when shell is unfocused')

    // Simulate user clicking the Word tab button in the tab bar (focus starts on tab bar button)
    const wordTabBtn = document.querySelector('[data-testid="tab-select-report.docx"]')
    assert.ok(wordTabBtn, 'Word tab button should exist')
    wordTabBtn.focus()
    assert.ok(document.activeElement === wordTabBtn, 'Tab button should be focused before click')

    focusCalls.length = 0
    await act(async () => {
      wordTabBtn.click()
    })
    await settle()
    await flushRaf()

    const restoredWordScroller = document.querySelector('[data-testid="word-scroller"]')
    const restoredWordEditable = document.querySelector('[data-testid="word-editable"]')
    assert.ok(restoredWordScroller, 'Word scroller should be remounted')
    assert.equal(restoredWordScroller.scrollTop, 1420, 'Word scrollTop must be restored to 1420')
    assert.equal(restoredWordScroller.scrollLeft, 48, 'Word scrollLeft must be restored to 48')
    assert.ok(document.activeElement !== document.body, 'Focus must not drop to document.body')
    assert.ok(document.activeElement !== wordTabBtn, 'Focus must move off the tab bar')
    assert.ok(document.activeElement === restoredWordEditable, 'Focus must move to Word [contenteditable="true"]')
    const lastFocus = focusCalls.at(-1)
    assert.deepEqual(lastFocus?.options, { preventScroll: true }, 'Focus must use preventScroll: true')
  })
})

await test('same-kind switch: Text A -> Text B -> Text A restores scroll and focus without remounting', async () => {
  await withShellDom(async ({ document, act, settle, flushRaf, useEditorStore }) => {
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/a.txt', 'a.txt')
    })
    await settle()
    await flushRaf()

    const textArea = document.querySelector('[data-testid="text-area"]')
    assert.ok(textArea)
    textArea.scrollTop = 640
    textArea.scrollLeft = 12

    // Open second text tab (same kind: TextEditor stays mounted and does NOT call onReady a second time)
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/b.txt', 'b.txt')
    })
    await settle()
    await flushRaf()

    const textAreaB = document.querySelector('[data-testid="text-area"]')
    textAreaB.scrollTop = 210
    textAreaB.scrollLeft = 5

    // Switch back to a.txt via tab click
    const tabABtn = document.querySelector('[data-testid="tab-select-a.txt"]')
    tabABtn.focus()
    await act(async () => {
      tabABtn.click()
    })
    await settle()
    await flushRaf()

    const textAreaA = document.querySelector('[data-testid="text-area"]')
    assert.equal(textAreaA.scrollTop, 640, 'Same-kind switch must restore scrollTop=640')
    assert.equal(textAreaA.scrollLeft, 12, 'Same-kind switch must restore scrollLeft=12')
    assert.ok(document.activeElement === textAreaA, 'Same-kind switch must focus textarea')
  })
})

await test('performCloseTab cleans up closed scroll entry and restores neighbor scroll and focus', async () => {
  await withShellDom(async ({ document, act, settle, flushRaf, useEditorStore }) => {
    // Open Word (scroll=980) then Text (scroll=333)
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/neighbor.docx', 'neighbor.docx')
    })
    await settle()
    await flushRaf()
    document.querySelector('[data-testid="word-scroller"]').scrollTop = 980

    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/closing.txt', 'closing.txt')
    })
    await settle()
    await flushRaf()
    document.querySelector('[data-testid="text-area"]').scrollTop = 333

    // Close active Text tab via close button (focus starts on close button)
    const closeBtn = document.querySelector('[data-testid="tab-close-closing.txt"]')
    closeBtn.focus()
    await act(async () => {
      closeBtn.click()
    })
    await settle()
    await flushRaf()

    // Neighbor Word tab should be active with restored scroll and focus
    const wordScroller = document.querySelector('[data-testid="word-scroller"]')
    const wordEditable = document.querySelector('[data-testid="word-editable"]')
    assert.ok(wordScroller, 'Neighbor Word tab should be mounted')
    assert.equal(wordScroller.scrollTop, 980, 'Neighbor tab scrollTop must be restored to 980')
    assert.ok(document.activeElement === wordEditable, 'Neighbor tab editor must receive focus')

    // Reopen the previously closed Text tab: its scroll entry must have been deleted (starts at 0, not 333)
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/closing.txt', 'closing.txt')
    })
    await settle()
    await flushRaf()
    const reopenedTextArea = document.querySelector('[data-testid="text-area"]')
    assert.equal(reopenedTextArea.scrollTop, 0, 'Closed tab scroll entry must be deleted on close')
  })
})

await test('rapid tab switches cancel stale animation frames and preserve intermediate scroll', async () => {
  await withShellDom(async ({ document, act, settle, flushRaf, rafQueue, cancelledRafIds, useEditorStore }) => {
    // Open Word (scroll=1420), Text (scroll=510), PDF (scroll=770)
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/one.docx', 'one.docx')
    })
    await settle()
    await flushRaf()
    document.querySelector('[data-testid="word-scroller"]').scrollTop = 1420

    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/two.txt', 'two.txt')
    })
    await settle()
    await flushRaf()
    document.querySelector('[data-testid="text-area"]').scrollTop = 510

    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/three.pdf', 'three.pdf')
    })
    await settle()
    await flushRaf()
    document.querySelector('[data-testid="pdf-scroller"]').scrollTop = 770

    cancelledRafIds.length = 0
    // Rapidly switch PDF -> Text -> Word WITHOUT flushing rAF in between
    const textTabBtn = document.querySelector('[data-testid="tab-select-two.txt"]')
    const wordTabBtn = document.querySelector('[data-testid="tab-select-one.docx"]')
    await act(async () => {
      textTabBtn.click()
    })
    await settle()
    assert.ok(rafQueue.size >= 1, 'First switch should schedule a restoration frame')

    await act(async () => {
      wordTabBtn.click()
    })
    await settle()
    assert.ok(cancelledRafIds.length >= 1, 'Rapid subsequent switch must cancel the stale animation frame')

    await flushRaf()
    assert.equal(document.querySelector('[data-testid="word-scroller"]').scrollTop, 1420, 'Final Word tab scroll restored')

    // Now switch back to Text: its saved 510 must NOT have been clobbered to 0 during rapid pass-through
    await act(async () => {
      textTabBtn.click()
    })
    await settle()
    await flushRaf()
    assert.equal(document.querySelector('[data-testid="text-area"]').scrollTop, 510, 'Intermediate tab scroll preserved')

    // Switch back to PDF: viewport fallback focuses PDF scroller and restores 770
    const pdfTabBtn = document.querySelector('[data-testid="tab-select-three.pdf"]')
    pdfTabBtn.focus()
    await act(async () => {
      pdfTabBtn.click()
    })
    await settle()
    await flushRaf()
    const pdfScroller = document.querySelector('[data-testid="pdf-scroller"]')
    assert.equal(pdfScroller.scrollTop, 770, 'PDF viewport scroll restored to 770')
    assert.ok(document.activeElement === pdfScroller, 'PDF viewport fallback receives focus')
  })
})

await test('open save dialog and shortcut settings dialog cancel pending frames and suppress focus steal', async () => {
  await withShellDom(async ({ document, act, settle, flushRaf, cancelledRafIds, useEditorStore }) => {
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/doc.docx', 'doc.docx')
    })
    await settle()
    await flushRaf()

    // 1. Shortcut settings modal suppresses focus steal and cancels pending rAF
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/notes.txt', 'notes.txt')
    })
    await settle()
    // Switch back to Word so a rAF is pending
    const wordTabBtn = document.querySelector('[data-testid="tab-select-doc.docx"]')
    await act(async () => {
      wordTabBtn.click()
    })
    await settle()

    cancelledRafIds.length = 0
    const floatBtn = document.querySelector('[data-testid="shortcut-float-btn"]')
    assert.ok(floatBtn, 'Shortcut float button should exist on Word tab')
    await act(async () => {
      floatBtn.click()
    })
    await settle()

    const modal = document.querySelector('[data-testid="shortcut-settings-modal"]')
    assert.ok(modal, 'Shortcut settings modal should open')
    assert.ok(cancelledRafIds.length >= 1, 'Opening shortcut settings modal must cancel pending restoration frame')

    const closeModalBtn = document.querySelector('[data-testid="close-shortcut-settings"]')
    closeModalBtn.focus()
    await flushRaf()
    assert.ok(document.activeElement === closeModalBtn, 'Shortcut modal focus must not be stolen')

    // Close shortcut settings modal
    await act(async () => {
      closeModalBtn.click()
    })
    await settle()

    // 2. Save confirm dialog (savePromptTab) suppresses focus steal
    await act(async () => {
      globalThis.__TEST_MARK_DIRTY__?.()
    })
    await settle()

    const closeWordBtn = document.querySelector('[data-testid="tab-close-doc.docx"]')
    await act(async () => {
      closeWordBtn.click()
    })
    await settle()

    const saveDialog = document.querySelector('[data-testid="save-confirm-dialog"]')
    assert.ok(saveDialog, 'SaveConfirmDialog should be open for dirty tab')
    const cancelBtn = document.querySelector('[data-testid="dialog-cancel"]')
    cancelBtn.focus()
    await flushRaf()
    assert.ok(document.activeElement === cancelBtn, 'SaveConfirmDialog focus must not be stolen')
  })
})

await test('Ctrl+Tab cycling via switchTabByOffset and unmount rAF cancellation', async () => {
  await withShellDom(async ({ document, act, settle, flushRaf, rafQueue, cancelledRafIds, useEditorStore, unmount }) => {
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/cycle.docx', 'cycle.docx')
    })
    await settle()
    await flushRaf()
    document.querySelector('[data-testid="word-scroller"]').scrollTop = 1420

    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/cycle.txt', 'cycle.txt')
    })
    await settle()
    await flushRaf()
    document.querySelector('[data-testid="text-area"]').scrollTop = 410

    // Ctrl+Tab (nextTab -> wraps back to Word)
    await act(async () => {
      globalThis.__TEST_TEXT_SHELL_NAV__.onShellNextTab()
    })
    await settle()
    await flushRaf()
    assert.equal(document.querySelector('[data-testid="word-scroller"]').scrollTop, 1420, 'Ctrl+Tab restores Word scrollTop')
    assert.ok(
      document.activeElement === document.querySelector('[data-testid="word-editable"]'),
      'Ctrl+Tab focuses Word editor',
    )

    // Ctrl+Shift+Tab (previousTab -> back to Text), then unmount before rAF fires
    cancelledRafIds.length = 0
    await act(async () => {
      globalThis.__TEST_TAB_NAV__.previousTab()
    })
    await settle()
    assert.ok(rafQueue.size >= 1, 'Pending restore frame should be scheduled before unmount')

    await unmount()
    assert.ok(cancelledRafIds.length >= 1, 'Unmount must cancel any pending restoration frame')
    assert.equal(rafQueue.size, 0, 'No restoration frames should remain queued after unmount')
  })
})

await test('handleReady() never steals focus from Agent Chat, File Manager, or Terminal', async () => {
  await withShellDom(async ({ document, act, settle, flushRaf, useEditorStore }) => {
    const agentChatInput = document.querySelector('[data-testid="agent-chat-input"]')
    const fileManagerSearch = document.querySelector('[data-testid="file-manager-search"]')
    const terminalInput = document.querySelector('[data-testid="terminal-input"]')
    assert.ok(agentChatInput && fileManagerSearch && terminalInput)

    // 1. User is typing in Agent Chat while a Word document opens and calls handleReady()
    agentChatInput.focus()
    assert.ok(document.activeElement === agentChatInput)
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/agent-opened.docx', 'agent-opened.docx')
    })
    await settle()
    await flushRaf()
    assert.ok(
      document.activeElement === agentChatInput,
      'Opening a document while focused in Agent Chat must not steal focus on handleReady()',
    )
    document.querySelector('[data-testid="word-scroller"]').scrollTop = 860

    // 2. User is in File Manager and opens a Text document
    fileManagerSearch.focus()
    assert.ok(document.activeElement === fileManagerSearch)
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/fm-opened.txt', 'fm-opened.txt')
    })
    await settle()
    await flushRaf()
    assert.ok(
      document.activeElement === fileManagerSearch,
      'Opening a document while focused in File Manager must not steal focus on handleReady()',
    )

    // 3. User is typing in Terminal while a PDF opens
    terminalInput.focus()
    assert.ok(document.activeElement === terminalInput)
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/term-opened.pdf', 'term-opened.pdf')
    })
    await settle()
    await flushRaf()
    assert.ok(
      document.activeElement === terminalInput,
      'Opening a document while focused in Terminal must not steal focus on handleReady()',
    )

    // 4. User clicks a tab in DocumentTabBar, then clicks into Agent Chat BEFORE rAF fires:
    //    saved scroll must still restore silently, while Agent Chat keeps focus.
    const wordTabBtn = document.querySelector('[data-testid="tab-select-agent-opened.docx"]')
    wordTabBtn.focus()
    await act(async () => {
      wordTabBtn.click()
    })
    await settle()
    // Move focus to Agent Chat before restoration rAF executes
    agentChatInput.focus()
    await flushRaf()
    assert.equal(
      document.querySelector('[data-testid="word-scroller"]').scrollTop,
      860,
      'Scroll offset should still restore silently when focus moved to Agent Chat mid-load',
    )
    assert.ok(
      document.activeElement === agentChatInput,
      'Deferred restoration rAF must not steal focus if user moved to Agent Chat before rAF fired',
    )
  })
})

await test('Ctrl+Tab avoids querySelectorAll("*"), getComputedStyle, and redundant scroll snapshots', async () => {
  await withShellDom(async ({ document, act, settle, flushRaf, getPerfCounters, resetPerfCounters, useEditorStore }) => {
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/perf.docx', 'perf.docx')
    })
    await settle()
    await flushRaf()
    document.querySelector('[data-testid="word-scroller"]').scrollTop = 1100

    await act(async () => {
      useEditorStore.getState().setCurrentFile('/docs/perf.txt', 'perf.txt')
    })
    await settle()
    await flushRaf()
    document.querySelector('[data-testid="text-area"]').scrollTop = 320

    // Measure a full Ctrl+Tab switch (Text -> Word):
    // Expect 0 querySelectorAll('*'), 0 getComputedStyle, and at most 1 departure snapshot + 1 restore lookup.
    resetPerfCounters()
    await act(async () => {
      globalThis.__TEST_TEXT_SHELL_NAV__.onShellNextTab()
    })
    await settle()
    const beforeRaf = getPerfCounters()
    assert.equal(beforeRaf.wildcardQueryAllCalls, 0, 'Ctrl+Tab must never call querySelectorAll("*")')
    assert.equal(beforeRaf.computedStyleCalls, 0, 'Ctrl+Tab must never call getComputedStyle')
    assert.equal(
      beforeRaf.findScrollContainerCalls,
      1,
      'Ctrl+Tab departure must snapshot the scroll container exactly once (not 3x)',
    )

    await flushRaf()
    const afterRaf = getPerfCounters()
    assert.equal(afterRaf.wildcardQueryAllCalls, 0, 'Restoration rAF must never call querySelectorAll("*")')
    assert.equal(afterRaf.computedStyleCalls, 0, 'Restoration rAF must never call getComputedStyle')
    assert.equal(
      afterRaf.findScrollContainerCalls,
      2,
      'Full Ctrl+Tab cycle should resolve scroll container once on departure and once on restore',
    )
    assert.equal(document.querySelector('[data-testid="word-scroller"]').scrollTop, 1100)
  })
})

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
