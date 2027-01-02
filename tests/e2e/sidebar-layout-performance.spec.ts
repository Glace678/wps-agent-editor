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
        || command === 'graphics_mark_renderer_ready'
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
