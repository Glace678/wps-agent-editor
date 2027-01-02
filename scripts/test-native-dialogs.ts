import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { setLanguage } from '../src/lib/i18n'
import { t } from '../src/lib/i18n/translate'
import {
  alertDialog,
  configureDialogHandlers,
  configureTauriBindings,
  confirmDialog,
  desktopApi,
} from '../src/platform'
import {
  registerSaveConflictDialogHandler,
  resolveFileConflictChoice,
} from '../src/lightweight-office/utils/save-conflict'
import { handleBinaryDocSave } from '../src/lightweight-office/utils/binary-doc-save'
import type { FileStatInfo } from '../src/types/file'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeStat(overrides: Partial<FileStatInfo> = {}): FileStatInfo {
  return {
    exists: true,
    size: 100,
    modifiedAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    extension: 'txt',
    ...overrides,
  }
}

async function testDialogsDispatchPaths(): Promise<void> {
  // 1. Tauri runtime path -> invokes app_dialog_confirm and app_dialog_alert
  const invoked: Array<{ command: string; args: unknown }> = []
  configureDialogHandlers(undefined)
  configureTauriBindings({
    invoke: async <T,>(command: string, args?: unknown): Promise<T> => {
      invoked.push({ command, args })
      if (command === 'app_dialog_confirm') {
        const payload = args as { message?: string }
        return (payload.message === 'accept-me') as unknown as T
      }
      if (command === 'app_dialog_alert') {
        return { success: true } as unknown as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })
  try {
    assert.equal(await confirmDialog('accept-me', 'Confirm Title'), true)
    assert.equal(await confirmDialog('reject-me'), false)
    await alertDialog('Notice body', 'Notice Title')
    assert.deepEqual(invoked, [
      { command: 'app_dialog_confirm', args: { message: 'accept-me', title: 'Confirm Title' } },
      { command: 'app_dialog_confirm', args: { message: 'reject-me', title: undefined } },
      { command: 'app_dialog_alert', args: { message: 'Notice body', title: 'Notice Title' } },
    ])

    const doubleCalls: string[] = []
    configureDialogHandlers({
      confirm: async (message) => {
        doubleCalls.push(`confirm:${message}`)
        return true
      },
      alert: async (message) => {
        doubleCalls.push(`alert:${message}`)
      },
    })
    assert.equal(await confirmDialog('via-double'), true)
    await alertDialog('via-double-alert')
    assert.deepEqual(doubleCalls, ['confirm:via-double', 'alert:via-double-alert'])
    assert.equal(invoked.length, 3, 'test double must bypass Tauri invoke')
  } finally {
    configureDialogHandlers(undefined)
    configureTauriBindings(undefined)
  }

  // 2. Web fallback path when Tauri is unavailable
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const webCalls: string[] = []
  dom.window.confirm = (message?: string) => {
    webCalls.push(`window.confirm:${message ?? ''}`)
    return message === 'yes'
  }
  dom.window.alert = (message?: string) => {
    webCalls.push(`window.alert:${message ?? ''}`)
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: dom.window })
  try {
    assert.equal(await confirmDialog('yes'), true)
    assert.equal(await confirmDialog('no'), false)
    await alertDialog('web-alert')
    assert.deepEqual(webCalls, [
      'window.confirm:yes',
      'window.confirm:no',
      'window.alert:web-alert',
    ])
  } finally {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow)
    else delete (globalThis as Record<string, unknown>).window
    dom.window.close()
  }
}

async function testResolveFileConflictChoiceAsync(): Promise<void> {
  const reloadFallback = await resolveFileConflictChoice({
    fileName: 'doc.docx',
    filePath: '/tmp/doc.docx',
    confirm: async () => {
      await Promise.resolve()
      return true
    },
    conflictMessage: 'conflict',
  })
  assert.equal(reloadFallback, 'reload')

  const saveAsFallback = await resolveFileConflictChoice({
    fileName: 'doc.docx',
    filePath: '/tmp/doc.docx',
    confirm: async () => {
      await Promise.resolve()
      return false
    },
    conflictMessage: 'conflict',
  })
  assert.equal(saveAsFallback, 'save-as')

  let confirmCalled = 0
  const unregister = registerSaveConflictDialogHandler(async () => {
    await Promise.resolve()
    return 'overwrite'
  })
  try {
    const choice = await resolveFileConflictChoice({
      fileName: 'doc.docx',
      filePath: '/tmp/doc.docx',
      confirm: async () => {
        confirmCalled += 1
        return true
      },
      conflictMessage: 'conflict',
    })
    assert.equal(choice, 'overwrite')
    assert.equal(confirmCalled, 0)
  } finally {
    unregister()
  }
}

async function testHandleBinaryDocSaveAsync(): Promise<void> {
  setLanguage('en')

  const asyncAlerts: string[] = []
  await handleBinaryDocSave(
    () => Promise.reject(new Error('disk full')),
    {
      kind: 'excel',
      t,
      alert: async (message) => {
        await Promise.resolve()
        asyncAlerts.push(message)
      },
      onError: () => {},
    },
  )
  assert.equal(asyncAlerts.length, 1)
  assert.ok(asyncAlerts[0].includes('disk full'))

  const routedAlerts: string[] = []
  configureDialogHandlers({
    alert: async (message) => {
      routedAlerts.push(message)
    },
  })
  try {
    await handleBinaryDocSave(
      () => Promise.reject(new Error('permission denied')),
      { kind: 'word', t, onError: () => {} },
    )
    assert.equal(routedAlerts.length, 1)
    assert.ok(routedAlerts[0].includes('permission denied'))
  } finally {
    configureDialogHandlers(undefined)
  }
}

