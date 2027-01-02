import assert from 'node:assert/strict'
import fs from 'node:fs'
import module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FunctionComponent } from 'react'
import { JSDOM } from 'jsdom'

// Allow importing React components that import .css files directly under Node + tsx.
if (typeof module.registerHooks === 'function') {
  module.registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('.css')) {
        return { format: 'module', shortCircuit: true, source: 'export default {}' }
      }
      return nextLoad(url, context)
    },
  })
}

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const viewerSourcePath = path.join(rootDir, 'src/lightweight-office/editors/PresentationViewer.tsx')
const viewerCssPath = path.join(rootDir, 'src/lightweight-office/editors/presentation-viewer.css')

const viewerModulePath = '../src/lightweight-office/utils/presentation-interactions.ts'
const navigatorModulePath = '../src/lightweight-office/editors/PresentationSlideNavigator.tsx'

type PresentationViewerModule = {
  isInlineEditWheelTarget: (target: EventTarget | null) => boolean
  shouldDeferPresentationKeyToControl: (target: EventTarget | null, key: string) => boolean
  measureThumbnailPaneScale: (pane: HTMLElement, fallbackPaneWidth: number) => number
  buildThumbnailPaneStyle: (thumbnailPaneWidth: number) => Record<string, unknown>
}

type PresentationSlideNavigatorModule = {
  PresentationSlideNavigator: FunctionComponent<Record<string, unknown>>
}

async function loadViewerModule(): Promise<PresentationViewerModule> {
  return import(viewerModulePath) as Promise<PresentationViewerModule>
}

async function loadNavigatorModule(): Promise<PresentationSlideNavigatorModule> {
  return import(navigatorModulePath) as Promise<PresentationSlideNavigatorModule>
}

function createDomEnv() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  const observers: Array<{
    targets: Set<Element>
    callback: () => void
    disconnected: boolean
  }> = []

  class MockResizeObserver {
    private record: { targets: Set<Element>; callback: () => void; disconnected: boolean }
    constructor(callback: () => void) {
      this.record = { targets: new Set(), callback, disconnected: false }
      observers.push(this.record)
    }
    observe(target: Element) {
      this.record.targets.add(target)
    }
    unobserve(target: Element) {
      this.record.targets.delete(target)
    }
    disconnect() {
      this.record.disconnected = true
      this.record.targets.clear()
    }
  }

  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    WheelEvent: dom.window.WheelEvent,
    MouseEvent: dom.window.MouseEvent,
    ResizeObserver: MockResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  }

  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  Object.defineProperty(dom.window, 'ResizeObserver', {
    value: MockResizeObserver,
    configurable: true,
    writable: true,
  })

  return {
    dom,
    observers,
    triggerResize(target?: Element) {
      for (const record of observers) {
        if (record.disconnected) continue
        if (target && !record.targets.has(target)) continue
        record.callback()
      }
    },
    cleanup() {
      for (const [key, desc] of originals) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    },
  }
}

function computeSelectorSpecificity(selector: string): [number, number, number] {
  const cleaned = selector.replace(/::[a-zA-Z-]+/g, '').trim()
  const ids = (cleaned.match(/#[a-zA-Z0-9_-]+/g) ?? []).length
  const classes = (cleaned.match(/\.[a-zA-Z0-9_-]+/g) ?? []).length
  const attrs = (cleaned.match(/\[[^\]]+\]/g) ?? []).length
  const pseudoClasses = (cleaned.match(/:[a-zA-Z-]+(?:\([^)]*\))?/g) ?? []).length
  const withoutAttrsClassesIds = cleaned
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/#[a-zA-Z0-9_-]+/g, ' ')
    .replace(/\.[a-zA-Z0-9_-]+/g, ' ')
    .replace(/:[a-zA-Z-]+(?:\([^)]*\))?/g, ' ')
  const types = withoutAttrsClassesIds
    .split(/[\s>+~]+/)
    .filter((token) => token.length > 0 && token !== '*').length
  return [ids, classes + attrs + pseudoClasses, types]
}

function compareSpecificity(a: [number, number, number], b: [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0]
  if (a[1] !== b[1]) return a[1] - b[1]
  return a[2] - b[2]
}

