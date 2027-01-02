import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { __resetImeCompositionStateForTests } from '../src/lib/ime'
import { installWordFontSizeApplyOnBlur } from '../src/lightweight-office/word-font-size-input'

function createHarness(initialValue = '11') {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLInputElement: dom.window.HTMLInputElement,
    Event: dom.window.Event,
    FocusEvent: dom.window.FocusEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
  })

  const input = dom.window.document.createElement('input')
  input.type = 'text'
  input.className = 'button-text-input button-text-input--font-size'
  input.value = initialValue
  dom.window.document.body.append(input)

  const committed: string[] = []
  let modelValue = initialValue

  // Simulate SuperDoc's Vue v-model + keydown Enter/Tab submit handler.
  input.addEventListener('input', () => {
    modelValue = input.value
  })
  input.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === 'Tab') {
      committed.push(modelValue)
    }
  })

  const uninstall = installWordFontSizeApplyOnBlur()

  const focusInput = () => {
    input.dispatchEvent(new dom.window.FocusEvent('focusin', { bubbles: true }))
  }
  const typeValue = (next: string) => {
    input.value = next
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  }
  const blurInput = () => {
    input.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }))
  }
  const pressKey = (
    key: string,
    opts?: { isComposing?: boolean; keyCode?: number; shiftKey?: boolean },
  ) => {
    const ev = new dom.window.KeyboardEvent('keydown', {
      key,
      code: key,
      bubbles: true,
      cancelable: true,
      isComposing: opts?.isComposing ?? false,
      shiftKey: opts?.shiftKey ?? false,
      view: dom.window,
    })
    if (typeof opts?.keyCode === 'number') {
      Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
    }
    input.dispatchEvent(ev)
  }
  const startComposition = () => {
    input.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
  }
  const endComposition = () => {
    input.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }))
  }

  return {
    dom,
    input,
    committed,
    focusInput,
    typeValue,
    blurInput,
    pressKey,
    startComposition,
    endComposition,
    cleanup: () => {
      __resetImeCompositionStateForTests(dom.window.document)
      uninstall()
      dom.window.close()
    },
  }
}

// 1. Three consecutive focus -> input -> blur cycles must commit all 3 times
// (catches the synthetic Enter re-entrancy bug that produced 1 -> 1 -> 2).
{
  const h = createHarness('11')
  try {
    h.focusInput()
    h.typeValue('14')
    h.blurInput()
    assert.equal(h.committed.length, 1, 'first blur edit must commit')

    h.focusInput()
    h.typeValue('18')
    h.blurInput()
    assert.equal(h.committed.length, 2, 'second consecutive blur edit must not be dropped')

    h.focusInput()
    h.typeValue('24')
    h.blurInput()
    assert.equal(h.committed.length, 3, 'third consecutive blur edit must commit')
    assert.deepEqual(h.committed, ['14', '18', '24'])
  } finally {
    h.cleanup()
  }
}

// 2. Real Enter followed immediately by blur must commit exactly once,
// and a subsequent blur edit must still commit.
{
  const h = createHarness('12')
  try {
    h.focusInput()
    h.typeValue('16')
    h.pressKey('Enter')
    h.blurInput()
    assert.equal(h.committed.length, 1, 'Enter + blur must commit only once')
    assert.deepEqual(h.committed, ['16'])

    h.focusInput()
    h.typeValue('20')
    h.blurInput()
    assert.equal(h.committed.length, 2, 'blur edit after Enter + blur must still commit')
    assert.deepEqual(h.committed, ['16', '20'])
  } finally {
    h.cleanup()
  }
}

// 3. Real Tab followed immediately by blur must commit exactly once.
{
  const h = createHarness('12')
  try {
    h.focusInput()
    h.typeValue('小二')
    h.pressKey('Tab')
    h.blurInput()
    assert.equal(h.committed.length, 1, 'Tab + blur must commit only once')
    assert.deepEqual(h.committed, ['18'])
  } finally {
    h.cleanup()
  }
}

