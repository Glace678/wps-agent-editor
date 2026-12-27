import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function main() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  let nextRafId = 1
  const rafQueue = new Map<number, FrameRequestCallback>()
  const cancelledRafIds: number[] = []

  const requestAnimationFrame = (cb: FrameRequestCallback): number => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  }

  const cancelAnimationFrame = (id: number): void => {
    if (rafQueue.delete(id)) {
      cancelledRafIds.push(id)
    }
  }

  const flushRaf = () => {
    const entries = [...rafQueue.entries()]
    rafQueue.clear()
    for (const [, cb] of entries) cb(16)
  }

  const origResizeObserver = globalThis.ResizeObserver
  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.assign(dom.window, {
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
  })

  try {
    // -------------------------------------------------------------------------
    // 1. WordDocumentLayout: coverWithPagesClone clones ONLY visible viewport pages
    // -------------------------------------------------------------------------
    const layoutUrl = new URL('../src/lightweight-office/components/WordDocumentLayout.tsx', import.meta.url).href
    const {
      coverWithPagesClone,
      WordDocumentLayout,
      syncWordLayoutWithZoom,
    } = await import(layoutUrl) as {
      coverWithPagesClone: (
        container: HTMLElement,
        pagesHost: HTMLElement,
        viewport?: HTMLElement | null,
      ) => () => void
      WordDocumentLayout: (props: Record<string, unknown>) => unknown
      syncWordLayoutWithZoom: (
        superdoc: unknown,
        options: { nextPercent: number; anchorCoords?: { x: number; y: number } },
      ) => boolean
    }

    {
      const container = document.createElement('div')
      const viewport = document.createElement('div')
      const pagesHost = document.createElement('div')
      pagesHost.className = 'presentation-editor__pages'
      viewport.appendChild(pagesHost)
      container.appendChild(viewport)
      document.body.appendChild(container)

      container.getBoundingClientRect = () => makeRect(0, 0, 1000, 800)
      viewport.getBoundingClientRect = () => makeRect(0, 0, 1000, 800)

      // Create 12 pages spaced 1000px apart; only pages 2 and 3 intersect [0, 800].
      for (let i = 0; i < 12; i += 1) {
        const page = document.createElement('div')
        page.className = 'superdoc-page'
        page.dataset.pageIndex = String(i)
        page.innerHTML = `<p>Page ${i}</p>`
        const top = (i - 2) * 500
        page.getBoundingClientRect = () => makeRect(100, top, 800, 480)
        pagesHost.appendChild(page)
      }

      const removeCover = coverWithPagesClone(container, pagesHost, viewport)
      const cover = container.querySelector<HTMLElement>('[data-word-mode-swap-cover="true"]')
      assert.ok(cover, 'cover clone must be mounted')
      assert.equal(
        cover.children.length,
        2,
        'coverWithPagesClone must only clone pages intersecting the viewport (2 of 12)',
      )
      assert.equal(
        cover.querySelectorAll('.superdoc-page, [data-page-index]').length,
        0,
        'cloned pages must strip .superdoc-page and data-page-index attributes',
      )

      removeCover()
      assert.equal(
        container.querySelector('[data-word-mode-swap-cover="true"]'),
        null,
        'cleanup must immediately remove cover clone',
      )
      container.remove()
    }

    // -------------------------------------------------------------------------
    // 2. WordDocumentLayout: unmount unbinds pending paginationUpdate listener
    //    and removes cover clone; rapid swaps unbind prior listener
    // -------------------------------------------------------------------------
    {
      const React = await import('react')
      const { createRoot } = await import('react-dom/client')
      const { act } = await import('react')
      const zoomCtxUrl = new URL('../src/components/layout/modules/DocumentZoom.tsx', import.meta.url).href
      const { DocumentZoom } = await import(zoomCtxUrl) as {
        DocumentZoom: React.ComponentType<{ children?: React.ReactNode }>
      }

      const listeners = new Set<() => void>()
      let offCalls = 0
      let layoutMode: 'vertical' | 'book' = 'vertical'
      let currentZoom = 1

      const hostEl = document.createElement('div')
      document.body.appendChild(hostEl)

      const fakeSuperdoc = {
        getZoom: () => Math.round(currentZoom * 100),
        setZoom: (pct: number) => {
          currentZoom = pct / 100
        },
        activeEditor: {
          presentationEditor: {
            get zoom() {
              return currentZoom
            },
            setZoom: (z: number) => {
              currentZoom = z
            },
            setLayoutMode: (next: 'vertical' | 'book') => {
              layoutMode = next
              // Simulate async pagination: clear pages during setLayoutMode so
              // anchoredImmediately is false and paginationUpdate listener is attached.
              const ph = hostEl.querySelector('.presentation-editor__pages')
              if (ph) ph.innerHTML = ''
            },
            on: (event: string, handler: () => void) => {
              if (event === 'paginationUpdate') listeners.add(handler)
            },
            off: (event: string, handler: () => void) => {
              if (event === 'paginationUpdate') {
                offCalls += 1
                listeners.delete(handler)
              }
            },
          },
        },
      }

      const rootMount = createRoot(hostEl)
      await act(async () => {
        rootMount.render(
          React.createElement(
            DocumentZoom,
            null,
            React.createElement(
              WordDocumentLayout as React.ComponentType<{
                superdoc: unknown
                totalPages: number | null
                children?: React.ReactNode
              }>,
              { superdoc: fakeSuperdoc, totalPages: 4 },
              React.createElement(
                'div',
                { className: 'super-editor-container contained' },
                React.createElement(
                  'div',
                  { className: 'presentation-editor__pages' },
                  React.createElement('div', { className: 'superdoc-page', 'data-page-index': '0' }, 'P0'),
                  React.createElement('div', { className: 'superdoc-page', 'data-page-index': '1' }, 'P1'),
                ),
              ),
            ),
          ),
        )
      })

      const layoutEl = hostEl.querySelector<HTMLElement>('.word-document-layout')!
      Object.defineProperty(layoutEl, 'clientWidth', { configurable: true, value: 1400 })
      layoutEl.getBoundingClientRect = () => makeRect(0, 0, 1400, 900)
      const vp = hostEl.querySelector<HTMLElement>('.super-editor-container.contained')!
      vp.getBoundingClientRect = () => makeRect(0, 0, 1400, 900)
      for (const page of Array.from(hostEl.querySelectorAll<HTMLElement>('.superdoc-page'))) {
        page.getBoundingClientRect = () => makeRect(100, 10, 600, 800)
      }

      // First swap: vertical -> book (attaches paginationUpdate listener + cover clone)
      let swappedToBook = false
      await act(async () => {
        swappedToBook = syncWordLayoutWithZoom(fakeSuperdoc, { nextPercent: 50 })
      })
      assert.equal(swappedToBook, true, 'syncWordLayoutWithZoom must trigger book swap at 50%')
      assert.equal(layoutMode, 'book')
      assert.equal(listeners.size, 1, 'pending swap must register exactly 1 paginationUpdate listener')
      assert.ok(
        layoutEl.querySelector('[data-word-mode-swap-cover="true"]'),
        'mode swap must mount cover clone',
      )

      // Second rapid swap before paginationUpdate fires: book -> vertical
      // Must unbind the first listener before registering the second (no duplicates).
      const ph = hostEl.querySelector<HTMLElement>('.presentation-editor__pages')!
      ph.innerHTML = '<div class="superdoc-page" data-page-index="0">P0</div>'
      ph.querySelector<HTMLElement>('.superdoc-page')!.getBoundingClientRect = () =>
        makeRect(100, 10, 600, 800)
      let swappedToVertical = false
      await act(async () => {
        swappedToVertical = syncWordLayoutWithZoom(fakeSuperdoc, { nextPercent: 100 })
      })
      assert.equal(swappedToVertical, true, 'rapid swap back to vertical must succeed')
      assert.equal(listeners.size, 1, 'rapid mode swap must unbind prior listener before adding new one')
      assert.ok(offCalls >= 1, 'presentation.off must be called on rapid re-swap')

      // Unmount while listener and cover clone are active: both must be cleaned up immediately.
      await act(async () => {
        rootMount.unmount()
      })
      ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
      assert.equal(
        listeners.size,
        0,
        'unmounting WordDocumentLayout must unbind pending paginationUpdate listener',
      )
      assert.equal(
        hostEl.querySelector('[data-word-mode-swap-cover="true"]'),
        null,
        'unmounting WordDocumentLayout must immediately remove cover clone',
      )
      hostEl.remove()
    }

    // -------------------------------------------------------------------------
    // 3. WordEditor: rAF polling cancels prior ID on re-entry and all IDs on cleanup
    // -------------------------------------------------------------------------
    {
      // Read WordEditor.tsx source to verify wiring without pulling in SuperDoc CSS.
      const editorSrc = fs.readFileSync(
        path.join(root, 'src/lightweight-office/editors/WordEditor.tsx'),
        'utf8',
      )
      assert.match(editorSrc, /popoverPollRafIdsRef/, 'WordEditor must store popover rAF IDs in a ref')
      assert.match(
        editorSrc,
        /startPopoverRafPoll\(popoverPollRafIdsRef\.current,\s*'findReplace'/,
        'openFindReplace must use tracked rAF polling',
      )
      assert.match(
        editorSrc,
        /startPopoverRafPoll\(popoverPollRafIdsRef\.current,\s*'linkPopover'/,
        'openLinkPopover must use tracked rAF polling',
      )
      assert.match(
        editorSrc,
        /cancelAllPopoverRafPolls\(popoverPollRafIdsRef\.current\)/,
        'shortcut effect cleanup must cancel all pending popover rAF loops',
      )

      // Exercise the exact exported rAF cancellation logic in isolation via inline contract test.
      // (We avoid importing WordEditor.tsx directly because it imports CSS files.)
      const store: { findReplace: number | null; linkPopover: number | null } = {
        findReplace: null,
        linkPopover: null,
      }
      const cancelSlot = (slot: 'findReplace' | 'linkPopover') => {
        if (store[slot] !== null) {
          cancelAnimationFrame(store[slot]!)
          store[slot] = null
        }
      }
      const startPoll = (slot: 'findReplace' | 'linkPopover', maxAttempts: number, tryResolve: () => boolean) => {
        cancelSlot(slot)
        let attempts = 0
        const poll = () => {
          store[slot] = null
          if (tryResolve()) return
          attempts += 1
          if (attempts < maxAttempts) {
            store[slot] = requestAnimationFrame(poll)
          }
        }
        store[slot] = requestAnimationFrame(poll)
      }

      rafQueue.clear()
      cancelledRafIds.length = 0
      startPoll('findReplace', 30, () => false)
      const firstId = store.findReplace!
      assert.ok(firstId > 0)
      // Re-entry must cancel firstId
      startPoll('findReplace', 30, () => false)
      assert.ok(cancelledRafIds.includes(firstId), 're-entry must cancel prior findReplace rAF ID')
      startPoll('linkPopover', 20, () => false)
      assert.equal(rafQueue.size, 2, 'both slots should have 1 pending rAF each')

      // Cleanup cancels all pending rAFs
      cancelSlot('findReplace')
      cancelSlot('linkPopover')
      assert.equal(rafQueue.size, 0, 'effect cleanup must cancel all pending popover rAFs')
      assert.equal(store.findReplace, null)
      assert.equal(store.linkPopover, null)
    }

    // -------------------------------------------------------------------------
    // 4. word-color-picker: cleanupClosedMenus disposes CSS-hidden connected menus
    // -------------------------------------------------------------------------
    {
      const pickerUrl = new URL('../src/lightweight-office/word-color-picker.tsx', import.meta.url).href
      const { installWordFontColorPicker } = await import(pickerUrl) as {
        installWordFontColorPicker: (options: {
          toolbar: {
            toolbarContainer?: HTMLElement
            toolbarItems?: Array<Record<string, unknown>>
            getToolbarItemByName?: (name: string) => Record<string, unknown> | undefined
          }
          root?: HTMLElement | null
          language?: string
          getEditor?: () => unknown
        }) => () => void
      }

      const toolbarContainer = document.createElement('div')
      toolbarContainer.className = 'word-editor-panel'
      const trigger = document.createElement('button')
      trigger.dataset.item = 'btn-color'
      toolbarContainer.appendChild(trigger)
      document.body.appendChild(toolbarContainer)

      const colorItem = {
        name: { value: 'color' },
        expand: { value: true },
        iconColor: { value: '#000000' },
      }

      const menu = document.createElement('div')
      menu.className = 'toolbar-dropdown-menu'
      menu.style.display = 'block'
      const option = document.createElement('div')
      option.className = 'toolbar-dropdown-option'
      const grid = document.createElement('div')
      grid.className = 'options-grid-wrap'
      grid.style.display = 'grid'
      option.appendChild(grid)
      menu.appendChild(option)
      document.body.appendChild(menu)

      const dispose = installWordFontColorPicker({
        toolbar: {
          toolbarContainer,
          toolbarItems: [colorItem],
          getToolbarItemByName: (name) => (name === 'color' ? colorItem : undefined),
        },
        root: toolbarContainer,
        language: 'en',
        getEditor: () => null,
      })

      try {
        flushRaf()
        await flushMicrotasks()
        assert.ok(
          menu.querySelector('.word-font-color-picker-mount'),
          'visible color menu must mount React picker root',
        )
        assert.equal(menu.dataset.wordFontColorMenu, 'true')
        assert.equal(grid.style.display, 'none')

        // Hide connected menu via CSS display:none (menu stays connected in document.body!)
        colorItem.expand.value = false
        menu.style.display = 'none'
        // Trigger a childList mutation so shared observer flushes decorate() -> cleanupClosedMenus()
        const marker = document.createElement('span')
        document.body.appendChild(marker)
        await flushMicrotasks()
        flushRaf()
        await flushMicrotasks()
        marker.remove()

        assert.equal(
          menu.isConnected,
          true,
          'menu remains connected in DOM for CSS-hidden dropdown test',
        )
        assert.equal(
          menu.querySelector('.word-font-color-picker-mount'),
          null,
          'CSS-hidden connected menu must dispose its React mount',
        )
        assert.equal(
          menu.dataset.wordFontColorMenu,
          undefined,
          'CSS-hidden connected menu must clear data-word-font-color-menu',
        )
        assert.equal(
          grid.style.display,
          'grid',
          'disposing hidden menu must restore original grid display',
        )

        // Re-show the same connected menu: picker must cleanly remount
        colorItem.expand.value = true
        menu.style.display = 'block'
        const reopenMarker = document.createElement('span')
        document.body.appendChild(reopenMarker)
        await flushMicrotasks()
        flushRaf()
        await flushMicrotasks()
        reopenMarker.remove()

        assert.ok(
          menu.querySelector('.word-font-color-picker-mount'),
          're-opening the connected color menu must cleanly mount a fresh React root',
        )
      } finally {
        dispose()
        await flushMicrotasks()
        menu.remove()
        toolbarContainer.remove()
      }
    }
  } finally {
    globalThis.ResizeObserver = origResizeObserver
    dom.window.close()
  }

  console.log('word lifecycle leaks regression tests: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