async function testTextEditorCloseAndExitReentrancyGuard(): Promise<void> {
  const dom = new JSDOM('<div id="host"></div>', { url: 'http://localhost/' })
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
  const globalMap: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    FocusEvent: dom.window.FocusEvent,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: PointerEventPolyfill,
    KeyboardEvent: dom.window.KeyboardEvent,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0))
      return 1
    },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const savedGlobals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(globalMap)) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const syntheticFile = '/tmp/synthetic-native-dialogs/notes.txt'
  let closeCalls = 0
  let quitCalls = 0
  const pendingConfirms: Array<(value: boolean) => void> = []

  configureTauriBindings({
    invoke: async <T,>(command: string, args?: unknown): Promise<T> => {
      if (command === 'documents_read_file') return new TextEncoder().encode('hello') as unknown as T
      if (command === 'files_stat') return makeStat({ size: 5 }) as unknown as T
      if (command === 'files_get_recent' || command === 'documents_list_fonts') return [] as unknown as T
      if (command === 'files_open') {
        const payload = (args ?? {}) as Record<string, unknown>
        return { path: String(payload.path), grantId: 'dialog-test-grant', recent: [] } as unknown as T
      }
      if (command === 'app_window_close') { closeCalls += 1; return { success: true } as unknown as T }
      if (command === 'app_quit') { quitCalls += 1; return { success: true } as unknown as T }
      if (command === 'app_dialog_confirm') {
        return new Promise<boolean>((resolve) => { pendingConfirms.push(resolve) }) as unknown as T
      }
      if (command === 'app_dialog_alert') return { success: true } as unknown as T
      return null as unknown as T
    },
  })
  desktopApi.files.registerGrant({ path: syntheticFile, grantId: 'dialog-test-grant' })

  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const textEditorPath = '../src/lightweight-office/editors/TextEditor'
  const { TextEditor } = await import(textEditorPath)
  const host = dom.window.document.querySelector('#host')!
  const root = createRoot(host)

  const flushAct = async () => {
    await act(async () => { await new Promise((resolve) => dom.window.setTimeout(resolve, 15)) })
  }
  const clickFileMenuItem = async (pattern: RegExp) => {
    const trigger = dom.window.document.querySelector('[data-testid="notepad-menu-file"]') as HTMLElement | null
    assert.ok(trigger, 'File menu trigger must exist')
    await act(async () => {
      trigger.dispatchEvent(new PointerEventPolyfill('pointerdown', { bubbles: true, button: 0 }) as unknown as Event)
      trigger.click()
    })
    await flushAct()
    const item = [...dom.window.document.querySelectorAll('[role="menuitem"]')]
      .find((el) => pattern.test(el.textContent?.trim() ?? ''))
    assert.ok(item, `Menu item matching ${pattern} must exist`)
    await act(async () => { ;(item as HTMLElement).click() })
    await flushAct()
  }

  try {
    await act(async () => {
      root.render(createElement(TextEditor, {
        filePath: syntheticFile, showTabBar: true,
        onReady: () => {}, onDirty: () => {}, onSaveSuccess: () => {}, onRegisterSave: () => {},
      }))
    })
    await flushAct()
    const textarea = dom.window.document.querySelector('textarea')
    assert.ok(textarea, 'TextEditor textarea must mount')
    const nativeSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set
    await act(async () => {
      nativeSetter?.call(textarea, 'unsaved edits')
      textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await flushAct()

    await clickFileMenuItem(/关闭窗口|Close window/i)
    await clickFileMenuItem(/关闭窗口|Close window/i)
    await clickFileMenuItem(/退出|Exit|Quit/i)
    assert.equal(pendingConfirms.length, 1, 're-entrant close/exit must not stack overlapping confirm dialogs')

    pendingConfirms.shift()!(false)
    await flushAct()
    assert.equal(closeCalls, 0)
    assert.equal(quitCalls, 0)

    await clickFileMenuItem(/退出|Exit|Quit/i)
    assert.equal(pendingConfirms.length, 1)
    pendingConfirms.shift()!(true)
    await flushAct()
    assert.equal(quitCalls, 1)
  } finally {
    await act(async () => { root.unmount() })
    desktopApi.files.forgetGrant(syntheticFile)
    configureTauriBindings(undefined)
    for (const [key, desc] of savedGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
}

function testNoDirectWindowDialogsInTargetModules(): void {
  // TODO(Wave 4D): add WordEditor.tsx, ExcelEditor.tsx, use-presentation-file-actions.ts,
  // use-pdf-save.ts, and PdfViewer.tsx once Wave 4D integrates #460 dialog callers.
  const targetFiles = [
    'src/lightweight-office/editors/CodeEditor.tsx',
    'src/lightweight-office/editors/TextEditor.tsx',
    'src/lightweight-office/utils/binary-doc-save.ts',
  ]
  for (const relPath of targetFiles) {
    const content = fs.readFileSync(path.join(root, relPath), 'utf8')
    assert.equal(/\bwindow\.(confirm|alert)\s*\(/.test(content), false, `${relPath} must not call window.confirm/alert directly`)
  }
}

async function main(): Promise<void> {
  await testDialogsDispatchPaths()
  await testResolveFileConflictChoiceAsync()
  await testHandleBinaryDocSaveAsync()
  await testTextEditorCloseAndExitReentrancyGuard()
  testNoDirectWindowDialogsInTargetModules()
  console.log('PASS  native dialog bridge, async conflict/save targets, and TextEditor close/exit re-entrancy guard')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
