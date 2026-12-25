import { Profiler, StrictMode, type ProfilerOnRenderCallback } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { APP_THEME_EVENT } from '@/lib/theme'
import { FileHoverCard, fileHoverCardBoxShadow } from './FileHoverCard'

declare global {
  interface Window {
    __HOVER_CARD_METRICS__?: HoverCardMetrics
    __RUN_HOVER_CARD_PERF_TESTS__?: () => Promise<HoverCardTestReport>
  }
}

declare const __HOVER_CARD_BROWSER_BUNDLE__: boolean | undefined

interface HoverCardMetrics {
  activeThemeListeners: number
  totalThemeListenerAdds: number
  activeMutationObservers: number
  totalMutationObserverCreates: number
  totalMutationObserverDisconnects: number
  rafRequests: number
  rafCancels: number
}

interface HoverCardTestReport {
  idle200: {
    activeThemeListeners: number
    activeMutationObservers: number
    closedCardRerendersOnToggle: number
  }
  sharedOpenPair: {
    activeThemeListenersWhileOneOpen: number
    activeMutationObserversWhileOneOpen: number
    activeThemeListenersWhileTwoOpen: number
    activeMutationObserversWhileTwoOpen: number
    activeThemeListenersAfterBothClosed: number
    activeMutationObserversAfterBothClosed: number
  }
  scrollResizeThrottle: {
    eventsDispatched: number
    rafRequestsDuringBurst: number
    measureCallsDuringBurstFrame: number
    rendersDuringUnchangedBurst: number
    pendingRafCanceledOnClose: boolean
  }
  openThemeSync: {
    initialTheme: string | null
    initialBoxShadow: string
    darkThemeAfterClassMutation: string | null
    darkBoxShadowAfterClassMutation: string
    expectedLightBoxShadow: string
    expectedDarkBoxShadow: string
    firstFrameThemeWhenOpenedInDark: string | null
  }
}

function nextTick(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

function dispatchMouseEnter(el: Element): void {
  el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }))
  el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false, cancelable: true }))
}

function dispatchMouseLeave(el: Element): void {
  el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, cancelable: true }))
  el.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false, cancelable: true }))
}

function installBrowserMetrics(themeEventName: string): HoverCardMetrics {
  if (window.__HOVER_CARD_METRICS__) {
    return window.__HOVER_CARD_METRICS__
  }
  const metrics: HoverCardMetrics = {
    activeThemeListeners: 0,
    totalThemeListenerAdds: 0,
    activeMutationObservers: 0,
    totalMutationObserverCreates: 0,
    totalMutationObserverDisconnects: 0,
    rafRequests: 0,
    rafCancels: 0,
  }
  window.__HOVER_CARD_METRICS__ = metrics

  const activeListenerSet = new Set<EventListenerOrEventListenerObject>()
  const origAdd = window.addEventListener.bind(window)
  const origRemove = window.removeEventListener.bind(window)

  window.addEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (type === themeEventName && listener && !activeListenerSet.has(listener)) {
      activeListenerSet.add(listener)
      metrics.activeThemeListeners = activeListenerSet.size
      metrics.totalThemeListenerAdds += 1
    }
    if (listener) {
      return origAdd(type, listener, options)
    }
  }

  window.removeEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) {
    if (type === themeEventName && listener && activeListenerSet.has(listener)) {
      activeListenerSet.delete(listener)
      metrics.activeThemeListeners = activeListenerSet.size
    }
    if (listener) {
      return origRemove(type, listener, options)
    }
  }

  const NativeMutationObserver = window.MutationObserver
  class TrackedMutationObserver extends NativeMutationObserver {
    #observing = false
    constructor(callback: MutationCallback) {
      super(callback)
      metrics.totalMutationObserverCreates += 1
    }
    override observe(target: Node, options?: MutationObserverInit): void {
      if (!this.#observing) {
        this.#observing = true
        metrics.activeMutationObservers += 1
      }
      super.observe(target, options)
    }
    override disconnect(): void {
      if (this.#observing) {
        this.#observing = false
        metrics.activeMutationObservers -= 1
        metrics.totalMutationObserverDisconnects += 1
      }
      super.disconnect()
    }
  }
  window.MutationObserver = TrackedMutationObserver

  const origRaf = window.requestAnimationFrame.bind(window)
  const origCancelRaf = window.cancelAnimationFrame.bind(window)
  window.requestAnimationFrame = (cb: FrameRequestCallback) => {
    metrics.rafRequests += 1
    return origRaf(cb)
  }
  window.cancelAnimationFrame = (id: number) => {
    metrics.rafCancels += 1
    return origCancelRaf(id)
  }

  return metrics
}

