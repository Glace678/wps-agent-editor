import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerCloseGuardHandler } from '../src/lib/close-guard'
import {
  flushFileSession,
  installFileSessionPersistence,
  restoreStartupFileSession,
} from '../src/lib/file-session-persistence'
import { parentDirectory } from '../src/lib/path'
import {
  createNativeCloseFlowCoordinator,
  runNativeCloseFlow,
} from '../src/lib/use-native-close-guard'
import { DESKTOP_COMMANDS } from '../src/platform/commands'
import { desktopApi } from '../src/platform/desktop'
import {
  MAX_CACHED_GRANTS,
  forgetFileGrant,
  getFileGrantId,
  registerFileGrant,
} from '../src/platform/grants'
import { configureTauriBindings } from '../src/platform/transport'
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

// 10. Startup session restoration converges on FileSessionStore + drainStartupFiles
// and never falls back to cross-window localStorage['notepad-last-file'].
{
  const resetStoresForStartup = () => {
    useEditorStore.getState().setCurrentFile(null)
    useFileSessionStore.setState({
      mainDirectory: null,
      currentDirectory: null,
      recentDirectories: [],
      openFiles: [],
      activeFile: null,
      hydrated: false,
    })
  }

  const createMemoryStorage = (initial: Record<string, string>) => {
    const map = new Map(Object.entries(initial))
    return {
      get: (key: string) => map.get(key) ?? null,
      removeItem: (key: string) => {
        map.delete(key)
      },
    }
  }

  // (a) Secondary window: files_session_load returns empty snapshot while
  // localStorage['notepad-last-file'] has main window's last text file -> stays blank.
  resetStoresForStartup()
  const secondaryStorage = createMemoryStorage({
    'notepad-last-file': '/workspace/main-window-secret.txt',
  })
  const preloadedSecondary: string[] = []
  let secondaryHydratedCallback = false
  await restoreStartupFileSession({
    restoredSession: {
      mainDirectory: null,
      currentDirectory: null,
      recentDirectories: [],
      openFiles: [],
      activeFile: null,
    },
    restoreDocuments: true,
    drainStartupFiles: async () => 0,
    preloadEditor: (filePath) => preloadedSecondary.push(filePath),
    onHydrated: () => {
      secondaryHydratedCallback = true
    },
    storage: secondaryStorage,
  })
  assert.equal(secondaryHydratedCallback, true)
  assert.equal(useEditorStore.getState().currentFile, null, 'Secondary window must remain blank despite notepad-last-file')
  assert.deepEqual(useFileSessionStore.getState().openFiles, [])
  assert.equal(useFileSessionStore.getState().activeFile, null)
  assert.deepEqual(preloadedSecondary, [])
  assert.equal(secondaryStorage.get('notepad-last-file'), null, 'Legacy notepad-last-file key should be cleaned up on startup')

  // (b) Main window after closing all tabs: directories persist, openFiles/activeFile
  // are empty, and stale notepad-last-file exists -> stays blank on restart.
  resetStoresForStartup()
  const closedAllStorage = createMemoryStorage({
    'notepad-last-file': '/workspace/closed-doc.md',
  })
  await restoreStartupFileSession({
    restoredSession: {
      mainDirectory: '/workspace',
      currentDirectory: '/workspace',
      recentDirectories: ['/workspace'],
      openFiles: [],
      activeFile: null,
    },
    restoreDocuments: true,
    drainStartupFiles: async () => 0,
    storage: closedAllStorage,
  })
  assert.equal(useEditorStore.getState().currentFile, null, 'Main window with all tabs closed must remain blank on restart')
  assert.equal(useFileSessionStore.getState().mainDirectory, '/workspace')
  assert.deepEqual(useFileSessionStore.getState().openFiles, [])
  assert.equal(useFileSessionStore.getState().activeFile, null)
  assert.equal(closedAllStorage.get('notepad-last-file'), null)

  // (c) Explicit startup file queue (e.g. app_window_new(path)) via drainStartupFiles()
  // still opens the requested target file without clobbering it.
  resetStoresForStartup()
  await restoreStartupFileSession({
    restoredSession: {
      mainDirectory: null,
      currentDirectory: null,
      recentDirectories: [],
      openFiles: [],
      activeFile: null,
    },
    restoreDocuments: true,
    drainStartupFiles: async () => {
      useEditorStore.getState().setCurrentFile('/workspace/explicit-launch.txt')
      return 1
    },
    storage: createMemoryStorage({ 'notepad-last-file': '/workspace/stale.txt' }),
  })
  assert.equal(
    useEditorStore.getState().currentFile,
    '/workspace/explicit-launch.txt',
    'Explicit startup file from drainStartupFiles() must still open',
  )

  // (d) Normal main window session restoration still restores activeFile and preloads editor,
  // while notepad-startup-behavior === 'new' (restoreDocuments === false) keeps documents blank.
  resetStoresForStartup()
  const preloadedMain: string[] = []
  await restoreStartupFileSession({
    restoredSession: {
      mainDirectory: '/workspace',
      currentDirectory: '/workspace',
      recentDirectories: ['/workspace'],
      openFiles: ['/workspace/first.txt', '/workspace/second.md'],
      activeFile: '/workspace/second.md',
    },
    restoreDocuments: true,
    drainStartupFiles: async () => 0,
    preloadEditor: (filePath) => preloadedMain.push(filePath),
    storage: createMemoryStorage({}),
  })
  assert.deepEqual(preloadedMain, ['/workspace/second.md'])
  assert.equal(useEditorStore.getState().currentFile, '/workspace/second.md')
  assert.deepEqual(useFileSessionStore.getState().openFiles, ['/workspace/first.txt', '/workspace/second.md'])
  assert.equal(useFileSessionStore.getState().activeFile, '/workspace/second.md')

  resetStoresForStartup()
  await restoreStartupFileSession({
    restoredSession: {
      mainDirectory: '/workspace',
      currentDirectory: '/workspace',
      recentDirectories: ['/workspace'],
      openFiles: ['/workspace/first.txt'],
      activeFile: '/workspace/first.txt',
    },
    restoreDocuments: false,
    drainStartupFiles: async () => 0,
    storage: createMemoryStorage({}),
  })
  assert.equal(useEditorStore.getState().currentFile, null)
  assert.deepEqual(useFileSessionStore.getState().openFiles, [])
  assert.equal(useFileSessionStore.getState().activeFile, null)
  assert.equal(useFileSessionStore.getState().mainDirectory, '/workspace')

  // (e) Restricted WebView safety (#727): throwing localStorage getter must not abort restoreStartupFileSession.
  resetStoresForStartup()
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const restrictedWindow = {}
  Object.defineProperty(restrictedWindow, 'localStorage', {
    configurable: true,
    get() {
      throw new DOMException('The operation is insecure.', 'SecurityError')
    },
  })
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: restrictedWindow,
  })
  try {
    await restoreStartupFileSession({
      restoredSession: {
        mainDirectory: '/workspace',
        currentDirectory: '/workspace',
        recentDirectories: ['/workspace'],
        openFiles: ['/workspace/safe.txt'],
        activeFile: '/workspace/safe.txt',
      },
      restoreDocuments: true,
      drainStartupFiles: async () => 0,
    })
    assert.equal(useEditorStore.getState().currentFile, '/workspace/safe.txt')
  } finally {
    if (originalWindowDescriptor) {
      Object.defineProperty(globalThis, 'window', originalWindowDescriptor)
    } else {
      delete (globalThis as Record<string, unknown>).window
    }
  }

  // (f) Source contract: no writer in TextEditor.tsx and no fallback reader in App.tsx.
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const appSource = fs.readFileSync(path.join(repoRoot, 'src/App.tsx'), 'utf8')
  assert.equal(
    appSource.includes("safeStorage.get('notepad-startup-behavior')"),
    true,
    'src/App.tsx must read notepad-startup-behavior through safeStorage',
  )
  const textEditorSource = fs.readFileSync(
    path.join(repoRoot, 'src/lightweight-office/editors/TextEditor.tsx'),
    'utf8',
  )
  assert.equal(
    appSource.includes('notepad-last-file'),
    false,
    'src/App.tsx must not reference legacy notepad-last-file fallback',
  )
  assert.equal(
    textEditorSource.includes('notepad-last-file'),
    false,
    'TextEditor.tsx must not write legacy notepad-last-file',
  )
}

