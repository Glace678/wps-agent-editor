import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  EXCEL_IMAGE_PASTE_UNSUPPORTED_HINT,
  isExcelAsyncPasteStillCurrent,
  runGuardedExcelAsyncPaste,
  type ExcelClipboardPastePayload,
} from '../src/lightweight-office/utils/excel-clipboard-paste'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

interface FakeWorkbookApi {
  id: string
}

async function runAsyncPasteRaceTests() {
  const selectionCache = { isPasteAction: false }
  const initialIsPasteAction = selectionCache.isPasteAction

  // 1. Stale loadGenerationRef (e.g., same-path conflict reload while clipboard read is pending)
  {
    const apiA: FakeWorkbookApi = { id: 'workbook-a' }
    let generation = 1
    const filePath = '/workspace/bookA.xlsx'
    let workbookApi: FakeWorkbookApi | null = apiA
    let ready = true
    const overlay = { isConnected: true }

    const deferred = createDeferred<ExcelClipboardPastePayload | null>()
    const hints: string[] = []
    let dispatchedCount = 0
    let pasteActionMutated = false

    const pastePromise = runGuardedExcelAsyncPaste({
      snapshot: { generation, filePath, api: apiA },
      state: {
        getGeneration: () => generation,
        getFilePath: () => filePath,
        getWorkbookApi: () => workbookApi,
        isReady: () => ready,
        overlay,
      },
      readClipboard: () => deferred.promise,
      applyPayload: (payload) => {
        if (!payload) {
          hints.push('Press Ctrl+V to paste')
          return
        }
        selectionCache.isPasteAction = true
        pasteActionMutated = true
        dispatchedCount += 1
        selectionCache.isPasteAction = false
      },
    })

    // Conflict reload on the same path increments loadGenerationRef before clipboard resolves.
    generation += 1
    deferred.resolve({ html: '<table><tr><td>stale</td></tr></table>', text: 'stale', hasImage: false })
    await pastePromise

    assert.equal(hints.length, 0, 'stale generation must not trigger showPasteHint')
    assert.equal(dispatchedCount, 0, 'stale generation must not dispatch synthetic paste')
    assert.equal(pasteActionMutated, false, 'stale generation must not touch selectionCache.isPasteAction')
    assert.equal(selectionCache.isPasteAction, initialIsPasteAction)
  }

  // 2. Switched filePath (tab switch bookA.xlsx -> bookB.xlsx) with null clipboard result
  {
    const apiA: FakeWorkbookApi = { id: 'workbook-a' }
    const generation = 3
    let currentPath = '/workspace/bookA.xlsx'
    const overlay = { isConnected: true }

    const deferred = createDeferred<ExcelClipboardPastePayload | null>()
    const hints: string[] = []
    let applied = false

    const pastePromise = runGuardedExcelAsyncPaste({
      snapshot: { generation, filePath: currentPath, api: apiA },
      state: {
        getGeneration: () => generation,
        getFilePath: () => currentPath,
        getWorkbookApi: () => apiA,
        isReady: () => true,
        overlay,
      },
      readClipboard: () => deferred.promise,
      applyPayload: (payload) => {
        applied = true
        if (!payload) {
          hints.push('Press Ctrl+V to paste')
        }
      },
    })

    // User switches to bookB.xlsx before clipboard read settles with null (permission denied).
    currentPath = '/workspace/bookB.xlsx'
    deferred.resolve(null)
    await pastePromise

    assert.equal(applied, false, 'switched filePath must silently drop stale clipboard receipt')
    assert.equal(hints.length, 0, 'switched filePath must not emit showPasteHint onto the new tab')
  }

  // 3. Switched workbook API, readyRef=false, or detached overlay.isConnected=false
  for (const mutationKind of ['workbook-swapped', 'not-ready', 'overlay-disconnected'] as const) {
    const apiA: FakeWorkbookApi = { id: 'workbook-a' }
    const apiB: FakeWorkbookApi = { id: 'workbook-b' }
    const generation = 5
    const filePath = '/workspace/bookA.xlsx'
    let workbookApi: FakeWorkbookApi | null = apiA
    let ready = true
    const overlay = { isConnected: true }

    const deferred = createDeferred<ExcelClipboardPastePayload | null>()
    const hints: string[] = []
    let pasteActionMutated = false

    const pastePromise = runGuardedExcelAsyncPaste({
      snapshot: { generation, filePath, api: apiA },
      state: {
        getGeneration: () => generation,
        getFilePath: () => filePath,
        getWorkbookApi: () => workbookApi,
        isReady: () => ready,
        overlay,
      },
      readClipboard: () => deferred.promise,
      applyPayload: (payload) => {
        if (!payload) {
          hints.push('Press Ctrl+V to paste')
          return
        }
        if (!payload.text && payload.hasImage) {
          hints.push(EXCEL_IMAGE_PASTE_UNSUPPORTED_HINT)
          return
        }
        selectionCache.isPasteAction = true
        pasteActionMutated = true
        selectionCache.isPasteAction = false
      },
    })

    if (mutationKind === 'workbook-swapped') {
      workbookApi = apiB
    } else if (mutationKind === 'not-ready') {
      ready = false
    } else {
      overlay.isConnected = false
    }

    deferred.resolve({ html: '', text: '', hasImage: true })
    await pastePromise

    assert.equal(hints.length, 0, `${mutationKind}: must not show image-unsupported paste hint`)
    assert.equal(pasteActionMutated, false, `${mutationKind}: must not mutate selectionCache.isPasteAction`)
    assert.equal(selectionCache.isPasteAction, initialIsPasteAction)
  }

  // 4. Same-tab active workbook still executes applyPayload normally
  {
    const apiA: FakeWorkbookApi = { id: 'workbook-a' }
    const generation = 7
    const filePath = '/workspace/bookA.xlsx'
    const overlay = { isConnected: true }

    const snapshot = { generation, filePath, api: apiA }
    const state = {
      getGeneration: () => generation,
      getFilePath: () => filePath,
      getWorkbookApi: () => apiA,
      isReady: () => true,
      overlay,
    }
    assert.equal(isExcelAsyncPasteStillCurrent(snapshot, state), true)

    const received: Array<ExcelClipboardPastePayload | null> = []
    await runGuardedExcelAsyncPaste({
      snapshot,
      state,
      readClipboard: async () => ({ html: '<table><tr><td>ok</td></tr></table>', text: 'ok', hasImage: false }),
      applyPayload: (payload) => {
        received.push(payload)
      },
    })

    assert.equal(received.length, 1)
    assert.equal(received[0]?.text, 'ok')
  }
}

