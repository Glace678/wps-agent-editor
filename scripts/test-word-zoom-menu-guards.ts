import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act, createElement, useRef, useState, type ComponentType, type RefObject } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// Set up JSDOM globals before dynamically importing WordViewStatusBar.tsx
// because DOMPurify reads window/document at module initialization time.
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
  url: 'http://localhost/',
})

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

let nextRafId = 1
const pendingRaf = new Map<number, FrameRequestCallback>()
const stubRaf = (cb: FrameRequestCallback): number => {
  const id = nextRafId++
  pendingRaf.set(id, cb)
  return id
}
const stubCancelRaf = (id: number): void => {
  pendingRaf.delete(id)
}
const flushRaf = (): void => {
  const batch = [...pendingRaf.entries()]
  pendingRaf.clear()
  for (const [, cb] of batch) cb(16)
}

const globals: Record<string, unknown> = {
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  Node: dom.window.Node,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  HTMLSelectElement: dom.window.HTMLSelectElement,
  Event: dom.window.Event,
  FocusEvent: dom.window.FocusEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  MouseEvent: dom.window.MouseEvent,
  PointerEvent: dom.window.MouseEvent,
  CustomEvent: dom.window.CustomEvent,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: StubResizeObserver,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: stubRaf,
  cancelAnimationFrame: stubCancelRaf,
  IS_REACT_ACT_ENVIRONMENT: true,
}

for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
}
dom.window.requestAnimationFrame = stubRaf
dom.window.cancelAnimationFrame = stubCancelRaf
;(dom.window.HTMLElement.prototype as unknown as Record<string, unknown>).attachEvent = () => {}
;(dom.window.HTMLElement.prototype as unknown as Record<string, unknown>).detachEvent = () => {}

interface LoadedModules {
  WordViewStatusBar: typeof import('../src/lightweight-office/components/WordViewStatusBar').WordViewStatusBar
  DocumentZoom: typeof import('../src/components/layout/modules/DocumentZoom').DocumentZoom
  useModalDialog: typeof import('../src/lib/use-modal-dialog').useModalDialog
}

let loadedModules: LoadedModules | null = null

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON() {
      return this
    },
  } as DOMRect
}

function dispatchKeyDown(target: EventTarget, init: KeyboardEventInit) {
  const event = new dom.window.KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  })
  let stopped = false
  const originalStop = event.stopPropagation.bind(event)
  event.stopPropagation = () => {
    stopped = true
    originalStop()
  }
  target.dispatchEvent(event)
  return { event, defaultPrevented: event.defaultPrevented, stopped }
}

function createEditorRootFixture(): {
  editorRoot: HTMLDivElement
  proseMirror: HTMLDivElement
  findInput: HTMLInputElement
} {
  const editorRoot = document.createElement('div')
  editorRoot.className = 'word-editor-root'

  const viewport = document.createElement('div')
  viewport.className = 'super-editor-container contained'
  Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 900 })
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 700 })
  viewport.getBoundingClientRect = () => makeRect(0, 0, 900, 700)

  const page = document.createElement('div')
  page.className = 'superdoc-page'
  Object.defineProperty(page, 'offsetWidth', { configurable: true, value: 794 })
  Object.defineProperty(page, 'offsetHeight', { configurable: true, value: 1123 })
  page.getBoundingClientRect = () => makeRect(50, 20, 794, 1123)

  const line = document.createElement('div')
  line.className = 'superdoc-line'
  line.getBoundingClientRect = () => makeRect(120, 100, 560, 20)
  page.appendChild(line)

  const proseMirror = document.createElement('div')
  proseMirror.className = 'ProseMirror'
  proseMirror.setAttribute('contenteditable', 'true')
  proseMirror.tabIndex = 0
  page.appendChild(proseMirror)

  const findReplace = document.createElement('div')
  findReplace.className = 'sd-find-replace'
  const findInput = document.createElement('input')
  findInput.type = 'text'
  findInput.className = 'sd-find-replace__input'
  findReplace.appendChild(findInput)

  viewport.appendChild(page)
  editorRoot.appendChild(viewport)
  editorRoot.appendChild(findReplace)
  return { editorRoot, proseMirror, findInput }
}

