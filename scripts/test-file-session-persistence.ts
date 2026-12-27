import assert from 'node:assert/strict'
import { registerCloseGuardHandler } from '../src/lib/close-guard'
import {
  flushFileSession,
  installFileSessionPersistence,
} from '../src/lib/file-session-persistence'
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

let session = selectFileSession(useFileSessionStore.getState())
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

// 8. Active quit flow superseded by reload must emit cancelQuit once so backend WindowGuard unlocks.
{
  let quitArmed = false
  let cancelQuitCalls = 0
  let confirmQuitCalls = 0
  let confirmReloadCalls = 0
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

    // Simulate QUIT_REQUESTED_EVENT after backend armed quit and renderer ackQuit() disarmed fallback.
    quitArmed = true
    const quitFlow = coordinator.beginFlow(
      'quit',
      () => {
        confirmQuitCalls += 1
        quitArmed = false
      },
      () => {
        cancelQuitCalls += 1
        quitArmed = false
      },
    )

    assert.equal(promptDeferreds.length, 1, 'Quit flow must open dirty-document prompt')
    assert.equal(coordinator.getActiveFlow()?.kind, 'quit')

    // RELOAD_REQUEST_EVENT arrives while quit prompt is still open.
    const reloadFlow = coordinator.beginFlow('reload', () => {
      confirmReloadCalls += 1
    })

    assert.equal(promptDeferreds[0].signal.aborted, true, 'Superseded quit prompt must be aborted')
    assert.equal(cancelQuitCalls, 1, 'Superseding active quit with reload must invoke cancelQuit once')
    assert.equal(quitArmed, false, 'Backend quit guard must unlock after reload supersedes quit')
    assert.equal(coordinator.getActiveFlow()?.kind, 'reload')

    // Resolve the reload prompt and verify both flows settle cleanly.
    promptDeferreds[1].deferred.resolve(true)
    await Promise.all([quitFlow, reloadFlow])
    assert.equal(confirmQuitCalls, 0, 'Aborted quit flow must not confirmQuit')
    assert.equal(confirmReloadCalls, 1, 'Reload flow must proceed after prompt resolves')
    assert.equal(cancelQuitCalls, 1, 'cancelQuit must not be invoked a second time')
    assert.equal(coordinator.getActiveFlow(), null, 'Completed reload flow must clear flowRef')
  } finally {
    unregisterGuard()
  }
}

// 9. Active quit flow superseded by close must also emit cancelQuit once and unlock WindowGuard.
{
  let quitArmed = false
  let cancelQuitCalls = 0
  let confirmQuitCalls = 0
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
      () => {
        confirmQuitCalls += 1
        quitArmed = false
      },
      () => {
        cancelQuitCalls += 1
        quitArmed = false
      },
    )

    const closeFlow = coordinator.beginFlow('close', () => {
      confirmCloseCalls += 1
    })

    assert.equal(promptDeferreds[0].signal.aborted, true, 'Superseded quit prompt must be aborted')
    assert.equal(cancelQuitCalls, 1, 'Superseding active quit with close must invoke cancelQuit once')
    assert.equal(quitArmed, false, 'Backend quit guard must unlock after close supersedes quit')

    promptDeferreds[1].deferred.resolve(true)
    await Promise.all([quitFlow, closeFlow])
    assert.equal(confirmQuitCalls, 0, 'Aborted quit flow must not confirmQuit')
    assert.equal(confirmCloseCalls, 1, 'Close flow must proceed after prompt resolves')
    assert.equal(cancelQuitCalls, 1, 'cancelQuit must not be invoked a second time')
    assert.equal(coordinator.getActiveFlow(), null)
  } finally {
    unregisterGuard()
  }
}

// 10. Duplicate quit, QUIT_CANCEL_EVENT, and completed quit must not spuriously invoke cancelQuit.
{
  let quitArmed = false
  let cancelQuitCalls = 0
  let confirmQuitCalls = 0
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

    // 10a. Second QUIT_REQUESTED_EVENT while quit is active must not cancel the new quit.
    quitArmed = true
    const firstQuit = coordinator.beginFlow(
      'quit',
      () => { confirmQuitCalls += 1 },
      () => { cancelQuitCalls += 1 },
    )
    const secondQuit = coordinator.beginFlow(
      'quit',
      () => {
        confirmQuitCalls += 1
        quitArmed = false
      },
      () => {
        cancelQuitCalls += 1
        quitArmed = false
      },
    )
    assert.equal(promptDeferreds[0].signal.aborted, true)
    assert.equal(cancelQuitCalls, 0, 'Repeated quit request must not echo cancelQuit')
    assert.equal(quitArmed, true)

    // 10b. QUIT_CANCEL_EVENT cancels locally without echoing cancelQuit back to native shell.
    coordinator.cancelActiveFlow()
    assert.equal(promptDeferreds[1].signal.aborted, true)
    assert.equal(coordinator.getActiveFlow(), null)
    await Promise.all([firstQuit, secondQuit])
    assert.equal(cancelQuitCalls, 0, 'QUIT_CANCEL_EVENT must not invoke cancelQuit')
    assert.equal(confirmQuitCalls, 0)

    // 10c. Normally completed quit clears flowRef so a later close does not call cancelQuit.
    quitArmed = true
    const completedQuit = coordinator.beginFlow(
      'quit',
      () => {
        confirmQuitCalls += 1
        quitArmed = false
      },
      () => {
        cancelQuitCalls += 1
        quitArmed = false
      },
    )
    promptDeferreds[2].deferred.resolve(true)
    await completedQuit
    assert.equal(confirmQuitCalls, 1)
    assert.equal(quitArmed, false)
    assert.equal(coordinator.getActiveFlow(), null)

    const laterClose = coordinator.beginFlow('close', () => {
      confirmCloseCalls += 1
    })
    promptDeferreds[3].deferred.resolve(true)
    await laterClose
    assert.equal(confirmCloseCalls, 1)
    assert.equal(cancelQuitCalls, 0, 'Close after a completed quit must not spuriously invoke cancelQuit')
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
