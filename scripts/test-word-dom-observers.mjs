import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { observeDocumentMutations } from '../src/lightweight-office/dom-observer'
import { installWordFontPickerSearch } from '../src/lightweight-office/word-font-search'
import { installWordTablePicker } from '../src/lightweight-office/word-table-picker'
import { installWordAlignmentPolicy } from '../src/lightweight-office/word-alignment-policy'
import { installWordFontColorPicker } from '../src/lightweight-office/word-color-picker'
import { installWordToolbarTooltipLocalization } from '../src/lightweight-office/word-toolbar-i18n'

function createDomEnv() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  const NativeMutationObserver = dom.window.MutationObserver

  const tracked = []
  let activeCount = 0
  let rafNextId = 1
  const rafQueue = new Map()
  let rafScheduledCount = 0
  let rafCancelledCount = 0

  class TrackedMutationObserver {
    constructor(callback) {
      this.inner = new NativeMutationObserver(callback)
      this.record = {
        observer: this,
        active: false,
        targets: [],
        options: [],
      }
      tracked.push(this.record)
    }

    observe(target, options) {
      if (!this.record.active) {
        this.record.active = true
        activeCount += 1
      }
      this.record.targets.push(target)
      this.record.options.push(options ?? {})
      this.inner.observe(target, options)
    }

    disconnect() {
      if (this.record.active) {
        this.record.active = false
        activeCount -= 1
      }
      this.inner.disconnect()
    }

    takeRecords() {
      return this.inner.takeRecords()
    }
  }

  const requestAnimationFrame = (cb) => {
    const id = rafNextId++
    rafScheduledCount += 1
    rafQueue.set(id, cb)
    return id
  }

  const cancelAnimationFrame = (id) => {
    if (rafQueue.delete(id)) {
      rafCancelledCount += 1
    }
  }

  const flushRaf = () => {
    const callbacks = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of callbacks) cb(16)
  }

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    MutationObserver: TrackedMutationObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
  })
  Object.assign(dom.window, {
    MutationObserver: TrackedMutationObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
  })

  return {
    dom,
    getActiveCount: () => activeCount,
    getCreatedCount: () => tracked.length,
    getRafScheduledCount: () => rafScheduledCount,
    getRafCancelledCount: () => rafCancelledCount,
    getPendingRafCount: () => rafQueue.size,
    flushRaf,
    tracked,
  }
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function runTests() {
  // 1. Opening Word with all 5 toolbar/i18n observers + WordPageStitch container observer
  //    must activate at most 2 MutationObservers total (1 shared document + 1 container)
  //    and disconnect all observers cleanly on unmount.
  {
    const env = createDomEnv()
    const editorContainer = document.createElement('div')
    editorContainer.className = 'word-editor-panel'
    document.body.appendChild(editorContainer)

    const disposeFontSearch = installWordFontPickerSearch({
      language: 'zh-CN',
      fontFaces: [],
      placeholder: 'Search',
      emptyMessage: 'No results',
    })
    const disposeTablePicker = installWordTablePicker({
      language: 'zh-CN',
      getEditor: () => null,
      onOpenCustomDialog: () => {},
    })
    const disposeAlignment = installWordAlignmentPolicy({
      getEditor: () => null,
    })
    const disposeColorPicker = installWordFontColorPicker({
      toolbar: { toolbarContainer: editorContainer, toolbarItems: [] },
      root: editorContainer,
      language: 'zh-CN',
      getEditor: () => null,
    })
    const disposeI18n = installWordToolbarTooltipLocalization('zh-CN')

    assert.equal(
      env.getActiveCount(),
      1,
      'all five Word toolbar/i18n installers must share a single document MutationObserver',
    )
    assert.equal(
      env.getCreatedCount(),
      1,
      'must instantiate only one MutationObserver for all five Word toolbar/i18n installers',
    )

    // Simulate WordPageStitch container-scoped observer.
    const pageStitchObserver = new MutationObserver(() => {})
    pageStitchObserver.observe(editorContainer, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style'],
    })
    assert.ok(
      env.getActiveCount() <= 2,
      `open Word session should activate at most 2 observers, got ${env.getActiveCount()}`,
    )
    assert.equal(env.getActiveCount(), 2)

    // Unmount all Word hooks cleanly.
    disposeFontSearch()
    disposeTablePicker()
    disposeAlignment()
    disposeColorPicker()
    disposeI18n()
    pageStitchObserver.disconnect()

    assert.equal(
      env.getActiveCount(),
      0,
      'unmounting Word must disconnect all observers cleanly',
    )
  }

  // 2. Initial synchronous scan, single-frame coalescing, subscriber error isolation,
  //    and pending rAF cancellation on unmount.
  {
    const env = createDomEnv()
    let scanACount = 0
    let scanBCount = 0
    let shouldThrow = false

    const stopA = observeDocumentMutations(() => {
      scanACount += 1
      if (shouldThrow) throw new Error('boom from subscriber A')
    })
    const stopB = observeDocumentMutations(() => {
      scanBCount += 1
    })

    // Initial synchronous scan runs on registration.
    assert.equal(scanACount, 1, 'subscriber A must run initial synchronous scan')
    assert.equal(scanBCount, 1, 'subscriber B must run initial synchronous scan')
    assert.equal(env.getActiveCount(), 1)

    // Multiple mutations in one frame coalesce into a single rAF flush,
    // and an error in A does not block B.
    shouldThrow = true
    const rafBefore = env.getRafScheduledCount()
    for (let i = 0; i < 5; i += 1) {
      const div = document.createElement('div')
      document.body.appendChild(div)
    }
    await flushMicrotasks()
    assert.equal(
      env.getRafScheduledCount() - rafBefore,
      1,
      'burst of DOM mutations must schedule only one animation frame',
    )
    env.flushRaf()
    assert.equal(scanACount, 2, 'subscriber A ran once in the coalesced frame')
    assert.equal(scanBCount, 2, 'subscriber B must still run even when subscriber A throws')

    // Pending rAF is cancelled when the last subscriber unsubscribes.
    const extra = document.createElement('div')
    document.body.appendChild(extra)
    await flushMicrotasks()
    assert.equal(env.getPendingRafCount(), 1)
    stopA()
    stopB()
    assert.equal(env.getPendingRafCount(), 0, 'unmounting last subscriber must cancel pending rAF')
    assert.equal(env.getActiveCount(), 0)
    assert.ok(env.getRafCancelledCount() >= 1)
  }

  // 3. ProseMirror typing (characterData and childList inside .ProseMirror) must be
  //    skipped without calling closest() or querySelectorAll(), while external tooltip
  //    and context-menu mutations are batched into one rAF flush and localized.
  {
    const env = createDomEnv()
    const proseMirror = document.createElement('div')
    proseMirror.className = 'ProseMirror'
    proseMirror.setAttribute('contenteditable', 'true')
    const para = document.createElement('p')
    const textSpan = document.createElement('span')
    textSpan.textContent = 'hello'
    para.appendChild(textSpan)
    proseMirror.appendChild(para)
    document.body.appendChild(proseMirror)

    let scanSubscriberRuns = 0
    const disposeScan = observeDocumentMutations(() => {
      scanSubscriberRuns += 1
    })
    const disposeI18n = installWordToolbarTooltipLocalization('zh-CN')
    assert.equal(env.getActiveCount(), 1)
    assert.equal(scanSubscriberRuns, 1)

    let closestCalls = 0
    let qsaCalls = 0
    const origClosest = Element.prototype.closest
    const origQsa = Element.prototype.querySelectorAll
    Element.prototype.closest = function (selector) {
      closestCalls += 1
      return origClosest.call(this, selector)
    }
    Element.prototype.querySelectorAll = function (selector) {
      qsaCalls += 1
      return origQsa.call(this, selector)
    }

    try {
      const rafBeforeTyping = env.getRafScheduledCount()
      const textNode = textSpan.firstChild
      assert.ok(textNode)
      // Simulate 10 ProseMirror characterData keystrokes.
      for (let i = 0; i < 10; i += 1) {
        textNode.textContent = `hello ${i}`
      }
      await flushMicrotasks()
      assert.equal(
        env.getRafScheduledCount(),
        rafBeforeTyping,
        'ProseMirror characterData typing must not schedule any rAF flush',
      )
      assert.equal(closestCalls, 0, 'ProseMirror typing must not invoke closest()')
      assert.equal(qsaCalls, 0, 'ProseMirror typing must not invoke querySelectorAll()')
      assert.equal(scanSubscriberRuns, 1, 'characterData typing must not invoke childList scan subscribers')

      // Simulate ProseMirror childList paragraph split.
      const nextPara = document.createElement('p')
      nextPara.textContent = 'next line'
      proseMirror.appendChild(nextPara)
      await flushMicrotasks()
      env.flushRaf()
      assert.equal(closestCalls, 0, 'ProseMirror childList mutation must not invoke i18n closest()')
      assert.equal(qsaCalls, 0, 'ProseMirror childList mutation must not invoke i18n querySelectorAll()')

      // Now mutate tooltip & context menu outside ProseMirror in the same frame.
      const rafBeforeUi = env.getRafScheduledCount()
      const tooltip = document.createElement('div')
      tooltip.className = 'sd-tooltip-content'
      tooltip.innerHTML = '<div>撤销 <span>(disabled)</span></div>'
      document.body.appendChild(tooltip)

      const menu = document.createElement('div')
      menu.className = 'context-menu'
      menu.innerHTML = '<div class="context-menu-item">Cut</div>'
      document.body.appendChild(menu)

      await flushMicrotasks()
      // Before rAF flush, localization has not run synchronously in the mutation callback.
      assert.equal(tooltip.querySelector('span')?.textContent, '(disabled)')
      assert.equal(
        env.getRafScheduledCount() - rafBeforeUi,
        1,
        'multiple UI popup mutations must coalesce into one rAF flush',
      )

      env.flushRaf()
      assert.equal(tooltip.querySelector('span')?.textContent, '(不可用)')
      assert.equal(menu.querySelector('.context-menu-item')?.textContent?.trim(), '剪切')
    } finally {
      Element.prototype.closest = origClosest
      Element.prototype.querySelectorAll = origQsa
      disposeScan()
      disposeI18n()
    }

    assert.equal(env.getActiveCount(), 0)
  }
}

void runTests()
  .then(() => {
    console.log('PASS Word DOM observer multiplexing and coalescing regression tests')
  })
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
