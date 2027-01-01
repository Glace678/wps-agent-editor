import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { setLanguage } from '../src/lib/i18n'
import { t } from '../src/lib/i18n/translate'
import { AppError } from '../src/platform/app-error'
import { alertDialog, configureDialogHandlers } from '../src/platform/dialogs'
import {
  formatBinarySaveError,
  handleBinaryDocSave,
  isSaveCancelledError,
  type BinaryDocKind,
} from '../src/lightweight-office/utils/binary-doc-save'
import type { ShortcutHandlerMap } from '../src/lib/office-shortcuts/types'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function main() {
  setLanguage('en')

  // 1. Rejected save on Word/Excel/Presentation alerts user with localized message + detail
  for (const kind of ['word', 'excel', 'slide'] as const) {
    const alerts: string[] = []
    const errors: Array<{ message: string; error: unknown }> = []
    const cause = new Error(`EACCES: read-only ${kind} file`)

    await handleBinaryDocSave(
      () => Promise.reject(cause),
      {
        kind,
        t,
        alert: (message) => alerts.push(message),
        onError: (message, error) => errors.push({ message, error }),
      },
    )

    assert.equal(errors.length, 1, `${kind}: should log to console.error`)
    assert.equal(errors[0].message, 'Document save failed')
    assert.equal(errors[0].error, cause)
    assert.equal(alerts.length, 1, `${kind}: should show visible alert`)
    assert.ok(
      alerts[0].includes(t('recentFiles.errorOperationFailed')),
      `${kind}: alert must include localized fallback message`,
    )
    assert.ok(
      alerts[0].includes(`EACCES: read-only ${kind} file`),
      `${kind}: alert must include error detail`,
    )
  }

  // 2. AppError with messageKey resolves localized detail
  {
    const alerts: string[] = []
    const cause = new AppError({
      code: 'permission-denied',
      messageKey: 'errors.permission-denied',
      message: 'raw permission error',
    })
    await handleBinaryDocSave(
      () => Promise.reject(cause),
      {
        kind: 'word',
        t,
        alert: (message) => alerts.push(message),
        onError: () => undefined,
      },
    )
    assert.equal(alerts.length, 1)
    assert.equal(
      alerts[0],
      `${t('recentFiles.errorOperationFailed')}\n${t('errors.permission-denied')}`,
    )
  }

  // 3. Explicit user cancellations skip alerting while still logging
  const cancelledErrors: unknown[] = [
    new Error(t('errors.cancelled')),
    new AppError({ code: 'cancelled', messageKey: 'errors.cancelled', message: 'Cancelled' }),
    Object.assign(new Error('Save cancelled'), { code: 'save-cancelled' }),
    Object.assign(new Error('Aborted'), { name: 'AbortError' }),
  ]
  for (const cause of cancelledErrors) {
    assert.equal(isSaveCancelledError(cause, t('errors.cancelled')), true)
    const alerts: string[] = []
    const errors: unknown[] = []
    await handleBinaryDocSave(
      () => Promise.reject(cause),
      {
        kind: 'excel',
        t,
        alert: (message) => alerts.push(message),
        onError: (_message, error) => errors.push(error),
      },
    )
    assert.equal(errors.length, 1)
    assert.equal(alerts.length, 0, 'cancelled save must not trigger alert')
  }

  // 4. PDF save skips duplicate alert because use-pdf-save already alerts before rethrowing
  {
    const alerts: string[] = []
    const errors: unknown[] = []
    await handleBinaryDocSave(
      () => Promise.reject(new Error('disk full')),
      {
        kind: 'pdf',
        t,
        alert: (message) => alerts.push(message),
        onError: (_message, error) => errors.push(error),
      },
    )
    assert.equal(errors.length, 1)
    assert.equal(alerts.length, 0, 'pdf save must not duplicate alert')
  }

  // 5. Resolved save and null saveRef do not alert or log errors
  {
    const alerts: string[] = []
    const errors: unknown[] = []
    await handleBinaryDocSave(
      () => Promise.resolve(),
      {
        kind: 'word',
        t,
        alert: (message) => alerts.push(message),
        onError: (_message, error) => errors.push(error),
      },
    )
    assert.equal(handleBinaryDocSave(null, { kind: 'word', t }), undefined)
    assert.equal(alerts.length, 0)
    assert.equal(errors.length, 0)
  }

  // 6. Empty error falls back cleanly without trailing newline
  assert.equal(
    formatBinarySaveError(new Error(''), 'Save failed'),
    'Save failed',
  )
  assert.equal(
    formatBinarySaveError(null, 'Save failed'),
    'Save failed',
  )

  // 7. Structural check: useBinaryDocShortcuts delegates save to handleBinaryDocSave
  const source = fs.readFileSync(
    path.join(root, 'src/lightweight-office/document-shortcuts.tsx'),
    'utf8',
  )
  assert.match(source, /save:\s*\(\)\s*=>\s*\{\s*void handleBinaryDocSave\(saveRef\.current,\s*\{\s*kind,\s*t\s*\}\)/)
  assert.match(source, /undo:\s*\(invocation\)\s*=>\s*\{[\s\S]*?return undoRef\?\.current\?\.\(\)\s*\?\?\s*false/)
  assert.match(source, /redo:\s*\(invocation\)\s*=>\s*\{[\s\S]*?return redoRef\?\.current\?\.\(\)\s*\?\?\s*false/)

  // 8. Structural check: LightweightDocumentEditor wires undo/redo callbacks to PresentationViewer
  const editorSource = fs.readFileSync(
    path.join(root, 'src/lightweight-office/LightweightDocumentEditor.tsx'),
    'utf8',
  )
  assert.match(
    editorSource,
    /<PresentationViewer[\s\S]*?onRegisterUndo=\{handleRegisterUndo\}[\s\S]*?onRegisterRedo=\{handleRegisterRedo\}/,
    'LightweightDocumentEditor must pass onRegisterUndo and onRegisterRedo to PresentationViewer',
  )

  // 9. Structural check: PresentationViewer registers undo/redo callbacks and yields to editable targets
  const viewerSource = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/PresentationViewer.tsx'),
    'utf8',
  )
  assert.match(
    viewerSource,
    /onRegisterUndo\(handleUndo\)/,
    'PresentationViewer must register undo callback',
  )
  assert.match(
    viewerSource,
    /onRegisterRedo\(handleRedo\)/,
    'PresentationViewer must register redo callback',
  )
  assert.match(
    viewerSource,
    /!file\.canUndo[\s\S]*?isEditableTarget\(active\)/,
    'PresentationViewer undo handler must check file.canUndo and yield on isEditableTarget',
  )
  assert.match(
    viewerSource,
    /!file\.canRedo[\s\S]*?isEditableTarget\(active\)/,
    'PresentationViewer redo handler must check file.canRedo and yield on isEditableTarget',
  )

async function flushAsyncTasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function testUseBinaryDocShortcutsSaveAs(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const env: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const savedGlobals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(env)) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const originalConsoleError = console.error
  const loggedErrors: unknown[][] = []
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args)
  }

  const alerts: string[] = []
  configureDialogHandlers({
    alert: (message) => {
      alerts.push(message)
    },
  })

  try {
    const { act, createElement, useRef } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const shortcutsModulePath = '../src/lightweight-office/document-shortcuts'
    const officeShortcutsModulePath = '../src/lib/office-shortcuts'
    const { registerActiveEditorCommands, useBinaryDocShortcuts } = await import(shortcutsModulePath)
    const { invokeOfficeAction } = await import(officeShortcutsModulePath)

    const host = dom.window.document.getElementById('root')!
    const rootNode = createRoot(host)

    function Harness({
      kind,
      editorHandlers,
      onSaveError,
    }: {
      kind: BinaryDocKind
      editorHandlers?: ShortcutHandlerMap | null
      onSaveError?: (error: unknown) => void
    }) {
      const saveRef = useRef<(() => Promise<void>) | null>(null)
      const editorHandlersRef = useRef<ShortcutHandlerMap | null>(editorHandlers ?? null)
      editorHandlersRef.current = editorHandlers ?? null
      useBinaryDocShortcuts(
        kind,
        saveRef,
        undefined,
        undefined,
        undefined,
        undefined,
        editorHandlersRef,
        undefined,
        onSaveError,
      )
      return null
    }

    const mount = async (props: {
      kind: BinaryDocKind
      editorHandlers?: ShortcutHandlerMap | null
      onSaveError?: (error: unknown) => void
    }) => {
      await act(async () => {
        rootNode.render(createElement(Harness, props))
      })
    }

    try {
      // 10. Word delegated saveAs rejecting with disk/permission error shows alertDialog
      {
        alerts.length = 0
        loggedErrors.length = 0
        const permissionErr = new AppError({
          code: 'permission-denied',
          messageKey: 'errors.permission-denied',
          message: 'EACCES: read-only target',
        })
        await mount({
          kind: 'word',
          editorHandlers: {
            saveAs: () => Promise.reject(permissionErr),
          },
        })
        assert.equal(invokeOfficeAction('saveAs', { source: 'menu' }), true)
        await flushAsyncTasks()
        assert.equal(alerts.length, 1, 'word saveAs disk/permission error must show alertDialog')
        assert.equal(
          alerts[0],
          `${t('recentFiles.errorOperationFailed')}\n${t('errors.permission-denied')}`,
        )
        assert.equal(loggedErrors.length, 1, 'word saveAs rejection must be logged once without double logging')
      }

      // 11. Word delegated saveAs rejecting with user cancellation does not show alertDialog
      {
        alerts.length = 0
        loggedErrors.length = 0
        await mount({
          kind: 'word',
          editorHandlers: {
            saveAs: () => Promise.reject(new Error(t('errors.cancelled'))),
          },
        })
        assert.equal(invokeOfficeAction('saveAs', { source: 'keyboard' }), true)
        await flushAsyncTasks()
        assert.equal(alerts.length, 0, 'cancelled word saveAs must not show alertDialog')
      }

      // 12. Word delegated saveAs returning false remains unhandled without alerting
      {
        alerts.length = 0
        await mount({
          kind: 'word',
          editorHandlers: {
            saveAs: () => false,
          },
        })
        assert.equal(invokeOfficeAction('saveAs', { source: 'keyboard' }), false)
        await flushAsyncTasks()
        assert.equal(alerts.length, 0)
      }

      // 13. Excel active-editor saveAs rejecting with disk error shows alertDialog
      {
        alerts.length = 0
        loggedErrors.length = 0
        const diskErr = new Error('ENOSPC: no space left on device')
        const unregister = registerActiveEditorCommands({
          saveAs: () => Promise.reject(diskErr),
        })
        try {
          await mount({ kind: 'excel' })
          assert.equal(invokeOfficeAction('saveAs', { source: 'menu' }), true)
          await flushAsyncTasks()
          assert.equal(alerts.length, 1, 'excel saveAs disk error must show alertDialog')
          assert.ok(alerts[0].includes(t('recentFiles.errorOperationFailed')))
          assert.ok(alerts[0].includes('ENOSPC: no space left on device'))
        } finally {
          unregister()
        }
      }

      // 14. Excel active-editor saveAs rejecting with user cancellation does not show alertDialog
      {
        alerts.length = 0
        const unregister = registerActiveEditorCommands({
          saveAs: () => Promise.reject(new Error(t('errors.cancelled'))),
        })
        try {
          await mount({ kind: 'excel' })
          assert.equal(invokeOfficeAction('saveAs', { source: 'keyboard' }), true)
          await flushAsyncTasks()
          assert.equal(alerts.length, 0, 'cancelled excel saveAs must not show alertDialog')
        } finally {
          unregister()
        }
      }

      // 15. PDF saveAs already alerts inside use-pdf-save and must not produce a duplicate dialog
      {
        alerts.length = 0
        const unregister = registerActiveEditorCommands({
          saveAs: async () => {
            const pdfErr = new Error('PDF write failed')
            await alertDialog(pdfErr.message)
            throw pdfErr
          },
        })
        try {
          await mount({ kind: 'pdf' })
          assert.equal(invokeOfficeAction('saveAs', { source: 'menu' }), true)
          await flushAsyncTasks()
          assert.deepEqual(alerts, ['PDF write failed'], 'pdf saveAs must not show duplicate alertDialog')
        } finally {
          unregister()
        }
      }

      // 16. Slide saveAs preserves PresentationViewer inline error handling (no default alertDialog)
      {
        alerts.length = 0
        const unregister = registerActiveEditorCommands({
          saveAs: () => Promise.reject(new Error('slide write failed')),
        })
        try {
          await mount({ kind: 'slide' })
          assert.equal(invokeOfficeAction('saveAs', { source: 'menu' }), true)
          await flushAsyncTasks()
          assert.equal(alerts.length, 0, 'slide saveAs must not trigger default alertDialog')
        } finally {
          unregister()
        }
      }

      // 17. Custom onSaveError overrides default alertDialog for Word and Excel
      {
        alerts.length = 0
        const customErrors: unknown[] = []
        const wordErr = new Error('custom word err')
        await mount({
          kind: 'word',
          editorHandlers: {
            saveAs: () => Promise.reject(wordErr),
          },
          onSaveError: (error) => customErrors.push(error),
        })
        assert.equal(invokeOfficeAction('saveAs', { source: 'menu' }), true)
        await flushAsyncTasks()
        assert.deepEqual(customErrors, [wordErr])
        assert.equal(alerts.length, 0, 'custom onSaveError must override default alertDialog')
      }
    } finally {
      await act(async () => {
        rootNode.unmount()
      })
    }
  } finally {
    configureDialogHandlers(undefined)
    console.error = originalConsoleError
    for (const [key, descriptor] of savedGlobals.entries()) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor)
      } else {
        delete (globalThis as Record<string, unknown>)[key]
      }
    }
    dom.window.close()
  }
}

  await testUseBinaryDocShortcutsSaveAs()
  await testPresentationInlineUndoAndEditMenuFocus()

  console.log('binary doc shortcuts save error handling and slide undo/redo wiring: ok')
}

