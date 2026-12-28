import { expect, test, type Page } from './support/browser-acceptance'

interface LayoutPerfSnapshot {
  commits: number
  renderCounts: Record<string, number>
  containerGetBoundingClientRectCalls: number
  resizeObserverObserves: number
  resizeObserverDisconnects: number
}

interface LayoutPerfController {
  reset: () => void
  snapshot: () => LayoutPerfSnapshot
}

declare global {
  interface Window {
    __LAYOUT_PERF__?: LayoutPerfController
  }
}

async function installDesktopMock(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    const providers = [{
      id: 'ollama',
      name: 'Ollama',
      api: 'http://127.0.0.1:11434/v1',
      npm: '',
      env: [],
      protocol: 'openaiCompatible',
      models: [],
      isCustom: false,
      isLocal: true,
    }]

    const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (
        command === 'app_i18n_set_language'
        || command === 'app_theme_set'
        || command === 'app_startup_healthy'
        || command === 'documents_set_current_file'
        || command === 'documents_set_open_files'
        || command === 'app_menu_perform'
      ) {
        return { success: true }
      }
      if (command === 'agents_conversations_list') return []
      if (command === 'agents_conversations_import_codex') {
        return {
          discovered: 0,
          imported: 0,
          updated: 0,
          skipped: 0,
          failed: 0,
          messages: 0,
          failures: [],
        }
      }
      if (command === 'app_take_recovery_notices') return []
      if (command === 'app_take_startup_files') return []
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_list' || command === 'files_search' || command === 'files_get_recent') {
        return []
      }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [],
          activeFile: null,
        }
      }
      if (command === 'files_session_save') return null
      if (command === 'agents_list') return []
      if (command === 'providers_list') return providers
      if (command === 'providers_get') {
        return providers.find((provider) => provider.id === args?.providerId) ?? null
      }
      if (command === 'providers_auth_status') return {}
      if (command === 'documents_list_fonts') return []
      return { success: true }
    }

    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback(callback: (payload: unknown) => void) {
          callbackId += 1
          callbacks.set(callbackId, callback)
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
  })
}

async function installLayoutPerfInstrumentation(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state = {
      commits: 0,
      renderCounts: {} as Record<string, number>,
      containerGetBoundingClientRectCalls: 0,
      resizeObserverObserves: 0,
      resizeObserverDisconnects: 0,
    }

    const isLayoutContainer = (el: unknown): boolean => {
      if (!(el instanceof HTMLElement)) return false
      return Boolean(
        el.querySelector(':scope > [data-panel="file-manager"]')
        && el.querySelector(':scope > [data-panel="agent-assistant"]'),
      )
    }

    // Track getBoundingClientRect calls on the three-column layout container.
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function patchedGetBoundingClientRect() {
      if (isLayoutContainer(this)) {
        state.containerGetBoundingClientRectCalls += 1
      }
      return originalGetBoundingClientRect.call(this)
    }

    // Track ResizeObserver observe/disconnect calls for the layout container.
    const NativeResizeObserver = window.ResizeObserver
    const observedLayoutContainers = new WeakMap<ResizeObserver, boolean>()
    class TrackedResizeObserver extends NativeResizeObserver {
      override observe(target: Element, options?: ResizeObserverOptions): void {
        if (isLayoutContainer(target)) {
          observedLayoutContainers.set(this, true)
          state.resizeObserverObserves += 1
        }
        super.observe(target, options)
      }

      override disconnect(): void {
        if (observedLayoutContainers.get(this)) {
          state.resizeObserverDisconnects += 1
          observedLayoutContainers.delete(this)
        }
        super.disconnect()
      }
    }
    window.ResizeObserver = TrackedResizeObserver

    // Track React component renders via DevTools commit hook (PerformedWork flag = 1 in React 18).
    type MinimalFiber = {
      flags?: number
      type?: {
        displayName?: string
        name?: string
        type?: { displayName?: string; name?: string }
      } | null
      child?: MinimalFiber | null
      sibling?: MinimalFiber | null
    }
    const getFiberName = (fiber: MinimalFiber): string | null => {
      const t = fiber.type
      if (!t || typeof t === 'string') return null
      return t.displayName || t.name || t.type?.displayName || t.type?.name || null
    }
    let prevCommitFibers = new WeakSet<object>()
    const walkFiber = (fiber: MinimalFiber | null | undefined, currentCommitFibers: WeakSet<object>) => {
      let node = fiber
      while (node) {
        currentCommitFibers.add(node)
        if (!prevCommitFibers.has(node) && ((node.flags ?? 0) & 1) !== 0) {
          const name = getFiberName(node)
          if (name) {
            state.renderCounts[name] = (state.renderCounts[name] ?? 0) + 1
          }
        }
        if (node.child) walkFiber(node.child, currentCommitFibers)
        node = node.sibling
      }
    }

    const existingHook = (window as unknown as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ as
      | { onCommitFiberRoot?: (...args: unknown[]) => void }
      | undefined
    if (!existingHook) {
      const renderers = new Map<number, unknown>()
      let nextRendererId = 1
      ;(window as unknown as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        isDisabled: false,
        supportsFiber: true,
        renderers,
        inject(renderer: unknown) {
          const id = nextRendererId++
          renderers.set(id, renderer)
          return id
        },
        onCommitFiberRoot(_rendererID: number, root: { current?: MinimalFiber }) {
          state.commits += 1
          const currentCommitFibers = new WeakSet<object>()
          walkFiber(root?.current, currentCommitFibers)
          prevCommitFibers = currentCommitFibers
        },
        onCommitFiberUnmount() {},
        onPostCommitFiberRoot() {},
      }
    }

    window.__LAYOUT_PERF__ = {
      reset() {
        state.commits = 0
        state.renderCounts = {}
        state.containerGetBoundingClientRectCalls = 0
        state.resizeObserverObserves = 0
        state.resizeObserverDisconnects = 0
      },
      snapshot() {
        return {
          commits: state.commits,
          renderCounts: { ...state.renderCounts },
          containerGetBoundingClientRectCalls: state.containerGetBoundingClientRectCalls,
          resizeObserverObserves: state.resizeObserverObserves,
          resizeObserverDisconnects: state.resizeObserverDisconnects,
        }
      },
    }
  })
}

