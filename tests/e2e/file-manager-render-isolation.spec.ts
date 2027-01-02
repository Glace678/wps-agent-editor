import { expect, test, type Page } from './support/browser-acceptance'

interface FiberCommitRecord {
  component: string
  actualDuration: number
}

declare global {
  interface Window {
    __FM_COMMIT_LOG__?: FiberCommitRecord[]
    __FM_RESET_COMMITS__?: () => void
    __FM_GET_COMMITS__?: () => FiberCommitRecord[]
  }
}

async function installFileManagerTestEnv(page: Page, entryCount = 200): Promise<void> {
  await page.addInitScript((count: number) => {
    // Install a minimal React DevTools hook BEFORE React loads so we can observe
    // every real commit and which fibers actually executed render (PerformedWork = 1).
    const commitLog: FiberCommitRecord[] = []
    const PERFORMED_WORK = 1
    const tracked = new Set([
      'FileManager',
      'FileSearch',
      'FileTree',
      'RecentFiles',
      'RecentFileRow',
      'FileIcon',
    ])

    function typeName(t: unknown): string | null {
      if (!t || typeof t === 'string') return null
      const obj = t as {
        displayName?: string
        name?: string
        type?: { displayName?: string; name?: string }
      }
      return obj.displayName || obj.name || obj.type?.displayName || obj.type?.name || null
    }

    function fiberName(fiber: { type?: unknown; elementType?: unknown }): string | null {
      return typeName(fiber.elementType) || typeName(fiber.type)
    }

    let prevCommitted = new Set<object>()

    function walkFiber(
      fiber: {
        type?: unknown
        elementType?: unknown
        key?: string | null
        tag?: number
        flags?: number
        actualDuration?: number
        child?: unknown
        sibling?: unknown
      } | null,
      nextCommitted: Set<object>,
    ): void {
      if (!fiber) return
      nextCommitted.add(fiber)
      const name = fiberName(fiber)
      if (
        name
        && tracked.has(name)
        && !prevCommitted.has(fiber)
        && ((fiber.flags ?? 0) & PERFORMED_WORK) !== 0
      ) {
        commitLog.push({
          component: name,
          actualDuration: typeof fiber.actualDuration === 'number' ? fiber.actualDuration : 0,
        })
      }
      walkFiber((fiber.child as typeof fiber) ?? null, nextCommitted)
      walkFiber((fiber.sibling as typeof fiber) ?? null, nextCommitted)
    }

    const renderers = new Map<number, unknown>()
    let nextRendererId = 0
    const hook = {
      supportsFiber: true,
      isDisabled: false,
      renderers,
      checkDCE: () => {},
      inject: (renderer: unknown) => {
        const id = ++nextRendererId
        renderers.set(id, renderer)
        return id
      },
      onCommitFiberRoot: (_id: number, root: { current?: unknown }) => {
        if (root?.current) {
          const nextCommitted = new Set<object>()
          walkFiber(root.current as Parameters<typeof walkFiber>[0], nextCommitted)
          prevCommitted = nextCommitted
        }
      },
      onCommitFiberUnmount: () => {},
      onPostCommitFiberRoot: () => {},
    }
    Object.defineProperty(window, '__REACT_DEVTOOLS_GLOBAL_HOOK__', {
      value: hook,
      configurable: true,
      writable: true,
    })

    window.__FM_COMMIT_LOG__ = commitLog
    window.__FM_RESET_COMMITS__ = () => {
      commitLog.length = 0
    }
    window.__FM_GET_COMMITS__ = () => commitLog.slice()

    // Install Tauri desktop bridge mock with 200 tree entries and 200 recent files.
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0

    const makeEntries = (dir: string) =>
      Array.from({ length: count }, (_, i) => ({
        name: i < 20 ? `folder-${String(i).padStart(3, '0')}` : `document-${String(i).padStart(3, '0')}.docx`,
        path: `${dir}/${i < 20 ? `folder-${String(i).padStart(3, '0')}` : `document-${String(i).padStart(3, '0')}.docx`}`,
        grantId: `entry-grant-${dir}-${i}`,
        isDirectory: i < 20,
        size: i < 20 ? 0 : 1024 * (i + 1),
        modifiedAt: 1_788_825_600_000 - i * 60_000,
      }))

    const recentFiles = Array.from({ length: count }, (_, i) => ({
      name: `recent-${String(i).padStart(3, '0')}.docx`,
      path: `/mock/workspace/recent-${String(i).padStart(3, '0')}.docx`,
      grantId: `recent-grant-${i}`,
      openedAt: 1_788_825_600_000 - i * 60_000,
    }))

    const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (
        command === 'app_i18n_set_language'
        || command === 'app_theme_set'
        || command === 'app_startup_healthy'
        || command === 'graphics_mark_renderer_ready'
        || command === 'documents_set_current_file'
        || command === 'documents_set_open_files'
        || command === 'app_menu_perform'
      ) {
        return { success: true }
      }
      if (command === 'agents_conversations_list') return []
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (command === 'app_take_recovery_notices') return []
      if (command === 'app_take_startup_files') return []
      if (command === 'agents_list') return []
      if (command === 'providers_list') return []
      if (command === 'providers_get') return null
      if (command === 'providers_auth_status') return {}
      if (command === 'documents_list_fonts') return []
      if (command === 'files_get_home') return { path: '/mock/workspace', grantId: 'home-grant' }
      if (command === 'files_list') {
        const dir = typeof args?.dirPath === 'string' ? args.dirPath : '/mock/workspace'
        return makeEntries(dir)
      }
      if (command === 'files_search') {
        const query = typeof args?.query === 'string' ? args.query.toLowerCase() : ''
        return makeEntries('/mock/workspace').filter((e) => !e.isDirectory && e.name.toLowerCase().includes(query)).slice(0, 10)
      }
      if (command === 'files_get_recent') return recentFiles
      if (command === 'files_session_load') {
        return {
          mainDirectory: { path: '/mock/workspace', grantId: 'home-grant' },
          currentDirectory: { path: '/mock/workspace', grantId: 'home-grant' },
          recentDirectories: [{ path: '/mock/workspace', grantId: 'home-grant' }],
          openFiles: [],
          activeFile: null,
        }
      }
      if (command === 'files_session_save') return null
      if (command === 'files_open') {
        return { path: String(args?.filePath ?? '/mock/workspace/recent-000.docx'), grantId: 'open-grant', recent: recentFiles }
      }
      return { success: true }
    }

    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback(cb: (payload: unknown) => void) {
          callbackId += 1
          callbacks.set(callbackId, cb)
          return callbackId
        },
        unregisterCallback(id: number) {
          callbacks.delete(id)
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener() {},
      },
    })
  }, entryCount)
}

