/**
 * Regression tests ensuring PDF export, PDF Save As cleanup, and sibling
 * editor grant cleanup never revoke document grants still referenced by any
 * open tab (active or background) in the current window.
 *
 * Run: TSX_TSCONFIG_PATH=tsconfig.web.json node --import tsx scripts/test-pdf-grant-release-open-tabs.ts
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import type { FileStatInfo } from '../src/types/file'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function statTempFile(filePath: string): FileStatInfo {
  const extension = path.extname(filePath).slice(1).toLowerCase()
  try {
    const info = fs.statSync(filePath)
    return {
      exists: true,
      size: info.size,
      modifiedAt: Math.trunc(info.mtimeMs),
      createdAt: Math.trunc(info.birthtimeMs),
      extension,
    }
  } catch {
    return { exists: false, size: 0, modifiedAt: 0, createdAt: 0, extension }
  }
}

function withPlatform<T>(platform: string, fn: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    value: { platform },
    configurable: true,
  })
  return fn().finally(() => {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous)
    else delete (globalThis as Record<string, unknown>).navigator
  })
}

function testSourceContracts(): void {
  const guardedFiles = [
    'src/lightweight-office/editors/use-pdf-save.ts',
    'src/lightweight-office/editors/CodeEditor.tsx',
    'src/lightweight-office/editors/use-notepad-recent.ts',
  ]
  for (const relPath of guardedFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
    assert.match(
      content,
      /\breleaseUnusedDocumentGrant\s*\(/,
      `${relPath} must use releaseUnusedDocumentGrant to guard grant cleanup against open tabs`,
    )
    assert.doesNotMatch(
      content,
      /\breleaseDocumentGrant\s*\(/,
      `${relPath} must not call raw releaseDocumentGrant directly`,
    )
  }
}

async function testGrantReleaseRuntime(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-pdf-grant-open-tabs-'))
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
    url: 'http://localhost/',
  })

  const savedGlobals: Array<[string, PropertyDescriptor | undefined]> = []
  const globalsToPatch: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(globalsToPatch)) {
    savedGlobals.push([key, Object.getOwnPropertyDescriptor(globalThis, key)])
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const { configureTauriBindings, desktopApi } = await import('../src/platform')
  const { AppError } = await import('../src/platform/app-error')
  const { forgetFileGrant, getFileGrantId, registerFileGrant } = await import('../src/platform/grants')
  const {
    isPathOpenInTabs,
    registerOpenTabsProvider,
    releaseUnusedDocumentGrant,
  } = await import('../src/lightweight-office/utils/save-as-guard')
  const { usePdfSave } = await import('../src/lightweight-office/editors/use-pdf-save')
  const { useEditorStore } = await import('../src/stores/editor.store')
  const { useFileSessionStore } = await import('../src/stores/file-session.store')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')

  const tabAPath = path.join(tempDir, 'tab-a.pdf')
  const tabBPath = path.join(tempDir, 'tab-b.pdf')
  const tabBPngPath = path.join(tempDir, 'tab-b.png')
  const closedCPath = path.join(tempDir, 'closed-c.pdf')
  const closedC2Path = path.join(tempDir, 'closed-c2.pdf')
  fs.writeFileSync(tabAPath, '%PDF-1.4 tab-a')
  fs.writeFileSync(tabBPath, '%PDF-1.4 tab-b')
  fs.writeFileSync(tabBPngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

  const originalAlert = dom.window.alert
  const originalConfirm = dom.window.confirm
  const originalWarn = console.warn
  dom.window.alert = () => {}
  dom.window.confirm = () => false
  console.warn = () => {}

  const grantToPath = new Map<string, string>()
  let nextSelectedTarget: { path: string; grantId: string } | null = null
  let failNextBinarySave = false
  let onBinarySaveHook: ((targetPath: string) => void) | null = null
  let selectDelay: { promise: Promise<{ path: string; grantId: string } | null> } | null = null

  const issueDocGrant = (targetPath: string, grantId: string) => {
    grantToPath.set(grantId, targetPath)
    registerFileGrant({ path: targetPath, grantId }, 'document')
  }

  configureTauriBindings({
    invoke: async <T,>(command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<T> => {
      if (command === 'files_stat') {
        const payload = (args ?? {}) as { path: string; grantId?: string }
        assert.ok(payload.grantId, `files_stat expected grantId for ${payload.path}`)
        return statTempFile(payload.path) as unknown as T
      }
      if (command === 'files_select_save_file') {
        if (selectDelay) {
          const pending = selectDelay.promise
          selectDelay = null
          const resolved = await pending
          if (resolved) grantToPath.set(resolved.grantId, resolved.path)
          return resolved as unknown as T
        }
        if (!nextSelectedTarget) return null as unknown as T
        grantToPath.set(nextSelectedTarget.grantId, nextSelectedTarget.path)
        return { path: nextSelectedTarget.path, grantId: nextSelectedTarget.grantId } as unknown as T
      }
      if (command === 'documents_save_binary') {
        const grantId = options?.headers?.['x-wae-grant-id'] ?? ''
        const target = grantToPath.get(grantId)
        assert.ok(target, `documents_save_binary expected valid grantId, got ${grantId}`)
        if (failNextBinarySave) {
          failNextBinarySave = false
          throw new Error('simulated disk write failure')
        }
        const bytes = args instanceof Uint8Array ? args : new Uint8Array(args as ArrayBuffer)
        fs.writeFileSync(target, Buffer.from(bytes))
        onBinarySaveHook?.(target)
        return undefined as unknown as T
      }
      if (command === 'files_open') {
        const payload = (args ?? {}) as { path: string }
        const openGrantId = `open-grant:${path.basename(payload.path)}`
        grantToPath.set(openGrantId, payload.path)
        return { path: payload.path, grantId: openGrantId, recent: [] } as unknown as T
      }
      if (command === 'documents_set_current_file') {
        return undefined as unknown as T
      }
      if (command === 'app_dialog_alert') {
        return undefined as unknown as T
      }
      if (command === 'app_dialog_confirm') {
        return false as unknown as T
      }
      throw new Error(`Unexpected Tauri command: ${command}`)
    },
  })

  const openTabs = [
    { id: 'tab-a', path: tabAPath, dirty: false },
    { id: 'tab-b', path: tabBPath, dirty: false },
    { id: 'tab-b-png', path: tabBPngPath, dirty: false },
  ]
  const unregisterOpenTabs = registerOpenTabsProvider(() => openTabs)
  useEditorStore.getState().setCurrentFile(tabAPath, 'tab-a.pdf')
  useFileSessionStore.getState().setDocuments([tabAPath, tabBPath, tabBPngPath], tabAPath)

  issueDocGrant(tabAPath, 'grant-tab-a')
  issueDocGrant(tabBPath, 'grant-tab-b')
  issueDocGrant(tabBPngPath, 'grant-tab-b-png')

  const rootEl = dom.window.document.querySelector('#host')!
  const reactRoot = createRoot(rootEl)

  let saveAsDoc: (() => Promise<void>) | null = null
  let exportDoc: ((options: { format: 'pdf' | 'png'; pageIndices: number[]; signal?: AbortSignal }) => Promise<void>) | null = null

  const mockClient = {
    isDegraded: false,
    pageCount: 1,
    save: async () => ({ data: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]).buffer }),
    extractPages: async () => ({ data: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]).buffer }),
    render: async () => ({ png: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).buffer }),
  }
  const clientRef = { current: mockClient as never }
  const dirtyRef = { current: true }
  const baselineRef = { current: statTempFile(tabAPath) as FileStatInfo | null }
  const editEpochRef = { current: 1 }
  const queuedEditsRef = { current: 0 }
  const mutationQueueRef = { current: Promise.resolve() }

  function Harness() {
    const api = usePdfSave({
      filePath: tabAPath,
      language: 'en',
      hasSignatures: false,
      clientRef,
      dirtyRef,
      baselineRef,
      editEpochRef,
      queuedEditsRef,
      mutationQueueRef,
      hasUncommittedText: () => false,
      discardFreshAnnotations: () => {},
      blurActiveTextEditor: () => {},
      flushBodyDrafts: () => {},
      preserveViewForReload: () => {},
      requestReload: () => {},
      onSaveSuccess: () => {},
      onRegisterSave: () => {},
    })
    saveAsDoc = api.saveAsDocument
    exportDoc = api.exportDocument
    return null
  }

  try {
    await act(async () => {
      reactRoot.render(createElement(Harness))
    })

    // (a1) Export PDF from tab A to open background tab B: B's grant must survive,
    //      and switching back to B allows stat + saveBinary without access-denied.
    nextSelectedTarget = { path: tabBPath, grantId: 'grant-tab-b-export' }
    await act(async () => {
      await exportDoc!({ format: 'pdf', pageIndices: [0] })
    })
    assert.ok(
      getFileGrantId(tabBPath),
      'background tab B document grant must be preserved after exporting PDF to B',
    )
    useEditorStore.getState().setCurrentFile(tabBPath, 'tab-b.pdf')
    const statAfterPdfExport = await desktopApi.files.stat(tabBPath)
    assert.equal(statAfterPdfExport.exists, true, 'switching back to B must be able to stat B')
    await desktopApi.documents.saveBinary(tabBPath, new Uint8Array([37, 80, 68, 70]).buffer)
    useEditorStore.getState().setCurrentFile(tabAPath, 'tab-a.pdf')

    // (a2) Export PNG from tab A to open background tab B (PNG): grant must survive.
    nextSelectedTarget = { path: tabBPngPath, grantId: 'grant-tab-b-png-export' }
    await act(async () => {
      await exportDoc!({ format: 'png', pageIndices: [0] })
    })
    assert.ok(
      getFileGrantId(tabBPngPath),
      'background tab PNG document grant must be preserved after exporting PNG to it',
    )
    const statAfterPngExport = await desktopApi.files.stat(tabBPngPath)
    assert.equal(statAfterPngExport.exists, true)

    // (b1) Save As from tab A to background tab B where disk write fails -> B's grant must survive.
    nextSelectedTarget = { path: tabBPath, grantId: 'grant-tab-b-save-fail' }
    failNextBinarySave = true
    await assert.rejects(
      async () => {
        await act(async () => {
          await saveAsDoc!()
        })
      },
      /simulated disk write failure/,
    )
    assert.ok(
      getFileGrantId(tabBPath),
      'background tab B document grant must survive a failed Save As targeting B',
    )
    const statAfterSaveFail = await desktopApi.files.stat(tabBPath)
    assert.equal(statAfterSaveFail.exists, true)

    // (b2) Save As from tab A to background tab B where concurrent edit aborts commitSaveAsTarget -> B's grant survives.
    nextSelectedTarget = { path: tabBPath, grantId: 'grant-tab-b-concurrent' }
    onBinarySaveHook = () => {
      editEpochRef.current += 1
    }
    await act(async () => {
      await saveAsDoc!()
    })
    onBinarySaveHook = null
    assert.ok(
      getFileGrantId(tabBPath),
      'background tab B document grant must survive Save As concurrent-edit bailout',
    )

    // (b3) Export aborted while selectSaveFile resolves late to background tab B -> B's grant survives.
    const abortController = new AbortController()
    let resolveLateSelect!: (value: { path: string; grantId: string } | null) => void
    selectDelay = {
      promise: new Promise((resolve) => {
        resolveLateSelect = resolve
      }),
    }
    await act(async () => {
      const abortedExport = exportDoc!({
        format: 'pdf',
        pageIndices: [0],
        signal: abortController.signal,
      })
      abortController.abort()
      await assert.rejects(abortedExport, /export|cancel/i)
    })
    resolveLateSelect({ path: tabBPath, grantId: 'grant-tab-b-late-abort' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.ok(
      getFileGrantId(tabBPath),
      'background tab B document grant must survive late-resolved aborted export selection',
    )

    // (c1) Export from tab A to an unopened new path C -> C's temporary grant MUST be released.
    nextSelectedTarget = { path: closedCPath, grantId: 'grant-closed-c' }
    await act(async () => {
      await exportDoc!({ format: 'pdf', pageIndices: [0] })
    })
    assert.equal(
      getFileGrantId(closedCPath),
      undefined,
      'temporary document grant for unopened export target C must be released',
    )
    await assert.rejects(
      () => desktopApi.files.stat(closedCPath),
      (error: unknown) => error instanceof AppError && error.code === 'access-denied',
      'reading unopened target C after grant release should throw access-denied',
    )

    // (c2) Failed Save As from tab A to unopened path C2 -> C2's temporary grant MUST be released.
    nextSelectedTarget = { path: closedC2Path, grantId: 'grant-closed-c2' }
    failNextBinarySave = true
    await assert.rejects(
      async () => {
        await act(async () => {
          await saveAsDoc!()
        })
      },
      /simulated disk write failure/,
    )
    assert.equal(
      getFileGrantId(closedC2Path),
      undefined,
      'temporary document grant for unopened failed Save As target C2 must be released',
    )

    // (d) Windows case-insensitive and mixed-slash background tab path matching + browse grant safety.
    await withPlatform('Win32', async () => {
      const winActive = 'C:\\Docs\\Active.pdf'
      const winBg = 'C:\\Docs\\Background.pdf'
      const winBgVariant = 'c:/docs/background.pdf'
      const winClosed = 'C:\\Docs\\Unopened.pdf'

      useEditorStore.getState().setCurrentFile(winActive)
      useFileSessionStore.getState().setDocuments([winActive, winBg], winActive)
      const unregisterWinTabs = registerOpenTabsProvider(() => [
        { id: 'win-a', path: winActive, dirty: false },
        { id: 'win-b', path: winBg, dirty: false },
      ])
      try {
        registerFileGrant({ path: winBg, grantId: 'win-browse-b' }, 'browse')
        registerFileGrant({ path: winBg, grantId: 'win-doc-b' }, 'document')
        registerFileGrant({ path: winClosed, grantId: 'win-doc-closed' }, 'document')

        assert.equal(isPathOpenInTabs(winBgVariant, winActive), true)
        assert.equal(releaseUnusedDocumentGrant(winBgVariant, winActive), false)
        assert.equal(
          getFileGrantId(winBg),
          'win-doc-b',
          'Windows case/slash variant targeting open background tab must preserve its document grant',
        )

        assert.equal(isPathOpenInTabs(winClosed, winActive), false)
        assert.equal(releaseUnusedDocumentGrant(winClosed, winActive), true)
        assert.equal(getFileGrantId(winClosed), undefined)
      } finally {
        unregisterWinTabs()
        forgetFileGrant(winBg)
        forgetFileGrant(winClosed)
      }
    })

    // (e) Without openTabsProviders, useFileSessionStore.openFiles alone still protects background tabs.
    unregisterOpenTabs()
    useEditorStore.getState().setCurrentFile(tabAPath, 'tab-a.pdf')
    useFileSessionStore.getState().setDocuments([tabAPath, tabBPath], tabAPath)
    issueDocGrant(tabBPath, 'grant-tab-b-session-only')
    assert.equal(isPathOpenInTabs(tabBPath, tabAPath), true)
    assert.equal(releaseUnusedDocumentGrant(tabBPath, tabAPath), false)
    assert.equal(getFileGrantId(tabBPath), 'grant-tab-b-session-only')
  } finally {
    unregisterOpenTabs()
    await act(async () => {
      reactRoot.unmount()
    })
    useEditorStore.getState().setCurrentFile(null)
    useFileSessionStore.getState().setDocuments([], null)
    forgetFileGrant(tabAPath)
    forgetFileGrant(tabBPath)
    forgetFileGrant(tabBPngPath)
    forgetFileGrant(closedCPath)
    forgetFileGrant(closedC2Path)
    dom.window.alert = originalAlert
    dom.window.confirm = originalConfirm
    console.warn = originalWarn
    dom.window.close()
    for (const [key, descriptor] of savedGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

async function run(): Promise<void> {
  testSourceContracts()
  await testGrantReleaseRuntime()
  console.log('pdf-grant-release-open-tabs tests passed')
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
