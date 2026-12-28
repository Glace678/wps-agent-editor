import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  flushFileSession,
  installFileSessionPersistence,
  restoreStartupFileSession,
} from '../src/lib/file-session-persistence'
import { safeStorage } from '../src/lib/safe-storage'
import {
  DEFAULT_THUMBNAIL_PANE_WIDTH,
  MAX_THUMBNAIL_PANE_WIDTH,
  MIN_THUMBNAIL_PANE_WIDTH,
  THUMBNAIL_PANE_STORAGE_KEY,
  readStoredThumbnailPaneWidth,
} from '../src/lightweight-office/utils/presentation-viewer-constants'
import { useEditorStore } from '../src/stores/editor.store'
import { selectFileSession, useFileSessionStore } from '../src/stores/file-session.store'
import type { FileSessionState } from '../src/types/desktop-api'

function resetStores(): void {
  useFileSessionStore.setState({
    mainDirectory: null,
    currentDirectory: null,
    recentDirectories: [],
    openFiles: [],
    activeFile: null,
    hydrated: false,
  })
  useEditorStore.setState({
    currentFile: null,
    fileName: '',
  })
}

async function withWindow<T>(windowValue: unknown, fn: () => Promise<T> | T): Promise<T> {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  try {
    if (windowValue === undefined) {
      delete (globalThis as Record<string, unknown>).window
    } else {
      Object.defineProperty(globalThis, 'window', {
        value: windowValue,
        configurable: true,
        writable: true,
      })
    }
    return await fn()
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, 'window', prevDescriptor)
    } else {
      delete (globalThis as Record<string, unknown>).window
    }
  }
}

function createThrowingStorageWindow(): object {
  const win = {}
  Object.defineProperty(win, 'localStorage', {
    configurable: true,
    get() {
      throw new DOMException('The operation is insecure.', 'SecurityError')
    },
  })
  return win
}

function createMemoryStorageWindow(initial: Record<string, string> = {}, options?: { throwOnRemove?: boolean }) {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    store,
    window: {
      localStorage: {
        getItem(key: string): string | null {
          return store.has(key) ? store.get(key)! : null
        },
        setItem(key: string, value: string): void {
          store.set(key, String(value))
        },
        removeItem(key: string): void {
          if (options?.throwOnRemove) {
            throw new DOMException('The operation is insecure.', 'SecurityError')
          }
          store.delete(key)
        },
      },
    },
  }
}