async function waitForSettle(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
}

function countByComponent(commits: FiberCommitRecord[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const item of commits) {
    counts[item.component] = (counts[item.component] ?? 0) + 1
  }
  return counts
}

test('Invariant 1: typing in FileSearch triggers 0 commits in FileManager, FileTree, and RecentFiles', async ({ page }) => {
  await installFileManagerTestEnv(page, 200)
  await page.goto('/')
  await expect(page.getByText('document-020.docx')).toBeVisible()
  await waitForSettle(page)

  await page.evaluate(() => window.__FM_RESET_COMMITS__?.())

  const searchInput = page.locator('input[aria-label*="Search"], input[aria-label*="搜索"]').first()
  await expect(searchInput).toBeVisible()
  await searchInput.fill('document-02')
  // Wait for 300ms debounce + search result render
  await expect(page.getByText('/mock/workspace/document-020.docx')).toBeVisible()
  await waitForSettle(page)

  const commits = await page.evaluate(() => window.__FM_GET_COMMITS__?.() ?? [])
  const counts = countByComponent(commits)

  expect(counts.FileSearch ?? 0, 'FileSearch must commit while typing and displaying results').toBeGreaterThan(0)
  expect(counts.FileManager ?? 0, 'FileManager must not commit while typing in FileSearch').toBe(0)
  expect(counts.FileTree ?? 0, 'FileTree must not commit while typing in FileSearch').toBe(0)
  expect(counts.RecentFiles ?? 0, 'RecentFiles must not commit while typing in FileSearch').toBe(0)
})

test('Invariant 2: changing currentDir when searchQuery is empty triggers 0 setSearchResults updates', async ({ page }) => {
  await installFileManagerTestEnv(page, 50)
  await page.goto('/')
  await expect(page.getByText('document-020.docx')).toBeVisible()
  await waitForSettle(page)

  const storeUrl = await page.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .map((entry) => entry.name)
      .find((url) => new URL(url).pathname.endsWith('/stores/file.store.ts')),
  )
  expect(storeUrl, 'file.store.ts must be loaded').toBeTruthy()

  const searchResultUpdates = await page.evaluate(async (url: string) => {
    const { useFileStore }: typeof import('../../src/stores/file.store') = await import(url)
    const state = useFileStore.getState()
    // Ensure empty query and empty searchResults before navigating
    if (state.searchQuery !== '') state.setSearchQuery('')
    if (state.searchResults.length > 0) state.setSearchResults([])

    let updates = 0
    const unsubscribe = useFileStore.subscribe((next, prev) => {
      if (next.searchResults !== prev.searchResults) {
        updates += 1
      }
    })

    try {
      useFileStore.getState().setCurrentDir('/mock/workspace/folder-000')
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      useFileStore.getState().setCurrentDir('/mock/workspace/folder-001')
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    } finally {
      unsubscribe()
    }
    return updates
  }, storeUrl!)

  expect(searchResultUpdates, 'setSearchResults must not be called when searchResults is already empty').toBe(0)
})