async function runBrowserSuite(): Promise<HoverCardTestReport> {
  const metrics = installBrowserMetrics(APP_THEME_EVENT)

  const mountContainer = (): { container: HTMLDivElement; root: Root } => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    return { container, root: createRoot(container) }
  }

  const cleanupContainer = async (container: HTMLDivElement, root: Root): Promise<void> => {
    root.unmount()
    await nextTick(20)
    container.remove()
  }

  // 1. 200 closed FileHoverCard instances: 0 observers, 0 theme listeners, 0 re-renders on toggle.
  let idle200Report: HoverCardTestReport['idle200']
  {
    document.documentElement.classList.remove('dark')
    const { container, root } = mountContainer()
    let cardUpdateCommits = 0
    const onRender: ProfilerOnRenderCallback = (_id, phase) => {
      if (phase === 'update') {
        cardUpdateCommits += 1
      }
    }

    const items = Array.from({ length: 200 }, (_, i) => i)
    root.render(
      <StrictMode>
        <div>
          {items.map((i) => (
            <Profiler key={i} id={`closed-card-${i}`} onRender={onRender}>
              <FileHoverCard openDelay={10} closeDelay={10} content={<span>File {i}</span>}>
                <button type="button">Row {i}</button>
              </FileHoverCard>
            </Profiler>
          ))}
        </div>
      </StrictMode>,
    )
    await nextTick(40)

    const activeThemeListeners = metrics.activeThemeListeners
    const activeMutationObservers = metrics.activeMutationObservers

    cardUpdateCommits = 0
    document.documentElement.classList.add('dark')
    window.dispatchEvent(new CustomEvent(APP_THEME_EVENT, { detail: 'dark' }))
    await nextTick(40)
    document.documentElement.classList.remove('dark')
    window.dispatchEvent(new CustomEvent(APP_THEME_EVENT, { detail: 'light' }))
    await nextTick(40)

    idle200Report = {
      activeThemeListeners,
      activeMutationObservers,
      closedCardRerendersOnToggle: cardUpdateCommits,
    }

    await cleanupContainer(container, root)
  }

  // 2. Opening two cards shares 1 MutationObserver and 1 app-theme-change listener; closing both disconnects them.
  let sharedOpenPairReport: HoverCardTestReport['sharedOpenPair']
  {
    document.documentElement.classList.remove('dark')
    const { container, root } = mountContainer()
    root.render(
      <div>
        <FileHoverCard openDelay={0} closeDelay={0} content={<span>Card A</span>}>
          <button type="button" data-testid="trigger-a">Trigger A</button>
        </FileHoverCard>
        <FileHoverCard openDelay={0} closeDelay={0} content={<span>Card B</span>}>
          <button type="button" data-testid="trigger-b">Trigger B</button>
        </FileHoverCard>
      </div>,
    )
    await nextTick(30)

    const triggerA = container.querySelector('[data-testid="trigger-a"]')!.parentElement!
    const triggerB = container.querySelector('[data-testid="trigger-b"]')!.parentElement!

    dispatchMouseEnter(triggerA)
    await nextTick(30)
    const activeThemeListenersWhileOneOpen = metrics.activeThemeListeners
    const activeMutationObserversWhileOneOpen = metrics.activeMutationObservers

    dispatchMouseEnter(triggerB)
    await nextTick(30)
    const activeThemeListenersWhileTwoOpen = metrics.activeThemeListeners
    const activeMutationObserversWhileTwoOpen = metrics.activeMutationObservers

    dispatchMouseLeave(triggerA)
    dispatchMouseLeave(triggerB)
    await nextTick(30)
    const activeThemeListenersAfterBothClosed = metrics.activeThemeListeners
    const activeMutationObserversAfterBothClosed = metrics.activeMutationObservers

    sharedOpenPairReport = {
      activeThemeListenersWhileOneOpen,
      activeMutationObserversWhileOneOpen,
      activeThemeListenersWhileTwoOpen,
      activeMutationObserversWhileTwoOpen,
      activeThemeListenersAfterBothClosed,
      activeMutationObserversAfterBothClosed,
    }

    await cleanupContainer(container, root)
  }

  // 3. Bursting scroll and resize events while open schedules at most 1 measure per frame and skips unchanged setCoords.
  let scrollResizeThrottleReport: HoverCardTestReport['scrollResizeThrottle']
  {
    document.documentElement.classList.remove('dark')
    const { container, root } = mountContainer()
    let renders = 0
    const onRender: ProfilerOnRenderCallback = (_id, phase) => {
      if (phase === 'update') {
        renders += 1
      }
    }

    root.render(
      <Profiler id="throttle-card" onRender={onRender}>
        <FileHoverCard openDelay={0} closeDelay={0} content={<span>Throttle Card</span>}>
          <button type="button" data-testid="trigger-throttle" style={{ position: 'fixed', top: 100, left: 40, width: 120, height: 28 }}>
            Trigger Throttle
          </button>
        </FileHoverCard>
      </Profiler>,
    )
    await nextTick(30)

    const trigger = container.querySelector('[data-testid="trigger-throttle"]')!.parentElement!
    dispatchMouseEnter(trigger)
    await nextTick(30)
    await nextFrame()
    await nextFrame()

    // Count trigger.getBoundingClientRect calls as a proxy for measure() invocations.
    let triggerRectCalls = 0
    const origGetRect = trigger.getBoundingClientRect.bind(trigger)
    trigger.getBoundingClientRect = () => {
      triggerRectCalls += 1
      return origGetRect()
    }

    const rafBefore = metrics.rafRequests
    renders = 0
    const eventsDispatched = 20
    for (let i = 0; i < 10; i += 1) {
      window.dispatchEvent(new Event('scroll'))
      window.dispatchEvent(new Event('resize'))
    }
    const rafRequestsDuringBurst = metrics.rafRequests - rafBefore

    // Flush the single animation frame and verify measure() ran at most once and caused 0 re-renders.
    await nextFrame()
    await nextTick(20)
    const measureCallsDuringBurstFrame = triggerRectCalls
    const rendersDuringUnchangedBurst = renders

    // Verify closing while a rAF is pending cancels the frame.
    const cancelsBefore = metrics.rafCancels
    window.dispatchEvent(new Event('scroll'))
    dispatchMouseLeave(trigger)
    await nextTick(30)
    const pendingRafCanceledOnClose = metrics.rafCancels > cancelsBefore

    scrollResizeThrottleReport = {
      eventsDispatched,
      rafRequestsDuringBurst,
      measureCallsDuringBurstFrame,
      rendersDuringUnchangedBurst,
      pendingRafCanceledOnClose,
    }

    await cleanupContainer(container, root)
  }

  // 4. Toggling document.documentElement class 'dark' updates data-theme & boxShadow immediately,
  //    and opening a card while already in dark mode paints dark on its first frame.
  let openThemeSyncReport: HoverCardTestReport['openThemeSync']
  {
    document.documentElement.classList.remove('dark')
    const { container, root } = mountContainer()
    root.render(
      <FileHoverCard openDelay={0} closeDelay={0} content={<span>Theme Sync Card</span>}>
        <button type="button" data-testid="trigger-theme">Trigger Theme</button>
      </FileHoverCard>,
    )
    await nextTick(30)

    const trigger = container.querySelector('[data-testid="trigger-theme"]')!.parentElement!
    dispatchMouseEnter(trigger)
    await nextTick(30)

    const tooltip = document.body.querySelector('[role="tooltip"]') as HTMLElement | null
    if (!tooltip) {
      throw new Error('Expected open tooltip element in document.body')
    }

    const initialTheme = tooltip.getAttribute('data-theme')
    const initialBoxShadow = tooltip.style.boxShadow

    // Mutate <html> class directly without dispatching APP_THEME_EVENT to test MutationObserver path.
    document.documentElement.classList.add('dark')
    await nextTick(30)

    const darkThemeAfterClassMutation = tooltip.getAttribute('data-theme')
    const darkBoxShadowAfterClassMutation = tooltip.style.boxShadow

    // Close and re-open while dark mode is active to verify first painted frame matches dark theme.
    dispatchMouseLeave(trigger)
    await nextTick(30)
    dispatchMouseEnter(trigger)
    await nextTick(30)

    const reopenedTooltip = document.body.querySelector('[role="tooltip"]') as HTMLElement | null
    const firstFrameThemeWhenOpenedInDark = reopenedTooltip?.getAttribute('data-theme') ?? null

    // Normalize expected boxShadow via a temp element because browsers canonicalize color formatting.
    const probe = document.createElement('div')
    probe.style.boxShadow = fileHoverCardBoxShadow(false)
    const expectedLightBoxShadow = probe.style.boxShadow
    probe.style.boxShadow = fileHoverCardBoxShadow(true)
    const expectedDarkBoxShadow = probe.style.boxShadow

    openThemeSyncReport = {
      initialTheme,
      initialBoxShadow,
      darkThemeAfterClassMutation,
      darkBoxShadowAfterClassMutation,
      expectedLightBoxShadow,
      expectedDarkBoxShadow,
      firstFrameThemeWhenOpenedInDark,
    }

    document.documentElement.classList.remove('dark')
    await cleanupContainer(container, root)
  }

  return {
    idle200: idle200Report,
    sharedOpenPair: sharedOpenPairReport,
    scrollResizeThrottle: scrollResizeThrottleReport,
    openThemeSync: openThemeSyncReport,
  }
}

