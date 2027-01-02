import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { JSDOM } from 'jsdom'

const originalLoad = (Module as unknown as { _load: (...args: unknown[]) => unknown })._load
;(Module as unknown as { _load: (...args: unknown[]) => unknown })._load = function patchedLoad(
  request: unknown,
  parent: unknown,
  isMain: unknown,
) {
  if (typeof request === 'string' && request.endsWith('.css')) {
    return {}
  }
  return originalLoad.call(this, request, parent, isMain)
}

function createDomEnv() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  let nextRaf = 1
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    DOMParser: dom.window.DOMParser,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTableElement: dom.window.HTMLTableElement,
    HTMLTableCellElement: dom.window.HTMLTableCellElement,
    HTMLTableColElement: dom.window.HTMLTableColElement,
    HTMLTableRowElement: dom.window.HTMLTableRowElement,
    HTMLTableSectionElement: dom.window.HTMLTableSectionElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const id = nextRaf++
      queueMicrotask(() => cb(Date.now()))
      return id
    },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = new Map<string, PropertyDescriptor | undefined>()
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

function statRealFile(filePath: string) {
  try {
    const info = fs.statSync(filePath)
    return {
      exists: true,
      isDirectory: info.isDirectory(),
      size: info.size,
      modifiedAt: Math.trunc(info.mtimeMs),
      createdAt: Math.trunc(info.birthtimeMs),
      extension: path.extname(filePath).replace(/^\./, '').toLowerCase(),
    }
  } catch {
    return {
      exists: false,
      isDirectory: false,
      size: 0,
      modifiedAt: 0,
      createdAt: 0,
      extension: path.extname(filePath).replace(/^\./, '').toLowerCase(),
    }
  }
}

function writeExternalFile(filePath: string, content: string, bumpMs = 5_000) {
  fs.writeFileSync(filePath, content, 'utf8')
  const stat = fs.statSync(filePath)
  const nextSec = (stat.mtimeMs + bumpMs) / 1000
  fs.utimesSync(filePath, nextSec, nextSec)
}

