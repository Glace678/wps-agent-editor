// Regression tests for src/App.tsx async IPC guards:
// 1. Concurrent menu:open-file (Req A slow, Req B fast) — both open() and list() races
// 2. Cancelled selectFile()/selectFolder() (null) does not invalidate in-flight requests
// 3. Cross-guard between menu:open-file parent-dir list and menu:open-folder list
// 4. Unmounting App while menu:open-file, menu:open-folder, startup drain, and takeRecoveryNotices are in flight
// 5. Single-flight drainStartupFiles coalescing + shared fileOpenSeqRef with menu:open-file
// 6. Unmounting App while async IPC calls are in flight
// 7. Cross-entry race: slow shortcut open (A) vs fast FileManager open (B)
// 8. Cross-entry cancelled selectFile dialog does not invalidate in-flight open
// 9. Unmounting shortcut host & FileManager while open/selectFolder/list are in flight

import assert from 'node:assert/strict'
import Module from 'node:module'
import { JSDOM } from 'jsdom'

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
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
  ]
  const saved = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const overrides = {
    window,
    document: window.document,
    navigator: window.navigator,
    localStorage: window.localStorage,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    requestAnimationFrame: (cb) => window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id) => window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  return {
    dom,
    cleanup() {
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete globalThis[key]
      }
      dom.window.close()
    },
  }
}

// Controllable desktop stubs shared across test scenarios.
const desktopHandlers = new Map()
const appListeners = new Map()
let tauriAvailable = true

const mockDesktopApi = {
  app: {
    platform: 'linux',
    markStartupHealthy: async () => undefined,
    takeRecoveryNotices: async () => [],
    takeStartupFiles: async () => [],
    listen: async (channel, cb) => {
      appListeners.set(channel, cb)
      return () => {
        if (appListeners.get(channel) === cb) appListeners.delete(channel)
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
    open: async (filePath) => ({ recent: [{ path: filePath, name: filePath.split('/').pop() ?? filePath }] }),
    openExternal: async () => undefined,
    getRecent: async () => [],
    getHome: async () => ({ path: '/home' }),
    onNavigateBack: () => () => undefined,
    getGrantId: () => 'grant-ok',
    list: async () => [],
  },
}

function subscribeDesktopEventStub(channel, cb) {
  desktopHandlers.set(channel, cb)
  return () => {
    if (desktopHandlers.get(channel) === cb) desktopHandlers.delete(channel)
  }
}

// Capture FileManager child callbacks in tests without pulling heavy UI trees.
let capturedFileTreeProps = null

// Stub heavy UI/platform dependencies before importing App.tsx.
const origLoad = Module._load
Module._load = function stubbedLoad(request, parent, isMain) {
  if (request === '@/platform') {
    return {
      __esModule: true,
      desktopApi: mockDesktopApi,
      isTauriAvailable: () => tauriAvailable,
    }
  }
  if (request === '@/lib/desktop-events') {
    return {
      __esModule: true,
      subscribeDesktopEvent: subscribeDesktopEventStub,
    }
  }
  if (request === '@/components/layout/AppLayout') {
    return { __esModule: true, AppLayout: () => null }
  }
  if (request === './FileTree' && parent?.filename?.includes('FileManager.tsx')) {
    return {
      __esModule: true,
      FileTree: (props) => {
        capturedFileTreeProps = props
        return null
      },
    }
  }
  if (
    (request === './RecentFiles' || request === './FileSearch')
    && parent?.filename?.includes('FileManager.tsx')
  ) {
    return {
      __esModule: true,
      RecentFiles: () => null,
      FileSearch: () => null,
    }
  }
  if (request === '@/components/ui/tooltip') {
    return {
      __esModule: true,
      Tooltip: ({ children }) => children ?? null,
      TooltipTrigger: ({ children }) => children ?? null,
      TooltipContent: () => null,
    }
  }
  if (request === '@radix-ui/react-dropdown-menu') {
    const PassThrough = ({ children }) => children ?? null
    return {
      __esModule: true,
      Root: PassThrough,
      Trigger: PassThrough,
      Portal: PassThrough,
      Content: () => null,
      Item: () => null,
      Separator: () => null,
    }
  }
  if (request === '@/components/ui/tabs') {
    const PassThrough = ({ children }) => children ?? null
    return {
      __esModule: true,
      Tabs: PassThrough,
      TabsList: PassThrough,
      TabsTrigger: () => null,
      TabsContent: PassThrough,
    }
  }
  if (request === '@/lib/file-session-persistence') {
    const actual = origLoad.call(this, request, parent, isMain)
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
    || request === './utils/editor-preload'
    || request === './agent/document-bridge'
    || request === './utils/binary-doc-save'
  ) {
    return new Proxy({}, {
      get: (_target, prop) => {
        if (prop === '__esModule') return true
        return () => undefined
      },
    })
  }
  if (request === '@/lightweight-office/utils/file-io' || request === './utils/file-io') {
    return {
      __esModule: true,
      isImageFile: (p) => /\.(png|jpg|jpeg|gif|webp)$/i.test(p),
    }
  }
  return origLoad.call(this, request, parent, isMain)
}

function resetStores(useEditorStore, useFileStore, useFileSessionStore) {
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

async function mountApp(App, React, createRoot, act) {
  const container = document.getElementById('root')
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(App))
    await flushMicrotasks()
  })
  return {
    root,
    async unmount() {
      await act(async () => {
        root.unmount()
        await flushMicrotasks()
      })
    },
  }
}