if (typeof window !== 'undefined') {
  window.__RUN_HOVER_CARD_PERF_TESTS__ = runBrowserSuite
}

async function runNodeEntry(): Promise<void> {
  const [assertMod, path, url, esbuild, playwright] = await Promise.all([
    import('node:assert/strict'),
    import('node:path'),
    import('node:url'),
    import('esbuild'),
    import('@playwright/test'),
  ])
  const assert: typeof import('node:assert/strict') = assertMod.default

  const thisFile = url.fileURLToPath(import.meta.url)
  const repoRoot = path.resolve(path.dirname(thisFile), '../../..')

  const bundled = await esbuild.build({
    entryPoints: [thisFile],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    tsconfig: path.join(repoRoot, 'tsconfig.web.json'),
    external: ['node:*', 'esbuild', '@playwright/test'],
    logOverride: { 'empty-import-meta': 'silent' },
    define: {
      __HOVER_CARD_BROWSER_BUNDLE__: 'true',
      'process.env.NODE_ENV': '"development"',
    },
  })

  const bundleCode = bundled.outputFiles[0].text

  let browser
  try {
    browser = await playwright.chromium.launch({
      headless: true,
      executablePath: process.env.WAE_E2E_CHROMIUM_PATH || undefined,
    })
  } catch {
    browser = await playwright.chromium.launch({
      headless: true,
      executablePath: '/usr/bin/google-chrome',
      args: ['--no-sandbox'],
    })
  }

  try {
    const page = await browser.newPage()
    const consoleErrors: string[] = []
    page.on('pageerror', (err) => consoleErrors.push(String(err)))
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })

    await page.setContent('<!doctype html><html><body></body></html>')
    await page.addScriptTag({ content: bundleCode })

    const report = await page.evaluate(async () => {
      if (!window.__RUN_HOVER_CARD_PERF_TESTS__) {
        throw new Error('Test bundle did not register __RUN_HOVER_CARD_PERF_TESTS__')
      }
      return window.__RUN_HOVER_CARD_PERF_TESTS__()
    })

    const failures: string[] = []
    const check = (name: string, fn: () => void) => {
      try {
        fn()
        console.log(`PASS  ${name}`)
      } catch (err) {
        console.error(`FAIL  ${name}`)
        console.error(err)
        failures.push(name)
      }
    }

    check('200 closed FileHoverCard instances create 0 MutationObservers and 0 app-theme-change listeners', () => {
      assert.equal(report.idle200.activeThemeListeners, 0, 'expected 0 active app-theme-change listeners when 200 cards are closed')
      assert.equal(report.idle200.activeMutationObservers, 0, 'expected 0 active MutationObservers when 200 cards are closed')
      assert.equal(report.idle200.closedCardRerendersOnToggle, 0, 'expected 0 closed FileHoverCard re-renders on theme toggle')
    })

    check('opening two cards shares 1 MutationObserver and 1 app-theme-change listener and disconnects when both close', () => {
      assert.equal(report.sharedOpenPair.activeThemeListenersWhileOneOpen, 1)
      assert.equal(report.sharedOpenPair.activeMutationObserversWhileOneOpen, 1)
      assert.equal(report.sharedOpenPair.activeThemeListenersWhileTwoOpen, 1)
      assert.equal(report.sharedOpenPair.activeMutationObserversWhileTwoOpen, 1)
      assert.equal(report.sharedOpenPair.activeThemeListenersAfterBothClosed, 0)
      assert.equal(report.sharedOpenPair.activeMutationObserversAfterBothClosed, 0)
    })

    check('bursting scroll and resize while open schedules at most 1 measure per frame and skips unchanged setCoords', () => {
      assert.equal(report.scrollResizeThrottle.rafRequestsDuringBurst, 1, 'expected 20 scroll/resize events to coalesce into 1 rAF')
      assert.equal(report.scrollResizeThrottle.measureCallsDuringBurstFrame, 1, 'expected at most 1 measure() call per animation frame')
      assert.equal(report.scrollResizeThrottle.rendersDuringUnchangedBurst, 0, 'expected 0 re-renders when coords are unchanged')
      assert.equal(report.scrollResizeThrottle.pendingRafCanceledOnClose, true, 'expected pending rAF to be canceled on close')
    })

    check('toggling document.documentElement dark class updates open card data-theme and boxShadow immediately', () => {
      assert.equal(report.openThemeSync.initialTheme, 'light')
      assert.equal(report.openThemeSync.initialBoxShadow, report.openThemeSync.expectedLightBoxShadow)
      assert.equal(report.openThemeSync.darkThemeAfterClassMutation, 'dark')
      assert.equal(report.openThemeSync.darkBoxShadowAfterClassMutation, report.openThemeSync.expectedDarkBoxShadow)
      assert.equal(report.openThemeSync.firstFrameThemeWhenOpenedInDark, 'dark')
    })

    check('zero browser console errors during hover card perf suite', () => {
      assert.deepEqual(consoleErrors, [])
    })

    if (failures.length > 0) {
      throw new Error(`${failures.length} FileHoverCard perf assertion(s) failed: ${failures.join(', ')}`)
    }
  } finally {
    await browser.close()
  }
}

if (typeof __HOVER_CARD_BROWSER_BUNDLE__ === 'undefined' && typeof window === 'undefined') {
  runNodeEntry().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
