import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { JSDOM } from 'jsdom'
import { installWordFontPickerSearch } from '../src/lightweight-office/word-font-search'
import type { SystemFontFace } from '../src/lightweight-office/utils/system-fonts'

function makeFontFace(familyName: string, displayName = familyName): SystemFontFace {
  return {
    fontId: '',
    familyName,
    displayName,
    faceName: 'Regular',
    faceIndex: 0,
    weight: 400,
    style: 'normal',
    stretch: 5,
    embedding: 'unknown',
    subsetAllowed: false,
    outlineEmbeddingAllowed: false,
  }
}

function createHarness(initialFonts: string[], fontFaces: SystemFontFace[]) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/',
  })
  const { window } = dom
  const { document } = window

  let rafNextId = 1
  const rafQueue = new Map<number, (time: number) => void>()

  const requestAnimationFrame = (cb: (time: number) => void) => {
    const id = rafNextId++
    rafQueue.set(id, cb)
    return id
  }
  const cancelAnimationFrame = (id: number) => {
    rafQueue.delete(id)
  }
  const flushRaf = () => {
    const callbacks = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of callbacks) cb(16)
  }

  // JSDOM does not implement scrollIntoView by default.
  window.HTMLElement.prototype.scrollIntoView = () => {}

  const previousGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  }

  Object.assign(globalThis, {
    window,
    document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    Event: window.Event,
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

  const combobox = document.createElement('div')
  combobox.className = 'sd-font-combobox'
  combobox.dataset.item = 'btn-fontFamily'
  const caret = document.createElement('button')
  caret.className = 'sd-font-combobox__caret'
  combobox.append(caret)
  document.body.append(combobox)

  const popup = document.createElement('div')
  popup.className = 'sd-font-combobox__listbox'
  document.body.append(popup)

  const selectedFonts: string[] = []
  const createOption = (familyName: string) => {
    const option = document.createElement('div')
    option.className = 'sd-font-combobox__option'
    option.textContent = familyName
    option.addEventListener('mousedown', () => {
      selectedFonts.push(familyName)
    })
    return option
  }

  for (const name of initialFonts) {
    popup.append(createOption(name))
  }

  const dispose = installWordFontPickerSearch({
    language: 'zh-CN',
    fontFaces,
    placeholder: '搜索字体',
    emptyMessage: '未找到匹配字体',
  })

  const flushMutations = async () => {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    flushRaf()
    await Promise.resolve()
    flushRaf()
  }

  const getInput = (): HTMLInputElement => {
    const input = popup.querySelector('[data-testid="word-font-search"]') as HTMLInputElement | null
    assert.ok(input, 'search input must be mounted in popup')
    return input
  }

  const getEmpty = (): HTMLElement => {
    const empty = popup.querySelector('.word-font-picker-empty') as HTMLElement | null
    assert.ok(empty, 'empty message element must be mounted in popup')
    return empty
  }

  const typeQuery = (value: string) => {
    const input = getInput()
    input.value = value
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  }

  const pressKey = (key: string) => {
    const input = getInput()
    input.dispatchEvent(new window.KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      view: window,
    }))
  }

  const cleanup = () => {
    dispose()
    dom.window.close()
    Object.assign(globalThis, previousGlobals)
  }

  return {
    window,
    document,
    popup,
    selectedFonts,
    createOption,
    flushMutations,
    getInput,
    getEmpty,
    typeQuery,
    pressKey,
    dispose,
    cleanup,
  }
}

function measureNfkcCalls(fn: () => void): number {
  const originalNormalize = String.prototype.normalize
  let nfkcCalls = 0
  String.prototype.normalize = function normalizeSpy(form?: string) {
    if (form === 'NFKC') nfkcCalls += 1
    return originalNormalize.call(this, form)
  }
  try {
    fn()
  } finally {
    String.prototype.normalize = originalNormalize
  }
  return nfkcCalls
}

