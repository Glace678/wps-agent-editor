// Regression tests for multi-file drag-drop / batch open queued behind the
// unsaved-changes navigation guard.
//
// Covers:
// 1. Dirty state + 3-file batch + Save -> 1 prompt, all 3 files committed in order
// 2. Dirty state + 3-file batch + Don't Save -> 1 prompt, all 3 files committed in order
// 3. Dirty state + 3-file batch + Cancel -> 0 new files committed, grant released,
//    remaining files never opened, subsequent navigation unaffected
// 4. Dirty state + 3-file batch + 2 additional files (with duplicate) dropped while
//    dialog is open -> Save commits all 5 unique files in order; Cancel clears all
// 5. Clean state + 3-file batch -> 0 prompts, all 3 files committed in order
// 6. Save failure -> dirty document preserved, retry Save succeeds and opens all files
// 7. Mixed image + document batch while dirty -> images open externally immediately
// 8. Windows mixed-slash / mixed-case deduplication
// 9. App.tsx end-to-end integration with app:files-dropped & releaseDocumentGrant

import assert from 'node:assert/strict'
import Module from 'node:module'
import { JSDOM } from 'jsdom'
import {
  createSerialDocumentOpenQueue,
  registerDocumentNavigationGuard,
  requestDocumentNavigation,
  useEditorStore,
  type DocumentNavigationOutcome,
} from '../src/stores/editor.store'
import { useFileStore } from '../src/stores/file.store'
import { useFileSessionStore } from '../src/stores/file-session.store'
import { getFileGrantId, registerFileGrant } from '../src/platform/grants'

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

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

function withPlatform<T>(platform: string, fn: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    value: { platform },
    configurable: true,
  })
  return fn().finally(() => {
    if (previous) {
      Object.defineProperty(globalThis, 'navigator', previous)
    } else {
      delete (globalThis as Record<string, unknown>).navigator
    }
  })
}

function resetStores(): void {
  useEditorStore.setState({
    currentFile: null,
    fileName: null,
    editorReady: false,
    isDirty: false,
    saveWarning: null,
  })
  useFileStore.setState({
    currentDir: '',
    entries: [],
    recentFiles: [],
    searchResults: [],
    searchQuery: '',
    isSearching: false,
  })
  useFileSessionStore.setState({
    mainDirectory: null,
    currentDirectory: null,
    recentDirectories: [],
    openFiles: [],
    activeFile: null,
    hydrated: false,
  })
}

interface SimulatedEditorHarness {
  tabs: Array<{ path: string; dirty: boolean }>
  promptCount: number
  hasActivePrompt: () => boolean
  savePrompt: () => Promise<void>
  discardPrompt: () => void
  cancelPrompt: () => void
  setSaveBehavior: (fn: () => Promise<void>) => void
  dispose: () => void
}

/**
 * Mirrors LightweightDocumentEditor's navigation guard, queued prompt state,
 * and synchronous tab-creation subscriber so unit scenarios can deterministically
 * drive Save / Don't Save / Cancel / Save-Failure transitions.
 */