async function testKeyboardInteractiveGuardsAndSidebarTabs() {
  const env = createDomEnv()
  try {
    const { shouldDeferPresentationKeyToControl } = await loadViewerModule()
    const { PresentationSlideNavigator } = await loadNavigatorModule()
    const { act, createElement, useRef, useState } = await import('react')
    const { createRoot } = await import('react-dom/client')

    // 1. Direct helper checks for interactive controls & nested SVG elements
    const root = document.createElement('div')
    root.innerHTML = `
      <button id="exit-btn"><svg id="exit-svg"></svg></button>
      <a id="slide-link" href="#">Link</a>
      <div id="custom-btn" role="button">Action</div>
      <button id="tab-btn" role="tab">Slides</button>
      <div id="menu-item" role="menuitem">Item</div>
      <div id="resizer" role="separator"></div>
      <main id="stage"><div id="slide-content">Slide</div></main>
    `
    document.body.appendChild(root)

    for (const id of ['exit-btn', 'exit-svg', 'slide-link', 'custom-btn', 'tab-btn', 'menu-item', 'resizer']) {
      const el = root.querySelector(`#${id}`)
      assert.ok(el, `element #${id} must exist`)
      assert.equal(shouldDeferPresentationKeyToControl(el, 'Enter'), true, `#${id} must defer Enter`)
      assert.equal(shouldDeferPresentationKeyToControl(el, ' '), true, `#${id} must defer Space`)
    }

    for (const id of ['tab-btn', 'menu-item', 'resizer']) {
      const el = root.querySelector(`#${id}`)
      for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
        assert.equal(shouldDeferPresentationKeyToControl(el, key), true, `#${id} must defer ${key}`)
      }
    }

    const stageEl = root.querySelector('#stage')
    const slideContentEl = root.querySelector('#slide-content')
    for (const key of ['Enter', ' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']) {
      assert.equal(shouldDeferPresentationKeyToControl(stageEl, key), false, `stage must not defer ${key}`)
      assert.equal(shouldDeferPresentationKeyToControl(slideContentEl, key), false, `slide content must not defer ${key}`)
    }

    // 2. End-to-end capture-phase keydown + real PresentationSlideNavigator tab switching
    let goToSlideCalls: number[] = []
    let advanceCalls = 0
    let currentView = 'slides'
    let presenting = false

    const container = document.getElementById('root')!
    const reactRoot = createRoot(container)

    function Harness() {
      const paneRef = useRef<HTMLElement>(null)
      const [sidebarView, setSidebarView] = useState<'outline' | 'slides'>('slides')
      currentView = sidebarView
      return createElement(
        'div',
        { 'data-testid': 'presentation-viewer', tabIndex: -1 },
        createElement('button', { type: 'button', 'data-testid': 'presentation-exit-slideshow' }, 'Exit'),
        createElement('button', { type: 'button', 'data-testid': 'presentation-previous-slide' }, 'Prev'),
        createElement(PresentationSlideNavigator, {
          thumbnailPaneRef: paneRef,
          thumbnailPaneStyle: { width: 220 },
          sidebarView,
          setSidebarView,
          presentationOutline: [{ title: 'Slide 1', body: '' }, { title: 'Slide 2', body: '' }],
          viewer: null,
          slideCount: 2,
          currentSlide: 0,
          aspectRatio: 16 / 9,
          goToSlide: (idx: number) => { goToSlideCalls.push(idx) },
        }),
      )
    }

    await act(async () => {
      reactRoot.render(createElement(Harness))
    })

    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (shouldDeferPresentationKeyToControl(event.target, event.key)) return
      if (['ArrowRight', 'ArrowDown', 'PageDown'].includes(event.key) || (presenting && (event.key === ' ' || event.key === 'Enter'))) {
        event.preventDefault()
        if (presenting) advanceCalls += 1
        else goToSlideCalls.push(1)
      } else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(event.key)) {
        event.preventDefault()
        goToSlideCalls.push(-1)
      } else if (event.key === 'Home') {
        event.preventDefault()
        goToSlideCalls.push(0)
      } else if (event.key === 'End') {
        event.preventDefault()
        goToSlideCalls.push(1)
      }
    }
    window.addEventListener('keydown', onKeyDownCapture, true)

    try {
      const slidesTab = container.querySelector<HTMLButtonElement>('[data-testid="presentation-slides-tab"]')!
      const outlineTab = container.querySelector<HTMLButtonElement>('[data-testid="presentation-outline-tab"]')!
      assert.equal(currentView, 'slides')

      // ArrowLeft on slides tab switches to outline tab without triggering goToSlide
      slidesTab.focus()
      await act(async () => {
        slidesTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
      })
      assert.equal(currentView, 'outline', 'ArrowLeft on [role="tab"] must switch sidebar to outline')
      assert.deepEqual(goToSlideCalls, [], 'ArrowLeft on [role="tab"] must not call goToSlide')

      // ArrowRight on outline tab switches back to slides tab
      await act(async () => {
        outlineTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
      })
      assert.equal(currentView, 'slides', 'ArrowRight on [role="tab"] must switch sidebar to slides')
      assert.deepEqual(goToSlideCalls, [], 'ArrowRight on [role="tab"] must not call goToSlide')

      // Home / End on tabs
      await act(async () => {
        slidesTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
      })
      assert.equal(currentView, 'outline', 'Home on [role="tab"] must switch to outline')
      await act(async () => {
        outlineTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
      })
      assert.equal(currentView, 'slides', 'End on [role="tab"] must switch to slides')
      assert.deepEqual(goToSlideCalls, [], 'Home/End on [role="tab"] must not call goToSlide')

      // Fullscreen mode: Enter/Space on Exit and Previous buttons must not call advancePresentation
      presenting = true
      const exitBtn = container.querySelector<HTMLButtonElement>('[data-testid="presentation-exit-slideshow"]')!
      const prevBtn = container.querySelector<HTMLButtonElement>('[data-testid="presentation-previous-slide"]')!
      for (const btn of [exitBtn, prevBtn]) {
        for (const key of ['Enter', ' ']) {
          const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
          btn.dispatchEvent(ev)
          assert.equal(ev.defaultPrevented, false, `fullscreen ${key} on button must not be prevented`)
        }
      }
      assert.equal(advanceCalls, 0, 'Enter/Space on fullscreen buttons must not trigger advancePresentation')

      // Fullscreen mode: Enter/Space on viewer root still advances presentation
      const viewerRoot = container.querySelector<HTMLElement>('[data-testid="presentation-viewer"]')!
      const enterOnRoot = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      const spaceOnRoot = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
      viewerRoot.dispatchEvent(enterOnRoot)
      viewerRoot.dispatchEvent(spaceOnRoot)
      assert.equal(enterOnRoot.defaultPrevented, true)
      assert.equal(spaceOnRoot.defaultPrevented, true)
      assert.equal(advanceCalls, 2, 'Enter/Space on viewer root in fullscreen must trigger advancePresentation')
    } finally {
      window.removeEventListener('keydown', onKeyDownCapture, true)
      await act(async () => {
        reactRoot.unmount()
      })
    }
  } finally {
    env.cleanup()
  }
}

