import assert from 'node:assert/strict'
import React from 'react'
import type { PptxViewer } from '@aiden0z/pptx-renderer'
import { PresentationFileSession } from '../../utils/presentation-file-session'
import { usePresentationSlides } from '../use-presentation-slides'

interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface EffectRecord {
  deps: readonly unknown[] | undefined
  cleanup: (() => void) | void
  pendingCreate: (() => (() => void) | void) | null
}

interface HookHarness<TProps, TResult> {
  readonly current: TResult
  readonly stateCommits: number[]
  render(nextProps?: TProps): TResult
  unmount(): void
}

type ReactSecretInternals = {
  ReactCurrentDispatcher: {
    current: Record<string, unknown> | null
  }
}

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

/**
 * Minimal React 18 hook runner for unit-testing hooks in Node without jsdom.
 * Supports useRef, useState, useCallback, and useEffect (with cleanups on
 * dependency change and unmount).
 */
function renderHook<TProps, TResult>(
  useHook: (props: TProps) => TResult,
  initialProps: TProps,
): HookHarness<TProps, TResult> {
  const internals = (React as unknown as {
    __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: ReactSecretInternals
  }).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED

  let props = initialProps
  let mounted = true
  let cursor = 0
  const slots: unknown[] = []
  const effects: EffectRecord[] = []
  const stateCommits: number[] = []
  let latestResult!: TResult

  const dispatcher = {
    useRef<T>(initialValue: T) {
      const idx = cursor++
      if (idx >= slots.length) {
        slots[idx] = { current: initialValue }
      }
      return slots[idx]
    },
    useState<T>(initialState: T | (() => T)) {
      const idx = cursor++
      if (idx >= slots.length) {
        const value = typeof initialState === 'function'
          ? (initialState as () => T)()
          : initialState
        const setState = (next: T | ((prev: T) => T)) => {
          const prevValue = (slots[idx] as { value: T }).value
          const resolved = typeof next === 'function'
            ? (next as (prev: T) => T)(prevValue)
            : next
          ;(slots[idx] as { value: T }).value = resolved
          if (typeof resolved === 'number') {
            stateCommits.push(resolved)
          }
          if (mounted) {
            render(props)
          }
        }
        slots[idx] = { value, setState }
      }
      const entry = slots[idx] as { value: T; setState: (next: T | ((prev: T) => T)) => void }
      return [entry.value, entry.setState]
    },
    useCallback<T extends (...args: unknown[]) => unknown>(
      callback: T,
      deps?: readonly unknown[],
    ) {
      const idx = cursor++
      const prev = slots[idx] as { callback: T; deps?: readonly unknown[] } | undefined
      if (!prev || depsChanged(prev.deps, deps)) {
        slots[idx] = { callback, deps }
      }
      return (slots[idx] as { callback: T }).callback
    },
    useEffect(create: () => (() => void) | void, deps?: readonly unknown[]) {
      const idx = cursor++
      const prev = slots[idx] as EffectRecord | undefined
      if (!prev) {
        const record: EffectRecord = { deps, cleanup: undefined, pendingCreate: create }
        slots[idx] = record
        effects.push(record)
      } else if (depsChanged(prev.deps, deps)) {
        prev.deps = deps
        prev.pendingCreate = create
      }
    },
  }

  function flushEffects() {
    for (const effect of effects) {
      if (effect.pendingCreate) {
        const create = effect.pendingCreate
        effect.pendingCreate = null
        if (typeof effect.cleanup === 'function') {
          effect.cleanup()
        }
        effect.cleanup = create()
      }
    }
  }

  function render(nextProps: TProps = props): TResult {
    props = nextProps
    cursor = 0
    const prevDispatcher = internals.ReactCurrentDispatcher.current
    internals.ReactCurrentDispatcher.current = dispatcher
    try {
      latestResult = useHook(props)
    } finally {
      internals.ReactCurrentDispatcher.current = prevDispatcher
    }
    flushEffects()
    return latestResult
  }

  render(initialProps)

  return {
    get current() {
      return latestResult
    },
    stateCommits,
    render,
    unmount() {
      if (!mounted) return
      mounted = false
      for (const effect of effects) {
        if (typeof effect.cleanup === 'function') {
          effect.cleanup()
          effect.cleanup = undefined
        }
      }
    },
  }
}