function createSimulatedEditorGuard(initialDirtyPath: string | null): SimulatedEditorHarness {
  const tabs: Array<{ path: string; dirty: boolean }> = []
  if (initialDirtyPath) {
    tabs.push({ path: initialDirtyPath, dirty: true })
    useEditorStore.setState({ currentFile: initialDirtyPath, fileName: 'a.docx', isDirty: true })
  }

  let promptCount = 0
  let saveImpl: () => Promise<void> = async () => {
    const activePath = useEditorStore.getState().currentFile
    const tab = tabs.find((item) => item.path === activePath)
    if (tab) {
      tab.dirty = false
    }
    useEditorStore.getState().setIsDirty(false)
  }

  let activePrompt: {
    path: string
    open: () => void
    cancel?: () => void
  } | null = null
  const queuedPrompts: Array<{ open: () => void; cancel?: () => void }> = []

  const unsubStore = useEditorStore.subscribe((state, prevState) => {
    const nextPath = state.currentFile
    if (!nextPath || nextPath === prevState.currentFile) {
      return
    }
    if (!tabs.some((tab) => tab.path === nextPath)) {
      tabs.push({ path: nextPath, dirty: false })
    }
  })

  const unregisterGuard = registerDocumentNavigationGuard((destination, open, cancel) => {
    const currentPath = useEditorStore.getState().currentFile
    if (!currentPath || (destination && currentPath === destination)) {
      return false
    }
    const active = tabs.find((tab) => tab.path === currentPath)
    if (!active?.dirty) {
      return false
    }
    queueMicrotask(() => {
      const latestPath = useEditorStore.getState().currentFile
      if (!latestPath || latestPath !== currentPath) {
        cancel?.()
        return
      }
      if (!active.dirty) {
        open()
        return
      }
      if (activePrompt) {
        queuedPrompts.push({ open, cancel })
        return
      }
      promptCount += 1
      activePrompt = { path: currentPath, open, cancel }
    })
    return true
  })

  return {
    tabs,
    get promptCount() {
      return promptCount
    },
    hasActivePrompt: () => activePrompt !== null,
    setSaveBehavior: (fn) => {
      saveImpl = fn
    },
    savePrompt: async () => {
      if (!activePrompt) {
        throw new Error('No active navigation prompt to save')
      }
      const prompt = activePrompt
      await saveImpl()
      const currentTab = tabs.find((item) => item.path === prompt.path)
      if (currentTab?.dirty) {
        throw new Error('The document did not report a completed save')
      }
      if (activePrompt !== prompt) {
        return
      }
      const queued = queuedPrompts.splice(0)
      activePrompt = null
      prompt.open()
      for (const item of queued) {
        item.open()
      }
    },
    discardPrompt: () => {
      if (!activePrompt) {
        throw new Error('No active navigation prompt to discard')
      }
      const prompt = activePrompt
      const currentTab = tabs.find((item) => item.path === prompt.path)
      if (currentTab) {
        currentTab.dirty = false
      }
      useEditorStore.getState().setIsDirty(false)
      const queued = queuedPrompts.splice(0)
      activePrompt = null
      prompt.open()
      for (const item of queued) {
        item.open()
      }
    },
    cancelPrompt: () => {
      const prompt = activePrompt
      const queued = queuedPrompts.splice(0)
      activePrompt = null
      prompt?.cancel?.()
      for (const item of queued) {
        item.cancel?.()
      }
    },
    dispose: () => {
      unregisterGuard()
      unsubStore()
      if (activePrompt) {
        const prompt = activePrompt
        activePrompt = null
        prompt.cancel?.()
      }
      for (const item of queuedPrompts.splice(0)) {
        item.cancel?.()
      }
    },
  }
}