async function testPresentationInlineUndoAndEditMenuFocus(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })

  class MockResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  const pointerEventCtor = dom.window.PointerEvent ?? dom.window.MouseEvent
  if (!dom.window.PointerEvent) {
    Object.defineProperty(dom.window, 'PointerEvent', {
      configurable: true,
      writable: true,
      value: pointerEventCtor,
    })
  }
  Object.defineProperty(dom.window, 'ResizeObserver', {
    configurable: true,
    writable: true,
    value: MockResizeObserver,
  })
  const pendingRafs = new Map<number, ReturnType<typeof setTimeout>>()
  let nextRafId = 1
  const raf = (cb: (time: number) => void): number => {
    const id = nextRafId++
    const timer = setTimeout(() => {
      pendingRafs.delete(id)
      cb(Date.now())
    }, 16)
    pendingRafs.set(id, timer)
    return id
  }
  const caf = (id: number): void => {
    const timer = pendingRafs.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      pendingRafs.delete(id)
    }
  }
  Object.defineProperty(dom.window, 'requestAnimationFrame', {
    configurable: true,
    writable: true,
    value: raf,
  })
  Object.defineProperty(dom.window, 'cancelAnimationFrame', {
    configurable: true,
    writable: true,
    value: caf,
  })

  const env: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: pointerEventCtor,
    FocusEvent: dom.window.FocusEvent,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: MockResizeObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const savedGlobals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(env)) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const flushUi = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 15))
    await new Promise((resolve) => setTimeout(resolve, 15))
  }

  const makeBuffer = (tag: number): ArrayBuffer => {
    const bytes = new Uint8Array(16)
    bytes.fill(tag)
    return bytes.buffer
  }

  try {
    const { act, createElement, useRef } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const appMenuBarModulePath = '../src/components/layout/AppMenuBar'
    const inlineFieldModulePath = '../src/lightweight-office/editors/PresentationInlineField'
    const sessionModulePath = '../src/lightweight-office/utils/presentation-file-session'
    const constantsModulePath = '../src/lightweight-office/utils/presentation-viewer-constants'

    const { AppMenuBar } = await import(appMenuBarModulePath)
    const {
      PresentationInlineField,
      dispatchPresentationHistoryAction,
      usePresentationInlineField,
    } = await import(inlineFieldModulePath)
    const { PresentationFileSession } = await import(sessionModulePath)
    const { isEditableTarget } = await import(constantsModulePath)

    const slideRect = { left: 0, top: 0, width: 960, height: 540, right: 960, bottom: 540 }
    const viewer = {
      slideWidth: 960,
      slideHeight: 540,
      presentationData: {
        width: 960,
        height: 540,
        slides: [{
          index: 0,
          nodes: [{
            id: 'shape-1',
            nodeType: 'shape',
            position: { x: 50, y: 50 },
            size: { w: 300, h: 100 },
            textBody: {
              paragraphs: [{ runs: [{ text: 'Original title' }] }],
            },
          }],
        }],
        masters: new Map(),
        layouts: new Map(),
        themes: new Map(),
        slideToLayout: new Map(),
        layoutToMaster: new Map(),
        masterToTheme: new Map(),
        media: new Map(),
        charts: new Map(),
        isWps: false,
      },
    }

    type InlineFieldApi = ReturnType<typeof usePresentationInlineField>

    const file = new PresentationFileSession('/workspace/inline-menu-undo.pptx')
    file.open()
    file.bytes = makeBuffer(1)
    file.setSlideState(0, 1)

    let commitMode: 'succeed' | 'fail' | 'defer' = 'succeed'
    let releaseDeferredCommit: (() => void) | null = null
    let committedToSlide = false
    const executedOps: Array<{ type: string; text?: string }> = []
    let latestField: InlineFieldApi | null = null
    let slideEl: HTMLDivElement | null = null
    let stageEl: HTMLDivElement | null = null

    const executeEditOperation = async (op: { type: string; text?: string }) => {
      executedOps.push(op)
      if (commitMode === 'fail') {
        return null
      }
      if (commitMode === 'defer') {
        await new Promise<void>((resolve) => {
          releaseDeferredCommit = resolve
        })
      }
      const result = await file.edit(
        op as import('../src/types/presentation').PresentationEditOperation,
        async () => ({
          data: new Uint8Array(makeBuffer(2)),
          slideCount: 1,
          currentSlideIndex: 0,
          converter: 'powerpoint',
          normalizedWmfCount: 0,
        }),
        () => {
          committedToSlide = true
        },
        () => {},
      )
      return result
    }

    function Harness() {
      const viewerRef = useRef(viewer)
      viewerRef.current = viewer
      const slideHostRef = useRef<HTMLDivElement | null>(null)
      const stageFocusRef = useRef<HTMLDivElement | null>(null)
      const field = usePresentationInlineField({
        viewer,
        viewerRef,
        slideHostRef,
        stageFocusRef,
        file,
        currentSlide: 0,
        loading: false,
        editBusy: false,
        isPresenting: false,
        executeEditOperation,
      })
      latestField = field

      return createElement(
        'div',
        null,
        createElement(AppMenuBar, null),
        createElement(
          'div',
          {
            ref: (node: HTMLDivElement | null): void => {
              stageFocusRef.current = node
              stageEl = node
            },
            tabIndex: -1,
            'data-testid': 'presentation-viewer',
          },
          createElement('div', {
            ref: (node: HTMLDivElement | null): void => {
              slideHostRef.current = node
              if (node && !node.firstElementChild) {
                const wrapper = document.createElement('div')
                const slide = document.createElement('div')
                slide.getBoundingClientRect = () => ({
                  ...slideRect,
                  x: slideRect.left,
                  y: slideRect.top,
                  toJSON: () => ({}),
                })
                wrapper.appendChild(slide)
                node.appendChild(wrapper)
                slideEl = slide
              }
            },
            onMouseDown: field.onSlideHostMouseDown,
          }),
          createElement(PresentationInlineField, { field }),
        ),
      )
    }

    const host = dom.window.document.getElementById('root')!
    const rootNode = createRoot(host)

    const openInlineWithDraft = async (draftText: string): Promise<HTMLTextAreaElement> => {
      await act(async () => {
        latestField?.onSlideHostMouseDown({
          clientX: 100,
          clientY: 80,
          target: slideEl,
          preventDefault() {},
        } as unknown as import('react').MouseEvent<HTMLDivElement>)
      })
      const textarea = host.querySelector('[data-presentation-inline-edit] textarea') as HTMLTextAreaElement | null
      assert.ok(textarea, 'inline textarea should mount')
      await act(async () => {
        textarea.focus()
        latestField?.change(draftText)
      })
      assert.ok(document.activeElement === textarea, 'inline textarea must be focused')
      assert.equal(latestField?.hasDraft(), true)
      return textarea
    }

    const pendingHistoryRef: { current: { file: typeof file; promise: Promise<void> } | null } = { current: null }
    let slideHistoryUndoCalls = 0
    let slideHistoryRedoCalls = 0
    const historyErrors: Array<{ action: string; error: unknown }> = []

    const triggerViewerUndo = (): boolean => {
      const active = document.activeElement
      const hasDraft = latestField?.hasDraft() ?? false
      if ((!hasDraft && !file.canUndo) || isEditableTarget(active)) {
        return false
      }
      return dispatchPresentationHistoryAction('undo', pendingHistoryRef, {
        file,
        getActiveFile: () => file,
        hasInlineDraft: () => latestField?.hasDraft() ?? false,
        commitInline: latestField ? latestField.commit : null,
        undo: async () => {
          slideHistoryUndoCalls += 1
          return Boolean(await file.undo())
        },
        redo: async () => {
          slideHistoryRedoCalls += 1
          return Boolean(await file.redo())
        },
        onError: (action: 'undo' | 'redo', error: unknown) => {
          historyErrors.push({ action, error })
        },
      })
    }

    const triggerViewerRedo = (): boolean => {
      const active = document.activeElement
      const hasDraft = latestField?.hasDraft() ?? false
      if ((!hasDraft && !file.canRedo) || isEditableTarget(active)) {
        return false
      }
      return dispatchPresentationHistoryAction('redo', pendingHistoryRef, {
        file,
        getActiveFile: () => file,
        hasInlineDraft: () => latestField?.hasDraft() ?? false,
        commitInline: latestField ? latestField.commit : null,
        undo: async () => {
          slideHistoryUndoCalls += 1
          return Boolean(await file.undo())
        },
        redo: async () => {
          slideHistoryRedoCalls += 1
          return Boolean(await file.redo())
        },
        onError: (action: 'undo' | 'redo', error: unknown) => {
          historyErrors.push({ action, error })
        },
      })
    }

    try {
      await act(async () => {
        rootNode.render(createElement(Harness))
      })

      // Scenario 1: Open Edit menu from inline textarea, cancel via Escape and trigger click -> focus returns to textarea, draft intact, Ctrl+Z yields to native undo
      {
        const textarea = await openInlineWithDraft('Draft before Edit menu')
        const editTrigger = host.querySelector('[data-testid="app-menu-edit"]') as HTMLButtonElement | null
        assert.ok(editTrigger, 'Edit menu trigger must render')
        assert.equal(editTrigger.getAttribute('data-preserve-inline-focus'), 'true')

        // Open Edit menu via click
        await act(async () => {
          editTrigger.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
        })
        await act(async () => {
          await flushUi()
        })
        const editContent = document.body.querySelector('[data-testid="app-menu-content-edit"]') as HTMLElement | null
        assert.ok(editContent, 'Edit menu content should open')
        assert.equal(editContent.getAttribute('data-preserve-inline-focus'), 'true')

        // Cancel Edit menu via Escape
        await act(async () => {
          editContent.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        })
        await act(async () => {
          await flushUi()
        })
        assert.equal(document.body.querySelector('[data-testid="app-menu-content-edit"]'), null, 'Edit menu should close on Escape')
        assert.ok(
          document.activeElement === textarea,
          `cancelling Edit menu via Escape must restore focus to inline textarea (got ${document.activeElement?.tagName}, connected=${textarea.isConnected}, ops=${executedOps.length})`,
        )
        assert.equal(textarea.value, 'Draft before Edit menu')
        assert.equal(latestField?.hasDraft(), true)
        assert.equal(triggerViewerUndo(), false, 'Ctrl+Z after Edit menu cancel must yield to native textarea undo')
        assert.equal(slideHistoryUndoCalls, 0, 'slide history undo must not run when focus returned to inline textarea')

        // Re-open Edit menu and cancel by clicking Edit trigger again
        await act(async () => {
          editTrigger.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
        })
        await act(async () => {
          await flushUi()
        })
        assert.ok(document.body.querySelector('[data-testid="app-menu-content-edit"]'), 'Edit menu should re-open')
        await act(async () => {
          editTrigger.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
        })
        await act(async () => {
          await flushUi()
        })
        assert.equal(document.body.querySelector('[data-testid="app-menu-content-edit"]'), null, 'Edit menu should close on second trigger click')
        assert.ok(
          document.activeElement === textarea,
          `cancelling Edit menu via trigger click must restore focus to inline textarea (got ${document.activeElement?.tagName})`,
        )
        assert.equal(textarea.value, 'Draft before Edit menu')

        // Scenario 4: Open Edit menu, press ArrowRight to switch to adjacent View menu -> focus must stay in View menu, not pulled back to textarea
        await act(async () => {
          editTrigger.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
        })
        await act(async () => {
          await flushUi()
        })
        const openEditContent = document.body.querySelector('[data-testid="app-menu-content-edit"]') as HTMLElement | null
        assert.ok(openEditContent, 'Edit menu should open before ArrowRight')
        await act(async () => {
          openEditContent.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
        })
        await act(async () => {
          await flushUi()
        })
        const viewContent = document.body.querySelector('[data-testid="app-menu-content-view"]') as HTMLElement | null
        assert.ok(viewContent, 'ArrowRight from Edit menu must open adjacent View menu')
        assert.equal(document.body.querySelector('[data-testid="app-menu-content-edit"]'), null, 'Edit menu should close after ArrowRight')
        assert.ok(document.activeElement !== textarea, 'switching to adjacent menu must not pull focus back to inline textarea')

        // Close View menu cleanly before next scenarios
        await act(async () => {
          viewContent.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        })
        await act(async () => {
          await flushUi()
        })
      }

      // Scenario 3: Failed inline commit on handleUndo / handleRedo must NOT call undo/redo and must preserve draft
      {
        commitMode = 'fail'
        committedToSlide = false
        executedOps.length = 0
        slideHistoryUndoCalls = 0
        slideHistoryRedoCalls = 0

        const textarea = await openInlineWithDraft('Unsaved draft on failed commit')
        // Move focus to stage container without triggering onBlur commit
        await act(async () => {
          stageEl?.focus()
        })
        assert.ok(document.activeElement === stageEl, 'stage container should be focused')
        assert.equal(latestField?.hasDraft(), true)
        const opsBeforeHistoryTrigger = executedOps.length

        await act(async () => {
          assert.equal(triggerViewerUndo(), true, 'handleUndo should claim dangling draft even when canUndo is false')
          await flushUi()
        })
        assert.equal(executedOps.length, opsBeforeHistoryTrigger + 1, 'handleUndo must attempt inline.commit()')
        assert.equal(slideHistoryUndoCalls, 0, 'failed commit must not invoke slide undo()')
        assert.equal(textarea.isConnected, true, 'inline textarea must remain open after failed commit')
        assert.equal(textarea.value, 'Unsaved draft on failed commit', 'draft text must remain intact after failed commit')
        assert.equal(latestField?.hasDraft(), true)

        await act(async () => {
          assert.equal(triggerViewerRedo(), true, 'handleRedo should claim dangling draft')
          await flushUi()
        })
        assert.equal(executedOps.length, opsBeforeHistoryTrigger + 2, 'handleRedo must attempt inline.commit()')
        assert.equal(slideHistoryRedoCalls, 0, 'failed commit must not invoke slide redo()')
        assert.equal(textarea.value, 'Unsaved draft on failed commit', 'draft text must remain intact after failed redo commit')
        assert.equal(latestField?.hasDraft(), true)
      }

      // Scenario 2: Dangling uncommitted draft with focus on non-editable element -> handleUndo commits to slide history first, then undoes, with re-entrancy guard
      {
        commitMode = 'defer'
        committedToSlide = false
        executedOps.length = 0
        slideHistoryUndoCalls = 0
        slideHistoryRedoCalls = 0
        assert.equal(file.canUndo, false, 'precondition: file.canUndo starts false before first committed draft')

        const editTrigger = host.querySelector('[data-testid="app-menu-edit"]') as HTMLButtonElement | null
        assert.ok(editTrigger)
        await act(async () => {
          editTrigger.focus()
        })
        assert.ok(document.activeElement === editTrigger, 'Edit trigger should be focused')
        assert.equal(latestField?.hasDraft(), true)

        // Trigger undo twice while commit is in flight: must commit once and undo once (re-entrancy guard)
        await act(async () => {
          assert.equal(triggerViewerUndo(), true)
          assert.equal(triggerViewerUndo(), true, 'concurrent Ctrl+Z during in-flight commit must be absorbed')
          await flushUi()
        })
        assert.equal(executedOps.length, 1, 'inline.commit() must only be called once')
        assert.equal(slideHistoryUndoCalls, 0, 'slide undo must wait until inline.commit() resolves')

        await act(async () => {
          releaseDeferredCommit?.()
          await flushUi()
        })
        assert.equal(committedToSlide, true, 'dangling inline draft must be committed to slide history before undo')
        assert.equal(slideHistoryUndoCalls, 1, 'slide undo must run exactly once after commit succeeds')
        assert.equal(file.canRedo, true, 'committed draft must be preserved in redo stack after undo')
        assert.equal(historyErrors.length, 0)
      }
    } finally {
      file.close()
      await act(async () => {
        rootNode.unmount()
      })
    }
  } finally {
    for (const timer of pendingRafs.values()) {
      clearTimeout(timer)
    }
    pendingRafs.clear()
    for (const [key, descriptor] of savedGlobals.entries()) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor)
      } else {
        delete (globalThis as Record<string, unknown>)[key]
      }
    }
    dom.window.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