interface MockHost {
  dataset: Record<string, string>
  style: {
    props: Record<string, string>
    setProperty: (name: string, value: string) => void
  }
  classList: {
    classes: Set<string>
    remove: (...tokens: string[]) => void
    add: (...tokens: string[]) => void
  }
  offsetWidth: number
  querySelector: () => null
  animateCalls: Array<{ direction: string; transition: string }>
}

function createMockHost(): MockHost {
  const animateCalls: Array<{ direction: string; transition: string }> = []
  const dataset: Record<string, string> = {}
  const classes = new Set<string>()
  const props: Record<string, string> = {}
  return {
    dataset,
    style: {
      props,
      setProperty(name: string, value: string) {
        props[name] = value
      },
    },
    classList: {
      classes,
      remove(...tokens: string[]) {
        for (const t of tokens) classes.delete(t)
      },
      add(...tokens: string[]) {
        for (const t of tokens) classes.add(t)
        if (tokens.includes('presentation-slide-host--changing')) {
          animateCalls.push({
            direction: dataset.slideDirection ?? '',
            transition: dataset.slideTransition ?? '',
          })
        }
      },
    },
    offsetWidth: 0,
    querySelector: () => null,
    animateCalls,
  }
}

function installBrowserStubs() {
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  const prevHtmlElement = globalThis.HTMLElement
  let nextId = 1
  globalThis.requestAnimationFrame = () => nextId++
  globalThis.cancelAnimationFrame = () => {}
  if (typeof globalThis.HTMLElement === 'undefined') {
    ;(globalThis as unknown as { HTMLElement: unknown }).HTMLElement = class MockHTMLElement {}
  }
  return () => {
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
    ;(globalThis as unknown as { HTMLElement: unknown }).HTMLElement = prevHtmlElement
  }
}

interface MockViewerHandle {
  viewer: PptxViewer
  slideXmlReads: number[]
  setCurrentSlideIndex(index: number): void
}

function createMockViewer(
  slideCount: number,
  onGoToSlide: (index: number) => Promise<void>,
): MockViewerHandle {
  let currentIndex = 0
  const slideXmlReads: number[] = []
  const slides = Array.from({ length: slideCount }, (_, slideIdx) => ({
    get sourceXml() {
      slideXmlReads.push(slideIdx)
      return ''
    },
  }))

  const viewer = {
    slideCount,
    get currentSlideIndex() {
      return currentIndex
    },
    presentationData: { slides },
    goToSlide: onGoToSlide,
    destroy: () => {},
  } as unknown as PptxViewer

  return {
    viewer,
    slideXmlReads,
    setCurrentSlideIndex(index: number) {
      currentIndex = index
    },
  }
}

async function testOutOfOrderGoToSlideIgnoresStaleResolution() {
  const restoreRaf = installBrowserStubs()
  try {
    const file = new PresentationFileSession('/workspace/deck.pptx')
    const isPresentingRef = { current: false }
    const harness = renderHook(usePresentationSlides, {
      file,
      contentRevision: 0,
      retryToken: 0,
      isPresentingRef,
    })

    const slide2 = createDeferred<void>()
    const slide5 = createDeferred<void>()
    const mockHost = createMockHost()
    const mockViewer = createMockViewer(10, (index) => {
      if (index === 2) return slide2.promise
      if (index === 5) return slide5.promise
      return Promise.resolve()
    })

    ;(harness.current.slideHostRef as { current: HTMLDivElement | null }).current =
      mockHost as unknown as HTMLDivElement
    harness.current.viewerRef.current = mockViewer.viewer

    // Start slow navigation to Slide 2, then fast navigation to Slide 5
    const nav2 = harness.current.goToSlide(2)
    const nav5 = harness.current.goToSlide(5)

    // Resolve Slide 5 first
    mockViewer.setCurrentSlideIndex(5)
    slide5.resolve()
    await nav5

    assert.equal(harness.current.currentSlide, 5)
    assert.equal(mockHost.animateCalls.length, 1)
    assert.deepEqual(mockViewer.slideXmlReads.filter((idx) => idx !== 5), [])

    const readsAfterSlide5 = mockViewer.slideXmlReads.length

    // Now resolve stale Slide 2
    slide2.resolve()
    await nav2

    // currentSlide must remain 5 and Slide 2's stale post-await work must not run
    assert.equal(harness.current.currentSlide, 5)
    assert.equal(mockHost.animateCalls.length, 1)
    assert.equal(mockViewer.slideXmlReads.length, readsAfterSlide5)
    assert.ok(!mockViewer.slideXmlReads.includes(2))

    harness.unmount()
  } finally {
    restoreRaf()
  }
}