async function waitForLayoutSettled(page: Page): Promise<void> {
  await expect(page.locator('[data-panel="document-editor"]')).not.toHaveAttribute('data-animating', 'true')
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  }))
}

async function resetPerf(page: Page): Promise<void> {
  await page.evaluate(() => window.__LAYOUT_PERF__?.reset())
}

async function snapshotPerf(page: Page): Promise<LayoutPerfSnapshot> {
  const snap = await page.evaluate(() => window.__LAYOUT_PERF__?.snapshot())
  if (!snap) throw new Error('Layout perf instrumentation did not initialize')
  return snap
}

test.describe('sidebar layout resize and collapse performance', () => {
test.beforeEach(async ({ page }) => {
  await installLayoutPerfInstrumentation(page)
  await installDesktopMock(page)
  await page.goto('/')
  await expect(page.getByTestId('file-manager-home-button')).toBeVisible()
  await expect(page.getByTestId('agent-new')).toBeVisible()
  await waitForLayoutSettled(page)
})

test('does not call getBoundingClientRect on layout container during render or sidebar toggles', async ({ page }) => {
  await resetPerf(page)

  const leftCollapse = page.locator('[data-panel="file-manager"] [data-panel-content] button:has(svg.lucide-panel-left-close)')
  const leftExpand = page.locator('[data-panel="file-manager"] [data-panel-collapsed-rail] button')
  const rightCollapse = page.locator('[data-panel="agent-assistant"] [data-panel-content] button:has(svg.lucide-panel-right-close)')
  const rightExpand = page.locator('[data-panel="agent-assistant"] [data-panel-collapsed-rail] button')

  await leftCollapse.click()
  await expect(page.locator('[data-panel="file-manager"]')).toHaveAttribute('data-collapsed', 'true')
  await waitForLayoutSettled(page)

  await leftExpand.click()
  await expect(page.locator('[data-panel="file-manager"]')).not.toHaveAttribute('data-collapsed', 'true')
  await waitForLayoutSettled(page)

  await rightCollapse.click()
  await expect(page.locator('[data-panel="agent-assistant"]')).toHaveAttribute('data-collapsed', 'true')
  await waitForLayoutSettled(page)

  await rightExpand.click()
  await expect(page.locator('[data-panel="agent-assistant"]')).not.toHaveAttribute('data-collapsed', 'true')
  await waitForLayoutSettled(page)

  const snap = await snapshotPerf(page)
  expect(snap.containerGetBoundingClientRectCalls).toBe(0)
})

test('keeps ResizeObserver subscription stable across sidebar collapse toggles', async ({ page }) => {
  await resetPerf(page)

  const leftCollapse = page.locator('[data-panel="file-manager"] [data-panel-content] button:has(svg.lucide-panel-left-close)')
  const leftExpand = page.locator('[data-panel="file-manager"] [data-panel-collapsed-rail] button')
  const rightCollapse = page.locator('[data-panel="agent-assistant"] [data-panel-content] button:has(svg.lucide-panel-right-close)')
  const rightExpand = page.locator('[data-panel="agent-assistant"] [data-panel-collapsed-rail] button')

  await leftCollapse.click()
  await expect(page.locator('[data-panel="file-manager"]')).toHaveAttribute('data-collapsed', 'true')
  await waitForLayoutSettled(page)

  await leftExpand.click()
  await expect(page.locator('[data-panel="file-manager"]')).not.toHaveAttribute('data-collapsed', 'true')
  await waitForLayoutSettled(page)

  await rightCollapse.click()
  await expect(page.locator('[data-panel="agent-assistant"]')).toHaveAttribute('data-collapsed', 'true')
  await waitForLayoutSettled(page)

  await rightExpand.click()
  await expect(page.locator('[data-panel="agent-assistant"]')).not.toHaveAttribute('data-collapsed', 'true')
  await waitForLayoutSettled(page)

  const snap = await snapshotPerf(page)
  expect(snap.resizeObserverDisconnects).toBe(0)
  expect(snap.resizeObserverObserves).toBe(0)
})

test('does not re-render opposite sidebar module when toggling one sidebar', async ({ page }) => {
  const leftCollapse = page.locator('[data-panel="file-manager"] [data-panel-content] button:has(svg.lucide-panel-left-close)')
  const leftExpand = page.locator('[data-panel="file-manager"] [data-panel-collapsed-rail] button')
  const rightCollapse = page.locator('[data-panel="agent-assistant"] [data-panel-content] button:has(svg.lucide-panel-right-close)')
  const rightExpand = page.locator('[data-panel="agent-assistant"] [data-panel-collapsed-rail] button')

  // Collapse left -> right sidebar subtree must not render.
  await resetPerf(page)
  await leftCollapse.click()
  await expect(page.locator('[data-panel="file-manager"]')).toHaveAttribute('data-collapsed', 'true')
  await waitForLayoutSettled(page)
  const afterLeftCollapse = await snapshotPerf(page)
  expect(afterLeftCollapse.renderCounts.AgentAssistantModule ?? 0).toBe(0)
  expect(afterLeftCollapse.renderCounts.AgentSidebar ?? 0).toBe(0)
  expect(afterLeftCollapse.renderCounts.AgentChat ?? 0).toBe(0)

  // Expand left -> right sidebar subtree must not render.
  await resetPerf(page)
  await leftExpand.click()
  await expect(page.locator('[data-panel="file-manager"]')).not.toHaveAttribute('data-collapsed', 'true')
  await waitForLayoutSettled(page)
  const afterLeftExpand = await snapshotPerf(page)
  expect(afterLeftExpand.renderCounts.AgentAssistantModule ?? 0).toBe(0)
  expect(afterLeftExpand.renderCounts.AgentSidebar ?? 0).toBe(0)
  expect(afterLeftExpand.renderCounts.AgentChat ?? 0).toBe(0)

  // Collapse right -> left sidebar subtree must not render.
  await resetPerf(page)
  await rightCollapse.click()
  await expect(page.locator('[data-panel="agent-assistant"]')).toHaveAttribute('data-collapsed', 'true')
  await waitForLayoutSettled(page)
  const afterRightCollapse = await snapshotPerf(page)
  expect(afterRightCollapse.renderCounts.FileManagerModule ?? 0).toBe(0)
  expect(afterRightCollapse.renderCounts.FileManager ?? 0).toBe(0)
  expect(afterRightCollapse.renderCounts.FileTree ?? 0).toBe(0)

  // Expand right -> left sidebar subtree must not render.
  await resetPerf(page)
  await rightExpand.click()
  await expect(page.locator('[data-panel="agent-assistant"]')).not.toHaveAttribute('data-collapsed', 'true')
  await waitForLayoutSettled(page)
  const afterRightExpand = await snapshotPerf(page)
  expect(afterRightExpand.renderCounts.FileManagerModule ?? 0).toBe(0)
  expect(afterRightExpand.renderCounts.FileManager ?? 0).toBe(0)
  expect(afterRightExpand.renderCounts.FileTree ?? 0).toBe(0)
})

test('batches reveal style writes in requestAnimationFrame during pointer drag', async ({ page }) => {
  const result = await page.evaluate(() => {
    const leftHandle = document.querySelectorAll<HTMLElement>('[role="separator"]')[0]
    const leftPanel = document.querySelector<HTMLElement>('[data-panel="file-manager"]')
    const content = leftPanel?.querySelector<HTMLElement>('[data-panel-content]')
    const rail = leftPanel?.querySelector<HTMLElement>('[data-panel-collapsed-rail]')
    if (!leftHandle || !leftPanel || !content || !rail) {
      throw new Error('Missing expected layout resize elements')
    }

    const handleRect = leftHandle.getBoundingClientRect()
    const startX = handleRect.left + handleRect.width / 2

    const nativeRAF = window.requestAnimationFrame.bind(window)
    const nativeCancelRAF = window.cancelAnimationFrame.bind(window)
    const queuedFrames = new Map<number, FrameRequestCallback>()
    let nextRafId = 1

    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = nextRafId++
      queuedFrames.set(id, cb)
      return id
    }
    window.cancelAnimationFrame = (id: number) => {
      queuedFrames.delete(id)
    }

    let contentOpacityWrites = 0
    let railOpacityWrites = 0
    let dragWidthWrites = 0

    const styleProto = CSSStyleDeclaration.prototype
    const opacityDesc = Object.getOwnPropertyDescriptor(styleProto, 'opacity')
    const nativeSetProperty = styleProto.setProperty

    Object.defineProperty(content.style, 'opacity', {
      configurable: true,
      get() {
        return opacityDesc?.get?.call(this) ?? ''
      },
      set(val: string) {
        contentOpacityWrites += 1
        opacityDesc?.set?.call(this, val)
      },
    })
    Object.defineProperty(rail.style, 'opacity', {
      configurable: true,
      get() {
        return opacityDesc?.get?.call(this) ?? ''
      },
      set(val: string) {
        railOpacityWrites += 1
        opacityDesc?.set?.call(this, val)
      },
    })
    leftPanel.style.setProperty = function patchedSetProperty(
      property: string,
      value: string | null,
      priority?: string,
    ) {
      if (property === '--panel-drag-width') {
        dragWidthWrites += 1
      }
      return nativeSetProperty.call(this, property, value, priority)
    }

    try {
      leftHandle.dispatchEvent(new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: startX,
        detail: 1,
      }))

      // Reset counts after initial mousedown setup so we measure pointer moves only.
      contentOpacityWrites = 0
      railOpacityWrites = 0
      dragWidthWrites = 0

      // Dispatch 5 mousemove events within the same animation frame.
      for (let i = 1; i <= 5; i++) {
        document.dispatchEvent(new MouseEvent('mousemove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: startX - i * 15,
        }))
      }

      const beforeRaf = {
        contentOpacityWrites,
        railOpacityWrites,
        dragWidthWrites,
        queuedCount: queuedFrames.size,
      }

      // Flush the single queued animation frame.
      const pending = Array.from(queuedFrames.entries())
      queuedFrames.clear()
      for (const [, cb] of pending) {
        cb(performance.now())
      }

      const afterRaf = {
        contentOpacityWrites,
        railOpacityWrites,
        dragWidthWrites,
      }

      // Cancel drag cleanly with Escape.
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }))
      const cleanupPending = Array.from(queuedFrames.entries())
      queuedFrames.clear()
      for (const [, cb] of cleanupPending) {
        cb(performance.now())
      }

      return { beforeRaf, afterRaf }
    } finally {
      delete (content.style as unknown as Record<string, unknown>).opacity
      delete (rail.style as unknown as Record<string, unknown>).opacity
      delete (leftPanel.style as unknown as Record<string, unknown>).setProperty
      window.requestAnimationFrame = nativeRAF
      window.cancelAnimationFrame = nativeCancelRAF
    }
  })

  expect(result.beforeRaf.queuedCount).toBe(1)
  expect(result.beforeRaf.contentOpacityWrites).toBe(0)
  expect(result.beforeRaf.railOpacityWrites).toBe(0)
  expect(result.beforeRaf.dragWidthWrites).toBe(0)

  expect(result.afterRaf.contentOpacityWrites).toBe(1)
  expect(result.afterRaf.railOpacityWrites).toBe(1)
  expect(result.afterRaf.dragWidthWrites).toBe(1)
})

