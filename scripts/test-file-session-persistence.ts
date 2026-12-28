import assert from 'node:assert/strict'
import { registerCloseGuardHandler } from '../src/lib/close-guard'
import {
  flushFileSession,
  installFileSessionPersistence,
} from '../src/lib/file-session-persistence'
import { parentDirectory } from '../src/lib/path'
import {
  createNativeCloseFlowCoordinator,
  runNativeCloseFlow,
} from '../src/lib/use-native-close-guard'
import {
  hasUnreportedDraft,
  registerDocumentDirtyProbe,
  registerDocumentNavigationGuard,
  useEditorStore,
} from '../src/stores/editor.store'
import {
  selectFileSession,
  useFileSessionStore,
} from '../src/stores/file-session.store'
import type { FileSessionState } from '../src/types/desktop-api'

function withNavigatorPlatform(platform: string, fn: () => void): void {
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  try {
    Object.defineProperty(globalThis, 'navigator', { value: { platform }, configurable: true })
    fn()
  } finally {
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator)
    else delete (globalThis as Record<string, unknown>).navigator
  }
}

let session: FileSessionState

withNavigatorPlatform('Win32', () => {
  useFileSessionStore.getState().hydrate({
    mainDirectory: 'C:\\workspace',
    currentDirectory: 'C:\\workspace\\docs',
    recentDirectories: [
      'C:\\workspace\\docs',
      'c:/workspace/docs',
      'C:\\workspace',
    ],
    openFiles: [
      'C:\\workspace\\one.txt',
      'c:/workspace/one.txt',
      'C:\\workspace\\two.docx',
    ],
    activeFile: 'C:\\workspace\\two.docx',
  })

  session = selectFileSession(useFileSessionStore.getState())
  assert.deepEqual(session.recentDirectories, [
    'C:\\workspace\\docs',
    'C:\\workspace',
  ])
  assert.deepEqual(session.openFiles, [
    'C:\\workspace\\one.txt',
    'C:\\workspace\\two.docx',
  ])
  assert.equal(session.activeFile, 'C:\\workspace\\two.docx')

  useFileSessionStore.getState().visitDirectory('C:\\workspace\\src')
  session = selectFileSession(useFileSessionStore.getState())
  assert.equal(session.currentDirectory, 'C:\\workspace\\src')
  assert.deepEqual(session.recentDirectories.slice(0, 3), [
    'C:\\workspace\\src',
    'C:\\workspace\\docs',
    'C:\\workspace',
  ])

  useFileSessionStore.getState().setDocuments([
    'C:\\workspace\\two.docx',
    'C:\\workspace\\one.txt',
  ], 'C:\\workspace\\one.txt')
  session = selectFileSession(useFileSessionStore.getState())
  assert.deepEqual(session.openFiles, [
    'C:\\workspace\\two.docx',
    'C:\\workspace\\one.txt',
  ])
  assert.equal(session.activeFile, 'C:\\workspace\\one.txt')

  useFileSessionStore.getState().setDocuments(session.openFiles, 'C:\\missing.txt')
  assert.equal(useFileSessionStore.getState().activeFile, null)
})

const first = '/workspace/first.txt'
const second = '/workspace/second.txt'
useEditorStore.getState().setCurrentFile(first)
const deferred: Array<() => void> = []
const unregisterNavigation = registerDocumentNavigationGuard((path, open) => {
  assert.equal(path, second)
  deferred.push(open)
  return true
})
useEditorStore.getState().setCurrentFile(second, 'Second file')
assert.equal(useEditorStore.getState().currentFile, first)
assert.equal(deferred.length, 1)
deferred[0]()
assert.equal(useEditorStore.getState().currentFile, second)
assert.equal(useEditorStore.getState().fileName, 'Second file')
unregisterNavigation()

const cleanupOldProbe = registerDocumentDirtyProbe(second, () => false)
const cleanupNewProbe = registerDocumentDirtyProbe(second, () => true)
cleanupOldProbe() // A delayed release may not remove the currently mounted editor.
assert.equal(hasUnreportedDraft(second), true)
assert.equal(hasUnreportedDraft(first), false)
cleanupNewProbe()
assert.equal(hasUnreportedDraft(second), false)

