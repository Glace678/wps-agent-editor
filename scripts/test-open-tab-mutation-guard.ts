import assert from 'node:assert/strict'
import {
  executeHistoryRestore,
  isOpenInEditor,
  resolveFileMutationErrorKey,
} from '../src/components/file-manager/file-mutation-guard'
import {
  invalidatePreparedFileCache,
  onPreparedFileCacheInvalidate,
} from '../src/lightweight-office/utils/file-io'
import { useEditorStore } from '../src/stores/editor.store'
import { useFileSessionStore } from '../src/stores/file-session.store'

function resetStores(): void {
  useEditorStore.getState().setCurrentFile(null)
  useFileSessionStore.getState().setDocuments([], null)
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

async function run(): Promise<void> {
  // 1. POSIX background tab blocks history restore without invoking backend or cache invalidation.
  await withPlatform('Linux x86_64', async () => {
    resetStores()
    const activeDoc = '/tmp/wae-synthetic/active.docx'
    const backgroundDoc = '/tmp/wae-synthetic/background.docx'
    const backgroundVariant = '/tmp/wae-synthetic//background.docx'
    useEditorStore.getState().setCurrentFile(activeDoc)
    useFileSessionStore.getState().setDocuments([activeDoc, backgroundDoc], activeDoc)

    assert.equal(isOpenInEditor(activeDoc), true)
    assert.equal(isOpenInEditor(backgroundDoc), true)
    assert.equal(isOpenInEditor(backgroundVariant), true)
    assert.equal(isOpenInEditor('/tmp/wae-synthetic/closed.docx'), false)

    let restoreCalls = 0
    const invalidated: Array<string | undefined> = []
    const unsub = onPreparedFileCacheInvalidate((path) => {
      invalidated.push(path)
    })
    try {
      const outcome = await executeHistoryRestore(backgroundVariant, 'v1', {
        restore: async () => {
          restoreCalls += 1
          return { success: true }
        },
        invalidateCache: invalidatePreparedFileCache,
      })
      assert.deepEqual(outcome, { ok: false, errorKey: 'recentFiles.errorFileOpen' })
      assert.equal(restoreCalls, 0, 'blocked background tab must not invoke historyRestore')
      assert.deepEqual(invalidated, [], 'blocked restore must not invalidate cache')
    } finally {
      unsub()
    }
  })

  // 2. Windows-style path variants (mixed slashes + case) in background tabs also block restore.
  await withPlatform('Win32', async () => {
    resetStores()
    const activeWin = 'C:\\Temp\\WaeSynthetic\\Active.docx'
    const backgroundWin = 'C:\\Temp\\WaeSynthetic\\Background.docx'
    const backgroundWinVariant = 'c:/temp/waesynthetic/background.docx'
    useEditorStore.getState().setCurrentFile(activeWin)
    useFileSessionStore.getState().setDocuments([activeWin, backgroundWin], activeWin)

    assert.equal(isOpenInEditor(backgroundWinVariant), true)

    let restoreCalls = 0
    const outcome = await executeHistoryRestore(backgroundWinVariant, 'v2', {
      restore: async () => {
        restoreCalls += 1
        return { success: true }
      },
      invalidateCache: invalidatePreparedFileCache,
    })
    assert.deepEqual(outcome, { ok: false, errorKey: 'recentFiles.errorFileOpen' })
    assert.equal(restoreCalls, 0)
  })

  // 3. Restoring a closed file succeeds and invalidates the prepared file cache for that path.
  await withPlatform('Linux x86_64', async () => {
    resetStores()
    const closedDoc = '/tmp/wae-synthetic/closed.docx'
    const invalidated: Array<string | undefined> = []
    const unsub = onPreparedFileCacheInvalidate((path) => {
      invalidated.push(path)
    })
    try {
      const calls: Array<{ filePath: string; versionId: string }> = []
      const outcome = await executeHistoryRestore(closedDoc, 'v3', {
        restore: async (filePath, versionId) => {
          calls.push({ filePath, versionId })
          return { success: true }
        },
        invalidateCache: invalidatePreparedFileCache,
      })
      assert.deepEqual(outcome, { ok: true })
      assert.deepEqual(calls, [{ filePath: closedDoc, versionId: 'v3' }])
      assert.deepEqual(
        invalidated,
        [closedDoc],
        'successful restore must invalidate prepared file cache for the restored path',
      )
    } finally {
      unsub()
    }
  })

  // 3b. Degraded restore with historyWarning still invalidates prepared file cache and propagates warning.
  await withPlatform('Linux x86_64', async () => {
    resetStores()
    const degradedDoc = '/tmp/wae-synthetic/degraded-restore.docx'
    const invalidated: Array<string | undefined> = []
    const unsub = onPreparedFileCacheInvalidate((path) => {
      invalidated.push(path)
    })
    try {
      const warningMessage = 'Document restored, but local version history index could not be updated'
      const outcome = await executeHistoryRestore(degradedDoc, 'v3-degraded', {
        restore: async () => ({ success: true, historyWarning: `  ${warningMessage}  ` }),
        invalidateCache: invalidatePreparedFileCache,
      })
      assert.deepEqual(outcome, { ok: true, historyWarning: warningMessage })
      assert.deepEqual(
        invalidated,
        [degradedDoc],
        'degraded restore with historyWarning must still invalidate prepared file cache',
      )
    } finally {
      unsub()
    }
  })

  // 4. Backend cross-window 'file-open' error maps to recentFiles.errorFileOpen and skips cache invalidation.
  await withPlatform('Linux x86_64', async () => {
    resetStores()
    const closedLocally = '/tmp/wae-synthetic/open-in-window-b.docx'
    const invalidated: Array<string | undefined> = []
    const unsub = onPreparedFileCacheInvalidate((path) => {
      invalidated.push(path)
    })
    try {
      const outcome = await executeHistoryRestore(closedLocally, 'v4', {
        restore: async () => ({ success: false, errorCode: 'file-open' }),
        invalidateCache: invalidatePreparedFileCache,
      })
      assert.deepEqual(outcome, { ok: false, errorKey: 'recentFiles.errorFileOpen' })
      assert.deepEqual(invalidated, [])
    } finally {
      unsub()
    }
  })

  // 5. Error code mapping covers all file mutation outcomes.
  assert.equal(resolveFileMutationErrorKey('file-open'), 'recentFiles.errorFileOpen')
  assert.equal(resolveFileMutationErrorKey('name-exists'), 'recentFiles.errorNameExists')
  assert.equal(resolveFileMutationErrorKey('invalid-name'), 'recentFiles.errorInvalidName')
  assert.equal(resolveFileMutationErrorKey('not-found'), 'recentFiles.errorNotFound')
  assert.equal(resolveFileMutationErrorKey('failed'), 'recentFiles.errorOperationFailed')
  assert.equal(resolveFileMutationErrorKey(undefined), 'recentFiles.errorOperationFailed')

  resetStores()
  console.log('open-tab-mutation-guard tests passed')
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