// 4. Pressing Escape must revert to the value at focus without committing on blur.
{
  const h = createHarness('12')
  try {
    h.focusInput()
    h.typeValue('36')
    h.pressKey('Escape')
    assert.equal(h.input.value, '12', 'Escape must revert the input value to valueAtFocus')
    h.blurInput()
    assert.equal(h.committed.length, 0, 'blur after Escape must not commit')

    // Subsequent edit after Escape + blur must still work normally.
    h.focusInput()
    h.typeValue('22')
    h.blurInput()
    assert.equal(h.committed.length, 1, 'edit after Escape + blur must commit')
    assert.deepEqual(h.committed, ['22'])
  } finally {
    h.cleanup()
  }
}

// 5. Chinese font size on blur normalizes to pt, and unchanged/invalid values do not commit.
{
  const h = createHarness('12')
  try {
    h.focusInput()
    h.typeValue('12')
    h.blurInput()
    assert.equal(h.committed.length, 0, 'unchanged value must not commit on blur')

    h.focusInput()
    h.typeValue('invalid')
    h.blurInput()
    assert.equal(h.committed.length, 0, 'invalid value must not commit on blur')

    h.focusInput()
    h.typeValue('小四')
    h.blurInput()
    assert.equal(h.committed.length, 1, 'Chinese font size must commit on blur')
    assert.deepEqual(h.committed, ['12'])
  } finally {
    h.cleanup()
  }
}

// 6. During IME composition, Escape must not revert the field and Enter/Tab must
// not normalize early or set keyboardSubmitted=true (so blur still commits).
{
  const h = createHarness('11')
  try {
    h.focusInput()
    h.typeValue('小四')
    h.startComposition()

    // Composing Escape via active compositionstart, isComposing, and keyCode 229
    h.pressKey('Escape', { isComposing: true, keyCode: 27 })
    assert.equal(h.input.value, '小四', 'composing Escape must not revert typed Chinese font size')
    h.pressKey('Escape', { isComposing: false, keyCode: 229 })
    assert.equal(h.input.value, '小四', 'keyCode 229 Escape must not revert typed Chinese font size')

    // Composing Enter and Tab must not normalize '小四' to '12' or mark keyboardSubmitted
    const commitsBeforeComposing = h.committed.length
    h.pressKey('Enter', { isComposing: true, keyCode: 13 })
    assert.equal(h.input.value, '小四', 'composing Enter must not normalize input value early')
    h.pressKey('Tab', { isComposing: false, keyCode: 229 })
    assert.equal(h.input.value, '小四', 'keyCode 229 Tab must not normalize input value early')

    // End composition; within the Safari post-compositionend grace window,
    // trailing Escape and Enter must still be ignored.
    h.endComposition()
    h.pressKey('Escape', { isComposing: false, keyCode: 27 })
    assert.equal(h.input.value, '小四', 'trailing post-compositionend Escape must not revert value')
    h.pressKey('Enter', { isComposing: false, keyCode: 13 })
    assert.equal(h.input.value, '小四', 'trailing post-compositionend Enter must not normalize early')

    // Blur after composition finishes must still normalize '小四' -> '12' and dispatch synthetic Enter.
    const commitsBeforeBlur = h.committed.length
    assert.ok(commitsBeforeBlur >= commitsBeforeComposing)
    h.blurInput()
    assert.equal(h.input.value, '12', 'blur after IME composition must normalize Chinese font size to pt')
    assert.equal(
      h.committed.length,
      commitsBeforeBlur + 1,
      'blur must still commit because composing Enter/Tab did not set keyboardSubmitted',
    )
    assert.equal(h.committed.at(-1), '12')
  } finally {
    h.cleanup()
  }
}