async function testF5EditableGuardAndCommitOrder() {
  const env = createDomEnv()
  try {
    const { isEditableTarget } = await import(
      '../src/lightweight-office/utils/presentation-viewer-constants'
    )
    const source = fs.readFileSync(viewerSourcePath, 'utf8')

    // Verify source ordering: isEditableTarget(event.target) precedes event.key === 'F5'
    const editableIdx = source.indexOf('if (isEditableTarget(event.target)) return')
    const f5Idx = source.indexOf("if (event.key === 'F5')")
    assert.ok(editableIdx > 0, 'isEditableTarget guard must exist in PresentationViewer.tsx')
    assert.ok(f5Idx > editableIdx, 'F5 handler must be placed after isEditableTarget guard')

    // Verify F5 awaits inline.commit() and checks committed before startPresentation
    const f5Block = source.slice(f5Idx, f5Idx + 360)
    assert.match(f5Block, /await\s+inline\.commit\(\)/, 'F5 must await inline.commit()')
    assert.match(f5Block, /if\s*\(\s*!committed\s*\)\s*return/, 'F5 must abort when inline.commit() returns false')
    assert.match(f5Block, /startPresentation\(fromBeginning\)/, 'F5 must start presentation after commit succeeds')

    // Exercise runtime behavior with JSDOM targets
    const textarea = document.createElement('textarea')
    const viewerRoot = document.createElement('div')
    document.body.append(textarea, viewerRoot)

    assert.equal(isEditableTarget(textarea), true, 'textarea must be recognized as editable target')
    assert.equal(isEditableTarget(viewerRoot), false, 'viewer root must not be recognized as editable target')

    const calls: string[] = []
    let commitResult = false
    const handleKey = async (target: EventTarget, shiftKey: boolean) => {
      if (isEditableTarget(target)) return
      calls.push('commit')
      const committed = await Promise.resolve(commitResult)
      if (!committed) return
      calls.push(`start:${!shiftKey}`)
    }

    await handleKey(textarea, false)
    assert.deepEqual(calls, [], 'F5 inside textarea must not commit or start presentation')

    await handleKey(viewerRoot, false)
    assert.deepEqual(calls, ['commit'], 'F5 must not start presentation when inline.commit() returns false')

    commitResult = true
    await handleKey(viewerRoot, false)
    await handleKey(viewerRoot, true)
    assert.deepEqual(calls, ['commit', 'commit', 'start:true', 'commit', 'start:false'])
  } finally {
    env.cleanup()
  }
}