async function testStaleRejectionDoesNotCorruptNewerNavigation() {
  const restoreRaf = installBrowserStubs()
  try {
    const file = new PresentationFileSession('/workspace/deck.pptx')
    const isPresentingRef = { current: false }
    const harness = renderHook(usePresentationSlides, {
      file,
      contentRevision: 0,
      retryToken: 0,
      isPresentingRef,
    })

    const slide2 = createDeferred<void>()
    const slide5 = createDeferred<void>()
    const mockHost = createMockHost()
    const mockViewer = createMockViewer(10, (index) => {
      if (index === 2) return slide2.promise
      if (index === 5) return slide5.promise
      return Promise.resolve()
    })

    ;(harness.current.slideHostRef as { current: HTMLDivElement | null }).current =
      mockHost as unknown as HTMLDivElement
    harness.current.viewerRef.current = mockViewer.viewer

    const nav2 = harness.current.goToSlide(2)
    const nav5 = harness.current.goToSlide(5)

    mockViewer.setCurrentSlideIndex(5)
    slide5.resolve()
    await nav5
    assert.equal(harness.current.currentSlide, 5)

    // Rejecting the stale Slide 2 navigation must not throw or corrupt Slide 5 state
    slide2.reject(new Error('stale slide 2 failed'))
    await nav2

    assert.equal(harness.current.currentSlide, 5)
    assert.equal(mockHost.animateCalls.length, 1)

    harness.unmount()
  } finally {
    restoreRaf()
  }
}

async function testActiveRejectionStillPropagates() {
  const restoreRaf = installBrowserStubs()
  try {
    const file = new PresentationFileSession('/workspace/deck.pptx')
    const isPresentingRef = { current: false }
    const harness = renderHook(usePresentationSlides, {
      file,
      contentRevision: 0,
      retryToken: 0,
      isPresentingRef,
    })

    const slide3 = createDeferred<void>()
    const mockViewer = createMockViewer(10, () => slide3.promise)
    harness.current.viewerRef.current = mockViewer.viewer

    const nav3 = harness.current.goToSlide(3)
    slide3.reject(new Error('slide 3 render error'))

    await assert.rejects(nav3, /slide 3 render error/)
    assert.equal(harness.current.currentSlide, 0)

    harness.unmount()
  } finally {
    restoreRaf()
  }
}

async function testUnmountInvalidatesInFlightNavigation() {
  const restoreRaf = installBrowserStubs()
  try {
    const file = new PresentationFileSession('/workspace/deck.pptx')
    const isPresentingRef = { current: false }
    const harness = renderHook(usePresentationSlides, {
      file,
      contentRevision: 0,
      retryToken: 0,
      isPresentingRef,
    })

    const slide4 = createDeferred<void>()
    const mockHost = createMockHost()
    const mockViewer = createMockViewer(10, () => slide4.promise)

    ;(harness.current.slideHostRef as { current: HTMLDivElement | null }).current =
      mockHost as unknown as HTMLDivElement
    harness.current.viewerRef.current = mockViewer.viewer

    const nav4 = harness.current.goToSlide(4)
    harness.unmount()

    const commitsBeforeResolve = harness.stateCommits.length
    slide4.resolve()
    await nav4

    assert.equal(harness.stateCommits.length, commitsBeforeResolve)
    assert.equal(mockHost.animateCalls.length, 0)
  } finally {
    restoreRaf()
  }
}

async function main() {
  await testOutOfOrderGoToSlideIgnoresStaleResolution()
  await testStaleRejectionDoesNotCorruptNewerNavigation()
  await testActiveRejectionStillPropagates()
  await testUnmountInvalidatesInFlightNavigation()
  console.log('usePresentationSlides goToSlide navigation token guard: all tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
