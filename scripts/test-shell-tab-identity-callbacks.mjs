import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'

const spyRegistry = {
  renders: [],
  byKind: {
    text: [],
    code: [],
    pdf: [],
    word: [],
  },
}
globalThis.__shellTabCallbackSpy = spyRegistry

const STUB_EDITORS = new Map([
  ['src/lightweight-office/editors/TextEditor.tsx', { exportName: 'TextEditor', kind: 'text' }],
  ['src/lightweight-office/editors/CodeEditor.tsx', { exportName: 'CodeEditor', kind: 'code' }],
  ['src/lightweight-office/editors/PdfViewer.tsx', { exportName: 'PdfViewer', kind: 'pdf' }],
  ['src/lightweight-office/editors/WordEditor.tsx', { exportName: 'WordEditor', kind: 'word' }],
])

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) {
      return { format: 'module', shortCircuit: true, source: 'export default {}' }
    }
    for (const [suffix, spec] of STUB_EDITORS) {
      if (url.endsWith(suffix)) {
        const source = `
          import { createElement } from 'react'
          export function ${spec.exportName}(props) {
            const spy = globalThis.__shellTabCallbackSpy
            spy.renders.push({ kind: ${JSON.stringify(spec.kind)}, props })
            spy.byKind[${JSON.stringify(spec.kind)}].push(props)
            return createElement('div', { 'data-spy-editor': ${JSON.stringify(spec.kind)}, 'data-file-path': props.filePath })
          }
        `
        return { format: 'module', shortCircuit: true, source }
      }
    }
    return nextLoad(url, context)
  },
})

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const globals = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previous = new Map()
  for (const [key, value] of Object.entries(globals)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  return {
    dom,
    cleanup() {
      for (const [key, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete globalThis[key]
      }
      dom.window.close()
    },
  }
}

async function flushRender(act) {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

function getTabButtons(doc) {
  return [...doc.querySelectorAll('[data-testid="shell-document-tab-bar"] [role="tab"]')]
}

function getTabId(tabEl) {
  return tabEl.closest('[data-document-tab-id]')?.getAttribute('data-document-tab-id') ?? tabEl.getAttribute('data-document-tab-id')
}

function getTabCloseButton(tabEl) {
  const wrapper = tabEl.closest('[data-document-tab-id]') ?? tabEl
  return wrapper.querySelector('button:not([role="tab"])')
}

function isTabDirty(tabEl) {
  return getTabCloseButton(tabEl)?.querySelector('span.rounded-full') !== null
}

async function run() {
  const env = setupDom()
  let root = null
  try {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { useEditorStore } = await import('../src/stores/editor.store.ts')
    const { useFileSessionStore } = await import('../src/stores/file-session.store.ts')
    const { applySaveAsTabTransition } = await import('../src/lightweight-office/utils/save-as-guard.ts')
    const { TooltipProvider } = await import('../src/components/ui/tooltip.tsx')
    const { LightweightDocumentEditor } = await import('../src/lightweight-office/LightweightDocumentEditor.tsx')

    useFileSessionStore.setState({ hydrated: true, openFiles: [], activeFile: null })
    useEditorStore.getState().setCurrentFile(null)
    useEditorStore.getState().setIsDirty(false)
    useEditorStore.getState().setEditorReady(false)

    const host = document.getElementById('root')
    root = createRoot(host)

    await act(async () => {
      root.render(createElement(TooltipProvider, null, createElement(LightweightDocumentEditor)))
    })
    await flushRender(act)

    // -----------------------------------------------------------------------
    // 1. Close tab-1 (/ws/doc.md) and reopen same path as tab-2 (/ws/doc.md):
    //    late onDirty(), onSaveSuccess(), onSaveSuccess(other), onReady(),
    //    and onRegisterSave() from tab-1 must have zero effect on tab-2.
    // -----------------------------------------------------------------------
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/doc.md')
    })
    await flushRender(act)

    assert.equal(getTabButtons(document).length, 1, 'opening /ws/doc.md creates tab-1')
    const tab1Id = getTabId(getTabButtons(document)[0])
    assert.ok(tab1Id, 'tab-1 must have a data-document-tab-id')
    const tab1Props = spyRegistry.byKind.text.at(-1)
    assert.ok(tab1Props, 'TextEditor must have rendered for tab-1')
    assert.equal(tab1Props.filePath, '/ws/doc.md')

    // Close tab-1 via DocumentTabBar close button
    const closeBtn1 = getTabCloseButton(getTabButtons(document)[0])
    assert.ok(closeBtn1, 'tab-1 close button must exist')
    await act(async () => {
      closeBtn1.click()
    })
    await flushRender(act)
    assert.equal(getTabButtons(document).length, 0, 'closing tab-1 removes it from tab bar')
    assert.equal(useEditorStore.getState().currentFile, null)

    // Immediately reopen the exact same path as tab-2
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/doc.md')
    })
    await flushRender(act)

    assert.equal(getTabButtons(document).length, 1, 'reopening /ws/doc.md creates tab-2')
    const tab2Id = getTabId(getTabButtons(document)[0])
    assert.ok(tab2Id, 'tab-2 must have a data-document-tab-id')
    assert.notEqual(tab1Id, tab2Id, 'reopening the same path must mint a new unique tab.id')
    const tab2Props = spyRegistry.byKind.text.at(-1)
    assert.ok(tab2Props, 'TextEditor must have rendered for tab-2')
    assert.notEqual(tab1Props.onDirty, tab2Props.onDirty, 'tab-2 must receive a distinct onDirty bound to tab-2 id')
    assert.notEqual(tab1Props.onSaveSuccess, tab2Props.onSaveSuccess, 'tab-2 must receive a distinct onSaveSuccess bound to tab-2 id')
    assert.notEqual(tab1Props.onRegisterSave, tab2Props.onRegisterSave, 'tab-2 must receive a distinct onRegisterSave bound to tab-2 id')
    assert.notEqual(tab1Props.onReady, tab2Props.onReady, 'tab-2 must receive a distinct onReady bound to tab-2 id')

    // Late tab-1 onDirty() must NOT mark tab-2 dirty or flip global isDirty
    await act(async () => {
      tab1Props.onDirty()
    })
    assert.equal(useEditorStore.getState().isDirty, false, 'stale tab-1 onDirty must not set global isDirty')
    assert.equal(isTabDirty(getTabButtons(document)[0]), false, 'stale tab-1 onDirty must not mark tab-2 dirty')

    // Mark tab-2 dirty via tab-2's own callback
    await act(async () => {
      tab2Props.onDirty()
    })
    assert.equal(useEditorStore.getState().isDirty, true, 'tab-2 onDirty must set global isDirty')
    assert.equal(isTabDirty(getTabButtons(document)[0]), true, 'tab-2 onDirty must mark tab-2 dirty')

    // Late tab-1 onSaveSuccess() must NOT clear tab-2's dirty state
    await act(async () => {
      tab1Props.onSaveSuccess()
    })
    assert.equal(useEditorStore.getState().isDirty, true, 'stale tab-1 onSaveSuccess must not clear global isDirty')
    assert.equal(isTabDirty(getTabButtons(document)[0]), true, 'stale tab-1 onSaveSuccess must not clear tab-2 dirty flag')

    // Late tab-1 Save As onSaveSuccess('/ws/hijack.md') must NOT rename or clear tab-2
    await act(async () => {
      tab1Props.onSaveSuccess('/ws/hijack.md')
    })
    assert.equal(getTabButtons(document).length, 1)
    assert.match(getTabButtons(document)[0].textContent ?? '', /doc\.md/, 'stale tab-1 Save As must not rename tab-2')
    assert.equal(isTabDirty(getTabButtons(document)[0]), true, 'stale tab-1 Save As must not clear tab-2 dirty flag')
    assert.equal(useEditorStore.getState().isDirty, true)

    // Late tab-1 onReady() must NOT mark editorReady true; tab-2 onReady() must
    await act(async () => {
      useEditorStore.getState().setEditorReady(false)
      tab1Props.onReady()
    })
    assert.equal(useEditorStore.getState().editorReady, false, 'stale tab-1 onReady must be ignored')
    await act(async () => {
      tab2Props.onReady()
    })
    assert.equal(useEditorStore.getState().editorReady, true, 'active tab-2 onReady must set editorReady')

    // Register save handler for tab-2, then try overwriting and clearing with tab-1's callback
    let tab1SaveCalls = 0
    let tab2SaveCalls = 0
    await act(async () => {
      tab2Props.onRegisterSave(async () => {
        tab2SaveCalls += 1
        tab2Props.onSaveSuccess()
      })
      tab1Props.onRegisterSave(async () => {
        tab1SaveCalls += 1
      })
      tab1Props.onRegisterSave(null)
    })

    // Trigger Save via close-dirty-tab dialog -> Save button to prove tab-2's handler survived tab-1's stale calls
    await act(async () => {
      getTabCloseButton(getTabButtons(document)[0]).click()
    })
    await flushRender(act)
    const dialogButtons = [...document.querySelectorAll('[role="dialog"] button')]
    assert.ok(dialogButtons.length >= 2, 'closing dirty tab-2 must open save confirm dialog')
    // Save button is the primary confirm button (data-testid or last/primary button in SaveConfirmDialog)
    const saveDialogBtn = document.querySelector('[data-testid="save-confirm-save"]')
      ?? dialogButtons.find((btn) => /保存|Save/i.test(btn.textContent ?? '') && !/不保存|Don't/i.test(btn.textContent ?? ''))
    assert.ok(saveDialogBtn, 'SaveConfirmDialog Save button must exist')
    await act(async () => {
      saveDialogBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    await flushRender(act)
    assert.equal(tab1SaveCalls, 0, 'stale tab-1 save handler must never be registered or invoked')
    assert.equal(tab2SaveCalls, 1, 'tab-2 save handler must remain intact and be invoked on save-and-close')
    assert.equal(getTabButtons(document).length, 0, 'tab-2 closes cleanly after saving')

    // -----------------------------------------------------------------------
    // 2. Handler registration isolation for PDF (print/undo/redo/selectAll/copy)
    //    and Word (wordShortcuts) across close & reopen of same path.
    // -----------------------------------------------------------------------
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/sample.pdf')
    })
    await flushRender(act)
    const pdf1 = spyRegistry.byKind.pdf.at(-1)
    assert.ok(pdf1, 'PdfViewer must render for pdf-1')

    await act(async () => {
      getTabCloseButton(getTabButtons(document)[0]).click()
    })
    await flushRender(act)

    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/sample.pdf')
    })
    await flushRender(act)
    const pdf2 = spyRegistry.byKind.pdf.at(-1)
    assert.ok(pdf2, 'PdfViewer must render for pdf-2')

    const pdf2Calls = { print: 0, undo: 0, redo: 0, selectAll: 0, copy: 0 }
    await act(async () => {
      pdf2.onRegisterPrint(() => { pdf2Calls.print += 1 })
      pdf2.onRegisterUndo(() => { pdf2Calls.undo += 1; return true })
      pdf2.onRegisterRedo(() => { pdf2Calls.redo += 1; return true })
      pdf2.onRegisterSelectAll(() => { pdf2Calls.selectAll += 1; return true })
      pdf2.onRegisterCopy(() => { pdf2Calls.copy += 1; return true })
      // Stale pdf1 attempts to hijack or clear all handlers
      pdf1.onRegisterPrint(() => { assert.fail('stale pdf1 print handler must not run') })
      pdf1.onRegisterPrint(null)
      pdf1.onRegisterUndo(() => { assert.fail('stale pdf1 undo handler must not run'); return true })
      pdf1.onRegisterUndo(null)
      pdf1.onRegisterRedo(() => { assert.fail('stale pdf1 redo handler must not run'); return true })
      pdf1.onRegisterRedo(null)
      pdf1.onRegisterSelectAll(() => { assert.fail('stale pdf1 selectAll handler must not run'); return true })
      pdf1.onRegisterSelectAll(null)
      pdf1.onRegisterCopy(() => { assert.fail('stale pdf1 copy handler must not run'); return true })
      pdf1.onRegisterCopy(null)
      useEditorStore.getState().setEditorReady(false)
      pdf1.onReady()
    })
    assert.equal(useEditorStore.getState().editorReady, false, 'stale pdf1 onReady must be ignored')
    await act(async () => {
      pdf2.onReady()
    })
    assert.equal(useEditorStore.getState().editorReady, true, 'active pdf2 onReady must succeed')

    // Close pdf-2
    await act(async () => {
      getTabCloseButton(getTabButtons(document)[0]).click()
    })
    await flushRender(act)

    // Word shortcuts registration isolation
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/sample.docx')
    })
    await flushRender(act)
    const word1 = spyRegistry.byKind.word.at(-1)
    assert.ok(word1, 'WordEditor must render for word-1')

    await act(async () => {
      getTabCloseButton(getTabButtons(document)[0]).click()
    })
    await flushRender(act)

    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/sample.docx')
    })
    await flushRender(act)
    const word2 = spyRegistry.byKind.word.at(-1)
    assert.ok(word2, 'WordEditor must render for word-2')
    assert.notEqual(word1.onRegisterShortcuts, word2.onRegisterShortcuts)
    await act(async () => {
      word2.onRegisterShortcuts({ bold: () => true })
      word1.onRegisterShortcuts({ bold: () => false })
      word1.onRegisterShortcuts(null)
      getTabCloseButton(getTabButtons(document)[0]).click()
    })
    await flushRender(act)

    // -----------------------------------------------------------------------
    // 3. Normal single-tab edit, save, tab switch, and Save As (rename & merge)
    // -----------------------------------------------------------------------
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/alpha.md')
    })
    await flushRender(act)
    const alphaProps = spyRegistry.byKind.text.at(-1)

    // Edit -> dirty -> save -> clean
    await act(async () => {
      alphaProps.onDirty()
    })
    assert.equal(useEditorStore.getState().isDirty, true)
    assert.equal(isTabDirty(getTabButtons(document)[0]), true)

    await act(async () => {
      alphaProps.onSaveSuccess()
    })
    assert.equal(useEditorStore.getState().isDirty, false)
    assert.equal(isTabDirty(getTabButtons(document)[0]), false)

    // Open second tab /ws/beta.md while alpha.md is clean, then switch back and forth
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/beta.md')
    })
    await flushRender(act)
    assert.equal(getTabButtons(document).length, 2, 'two tabs must be open')
    assert.equal(useEditorStore.getState().currentFile, '/ws/beta.md')
    assert.equal(useEditorStore.getState().isDirty, false, 'beta.md starts clean')

    // Click alpha.md tab -> switches cleanly
    await act(async () => {
      getTabButtons(document)[0].click()
    })
    await flushRender(act)
    assert.equal(useEditorStore.getState().currentFile, '/ws/alpha.md')
    assert.equal(useEditorStore.getState().isDirty, false)

    // Mark alpha.md dirty, then Save As in-place: /ws/alpha.md -> /ws/alpha-renamed.md
    const alphaActiveProps = spyRegistry.byKind.text.at(-1)
    await act(async () => {
      alphaActiveProps.onDirty()
    })
    assert.equal(useEditorStore.getState().isDirty, true)
    assert.equal(isTabDirty(getTabButtons(document)[0]), true)

    await act(async () => {
      alphaActiveProps.onSaveSuccess('/ws/alpha-renamed.md')
      useEditorStore.getState().setCurrentFile('/ws/alpha-renamed.md')
    })
    await flushRender(act)
    assert.equal(getTabButtons(document).length, 2, 'in-place Save As keeps 2 tabs')
    assert.match(getTabButtons(document)[0].textContent ?? '', /alpha-renamed\.md/)
    assert.equal(isTabDirty(getTabButtons(document)[0]), false, 'in-place Save As clears dirty flag')
    assert.equal(useEditorStore.getState().isDirty, false)

    // Save As merge: dirty /ws/alpha-renamed.md -> existing clean /ws/beta.md
    const renamedProps = spyRegistry.byKind.text.at(-1)
    await act(async () => {
      renamedProps.onDirty()
    })
    assert.equal(useEditorStore.getState().isDirty, true)

    await act(async () => {
      renamedProps.onSaveSuccess('/ws/beta.md')
      useEditorStore.getState().setCurrentFile('/ws/beta.md')
    })
    await flushRender(act)
    assert.equal(getTabButtons(document).length, 1, 'Save As into existing clean tab merges tabs')
    assert.match(getTabButtons(document)[0].textContent ?? '', /beta\.md/)
    assert.equal(isTabDirty(getTabButtons(document)[0]), false, 'merged target tab is clean')
    assert.equal(useEditorStore.getState().isDirty, false)

    // -----------------------------------------------------------------------
    // 4. applySaveAsTabTransition with explicit sourceTabId never falls back to path
    // -----------------------------------------------------------------------
    const draftRevisions = new Map([['tab-2', 4]])
    const noFallback = applySaveAsTabTransition({
      tabs: [{ id: 'tab-2', path: '/ws/doc.md', name: 'doc.md', kind: 'text', dirty: true }],
      currentFile: '/ws/doc.md',
      sourceTabId: 'tab-1',
      savedPath: '/ws/other.md',
      draftRevisions,
    })
    assert.equal(noFallback.tabs.length, 1)
    assert.equal(noFallback.tabs[0].id, 'tab-2')
    assert.equal(noFallback.tabs[0].path, '/ws/doc.md', 'closed sourceTabId must not rename tab-2 via path fallback')
    assert.equal(noFallback.tabs[0].dirty, true)
    assert.equal(draftRevisions.get('tab-2'), 4)

    console.log('shell tab-id callback isolation tests passed')
  } finally {
    if (root) {
      const { act } = await import('react')
      await act(async () => {
        root.unmount()
      })
    }
    hooks.deregister()
    delete globalThis.__shellTabCallbackSpy
    env.cleanup()
  }
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