// Windows-style mixed slashes and case must resolve to the same dirty probe and current file.
const winSlash = 'C:/Workspace/Notes.txt'
const winBackslash = 'c:\\workspace\\notes.txt'
const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
try {
  Object.defineProperty(globalThis, 'navigator', { value: { platform: 'Win32' }, configurable: true })
  const cleanupWinProbe = registerDocumentDirtyProbe(winBackslash, () => true)
  assert.equal(hasUnreportedDraft(winSlash), true)
  cleanupWinProbe()
  assert.equal(hasUnreportedDraft(winSlash), false)

  useEditorStore.getState().setCurrentFile(winBackslash)
  let guardCalls = 0
  const unguard = registerDocumentNavigationGuard(() => {
    guardCalls += 1
    return true
  })
  useEditorStore.getState().setCurrentFile(winSlash)
  assert.equal(guardCalls, 0, 'Same Windows path with different case/slashes must not trigger navigation guard')
  unguard()
} finally {
  if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator)
  else delete (globalThis as Record<string, unknown>).navigator
}

// UNC paths must preserve their leading // identity so they never collide with
// POSIX paths, while still deduplicating mixed-case / mixed-slash UNC variants.
withNavigatorPlatform('Win32', () => {
  useFileSessionStore.getState().hydrate({
    mainDirectory: '\\\\fileserver\\shared',
    currentDirectory: '\\\\fileserver\\shared\\docs',
    recentDirectories: [
      '\\\\FILESERVER\\Shared\\docs',
      '//fileserver/shared//docs',
      '/fileserver/shared/docs',
    ],
    openFiles: [
      '\\\\fileserver\\shared\\budget.xlsx',
      '\\\\FILESERVER\\Shared\\Budget.xlsx',
      '//fileserver/shared//budget.xlsx',
      '/fileserver/shared/budget.xlsx',
    ],
    activeFile: '//FILESERVER/Shared/Budget.xlsx',
  })
  session = selectFileSession(useFileSessionStore.getState())
  assert.deepEqual(session.recentDirectories, [
    '\\\\FILESERVER\\Shared\\docs',
    '/fileserver/shared/docs',
  ])
  assert.deepEqual(session.openFiles, [
    '\\\\fileserver\\shared\\budget.xlsx',
    '/fileserver/shared/budget.xlsx',
  ])
  assert.equal(session.activeFile, '\\\\fileserver\\shared\\budget.xlsx')
})

// Pre-hydration directory and document mutations must be merged rather than
// clobbered when initial hydrate() resolves.
{
  useFileSessionStore.setState({
    mainDirectory: null,
    currentDirectory: null,
    recentDirectories: [],
    openFiles: [],
    activeFile: null,
    hydrated: false,
  })
  useFileSessionStore.getState().visitDirectory('/project-b')
  useFileSessionStore.getState().setDocuments(['/project-b/draft.md'], '/project-b/draft.md')
  useFileSessionStore.getState().hydrate({
    mainDirectory: '/project-a',
    currentDirectory: '/project-a',
    recentDirectories: ['/project-a'],
    openFiles: ['/project-a/readme.md', '/project-b/draft.md'],
    activeFile: '/project-a/readme.md',
  })
  session = selectFileSession(useFileSessionStore.getState())
  assert.equal(session.mainDirectory, '/project-a')
  assert.equal(session.currentDirectory, '/project-b')
  assert.deepEqual(session.recentDirectories, ['/project-b', '/project-a'])
  assert.deepEqual(session.openFiles, ['/project-b/draft.md', '/project-a/readme.md'])
  assert.equal(session.activeFile, '/project-b/draft.md')
}