test('Invariant 3: toggling one checkbox in RecentFiles re-renders only 1 RecentFileRow (O(1))', async ({ page }) => {
  await installFileManagerTestEnv(page, 200)
  await page.goto('/')
  await expect(page.getByText('document-020.docx')).toBeVisible()

  // Switch to Recent tab
  await page.getByRole('tab', { name: /^(Recent|最近)$/ }).click()
  await expect(page.getByText('recent-000.docx')).toBeVisible()
  await waitForSettle(page)

  await page.evaluate(() => window.__FM_RESET_COMMITS__?.())

  const firstCheckbox = page.locator('[data-recent-file-select]').first()
  await firstCheckbox.click()
  await expect(firstCheckbox).toHaveAttribute('aria-checked', 'true')
  await waitForSettle(page)

  const commits = await page.evaluate(() => window.__FM_GET_COMMITS__?.() ?? [])
  const counts = countByComponent(commits)

  expect(counts.RecentFileRow ?? 0, 'Only the single toggled RecentFileRow should re-render').toBe(1)
  expect(counts.FileIcon ?? 0, 'Memoized FileIcon should not re-render on checkbox toggle').toBe(0)
  expect(counts.FileManager ?? 0, 'FileManager should not re-render on RecentFiles checkbox toggle').toBe(0)
  expect(counts.FileTree ?? 0, 'FileTree should not re-render on RecentFiles checkbox toggle').toBe(0)
})

test('Invariant 4: memoized FileIcon skips re-render and resolveFileIconSrc on unchanged props', async ({ page }) => {
  await installFileManagerTestEnv(page, 10)
  await page.goto('/')
  await expect(page.getByTestId('file-manager-home-button')).toBeVisible()

  const iconModuleUrl = await page.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .map((entry) => entry.name)
      .find((url) => new URL(url).pathname.endsWith('/components/file-manager/FileIcon.tsx')),
  )
  const reactUrl = await page.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .map((entry) => entry.name)
      .find((url) => /\/node_modules\/\.vite\/deps\/react\.js/.test(new URL(url).pathname)),
  )
  const reactDomClientUrl = await page.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .map((entry) => entry.name)
      .find((url) => /\/node_modules\/\.vite\/deps\/react-dom_client\.js/.test(new URL(url).pathname)),
  )
  expect(iconModuleUrl).toBeTruthy()
  expect(reactUrl).toBeTruthy()
  expect(reactDomClientUrl).toBeTruthy()

  const result = await page.evaluate(
    async ({ iconUrl, rUrl, rdcUrl }) => {
      const [{ FileIcon }, ReactMod, ReactDomMod] = await Promise.all([
        import(iconUrl),
        import(rUrl),
        import(rdcUrl),
      ])
      const React = ReactMod.default ?? ReactMod
      const { createRoot } = ReactDomMod.default ?? ReactDomMod

      const isMemo = (FileIcon as { $$typeof?: symbol }).$$typeof === Symbol.for('react.memo')

      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)

      let triggerParentRender: ((nextPath?: string) => void) | null = null
      function Parent() {
        const [, setTick] = React.useState(0)
        const [filePath, setFilePath] = React.useState('/mock/report.docx')
        triggerParentRender = (nextPath?: string) => {
          if (nextPath !== undefined) setFilePath(nextPath)
          setTick((n: number) => n + 1)
        }
        return React.createElement(FileIcon, { filePath, isDirectory: false, className: 'h-4 w-4' })
      }

      const flush = () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))

      root.render(React.createElement(Parent))
      await flush()

      window.__FM_RESET_COMMITS__?.()
      // Re-render parent with unchanged FileIcon props
      triggerParentRender!()
      await flush()
      const unchangedCommits = (window.__FM_GET_COMMITS__?.() ?? []).filter((c) => c.component === 'FileIcon').length

      window.__FM_RESET_COMMITS__?.()
      // Re-render parent with changed filePath
      triggerParentRender!('/mock/sheet.xlsx')
      await flush()
      const changedCommits = (window.__FM_GET_COMMITS__?.() ?? []).filter((c) => c.component === 'FileIcon').length

      root.unmount()
      host.remove()

      return { isMemo, unchangedCommits, changedCommits }
    },
    { iconUrl: iconModuleUrl!, rUrl: reactUrl!, rdcUrl: reactDomClientUrl! },
  )

  expect(result.isMemo, 'FileIcon must be wrapped in React.memo').toBe(true)
  expect(result.unchangedCommits, 'FileIcon must skip rendering when props are unchanged').toBe(0)
  expect(result.changedCommits, 'FileIcon must re-render when filePath changes').toBe(1)
})