test('preserves drag collapse threshold, Escape cancellation, and keyboard resize', async ({ page }) => {
  const leftHandle = page.getByRole('separator').first()
  const leftPanel = page.locator('[data-panel="file-manager"]')

  const initialWidth = await leftPanel.evaluate((el) => el.getBoundingClientRect().width)
  expect(initialWidth).toBeGreaterThanOrEqual(200)

  // Keyboard resize widens the left panel and persists to localStorage.
  await leftHandle.focus()
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => leftPanel.evaluate((el) => Math.round(el.getBoundingClientRect().width)))
    .toBe(Math.round(initialWidth + 16))
  const storedAfterNudge = await page.evaluate(() => JSON.parse(localStorage.getItem('officeagentic-panel-sizes') ?? '{}'))
  expect(storedAfterNudge.left).toBe(Math.round(initialWidth + 16))

  // Dragging then pressing Escape restores the width and removes drag attributes.
  const handleBox = await leftHandle.boundingBox()
  expect(handleBox).not.toBeNull()
  await page.mouse.move(handleBox!.x + handleBox!.width / 2, handleBox!.y + handleBox!.height / 2)
  await page.mouse.down()
  await page.mouse.move(handleBox!.x + 80, handleBox!.y + handleBox!.height / 2, { steps: 4 })
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await waitForLayoutSettled(page)
  await expect.poll(() => leftPanel.evaluate((el) => Math.round(el.getBoundingClientRect().width)))
    .toBe(Math.round(initialWidth + 16))

  // Dragging past half-width collapses the left sidebar.
  const handleBox2 = await leftHandle.boundingBox()
  expect(handleBox2).not.toBeNull()
  await page.mouse.move(handleBox2!.x + handleBox2!.width / 2, handleBox2!.y + handleBox2!.height / 2)
  await page.mouse.down()
  await page.mouse.move(20, handleBox2!.y + handleBox2!.height / 2, { steps: 6 })
  await page.mouse.up()
  await expect(leftPanel).toHaveAttribute('data-collapsed', 'true')
})
})