async function testWheelInlineEditIsolation() {
  const env = createDomEnv()
  try {
    const { isInlineEditWheelTarget } = await loadViewerModule()
    const source = fs.readFileSync(viewerSourcePath, 'utf8')
    assert.match(
      source,
      /const onStageNavigateWheel = \(event: WheelEvent\) => \{\s*if \(isInlineEditWheelTarget\(event\.target\)\) return/,
      'onStageNavigateWheel must return early for inline edit targets',
    )

    const stage = document.createElement('main')
    stage.innerHTML = `
      <div class="presentation-slide-host"><div id="slide-body">Slide</div></div>
      <div data-presentation-inline-edit>
        <textarea id="inline-textarea">Line 1\nLine 2\nLine 3</textarea>
      </div>
    `
    document.body.appendChild(stage)

    const inlineWrapper = stage.querySelector('[data-presentation-inline-edit]')!
    const inlineTextarea = stage.querySelector('#inline-textarea')!
    const slideBody = stage.querySelector('#slide-body')!

    assert.equal(isInlineEditWheelTarget(inlineWrapper), true)
    assert.equal(isInlineEditWheelTarget(inlineTextarea), true)
    assert.equal(isInlineEditWheelTarget(slideBody), false)
    assert.equal(isInlineEditWheelTarget(stage), false)

    // Dispatch WheelEvent on inline textarea vs stage
    let navigated = 0
    stage.addEventListener('wheel', (event) => {
      if (isInlineEditWheelTarget(event.target)) return
      if (Math.abs(event.deltaY) >= 32) navigated += 1
    })

    inlineTextarea.dispatchEvent(new WheelEvent('wheel', { deltaY: 64, bubbles: true }))
    assert.equal(navigated, 0, 'wheel inside [data-presentation-inline-edit] must not trigger slide navigation')

    slideBody.dispatchEvent(new WheelEvent('wheel', { deltaY: 64, bubbles: true }))
    assert.equal(navigated, 1, 'wheel on slide outside inline edit box must trigger slide navigation')
  } finally {
    env.cleanup()
  }
}

async function testThumbnailScaleNotOverwrittenOnRerender() {
  const env = createDomEnv()
  try {
    const {
      buildThumbnailPaneStyle,
      measureThumbnailPaneScale,
    } = await loadViewerModule()
    const { estimatedThumbnailScale, THUMBNAIL_RENDER_WIDTH } = await import(
      '../src/lightweight-office/utils/presentation-viewer-constants'
    )
    const { act, createElement, useEffect, useRef, useState } = await import('react')
    const { createRoot } = await import('react-dom/client')

    // 1. buildThumbnailPaneStyle must only manage width, never --presentation-thumbnail-scale
    const paneStyle = buildThumbnailPaneStyle(260)
    assert.equal(paneStyle.width, 260)
    assert.equal('--presentation-thumbnail-scale' in paneStyle, false, 'thumbnailPaneStyle must not write --presentation-thumbnail-scale')

    const source = fs.readFileSync(viewerSourcePath, 'utf8')
    assert.ok(
      !source.includes("'--presentation-thumbnail-scale': String(estimatedThumbnailScale"),
      'PresentationViewer.tsx must not inline estimatedThumbnailScale into thumbnailPaneStyle',
    )

    // 2. Simulate 260px pane with 8px scrollbar -> frame.clientWidth = 212
    const measuredExpected = 212 / THUMBNAIL_RENDER_WIDTH // 0.5698924731...
    const estimatedWrong = estimatedThumbnailScale(260) // 220 / 372 = 0.5913978494...
    assert.ok(Math.abs(measuredExpected - estimatedWrong) > 0.02)

    const paneBox: { el: HTMLElement | null } = { el: null }
    let setWidthExternal!: (next: number) => void

    function ThumbnailPaneHarness() {
      const paneRef = useRef<HTMLElement>(null)
      const [width, setWidth] = useState(260)
      setWidthExternal = setWidth

      useEffect(() => {
        const pane = paneRef.current
        if (!pane) return
        const updateScale = () => {
          pane.style.setProperty(
            '--presentation-thumbnail-scale',
            String(measureThumbnailPaneScale(pane, width)),
          )
        }
        updateScale()
        const observer = new ResizeObserver(updateScale)
        observer.observe(pane)
        return () => observer.disconnect()
      }, [width])

      return createElement(
        'aside',
        {
          ref: (node: HTMLElement | null): void => {
            (paneRef as { current: HTMLElement | null }).current = node
            paneBox.el = node
            if (node) {
              Object.defineProperty(node, 'clientWidth', { value: 260, configurable: true })
            }
          },
          style: buildThumbnailPaneStyle(width),
        },
        createElement('span', {
          className: 'presentation-thumbnail-frame',
          ref: (node: HTMLElement | null): void => {
            if (node) {
              Object.defineProperty(node, 'clientWidth', { value: 212, configurable: true })
            }
          },
        }),
      )
    }

    const container = document.getElementById('root')!
    const reactRoot = createRoot(container)
    await act(async () => {
      reactRoot.render(createElement(ThumbnailPaneHarness))
    })

    assert.ok(paneBox.el)
    const initialScale = Number(paneBox.el.style.getPropertyValue('--presentation-thumbnail-scale'))
    assert.ok(
      Math.abs(initialScale - measuredExpected) < 1e-9,
      `initial scale (${initialScale}) must equal measured (${measuredExpected})`,
    )

    // Simulate drag-release calling setThumbnailPaneWidth(260) (and also width update + rerender)
    await act(async () => {
      setWidthExternal(261)
    })
    await act(async () => {
      setWidthExternal(260)
    })

    const afterRerenderScale = Number(paneBox.el.style.getPropertyValue('--presentation-thumbnail-scale'))
    assert.ok(
      Math.abs(afterRerenderScale - measuredExpected) < 1e-9,
      `scale after rerender (${afterRerenderScale}) must remain measured (${measuredExpected}), not estimated (${estimatedWrong})`,
    )

    await act(async () => {
      reactRoot.unmount()
    })
  } finally {
    env.cleanup()
  }
}

function testReducedMotionCssRulesAndSpecificity() {
  const css = fs.readFileSync(viewerCssPath, 'utf8')
  const env = createDomEnv()
  try {
    const mediaStart = css.indexOf('@media (prefers-reduced-motion: reduce)')
    assert.ok(mediaStart >= 0, 'presentation-viewer.css must contain @media (prefers-reduced-motion: reduce)')

    // Extract balanced @media block
    const openBrace = css.indexOf('{', mediaStart)
    let depth = 0
    let mediaEnd = -1
    for (let i = openBrace; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1
      else if (css[i] === '}') {
        depth -= 1
        if (depth === 0) {
          mediaEnd = i
          break
        }
      }
    }
    assert.ok(mediaEnd > openBrace, 'reduced-motion media block must be balanced')
    const reducedMotionBody = css.slice(openBrace + 1, mediaEnd)
    const baseCss = css.slice(0, mediaStart)

    // 1. Verify .presentation-animation-target--exit rule in reduced-motion block
    const exitRuleMatch = /\.presentation-animation-target--exit\s*\{([^}]*)\}/.exec(reducedMotionBody)
    assert.ok(exitRuleMatch, 'reduced-motion block must include .presentation-animation-target--exit')
    const exitDecls = exitRuleMatch[1]
    assert.match(exitDecls, /animation\s*:\s*none\s*;/, '--exit reduced-motion rule must set animation: none')
    assert.match(exitDecls, /visibility\s*:\s*hidden\s*!important\s*;/, '--exit reduced-motion rule must set visibility: hidden !important')
    assert.match(exitDecls, /opacity\s*:\s*0\s*!important\s*;/, '--exit reduced-motion rule must set opacity: 0 !important')

    // 2. Collect all slide-transition animation: none selectors in reduced-motion block
    const reducedTransitionSelectors: string[] = []
    const ruleRegex = /([^{}]+)\{([^{}]+)\}/g
    for (const match of reducedMotionBody.matchAll(ruleRegex)) {
      const selectors = match[1].split(',').map((s) => s.trim()).filter(Boolean)
      const body = match[2]
      if (/animation\s*:\s*none\s*;/.test(body)) {
        for (const sel of selectors) {
          if (sel.includes('.presentation-slide-host--changing')) {
            reducedTransitionSelectors.push(sel)
          }
        }
      }
    }
    assert.ok(reducedTransitionSelectors.length > 0, 'reduced-motion must reset .presentation-slide-host--changing transitions')

    // Confirm at least one (0,3,1) selector exists
    const maxReducedSpec = reducedTransitionSelectors
      .map(computeSelectorSpecificity)
      .sort((a, b) => compareSpecificity(b, a))[0]
    assert.ok(
      compareSpecificity(maxReducedSpec, [0, 3, 1]) >= 0,
      `reduced-motion slide-transition reset specificity (${maxReducedSpec.join(',')}) must be >= (0,3,1)`,
    )

    // 3. Verify every base .presentation-slide-host--changing rule is overridden with >= specificity
    const transitionScenarios: Array<{ transition?: string; direction?: string }> = [
      {},
      { transition: 'push', direction: 'next' },
      { transition: 'cover', direction: 'next' },
      { transition: 'push', direction: 'previous' },
      { transition: 'uncover', direction: 'previous' },
      { transition: 'wipe', direction: 'next' },
      { transition: 'wipe', direction: 'previous' },
      { transition: 'split' },
    ]

    const baseTransitionSelectors: string[] = []
    for (const match of baseCss.matchAll(ruleRegex)) {
      const selectors = match[1].split(',').map((s) => s.trim()).filter(Boolean)
      const body = match[2]
      if (/animation(?:-name)?\s*:/.test(body)) {
        for (const sel of selectors) {
          if (sel.includes('.presentation-slide-host--changing')) {
            baseTransitionSelectors.push(sel)
          }
        }
      }
    }
    assert.ok(baseTransitionSelectors.length >= 7, 'expected all base slide transition rules to be parsed')

    for (const scenario of transitionScenarios) {
      const host = document.createElement('div')
      host.className = 'presentation-slide-host presentation-slide-host--changing'
      if (scenario.transition) host.setAttribute('data-slide-transition', scenario.transition)
      if (scenario.direction) host.setAttribute('data-slide-direction', scenario.direction)
      const child = document.createElement('div')
      host.appendChild(child)
      document.body.appendChild(host)

      const matchedBaseSpecs = baseTransitionSelectors
        .filter((sel) => child.matches(sel))
        .map(computeSelectorSpecificity)
      const matchedReducedSpecs = reducedTransitionSelectors
        .filter((sel) => child.matches(sel))
        .map(computeSelectorSpecificity)

      assert.ok(matchedBaseSpecs.length > 0, `scenario ${JSON.stringify(scenario)} must match base rule`)
      assert.ok(matchedReducedSpecs.length > 0, `scenario ${JSON.stringify(scenario)} must match reduced-motion rule`)

      const highestBase = matchedBaseSpecs.sort((a, b) => compareSpecificity(b, a))[0]
      const highestReduced = matchedReducedSpecs.sort((a, b) => compareSpecificity(b, a))[0]
      assert.ok(
        compareSpecificity(highestReduced, highestBase) >= 0,
        `reduced-motion specificity (${highestReduced.join(',')}) must be >= base (${highestBase.join(',')}) for ${JSON.stringify(scenario)}`,
      )
      host.remove()
    }
  } finally {
    env.cleanup()
  }
}