async function runQueueUnitTests(): Promise<void> {
  // 1. Dirty state + 3-file batch + Save -> all 3 files committed in order, 1 prompt.
  resetStores()
  {
    const harness = createSimulatedEditorGuard('/ws/a.docx')
    const openedCalls: string[] = []
    const queue = createSerialDocumentOpenQueue({
      openDocument: async (filePath) => {
        openedCalls.push(filePath)
        return requestDocumentNavigation(filePath)
      },
    })
    try {
      const batchPromise = queue.enqueue(['/ws/b.xlsx', '/ws/c.pdf', '/ws/d.md'])
      await flushMicrotasks()

      assert.equal(harness.hasActivePrompt(), true, 'SaveConfirmDialog should appear for first file')
      assert.equal(harness.promptCount, 1)
      assert.deepEqual(openedCalls, ['/ws/b.xlsx'], 'files 2..N must not open before user confirms')
      assert.deepEqual(queue.getPendingPaths(), ['/ws/c.pdf', '/ws/d.md'])

      await harness.savePrompt()
      await batchPromise

      assert.equal(harness.promptCount, 1, 'subsequent clean files must not re-prompt')
      assert.deepEqual(openedCalls, ['/ws/b.xlsx', '/ws/c.pdf', '/ws/d.md'])
      assert.deepEqual(
        harness.tabs.map((tab) => tab.path),
        ['/ws/a.docx', '/ws/b.xlsx', '/ws/c.pdf', '/ws/d.md'],
      )
      assert.equal(harness.tabs[0]?.dirty, false)
      assert.equal(useEditorStore.getState().currentFile, '/ws/d.md')
    } finally {
      harness.dispose()
    }
  }

  // 2. Dirty state + 3-file batch + Don't Save -> all 3 files committed in order, 1 prompt.
  resetStores()
  {
    const harness = createSimulatedEditorGuard('/ws/a.docx')
    const openedCalls: string[] = []
    const queue = createSerialDocumentOpenQueue({
      openDocument: async (filePath) => {
        openedCalls.push(filePath)
        return requestDocumentNavigation(filePath)
      },
    })
    try {
      const batchPromise = queue.enqueue(['/ws/b.xlsx', '/ws/c.pdf', '/ws/d.md'])
      await flushMicrotasks()

      assert.equal(harness.hasActivePrompt(), true)
      harness.discardPrompt()
      await batchPromise

      assert.equal(harness.promptCount, 1)
      assert.deepEqual(openedCalls, ['/ws/b.xlsx', '/ws/c.pdf', '/ws/d.md'])
      assert.deepEqual(
        harness.tabs.map((tab) => tab.path),
        ['/ws/a.docx', '/ws/b.xlsx', '/ws/c.pdf', '/ws/d.md'],
      )
      assert.equal(harness.tabs[0]?.dirty, false)
      assert.equal(useEditorStore.getState().currentFile, '/ws/d.md')
    } finally {
      harness.dispose()
    }
  }

  // 3. Dirty state + 3-file batch + Cancel -> 0 new files committed, queue cleared,
  //    subsequent single-file open unaffected.
  resetStores()
  {
    const harness = createSimulatedEditorGuard('/ws/a.docx')
    const openedCalls: string[] = []
    const queue = createSerialDocumentOpenQueue({
      openDocument: async (filePath) => {
        openedCalls.push(filePath)
        return requestDocumentNavigation(filePath)
      },
    })
    try {
      const batchPromise = queue.enqueue(['/ws/b.xlsx', '/ws/c.pdf', '/ws/d.md'])
      await flushMicrotasks()

      assert.equal(harness.hasActivePrompt(), true)
      harness.cancelPrompt()
      await batchPromise

      assert.deepEqual(openedCalls, ['/ws/b.xlsx'], 'cancelled batch must not open files 2..3')
      assert.deepEqual(queue.getPendingPaths(), [], 'cancelled batch must clear pending queue')
      assert.deepEqual(harness.tabs.map((tab) => tab.path), ['/ws/a.docx'])
      assert.equal(harness.tabs[0]?.dirty, true, 'dirty document must remain untouched on Cancel')
      assert.equal(useEditorStore.getState().currentFile, '/ws/a.docx')

      // Subsequent single-file navigation must not revive any cancelled paths.
      const followUpPromise = queue.enqueue(['/ws/later.txt'])
      await flushMicrotasks()
      assert.equal(harness.hasActivePrompt(), true)
      harness.discardPrompt()
      await followUpPromise
      assert.deepEqual(
        harness.tabs.map((tab) => tab.path),
        ['/ws/a.docx', '/ws/later.txt'],
        'cancelled batch paths must not leak into later navigation',
      )
      assert.equal(useEditorStore.getState().currentFile, '/ws/later.txt')
    } finally {
      harness.dispose()
    }
  }

  // 4. Dirty state + 3-file batch + 2 more files dropped while dialog is open
  //    (with duplicate path) -> Save opens all 5 unique files in order.
  resetStores()
  {
    const harness = createSimulatedEditorGuard('/ws/a.docx')
    const queue = createSerialDocumentOpenQueue({
      openDocument: (filePath) => requestDocumentNavigation(filePath),
    })
    try {
      const firstBatch = queue.enqueue(['/ws/b.xlsx', '/ws/c.pdf', '/ws/d.md'])
      await flushMicrotasks()
      assert.equal(harness.hasActivePrompt(), true)

      // Second drop arrives while SaveConfirmDialog is still open.
      const secondBatch = queue.enqueue(['/ws/e.txt', '/ws/c.pdf', '/ws/b.xlsx', '/ws/f.md'])
      assert.deepEqual(
        queue.getPendingPaths(),
        ['/ws/c.pdf', '/ws/d.md', '/ws/e.txt', '/ws/f.md'],
        'concurrent drop must append unique files and deduplicate active + queued paths',
      )

      await harness.savePrompt()
      await Promise.all([firstBatch, secondBatch])

      assert.equal(harness.promptCount, 1)
      assert.deepEqual(
        harness.tabs.map((tab) => tab.path),
        ['/ws/a.docx', '/ws/b.xlsx', '/ws/c.pdf', '/ws/d.md', '/ws/e.txt', '/ws/f.md'],
      )
      assert.equal(useEditorStore.getState().currentFile, '/ws/f.md')
    } finally {
      harness.dispose()
    }
  }

  // 5. Clean state + 3-file batch -> 0 prompts, all 3 files committed in order.
  resetStores()
  {
    const harness = createSimulatedEditorGuard(null)
    harness.tabs.push({ path: '/ws/clean.docx', dirty: false })
    useEditorStore.setState({ currentFile: '/ws/clean.docx', fileName: 'clean.docx', isDirty: false })
    const queue = createSerialDocumentOpenQueue({
      openDocument: (filePath) => requestDocumentNavigation(filePath),
    })
    try {
      await queue.enqueue(['/ws/b.xlsx', '/ws/c.pdf', '/ws/d.md'])
      assert.equal(harness.promptCount, 0, 'clean state must trigger zero prompts')
      assert.deepEqual(
        harness.tabs.map((tab) => tab.path),
        ['/ws/clean.docx', '/ws/b.xlsx', '/ws/c.pdf', '/ws/d.md'],
      )
      assert.equal(useEditorStore.getState().currentFile, '/ws/d.md')
    } finally {
      harness.dispose()
    }
  }

  // 6. Save failure (or cancelled Save As leaving tab dirty) -> dirty document
  //    remains protected and dialog stays open; retry Save opens the whole batch.
  resetStores()
  {
    const harness = createSimulatedEditorGuard('/ws/a.docx')
    let shouldFailSave = true
    harness.setSaveBehavior(async () => {
      if (shouldFailSave) {
        throw new Error('Save As cancelled by user')
      }
      harness.tabs[0].dirty = false
      useEditorStore.getState().setIsDirty(false)
    })
    const queue = createSerialDocumentOpenQueue({
      openDocument: (filePath) => requestDocumentNavigation(filePath),
    })
    try {
      const batchPromise = queue.enqueue(['/ws/b.xlsx', '/ws/c.pdf'])
      await flushMicrotasks()
      assert.equal(harness.hasActivePrompt(), true)

      await assert.rejects(() => harness.savePrompt(), /Save As cancelled/)
      assert.equal(harness.hasActivePrompt(), true, 'prompt must stay open after save failure')
      assert.equal(harness.tabs[0]?.dirty, true, 'dirty document must stay dirty after save failure')
      assert.equal(useEditorStore.getState().currentFile, '/ws/a.docx')

      shouldFailSave = false
      await harness.savePrompt()
      await batchPromise
      assert.deepEqual(
        harness.tabs.map((tab) => tab.path),
        ['/ws/a.docx', '/ws/b.xlsx', '/ws/c.pdf'],
      )
      assert.equal(useEditorStore.getState().currentFile, '/ws/c.pdf')
    } finally {
      harness.dispose()
    }
  }

  // 7. Windows mixed-slash / mixed-case deduplication in queue.
  await withPlatform('Win32', async () => {
    resetStores()
    const opened: string[] = []
    const gate = createDeferred<DocumentNavigationOutcome>()
    const queue = createSerialDocumentOpenQueue({
      openDocument: async (filePath) => {
        opened.push(filePath)
        if (opened.length === 1) {
          return gate.promise
        }
        return 'committed'
      },
    })
    const p1 = queue.enqueue(['C:\\Docs\\First.docx', 'C:\\Docs\\Second.xlsx'])
    await flushMicrotasks()
    const p2 = queue.enqueue(['c:/docs/first.docx', 'c:/docs/second.xlsx', 'C:\\Docs\\Third.md'])
    assert.deepEqual(queue.getPendingPaths(), ['C:\\Docs\\Second.xlsx', 'C:\\Docs\\Third.md'])
    gate.resolve('committed')
    await Promise.all([p1, p2])
    assert.deepEqual(opened, ['C:\\Docs\\First.docx', 'C:\\Docs\\Second.xlsx', 'C:\\Docs\\Third.md'])
  })
}

