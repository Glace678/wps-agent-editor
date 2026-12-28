/**
 * Unit and structural tests for the shared active-editor command bridge:
 * - Typed active-editor command registration/unregistration stack & registerDocumentSaveAs compatibility
 * - runEditMenuAction selectAll fallback guard for non-editable canvas editors
 * - codeHandlers wiring for open, newWindow, closeWindow, print, saveAs, undo, redo, selectAll
 * - AppMenuBar force-reload accelerator non-collision with PDF Rotate Left
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'

const moduleWithLoad = Module
const originalLoad = moduleWithLoad._load
moduleWithLoad._load = function patchedLoad(request, parent, isMain) {
  if (request === '@/components/layout/AppLayout') {
    return { AppLayout: () => null }
  }
  if (typeof request === 'string' && /\.(?:svg|css|png|jpg|jpeg|webp|woff2?)(?:\?.*)?$/i.test(request)) {
    return ''
  }
  return originalLoad.call(this, request, parent, isMain)
}

const {
  executeActiveEditorEditAction,
  executeActiveEditorSaveAs,
  hasActiveNonEditableDocumentOwner,
  registerActiveEditorCommands,
  registerDocumentSaveAs,
} = await import('../src/lightweight-office/document-shortcuts.tsx')
const { __setActiveForTests } = await import('../src/lib/office-shortcuts/index.ts')

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function run() {
  // 1. Command bridge stack semantics + registerDocumentSaveAs backward compatibility
  {
    assert.equal(hasActiveNonEditableDocumentOwner(), false)
    assert.equal(executeActiveEditorEditAction('undo', { source: 'menu' }), false)
    assert.equal(executeActiveEditorSaveAs(), false)

    const calls = []
    const unregisterFirst = registerActiveEditorCommands({
      ownsNonEditableDocument: true,
      undo: () => { calls.push('first:undo'); return true },
      redo: () => { calls.push('first:redo'); return true },
      cut: () => { calls.push('first:cut'); return true },
      copy: () => { calls.push('first:copy'); return true },
      paste: () => { calls.push('first:paste'); return true },
      selectAll: () => { calls.push('first:selectAll'); return true },
      saveAs: async () => { calls.push('first:saveAs') },
    })

    assert.equal(hasActiveNonEditableDocumentOwner(), true)
    assert.equal(executeActiveEditorEditAction('undo', { source: 'menu' }), true)
    assert.equal(executeActiveEditorEditAction('redo', { source: 'menu' }), true)
    assert.equal(executeActiveEditorEditAction('cut', { source: 'menu' }), true)
    assert.equal(executeActiveEditorEditAction('copy', { source: 'menu' }), true)
    assert.equal(executeActiveEditorEditAction('paste', { source: 'menu' }), true)
    assert.equal(executeActiveEditorEditAction('selectAll', { source: 'menu' }), true)
    assert.equal(executeActiveEditorSaveAs(), true)
    assert.deepEqual(calls, [
      'first:undo',
      'first:redo',
      'first:cut',
      'first:copy',
      'first:paste',
      'first:selectAll',
      'first:saveAs',
    ])

    // Backward-compatible registerDocumentSaveAs layers on top without clobbering edit handlers
    const unregisterLegacySaveAs = registerDocumentSaveAs(async () => {
      calls.push('legacy:saveAs')
    })
    assert.equal(executeActiveEditorSaveAs(), true)
    assert.equal(executeActiveEditorEditAction('undo', { source: 'menu' }), true)
    assert.deepEqual(calls.slice(-2), ['legacy:saveAs', 'first:undo'])

    // Unregistering the older entry leaves the newer registration intact
    unregisterFirst()
    assert.equal(hasActiveNonEditableDocumentOwner(), false)
    assert.equal(executeActiveEditorEditAction('undo', { source: 'menu' }), false)
    assert.equal(executeActiveEditorSaveAs(), true)
    assert.equal(calls[calls.length - 1], 'legacy:saveAs')

    unregisterLegacySaveAs()
    assert.equal(executeActiveEditorSaveAs(), false)

    // Returning false from a handler reports unhandled so callers can fall back
    const unregisterDecline = registerActiveEditorCommands({
      selectAll: () => false,
    })
    assert.equal(executeActiveEditorEditAction('selectAll', { source: 'menu' }), false)
    unregisterDecline()

    // Rejected async saveAs notifies onSaveError without unhandled rejection
    const saveErrors = []
    const boom = new Error('disk full')
    const unregisterFailing = registerActiveEditorCommands({
      saveAs: async () => { throw boom },
    })
    assert.equal(executeActiveEditorSaveAs((err) => saveErrors.push(err)), true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(saveErrors, [boom])
    unregisterFailing()
  }

  // 2. runEditMenuAction selectAll fallback guard (using real App.tsx export)
  {
    const dom = new JSDOM('<!doctype html><html><body><div id="chrome">Menu Chrome</div><input id="field" value="hello" /></body></html>', {
      url: 'http://localhost/',
    })
    const savedGlobals = new Map()
    const globals = {
      window: dom.window,
      document: dom.window.document,
      navigator: dom.window.navigator,
      Element: dom.window.Element,
      HTMLElement: dom.window.HTMLElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      Node: dom.window.Node,
    }
    for (const [key, value] of Object.entries(globals)) {
      savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    }

    const execCalls = []
    dom.window.document.execCommand = (command) => {
      execCalls.push(command)
      return true
    }

    try {
      const { rememberFocusedEditable, runEditMenuAction } = await import('../src/App.tsx')
      __setActiveForTests('word', {
        selectAll: () => false,
      })

      // Non-editable canvas owner with no focused editable element: must NOT call execCommand('selectAll')
      const unregisterPdf = registerActiveEditorCommands({ ownsNonEditableDocument: true })
      rememberFocusedEditable(dom.window.document.getElementById('chrome'))
      dom.window.document.body.focus()
      runEditMenuAction('selectAll', 'selectAll')
      assert.deepEqual(execCalls, [], 'selectAll must not fall back to execCommand when a non-editable canvas editor owns the document')

      // Focused editable input (e.g. FindBar / annotation input) still allows execCommand('selectAll')
      const input = dom.window.document.getElementById('field')
      input.focus()
      rememberFocusedEditable(input)
      runEditMenuAction('selectAll', 'selectAll')
      assert.deepEqual(execCalls, ['selectAll'], 'selectAll should still run on focused editable inputs')

      // Once non-editable owner unmounts, fallback behaves normally
      unregisterPdf()
      rememberFocusedEditable(dom.window.document.getElementById('chrome'))
      dom.window.document.body.focus()
      runEditMenuAction('selectAll', 'selectAll')
      assert.deepEqual(execCalls, ['selectAll', 'selectAll'])
    } finally {
      __setActiveForTests(null)
      for (const [key, descriptor] of savedGlobals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete globalThis[key]
      }
      dom.window.close()
    }
  }

  // 3. Structural checks: codeHandlers, PdfViewer, ExcelEditor, CodeEditor, App.tsx, AppMenuBar.tsx
  {
    const editorShellSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/LightweightDocumentEditor.tsx'),
      'utf8',
    )
    const codeHandlersMatch = editorShellSrc.match(/const codeHandlers = useMemo<ShortcutHandlerMap>\(\(\) => \(\{[\s\S]*?\}\), \[[^\]]*\]\)/)
    assert.ok(codeHandlersMatch, 'codeHandlers block must exist in LightweightDocumentEditor.tsx')
    const codeHandlersBlock = codeHandlersMatch[0]
    for (const key of ['open:', 'newWindow:', 'closeWindow:', 'print:', 'save:', 'saveAs:', 'undo:', 'redo:', 'selectAll:', 'cut:', 'copy:', 'paste:']) {
      assert.ok(codeHandlersBlock.includes(key), `codeHandlers must wire ${key}`)
    }
    assert.match(codeHandlersBlock, /executeActiveEditorSaveAs/)
    assert.match(codeHandlersBlock, /executeActiveEditorEditAction\('undo'/)
    assert.match(codeHandlersBlock, /executeActiveEditorEditAction\('redo'/)
    assert.match(codeHandlersBlock, /executeActiveEditorEditAction\('selectAll'/)

    const pdfSrc = fs.readFileSync(path.join(root, 'src/lightweight-office/editors/PdfViewer.tsx'), 'utf8')
    assert.match(pdfSrc, /registerActiveEditorCommands\(\{[\s\S]*?ownsNonEditableDocument:\s*true[\s\S]*?saveAs:/)

    const excelSrc = fs.readFileSync(path.join(root, 'src/lightweight-office/editors/ExcelEditor.tsx'), 'utf8')
    assert.match(excelSrc, /registerActiveEditorCommands\(\{[\s\S]*?ownsNonEditableDocument:\s*true[\s\S]*?saveAs:/)
    assert.match(excelSrc, /api\.handleUndo\(\)/)
    assert.match(excelSrc, /api\.handleRedo\(\)/)

    const codeSrc = fs.readFileSync(path.join(root, 'src/lightweight-office/editors/CodeEditor.tsx'), 'utf8')
    assert.match(codeSrc, /registerActiveEditorCommands\(\{[\s\S]*?saveAs:\s*saveAsCurrent/)
    assert.match(codeSrc, /nonUtf8Ref\.current[\s\S]*?Refusing to save non-UTF-8 file/)

    const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8')
    assert.match(appSrc, /subscribeDesktopEvent\('menu:save-as'/)

    const menuBarSrc = fs.readFileSync(path.join(root, 'src/components/layout/AppMenuBar.tsx'), 'utf8')
    assert.doesNotMatch(menuBarSrc, /'force-reload',\s*'menu\.forceReload',\s*shortcutLabel\('Ctrl',\s*'Alt',\s*'Shift',\s*'R'\)/)
    assert.match(menuBarSrc, /'force-reload',\s*'menu\.forceReload',\s*shortcutLabel\('Ctrl',\s*'Alt',\s*'R'\)/)
  }

  console.log('editor command bridge unit & structural tests: ok')
}

await run()