function runStructuralWiringAssertions() {
  const excelSrc = fs.readFileSync(
    path.join(root, 'src', 'lightweight-office', 'editors', 'ExcelEditor.tsx'),
    'utf8',
  )

  // dispatchExcelSyntheticPaste must guard on !overlay.isConnected before touching selectionCache.isPasteAction
  const dispatchMatch = excelSrc.match(
    /function dispatchExcelSyntheticPaste\([\s\S]*?\n\}/,
  )
  assert.ok(dispatchMatch, 'Expected dispatchExcelSyntheticPaste definition in ExcelEditor.tsx')
  const dispatchBody = dispatchMatch[0]
  const isConnectedIdx = dispatchBody.indexOf('!overlay.isConnected')
  const pasteActionIdx = dispatchBody.indexOf('selectionCache.isPasteAction = true')
  assert.ok(isConnectedIdx > 0, 'dispatchExcelSyntheticPaste must check !overlay.isConnected')
  assert.ok(
    isConnectedIdx < pasteActionIdx,
    'dispatchExcelSyntheticPaste must check !overlay.isConnected before mutating selectionCache.isPasteAction',
  )

  // Shared async paste helper must wire generation, path, api, ready, and overlay.isConnected guards
  assert.match(excelSrc, /runGuardedExcelAsyncPaste\(\{/)
  assert.match(excelSrc, /const capturedGen = loadGenerationRef\.current/)
  assert.match(excelSrc, /const capturedPath = targetIdentityRef\.current\.filePath/)
  assert.match(excelSrc, /const capturedApi = api/)
  assert.match(excelSrc, /paste:\s*\(invocation\)\s*=>\s*runExcelAsyncPaste\(invocation,\s*false\)/)
  assert.match(excelSrc, /pasteTextOnly:\s*\(invocation\)\s*=>\s*runExcelAsyncPaste\(invocation,\s*true\)/)
}

async function main() {
  await runAsyncPasteRaceTests()
  runStructuralWiringAssertions()
  console.log('test-excel-async-paste-guards: all assertions passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
