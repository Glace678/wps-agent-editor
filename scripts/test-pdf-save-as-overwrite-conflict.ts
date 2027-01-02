/**
 * Regression tests for:
 * 1. Signed PDF copy picker (`resolvePdfSaveTarget` + `saveDocument`) blocking in-place overwrite
 *    (including cross-platform path separator/case variants).
 * 2. Signed PDF Save As (`saveAsDocument`) blocking in-place overwrite with signed alert.
 * 3. Unsigned PDF Save As (`saveAsDocument`) to the same path detecting external disk modifications
 *    and handling reload / overwrite / save-as / cancel + TOCTOU write conflicts.
 * 4. Normal Save As to a brand-new path continuing to write and switch tabs.
 * 5. Grant lifecycle preservation for the current file and other open tabs in the window.
 *
 * Run: TSX_TSCONFIG_PATH=tsconfig.web.json node --import tsx scripts/test-pdf-save-as-overwrite-conflict.ts
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import { resolvePdfSaveTarget } from '../src/lightweight-office/pdf/pdf-save-target'
import { pdfMessage } from '../src/lightweight-office/pdf/pdf-messages'
import { registerOpenTabsProvider } from '../src/lightweight-office/utils/save-as-guard'
import { registerSaveConflictDialogHandler } from '../src/lightweight-office/utils/save-conflict'
import type { FileStatInfo } from '../src/types/file'

function statTempFile(filePath: string): FileStatInfo {
  const extension = path.extname(filePath).replace(/^\./, '').toLowerCase()
  if (!fs.existsSync(filePath)) {
    return { exists: false, size: 0, modifiedAt: 0, createdAt: 0, extension }
  }
  const st = fs.statSync(filePath)
  return {
    exists: true,
    size: st.size,
    modifiedAt: Math.trunc(st.mtimeMs),
    createdAt: Math.trunc(st.birthtimeMs),
    extension,
  }
}

function writeExternalModification(filePath: string, content: string, bumpMs = 5_000): void {
  fs.writeFileSync(filePath, content)
  const st = fs.statSync(filePath)
  const nextSec = (st.mtimeMs + bumpMs) / 1000
  fs.utimesSync(filePath, nextSec, nextSec)
}

async function withNavigatorPlatform<T>(platform: string, fn: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    value: { platform },
    configurable: true,
    writable: true,
  })
  try {
    return await fn()
  } finally {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous)
    else Reflect.deleteProperty(globalThis, 'navigator')
  }
}

async function testResolvePdfSaveTargetSignedSamePath(): Promise<void> {
  // POSIX exact match & duplicate-slash match
  await withNavigatorPlatform('Linux x86_64', async () => {
    let warnCount = 0
    const base = {
      path: '/tmp/docs/contract.pdf',
      signed: true,
      baseline: { size: 100, modifiedAt: 1000 },
      current: () => true,
      stat: async () => ({ size: 100, modifiedAt: 1000, exists: true }),
      warnSigned: () => {
        warnCount += 1
      },
      confirmReload: () => false,
    }

    const exactSame = await resolvePdfSaveTarget({
      ...base,
      chooseCopy: async () => '/tmp/docs/contract.pdf',
    })
    assert.deepEqual(exactSame, { action: 'cancelled' }, 'signed PDF must reject exact same copy path')
    assert.equal(warnCount, 2, 'signed PDF must warn before picker and again when original path is chosen')

    warnCount = 0
    const normalizedSame = await resolvePdfSaveTarget({
      ...base,
      chooseCopy: async () => '/tmp/docs//contract.pdf',
    })
    assert.deepEqual(normalizedSame, { action: 'cancelled' }, 'signed PDF must reject normalized-equal copy path')
    assert.equal(warnCount, 2)

    warnCount = 0
    const differentPath = await resolvePdfSaveTarget({
      ...base,
      chooseCopy: async () => '/tmp/docs/contract-copy.pdf',
    })
    assert.deepEqual(differentPath, { action: 'write', path: '/tmp/docs/contract-copy.pdf' })
    assert.equal(warnCount, 1)
  })

  // Windows mixed-slash and case-insensitive match
  await withNavigatorPlatform('Win32', async () => {
    let warnCount = 0
    const winSame = await resolvePdfSaveTarget({
      path: 'C:\\Work\\SignedDoc.pdf',
      signed: true,
      baseline: { size: 100, modifiedAt: 1000 },
      current: () => true,
      stat: async () => ({ size: 100, modifiedAt: 1000, exists: true }),
      warnSigned: () => {
        warnCount += 1
      },
      confirmReload: () => false,
      chooseCopy: async () => 'c:/work/signeddoc.pdf',
    })
    assert.deepEqual(winSame, { action: 'cancelled' }, 'signed PDF on Windows must reject case/slash-variant same path')
    assert.equal(warnCount, 2)
  })
}

async function testUsePdfSaveRuntimeFlows(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-pdf-save-as-conflict-'))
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
  const { useEditorStore } = await import('../src/stores/editor.store')
  const { usePdfSave } = await import('../src/lightweight-office/editors/use-pdf-save')
  const { MuPdfClientError } = await import('../src/lightweight-office/pdf/mupdf-client')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')

  const sourcePdf = path.join(tempDir, 'contract.pdf')
  const otherOpenPdf = path.join(tempDir, 'other-open.pdf')
  const freshCopy1 = path.join(tempDir, 'contract-copy-1.pdf')
  const freshCopy2 = path.join(tempDir, 'contract-copy-2.pdf')
  const freshCopy3 = path.join(tempDir, 'contract-copy-3.pdf')
  const staleTempPdf = path.join(tempDir, 'stale-temp.pdf')
  fs.writeFileSync(sourcePdf, '%PDF-1.4 original-signed-bytes')
  fs.writeFileSync(otherOpenPdf, '%PDF-1.4 other-open-tab')

  const originalConfirm = dom.window.confirm
  const originalAlert = dom.window.alert
  const originalWarn = console.warn
  const alerts: string[] = []
  const confirms: string[] = []
  let confirmResult = true
  dom.window.alert = (msg?: unknown) => { alerts.push(String(msg ?? '')) }
  dom.window.confirm = (msg?: unknown) => {
    confirms.push(String(msg ?? ''))
    return confirmResult
  }
  console.warn = () => {}

  const grantToPath = new Map<string, string>()
  const selectQueue: Array<{ path: string; grantId: string } | null> = []
  const writes: Array<{ target: string; forceOverwrite: boolean; expectedMtime?: string; expectedSize?: string }> = []
  let failNextBinarySaveAsConflict = false
  let onSelectSaveFile: (() => void) | null = null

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
        onSelectSaveFile?.()
        const next = selectQueue.shift() ?? null
        if (!next) return null as unknown as T
        grantToPath.set(next.grantId, next.path)
        return next as unknown as T
      }
      if (command === 'documents_save_binary') {
        if (failNextBinarySaveAsConflict) {
          failNextBinarySaveAsConflict = false
          throw new AppError({ code: 'file-conflict', message: 'File changed on disk', retryable: false })
        }
        const headers = options?.headers ?? {}
        const grantId = headers['x-wae-grant-id'] ?? ''
        const target = grantToPath.get(grantId)
        assert.ok(target, `expected active grant for binary save, got ${grantId}`)
        const bytes = args instanceof Uint8Array ? args : new Uint8Array(args as ArrayBuffer)
        fs.writeFileSync(target, Buffer.from(bytes))
        writes.push({
          target,
          forceOverwrite: headers['x-wae-force-overwrite'] === 'true',
          expectedMtime: headers['x-wae-expected-mtime-ms'],
          expectedSize: headers['x-wae-expected-size'],
        })
        return undefined as unknown as T
      }
      if (command === 'files_open') {
        const payload = (args ?? {}) as { path: string }
        const openGrantId = `open-grant-${Date.now()}-${Math.random()}`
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

  const rootEl = dom.window.document.querySelector('#host')!
  const reactRoot = createRoot(rootEl)

  let registeredSave: (() => Promise<void>) | null = null
  let saveAsDoc: (() => Promise<void>) | null = null

  const makeClient = () => ({
    isDegraded: false,
    save: async () => ({ data: new Uint8Array(Buffer.from('%PDF-1.4 edited-bytes')).buffer }),
    markSaved: async () => ({ canUndo: false, canRedo: false, dirty: false }),
  })

  const clientRef = { current: makeClient() as never }
  const dirtyRef = { current: true }
  const baselineRef = { current: statTempFile(sourcePdf) as FileStatInfo | null }
  const editEpochRef = { current: 1 }
  const queuedEditsRef = { current: 0 }
  const mutationQueueRef = { current: Promise.resolve() }
  let hasSignatures = true
  let reloadCalls = 0
  let preserveViewCalls = 0
  const saveSuccessCalls: Array<string | undefined> = []

  function Harness({ signed }: { signed: boolean }) {
    const api = usePdfSave({
      filePath: sourcePdf,
      language: 'zh-CN',
      hasSignatures: signed,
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
      preserveViewForReload: () => { preserveViewCalls += 1 },
      requestReload: () => { reloadCalls += 1 },
      onSaveSuccess: (savedPath?: string) => { saveSuccessCalls.push(savedPath) },
      onRegisterSave: (fn) => { registeredSave = fn },
    })
    saveAsDoc = api.saveAsDocument
    return null
  }

  const setupCase = async (opts: { signed: boolean; content?: string }) => {
    hasSignatures = opts.signed
    fs.writeFileSync(sourcePdf, opts.content ?? '%PDF-1.4 original-bytes')
    clientRef.current = makeClient() as never
    dirtyRef.current = true
    baselineRef.current = statTempFile(sourcePdf)
    editEpochRef.current = 1
    queuedEditsRef.current = 0
    mutationQueueRef.current = Promise.resolve()
    reloadCalls = 0
    preserveViewCalls = 0
    saveSuccessCalls.length = 0
    alerts.length = 0
    confirms.length = 0
    writes.length = 0
    selectQueue.length = 0
    onSelectSaveFile = null
    failNextBinarySaveAsConflict = false
    registerTestGrant(sourcePdf, 'grant-source')
    registerTestGrant(otherOpenPdf, 'grant-other-open')
    useEditorStore.setState({ currentFile: sourcePdf, isDirty: true })
    await act(async () => {
      reactRoot.render(createElement(Harness, { signed: hasSignatures }))
    })
  }

  const unregisterTabs = registerOpenTabsProvider(() => [
    { id: 'tab-source', path: sourcePdf, dirty: dirtyRef.current },
    { id: 'tab-other', path: otherOpenPdf, dirty: false },
  ])

  try {
    // (a) Signed PDF in Ctrl+S (saveDocument) copy picker selecting original path -> rejected
    await setupCase({ signed: true, content: '%PDF-1.4 signed-original' })
    selectQueue.push({ path: sourcePdf, grantId: 'grant-source' })
    await assert.rejects(
      async () => { await act(async () => { await registeredSave!() }) },
      (err: unknown) => err instanceof MuPdfClientError && err.code === 'save-cancelled',
      'Case (a): saveDocument must reject when signed copy picker selects original path',
    )
    assert.equal(writes.length, 0, 'Case (a): must not write to disk')
    assert.equal(fs.readFileSync(sourcePdf, 'utf8'), '%PDF-1.4 signed-original', 'Case (a): signed file must remain untouched')
    assert.equal(dirtyRef.current, true, 'Case (a): dirtyRef must remain true')
    assert.equal(alerts.length, 2, 'Case (a): must alert signed warning before and after same-path selection')
    assert.equal(alerts[0], pdfMessage('zh', 'signed'))
    assert.equal(alerts[1], pdfMessage('zh', 'signed'))
    assert.ok(desktopApi.files.getGrantId(sourcePdf), 'Case (a): must preserve source file grant')

    // (b) Signed PDF in Ctrl+Shift+S (saveAsDocument) selecting original path (including duplicate slash) -> blocked
    await setupCase({ signed: true, content: '%PDF-1.4 signed-original-2' })
    const duplicateSlashSource = sourcePdf.replace(`${path.sep}contract.pdf`, `${path.sep}${path.sep}contract.pdf`)
    selectQueue.push({ path: duplicateSlashSource, grantId: 'grant-source' })
    await assert.rejects(
      async () => { await act(async () => { await saveAsDoc!() }) },
      (err: unknown) => err instanceof MuPdfClientError && err.code === 'save-cancelled',
      'Case (b): saveAsDocument must block overwriting signed PDF at original path',
    )
    assert.equal(writes.length, 0, 'Case (b): must not write to disk')
    assert.equal(fs.readFileSync(sourcePdf, 'utf8'), '%PDF-1.4 signed-original-2', 'Case (b): signed file must remain untouched')
    assert.equal(dirtyRef.current, true, 'Case (b): dirtyRef must remain true')
    assert.deepEqual(alerts, [pdfMessage('zh', 'signed')], 'Case (b): must show localized signed warning once')
    assert.ok(desktopApi.files.getGrantId(sourcePdf), 'Case (b): must preserve source file grant')

    // (c1) Unsigned PDF modified externally -> saveAsDocument to original path -> conflict handler returns 'reload'
    await setupCase({ signed: false, content: '%PDF-1.4 v1' })
    writeExternalModification(sourcePdf, '%PDF-1.4 external-v2')
    selectQueue.push({ path: sourcePdf, grantId: 'grant-source' })
    let conflictPromptCount = 0
    let unregisterConflict = registerSaveConflictDialogHandler(async (req) => {
      conflictPromptCount += 1
      assert.equal(req.filePath, sourcePdf)
      return 'reload'
    })
    try {
      await act(async () => { await saveAsDoc!() })
    } finally {
      unregisterConflict()
    }
    assert.equal(conflictPromptCount, 1, 'Case (c1): conflict dialog must be invoked')
    assert.equal(writes.length, 0, 'Case (c1): must not silently overwrite external changes')
    assert.equal(reloadCalls, 1, 'Case (c1): reload choice must call requestReload')
    assert.equal(preserveViewCalls, 1, 'Case (c1): reload choice must call preserveViewForReload')
    assert.equal(fs.readFileSync(sourcePdf, 'utf8'), '%PDF-1.4 external-v2', 'Case (c1): external file content must remain intact')
    assert.ok(desktopApi.files.getGrantId(sourcePdf), 'Case (c1): source grant must remain intact')

    // (c2) Unsigned PDF modified externally -> saveAsDocument to original path -> conflict handler returns 'cancel'
    await setupCase({ signed: false, content: '%PDF-1.4 v1' })
    writeExternalModification(sourcePdf, '%PDF-1.4 external-cancel')
    selectQueue.push({ path: sourcePdf, grantId: 'grant-source' })
    unregisterConflict = registerSaveConflictDialogHandler(async () => 'cancel')
    try {
      await assert.rejects(
        async () => { await act(async () => { await saveAsDoc!() }) },
        (err: unknown) => err instanceof MuPdfClientError && err.code === 'save-cancelled',
      )
    } finally {
      unregisterConflict()
    }
    assert.equal(writes.length, 0, 'Case (c2): cancel must not write to disk')
    assert.equal(fs.readFileSync(sourcePdf, 'utf8'), '%PDF-1.4 external-cancel')

    // (c3) Unsigned PDF modified externally -> saveAsDocument to original path -> conflict handler returns 'overwrite'
    await setupCase({ signed: false, content: '%PDF-1.4 v1' })
    writeExternalModification(sourcePdf, '%PDF-1.4 external-overwrite')
    selectQueue.push({ path: sourcePdf, grantId: 'grant-source' })
    unregisterConflict = registerSaveConflictDialogHandler(async () => 'overwrite')
    try {
      await act(async () => { await saveAsDoc!() })
    } finally {
      unregisterConflict()
    }
    assert.equal(writes.length, 1, 'Case (c3): explicit overwrite must write once')
    assert.equal(writes[0]!.target, sourcePdf)
    assert.equal(writes[0]!.forceOverwrite, true, 'Case (c3): explicit overwrite must pass forceOverwrite')
    assert.equal(fs.readFileSync(sourcePdf, 'utf8'), '%PDF-1.4 edited-bytes')
    assert.equal(dirtyRef.current, false)

    // (c4) Unsigned PDF modified externally -> saveAsDocument to original path -> conflict handler returns 'save-as' -> new path
    await setupCase({ signed: false, content: '%PDF-1.4 v1' })
    writeExternalModification(sourcePdf, '%PDF-1.4 external-save-as')
    selectQueue.push(
      { path: sourcePdf, grantId: 'grant-source' },
      { path: freshCopy1, grantId: 'grant-fresh-1' },
    )
    unregisterConflict = registerSaveConflictDialogHandler(async () => 'save-as')
    try {
      await act(async () => { await saveAsDoc!() })
    } finally {
      unregisterConflict()
    }
    assert.equal(writes.length, 1, 'Case (c4): save-as fallback must write to new path')
    assert.equal(writes[0]!.target, freshCopy1)
    assert.equal(fs.readFileSync(sourcePdf, 'utf8'), '%PDF-1.4 external-save-as', 'Case (c4): original file must remain untouched')
    assert.equal(fs.readFileSync(freshCopy1, 'utf8'), '%PDF-1.4 edited-bytes')
    assert.equal(useEditorStore.getState().currentFile, freshCopy1)

    // (c5) Unsigned PDF modified externally -> fallback confirmDialog (no custom handler) -> confirm triggers reload
    await setupCase({ signed: false, content: '%PDF-1.4 v1' })
    writeExternalModification(sourcePdf, '%PDF-1.4 external-confirm')
    selectQueue.push({ path: sourcePdf, grantId: 'grant-source' })
    confirmResult = true
    await act(async () => { await saveAsDoc!() })
    assert.deepEqual(confirms, [pdfMessage('zh', 'conflict')], 'Case (c5): fallback must prompt with conflict message')
    assert.equal(reloadCalls, 1)
    assert.equal(writes.length, 0)

    // (c6) Write-time TOCTOU file-conflict error in saveAsDocument -> triggers conflict resolution
    await setupCase({ signed: false, content: '%PDF-1.4 v1' })
    selectQueue.push({ path: sourcePdf, grantId: 'grant-source' })
    failNextBinarySaveAsConflict = true
    unregisterConflict = registerSaveConflictDialogHandler(async () => 'reload')
    try {
      await act(async () => { await saveAsDoc!() })
    } finally {
      unregisterConflict()
    }
    assert.equal(reloadCalls, 1, 'Case (c6): TOCTOU file-conflict in saveAsDocument must trigger reload')
    assert.equal(writes.length, 0)

    // (d) Save As to a brand-new path (both signed and unsigned) still works and switches tabs
    await setupCase({ signed: true, content: '%PDF-1.4 signed-v1' })
    selectQueue.push({ path: freshCopy2, grantId: 'grant-fresh-2' })
    await act(async () => { await saveAsDoc!() })
    assert.equal(writes.length, 1)
    assert.equal(writes[0]!.target, freshCopy2)
    assert.equal(fs.readFileSync(sourcePdf, 'utf8'), '%PDF-1.4 signed-v1')
    assert.equal(fs.readFileSync(freshCopy2, 'utf8'), '%PDF-1.4 edited-bytes')
    assert.deepEqual(saveSuccessCalls, [freshCopy2])
    assert.equal(useEditorStore.getState().currentFile, freshCopy2)
    assert.equal(dirtyRef.current, false)

    await setupCase({ signed: false, content: '%PDF-1.4 unsigned-v1' })
    selectQueue.push({ path: freshCopy3, grantId: 'grant-fresh-3' })
    await act(async () => { await saveAsDoc!() })
    assert.equal(writes.length, 1)
    assert.equal(writes[0]!.target, freshCopy3)
    assert.deepEqual(saveSuccessCalls, [freshCopy3])
    assert.equal(useEditorStore.getState().currentFile, freshCopy3)
    assert.equal(dirtyRef.current, false)

    // (e) Stale selection: must release unused temp grant, must NOT release grant of another open tab
    await setupCase({ signed: false, content: '%PDF-1.4 stale-check' })
    selectQueue.push({ path: staleTempPdf, grantId: 'grant-stale-temp' })
    onSelectSaveFile = () => { clientRef.current = null as never }
    await assert.rejects(
      async () => { await act(async () => { await saveAsDoc!() }) },
      (err: unknown) => err instanceof MuPdfClientError && err.code === 'stale-document',
    )
    assert.equal(desktopApi.files.getGrantId(staleTempPdf), undefined, 'Case (e1): unused stale target grant must be released')

    await setupCase({ signed: false, content: '%PDF-1.4 stale-open-tab-check' })
    selectQueue.push({ path: otherOpenPdf, grantId: 'grant-other-open' })
    onSelectSaveFile = () => { clientRef.current = null as never }
    await assert.rejects(
      async () => { await act(async () => { await saveAsDoc!() }) },
      (err: unknown) => err instanceof MuPdfClientError && err.code === 'stale-document',
    )
    assert.ok(desktopApi.files.getGrantId(otherOpenPdf), 'Case (e2): grant of another open tab must NOT be released')

    await act(async () => {
      reactRoot.unmount()
    })
  } finally {
    unregisterTabs()
    for (const p of [sourcePdf, otherOpenPdf, freshCopy1, freshCopy2, freshCopy3, staleTempPdf]) {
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
  await testResolvePdfSaveTargetSignedSamePath()
  await testUsePdfSaveRuntimeFlows()
  console.log('PASS  test-pdf-save-as-overwrite-conflict: signed overwrite guards, Save As external conflict detection, and open-tab grant preservation')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