interface HarnessControls {
  setModalOpen: (open: boolean) => void
  getModalCloseCount: () => number
  isModalOpen: () => boolean
}

async function mountStatusBar(
  editorRoot: HTMLElement,
): Promise<{ root: Root; controls: HarnessControls; cleanup: () => Promise<void> }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  document.body.appendChild(editorRoot)

  let setModalOpenFn: ((open: boolean) => void) | null = null
  let modalOpenState = false
  let modalCloseCount = 0

  const { WordViewStatusBar, DocumentZoom, useModalDialog } = loadedModules!
  const ModalStub: ComponentType<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
    const dialogRef = useModalDialog<HTMLDivElement>({
      open,
      onClose,
      initialFocus: 'first',
    })
    if (!open) return null
    return createElement(
      'div',
      {
        ref: dialogRef,
        role: 'dialog',
        'aria-modal': 'true',
        'data-testid': 'test-top-modal',
        tabIndex: -1,
      },
      createElement('input', { type: 'text', 'data-testid': 'test-modal-input' }),
      createElement('button', { type: 'button', 'data-testid': 'test-modal-close', onClick: onClose }, 'Close'),
    )
  }

  function Harness() {
    const editorRootRef = useRef<HTMLElement>(editorRoot) as RefObject<HTMLElement>
    const [modalOpen, setModalOpen] = useState(false)
    setModalOpenFn = setModalOpen
    modalOpenState = modalOpen
    return createElement(
      DocumentZoom,
      null,
      createElement(WordViewStatusBar, {
        editorRootRef,
        eyeCare: false,
        onEyeCareChange: () => {},
        viewMode: 'page',
        onViewModeChange: () => {},
      }),
      createElement(ModalStub, {
        open: modalOpen,
        onClose: () => {
          modalCloseCount += 1
          setModalOpen(false)
        },
      }),
    )
  }

  const root = createRoot(host)
  await act(async () => {
    root.render(createElement(Harness))
  })

  return {
    root,
    controls: {
      setModalOpen: (open: boolean) => {
        setModalOpenFn?.(open)
      },
      getModalCloseCount: () => modalCloseCount,
      isModalOpen: () => modalOpenState,
    },
    cleanup: async () => {
      pendingRaf.clear()
      await act(async () => {
        root.unmount()
      })
      host.remove()
      editorRoot.remove()
    },
  }
}