interface TranscriptStreamController {
  pushChunk: (content: string) => void
  finish: (response: string) => void
  isActive: () => boolean
}

declare global {
  interface Window {
    __TRANSCRIPT_STREAM__?: TranscriptStreamController
  }
}

async function installTranscriptDesktopMock(page: Page, messageCount = 24): Promise<void> {
  await page.addInitScript((count) => {
    let callbackId = 0
    let messageIndex = 0
    const channelCallbacks = new Map<number, (message: unknown) => void>()

    const now = Date.now()
    const buildMessages = (prefix: string, total: number) =>
      Array.from({ length: total }, (_, idx) => ({
        role: idx % 2 === 0 ? ('user' as const) : ('assistant' as const),
        content: idx % 2 === 0
          ? `${prefix} user prompt #${idx + 1}: please summarize section ${idx + 1} with key details.`
          : `${prefix} assistant reply #${idx + 1}:\n\n- Bullet item A for message ${idx + 1} with wrapping prose to ensure reflow on resize.\n- Bullet item B for message ${idx + 1}.\n\n\`\`\`ts\nconst item${idx + 1} = ${idx + 1}\n\`\`\``,
        timestamp: now - (total - idx) * 1000,
      }))

    const conversations = new Map<string, {
      summary: {
        id: string
        source: 'app'
        title: string
        createdAt: number
        updatedAt: number
        messageCount: number
        archived: boolean
        projectPath: string | null
        originalProvider: string | null
        originalModel: string | null
      }
      messages: Array<{ role: 'user' | 'assistant'; content: string; timestamp: number }>
    }>([
      ['conv-long', {
        summary: {
          id: 'conv-long',
          source: 'app',
          title: 'Long Transcript Session',
          createdAt: now - 60_000,
          updatedAt: now - 10_000,
          messageCount: count,
          archived: false,
          projectPath: null,
          originalProvider: 'ollama',
          originalModel: 'test-model',
        },
        messages: buildMessages('Long', count),
      }],
      ['conv-second', {
        summary: {
          id: 'conv-second',
          source: 'app',
          title: 'Second Transcript Session',
          createdAt: now - 120_000,
          updatedAt: now - 20_000,
          messageCount: 16,
          archived: false,
          projectPath: null,
          originalProvider: 'ollama',
          originalModel: 'test-model',
        },
        messages: buildMessages('Second', 16),
      }],
    ])

    const agents = [
      {
        id: 'writer',
        name: 'Writer',
        role: 'Assistant',
        systemPrompt: '',
        providerId: 'ollama',
        model: 'test-model',
        reasoning: null,
        color: '#2563eb',
        enabled: true,
        description: null,
      },
      {
        id: 'reviewer',
        name: 'Reviewer',
        role: 'Editor',
        systemPrompt: '',
        providerId: 'ollama',
        model: 'test-model',
        reasoning: null,
        color: '#16a34a',
        enabled: true,
        description: null,
      },
    ]

    const providers = [{
      id: 'ollama',
      name: 'Ollama',
      api: 'http://127.0.0.1:11434/v1',
      npm: '',
      env: [],
      protocol: 'openaiCompatible',
      models: [{ id: 'test-model', name: 'Test Model' }],
      isCustom: false,
      isLocal: true,
    }]

    let activeChat: {
      runId: string
      agentId: string
      callback?: (message: unknown) => void
      resolve: (value: unknown) => void
    } | null = null

    const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      switch (command) {
        case 'plugin:event|listen':
          return ++callbackId
        case 'plugin:event|unlisten':
          return null
        case 'app_i18n_set_language':
        case 'app_theme_set':
        case 'app_startup_healthy':
        case 'documents_set_current_file':
        case 'app_menu_perform':
          return { success: true }
        case 'app_take_recovery_notices':
        case 'app_take_startup_files':
        case 'files_list':
        case 'files_search':
        case 'files_get_recent':
        case 'documents_list_fonts':
          return []
        case 'files_get_home':
          return { path: '/mock/home', grantId: 'home-grant' }
        case 'files_session_load':
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [],
            activeFile: null,
          }
        case 'files_session_save':
          return null
        case 'agents_list':
          return agents
        case 'providers_list':
          return providers
        case 'providers_get':
          return providers.find((provider) => provider.id === args?.providerId) ?? null
        case 'providers_auth_status':
          return {}
        case 'agents_conversations_import_codex':
          return {
            discovered: 0,
            imported: 0,
            updated: 0,
            skipped: 0,
            failed: 0,
            messages: 0,
            failures: [],
          }
        case 'agents_conversations_list':
          return [...conversations.values()]
            .map((entry) => entry.summary)
            .sort((a, b) => b.updatedAt - a.updatedAt)
        case 'agents_conversations_get': {
          const id = String(args?.id ?? '')
          const found = conversations.get(id)
          if (!found) throw new Error(`Conversation ${id} not found`)
          return found
        }
        case 'agents_conversations_save': {
          const req = args?.request as {
            id: string
            messages: Array<{ role: 'user' | 'assistant'; content: string; timestamp: number }>
          }
          const updatedAt = Date.now()
          const record = {
            summary: {
              id: req.id,
              source: 'app' as const,
              title: req.messages[0]?.content.slice(0, 40) || 'Untitled',
              createdAt: conversations.get(req.id)?.summary.createdAt ?? updatedAt,
              updatedAt,
              messageCount: req.messages.length,
              archived: false,
              projectPath: null,
              originalProvider: 'ollama',
              originalModel: 'test-model',
            },
            messages: req.messages,
          }
          conversations.set(req.id, record)
          return record
        }
        case 'agents_chat': {
          const req = args?.request as { agentId: string; runId: string }
          const channel = args?.onEvent
          const channelId =
            typeof channel === 'object' && channel !== null
              ? Number((channel as { id?: unknown }).id)
              : Number(channel)
          const callback = channelCallbacks.get(channelId)
          return await new Promise((resolve) => {
            activeChat = {
              runId: req.runId,
              agentId: req.agentId,
              callback,
              resolve,
            }
          })
        }
        case 'agents_cancel':
          return { success: true }
        default:
          return { success: true }
      }
    }

    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback(callback: (message: unknown) => void) {
          callbackId += 1
          channelCallbacks.set(callbackId, callback)
          return callbackId
        },
        unregisterCallback(id: number) {
          channelCallbacks.delete(id)
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener() {},
      },
      __TRANSCRIPT_STREAM__: {
        pushChunk(content: string) {
          if (!activeChat) throw new Error('No active stream chat')
          activeChat.callback?.({
            index: messageIndex++,
            message: {
              type: 'agent-stream',
              timestamp: Date.now(),
              runId: activeChat.runId,
              agentId: activeChat.agentId,
              content,
            },
          })
        },
        finish(response: string) {
          if (!activeChat) return
          const current = activeChat
          activeChat = null
          current.resolve({
            agentId: current.agentId,
            agentName: 'Writer',
            providerId: 'ollama',
            model: 'test-model',
            response,
            toolCalls: [],
            cacheUsage: null,
          })
        },
        isActive() {
          return activeChat !== null
        },
      },
    })
  }, messageCount)
}