async function main() {
  const env = createDomEnv()
  try {
    const React = (await import('react')).default
    const { act } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { default: App } = await import('../src/App.tsx')
    const { useEditorStore } = await import('../src/stores/editor.store.ts')
    const { useFileStore } = await import('../src/stores/file.store.ts')
    const { useFileSessionStore } = await import('../src/stores/file-session.store.ts')

    // ------------------------------------------------------------------
    // Test 1: Concurrent menu:open-file (Req A slow open, Req B fast)
    // ------------------------------------------------------------------
    resetStores(useEditorStore, useFileStore, useFileSessionStore)
    let mounted = await mountApp(App, React, createRoot, act)

    const openA = createDeferred()
    const openB = createDeferred()
    const listB = createDeferred()
    const entriesA = [{ name: 'a.txt', path: '/dirA/a.txt', isDir: false }]
    const entriesB = [{ name: 'b.txt', path: '/dirB/b.txt', isDir: false }]
    const selectQueue = [{ path: '/dirA/a.txt' }, { path: '/dirB/b.txt' }]
    let listACalls = 0

    mockDesktopApi.files.selectFile = async () => selectQueue.shift() ?? null
    mockDesktopApi.files.open = async (filePath) => (filePath === '/dirA/a.txt' ? openA.promise : openB.promise)
    mockDesktopApi.files.list = async (dir) => {
      if (dir === '/dirA') {
        listACalls += 1
        return entriesA
      }
      return listB.promise
    }

    const onOpenFile = desktopHandlers.get('menu:open-file')
    assert.ok(onOpenFile, 'menu:open-file handler must be registered')

    const reqA = onOpenFile()
    await flushMicrotasks()
    const reqB = onOpenFile()
    await flushMicrotasks()

    openB.resolve({ recent: [{ path: '/dirB/b.txt', name: 'b.txt' }] })
    await flushMicrotasks()
    listB.resolve(entriesB)
    await reqB

    assert.equal(useEditorStore.getState().currentFile, '/dirB/b.txt')
    assert.equal(useFileStore.getState().currentDir, '/dirB')
    assert.deepEqual(useFileStore.getState().entries, entriesB)

    // Now Req A's slow open() resolves late — must NOT overwrite Req B.
    openA.resolve({ recent: [{ path: '/dirA/a.txt', name: 'a.txt' }] })
    await reqA

    assert.equal(useEditorStore.getState().currentFile, '/dirB/b.txt', 'late Req A open must not overwrite Req B currentFile')
    assert.equal(useFileStore.getState().currentDir, '/dirB', 'late Req A open must not overwrite Req B currentDir')
    assert.deepEqual(useFileStore.getState().entries, entriesB, 'late Req A open must not overwrite Req B entries')
    assert.deepEqual(useFileStore.getState().recentFiles, [{ path: '/dirB/b.txt', name: 'b.txt' }])
    assert.equal(listACalls, 0, 'stale Req A must not invoke files.list')

    // ------------------------------------------------------------------
    // Test 2: Req A fast open + slow list vs Req B fast open + fast list
    // ------------------------------------------------------------------
    const listASlow = createDeferred()
    const selectQueue2 = [{ path: '/dirA/a2.txt' }, { path: '/dirB/b2.txt' }]
    mockDesktopApi.files.selectFile = async () => selectQueue2.shift() ?? null
    mockDesktopApi.files.open = async (filePath) => ({ recent: [{ path: filePath, name: filePath.split('/').pop() }] })
    mockDesktopApi.files.list = async (dir) => (dir === '/dirA' ? listASlow.promise : entriesB)

    const reqA2 = onOpenFile()
    await flushMicrotasks()
    const reqB2 = onOpenFile()
    await reqB2
    assert.equal(useEditorStore.getState().currentFile, '/dirB/b2.txt')
    assert.equal(useFileStore.getState().currentDir, '/dirB')
    assert.deepEqual(useFileStore.getState().entries, entriesB)

    listASlow.resolve(entriesA)
    await reqA2
    assert.equal(useFileStore.getState().currentDir, '/dirB', 'late Req A list must not overwrite Req B currentDir')
    assert.deepEqual(useFileStore.getState().entries, entriesB, 'late Req A list must not overwrite Req B entries')

    // ------------------------------------------------------------------
    // Test 3: Cancelled selectFile() / selectFolder() returns null
    //         without invalidating in-flight open request
    // ------------------------------------------------------------------
    const openC = createDeferred()
    const selectFileQueue3 = [{ path: '/dirC/c.txt' }, null]
    mockDesktopApi.files.selectFile = async () => selectFileQueue3.shift() ?? null
    mockDesktopApi.files.selectFolder = async () => null
    mockDesktopApi.files.open = async () => openC.promise
    mockDesktopApi.files.list = async () => [{ name: 'c.txt', path: '/dirC/c.txt', isDir: false }]

    const reqC = onOpenFile()
    await flushMicrotasks()
    // User opens and cancels both file and folder dialogs while reqC is in flight.
    await onOpenFile()
    await desktopHandlers.get('menu:open-folder')()
    openC.resolve({ recent: [{ path: '/dirC/c.txt', name: 'c.txt' }] })
    await reqC

    assert.equal(useEditorStore.getState().currentFile, '/dirC/c.txt', 'cancelled dialogs must not invalidate in-flight file open')
    assert.equal(useFileStore.getState().currentDir, '/dirC')

    // ------------------------------------------------------------------
    // Test 4: Cross-guard between menu:open-file list and menu:open-folder list
    // ------------------------------------------------------------------
    const fileListSlow = createDeferred()
    const folderEntriesD = [{ name: 'd.md', path: '/dirD/d.md', isDir: false }]
    mockDesktopApi.files.selectFile = async () => ({ path: '/dirE/e.txt' })
    mockDesktopApi.files.selectFolder = async () => ({ path: '/dirD' })
    mockDesktopApi.files.open = async (filePath) => ({ recent: [{ path: filePath, name: 'e.txt' }] })
    mockDesktopApi.files.list = async (dir) => (dir === '/dirE' ? fileListSlow.promise : folderEntriesD)

    const fileReq = onOpenFile()
    await flushMicrotasks()
    await desktopHandlers.get('menu:open-folder')()
    assert.equal(useFileStore.getState().currentDir, '/dirD')
    assert.deepEqual(useFileStore.getState().entries, folderEntriesD)

    fileListSlow.resolve([{ name: 'e.txt', path: '/dirE/e.txt', isDir: false }])
    await fileReq
    assert.equal(useFileStore.getState().currentDir, '/dirD', 'late menu:open-file list must not overwrite menu:open-folder directory')
    assert.deepEqual(useFileStore.getState().entries, folderEntriesD)

    // ------------------------------------------------------------------
    // Test 5: Single-flight drainStartupFiles + shared fileOpenSeqRef
    // ------------------------------------------------------------------
    const firstStartupOpen = createDeferred()
    const startupBatches = [[{ path: '/startup/first.txt' }], [{ path: '/startup/second.txt' }]]
    mockDesktopApi.app.takeStartupFiles = async () => startupBatches.shift() ?? []
    mockDesktopApi.files.open = async (filePath) => {
      if (filePath === '/startup/first.txt') return firstStartupOpen.promise
      return { recent: [{ path: filePath, name: filePath.split('/').pop() }] }
    }

    const onAppOpenFile = appListeners.get('app:open-file')
    assert.ok(onAppOpenFile, 'app:open-file listener must be registered')
    onAppOpenFile()
    await flushMicrotasks()
    // Second app:open-file arrives while first is still opening -> coalesced via pendingStartupDrain
    onAppOpenFile()
    await flushMicrotasks()
    firstStartupOpen.resolve({ recent: [{ path: '/startup/first.txt', name: 'first.txt' }] })
    await flushMicrotasks(16)
    assert.equal(useEditorStore.getState().currentFile, '/startup/second.txt', 'single-flight drain must consume queued second startup file')

    // Startup slow open vs menu:open-file fast open (shared fileOpenSeqRef)
    const slowStartupOpen = createDeferred()
    mockDesktopApi.app.takeStartupFiles = async () => [{ path: '/startup/slow.txt' }]
    mockDesktopApi.files.selectFile = async () => ({ path: '/menu/fast.txt' })
    mockDesktopApi.files.open = async (filePath) => {
      if (filePath === '/startup/slow.txt') return slowStartupOpen.promise
      return { recent: [{ path: filePath, name: 'fast.txt' }] }
    }
    mockDesktopApi.files.list = async () => [{ name: 'fast.txt', path: '/menu/fast.txt', isDir: false }]

    onAppOpenFile()
    await flushMicrotasks()
    await onOpenFile()
    assert.equal(useEditorStore.getState().currentFile, '/menu/fast.txt')

    slowStartupOpen.resolve({ recent: [{ path: '/startup/slow.txt', name: 'slow.txt' }] })
    await flushMicrotasks(12)
    assert.equal(useEditorStore.getState().currentFile, '/menu/fast.txt', 'late startup open must not overwrite newer menu:open-file')

    await mounted.unmount()

    // ------------------------------------------------------------------
    // Test 6: Unmounting App while menu:open-file, menu:open-folder,
    //         drainStartupFiles, and takeRecoveryNotices are in flight
    // ------------------------------------------------------------------
    resetStores(useEditorStore, useFileStore, useFileSessionStore)
    const pendingNotices = createDeferred()
    const pendingStartupOpen = createDeferred()
    const pendingMenuOpen = createDeferred()
    const pendingFolderList = createDeferred()

    mockDesktopApi.app.takeRecoveryNotices = () => pendingNotices.promise
    mockDesktopApi.app.takeStartupFiles = async () => [{ path: '/startup/unmount.txt' }]
    mockDesktopApi.files.selectFile = async () => ({ path: '/dirU/u.txt' })
    mockDesktopApi.files.selectFolder = async () => ({ path: '/dirF' })
    mockDesktopApi.files.open = async (filePath) => (
      filePath === '/startup/unmount.txt' ? pendingStartupOpen.promise : pendingMenuOpen.promise
    )
    mockDesktopApi.files.list = async () => pendingFolderList.promise

    mounted = await mountApp(App, React, createRoot, act)
    const menuOpenDuringMount = desktopHandlers.get('menu:open-file')()
    const folderOpenDuringMount = desktopHandlers.get('menu:open-folder')()
    await flushMicrotasks()

    // Unmount while all four async IPC operations are in flight.
    await mounted.unmount()

    let storeWritesAfterUnmount = 0
    const unsubEditor = useEditorStore.subscribe(() => { storeWritesAfterUnmount += 1 })
    const unsubFile = useFileStore.subscribe(() => { storeWritesAfterUnmount += 1 })
    const unsubSession = useFileSessionStore.subscribe(() => { storeWritesAfterUnmount += 1 })

    try {
      pendingNotices.resolve([{ id: 'n1', kind: 'session', message: 'recovered' }])
      pendingStartupOpen.resolve({ recent: [{ path: '/startup/unmount.txt', name: 'unmount.txt' }] })
      pendingMenuOpen.resolve({ recent: [{ path: '/dirU/u.txt', name: 'u.txt' }] })
      pendingFolderList.resolve([{ name: 'f.txt', path: '/dirF/f.txt', isDir: false }])
      await Promise.all([menuOpenDuringMount, folderOpenDuringMount])
      await flushMicrotasks(16)
    } finally {
      unsubEditor()
      unsubFile()
      unsubSession()
    }

    assert.equal(storeWritesAfterUnmount, 0, 'unmounted App must perform zero store writes when in-flight IPC resolves')
    assert.equal(useEditorStore.getState().currentFile, null)
    assert.equal(useFileStore.getState().currentDir, '')
    assert.deepEqual(useFileStore.getState().entries, [])

    // ------------------------------------------------------------------
    // Test 7: Cross-entry race — slow shortcut open (A) vs fast FileManager open (B)
    // ------------------------------------------------------------------
    const { useBinaryDocShortcuts } = await import('../src/lightweight-office/document-shortcuts.tsx')
    const { invokeOfficeAction } = await import('../src/lib/office-shortcuts/index.ts')
    const { FileManager } = await import('../src/components/file-manager/FileManager.tsx')

    function ShortcutHost() {
      const saveRef = React.useRef(null)
      useBinaryDocShortcuts('word', saveRef)
      return null
    }

    function CrossEntryHarness() {
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(ShortcutHost),
        React.createElement(FileManager),
      )
    }

    resetStores(useEditorStore, useFileStore, useFileSessionStore)
    capturedFileTreeProps = null
    mockDesktopApi.files.getHome = async () => ({ path: '/home' })
    mockDesktopApi.files.getRecent = async () => []
    mockDesktopApi.files.list = async () => []

    let crossMounted = await mountApp(CrossEntryHarness, React, createRoot, act)
    assert.ok(capturedFileTreeProps?.onOpenFile, 'FileManager must pass onOpenFile to FileTree')

    const shortcutOpenA = createDeferred()
    const fileManagerOpenB = createDeferred()
    mockDesktopApi.files.selectFile = async () => ({ path: '/slow/a.docx' })
    mockDesktopApi.files.open = async (filePath) => (
      filePath === '/slow/a.docx' ? shortcutOpenA.promise : fileManagerOpenB.promise
    )

    // Trigger slow shortcut open (A)
    assert.equal(invokeOfficeAction('open'), true, 'shortcut open action must be handled')
    await flushMicrotasks()

    // Trigger fast FileManager open (B) before A resolves
    const fmOpenPromise = capturedFileTreeProps.onOpenFile('/fast/b.docx')
    await flushMicrotasks()

    fileManagerOpenB.resolve({ recent: [{ path: '/fast/b.docx', name: 'b.docx' }] })
    await fmOpenPromise
    assert.equal(useEditorStore.getState().currentFile, '/fast/b.docx')
    assert.deepEqual(useFileStore.getState().recentFiles, [{ path: '/fast/b.docx', name: 'b.docx' }])

    // Now slow shortcut open (A) resolves late — must NOT overwrite B
    shortcutOpenA.resolve({ recent: [{ path: '/slow/a.docx', name: 'a.docx' }] })
    await flushMicrotasks(12)
    assert.equal(
      useEditorStore.getState().currentFile,
      '/fast/b.docx',
      'late shortcut open A must not overwrite faster FileManager open B',
    )
    assert.deepEqual(useFileStore.getState().recentFiles, [{ path: '/fast/b.docx', name: 'b.docx' }])

    // ------------------------------------------------------------------
    // Test 8: Cross-entry cancelled selectFile dialog does not invalidate in-flight open
    // ------------------------------------------------------------------
    const inFlightC = createDeferred()
    mockDesktopApi.files.selectFile = async () => null
    mockDesktopApi.files.open = async () => inFlightC.promise

    const fmOpenC = capturedFileTreeProps.onOpenFile('/inflight/c.docx')
    await flushMicrotasks()

    // User opens shortcut file picker and clicks Cancel (returns null)
    assert.equal(invokeOfficeAction('open'), true)
    await flushMicrotasks()

    inFlightC.resolve({ recent: [{ path: '/inflight/c.docx', name: 'c.docx' }] })
    await fmOpenC
    assert.equal(
      useEditorStore.getState().currentFile,
      '/inflight/c.docx',
      'cancelled shortcut selectFile must not invalidate in-flight FileManager open',
    )

    await crossMounted.unmount()

    // ------------------------------------------------------------------
    // Test 9: Unmounting ShortcutHost & FileManager while open / selectFolder / list are in flight
    // ------------------------------------------------------------------
    resetStores(useEditorStore, useFileStore, useFileSessionStore)
    capturedFileTreeProps = null
    const pendingShortcutOpen = createDeferred()
    const pendingFmOpen = createDeferred()
    const pendingSelectFolder = createDeferred()
    const pendingDirList = createDeferred()

    let selectFolderCalls = 0
    mockDesktopApi.files.getHome = async () => ({ path: '/home' })
    mockDesktopApi.files.getRecent = async () => []
    mockDesktopApi.files.selectFile = async () => ({ path: '/unmount/shortcut.docx' })
    mockDesktopApi.files.selectFolder = () => {
      selectFolderCalls += 1
      return pendingSelectFolder.promise
    }
    mockDesktopApi.files.open = async (filePath) => (
      filePath === '/unmount/shortcut.docx' ? pendingShortcutOpen.promise : pendingFmOpen.promise
    )
    mockDesktopApi.files.list = () => pendingDirList.promise

    crossMounted = await mountApp(CrossEntryHarness, React, createRoot, act)
    assert.ok(capturedFileTreeProps?.onOpenFile && capturedFileTreeProps?.onOpenDir)

    // Start shortcut open, FileManager openFile, FileManager loadDir, and top openFolder button
    assert.equal(invokeOfficeAction('open'), true)
    const fmOpenDuringMount = capturedFileTreeProps.onOpenFile('/unmount/fm.docx')
    const fmLoadDirDuringMount = capturedFileTreeProps.onOpenDir('/unmount/dir')
    const homeButton = document.querySelector('[data-testid="file-manager-home-button"]')
    const openFolderButton = Array.from(document.querySelectorAll('button[aria-label]')).find(
      (btn) => btn !== homeButton,
    )
    assert.ok(openFolderButton, 'FileManager openFolder button must be rendered')
    await act(async () => {
      openFolderButton.click()
      await flushMicrotasks()
    })
    assert.equal(selectFolderCalls, 1, 'clicking openFolder button must invoke desktopApi.files.selectFolder')

    // Unmount both ShortcutHost and FileManager while all 4 IPC calls are in flight
    await crossMounted.unmount()

    let crossWritesAfterUnmount = 0
    const unsubCrossEditor = useEditorStore.subscribe(() => { crossWritesAfterUnmount += 1 })
    const unsubCrossFile = useFileStore.subscribe(() => { crossWritesAfterUnmount += 1 })
    const unsubCrossSession = useFileSessionStore.subscribe(() => { crossWritesAfterUnmount += 1 })

    try {
      pendingShortcutOpen.resolve({ recent: [{ path: '/unmount/shortcut.docx', name: 'shortcut.docx' }] })
      pendingFmOpen.resolve({ recent: [{ path: '/unmount/fm.docx', name: 'fm.docx' }] })
      pendingSelectFolder.resolve({ path: '/unmount/picked-dir' })
      pendingDirList.resolve([{ name: 'u.txt', path: '/unmount/dir/u.txt', isDir: false }])
      await Promise.all([fmOpenDuringMount, fmLoadDirDuringMount])
      await flushMicrotasks(16)
    } finally {
      unsubCrossEditor()
      unsubCrossFile()
      unsubCrossSession()
    }

    assert.equal(
      crossWritesAfterUnmount,
      0,
      'unmounted shortcut host and FileManager must perform zero store writes when in-flight IPC resolves',
    )
    assert.equal(useEditorStore.getState().currentFile, null)
    assert.equal(useFileStore.getState().currentDir, '')
    assert.deepEqual(useFileStore.getState().entries, [])

    console.log('PASS App async IPC monotonic sequence and disposed guard tests')
  } finally {
    env.cleanup()
  }
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