// 11. desktopApi.files.saveSession filters ungranted/evicted/forgotten paths and calibrates activeFile.
{
  interface CapturedSessionPayload {
    mainDirectory: { path: string; grantId: string } | null
    currentDirectory: { path: string; grantId: string } | null
    recentDirectories: Array<{ path: string; grantId: string }>
    openFiles: Array<{ path: string; grantId: string }>
    activeFile: string | null
  }

  const capturedPayloads: CapturedSessionPayload[] = []
  configureTauriBindings({
    invoke: async <T>(command: string, args?: unknown): Promise<T> => {
      if (command === DESKTOP_COMMANDS.files.saveSession) {
        const record = args as { session: CapturedSessionPayload }
        capturedPayloads.push(record.session)
        return undefined as T
      }
      throw new Error(`Unexpected command in saveSession test: ${command}`)
    },
  })

  try {
    // (a) LRU eviction (> MAX_CACHED_GRANTS): evicted recentDirectory is skipped without throwing.
    const evictedDir = '/save-session-lru/evicted-recent'
    const activeWorkspace = '/save-session-lru/active-workspace'
    const activeDoc = '/save-session-lru/active-workspace/doc.md'

    registerFileGrant({ path: evictedDir, grantId: 'grant-evicted-dir' }, 'browse')
    for (let i = 0; i < MAX_CACHED_GRANTS + 16; i += 1) {
      registerFileGrant({ path: `/save-session-lru/noise/item-${i}`, grantId: `grant-noise-${i}` }, 'browse')
    }
    registerFileGrant({ path: activeWorkspace, grantId: 'grant-active-workspace' }, 'browse')
    registerFileGrant({ path: activeDoc, grantId: 'grant-active-doc' }, 'document')
    assert.equal(getFileGrantId(evictedDir), undefined, 'Oldest browse grant must be evicted past MAX_CACHED_GRANTS')

    await desktopApi.files.saveSession({
      mainDirectory: activeWorkspace,
      currentDirectory: activeWorkspace,
      recentDirectories: [evictedDir, activeWorkspace],
      openFiles: [activeDoc],
      activeFile: activeDoc,
    })

    assert.equal(capturedPayloads.length, 1, 'Evicted recentDirectory must not block saveSession IPC')
    assert.deepEqual(capturedPayloads[0], {
      mainDirectory: { path: activeWorkspace, grantId: 'grant-active-workspace' },
      currentDirectory: { path: activeWorkspace, grantId: 'grant-active-workspace' },
      recentDirectories: [{ path: activeWorkspace, grantId: 'grant-active-workspace' }],
      openFiles: [{ path: activeDoc, grantId: 'grant-active-doc' }],
      activeFile: activeDoc,
    })

    // (b) forgetFileGrant on activeFile (rename/delete): skips forgotten file and falls back activeFile to last surviving openFile.
    const docOne = '/save-session-forget/one.md'
    const docTwo = '/save-session-forget/two.md'
    const docDir = '/save-session-forget'
    registerFileGrant({ path: docDir, grantId: 'grant-doc-dir' }, 'browse')
    registerFileGrant({ path: docOne, grantId: 'grant-doc-one' }, 'document')
    registerFileGrant({ path: docTwo, grantId: 'grant-doc-two' }, 'document')
    forgetFileGrant(docTwo)

    await desktopApi.files.saveSession({
      mainDirectory: docDir,
      currentDirectory: docDir,
      recentDirectories: [docDir],
      openFiles: [docOne, docTwo],
      activeFile: docTwo,
    })

    assert.equal(capturedPayloads.length, 2)
    assert.deepEqual(capturedPayloads[1].openFiles, [{ path: docOne, grantId: 'grant-doc-one' }])
    assert.equal(
      capturedPayloads[1].activeFile,
      docOne,
      'activeFile must fall back to the last surviving openFile when removed by forgetFileGrant',
    )

    // (c) All openFiles ungranted while directory survives: activeFile becomes null to avoid backend INVALID_INPUT.
    forgetFileGrant(docOne)
    await desktopApi.files.saveSession({
      mainDirectory: docDir,
      currentDirectory: docDir,
      recentDirectories: [docDir],
      openFiles: [docOne, docTwo],
      activeFile: docOne,
    })

    assert.equal(capturedPayloads.length, 3)
    assert.deepEqual(capturedPayloads[2].openFiles, [])
    assert.equal(capturedPayloads[2].activeFile, null, 'activeFile must be null when no openFiles retain grants')

    // (d) Cross-platform isSamePath matching for activeFile on Win32.
    withNavigatorPlatform('Win32', () => {
      registerFileGrant({ path: 'C:\\SaveSessionWin\\DocA.md', grantId: 'grant-win-a' }, 'document')
      registerFileGrant({ path: 'C:\\SaveSessionWin\\DocB.md', grantId: 'grant-win-b' }, 'document')
    })
    const prevNavWin = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    try {
      Object.defineProperty(globalThis, 'navigator', { value: { platform: 'Win32' }, configurable: true })
      await desktopApi.files.saveSession({
        mainDirectory: null,
        currentDirectory: null,
        recentDirectories: [],
        openFiles: ['C:\\SaveSessionWin\\DocA.md', 'C:\\SaveSessionWin\\DocB.md'],
        activeFile: 'c:/savesessionwin/doca.md',
      })
    } finally {
      if (prevNavWin) Object.defineProperty(globalThis, 'navigator', prevNavWin)
      else delete (globalThis as Record<string, unknown>).navigator
    }
    assert.equal(capturedPayloads.length, 4)
    assert.equal(capturedPayloads[3].activeFile, 'C:\\SaveSessionWin\\DocA.md')

    // (e) Intentionally empty session still persists to disk.
    await desktopApi.files.saveSession({
      mainDirectory: null,
      currentDirectory: null,
      recentDirectories: [],
      openFiles: [],
      activeFile: null,
    })
    assert.equal(capturedPayloads.length, 5, 'Intentionally empty session must still invoke saveSession')
    assert.deepEqual(capturedPayloads[4], {
      mainDirectory: null,
      currentDirectory: null,
      recentDirectories: [],
      openFiles: [],
      activeFile: null,
    })

    // (f) Non-empty session where every path lost its grant skips IPC to avoid clobbering disk session.
    await desktopApi.files.saveSession({
      mainDirectory: '/ungranted-only/dir',
      currentDirectory: '/ungranted-only/dir',
      recentDirectories: ['/ungranted-only/dir'],
      openFiles: ['/ungranted-only/file.md'],
      activeFile: '/ungranted-only/file.md',
    })
    assert.equal(
      capturedPayloads.length,
      5,
      'Session with paths that all lost grants must not overwrite disk session with an empty payload',
    )

    // (g) End-to-end persistence subscriber does not freeze after a grant is forgotten.
    const liveDir = '/save-session-live'
    const liveFileA = '/save-session-live/a.md'
    const liveFileB = '/save-session-live/b.md'
    registerFileGrant({ path: liveDir, grantId: 'grant-live-dir' }, 'browse')
    registerFileGrant({ path: liveFileA, grantId: 'grant-live-a' }, 'document')
    registerFileGrant({ path: liveFileB, grantId: 'grant-live-b' }, 'document')
    useFileSessionStore.setState({
      mainDirectory: liveDir,
      currentDirectory: liveDir,
      recentDirectories: [liveDir],
      openFiles: [liveFileA, liveFileB],
      activeFile: liveFileB,
      hydrated: true,
    })
    const disposeLive = installFileSessionPersistence()
    try {
      forgetFileGrant(liveFileB)
      useFileSessionStore.getState().visitDirectory(liveDir)
      useFileSessionStore.getState().setDocuments([liveFileA, liveFileB], liveFileB)
      await Promise.resolve()
      await flushFileSession()
      // Force a real state transition with a new granted file to verify persistence keeps flowing.
      const liveFileC = '/save-session-live/c.md'
      registerFileGrant({ path: liveFileC, grantId: 'grant-live-c' }, 'document')
      useFileSessionStore.getState().setDocuments([liveFileA, liveFileB, liveFileC], liveFileC)
      await Promise.resolve()
      await flushFileSession()
      const lastPayload = capturedPayloads.at(-1)
      assert.ok(lastPayload, 'Persistence subscriber must continue saving after grant loss')
      assert.deepEqual(lastPayload.openFiles, [
        { path: liveFileA, grantId: 'grant-live-a' },
        { path: liveFileC, grantId: 'grant-live-c' },
      ])
      assert.equal(lastPayload.activeFile, liveFileC)
    } finally {
      disposeLive()
    }
  } finally {
    configureTauriBindings(undefined)
  }
}

console.log('PASS  file session hydration, directory history, tab order, active file, close-time session flush, quit-abort cancelQuit coordination, deferred navigation, draft-probe identity, startup session isolation, and saveSession grant filtering')
}

runCloseFlushTests().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
