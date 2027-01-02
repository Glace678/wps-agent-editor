import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { desktopApi } from '../src/platform'
import { configureTauriBindings } from '../src/platform/transport'
import { saveFileBuffer } from '../src/lightweight-office/utils/file-io'
import { PresentationFileSession } from '../src/lightweight-office/utils/presentation-file-session'
import { fromSaveBaseline, toSaveBaseline } from '../src/lightweight-office/utils/save-conflict'
import { usePdfSave } from '../src/lightweight-office/editors/use-pdf-save'
import type { FileStatInfo } from '../src/types/file'
import type { SaveDocumentOptions } from '../src/types/desktop-api'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(root, relPath), 'utf8')
}

function statTempFile(filePath: string): FileStatInfo {
  const st = fs.statSync(filePath)
  return {
    exists: true,
    size: st.size,
    modifiedAt: Math.trunc(st.mtimeMs),
    createdAt: Math.trunc(st.birthtimeMs),
    extension: path.extname(filePath).replace(/^\./, '').toLowerCase(),
  }
}

class MockChannel<T> {
  onmessage: ((message: T) => void) | null = null
}

async function testSaveBaselineHelpersAndSaveFileBuffer(): Promise<void> {
  const baseline = fromSaveBaseline({ modifiedAtMs: 1700000012345, size: 512 })
  assert.deepEqual(baseline, { modifiedAt: 1700000012345, size: 512 })
  assert.deepEqual(toSaveBaseline(baseline), { modifiedAtMs: 1700000012345, size: 512 })
  assert.equal(fromSaveBaseline(undefined), null)
  assert.equal(fromSaveBaseline(null), null)

  configureTauriBindings({
    channel: MockChannel as never,
    listen: async () => () => undefined,
    invoke: async <T>(command: string): Promise<T> => {
      if (command === 'documents_save_binary') {
        return {
          success: true,
          savedBaseline: { modifiedAtMs: 1700000099999, size: 4 },
        } as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })
  try {
    desktopApi.files.registerGrant({ path: '/mock/sample.docx', grantId: 'grant-sample-docx' })
    const result = await saveFileBuffer('/mock/sample.docx', new Uint8Array([1, 2, 3, 4]))
    assert.deepEqual(result, {
      success: true,
      savedBaseline: { modifiedAtMs: 1700000099999, size: 4 },
    })
  } finally {
    configureTauriBindings(undefined)
  }
}

async function testPresentationSessionAdoptsSavedBaseline(): Promise<void> {
  const filePath = '/mock/deck.pptx'
  const session = new PresentationFileSession(filePath)
  session.open()
  session.bytes = new Uint8Array([1, 2, 3, 4]).buffer
  session.setBaselineStat({ modifiedAt: 1000, size: 4 })

  let postWriteStatCalls = 0
  let writeCompleted = false
  const receivedOptions: Array<SaveDocumentOptions | undefined> = []

  const savedPath = await session.save(
    async (suggested) => suggested,
    async (_path, _buffer, options) => {
      receivedOptions.push(options)
      writeCompleted = true
      return {
        success: true,
        savedBaseline: { modifiedAtMs: 2500, size: 256 },
      }
    },
    () => {},
    {
      stat: async () => {
        if (writeCompleted) {
          postWriteStatCalls += 1
        }
        return { exists: true, size: 4, modifiedAt: 1000, createdAt: 1000, extension: 'pptx' }
      },
      confirm: () => false,
      conflictMessage: 'conflict',
    },
  )

  assert.equal(savedPath, filePath)
  assert.equal(postWriteStatCalls, 0, 'PresentationFileSession must not call stat post-save when savedBaseline is returned')
  assert.deepEqual(session.baselineStat, { modifiedAt: 2500, size: 256 })
  assert.deepEqual(receivedOptions[0]?.expectedBaseline, { modifiedAtMs: 1000, size: 4 })

  // Fallback when write does not return savedBaseline -> stat is called post-save.
  writeCompleted = false
  let fallbackStatCalls = 0
  await session.save(
    async (suggested) => suggested,
    async () => {
      writeCompleted = true
      return { success: true }
    },
    () => {},
    {
      stat: async () => {
        if (writeCompleted) {
          fallbackStatCalls += 1
          return { exists: true, size: 512, modifiedAt: 3600, createdAt: 1000, extension: 'pptx' }
        }
        return { exists: true, size: 256, modifiedAt: 2500, createdAt: 1000, extension: 'pptx' }
      },
      confirm: () => false,
      conflictMessage: 'conflict',
    },
  )
  assert.equal(fallbackStatCalls, 1, 'PresentationFileSession must fall back to stat when savedBaseline is absent')
  assert.deepEqual(session.baselineStat, { modifiedAt: 3600, size: 512 })
  session.close()
}

async function testPdfSaveAdoptsSavedBaseline(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-pdf-saved-baseline-'))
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
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }

  const pdfPath = path.join(tempDir, 'sample.pdf')
  fs.writeFileSync(pdfPath, '%PDF-1.4 initial')
  const initialStat = statTempFile(pdfPath)

  let postWriteStatCalls = 0
  let writeCompleted = false
  let returnBaseline = true
  let nextSavedBaseline = { modifiedAtMs: initialStat.modifiedAt + 5000, size: 999 }

  configureTauriBindings({
    channel: MockChannel as never,
    listen: async () => () => undefined,
    invoke: async <T>(command: string, args?: unknown): Promise<T> => {
      if (command === 'files_stat') {
        if (writeCompleted) {
          postWriteStatCalls += 1
        }
        return statTempFile(pdfPath) as unknown as T
      }
      if (command === 'documents_save_binary') {
        const bytes = args instanceof Uint8Array ? args : new Uint8Array(args as ArrayBuffer)
        fs.writeFileSync(pdfPath, Buffer.from(bytes))
        writeCompleted = true
        return (returnBaseline
          ? { success: true, savedBaseline: nextSavedBaseline }
          : { success: true }) as unknown as T
      }
      if (command === 'files_select_save_file') {
        return { path: pdfPath, grantId: 'test-pdf-grant' } as unknown as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  desktopApi.files.registerGrant({ path: pdfPath, grantId: 'test-pdf-grant' })
  const rootEl = dom.window.document.querySelector('#host')!
  const reactRoot = createRoot(rootEl)

  try {
    let registeredSave: (() => Promise<void>) | null = null
    let saveAsFn: (() => Promise<void>) | null = null
    const mockClient = {
      isDegraded: false,
      save: async () => ({ data: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]).buffer }),
      markSaved: async () => ({ canUndo: false, canRedo: false, dirty: false }),
    }
    const clientRef = { current: mockClient as never }
    const dirtyRef = { current: true }
    const baselineRef = { current: initialStat as FileStatInfo | null }
    const editEpochRef = { current: 1 }
    const queuedEditsRef = { current: 0 }
    const mutationQueueRef = { current: Promise.resolve() }

    function Harness() {
      const { saveAsDocument } = usePdfSave({
        filePath: pdfPath,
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
        onRegisterSave: (fn) => { registeredSave = fn },
      })
      saveAsFn = saveAsDocument
      return null
    }

    await act(async () => {
      reactRoot.render(createElement(Harness))
    })
    assert.ok(registeredSave)
    assert.ok(saveAsFn)

    // 1. saveDocument with savedBaseline -> 0 post-save stat calls, baselineRef updated
    writeCompleted = false
    postWriteStatCalls = 0
    returnBaseline = true
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(postWriteStatCalls, 0, 'usePdfSave.saveDocument must not call files.stat post-save when savedBaseline is returned')
    assert.equal(baselineRef.current?.modifiedAt, nextSavedBaseline.modifiedAtMs)
    assert.equal(baselineRef.current?.size, nextSavedBaseline.size)

    // 2. saveAsDocument targeting same path with savedBaseline -> 0 post-save stat calls
    writeCompleted = false
    postWriteStatCalls = 0
    nextSavedBaseline = { modifiedAtMs: initialStat.modifiedAt + 9000, size: 1234 }
    await act(async () => {
      await saveAsFn!()
    })
    assert.equal(postWriteStatCalls, 0, 'usePdfSave.saveAsDocument must not call files.stat post-save when savedBaseline is returned')
    assert.equal(baselineRef.current?.modifiedAt, nextSavedBaseline.modifiedAtMs)
    assert.equal(baselineRef.current?.size, nextSavedBaseline.size)

    // 3. saveDocument without savedBaseline -> falls back to files.stat
    baselineRef.current = statTempFile(pdfPath)
    dirtyRef.current = true
    writeCompleted = false
    postWriteStatCalls = 0
    returnBaseline = false
    await act(async () => {
      await registeredSave!()
    })
    assert.equal(postWriteStatCalls, 1, 'usePdfSave.saveDocument must fall back to files.stat when savedBaseline is absent')
    assert.ok(baselineRef.current)
  } finally {
    await act(async () => {
      reactRoot.unmount()
    })
    configureTauriBindings(undefined)
    for (const [key, desc] of savedGlobals) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc)
      } else {
        delete (globalThis as Record<string, unknown>)[key]
      }
    }
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

function testAllSixEditorsSourceContracts(): void {
  // 1. WordEditor
  const wordSrc = readRepoFile('src/lightweight-office/editors/WordEditor.tsx')
  assert.match(
    wordSrc,
    /saveResult = await saveFileBuffer\(target, bytes, expectedBaseline \? \{ expectedBaseline \} : undefined\)/,
    'WordEditor must capture saveResult from saveFileBuffer',
  )
  assert.match(
    wordSrc,
    /saveResult = await saveFileBuffer\(target, bytes, \{ forceOverwrite: true \}\)/,
    'WordEditor must capture saveResult from conflict overwrite',
  )
  assert.match(
    wordSrc,
    /let nextBaselineStat: FileBaselineStat \| null = fromSaveBaseline\(saveResult\?\.savedBaseline\)\s+if \(!nextBaselineStat\)/,
    'WordEditor must adopt savedBaseline and only fall back to desktopApi.files.stat when absent',
  )

  // 2. ExcelEditor
  const excelSrc = readRepoFile('src/lightweight-office/editors/ExcelEditor.tsx')
  assert.match(
    excelSrc,
    /saveResult = await saveFileBuffer\(wroteTarget, buffer, expectedBaseline \? \{ expectedBaseline \} : undefined\)/,
    'ExcelEditor must capture saveResult from saveFileBuffer',
  )
  assert.match(
    excelSrc,
    /saveResult = await saveFileBuffer\(wroteTarget, buffer, \{ forceOverwrite: true \}\)/,
    'ExcelEditor must capture saveResult from conflict overwrite',
  )
  assert.match(
    excelSrc,
    /const nextBaselineFromSave = fromSaveBaseline\(saveResult\?\.savedBaseline\)\s+if \(nextBaselineFromSave\) \{\s+baselineStatRef\.current = nextBaselineFromSave\s+\} else \{/,
    'ExcelEditor must adopt savedBaseline and only fall back to desktopApi.files.stat when absent',
  )

  // 3. TextEditor
  const textSrc = readRepoFile('src/lightweight-office/editors/TextEditor.tsx')
  assert.match(
    textSrc,
    /saveResult = await desktopApi\.documents\.saveText\(/,
    'TextEditor must capture saveResult from saveText',
  )
  assert.match(
    textSrc,
    /const nextBaseline = fromSaveBaseline\(saveResult\?\.savedBaseline\)\s+\?\? await readFileBaselineStat\(target, \(path\) => desktopApi\.files\.stat\(path\)\)/,
    'TextEditor must adopt savedBaseline and only fall back to readFileBaselineStat when absent',
  )

  // 4. CodeEditor (saveCurrent + saveAsCurrent)
  const codeSrc = readRepoFile('src/lightweight-office/editors/CodeEditor.tsx')
  const codeAdoptions = codeSrc.match(
    /const nextBaseline = fromSaveBaseline\(saveResult\?\.savedBaseline\)\s+\?\? await readFileBaselineStat\(writePath, \(path\) => desktopApi\.files\.stat\(path\)\)/g,
  ) ?? []
  assert.equal(
    codeAdoptions.length,
    2,
    'CodeEditor must adopt savedBaseline in both saveCurrent and saveAsCurrent',
  )

  // 5. PDF (use-pdf-save.ts: saveDocument + saveAsDocument)
  const pdfSrc = readRepoFile('src/lightweight-office/editors/use-pdf-save.ts')
  const pdfAdoptions = pdfSrc.match(/if \(saveResult\?\.savedBaseline\)/g) ?? []
  assert.equal(
    pdfAdoptions.length,
    2,
    'use-pdf-save.ts must adopt savedBaseline in both saveDocument and saveAsDocument',
  )

  // 6. Presentation (presentation-file-session.ts + use-presentation-file-actions.ts)
  const pptSessionSrc = readRepoFile('src/lightweight-office/utils/presentation-file-session.ts')
  assert.match(
    pptSessionSrc,
    /const savedBaseline = fromSaveBaseline\(saveResult\?\.savedBaseline\)\s+if \(savedBaseline\) \{\s+this\.baselineStat = savedBaseline\s+\} else if \(options\?\.stat\)/,
    'PresentationFileSession must adopt savedBaseline and only fall back to options.stat when absent',
  )
  const pptActionsSrc = readRepoFile('src/lightweight-office/editors/use-presentation-file-actions.ts')
  assert.match(
    pptActionsSrc,
    /const result = await saveFileBuffer\(path, buffer, options\)\s+invalidatePreparedFileCache\(path\)\s+return result/,
    'use-presentation-file-actions.ts must forward SaveDocumentResult from saveFileBuffer',
  )
}

async function main(): Promise<void> {
  await testSaveBaselineHelpersAndSaveFileBuffer()
  await testPresentationSessionAdoptsSavedBaseline()
  await testPdfSaveAdoptsSavedBaseline()
  testAllSixEditorsSourceContracts()
  console.log('test-save-returned-baseline: all checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