function createDomEnv() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const { window } = dom
  window.HTMLElement.prototype.attachEvent = () => {}
  window.HTMLElement.prototype.detachEvent = () => {}

  const keys = [
    'window',
    'document',
    'navigator',
    'localStorage',
    'Element',
    'HTMLElement',
    'Node',
    'Event',
    'CustomEvent',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const saved = new Map<string, PropertyDescriptor | undefined>(
    keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )
  const overrides: Record<string, unknown> = {
    window,
    document: window.document,
    navigator: window.navigator,
    localStorage: window.localStorage,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  return {
    cleanup() {
      for (const [key, desc] of saved) {
        if (desc) {
          Object.defineProperty(globalThis, key, desc)
        } else {
          delete (globalThis as Record<string, unknown>)[key]
        }
      }
      dom.window.close()
    },
  }
}

async function runAppIntegrationTests(): Promise<void> {
  const env = createDomEnv()
  const appListeners = new Map<string, () => void>()
  const openedExternal: string[] = []
  const openedFiles: string[] = []
  const startupBatches: Array<Array<{ path: string }>> = []

  const mockDesktopApi = {
    app: {
      platform: 'linux',
      markStartupHealthy: async () => undefined,
      takeRecoveryNotices: async () => [],
      takeStartupFiles: async () => startupBatches.shift() ?? [],
      listen: async (channel: string, cb: () => void) => {
        appListeners.set(channel, cb)
        return () => {
          if (appListeners.get(channel) === cb) {
            appListeners.delete(channel)
          }
        }
      },
    },
    files: {
      loadSession: async () => ({
        mainDirectory: null,
        currentDirectory: null,
        recentDirectories: [],
        openFiles: [],
        activeFile: null,
      }),
      selectFile: async () => null,
      selectFolder: async () => null,
      open: async (filePath: string) => {
        openedFiles.push(filePath)
        registerFileGrant({ grantId: `grant:${filePath}`, path: filePath }, 'document')
        return { recent: [{ path: filePath, name: filePath.split('/').pop() ?? filePath }] }
      },
      openExternal: async (filePath: string) => {
        openedExternal.push(filePath)
      },
      getRecent: async () => [],
      getGrantId: () => undefined,
      list: async () => [],
    },
  }

  const moduleAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown
  }
  const origLoad = moduleAny._load
  moduleAny._load = function stubbedLoad(request: string, parent: unknown, isMain: boolean) {
    if (request === '@/platform') {
      return {
        __esModule: true,
        desktopApi: mockDesktopApi,
        isTauriAvailable: () => true,
      }
    }
    if (request === '@/lib/desktop-events') {
      return {
        __esModule: true,
        subscribeDesktopEvent: () => () => undefined,
      }
    }
    if (request === '@/components/layout/AppLayout') {
      return { __esModule: true, AppLayout: () => null }
    }
    if (request === '@/lib/file-session-persistence') {
      const actual = origLoad.call(this, request, parent, isMain) as Record<string, unknown>
      return {
        ...actual,
        __esModule: true,
        installFileSessionPersistence: () => () => undefined,
      }
    }
    if (
      request === '@/lightweight-office'
      || request === '@/components/layout/modules/DocumentZoom'
      || request === '@/lib/use-native-close-guard'
      || request === '@/lib/cache-lifecycle'
      || request === '@/lib/window-events'
      || request === '@/lightweight-office/utils/system-fonts'
      || request === '@/lightweight-office/utils/editor-preload'
    ) {
      return new Proxy({}, {
        get: (_target, prop) => {
          if (prop === '__esModule') {
            return true
          }
          return () => undefined
        },
      })
    }
    if (request === '@/lightweight-office/utils/file-io') {
      return {
        __esModule: true,
        isImageFile: (p: string) => /\.(png|jpg|jpeg|gif|webp)$/i.test(p),
      }
    }
    return origLoad.call(this, request, parent, isMain)
  }

  try {
    resetStores()
    const React = (await import('react')).default
    const { act } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { default: App } = await import('../src/App')

    const container = document.getElementById('root')
    assert.ok(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(App))
      await flushMicrotasks()
    })

    const onFilesDropped = appListeners.get('app:files-dropped')
    assert.ok(onFilesDropped, 'app:files-dropped listener must be registered')

    // Case A: Mixed image + 3 documents dropped while dirty + 2 more dropped during dialog -> Save
    const harnessA = createSimulatedEditorGuard('/ws/a.docx')
    try {
      openedFiles.length = 0
      openedExternal.length = 0
      startupBatches.push([
        { path: '/ws/photo.png' },
        { path: '/ws/b.xlsx' },
        { path: '/ws/c.pdf' },
        { path: '/ws/d.md' },
      ])
      onFilesDropped()
      await flushMicrotasks(12)

      assert.deepEqual(openedExternal, ['/ws/photo.png'], 'image must open externally without waiting on save dialog')
      assert.equal(harnessA.hasActivePrompt(), true)
      assert.deepEqual(openedFiles, ['/ws/b.xlsx'], 'only first document should call desktopApi.files.open before confirmation')

      // Second drop while dialog is open (includes duplicate /ws/c.pdf)
      startupBatches.push([
        { path: '/ws/e.txt' },
        { path: '/ws/c.pdf' },
        { path: '/ws/f.md' },
      ])
      onFilesDropped()
      await flushMicrotasks(12)

      assert.deepEqual(openedFiles, ['/ws/b.xlsx'], 'second drop must queue without clobbering or pre-opening')

      await harnessA.savePrompt()
      await flushMicrotasks(24)

      assert.deepEqual(openedFiles, ['/ws/b.xlsx', '/ws/c.pdf', '/ws/d.md', '/ws/e.txt', '/ws/f.md'])
      assert.deepEqual(
        harnessA.tabs.map((tab) => tab.path),
        ['/ws/a.docx', '/ws/b.xlsx', '/ws/c.pdf', '/ws/d.md', '/ws/e.txt', '/ws/f.md'],
      )
      assert.equal(useEditorStore.getState().currentFile, '/ws/f.md')
      assert.deepEqual(
        useFileStore.getState().recentFiles,
        [{ path: '/ws/f.md', name: 'f.md' }],
      )
    } finally {
      harnessA.dispose()
    }

    // Case B: Dirty + 3 documents dropped + Cancel -> grant released, recentFiles untouched, files 2..3 never opened
    resetStores()
    const harnessB = createSimulatedEditorGuard('/ws/dirty.docx')
    try {
      openedFiles.length = 0
      startupBatches.push([
        { path: '/ws/cancel-1.xlsx' },
        { path: '/ws/cancel-2.pdf' },
        { path: '/ws/cancel-3.md' },
      ])
      onFilesDropped()
      await flushMicrotasks(12)

      assert.equal(harnessB.hasActivePrompt(), true)
      assert.equal(getFileGrantId('/ws/cancel-1.xlsx'), 'grant:/ws/cancel-1.xlsx')

      harnessB.cancelPrompt()
      await flushMicrotasks(16)

      assert.equal(
        getFileGrantId('/ws/cancel-1.xlsx'),
        undefined,
        'cancelled first file must release its pre-acquired document grant when not already open',
      )
      assert.deepEqual(openedFiles, ['/ws/cancel-1.xlsx'], 'cancelled batch must not call files.open for remaining files')
      assert.deepEqual(useFileStore.getState().recentFiles, [], 'cancelled navigation must not overwrite recentFiles')
      assert.equal(useEditorStore.getState().currentFile, '/ws/dirty.docx')
    } finally {
      harnessB.dispose()
    }

    await act(async () => {
      root.unmount()
      await flushMicrotasks()
    })
  } finally {
    moduleAny._load = origLoad
    env.cleanup()
  }
}

async function main(): Promise<void> {
  await runQueueUnitTests()
  await runAppIntegrationTests()
  resetStores()
  console.log('PASS batch-open-navigation-guard tests')
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