async function runTests(): Promise<void> {
  // 1. Focus moving to .sd-find-replace input closes zoom popup via focusin,
  //    and p/t/w/e are neither intercepted nor allowed to steal focus to customInputRef.
  {
    const { editorRoot, findInput } = createEditorRootFixture()
    const { cleanup } = await mountStatusBar(editorRoot)
    try {
      const trigger = document.querySelector<HTMLButtonElement>('[data-testid="word-zoom-trigger"]')!
      assert.ok(trigger, 'word-zoom-trigger must render')

      // Open zoom menu and focus trigger (inside menuRef/triggerRef whitelist).
      await act(async () => {
        trigger.focus()
        trigger.click()
      })
      assert.ok(
        document.querySelector('[data-testid="word-zoom-popup"]'),
        'zoom popup must stay open when triggerRef has focus',
      )

      // Move focus to .sd-find-replace input (simulates Ctrl+F focusing find box).
      await act(async () => {
        findInput.focus()
      })
      assert.equal(
        document.querySelector('[data-testid="word-zoom-popup"]'),
        null,
        'focusin on .sd-find-replace input must close zoom popup',
      )
      assert.equal(document.activeElement, findInput)

      // Re-open popup and dispatch p/t/w/e directly on .sd-find-replace input
      // (without firing focusin first) to verify the capture-phase keydown guards.
      await act(async () => {
        trigger.focus()
        trigger.click()
      })
      assert.ok(document.querySelector('[data-testid="word-zoom-popup"]'))

      for (const key of ['p', 't', 'w', 'e']) {
        const res = dispatchKeyDown(findInput, { key })
        assert.equal(
          res.defaultPrevented,
          false,
          `pressing "${key}" on .sd-find-replace input must not be prevented`,
        )
        assert.equal(
          res.stopped,
          false,
          `pressing "${key}" on .sd-find-replace input must not stop propagation`,
        )
      }
      assert.notEqual(
        document.activeElement,
        document.querySelector('[data-testid="word-zoom-custom-input"]'),
        'pressing "e" on .sd-find-replace input must not steal focus to custom zoom input',
      )

      // Also verify Escape on .sd-find-replace input is not hijacked.
      const escRes = dispatchKeyDown(findInput, { key: 'Escape' })
      assert.equal(escRes.defaultPrevented, false, 'Escape on .sd-find-replace input must not be prevented')
      assert.equal(escRes.stopped, false, 'Escape on .sd-find-replace input must not be stopped')
    } finally {
      await cleanup()
    }
  }

  // 2. When zoom popup is open and a useModalDialog modal is mounted on top,
  //    Escape must close the top-most modal instead of being intercepted in capture phase.
  {
    const { editorRoot } = createEditorRootFixture()
    const { controls, cleanup } = await mountStatusBar(editorRoot)
    try {
      const trigger = document.querySelector<HTMLButtonElement>('[data-testid="word-zoom-trigger"]')!
      await act(async () => {
        trigger.focus()
        trigger.click()
      })
      assert.ok(document.querySelector('[data-testid="word-zoom-popup"]'))

      // Mount a modal dialog on top (without triggering focusin outside first by
      // keeping popup open if a synthetic modal mounts, then verify both cases).
      await act(async () => {
        controls.setModalOpen(true)
      })
      assert.equal(controls.isModalOpen(), true, 'top modal must be open')

      // Even if zoom popup is reopened while modal is mounted (worst-case coexistence):
      await act(async () => {
        trigger.click()
      })
      const modalInput = document.querySelector<HTMLInputElement>('[data-testid="test-modal-input"]')!
      assert.ok(modalInput, 'modal input must exist')

      await act(async () => {
        dispatchKeyDown(modalInput, { key: 'Escape' })
      })
      assert.equal(controls.getModalCloseCount(), 1, 'Escape must reach useModalDialog and close top-most modal')
      assert.equal(controls.isModalOpen(), false, 'top-most modal must be closed after Escape')
    } finally {
      await cleanup()
    }
  }

  // 3. Inside zoom popup: p/t/w/e work on trigger and radio options; e focuses
  //    customInputRef without closing; customInputRef still allows typing/IME;
  //    Escape closes popup and restores focus to .ProseMirror.
  {
    const { editorRoot, proseMirror } = createEditorRootFixture()
    const { cleanup } = await mountStatusBar(editorRoot)
    try {
      const trigger = document.querySelector<HTMLButtonElement>('[data-testid="word-zoom-trigger"]')!
      await act(async () => {
        trigger.focus()
        trigger.click()
      })
      assert.ok(document.querySelector('[data-testid="word-zoom-popup"]'))

      // Press 'p' while focused on trigger -> page-width selected
      await act(async () => {
        const res = dispatchKeyDown(trigger, { key: 'p' })
        assert.equal(res.defaultPrevented, true, 'p on trigger should be handled')
      })
      const pageWidthRadio = document.querySelector<HTMLInputElement>('[data-testid="word-zoom-option-page-width"]')!
      assert.equal(pageWidthRadio.checked, true, 'p must select page-width option')

      // Focus radio option inside popup -> popup stays open, 't' and 'w' still work
      await act(async () => {
        pageWidthRadio.focus()
      })
      assert.ok(
        document.querySelector('[data-testid="word-zoom-popup"]'),
        'focusing radio option inside popup must keep popup open',
      )

      await act(async () => {
        const res = dispatchKeyDown(pageWidthRadio, { key: 't' })
        assert.equal(res.defaultPrevented, true, 't on radio option should be handled')
      })
      assert.equal(
        document.querySelector<HTMLInputElement>('[data-testid="word-zoom-option-text-width"]')!.checked,
        true,
        't must select text-width option',
      )

      await act(async () => {
        const res = dispatchKeyDown(pageWidthRadio, { key: 'w' })
        assert.equal(res.defaultPrevented, true, 'w on radio option should be handled')
      })
      assert.equal(
        document.querySelector<HTMLInputElement>('[data-testid="word-zoom-option-whole-page"]')!.checked,
        true,
        'w must select whole-page option',
      )

      // Press 'e' -> focuses customInputRef without closing popup
      const customInput = document.querySelector<HTMLInputElement>('[data-testid="word-zoom-custom-input"]')!
      await act(async () => {
        const res = dispatchKeyDown(pageWidthRadio, { key: 'e' })
        assert.equal(res.defaultPrevented, true, 'e on radio option should focus custom input')
      })
      assert.ok(
        document.querySelector('[data-testid="word-zoom-popup"]'),
        'focusing customInputRef via e must keep popup open',
      )
      assert.equal(document.activeElement, customInput, 'e must focus customInputRef')

      // Inside customInputRef (type="number"), p/t/w/e must NOT be intercepted
      for (const key of ['p', 't', 'w', 'e']) {
        const res = dispatchKeyDown(customInput, { key })
        assert.equal(
          res.defaultPrevented,
          false,
          `pressing "${key}" inside custom number input must not be prevented`,
        )
      }

      // Escape inside popup closes it and restores focus to .ProseMirror
      await act(async () => {
        const res = dispatchKeyDown(customInput, { key: 'Escape' })
        assert.equal(res.defaultPrevented, true, 'Escape inside popup must be handled')
        assert.equal(res.stopped, true, 'Escape inside popup must stop propagation')
      })
      assert.equal(
        document.querySelector('[data-testid="word-zoom-popup"]'),
        null,
        'Escape inside popup must close popup',
      )
      flushRaf()
      assert.equal(
        document.activeElement,
        proseMirror,
        'Escape from zoom popup in page mode must restore focus to .ProseMirror',
      )
    } finally {
      await cleanup()
    }
  }

  // 4. Tabbing out to another control in the status bar (outside menuRef) closes popup via focusin.
  {
    const { editorRoot } = createEditorRootFixture()
    const { cleanup } = await mountStatusBar(editorRoot)
    try {
      const trigger = document.querySelector<HTMLButtonElement>('[data-testid="word-zoom-trigger"]')!
      const zoomOutBtn = document.querySelector<HTMLButtonElement>('[data-testid="word-zoom-out"]')!
      await act(async () => {
        trigger.focus()
        trigger.click()
      })
      assert.ok(document.querySelector('[data-testid="word-zoom-popup"]'))

      await act(async () => {
        zoomOutBtn.focus()
      })
      assert.equal(
        document.querySelector('[data-testid="word-zoom-popup"]'),
        null,
        'focusin on external status bar button must close zoom popup',
      )
    } finally {
      await cleanup()
    }
  }

  console.log('PASS WordViewStatusBar zoom menu focusin & modal/scope capture guards')
}

async function main(): Promise<void> {
  const [wordBarMod, zoomMod, modalMod] = await Promise.all([
    import('../src/lightweight-office/components/WordViewStatusBar'),
    import('../src/components/layout/modules/DocumentZoom'),
    import('../src/lib/use-modal-dialog'),
  ])
  loadedModules = {
    WordViewStatusBar: wordBarMod.WordViewStatusBar,
    DocumentZoom: zoomMod.DocumentZoom,
    useModalDialog: modalMod.useModalDialog,
  }
  try {
    await runTests()
  } finally {
    dom.window.close()
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