async function selectWriterAgent(page: Page): Promise<void> {
  await page.goto('/')
  const trigger = page.getByTestId('agent-selector-trigger')
  await expect(trigger).toBeVisible()
  await trigger.click()
  await page.getByTestId('agent-option-writer').click()
  await expect(page.getByTestId('agent-message-input')).toBeVisible()
}

async function openSeededConversation(page: Page, title: string): Promise<void> {
  await page.getByTestId('agent-history-toggle').click()
  await page.getByText(title).click()
  await expect.poll(async () => page.evaluate(() => {
    const vp = document.querySelector<HTMLElement>('[data-testid="agent-transcript"] [data-radix-scroll-area-viewport]')
    return vp ? vp.scrollHeight - vp.clientHeight : 0
  })).toBeGreaterThan(200)
}

test.describe('agent transcript resize deferral and scroll intent', () => {
  test('does not snap back to bottom on small upward wheel scroll (<32px) during streaming and re-pins near bottom', async ({ page }) => {
    await installTranscriptDesktopMock(page, 24)
    await selectWriterAgent(page)
    await openSeededConversation(page, 'Long Transcript Session')

    // Start an active streaming response.
    const input = page.getByTestId('agent-message-input')
    await input.fill('Stream a long multi-paragraph answer')
    await input.press('Enter')
    await expect.poll(() => page.evaluate(() => Boolean(window.__TRANSCRIPT_STREAM__?.isActive()))).toBe(true)

    // Emit initial stream content so the assistant bubble is mounted at the bottom.
    await page.evaluate(() => {
      window.__TRANSCRIPT_STREAM__?.pushChunk('Streaming line 1\n\nStreaming line 2\n\n')
    })
    await expect.poll(async () => page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="agent-transcript"] [data-radix-scroll-area-viewport]')
      if (!vp) return 999
      return Math.abs((vp.scrollHeight - vp.clientHeight) - vp.scrollTop)
    })).toBeLessThanOrEqual(4)

    // User scrolls up by only 12px (< bottomMarginPx = 32px) via wheel.
    const scrolledUpTop = await page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="agent-transcript"] [data-radix-scroll-area-viewport]')
      if (!vp) throw new Error('Missing transcript viewport')
      vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -12, bubbles: true, cancelable: true }))
      vp.scrollTop = Math.max(0, vp.scrollTop - 12)
      vp.dispatchEvent(new Event('scroll'))
      return vp.scrollTop
    })

    // Stream additional multi-line chunks that grow scrollHeight well beyond the 32px margin.
    for (let i = 1; i <= 4; i++) {
      await page.evaluate((step) => {
        window.__TRANSCRIPT_STREAM__?.pushChunk(`\n\nParagraph ${step}: additional streamed content line A.\nAdditional streamed content line B.\n`)
      }, i)
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    }

    // Auto-scroll must stay unpinned at the user's scrolled-up position.
    const afterStreamState = await page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="agent-transcript"] [data-radix-scroll-area-viewport]')
      if (!vp) throw new Error('Missing transcript viewport')
      return {
        scrollTop: vp.scrollTop,
        end: vp.scrollHeight - vp.clientHeight,
      }
    })
    expect(Math.abs(afterStreamState.scrollTop - scrolledUpTop)).toBeLessThanOrEqual(2)
    expect(afterStreamState.end - afterStreamState.scrollTop).toBeGreaterThan(40)

    // Scrolling back within bottomMarginPx (32px) re-pins auto-scroll.
    await page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="agent-transcript"] [data-radix-scroll-area-viewport]')
      if (!vp) throw new Error('Missing transcript viewport')
      const end = vp.scrollHeight - vp.clientHeight
      vp.scrollTop = Math.max(0, end - 10)
      vp.dispatchEvent(new Event('scroll'))
    })

    await page.evaluate(() => {
      window.__TRANSCRIPT_STREAM__?.pushChunk('\n\nFinal re-pinned paragraph line 1.\nFinal re-pinned paragraph line 2.\n')
    })
    await expect.poll(async () => page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="agent-transcript"] [data-radix-scroll-area-viewport]')
      if (!vp) return 999
      return (vp.scrollHeight - vp.clientHeight) - vp.scrollTop
    })).toBeLessThanOrEqual(4)

    // Finish the stream cleanly, then unpin again and switch conversations to verify reset.
    await page.evaluate(() => {
      window.__TRANSCRIPT_STREAM__?.finish('Completed streaming answer')
    })
    await page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="agent-transcript"] [data-radix-scroll-area-viewport]')
      if (!vp) throw new Error('Missing transcript viewport')
      vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -20, bubbles: true, cancelable: true }))
      vp.scrollTop = Math.max(0, vp.scrollTop - 120)
      vp.dispatchEvent(new Event('scroll'))
    })

    await openSeededConversation(page, 'Second Transcript Session')
    await expect.poll(async () => page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="agent-transcript"] [data-radix-scroll-area-viewport]')
      if (!vp) return 999
      return Math.abs((vp.scrollHeight - vp.clientHeight) - vp.scrollTop)
    })).toBeLessThanOrEqual(4)
  })

  test('skips transcript scrollHeight/scrollTop sync during data-panel-resizing and reconciles once after drag ends', async ({ page }) => {
    await installTranscriptDesktopMock(page, 36)
    await selectWriterAgent(page)
    await openSeededConversation(page, 'Long Transcript Session')

    // Install instrumentation on the transcript viewport's scrollHeight getter and scrollTop setter.
    await page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="agent-transcript"] [data-radix-scroll-area-viewport]')
      if (!vp) throw new Error('Missing transcript viewport')
      const scrollHeightDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight')
      const scrollTopDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
      if (!scrollHeightDesc?.get || !scrollTopDesc?.get || !scrollTopDesc?.set) {
        throw new Error('Missing Element.prototype scroll descriptors')
      }

      const metrics = {
        scrollHeightReadsDuringDrag: 0,
        scrollTopWritesDuringDrag: 0,
        scrollTopWritesAfterDrag: 0,
        phase: 'idle' as 'idle' | 'dragging' | 'after',
      }
      ;(window as unknown as Record<string, unknown>).__TRANSCRIPT_RESIZE_METRICS__ = metrics

      Object.defineProperty(vp, 'scrollHeight', {
        configurable: true,
        get() {
          if (metrics.phase === 'dragging') {
            const stack = new Error().stack ?? ''
            if (stack.includes('AgentChatTranscript')) {
              metrics.scrollHeightReadsDuringDrag += 1
            }
          }
          return scrollHeightDesc.get!.call(this)
        },
      })
      Object.defineProperty(vp, 'scrollTop', {
        configurable: true,
        get() {
          return scrollTopDesc.get!.call(this)
        },
        set(val: number) {
          if (metrics.phase === 'dragging') metrics.scrollTopWritesDuringDrag += 1
          else if (metrics.phase === 'after') metrics.scrollTopWritesAfterDrag += 1
          scrollTopDesc.set!.call(this, val)
        },
      })
    })

    // Drag the right sidebar separator to change transcript width while data-panel-resizing="true".
    const rightHandle = page.getByRole('separator').nth(1)
    const box = await rightHandle.boundingBox()
    expect(box).not.toBeNull()

    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await page.mouse.down()
    await expect(page.locator('[data-panel-resizing="true"]')).toHaveCount(1)

    await page.evaluate(() => {
      const m = (window as unknown as Record<string, { phase: string }>).__TRANSCRIPT_RESIZE_METRICS__
      m.phase = 'dragging'
    })

    // Drag across several widths so text wraps and ResizeObserver fires repeatedly.
    for (const deltaX of [-40, -80, -120, -60, -100]) {
      await page.mouse.move(box!.x + box!.width / 2 + deltaX, box!.y + box!.height / 2)
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    }

    const duringMetrics = await page.evaluate(() => {
      const m = (window as unknown as Record<string, {
        scrollHeightReadsDuringDrag: number
        scrollTopWritesDuringDrag: number
        phase: string
      }>).__TRANSCRIPT_RESIZE_METRICS__
      const snapshot = {
        scrollHeightReadsDuringDrag: m.scrollHeightReadsDuringDrag,
        scrollTopWritesDuringDrag: m.scrollTopWritesDuringDrag,
      }
      m.phase = 'after'
      return snapshot
    })

    expect(duringMetrics.scrollTopWritesDuringDrag).toBe(0)
    expect(duringMetrics.scrollHeightReadsDuringDrag).toBe(0)

    // End drag and verify reconciliation runs once and pins back to the bottom.
    await page.mouse.up()
    await expect(page.locator('[data-panel-resizing="true"]')).toHaveCount(0)
    await expect.poll(async () => page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="agent-transcript"] [data-radix-scroll-area-viewport]')
      if (!vp) return 999
      return Math.abs((vp.scrollHeight - vp.clientHeight) - vp.scrollTop)
    })).toBeLessThanOrEqual(4)

    const afterMetrics = await page.evaluate(() => {
      const m = (window as unknown as Record<string, { scrollTopWritesAfterDrag: number }>).__TRANSCRIPT_RESIZE_METRICS__
      return m.scrollTopWritesAfterDrag
    })
    expect(afterMetrics).toBeGreaterThanOrEqual(1)
  })

  test('avoids transition-all on message bubbles and applies content-visibility containment', async ({ page }) => {
    await installTranscriptDesktopMock(page, 20)
    await selectWriterAgent(page)
    await openSeededConversation(page, 'Long Transcript Session')

    const bubbleReport = await page.evaluate(() => {
      const transcript = document.querySelector<HTMLElement>('[data-testid="agent-transcript"]')
      if (!transcript) throw new Error('Missing agent-transcript')
      const transitionAllCount = transcript.querySelectorAll('.transition-all').length
      const rows = Array.from(transcript.querySelectorAll<HTMLElement>('.group.flex.flex-col'))
      const cards = rows
        .map((row) => row.firstElementChild as HTMLElement | null)
        .filter((el): el is HTMLElement => el !== null)
      const transitionColorsCount = cards.filter((card) => card.classList.contains('transition-colors')).length
      const contentVisibilityAutoCount = rows.filter(
        (row) => getComputedStyle(row).contentVisibility === 'auto',
      ).length
      const intrinsicSizedCount = rows.filter(
        (row) => getComputedStyle(row).containIntrinsicBlockSize.includes('88px')
          || row.style.containIntrinsicSize.includes('88px'),
      ).length
      return {
        rowCount: rows.length,
        transitionAllCount,
        transitionColorsCount,
        contentVisibilityAutoCount,
        intrinsicSizedCount,
      }
    })

    expect(bubbleReport.rowCount).toBe(20)
    expect(bubbleReport.transitionAllCount).toBe(0)
    expect(bubbleReport.transitionColorsCount).toBe(20)
    expect(bubbleReport.contentVisibilityAutoCount).toBe(20)
    expect(bubbleReport.intrinsicSizedCount).toBe(20)
  })
})