async function main(): Promise<void> {
  // 1. Restricted storage (SecurityError on window.localStorage access):
  //    App cold-start must still hydrate the file session and drain startup files.
  await withWindow(createThrowingStorageWindow(), async () => {
    resetStores()
    const restoredSession: FileSessionState = {
      mainDirectory: '/workspace',
      currentDirectory: '/workspace/docs',
      recentDirectories: ['/workspace/docs'],
      openFiles: ['/workspace/docs/report.docx'],
      activeFile: '/workspace/docs/report.docx',
    }
    const events: string[] = []
    const restoreDocuments = safeStorage.get('notepad-startup-behavior') !== 'new'
    await restoreStartupFileSession({
      restoredSession,
      restoreDocuments,
      preloadEditor: (filePath) => {
        events.push(`preload:${filePath}`)
      },
      onHydrated: () => {
        assert.equal(useFileSessionStore.getState().hydrated, true)
        events.push('hydrated')
      },
      drainStartupFiles: async () => {
        events.push('drainStartupFiles')
        return 1
      },
    })

    assert.equal(useFileSessionStore.getState().hydrated, true)
    assert.deepEqual(selectFileSession(useFileSessionStore.getState()), restoredSession)
    assert.deepEqual(events, [
      'preload:/workspace/docs/report.docx',
      'hydrated',
      'drainStartupFiles',
    ])
  })

  // 2. readStoredThumbnailPaneWidth() returns 194 without throwing when localStorage throws
  //    or when window is undefined, and preserves clamping when storage is available.
  await withWindow(createThrowingStorageWindow(), () => {
    assert.equal(readStoredThumbnailPaneWidth(), DEFAULT_THUMBNAIL_PANE_WIDTH)
    assert.equal(readStoredThumbnailPaneWidth(), 194)
  })
  await withWindow(undefined, () => {
    assert.equal(readStoredThumbnailPaneWidth(), DEFAULT_THUMBNAIL_PANE_WIDTH)
  })
  await withWindow(createMemoryStorageWindow({ [THUMBNAIL_PANE_STORAGE_KEY]: '260' }).window, () => {
    assert.equal(readStoredThumbnailPaneWidth(), 260)
  })
  await withWindow(createMemoryStorageWindow({ [THUMBNAIL_PANE_STORAGE_KEY]: '50' }).window, () => {
    assert.equal(readStoredThumbnailPaneWidth(), MIN_THUMBNAIL_PANE_WIDTH)
  })
  await withWindow(createMemoryStorageWindow({ [THUMBNAIL_PANE_STORAGE_KEY]: '999' }).window, () => {
    assert.equal(readStoredThumbnailPaneWidth(), MAX_THUMBNAIL_PANE_WIDTH)
  })
  await withWindow(createMemoryStorageWindow({ [THUMBNAIL_PANE_STORAGE_KEY]: 'not-a-number' }).window, () => {
    assert.equal(readStoredThumbnailPaneWidth(), DEFAULT_THUMBNAIL_PANE_WIDTH)
  })

  // 3. Normal environment with notepad-startup-behavior === 'new':
  //    clears openFiles/activeFile on hydrate() without overwriting the persisted disk session.
  {
    const mem = createMemoryStorageWindow({ 'notepad-startup-behavior': 'new' })
    await withWindow(mem.window, async () => {
      resetStores()
      const savedSnapshots: FileSessionState[] = []
      const dispose = installFileSessionPersistence(async (snapshot) => {
        savedSnapshots.push(snapshot)
      })
      try {
        let preloaded = false
        let drained = false
        const restoreDocuments = safeStorage.get('notepad-startup-behavior') !== 'new'
        await restoreStartupFileSession({
          restoredSession: {
            mainDirectory: '/workspace',
            currentDirectory: '/workspace/docs',
            recentDirectories: ['/workspace/docs', '/workspace'],
            openFiles: ['/workspace/docs/a.md', '/workspace/docs/b.md'],
            activeFile: '/workspace/docs/a.md',
          },
          restoreDocuments,
          preloadEditor: () => {
            preloaded = true
          },
          drainStartupFiles: async () => {
            drained = true
            return 0
          },
        })
        await Promise.resolve()
        await flushFileSession()

        const state = useFileSessionStore.getState()
        assert.equal(state.hydrated, true)
        assert.equal(preloaded, false)
        assert.equal(drained, true)
        assert.deepEqual(state.openFiles, [])
        assert.equal(state.activeFile, null)
        assert.equal(state.mainDirectory, '/workspace')
        assert.equal(state.currentDirectory, '/workspace/docs')
        assert.equal(useEditorStore.getState().currentFile, null)
        assert.equal(savedSnapshots.length, 0, 'startup-behavior=new hydration must not overwrite disk session')
      } finally {
        dispose()
      }
    })
  }

  // 4. Legacy notepad-last-file removal via safeStorage.remove works normally and does not throw
  //    when removeItem rejects with SecurityError.
  {
    const mem = createMemoryStorageWindow({ 'notepad-last-file': '/workspace/stale.txt' })
    await withWindow(mem.window, async () => {
      resetStores()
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
      })
      assert.equal(mem.store.has('notepad-last-file'), false)
    })

    const throwingRemove = createMemoryStorageWindow(
      { 'notepad-last-file': '/workspace/failing.txt' },
      { throwOnRemove: true },
    )
    await withWindow(throwingRemove.window, async () => {
      resetStores()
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
      })
      assert.equal(useFileSessionStore.getState().hydrated, true)
    })
  }

  // 5. Source guard: no bare localStorage calls remain in App.tsx, file-session-persistence.ts,
  //    or presentation-viewer-constants.ts.
  const root = resolve(import.meta.dirname, '..')
  for (const relPath of [
    'src/App.tsx',
    'src/lib/file-session-persistence.ts',
    'src/lightweight-office/utils/presentation-viewer-constants.ts',
  ]) {
    const source = readFileSync(resolve(root, relPath), 'utf8')
    assert.equal(
      /\blocalStorage\s*\./.test(source),
      false,
      `${relPath} must use safeStorage instead of bare localStorage calls`,
    )
  }

  console.log('PASS  safeStorage cold-start hydration, startup file draining, and presentation thumbnail pane width fallback')
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
