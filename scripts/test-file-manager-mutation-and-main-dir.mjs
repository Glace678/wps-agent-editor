/**
 * Pure-Node (JSDOM + ReactDOM) regression tests for:
 *  1. FileManager subscribes to onFileMutation: coalesces rename (old + new path) into a
 *     single files.list refresh, immediately evicts revoked entries, and ignores unrelated dirs.
 *  2. FileSearch subscribes to onFileMutation: immediately evicts revoked search results
 *     (including subdirectory descendants) and coalesces debounced re-search.
 *  3. FileTree & FileSearch onDragStart guard: dragging a revoked entry never throws an
 *     uncaught synchronous error and calls event.preventDefault(); valid grants still write
 *     AGENT_ATTACHMENT_MIME payload.
 *  4. FileManager applyMainDirectory: waits for loadDir(dir) to succeed before calling
 *     useFileSessionStore.setMainDirectory(dir), preserving valid mainDirectory on failure
 *     and rejecting superseded concurrent requests.
 *
 * Run: TSX_TSCONFIG_PATH=tsconfig.web.json node --import tsx scripts/test-file-manager-mutation-and-main-dir.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { JSDOM } from 'jsdom'

const require = createRequire(import.meta.url)

function createMockDom() {
  const dom = new JSDOM('<div id="root"></div>', {
    url: 'http://localhost/',
  })
  const { window } = dom
  const { document } = window

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  class MockPointerEvent extends window.MouseEvent {
    constructor(type, props = {}) {
      super(type, props)
      this.pointerId = props.pointerId ?? 1
      this.pointerType = props.pointerType ?? 'mouse'
    }
  }

  const globals = {
    window,
    document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MouseEvent: window.MouseEvent,
    KeyboardEvent: window.KeyboardEvent,
    PointerEvent: MockPointerEvent,
    ResizeObserver: MockResizeObserver,
    MutationObserver: window.MutationObserver,
    DOMRect: window.DOMRect ?? class DOMRect {
      constructor(x = 0, y = 0, width = 0, height = 0) {
        this.x = x
        this.y = y
        this.width = width
        this.height = height
        this.top = y
        this.left = x
        this.right = x + width
        this.bottom = y + height
      }
    },
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }

  const savedGlobals = Object.entries(globals).map(([key, value]) => {
    const prev = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, prev]
  })

  const prevSvgExt = require.extensions['.svg']
  require.extensions['.svg'] = (mod, filename) => {
    mod.exports = filename
  }

  return {
    dom,
    window,
    document,
    rootHost: document.getElementById('root'),
    cleanup() {
      if (prevSvgExt) {
        require.extensions['.svg'] = prevSvgExt
      } else {
        delete require.extensions['.svg']
      }
      for (const [key, prev] of savedGlobals) {
        if (prev) {
          Object.defineProperty(globalThis, key, prev)
        } else {
          delete globalThis[key]
        }
      }
      dom.window.close()
    },
  }
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function createMockDataTransfer() {
  const store = new Map()
  return {
    effectAllowed: 'none',
    get types() {
      return [...store.keys()]
    },
    setData(type, data) {
      store.set(type, data)
    },
    getData(type) {
      return store.get(type) ?? ''
    },
  }
}

function dispatchDragStart(window, target) {
  const dataTransfer = createMockDataTransfer()
  const event = new window.Event('dragstart', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer, configurable: true })
  target.dispatchEvent(event)
  return { event, dataTransfer }
}

async function flushMicrotasksAndTimers(act, ms = 25) {
  await act(async () => {
    await sleep(ms)
  })
}

async function main() {
  const env = createMockDom()
  let root
  try {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { TooltipProvider } = await import('../src/components/ui/tooltip.tsx')
    const { FileManager } = await import('../src/components/file-manager/FileManager.tsx')
    const { FileSearch } = await import('../src/components/file-manager/FileSearch.tsx')
    const { FileTree } = await import('../src/components/file-manager/FileTree.tsx')
    const { desktopApi, registerFileGrant, forgetFileGrant } = await import('../src/platform/index.ts')
    const { notifyFileMutated } = await import('../src/lib/cache-lifecycle.ts')
    const { AGENT_ATTACHMENT_MIME, readAgentAttachmentDragData } = await import('../src/lib/agent-attachments.ts')
    const { useFileStore } = await import('../src/stores/file.store.ts')
    const { useFileSessionStore } = await import('../src/stores/file-session.store.ts')

    const originalFiles = { ...desktopApi.files }

    const restoreDesktopFiles = () => {
      Object.assign(desktopApi.files, originalFiles)
    }

    const resetStores = () => {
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
        hydrated: true,
      })
    }

    // -------------------------------------------------------------------------
    // Test 1: FileManager subscribes to onFileMutation (rename + delete + unrelated dir)
    // -------------------------------------------------------------------------
    {
      resetStores()
      const workspaceDir = '/tmp/wae-synthetic/workspace'
      const oldFile = `${workspaceDir}/draft.docx`
      const newFile = `${workspaceDir}/final.docx`
      const keepFile = `${workspaceDir}/notes.md`
      const otherDirFile = '/tmp/wae-synthetic/other/unrelated.docx'

      registerFileGrant({ path: workspaceDir, grantId: 'grant-dir-ws' })
      registerFileGrant({ path: oldFile, grantId: 'grant-old' })
      registerFileGrant({ path: keepFile, grantId: 'grant-keep' })

      let diskEntries = [
        { name: 'draft.docx', path: oldFile, isDirectory: false },
        { name: 'notes.md', path: keepFile, isDirectory: false },
      ]
      const listCalls = []

      desktopApi.files.getHome = async () => ({ path: workspaceDir, grantId: 'grant-dir-ws' })
      desktopApi.files.getRecent = async () => []
      desktopApi.files.onNavigateBack = () => () => {}
      desktopApi.files.list = async (dir) => {
        listCalls.push(dir)
        return [...diskEntries]
      }

      root = createRoot(env.rootHost)
      await act(async () => {
        root.render(createElement(TooltipProvider, null, createElement(FileManager)))
      })
      await flushMicrotasksAndTimers(act, 25)

      assert.equal(useFileStore.getState().currentDir, workspaceDir)
      assert.equal(useFileStore.getState().entries.length, 2)
      const initialListCount = listCalls.length

      // Unrelated directory mutation must NOT trigger files.list.
      await act(async () => {
        notifyFileMutated(otherDirFile)
      })
      await flushMicrotasksAndTimers(act, 25)
      assert.equal(listCalls.length, initialListCount, 'unrelated dir mutation should not refresh FileManager')

      // Rename emits old path (grant revoked) then new path synchronously -> coalesced into 1 list() call.
      diskEntries = [
        { name: 'final.docx', path: newFile, isDirectory: false },
        { name: 'notes.md', path: keepFile, isDirectory: false },
      ]
      registerFileGrant({ path: newFile, grantId: 'grant-new' })

      await act(async () => {
        forgetFileGrant(oldFile)
        notifyFileMutated(oldFile)
        notifyFileMutated(newFile)
        // Before the async timer fires, the revoked old entry is already optimistically removed.
        assert.equal(
          useFileStore.getState().entries.some((entry) => entry.path === oldFile),
          false,
          'revoked entry should be optimistically removed before list() resolves',
        )
      })
      await flushMicrotasksAndTimers(act, 25)

      assert.equal(listCalls.length, initialListCount + 1, 'rename old+new mutations should coalesce to 1 files.list')
      assert.deepEqual(
        useFileStore.getState().entries.map((entry) => entry.path),
        [newFile, keepFile],
        'FileManager entries should reflect renamed file without stale entry',
      )

      // Delete emits deleted path (grant revoked) -> refreshes and removes deleted entry.
      diskEntries = [{ name: 'notes.md', path: keepFile, isDirectory: false }]
      await act(async () => {
        forgetFileGrant(newFile)
        notifyFileMutated(newFile)
      })
      await flushMicrotasksAndTimers(act, 25)

      assert.equal(listCalls.length, initialListCount + 2, 'delete mutation should trigger 1 files.list')
      assert.deepEqual(
        useFileStore.getState().entries.map((entry) => entry.path),
        [keepFile],
        'deleted entry must not remain in FileManager entries',
      )

      await act(async () => {
        root.unmount()
      })
      forgetFileGrant(workspaceDir)
      forgetFileGrant(keepFile)
      restoreDesktopFiles()
      console.log('PASS  FileManager refreshes on onFileMutation and coalesces rename events')
    }

    // -------------------------------------------------------------------------
    // Test 2: FileSearch evicts revoked results immediately and re-searches on mutation
    // -------------------------------------------------------------------------
    {
      resetStores()
      const workspaceDir = '/tmp/wae-synthetic/search-ws'
      const subFile = `${workspaceDir}/sub/report-old.docx`
      const renamedSubFile = `${workspaceDir}/sub/report-new.docx`
      const keepResult = `${workspaceDir}/report-keep.docx`
      const outsideFile = '/tmp/wae-synthetic/search-ws-2/report-outside.docx'

      registerFileGrant({ path: workspaceDir, grantId: 'grant-search-ws' })
      registerFileGrant({ path: subFile, grantId: 'grant-sub-old' })
      registerFileGrant({ path: keepResult, grantId: 'grant-keep-res' })

      let searchHits = [
        { name: 'report-old.docx', path: subFile, isDirectory: false },
        { name: 'report-keep.docx', path: keepResult, isDirectory: false },
      ]
      const searchCalls = []

      desktopApi.files.search = async (dir, query) => {
        searchCalls.push({ dir, query })
        return [...searchHits]
      }

      useFileStore.setState({
        currentDir: workspaceDir,
        searchQuery: 'report',
        searchResults: [],
        isSearching: false,
      })

      root = createRoot(env.rootHost)
      await act(async () => {
        root.render(createElement(FileSearch, { onOpen: () => {} }))
      })
      await flushMicrotasksAndTimers(act, 360)

      assert.equal(searchCalls.length, 1, 'initial search should run once after debounce')
      assert.equal(useFileStore.getState().searchResults.length, 2)

      // Mutation in sibling prefix directory (/search-ws-2) must NOT match /search-ws.
      await act(async () => {
        notifyFileMutated(outsideFile)
      })
      await flushMicrotasksAndTimers(act, 360)
      assert.equal(searchCalls.length, 1, 'sibling prefix dir mutation must not trigger re-search')

      // Rename inside subdirectory: immediate optimistic eviction + single debounced re-search.
      searchHits = [
        { name: 'report-new.docx', path: renamedSubFile, isDirectory: false },
        { name: 'report-keep.docx', path: keepResult, isDirectory: false },
      ]
      registerFileGrant({ path: renamedSubFile, grantId: 'grant-sub-new' })

      await act(async () => {
        forgetFileGrant(subFile)
        notifyFileMutated(subFile)
        notifyFileMutated(renamedSubFile)
      })

      // Immediately after mutation (before 300ms debounce), stale revoked result must already be evicted.
      assert.deepEqual(
        useFileStore.getState().searchResults.map((entry) => entry.path),
        [keepResult],
        'FileSearch should optimistically evict revoked path before debounced re-search completes',
      )

      await flushMicrotasksAndTimers(act, 360)
      assert.equal(searchCalls.length, 2, 'rename old+new should coalesce into a single debounced re-search')
      assert.deepEqual(
        useFileStore.getState().searchResults.map((entry) => entry.path),
        [renamedSubFile, keepResult],
        'FileSearch results should update with renamed file after re-search',
      )

      await act(async () => {
        root.unmount()
      })
      forgetFileGrant(workspaceDir)
      forgetFileGrant(renamedSubFile)
      forgetFileGrant(keepResult)
      restoreDesktopFiles()
      console.log('PASS  FileSearch optimistically evicts revoked items and re-searches on mutation')
    }

    // -------------------------------------------------------------------------
    // Test 3: Dragging revoked entries in FileTree and FileSearch does not throw
    // -------------------------------------------------------------------------
    {
      resetStores()
      const workspaceDir = '/tmp/wae-synthetic/drag-ws'
      const revokedPath = `${workspaceDir}/revoked.docx`
      const validPath = `${workspaceDir}/valid.docx`

      forgetFileGrant(revokedPath)
      registerFileGrant({ path: validPath, grantId: 'grant-drag-valid' })

      // 3a. FileTree
      root = createRoot(env.rootHost)
      await act(async () => {
        root.render(
          createElement(FileTree, {
            entries: [
              { name: 'revoked.docx', path: revokedPath, isDirectory: false },
              { name: 'valid.docx', path: validPath, isDirectory: false },
            ],
            directoryKey: workspaceDir,
            onOpenFile: () => {},
            onOpenDir: () => {},
          }),
        )
      })

      const treeRevokedBtn = env.rootHost.querySelector(`[data-agent-attachment-path="${revokedPath}"]`)
      const treeValidBtn = env.rootHost.querySelector(`[data-agent-attachment-path="${validPath}"]`)
      assert.ok(treeRevokedBtn, 'FileTree should render revoked row')
      assert.ok(treeValidBtn, 'FileTree should render valid row')

      let treeRevokedResult
      assert.doesNotThrow(() => {
        treeRevokedResult = dispatchDragStart(env.window, treeRevokedBtn)
      }, 'dragging revoked FileTree row must not throw')
      assert.equal(treeRevokedResult.event.defaultPrevented, true, 'revoked FileTree drag must call preventDefault')
      assert.equal(treeRevokedResult.dataTransfer.getData(AGENT_ATTACHMENT_MIME), '')

      const treeValidResult = dispatchDragStart(env.window, treeValidBtn)
      assert.equal(treeValidResult.event.defaultPrevented, false)
      const treeAttachments = readAgentAttachmentDragData(treeValidResult.dataTransfer)
      assert.equal(treeAttachments.length, 1)
      assert.equal(treeAttachments[0].path, validPath)
      assert.equal(treeAttachments[0].grantId, 'grant-drag-valid')

      await act(async () => {
        root.unmount()
      })

      // 3b. FileSearch
      desktopApi.files.search = async () => [
        { name: 'revoked.docx', path: revokedPath, isDirectory: false },
        { name: 'valid.docx', path: validPath, isDirectory: false },
      ]
      useFileStore.setState({
        currentDir: workspaceDir,
        searchQuery: 'docx',
        searchResults: [
          { name: 'revoked.docx', path: revokedPath, isDirectory: false },
          { name: 'valid.docx', path: validPath, isDirectory: false },
        ],
        isSearching: false,
      })

      root = createRoot(env.rootHost)
      await act(async () => {
        root.render(createElement(FileSearch, { onOpen: () => {} }))
      })

      const searchRevokedBtn = env.rootHost.querySelector(`[data-agent-attachment-path="${revokedPath}"]`)
      const searchValidBtn = env.rootHost.querySelector(`[data-agent-attachment-path="${validPath}"]`)
      assert.ok(searchRevokedBtn, 'FileSearch should render revoked result')
      assert.ok(searchValidBtn, 'FileSearch should render valid result')

      let searchRevokedResult
      assert.doesNotThrow(() => {
        searchRevokedResult = dispatchDragStart(env.window, searchRevokedBtn)
      }, 'dragging revoked FileSearch result must not throw')
      assert.equal(searchRevokedResult.event.defaultPrevented, true, 'revoked FileSearch drag must call preventDefault')
      assert.equal(searchRevokedResult.dataTransfer.getData(AGENT_ATTACHMENT_MIME), '')

      const searchValidResult = dispatchDragStart(env.window, searchValidBtn)
      assert.equal(searchValidResult.event.defaultPrevented, false)
      const searchAttachments = readAgentAttachmentDragData(searchValidResult.dataTransfer)
      assert.equal(searchAttachments.length, 1)
      assert.equal(searchAttachments[0].path, validPath)
      assert.equal(searchAttachments[0].grantId, 'grant-drag-valid')

      await act(async () => {
        root.unmount()
      })
      forgetFileGrant(validPath)
      restoreDesktopFiles()
      console.log('PASS  FileTree and FileSearch guard onDragStart against revoked entries')
    }

    // -------------------------------------------------------------------------
    // Test 4: FileManager applyMainDirectory commits mainDirectory only after loadDir succeeds
    //         and ignores superseded concurrent requests
    // -------------------------------------------------------------------------
    {
      resetStores()
      const validMainDir = '/tmp/wae-synthetic/main-ok'
      const deletedDir = '/tmp/wae-synthetic/main-deleted'
      const slowDir = '/tmp/wae-synthetic/main-slow'
      const fastDir = '/tmp/wae-synthetic/main-fast'

      registerFileGrant({ path: validMainDir, grantId: 'grant-main-ok' })
      registerFileGrant({ path: slowDir, grantId: 'grant-main-slow' })
      registerFileGrant({ path: fastDir, grantId: 'grant-main-fast' })

      useFileSessionStore.setState({
        mainDirectory: validMainDir,
        currentDirectory: validMainDir,
        recentDirectories: [deletedDir, slowDir, fastDir, validMainDir],
        openFiles: [],
        activeFile: null,
        hydrated: true,
      })

      const slowDeferred = createDeferred()
      const mainDirListCalls = []

      desktopApi.files.getHome = async () => ({ path: validMainDir, grantId: 'grant-main-ok' })
      desktopApi.files.getRecent = async () => []
      desktopApi.files.onNavigateBack = () => () => {}
      desktopApi.files.list = async (dir) => {
        mainDirListCalls.push(dir)
        if (dir === deletedDir) {
          throw Object.assign(new Error('not found'), { code: 'not-found' })
        }
        if (dir === slowDir) {
          return slowDeferred.promise
        }
        return []
      }

      const selectMenuItemByDir = async (dir) => {
        const label = env.document.querySelector(`[data-testid^="home-menu-recent-"] [title="${dir}"]`)
        const item = label ? label.closest('[data-testid^="home-menu-recent-"]') : null
        assert.ok(item, `recent directory menu item for ${dir} should render`)
        await act(async () => {
          item.click()
        })
      }

      // 4a. Selecting a deleted/revoked directory via home menu must NOT clobber mainDirectory.
      desktopApi.files.selectFolder = async () => ({ path: deletedDir, grantId: 'grant-deleted' })

      root = createRoot(env.rootHost)
      await act(async () => {
        root.render(createElement(TooltipProvider, null, createElement(FileManager)))
      })
      await flushMicrotasksAndTimers(act, 25)

      assert.equal(useFileSessionStore.getState().mainDirectory, validMainDir)
      assert.equal(useFileStore.getState().currentDir, validMainDir)

      // Open home menu via right-click (contextmenu) on home button.
      const homeBtn = env.rootHost.querySelector('[data-testid="file-manager-home-button"]')
      assert.ok(homeBtn, 'home button should exist')

      await act(async () => {
        homeBtn.dispatchEvent(new env.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      })
      await flushMicrotasksAndTimers(act, 25)

      // Select deletedDir which rejects in files.list.
      await selectMenuItemByDir(deletedDir)
      await flushMicrotasksAndTimers(act, 25)

      assert.equal(
        mainDirListCalls.includes(deletedDir),
        true,
        'selecting deleted recent dir should invoke files.list(deletedDir)',
      )
      assert.equal(
        useFileSessionStore.getState().mainDirectory,
        validMainDir,
        'failed loadDir must NOT overwrite useFileSessionStore.mainDirectory',
      )
      assert.equal(
        useFileStore.getState().currentDir,
        validMainDir,
        'failed loadDir must keep previous currentDir',
      )
      assert.ok(
        env.rootHost.querySelector('[data-testid="file-manager-error"]'),
        'failed loadDir should surface an error banner',
      )

      // 4b. Concurrent mainDirectory switches: slowDir starts first, fastDir completes second,
      //     then slowDir resolves late -> slowDir must NOT overwrite fastDir as mainDirectory.
      await act(async () => {
        homeBtn.dispatchEvent(new env.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      })
      await flushMicrotasksAndTimers(act, 25)
      await selectMenuItemByDir(slowDir)

      // Re-open menu and select fastDir while slowDir is still in flight.
      await act(async () => {
        homeBtn.dispatchEvent(new env.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      })
      await flushMicrotasksAndTimers(act, 25)
      await selectMenuItemByDir(fastDir)
      await flushMicrotasksAndTimers(act, 25)

      assert.equal(mainDirListCalls.includes(slowDir), true, 'slowDir list should have been invoked')
      assert.equal(mainDirListCalls.includes(fastDir), true, 'fastDir list should have been invoked')
      assert.equal(
        useFileSessionStore.getState().mainDirectory,
        fastDir,
        'successful loadDir should commit fastDir as mainDirectory',
      )
      assert.equal(useFileStore.getState().currentDir, fastDir)

      // Now resolve the superseded slowDir request; it must NOT overwrite mainDirectory.
      await act(async () => {
        slowDeferred.resolve([])
      })
      await flushMicrotasksAndTimers(act, 25)

      assert.equal(
        useFileSessionStore.getState().mainDirectory,
        fastDir,
        'superseded slow loadDir resolution must not overwrite mainDirectory with stale dir',
      )

      await act(async () => {
        root.unmount()
      })
      forgetFileGrant(validMainDir)
      forgetFileGrant(slowDir)
      forgetFileGrant(fastDir)
      restoreDesktopFiles()
      console.log('PASS  FileManager applyMainDirectory commits only on loadDir success and guards concurrency')
    }
  } finally {
    env.cleanup()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