// 7. Pressing Tab / Shift+Tab must not steal focus back to .ProseMirror and must commit once,
// while Enter still restores focus to .ProseMirror.
async function runTabFocusScenario() {
  // Drain any queued microtasks from earlier synchronous JSDOM scenarios before swapping globalThis.document.
  await Promise.resolve()
  const h = createHarness('12')
  const prevRaf = globalThis.requestAnimationFrame
  const rafQueue: FrameRequestCallback[] = []
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    rafQueue.push(cb)
    return rafQueue.length
  }
  const flushFrames = async () => {
    await Promise.resolve()
    while (rafQueue.length > 0) {
      const cb = rafQueue.shift()
      if (cb) {
        cb(0)
      }
    }
    await Promise.resolve()
  }

  try {
    const panel = h.dom.window.document.createElement('div')
    panel.className = 'word-editor-panel'
    const prevButton = h.dom.window.document.createElement('button')
    prevButton.type = 'button'
    prevButton.textContent = 'Font Family'
    const nextButton = h.dom.window.document.createElement('button')
    nextButton.type = 'button'
    nextButton.textContent = 'Bold'
    const editor = h.dom.window.document.createElement('div')
    editor.className = 'ProseMirror'
    editor.tabIndex = 0
    panel.append(prevButton, h.input, nextButton, editor)
    h.dom.window.document.body.append(panel)

    // Tab moves focus to next toolbar button; .ProseMirror must not steal focus.
    h.input.focus()
    h.focusInput()
    h.typeValue('小二')
    h.pressKey('Tab')
    nextButton.focus()
    h.blurInput()
    await flushFrames()
    assert.equal(
      h.dom.window.document.activeElement,
      nextButton,
      'Tab must allow focus to stay on next toolbar button instead of jumping to .ProseMirror',
    )
    assert.notEqual(h.dom.window.document.activeElement, editor)
    assert.deepEqual(h.committed, ['18'], 'Tab edit must commit exactly once')

    // Shift+Tab moves focus to previous toolbar button; .ProseMirror must not steal focus.
    h.input.focus()
    h.focusInput()
    h.typeValue('16')
    h.pressKey('Tab', { shiftKey: true })
    prevButton.focus()
    h.blurInput()
    await flushFrames()
    assert.equal(
      h.dom.window.document.activeElement,
      prevButton,
      'Shift+Tab must allow focus to stay on previous toolbar button instead of jumping to .ProseMirror',
    )
    assert.notEqual(h.dom.window.document.activeElement, editor)
    assert.deepEqual(h.committed, ['18', '16'], 'Shift+Tab edit must commit exactly once')

    // Positive control: Enter must still schedule focus back to .ProseMirror.
    h.input.focus()
    h.focusInput()
    h.typeValue('20')
    h.pressKey('Enter')
    h.blurInput()
    await flushFrames()
    assert.equal(
      h.dom.window.document.activeElement,
      editor,
      'Enter must still restore focus to .ProseMirror',
    )
    assert.deepEqual(h.committed, ['18', '16', '20'], 'Enter edit must commit exactly once')
  } finally {
    globalThis.requestAnimationFrame = prevRaf
    h.cleanup()
  }
}

// 8. Within the Safari / Chinese IME post-compositionend grace window, trailing Tab
// (isComposing: false, keyCode: 9) must not normalize '小四' early or set keyboardSubmitted=true.
{
  const h = createHarness('11')
  try {
    h.focusInput()
    h.typeValue('小四')
    h.startComposition()
    h.endComposition()

    const commitsBeforeTab = h.committed.length
    h.pressKey('Tab', { isComposing: false, keyCode: 9 })
    assert.equal(
      h.input.value,
      '小四',
      'trailing post-compositionend Tab must not normalize Chinese font size early',
    )

    // Blur afterwards must still normalize '小四' -> '12' and commit because keyboardSubmitted stayed false.
    const commitsBeforeBlur = h.committed.length
    assert.ok(commitsBeforeBlur >= commitsBeforeTab)
    h.blurInput()
    assert.equal(
      h.input.value,
      '12',
      'blur after post-compositionend Tab must still normalize Chinese font size to pt',
    )
    assert.equal(
      h.committed.length,
      commitsBeforeBlur + 1,
      'blur must still commit because post-compositionend Tab did not set keyboardSubmitted',
    )
    assert.equal(h.committed.at(-1), '12')
  } finally {
    h.cleanup()
  }
}

runTabFocusScenario().then(() => {
  console.log('word font size input blur commit: ok')
}).catch((error) => {
  console.error(error)
  process.exitCode = 1
})
