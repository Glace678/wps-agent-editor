/**
 * Unit and regression tests for Excel and PDF Save As callback alignment,
 * PDF concurrent-edit guard, and unified PDF saveAsDocument commit flow.
 *
 * Uses only synthetic temporary directories and files.
 * Run: TSX_TSCONFIG_PATH=tsconfig.web.json node --import tsx scripts/test-excel-pdf-save-as-sync.ts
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

function testSourceContracts(): void {
  const excelSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src/lightweight-office/editors/ExcelEditor.tsx'),
    'utf8',
  )
  const pdfViewerSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src/lightweight-office/editors/PdfViewer.tsx'),
    'utf8',
  )
  const pdfSaveSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src/lightweight-office/editors/use-pdf-save.ts'),
    'utf8',
  )

  // Requirement 1: onSaveSuccess accepts optional savedPath in all three declarations
  assert.match(
    excelSrc,
    /interface ExcelEditorProps\s*\{[\s\S]*?onSaveSuccess:\s*\(savedPath\?:\s*string\)\s*=>\s*void/,
    'ExcelEditorProps.onSaveSuccess must accept optional savedPath',
  )
  assert.match(
    pdfViewerSrc,
    /interface PdfViewerProps\s*\{[\s\S]*?onSaveSuccess:\s*\(savedPath\?:\s*string\)\s*=>\s*void/,
    'PdfViewerProps.onSaveSuccess must accept optional savedPath',
  )
  assert.match(
    pdfSaveSrc,
    /interface PdfSaveInputs\s*\{[\s\S]*?onSaveSuccess:\s*\(savedPath\?:\s*string\)\s*=>\s*void/,
    'PdfSaveInputs.onSaveSuccess must accept optional savedPath',
  )

  // Requirement 2: ExcelEditor calls onSaveSuccess(target) before setCurrentFile(target) when !overwritesOriginalTarget
  const excelPostWriteStart = excelSrc.indexOf('await saveFileBuffer(wroteTarget, buffer')
  assert.ok(excelPostWriteStart >= 0, 'ExcelEditor must write via saveFileBuffer(wroteTarget, buffer, ...)')
  const excelPostWrite = excelSrc.slice(
    excelPostWriteStart,
    excelSrc.indexOf('saveChainRef.current = save.catch'),
  )
  const excelSaveAsBlock = excelPostWrite.match(
    /if\s*\(!overwritesOriginal(?:Target)?\)\s*\{[\s\S]*?savePathRef\.current\s*=\s*target[\s\S]*?onSaveSuccess\(target\)[\s\S]*?setCurrentFile\(target\)[\s\S]*?return[\s\S]*?\}/,
  )
  assert.ok(
    excelSaveAsBlock,
    'ExcelEditor must update savePathRef, invoke onSaveSuccess(target), and then setCurrentFile(target) when !overwritesOriginal',
  )
  assert.ok(
    excelSaveAsBlock[0].indexOf('onSaveSuccess(target)') < excelSaveAsBlock[0].indexOf('setCurrentFile(target)'),
    'ExcelEditor must invoke onSaveSuccess(target) strictly before setCurrentFile(target)',
  )

  // Requirements 3 & 7: use-pdf-save shares commitSaveAsTarget across saveDocument and saveAsDocument
  const commitCalls = pdfSaveSrc.match(/await commitSaveAsTarget\(/g) ?? []
  assert.equal(commitCalls.length, 2, 'use-pdf-save must call shared commitSaveAsTarget in both saveDocument and saveAsDocument')
}

async function testPdfSaveAsRuntimeFlows(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-pdf-save-as-sync-'))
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
  const { registerDocumentNavigationGuard, useEditorStore } = await import('../src/stores/editor.store')
  const { usePdfSave } = await import('../src/lightweight-office/editors/use-pdf-save')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')

  const sourcePdf = path.join(tempDir, 'source.pdf')
  const copy1Pdf = path.join(tempDir, 'copy-1.pdf')
  const copy2Pdf = path.join(tempDir, 'copy-2.pdf')
  const copy3Pdf = path.join(tempDir, 'copy-3.pdf')
  const copy4Pdf = path.join(tempDir, 'copy-4.pdf')
  const copy5Pdf = path.join(tempDir, 'copy-5.pdf')
  const copy6Pdf = path.join(tempDir, 'copy-6.pdf')
  const copy7Pdf = path.join(tempDir, 'copy-7.pdf')
  fs.writeFileSync(sourcePdf, '%PDF-1.4 initial')

  const originalConfirm = dom.window.confirm
  const originalAlert = dom.window.alert
  const originalWarn = console.warn
  dom.window.confirm = () => false
  dom.window.alert = () => {}
  console.warn = () => {}

  const grantToPath = new Map<string, string>()
  const openCalls: string[] = []
  const events: string[] = []
  let nextSelectedTarget = { path: copy1Pdf, grantId: 'grant-copy-1' }
  let onBinaryWrite: ((targetPath: string, writeNumber: number) => void) | null = null
  let onFilesOpen: ((targetPath: string) => Promise<void> | void) | null = null
  let writeNumber = 0
  let navigationPromptCount = 0

  const registerTestGrant = (p: string, grantId: string) => {
    grantToPath.set(grantId, p)
    desktopApi.files.registerGrant({ path: p, grantId })
  }

  configureTauriBindings({
    invoke: async <T,>(command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<T> => {
      if (command === 'files_stat') {
        const payload = (args ?? {}) as { path: string }
        return statTempFile(payload.path) as unknown as T
      }
      if (command === 'files_select_save_file') {
        grantToPath.set(nextSelectedTarget.grantId, nextSelectedTarget.path)
        return { path: nextSelectedTarget.path, grantId: nextSelectedTarget.grantId } as unknown as T
      }
      if (command === 'documents_save_binary') {
        writeNumber += 1
        const grantId = options?.headers?.['x-wae-grant-id'] ?? ''
        const target = grantToPath.get(grantId)
        assert.ok(target, `expected active grant for binary save, got ${grantId}`)
        const bytes = args instanceof Uint8Array ? args : new Uint8Array(args as ArrayBuffer)
        fs.writeFileSync(target, Buffer.from(bytes))
        events.push(`write:${path.basename(target)}#${writeNumber}`)
        onBinaryWrite?.(target, writeNumber)
        return undefined as unknown as T
      }
      if (command === 'files_open') {
        const payload = (args ?? {}) as { path: string }
        openCalls.push(payload.path)
        events.push(`open:${path.basename(payload.path)}`)
        await onFilesOpen?.(payload.path)
        const openGrantId = `open-grant-${openCalls.length}`
        grantToPath.set(openGrantId, payload.path)
        return { path: payload.path, grantId: openGrantId, recent: [] } as unknown as T
      }
      if (command === 'documents_set_current_file') {
        return undefined as unknown as T
      }
      if (command === 'app_dialog_alert') {
        const payload = (args ?? {}) as { message?: string }
        dom.window.alert(payload.message ?? '')
        return undefined as unknown as T
      }
      if (command === 'app_dialog_confirm') {
        const payload = (args ?? {}) as { message?: string }
        return Boolean(dom.window.confirm(payload.message ?? '')) as unknown as T
      }
      throw new Error(`Unexpected Tauri command: ${command}`)
    },
  })

  // Simulate LightweightDocumentEditor's navigation guard: if setCurrentFile runs while
  // the active tab is still dirty, it intercepts navigation and opens SaveConfirmDialog.
  let activeTabDirty = true
  const unregisterGuard = registerDocumentNavigationGuard((destination) => {
    const current = useEditorStore.getState().currentFile
    if (!current || (destination && current === destination)) return false
    if (activeTabDirty) {
      navigationPromptCount += 1
      events.push(`guard-prompt:${path.basename(current)}->${destination ? path.basename(destination) : 'none'}`)
      return true
    }
    return false
  })

  const rootEl = dom.window.document.querySelector('#host')!
  const reactRoot = createRoot(rootEl)

  let registeredSave: (() => Promise<unknown>) | null = null
  let saveAsDoc: (() => Promise<void>) | null = null
  let markSavedCalls = 0

  const makeClient = () => ({
    isDegraded: false,
    save: async () => ({ data: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]).buffer }),
    markSaved: async () => {
      markSavedCalls += 1
      return { canUndo: false, canRedo: false, dirty: false }
    },
  })

  const clientRef = { current: makeClient() as never }
  const dirtyRef = { current: true }
  const baselineRef = { current: statTempFile(sourcePdf) as FileStatInfo | null }
  const editEpochRef = { current: 1 }
  const queuedEditsRef = { current: 0 }
  const mutationQueueRef = { current: Promise.resolve() }
  let uncommittedText = false
  let hasSignatures = true
  const saveSuccessCalls: Array<string | undefined> = []

  // Observe setCurrentFile transitions via store subscription
  const unsubscribeStore = useEditorStore.subscribe((state, prev) => {
    if (state.currentFile !== prev.currentFile && state.currentFile) {
      events.push(`setCurrentFile:${path.basename(state.currentFile)}`)
    }
  })

  function Harness() {
    const api = usePdfSave({
      filePath: sourcePdf,
      language: 'en',
      hasSignatures,
      clientRef,
      dirtyRef,
      baselineRef,
      editEpochRef,
      queuedEditsRef,
      mutationQueueRef,
      hasUncommittedText: () => uncommittedText,
      discardFreshAnnotations: () => {},
      blurActiveTextEditor: () => {},
      flushBodyDrafts: () => {},
      preserveViewForReload: () => {},
      requestReload: () => {},
      onSaveSuccess: (savedPath?: string) => {
        saveSuccessCalls.push(savedPath)
        activeTabDirty = false
        events.push(`onSaveSuccess:${savedPath ? path.basename(savedPath) : 'none'}`)
      },
      onRegisterSave: (fn) => { registeredSave = fn },
    })
    saveAsDoc = api.saveAsDocument
    return null
  }

  const resetCase = (nextPath: string, nextGrantId: string, opts?: { signed?: boolean; dirty?: boolean }) => {
    clientRef.current = makeClient() as never
    dirtyRef.current = opts?.dirty ?? true
    activeTabDirty = opts?.dirty ?? true
    baselineRef.current = statTempFile(sourcePdf)
    editEpochRef.current = 1
    queuedEditsRef.current = 0
    mutationQueueRef.current = Promise.resolve()
    uncommittedText = false
    hasSignatures = opts?.signed ?? true
    writeNumber = 0
    markSavedCalls = 0
    navigationPromptCount = 0
    saveSuccessCalls.length = 0
    openCalls.length = 0
    events.length = 0
    onBinaryWrite = null
    onFilesOpen = null
    nextSelectedTarget = { path: nextPath, grantId: nextGrantId }
    registerTestGrant(sourcePdf, 'grant-source')
    useEditorStore.setState({ currentFile: sourcePdf, isDirty: dirtyRef.current })
  }

  try {
    resetCase(copy1Pdf, 'grant-copy-1')
    await act(async () => {
      reactRoot.render(createElement(Harness))
    })
    assert.ok(registeredSave, 'usePdfSave must register saveDocument')
    assert.ok(saveAsDoc, 'usePdfSave must expose saveAsDocument')

    // Case 1: saveDocument Save As without concurrent edits
    await act(async () => {
      await registeredSave!()
    })
    assert.deepEqual(saveSuccessCalls, [copy1Pdf], 'Case 1: onSaveSuccess must receive savedPath')
    assert.equal(dirtyRef.current, false, 'Case 1: dirtyRef must be cleared')
    assert.equal(useEditorStore.getState().currentFile, copy1Pdf, 'Case 1: currentFile must switch to copy1Pdf')
    assert.equal(navigationPromptCount, 0, 'Case 1: must not trigger navigation guard prompt')
    assert.ok(desktopApi.files.getGrantId(copy1Pdf), 'Case 1: must retain target grant on success')
    assert.ok(
      events.indexOf('open:copy-1.pdf') < events.indexOf('onSaveSuccess:copy-1.pdf')
        && events.indexOf('onSaveSuccess:copy-1.pdf') < events.indexOf('setCurrentFile:copy-1.pdf'),
      `Case 1: expected open -> onSaveSuccess -> setCurrentFile order, got ${JSON.stringify(events)}`,
    )

    // Case 2: saveDocument Save As with concurrent edit during initial write, clean follow-up
    resetCase(copy2Pdf, 'grant-copy-2')
    onBinaryWrite = (_target, num) => {
      if (num === 1) {
        editEpochRef.current += 1
      }
    }
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(writeNumber, 2, 'Case 2: follow-up save must run once')
    assert.deepEqual(saveSuccessCalls, [copy2Pdf], 'Case 2: onSaveSuccess must receive target after clean follow-up')
    assert.equal(dirtyRef.current, false, 'Case 2: dirtyRef must be cleared after clean follow-up')
    assert.equal(useEditorStore.getState().currentFile, copy2Pdf, 'Case 2: currentFile must switch to copy2Pdf')
    assert.equal(navigationPromptCount, 0, 'Case 2: must not trigger navigation guard prompt')
    assert.ok(desktopApi.files.getGrantId(copy2Pdf), 'Case 2: must retain target grant on success')

    // Case 3: saveDocument Save As with concurrent edit remaining after follow-up
    resetCase(copy3Pdf, 'grant-copy-3')
    onBinaryWrite = (_target, num) => {
      if (num === 1 || num === 2) {
        editEpochRef.current += 1
      }
    }
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(writeNumber, 2, 'Case 3: initial + follow-up write should both complete')
    assert.equal(dirtyRef.current, true, 'Case 3: dirtyRef must remain true when edits remain after follow-up')
    assert.deepEqual(saveSuccessCalls, [], 'Case 3: onSaveSuccess must be skipped when edits remain')
    assert.equal(useEditorStore.getState().currentFile, sourcePdf, 'Case 3: must stay on dirty source tab')
    assert.equal(navigationPromptCount, 0, 'Case 3: must trigger zero SaveConfirmDialog prompts')
    assert.deepEqual(openCalls, [], 'Case 3: should skip desktopApi.files.open when already dirty after follow-up')
    assert.equal(desktopApi.files.getGrantId(copy3Pdf), undefined, 'Case 3: must release unused targetPath grant')

    // Case 4: saveDocument Save As with edit arriving during desktopApi.files.open(targetPath)
    resetCase(copy4Pdf, 'grant-copy-4')
    onFilesOpen = () => {
      editEpochRef.current += 1
    }
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(dirtyRef.current, true, 'Case 4: dirtyRef must remain true when edit arrives during open')
    assert.deepEqual(saveSuccessCalls, [], 'Case 4: onSaveSuccess must be skipped')
    assert.equal(useEditorStore.getState().currentFile, sourcePdf, 'Case 4: must not switch tab')
    assert.equal(navigationPromptCount, 0, 'Case 4: must trigger zero navigation prompts')
    assert.equal(desktopApi.files.getGrantId(copy4Pdf), undefined, 'Case 4: must release unused targetPath grant')

    // Case 5: saveDocument Save As when viewer unmounts during desktopApi.files.open(targetPath)
    resetCase(copy5Pdf, 'grant-copy-5')
    onFilesOpen = () => {
      clientRef.current = null as never
    }
    await act(async () => {
      await registeredSave!()
    })
    assert.deepEqual(saveSuccessCalls, [], 'Case 5: onSaveSuccess must be skipped after unmount')
    assert.equal(useEditorStore.getState().currentFile, sourcePdf, 'Case 5: must not switch tab after unmount')
    assert.equal(desktopApi.files.getGrantId(copy5Pdf), undefined, 'Case 5: must release unused targetPath grant after unmount')

    // Case 6: saveAsDocument (toolbar Save As) to a new path without concurrent edits, including non-fatal open failure
    resetCase(copy6Pdf, 'grant-copy-6', { signed: false, dirty: true })
    onFilesOpen = () => {
      throw new Error('simulated recent-file bookkeeping failure')
    }
    await act(async () => {
      await saveAsDoc!()
    })
    assert.equal(fs.existsSync(copy6Pdf), true, 'Case 6: saveAsDocument must write target file')
    assert.equal(dirtyRef.current, false, 'Case 6: saveAsDocument must clear dirty state')
    assert.deepEqual(saveSuccessCalls, [copy6Pdf], 'Case 6: saveAsDocument must call onSaveSuccess(targetPath)')
    assert.equal(useEditorStore.getState().currentFile, copy6Pdf, 'Case 6: saveAsDocument must switch active tab')
    assert.equal(navigationPromptCount, 0, 'Case 6: saveAsDocument must not trigger SaveConfirmDialog')
    assert.ok(desktopApi.files.getGrantId(copy6Pdf), 'Case 6: saveAsDocument must retain target grant on success')
    assert.ok(
      events.indexOf('open:copy-6.pdf') < events.indexOf('onSaveSuccess:copy-6.pdf')
        && events.indexOf('onSaveSuccess:copy-6.pdf') < events.indexOf('setCurrentFile:copy-6.pdf'),
      `Case 6: expected open -> onSaveSuccess -> setCurrentFile order, got ${JSON.stringify(events)}`,
    )

    // Case 7: saveAsDocument with persistent concurrent edits in follow-up
    resetCase(copy7Pdf, 'grant-copy-7', { signed: false, dirty: true })
    onBinaryWrite = (_target, num) => {
      if (num === 1 || num === 2) {
        editEpochRef.current += 1
      }
    }
    await act(async () => {
      await saveAsDoc!()
    })
    assert.equal(writeNumber, 2, 'Case 7: saveAsDocument must run follow-up write for concurrent edits')
    assert.equal(dirtyRef.current, true, 'Case 7: saveAsDocument must keep dirtyRef=true when edits remain')
    assert.deepEqual(saveSuccessCalls, [], 'Case 7: saveAsDocument must skip onSaveSuccess when edits remain')
    assert.equal(useEditorStore.getState().currentFile, sourcePdf, 'Case 7: saveAsDocument must stay on source tab')
    assert.equal(navigationPromptCount, 0, 'Case 7: must trigger zero SaveConfirmDialog prompts')
    assert.equal(desktopApi.files.getGrantId(copy7Pdf), undefined, 'Case 7: must release unused targetPath grant')

    // Case 8: saveAsDocument overwriting the same filePath
    resetCase(sourcePdf, 'grant-source', { signed: false, dirty: true })
    await act(async () => {
      await saveAsDoc!()
    })
    assert.equal(markSavedCalls, 1, 'Case 8: same-target saveAsDocument must call markSaved')
    assert.equal(dirtyRef.current, false, 'Case 8: same-target saveAsDocument must clear dirtyRef')
    assert.deepEqual(saveSuccessCalls, [undefined], 'Case 8: same-target saveAsDocument must invoke onSaveSuccess')
    assert.equal(useEditorStore.getState().currentFile, sourcePdf, 'Case 8: same-target saveAsDocument keeps sourcePdf active')
    assert.ok(desktopApi.files.getGrantId(sourcePdf), 'Case 8: same-target saveAsDocument must not release source grant')

    await act(async () => {
      reactRoot.unmount()
    })
  } finally {
    unsubscribeStore()
    unregisterGuard()
    for (const p of [sourcePdf, copy1Pdf, copy2Pdf, copy3Pdf, copy4Pdf, copy5Pdf, copy6Pdf, copy7Pdf]) {
      desktopApi.files.forgetGrant(p)
    }
    configureTauriBindings(undefined)
    dom.window.confirm = originalConfirm
    dom.window.alert = originalAlert
    console.warn = originalWarn
    for (const [key, desc] of savedGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  testSourceContracts()
  await testPdfSaveAsRuntimeFlows()
  console.log('PASS  test-excel-pdf-save-as-sync: Excel and PDF Save As callback alignment, concurrent edit guards, and unified saveAsDocument commit flow')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