async function testPresentingModalEscapeAndPlatformModifierGuards() {
  const env = createDomEnv()
  try {
    const source = fs.readFileSync(viewerSourcePath, 'utf8')
    const keydownStart = source.indexOf('const onKeyDown = (event: KeyboardEvent) => {')
    assert.ok(keydownStart > 0, 'PresentationViewer must define capture-phase onKeyDown')
    const keydownEnd = source.indexOf("window.addEventListener('keydown', onKeyDown, true)", keydownStart)
    assert.ok(keydownEnd > keydownStart, 'PresentationViewer must attach capture-phase window keydown listener')
    const keydownBlock = source.slice(keydownStart, keydownEnd)

    // 1. Structural contracts on PresentationViewer capture-phase keydown handler
    assert.doesNotMatch(
      source,
      /document\.querySelector\(\s*['"]\[role="dialog"\]\[aria-modal="true"\]['"]\s*\)/,
      'PresentationViewer must use shared hasOpenModalDialog() instead of raw document.querySelector',
    )
    const modalGuardIdx = keydownBlock.indexOf('if (hasOpenModalDialog()) return')
    const escapePresentingIdx = keydownBlock.indexOf("if (event.key === 'Escape' && isPresenting)")
    assert.ok(modalGuardIdx > 0, 'PresentationViewer capture keydown must check hasOpenModalDialog()')
    assert.ok(
      escapePresentingIdx > modalGuardIdx,
      'hasOpenModalDialog() guard must precede Escape stopPresentation() handling',
    )
    const editableMatches = keydownBlock.match(/if\s*\(\s*isEditableTarget\(event\.target\)\s*\)\s*return/g) ?? []
    assert.equal(
      editableMatches.length,
      1,
      'PresentationViewer capture keydown must not contain duplicate isEditableTarget dead guards',
    )
    assert.match(
      keydownBlock,
      /isMacPlatform\(\)\s*\?\s*event\.metaKey\s*&&\s*!event\.ctrlKey\s*:\s*event\.ctrlKey\s*&&\s*!event\.metaKey/,
      'PresentationViewer slide reorder must use platform primary modifier check via isMacPlatform()',
    )

    // 2. Runtime behavior: presenting mode + open useModalDialog -> Escape closes modal, not presentation
    const { hasOpenModalDialog, useModalDialog } = await import('../src/lib/use-modal-dialog')
    const { isMacPlatform } = await import('../src/lib/office-shortcuts')
    const { act, createElement, useState } = await import('react')
    const { createRoot } = await import('react-dom/client')

    let modalCloseCalls = 0
    let stopPresentationCalls = 0
    const moveSlideCalls: Array<[number, number]> = []
    let isPresenting = true
    let setModalOpenRef: ((open: boolean) => void) | null = null

    function TestModalHost() {
      const [open, setOpen] = useState(true)
      setModalOpenRef = setOpen
      const dialogRef = useModalDialog<HTMLDivElement>({
        open,
        onClose: () => {
          modalCloseCalls += 1
          setOpen(false)
        },
        initialFocus: 'first',
      })
      if (!open) return null
      return createElement(
        'div',
        { ref: dialogRef, role: 'dialog', 'aria-modal': 'true', tabIndex: -1, id: 'presenting-modal' },
        createElement('button', { type: 'button', id: 'modal-close-btn' }, 'Close'),
      )
    }

    const viewerRoot = document.createElement('div')
    viewerRoot.id = 'presentation-root'
    viewerRoot.tabIndex = -1
    document.body.appendChild(viewerRoot)

    const onCaptureKeyDown = (event: KeyboardEvent) => {
      if (hasOpenModalDialog()) return
      if (event.key === 'Escape' && isPresenting) {
        event.preventDefault()
        stopPresentationCalls += 1
        return
      }
      const hasPrimaryModifier = isMacPlatform()
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey
      if (hasPrimaryModifier && !event.altKey && !isPresenting) {
        if (event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          event.preventDefault()
          const targetIndex = event.key === 'ArrowUp' ? 0 : 2
          moveSlideCalls.push([1, targetIndex])
          return
        }
      }
    }

    window.addEventListener('keydown', onCaptureKeyDown, true)
    const reactRoot = createRoot(document.getElementById('root')!)
    try {
      await act(async () => {
        reactRoot.render(createElement(TestModalHost))
      })

      const modalButton = document.getElementById('modal-close-btn')!
      assert.ok(modalButton, 'modal button must be mounted')
      modalButton.focus()

      // Escape while modal is open in presenting mode closes modal first, never stops presentation
      await act(async () => {
        modalButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      assert.equal(modalCloseCalls, 1, 'Escape must close top-most modal dialog once')
      assert.equal(stopPresentationCalls, 0, 'Escape while modal is open must not call stopPresentation')
      assert.equal(hasOpenModalDialog(), false, 'modal dialog should be closed after Escape')

      // Second Escape after modal is closed stops presentation
      const secondEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      viewerRoot.dispatchEvent(secondEsc)
      assert.equal(secondEsc.defaultPrevented, true)
      assert.equal(stopPresentationCalls, 1, 'Escape after modal closes must call stopPresentation')

      // 3. Platform primary modifier check for slide reordering (non-presenting mode)
      isPresenting = false
      assert.ok(setModalOpenRef)

      Object.defineProperty(env.dom.window.navigator, 'platform', { value: 'MacIntel', configurable: true })
      Object.defineProperty(env.dom.window.navigator, 'userAgent', { value: 'Macintosh', configurable: true })

      const macCtrlShiftUp = new KeyboardEvent('keydown', {
        key: 'ArrowUp',
        ctrlKey: true,
        shiftKey: true,
        metaKey: false,
        bubbles: true,
        cancelable: true,
      })
      viewerRoot.dispatchEvent(macCtrlShiftUp)
      assert.equal(macCtrlShiftUp.defaultPrevented, false, 'macOS physical Ctrl+Shift+ArrowUp must not preventDefault')
      assert.deepEqual(moveSlideCalls, [], 'macOS physical Ctrl+Shift+ArrowUp must not trigger moveSlide')

      const macCmdShiftUp = new KeyboardEvent('keydown', {
        key: 'ArrowUp',
        metaKey: true,
        shiftKey: true,
        ctrlKey: false,
        bubbles: true,
        cancelable: true,
      })
      viewerRoot.dispatchEvent(macCmdShiftUp)
      assert.equal(macCmdShiftUp.defaultPrevented, true, 'macOS Cmd+Shift+ArrowUp must preventDefault')
      assert.deepEqual(moveSlideCalls, [[1, 0]], 'macOS Cmd+Shift+ArrowUp must trigger moveSlide')

      // Windows/Linux: Ctrl+Shift+ArrowUp triggers moveSlide, Meta+Shift+ArrowUp does not
      Object.defineProperty(env.dom.window.navigator, 'platform', { value: 'Win32', configurable: true })
      Object.defineProperty(env.dom.window.navigator, 'userAgent', { value: 'Windows NT 10.0', configurable: true })
      moveSlideCalls.length = 0

      const winMetaShiftUp = new KeyboardEvent('keydown', {
        key: 'ArrowUp',
        metaKey: true,
        shiftKey: true,
        ctrlKey: false,
        bubbles: true,
        cancelable: true,
      })
      viewerRoot.dispatchEvent(winMetaShiftUp)
      assert.equal(winMetaShiftUp.defaultPrevented, false, 'Windows Meta+Shift+ArrowUp must not preventDefault')
      assert.deepEqual(moveSlideCalls, [], 'Windows Meta+Shift+ArrowUp must not trigger moveSlide')

      const winCtrlShiftUp = new KeyboardEvent('keydown', {
        key: 'ArrowUp',
        ctrlKey: true,
        shiftKey: true,
        metaKey: false,
        bubbles: true,
        cancelable: true,
      })
      viewerRoot.dispatchEvent(winCtrlShiftUp)
      assert.equal(winCtrlShiftUp.defaultPrevented, true, 'Windows Ctrl+Shift+ArrowUp must preventDefault')
      assert.deepEqual(moveSlideCalls, [[1, 0]], 'Windows Ctrl+Shift+ArrowUp must trigger moveSlide')
    } finally {
      window.removeEventListener('keydown', onCaptureKeyDown, true)
      await act(async () => {
        reactRoot.unmount()
      })
      viewerRoot.remove()
    }
  } finally {
    env.cleanup()
  }
}

async function main() {
  await testKeyboardInteractiveGuardsAndSidebarTabs()
  await testF5EditableGuardAndCommitOrder()
  await testPresentingModalEscapeAndPlatformModifierGuards()
  await testWheelInlineEditIsolation()
  await testThumbnailScaleNotOverwrittenOnRerender()
  testReducedMotionCssRulesAndSpecificity()
  console.log('Presentation viewer interactions, thumbnail scale, and reduced-motion checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
