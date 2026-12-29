import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { installWordAlignmentPolicy } from '../src/lightweight-office/word-alignment-policy'

type AlignmentKey = 'left' | 'center' | 'right' | 'justify'

const ALIGNMENT_ITEMS: ReadonlyArray<{ key: AlignmentKey; ariaLabel: string }> = [
  { key: 'left', ariaLabel: 'Align Left' },
  { key: 'center', ariaLabel: 'Align Center' },
  { key: 'right', ariaLabel: 'Align Right' },
  { key: 'justify', ariaLabel: 'Justify' },
]

function createHarness(initialAlignment: AlignmentKey = 'left') {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  const { window } = dom
  const { document } = window

  let rafNextId = 1
  const rafQueue = new Map<number, (time: number) => void>()

  const requestAnimationFrame = (cb: (time: number) => void): number => {
    const id = rafNextId++
    rafQueue.set(id, cb)
    return id
  }

  const cancelAnimationFrame = (id: number): void => {
    rafQueue.delete(id)
  }

  const flushRaf = () => {
    const callbacks = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of callbacks) cb(16)
  }

  Object.assign(globalThis, {
    window,
    document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    KeyboardEvent: window.KeyboardEvent,
    MouseEvent: window.MouseEvent,
    MutationObserver: window.MutationObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
  })
  Object.assign(window, {
    requestAnimationFrame,
    cancelAnimationFrame,
  })

  let activeAlignment: AlignmentKey = initialAlignment
  let selectedByKeyboard: AlignmentKey | null = null
  let blurCalls = 0

  const container = document.createElement('div')
  container.className = 'alignment-buttons'

  const buttons: HTMLElement[] = ALIGNMENT_ITEMS.map((item) => {
    const btn = document.createElement('div')
    btn.className = 'sd-button-icon'
    btn.setAttribute('data-item', 'btn-textAlign-option')
    btn.setAttribute('role', 'menuitem')
    btn.setAttribute('aria-label', item.ariaLabel)

    const origBlur = btn.blur.bind(btn)
    btn.blur = () => {
      blurCalls += 1
      origBlur()
    }

    container.appendChild(btn)
    return btn
  })

  // Mirror SuperDoc AlignmentButtons keydown handling (src-CcBJnYZd.es.js:L51548-L51568).
  buttons.forEach((btn, index) => {
    btn.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'ArrowRight') {
        const nextButton = buttons[index + 1]
        if (nextButton) {
          nextButton.setAttribute('tabindex', '0')
          nextButton.focus()
        }
      } else if (event.key === 'ArrowLeft') {
        const previousButton = buttons[index - 1]
        if (previousButton) {
          previousButton.setAttribute('tabindex', '0')
          previousButton.focus()
        }
      } else if (event.key === 'Enter') {
        selectedByKeyboard = ALIGNMENT_ITEMS[index].key
        activeAlignment = ALIGNMENT_ITEMS[index].key
      }
    })
  })

  document.body.appendChild(container)

  // Mirror SuperDoc onMounted: focus the first alignment button on mount.
  buttons[0].setAttribute('tabindex', '0')
  buttons[0].focus()

  const mockEditor = {
    isActive: (query: string | { textAlign: string }) => {
      if (typeof query === 'object' && query !== null && 'textAlign' in query) {
        return query.textAlign === activeAlignment
      }
      return false
    },
  }

  const dispose = installWordAlignmentPolicy({
    getEditor: () => mockEditor as never,
  })

  const dispatchKeyOnActive = (key: string) => {
    const target = document.activeElement
    if (!target) return
    target.dispatchEvent(new window.KeyboardEvent('keydown', {
      key,
      code: key,
      bubbles: true,
      cancelable: true,
      view: window,
    }))
  }

  return {
    dom,
    document,
    container,
    buttons,
    getBlurCalls: () => blurCalls,
    getSelectedByKeyboard: () => selectedByKeyboard,
    resetSelectedByKeyboard: () => {
      selectedByKeyboard = null
    },
    getPendingRafCount: () => rafQueue.size,
    flushRaf,
    dispatchKeyOnActive,
    dispose,
    cleanup: () => {
      dispose()
      window.close()
    },
  }
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function runTests() {
  // 1. Mount focus retention: Align Left keeps focus after initial scan and handles ArrowRight, ArrowLeft, and Enter.
  {
    const h = createHarness('left')
    try {
      const [alignLeft, alignCenter, alignRight] = h.buttons

      assert.equal(h.getBlurCalls(), 0, 'initial alignment scan must not call blur() on focused button')
      assert.equal(
        h.document.activeElement === alignLeft,
        true,
        `Align Left must retain focus after initial scan (got ${h.document.activeElement?.tagName})`,
      )
      assert.equal(alignLeft.classList.contains('sd-selected'), true)
      assert.equal(alignLeft.getAttribute('data-active'), 'true')
      assert.equal(alignLeft.getAttribute('aria-selected'), 'true')

      h.dispatchKeyOnActive('ArrowRight')
      assert.equal(h.document.activeElement === alignCenter, true, 'ArrowRight must move focus to Align Center')

      h.dispatchKeyOnActive('ArrowRight')
      assert.equal(h.document.activeElement === alignRight, true, 'second ArrowRight must move focus to Align Right')

      h.dispatchKeyOnActive('ArrowLeft')
      assert.equal(h.document.activeElement === alignCenter, true, 'ArrowLeft must move focus back to Align Center')

      h.dispatchKeyOnActive('Enter')
      assert.equal(h.getSelectedByKeyboard(), 'center', 'Enter on focused Align Center must select center')
      assert.equal(h.getBlurCalls(), 0, 'keyboard navigation must not trigger blur() from alignment policy')
    } finally {
      h.cleanup()
    }
  }

  // 2. Mutation focus retention: Align Center keeps focus after an unrelated document.body mutation and handles Enter.
  {
    const h = createHarness('left')
    try {
      const [, alignCenter] = h.buttons

      h.dispatchKeyOnActive('ArrowRight')
      assert.equal(h.document.activeElement === alignCenter, true, 'focus must move to Align Center before mutation')

      const unrelated = h.document.createElement('div')
      unrelated.className = 'unrelated-mutation-node'
      h.document.body.appendChild(unrelated)

      await flushMicrotasks()
      assert.equal(h.getPendingRafCount(), 1, 'unrelated DOM mutation must schedule an observer scan')
      h.flushRaf()

      assert.equal(h.getBlurCalls(), 0, 'mutation-triggered alignment scan must not blur focused button')
      assert.equal(
        h.document.activeElement === alignCenter,
        true,
        `Align Center must retain focus after unrelated DOM mutation (got ${h.document.activeElement?.tagName})`,
      )

      h.resetSelectedByKeyboard()
      h.dispatchKeyOnActive('Enter')
      assert.equal(h.getSelectedByKeyboard(), 'center', 'Enter after unrelated DOM mutation must still select center')
    } finally {
      h.cleanup()
    }
  }

  // 3. Click active-state sync and cleanup on dispose.
  {
    const h = createHarness('left')
    try {
      const [alignLeft, alignCenter, alignRight] = h.buttons

      alignRight.dispatchEvent(new h.dom.window.MouseEvent('click', { bubbles: true }))
      assert.equal(alignRight.classList.contains('sd-selected'), true)
      assert.equal(alignRight.getAttribute('data-active'), 'true')
      assert.equal(alignRight.getAttribute('aria-selected'), 'true')
      assert.equal(alignLeft.classList.contains('sd-selected'), false)
      assert.equal(alignLeft.getAttribute('data-active'), null)
      assert.equal(alignLeft.getAttribute('aria-selected'), null)

      h.dispose()

      for (const btn of h.buttons) {
        assert.equal(btn.classList.contains('sd-selected'), false, 'dispose must remove sd-selected')
        assert.equal(btn.getAttribute('data-active'), null, 'dispose must remove data-active')
        assert.equal(btn.getAttribute('aria-selected'), null, 'dispose must remove aria-selected')
        assert.equal(btn.dataset.wordAlignBound, undefined, 'dispose must remove wordAlignBound dataset flag')
      }

      // Clicking after dispose must not re-apply active state via removed listeners.
      alignCenter.dispatchEvent(new h.dom.window.MouseEvent('click', { bubbles: true }))
      assert.equal(alignCenter.classList.contains('sd-selected'), false, 'click after dispose must not re-select')
      assert.equal(alignCenter.getAttribute('data-active'), null)
      assert.equal(alignCenter.getAttribute('aria-selected'), null)
    } finally {
      h.cleanup()
    }
  }
}

void runTests()
  .then(() => {
    console.log('PASS word alignment policy focus retention and cleanup')
  })
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
