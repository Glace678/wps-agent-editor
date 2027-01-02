import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import {
  getActiveAlignment,
  installWordAlignmentPolicy,
  normalizeAlignmentValue,
} from '../src/lightweight-office/word-alignment-policy'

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

  // 4. normalizeAlignmentValue covers standard, OOXML justification, and invalid inputs.
  {
    assert.equal(normalizeAlignmentValue('left'), 'left')
    assert.equal(normalizeAlignmentValue('start'), 'left')
    assert.equal(normalizeAlignmentValue('center'), 'center')
    assert.equal(normalizeAlignmentValue('right'), 'right')
    assert.equal(normalizeAlignmentValue('end'), 'right')
    assert.equal(normalizeAlignmentValue('justify'), 'justify')
    assert.equal(normalizeAlignmentValue('both'), 'justify')
    assert.equal(normalizeAlignmentValue('  BOTH  '), 'justify')
    assert.equal(normalizeAlignmentValue('Center'), 'center')
    assert.equal(normalizeAlignmentValue(''), null)
    assert.equal(normalizeAlignmentValue('distribute'), null)
    assert.equal(normalizeAlignmentValue(null), null)
    assert.equal(normalizeAlignmentValue(undefined), null)
    assert.equal(normalizeAlignmentValue(42), null)
  }

  // 5. getActiveAlignment reads SuperDoc paragraphProperties.justification from getAttributes('paragraph').
  {
    const cases: ReadonlyArray<{ justification: string; expected: AlignmentKey }> = [
      { justification: 'left', expected: 'left' },
      { justification: 'start', expected: 'left' },
      { justification: 'center', expected: 'center' },
      { justification: 'right', expected: 'right' },
      { justification: 'end', expected: 'right' },
      { justification: 'both', expected: 'justify' },
      { justification: 'justify', expected: 'justify' },
    ]
    for (const item of cases) {
      const editor = {
        // Even if Tiptap-style isActive reports left, SuperDoc paragraphProperties.justification must win.
        isActive: (query: string | { textAlign: string }) =>
          typeof query === 'object' && query !== null && query.textAlign === 'left',
        getAttributes: (name: string) => {
          if (name === 'paragraph') {
            return { paragraphProperties: { justification: item.justification } }
          }
          return {}
        },
      }
      assert.equal(
        getActiveAlignment(editor),
        item.expected,
        `justification=${item.justification} must resolve to ${item.expected}`,
      )
    }
  }

  // 6. getActiveAlignment traverses selection.$from ancestors when getAttributes('paragraph') lacks justification.
  {
    const ancestorNodes = [
      { attrs: {} }, // depth 0: doc
      { attrs: {} }, // depth 1: table
      { attrs: {} }, // depth 2: tableCell
      { attrs: { paragraphProperties: { justification: 'right' } } }, // depth 3: paragraph inside table cell
      { attrs: {} }, // depth 4: custom inline/wrapper node
    ]
    const editor = {
      getAttributes: () => ({}),
      state: {
        selection: {
          $from: {
            depth: ancestorNodes.length - 1,
            node: (depth?: number) => ancestorNodes[depth ?? 0],
          },
        },
      },
      isActive: () => false,
    }
    assert.equal(getActiveAlignment(editor), 'right')

    // Missing attributes and invalid editors fall back cleanly to 'left'.
    assert.equal(getActiveAlignment(null), 'left')
    assert.equal(getActiveAlignment(undefined), 'left')
    assert.equal(getActiveAlignment({}), 'left')
    assert.equal(
      getActiveAlignment({
        getAttributes: () => ({ paragraphProperties: { justification: 'unknown' } }),
      }),
      'left',
    )
    assert.equal(
      getActiveAlignment({
        getAttributes: (name: string) => (name === 'heading' ? { textAlign: 'center' } : {}),
      }),
      'center',
    )
  }

  // 7. DOM integration: installWordAlignmentPolicy highlights Justify when SuperDoc reports justification: 'both'.
  {
    const dom = new JSDOM('<!doctype html><html><body></body></html>')
    const { window } = dom
    const { document } = window
    Object.assign(globalThis, {
      window,
      document,
      Element: window.Element,
      HTMLElement: window.HTMLElement,
      Node: window.Node,
      MutationObserver: window.MutationObserver,
      requestAnimationFrame: (cb: (time: number) => void) => {
        cb(16)
        return 1
      },
      cancelAnimationFrame: () => {},
    })

    const container = document.createElement('div')
    container.className = 'alignment-buttons'
    const buttons = ALIGNMENT_ITEMS.map((item) => {
      const btn = document.createElement('div')
      btn.className = 'sd-button-icon'
      btn.setAttribute('aria-label', item.ariaLabel)
      container.appendChild(btn)
      return btn
    })
    document.body.appendChild(container)

    const superDocLikeEditor = {
      getAttributes: (name: string) => {
        if (name === 'paragraph') {
          return { paragraphProperties: { justification: 'both' } }
        }
        return {}
      },
      isActive: () => false,
    }
    const dispose = installWordAlignmentPolicy({
      getEditor: () => superDocLikeEditor as never,
    })
    try {
      const [alignLeft, alignCenter, alignRight, alignJustify] = buttons
      assert.equal(alignJustify.getAttribute('aria-selected'), 'true')
      assert.equal(alignJustify.getAttribute('data-active'), 'true')
      assert.equal(alignJustify.classList.contains('sd-selected'), true)
      for (const other of [alignLeft, alignCenter, alignRight]) {
        assert.equal(other.getAttribute('aria-selected'), null)
        assert.equal(other.getAttribute('data-active'), null)
        assert.equal(other.classList.contains('sd-selected'), false)
      }
    } finally {
      dispose()
      window.close()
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