async function runRegressionTests() {
  // 1. Async appended options (Microsoft YaHei, Wingdings) get symbol styling,
  //    participate in filtering & keyboard selection, hide on unmatched queries,
  //    and run at most 1 NFKC normalization per keystroke.
  {
    const fontFaces = [
      makeFontFace('Arial'),
      makeFontFace('Times New Roman'),
      makeFontFace('Microsoft YaHei', '微软雅黑'),
      makeFontFace('Wingdings'),
    ]
    const h = createHarness(['Arial', 'Times New Roman'], fontFaces)
    try {
      await h.flushMutations()

      const yahei = h.createOption('Microsoft YaHei')
      const wingdings = h.createOption('Wingdings')
      h.popup.append(yahei, wingdings)
      await h.flushMutations()

      assert.equal(
        wingdings.classList.contains('word-font-picker-symbol-label'),
        true,
        'async appended Wingdings must receive word-font-picker-symbol-label',
      )
      assert.equal(
        yahei.classList.contains('word-font-picker-symbol-label'),
        false,
        'non-symbol font Microsoft YaHei must not receive symbol class',
      )
      assert.equal(
        h.popup.lastElementChild === h.getEmpty(),
        true,
        'empty message must stay at the end of popup after async options append',
      )

      const nfkcCallsYahei = measureNfkcCalls(() => {
        h.typeQuery('yahei')
      })
      assert.equal(yahei.hidden, false, 'async Microsoft YaHei must be visible for "yahei"')
      assert.equal(yahei.getAttribute('aria-hidden'), 'false')
      assert.equal(wingdings.hidden, true, 'Wingdings must be hidden for "yahei"')
      assert.equal(h.getEmpty().hidden, true, 'empty message must stay hidden when async option matches')
      assert.equal(
        nfkcCallsYahei,
        1,
        `expected exactly 1 NFKC normalization per keystroke, got ${nfkcCallsYahei}`,
      )

      // Navigate with ArrowDown and select with Enter.
      h.pressKey('ArrowDown')
      h.pressKey('Enter')
      assert.deepEqual(
        h.selectedFonts,
        ['Microsoft YaHei'],
        'async Microsoft YaHei must be selectable via ArrowDown + Enter',
      )

      // Non-matching query must hide async options too and reveal empty message.
      const nfkcCallsMiss = measureNfkcCalls(() => {
        h.typeQuery('zzzz-nonexistent')
      })
      assert.equal(yahei.hidden, true, 'async Microsoft YaHei must hide on unmatched query')
      assert.equal(wingdings.hidden, true, 'async Wingdings must hide on unmatched query')
      assert.equal(h.getEmpty().hidden, false, 'empty message must show on unmatched query')
      assert.equal(
        nfkcCallsMiss,
        1,
        `expected exactly 1 NFKC normalization on unmatched query, got ${nfkcCallsMiss}`,
      )
    } finally {
      h.cleanup()
    }
  }

  // 2. Unrelated DOM mutations must not disturb active selection, and removing
  //    the active option via async refresh must fall back to visible[0] || null.
  {
    const fontFaces = [
      makeFontFace('Arial'),
      makeFontFace('Calibri'),
      makeFontFace('Consolas'),
    ]
    const h = createHarness(['Arial', 'Calibri', 'Consolas'], fontFaces)
    try {
      await h.flushMutations()

      // Move active selection to the second item ('Calibri').
      h.pressKey('ArrowDown')
      const optionsBefore = [...h.popup.querySelectorAll('.sd-font-combobox__option')] as HTMLElement[]
      assert.equal(
        optionsBefore[1].classList.contains('word-font-picker-option-active'),
        true,
        'Calibri should be active after ArrowDown',
      )

      // Trigger an unrelated mutation outside the popup.
      const unrelated = h.document.createElement('div')
      h.document.body.append(unrelated)
      await h.flushMutations()

      assert.equal(
        optionsBefore[1].classList.contains('word-font-picker-option-active'),
        true,
        'unrelated document mutation must keep active selection intact',
      )

      // Remove the currently active option ('Calibri') asynchronously.
      optionsBefore[1].remove()
      await h.flushMutations()

      assert.equal(
        optionsBefore[0].classList.contains('word-font-picker-option-active'),
        true,
        'removing active option must fall back to visible[0]',
      )
      h.pressKey('Enter')
      assert.deepEqual(
        h.selectedFonts,
        ['Arial'],
        'Enter after active option removal must select fallback visible[0]',
      )
    } finally {
      h.cleanup()
    }
  }

  // 3. Disposing the watcher restores all live options (including async ones)
  //    and removes search UI cleanly.
  {
    const fontFaces = [
      makeFontFace('Arial'),
      makeFontFace('Wingdings'),
    ]
    const h = createHarness(['Arial'], fontFaces)
    try {
      await h.flushMutations()
      const wingdings = h.createOption('Wingdings')
      h.popup.append(wingdings)
      await h.flushMutations()

      h.typeQuery('zzzz-nonexistent')
      assert.equal(wingdings.hidden, true)
      assert.equal(wingdings.classList.contains('word-font-picker-symbol-label'), true)

      h.dispose()
      assert.equal(wingdings.hidden, false, 'dispose must unhide async options')
      assert.equal(wingdings.hasAttribute('aria-hidden'), false)
      assert.equal(wingdings.classList.contains('word-font-picker-symbol-label'), false)
      assert.equal(h.popup.querySelector('.word-font-picker-search'), null)
      assert.equal(h.popup.querySelector('.word-font-picker-empty'), null)
      assert.equal(h.popup.dataset.wordFontSearchReady, undefined)
    } finally {
      h.cleanup()
    }
  }

  // 4. WKWebView trailing Enter / Escape / Tab within the 50ms post-compositionend
  //    grace window must NOT commit or close the font picker; normal Enter works after.
  {
    const fontFaces = [
      makeFontFace('Arial'),
      makeFontFace('SimSun', '宋体'),
    ]
    const h = createHarness(['Arial', 'SimSun'], fontFaces)
    try {
      await h.flushMutations()
      const input = h.popup.querySelector('.word-font-picker-search-input') as HTMLInputElement
      assert.ok(input, 'font search input should be mounted')

      let caretClicked = 0
      h.document.querySelector('.sd-font-combobox__caret')?.addEventListener('click', () => {
        caretClicked += 1
      })

      input.dispatchEvent(new h.document.defaultView!.Event('compositionstart', { bubbles: true }))
      h.pressKey('Enter')
      h.pressKey('Tab')
      h.pressKey('Escape')
      assert.deepEqual(h.selectedFonts, [], 'keys during composition must not select a font')
      assert.equal(caretClicked, 0, 'Escape during composition must not close font picker')

      input.dispatchEvent(new h.document.defaultView!.Event('compositionend', { bubbles: true }))
      // Immediate WKWebView trailing Enter / Tab / Escape inside the 50ms grace window
      h.pressKey('Enter')
      h.pressKey('Tab')
      h.pressKey('Escape')
      assert.deepEqual(h.selectedFonts, [], 'trailing Enter/Tab inside grace window must not select a font')
      assert.equal(caretClicked, 0, 'trailing Escape inside grace window must not close font picker')

      // After the 50ms grace window expires, normal Enter selects the active font.
      await new Promise((resolve) => setTimeout(resolve, 65))
      h.pressKey('Enter')
      assert.deepEqual(h.selectedFonts, ['Arial'], 'normal Enter after grace window must select active font')
    } finally {
      h.cleanup()
    }
  }

  console.log('word font search async sync & cached normalization: ok')
}