assert.equal(parentDirectory('\\\\?\\UNC\\server\\share', true), null)
assert.equal(parentDirectory('\\\\?\\UNC\\server\\share\\', true), null)
assert.equal(parentDirectory('\\\\?\\UNC\\server\\share\\docs', true), '\\\\?\\UNC\\server\\share\\')
assert.equal(parentDirectory('\\\\?\\UNC\\server\\share\\docs\\q4', true), '\\\\?\\UNC\\server\\share\\docs')
assert.equal(parentDirectory('\\\\?\\C:\\', true), null)
assert.equal(parentDirectory('\\\\?\\C:\\Users\\docs', true), '\\\\?\\C:\\Users')

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function runCloseFlushTests(): Promise<void> {
// 1. Tab change immediately followed by close/quit must await pending saveSession before confirming close.
{
  const saved: FileSessionState[] = []
  const pendingSaves: Array<Deferred<void>> = []
  const dispose = installFileSessionPersistence((snapshot) => {
    saved.push(snapshot)
    const deferred = createDeferred<void>()
    pendingSaves.push(deferred)
    return deferred.promise
  })

  try {
    useFileSessionStore.getState().setDocuments(
      ['/workspace/alpha.txt', '/workspace/beta.txt'],
      '/workspace/beta.txt',
    )

    let proceeded = false
    const controller = new AbortController()
    const closePromise = runNativeCloseFlow({
      signal: controller.signal,
      onProceed: () => {
        proceeded = true
      },
      flushTimeoutMs: 500,
    })

    // Allow runCloseGuard to resolve and flushFileSession to kick off saveSession.
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(pendingSaves.length, 1, 'Close flow must trigger the pending saveSession IPC')
    assert.equal(proceeded, false, 'Close must not confirm before saveSession completes')
    assert.equal(saved[0]?.activeFile, '/workspace/beta.txt')

    pendingSaves[0].resolve()
    await closePromise
    assert.equal(proceeded, true, 'Close must confirm once saveSession resolves')
  } finally {
    dispose()
  }
}

// 2. An in-flight saveSession followed by another tab change and immediate close must await both saves.
{
  const saved: FileSessionState[] = []
  const pendingSaves: Array<Deferred<void>> = []
  const dispose = installFileSessionPersistence((snapshot) => {
    saved.push(snapshot)
    const deferred = createDeferred<void>()
    pendingSaves.push(deferred)
    return deferred.promise
  })

  try {
    useFileSessionStore.getState().setDocuments(['/workspace/one.txt'], '/workspace/one.txt')
    // Let the queued microtask start the first saveSession IPC.
    await Promise.resolve()
    assert.equal(pendingSaves.length, 1)
    assert.equal(saved[0]?.activeFile, '/workspace/one.txt')

    // Second tab change arrives while first saveSession is still in-flight.
    useFileSessionStore.getState().setDocuments(
      ['/workspace/one.txt', '/workspace/two.txt'],
      '/workspace/two.txt',
    )

    let proceeded = false
    const closePromise = runNativeCloseFlow({
      signal: new AbortController().signal,
      onProceed: () => {
        proceeded = true
      },
      flushTimeoutMs: 500,
    })

    // Finish first save -> should immediately start second save, NOT confirm close yet.
    pendingSaves[0].resolve()
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(pendingSaves.length, 2, 'Queued snapshot must start saving after in-flight save finishes')
    assert.equal(saved[1]?.activeFile, '/workspace/two.txt')
    assert.equal(proceeded, false, 'Close must wait for the latest snapshot to finish saving')

    pendingSaves[1].resolve()
    await closePromise
    assert.equal(proceeded, true, 'Close must confirm after all queued snapshots finish saving')
  } finally {
    dispose()
  }
}

// 3. Rejecting saveSession must not trap the user on close/quit.
{
  const originalError = console.error
  console.error = () => {}
  const dispose = installFileSessionPersistence(async () => {
    throw new Error('simulated IPC failure')
  })

  try {
    useFileSessionStore.getState().visitDirectory('/workspace/failing-save')
    let proceeded = false
    await runNativeCloseFlow({
      signal: new AbortController().signal,
      onProceed: () => {
        proceeded = true
      },
      flushTimeoutMs: 500,
    })
    assert.equal(proceeded, true, 'Close must still proceed when saveSession rejects')
  } finally {
    dispose()
    console.error = originalError
  }
}

// 4. Hanging saveSession must time out and still allow close/quit to proceed.
{
  const dispose = installFileSessionPersistence(() => new Promise<void>(() => {}))
  try {
    useFileSessionStore.getState().visitDirectory('/workspace/hanging-save')
    let proceeded = false
    const startedAt = Date.now()
    await runNativeCloseFlow({
      signal: new AbortController().signal,
      onProceed: () => {
        proceeded = true
      },
      flushTimeoutMs: 30,
    })
    assert.equal(proceeded, true, 'Close must proceed after flush timeout when saveSession hangs')
    assert.ok(Date.now() - startedAt < 500, 'Flush timeout should bound close latency')
  } finally {
    dispose()
  }
}

// 5. Cancelling the dirty-document guard must still invoke onCancel without calling onProceed.
{
  const unregisterGuard = registerCloseGuardHandler(async () => false)
  try {
    let proceeded = false
    let cancelled = false
    await runNativeCloseFlow({
      signal: new AbortController().signal,
      onProceed: () => {
        proceeded = true
      },
      onCancel: () => {
        cancelled = true
      },
      flushTimeoutMs: 50,
    })
    assert.equal(proceeded, false)
    assert.equal(cancelled, true)
  } finally {
    unregisterGuard()
  }
}

// 6. Aborting the close flow while flushFileSession is pending must not invoke onProceed.
{
  const deferred = createDeferred<void>()
  const dispose = installFileSessionPersistence(() => deferred.promise)
  try {
    useFileSessionStore.getState().visitDirectory('/workspace/aborted-close')
    let proceeded = false
    const controller = new AbortController()
    const closePromise = runNativeCloseFlow({
      signal: controller.signal,
      onProceed: () => {
        proceeded = true
      },
      flushTimeoutMs: 500,
    })

    await Promise.resolve()
    await Promise.resolve()
    controller.abort()
    deferred.resolve()
    await closePromise
    assert.equal(proceeded, false, 'Aborted close flow must not confirm close after flush settles')
  } finally {
    dispose()
  }
}

// 7. flushFileSession resolves cleanly when no persistence subscriber is installed.
await flushFileSession()

// 8. Initial hydrate() (hydrated: false -> true) must not trigger saveSession.
{
  const saved: FileSessionState[] = []
  useFileSessionStore.setState({
    mainDirectory: null,
    currentDirectory: null,
    recentDirectories: [],
    openFiles: [],
    activeFile: null,
    hydrated: false,
  })
  const dispose = installFileSessionPersistence(async (snapshot) => {
    saved.push(snapshot)
  })
  try {
    useFileSessionStore.getState().hydrate({
      mainDirectory: null,
      currentDirectory: null,
      recentDirectories: [],
      openFiles: [],
      activeFile: null,
    })
    await Promise.resolve()
    await flushFileSession()
    assert.equal(saved.length, 0, 'Hydration transition must not overwrite disk session')

    useFileSessionStore.getState().visitDirectory('/workspace/after-hydrate')
    await Promise.resolve()
    await flushFileSession()
    assert.equal(saved.length, 1, 'Post-hydration visitDirectory must trigger saveSession')
    assert.equal(saved[0]?.currentDirectory, '/workspace/after-hydrate')

    useFileSessionStore.getState().setDocuments(
      ['/workspace/after-hydrate/doc.md'],
      '/workspace/after-hydrate/doc.md',
    )
    await Promise.resolve()
    await flushFileSession()
    assert.equal(saved.length, 2, 'Post-hydration setDocuments must trigger saveSession')
    assert.equal(saved[1]?.activeFile, '/workspace/after-hydrate/doc.md')
  } finally {
    dispose()
  }
}

// 9. Active quit flow superseded by reload/close emits cancelQuit once so WindowGuard unlocks.
{
  let quitArmed = false
  let cancelQuitCalls = 0
  let confirmQuitCalls = 0
  let confirmReloadCalls = 0
  let confirmCloseCalls = 0
  const promptDeferreds: Array<{ deferred: Deferred<boolean>; signal: AbortSignal }> = []

  const unregisterGuard = registerCloseGuardHandler((signal) => {
    const deferred = createDeferred<boolean>()
    promptDeferreds.push({ deferred, signal })
    signal.addEventListener('abort', () => deferred.resolve(false), { once: true })
    return deferred.promise
  })

  try {
    const coordinator = createNativeCloseFlowCoordinator({
      cancelQuit: async () => {
        cancelQuitCalls += 1
        quitArmed = false
      },
      flushTimeoutMs: 50,
    })

    quitArmed = true
    const quitFlow = coordinator.beginFlow(
      'quit',
      () => { confirmQuitCalls += 1; quitArmed = false },
      () => { cancelQuitCalls += 1; quitArmed = false },
    )
    const reloadFlow = coordinator.beginFlow('reload', () => { confirmReloadCalls += 1 })
    assert.equal(promptDeferreds[0].signal.aborted, true)
    assert.equal(cancelQuitCalls, 1)
    assert.equal(quitArmed, false)
    promptDeferreds[1].deferred.resolve(true)
    await Promise.all([quitFlow, reloadFlow])
    assert.equal(confirmQuitCalls, 0)
    assert.equal(confirmReloadCalls, 1)
    assert.equal(cancelQuitCalls, 1)

    quitArmed = true
    const quitFlow2 = coordinator.beginFlow(
      'quit',
      () => { confirmQuitCalls += 1; quitArmed = false },
      () => { cancelQuitCalls += 1; quitArmed = false },
    )
    const closeFlow = coordinator.beginFlow('close', () => { confirmCloseCalls += 1 })
    assert.equal(promptDeferreds[2].signal.aborted, true)
    assert.equal(cancelQuitCalls, 2)
    assert.equal(quitArmed, false)
    promptDeferreds[3].deferred.resolve(true)
    await Promise.all([quitFlow2, closeFlow])
    assert.equal(confirmCloseCalls, 1)
    assert.equal(cancelQuitCalls, 2)
  } finally {
    unregisterGuard()
  }
}

console.log('PASS  file session hydration, directory history, tab order, active file, close-time session flush, quit-abort cancelQuit coordination, deferred navigation, and draft-probe identity')
}

runCloseFlushTests().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