async function flushTicks(count = 6) {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-text-bridge-'))
  const env = createDomEnv()

  const { AppError, desktopApi } = await import('../../src/platform/index.ts')
  const { documentBridge } = await import('../../src/lightweight-office/agent/document-bridge.ts')
  const { invalidatePreparedFileCache } = await import('../../src/lightweight-office/utils/file-io.ts')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const textEditorModule = await import('../../src/lightweight-office/editors/TextEditor.tsx')
  const { TextEditor } = textEditorModule
  const resolveTextEditorBridgePath = (
    textEditorModule as {
      resolveTextEditorBridgePath?: (p: string | null, name: string) => string
    }
  ).resolveTextEditorBridgePath

  const origFiles = { ...desktopApi.files }
  const origDocs = { ...desktopApi.documents }

  let confirmResponse = true
  env.window.confirm = () => confirmResponse

  desktopApi.files.stat = async (p: string) => statRealFile(p)
  desktopApi.files.open = async (p: string) => ({ path: p, grantId: 'tmp', recent: [] })
  desktopApi.files.getRecent = async () => []
  desktopApi.documents.readFile = async (p: string) => new Uint8Array(fs.readFileSync(p))
  desktopApi.documents.saveText = async (
    p: string,
    content: string,
    _encoding?: string,
    options?: { expectedBaseline?: { modifiedAtMs: number; size: number } | null; forceOverwrite?: boolean },
  ) => {
    if (!options?.forceOverwrite && options?.expectedBaseline) {
      const current = statRealFile(p)
      if (
        !current.exists
        || current.size !== options.expectedBaseline.size
        || current.modifiedAt !== options.expectedBaseline.modifiedAtMs
      ) {
        throw new AppError({
          code: 'file-conflict',
          message: 'File was modified externally since it was loaded',
          details: { modifiedAt: current.modifiedAt, size: current.size, exists: current.exists },
        })
      }
    }
    fs.writeFileSync(p, content, 'utf8')
    return { success: true }
  }

  const container = document.getElementById('root')!
  const root = createRoot(container)
  let registeredSave: (() => Promise<void>) | null = null

  const renderText = async (filePath: string, showTabBar: boolean) => {
    await act(async () => {
      root.render(
        createElement(TextEditor, {
          filePath,
          showTabBar,
          onReady: () => {},
          onDirty: () => {},
          onSaveSuccess: () => {},
          onRegisterSave: (fn) => {
            registeredSave = fn
          },
        }),
      )
      await flushTicks(8)
    })
  }

  const editTextarea = async (nextValue: string) => {
    const textarea = container.querySelector('textarea')
    assert.ok(textarea, 'TextEditor textarea should be mounted')
    const nativeSetter = Object.getOwnPropertyDescriptor(
      env.window.HTMLTextAreaElement.prototype,
      'value',
    )?.set
    await act(async () => {
      nativeSetter?.call(textarea, nextValue)
      textarea.dispatchEvent(new env.window.Event('input', { bubbles: true }))
      await flushTicks(3)
    })
  }

  try {
    // Pure helper contract
    assert.equal(
      typeof resolveTextEditorBridgePath,
      'function',
      'resolveTextEditorBridgePath must be exported from TextEditor.tsx',
    )
    assert.equal(resolveTextEditorBridgePath!('/tmp/note.txt', 'note.txt'), '/tmp/note.txt')
    assert.equal(resolveTextEditorBridgePath!(null, '无标题'), '无标题')
    assert.equal(resolveTextEditorBridgePath!(null, 'Untitled.md'), 'Untitled.md')
    assert.equal(resolveTextEditorBridgePath!(null, ''), 'Untitled.txt')

    // -----------------------------------------------------------------------
    // [CASE-09] 9A: Untitled tab first keystroke keeps runId valid without
    // STALE_DOCUMENT_TARGET.
    // -----------------------------------------------------------------------
    invalidatePreparedFileCache()
    const fileA = path.join(tmpDir, 'base-a.txt')
    fs.writeFileSync(fileA, 'base content', 'utf8')
    await renderText(fileA, true)

    const tabBar = container.querySelector('[data-testid="notepad-document-tab-bar"]')
    assert.ok(tabBar, 'DocumentTabBar should be mounted when showTabBar=true')
    const newTabButton = tabBar.querySelector('button[data-testid="notepad-document-tab-bar-new"]')
      ?? Array.from(tabBar.querySelectorAll('button')).at(-1)
    assert.ok(newTabButton, 'New tab button should exist in DocumentTabBar')

    await act(async () => {
      ;(newTabButton as HTMLButtonElement).click()
      await flushTicks(6)
    })

    const untitledPathAfterCreate = documentBridge.getState().filePath
    assert.ok(untitledPathAfterCreate, 'Untitled tab should register a bridge path')

    // Switch back to fileA tab and then return to the untitled tab to exercise restoreTab.
    const tabButtons = Array.from(tabBar.querySelectorAll('[role="tab"]')) as HTMLElement[]
    assert.ok(tabButtons.length >= 2, 'Should have both fileA and untitled tabs')
    await act(async () => {
      tabButtons[0].click()
      await flushTicks(4)
    })
    await act(async () => {
      tabButtons[1].click()
      await flushTicks(4)
    })

    const untitledPathAfterRestore = documentBridge.getState().filePath
    assert.equal(
      untitledPathAfterRestore,
      untitledPathAfterCreate,
      '9A: resetDocument and restoreTab must register the exact same bridge path for an untitled tab',
    )

    documentBridge.beginRun('run-9a', untitledPathAfterRestore)
    await editTextarea('first keystroke')

    assert.equal(
      documentBridge.getState().filePath,
      untitledPathAfterRestore,
      '9A: first keystroke via syncBridge must preserve the untitled tab bridge path',
    )
    const read9A = (await documentBridge.execute({
      action: 'readDocument',
      runId: 'run-9a',
      operationId: 'op-9a-read',
    })) as { success?: boolean; stale?: boolean; error?: string; content?: string }
    assert.notEqual(
      read9A?.error,
      'STALE_DOCUMENT_TARGET',
      '9A: untitled tab first keystroke must not invalidate active runId with STALE_DOCUMENT_TARGET',
    )
    assert.equal(read9A?.content, 'first keystroke')
    documentBridge.endRun('run-9a')

    // -----------------------------------------------------------------------
    // [CASE-09] 9B: Save-conflict reload on active tab bumps revision and
    // rejects stale agent writes.
    // -----------------------------------------------------------------------
    invalidatePreparedFileCache()
    const fileB = path.join(tmpDir, 'conflict-b.txt')
    fs.writeFileSync(fileB, 'disk-v1', 'utf8')
    await renderText(fileB, false)
    assert.ok(registeredSave, 'TextEditor should register save handler')

    const revBeforeReload = documentBridge.getState().revision
    documentBridge.beginRun('run-9b', fileB)

    // External disk edit while the user triggers save and chooses Reload.
    writeExternalFile(fileB, 'disk-v2-external', 10_000)
    confirmResponse = true
    await act(async () => {
      await registeredSave!()
      await flushTicks(4)
    })

    const stateAfterReload = documentBridge.getState()
    assert.equal(stateAfterReload.plainText, 'disk-v2-external')
    assert.equal(
      stateAfterReload.revision,
      revBeforeReload + 1,
      '9B: active-tab save-conflict reload must increment documentBridge revision',
    )

    const staleWrite9B = (await documentBridge.execute({
      action: 'replaceText',
      search: 'disk-v2-external',
      replace: 'stale-agent-write',
      runId: 'run-9b',
      operationId: 'op-9b-stale',
      baseRevision: revBeforeReload,
    })) as { success: boolean; error?: string }
    assert.equal(staleWrite9B.success, false, '9B: stale agent write after reload must be rejected')
    assert.match(
      staleWrite9B.error ?? '',
      /Document revision conflict/,
      '9B: stale agent write must report a document revision conflict',
    )
    documentBridge.endRun('run-9b')

    // -----------------------------------------------------------------------
    // [CASE-09] 9C: 450 ms table history debounce does not bump revision or
    // trigger false conflicts.
    // -----------------------------------------------------------------------
    invalidatePreparedFileCache()
    const fileC = path.join(tmpDir, 'table-c.md')
    fs.writeFileSync(
      fileC,
      ['| ColA | ColB |', '| --- | --- |', '| cell1 | cell2 |'].join('\n'),
      'utf8',
    )
    await renderText(fileC, false)

    // Switch Markdown view from syntax to formatted via the view mode control.
    const viewSelect = container.querySelector('[data-testid="notepad-status-view-mode"]') as HTMLButtonElement | null
    assert.ok(viewSelect, 'MarkdownViewModeSelect trigger should be rendered for .md files')
    await act(async () => {
      viewSelect.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await flushTicks(4)
    })
    const formattedOption = Array.from(
      document.querySelectorAll('[role="menuitemcheckbox"], [role="menuitemradio"], [role="menuitem"]'),
    ).find((el) => /formatted|格式化/i.test(el.textContent ?? '')) as HTMLElement | undefined
    assert.ok(formattedOption, 'Formatted view option should be available')
    await act(async () => {
      formattedOption.click()
      await flushTicks(6)
    })

    const preview = container.querySelector('[data-testid="text-editor-formatted-view"]')
    assert.ok(preview, 'Formatted markdown view should be mounted')
    const firstTd = preview.querySelector('tbody td') as HTMLTableCellElement | null
    assert.ok(firstTd, 'Rendered markdown table should contain a data cell')

    await act(async () => {
      firstTd.textContent = 'cell1-edited'
      firstTd.dispatchEvent(new env.window.Event('input', { bubbles: true }))
      await flushTicks(4)
    })

    const revAfterTableEdit = documentBridge.getState().revision
    assert.ok(revAfterTableEdit >= 1, '9C: table cell edit should sync once to documentBridge')
    assert.match(documentBridge.getState().plainText, /cell1-edited/)

    // Start an agent run right after the table edit, before the 450 ms debounce fires.
    documentBridge.beginRun('run-9c', fileC)

    // Wait past the 450 ms commitTableHistory debounce timer.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600))
      await flushTicks(4)
    })

    assert.equal(
      documentBridge.getState().revision,
      revAfterTableEdit,
      '9C: 450 ms commitTableHistory debounce must not bump documentBridge revision for unchanged text',
    )

    let agentWrite9C: { success: boolean; error?: string } = { success: false }
    await act(async () => {
      agentWrite9C = (await documentBridge.execute({
        action: 'replaceText',
        search: 'cell2',
        replace: 'cell2-agent',
        runId: 'run-9c',
        operationId: 'op-9c-write',
        baseRevision: revAfterTableEdit,
      })) as { success: boolean; error?: string }
      await flushTicks(2)
    })
    assert.equal(
      agentWrite9C.success,
      true,
      `9C: agent write after table debounce must not hit a false conflict (got: ${agentWrite9C.error ?? 'none'})`,
    )
    assert.match(documentBridge.getState().plainText, /cell2-agent/)
    documentBridge.endRun('run-9c')

    console.log('PASS  TextEditor bridge identity (9A), save-conflict reload revision (9B), and table debounce sync (9C)')
  } finally {
    await act(async () => {
      root.unmount()
      await flushTicks(2)
    })
    documentBridge.clear()
    Object.assign(desktopApi.files, origFiles)
    Object.assign(desktopApi.documents, origDocs)
    env.cleanup()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