async function runBenchmark(trials: number, fontCount: number) {
  const fontNames: string[] = [
    'Microsoft YaHei',
    'SimSun',
    'SimHei',
    'KaiTi',
    'Wingdings',
  ]
  for (let i = fontNames.length; i < fontCount; i += 1) {
    fontNames.push(`Custom Font Family ${String(i).padStart(3, '0')}`)
  }
  const fontFaces = fontNames.map((name) => makeFontFace(name))
  const keystrokes = ['y', 'ya', 'yah', 'yahe', 'yahei']

  const trialTimesMs: number[] = []
  const nfkcPerKeystroke: number[] = []

  // Dedicated NFKC count pass + JIT warmup.
  {
    const h = createHarness(fontNames, fontFaces)
    try {
      await h.flushMutations()
      for (const query of keystrokes) {
        nfkcPerKeystroke.push(measureNfkcCalls(() => {
          h.typeQuery(query)
        }))
      }
    } finally {
      h.cleanup()
    }
  }

  for (let trial = 0; trial < trials; trial += 1) {
    const h = createHarness(fontNames, fontFaces)
    try {
      await h.flushMutations()
      const start = performance.now()
      for (const query of keystrokes) {
        h.typeQuery(query)
      }
      const elapsedMs = performance.now() - start
      trialTimesMs.push(elapsedMs)
    } finally {
      h.cleanup()
    }
  }

  const sorted = [...trialTimesMs].sort((a, b) => a - b)
  const medianMs = sorted[Math.floor(sorted.length / 2)]
  const maxNfkcPerKeystroke = Math.max(...nfkcPerKeystroke)

  console.log(JSON.stringify({
    trials,
    fonts: fontCount,
    keystrokes: keystrokes.length,
    nfkcPerKeystroke,
    maxNfkcPerKeystroke,
    trialTimesMs: trialTimesMs.map((t) => Number(t.toFixed(3))),
    median5KeystrokeMs: Number(medianMs.toFixed(3)),
  }, null, 2))
}

function parseArgInt(args: string[], flag: string, fallback: number): number {
  const index = args.indexOf(flag)
  if (index === -1 || index + 1 >= args.length) return fallback
  const parsed = Number.parseInt(args[index + 1], 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--bench')) {
    const trials = parseArgInt(args, '--trials', 7)
    const fonts = parseArgInt(args, '--fonts', 200)
    await runBenchmark(trials, fonts)
    return
  }
  await runRegressionTests()
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
