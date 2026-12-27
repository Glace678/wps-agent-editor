import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { PptxViewer, RECOMMENDED_ZIP_LIMITS } from '@aiden0z/pptx-renderer'
import { desktopApi } from '@/platform'
import { AppError } from '@/platform/app-error'
import { isSamePath } from '@/lib/path'
import { documentBridge } from '../agent/document-bridge'
import { getExtension, prepareCurrentPresentation } from '../utils/file-io'
import { readFileBaselineStat } from '../utils/save-conflict'
import { DEFAULT_ASPECT_RATIO, clamp } from '../utils/presentation-viewer-constants'
import { formatPresentationBridgeText, mainSlideElement } from '../utils/presentation-outline'
import type { PresentationFileSession } from '../utils/presentation-file-session'
import { normalizeRenderedPresentationSpaces } from '../utils/presentation-spaces'
import {
  extractPresentationSlideXml, getPresentationTransition, PresentationMotionController,
  type PresentationTransition,
} from './presentation-animation'

export type PresentationLoadError =
  | 'dependency-missing'
  | 'timeout'
  | 'file-too-large'
  | 'conversion-failed'
  | 'document'
  | null
type SlideDirection = 'next' | 'previous'

const LEGACY_PRESENTATION_EXTENSIONS = new Set(['ppt', 'odp'])
const CONVERTER_LOAD_ERRORS = new Set<Exclude<PresentationLoadError, 'document' | null>>([
  'dependency-missing',
  'timeout',
  'file-too-large',
  'conversion-failed',
])

function classifyPresentationLoadError(
  filePath: string,
  code: string,
): Exclude<PresentationLoadError, null> {
  if (
    LEGACY_PRESENTATION_EXTENSIONS.has(getExtension(filePath))
    && CONVERTER_LOAD_ERRORS.has(code as Exclude<PresentationLoadError, 'document' | null>)
  ) {
    return code as Exclude<PresentationLoadError, 'document' | null>
  }
  if (code === 'file-too-large' || code === 'timeout') {
    return code
  }
  return 'document'
}

interface SlideDocument {
  file: PresentationFileSession
  contentRevision: number
  retryToken: number
  onReady?: () => void
  isPresentingRef: MutableRefObject<boolean>
}

/** Own the live renderer, navigation and animation metadata for exactly one document generation. */
export function usePresentationSlides({
  file, contentRevision, retryToken, onReady, isPresentingRef,
}: SlideDocument) {
  const filePath = file.path
  const slideHostRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<PptxViewer | null>(null)
  const animationFrameRef = useRef<number | null>(null)
  const hasAnimatedSlideRef = useRef(false)
  const presentationSlideXmlRef = useRef<(string | undefined)[]>([])
  const openedBufferRef = useRef<ArrayBuffer | null>(null)
  const extractingSlidesRef = useRef<Set<number>>(new Set())
  const desiredSlideIndexRef = useRef(0)
  const navigationTokenRef = useRef(0)
  const [motion] = useState(() => new PresentationMotionController())
  const [viewer, setViewer] = useState<PptxViewer | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<PresentationLoadError>(null)
  const [slideCount, setSlideCount] = useState(0)
  const [currentSlide, setCurrentSlide] = useState(0)
  const [aspectRatio, setAspectRatio] = useState(DEFAULT_ASPECT_RATIO)

  useEffect(() => {
    presentationSlideXmlRef.current = []
    openedBufferRef.current = null
    extractingSlidesRef.current.clear()
    desiredSlideIndexRef.current = 0
    navigationTokenRef.current += 1
  }, [filePath])

  const ensureSlideXmlLoaded = useCallback((
    activeViewer: PptxViewer,
    slideIndex: number,
  ) => {
    if (slideIndex < 0) return
    if (presentationSlideXmlRef.current[slideIndex] !== undefined) return
    if (extractingSlidesRef.current.has(slideIndex)) return
    const openedBuffer = openedBufferRef.current
    if (!openedBuffer) return

    extractingSlidesRef.current.add(slideIndex)
    void extractPresentationSlideXml(openedBuffer, [slideIndex])
      .then((sources) => {
        if (viewerRef.current !== activeViewer) return
        const source = sources[slideIndex]
        if (source === undefined) return
        presentationSlideXmlRef.current[slideIndex] = source
        if (activeViewer.currentSlideIndex === slideIndex) {
          motion.prepare(
            activeViewer,
            slideIndex,
            mainSlideElement(slideHostRef.current),
            isPresentingRef.current,
            source,
            false,
          )
        }
      })
      .catch((error) => {
        console.warn('[PresentationViewer] Unable to read slide animation metadata:', error)
      })
      .finally(() => {
        extractingSlidesRef.current.delete(slideIndex)
      })
  }, [isPresentingRef, motion])

  const prepareSlideRuntime = useCallback((
    activeViewer: PptxViewer,
    slideIndex: number,
    active = isPresentingRef.current,
    repainted = false,
  ) => {
    const slideXml = presentationSlideXmlRef.current[slideIndex]
    if (active && slideXml === undefined) {
      ensureSlideXmlLoaded(activeViewer, slideIndex)
    }
    motion.prepare(
      activeViewer,
      slideIndex,
      mainSlideElement(slideHostRef.current),
      active,
      slideXml,
      repainted,
    )
  }, [ensureSlideXmlLoaded, isPresentingRef, motion])

  const animateSlide = useCallback((
    direction: SlideDirection,
    transition: PresentationTransition,
  ) => {
    const host = slideHostRef.current
    if (!host) return
    const shouldRestart = hasAnimatedSlideRef.current
    hasAnimatedSlideRef.current = true
    host.dataset.slideDirection = direction
    host.dataset.slideTransition = transition.kind
    host.style.setProperty('--presentation-slide-transition-ms', `${transition.durationMs}ms`)
    host.classList.add('presentation-slide-host--changing')
    if (animationFrameRef.current !== null) cancelAnimationFrame(animationFrameRef.current)
    animationFrameRef.current = requestAnimationFrame(() => {
      animationFrameRef.current = null
      if (!shouldRestart) return
      const slideElement = host.firstElementChild
      if (!slideElement || typeof slideElement.getAnimations !== 'function') return
      for (const animation of slideElement.getAnimations()) {
        animation.cancel()
        animation.play()
      }
    })
  }, [])

  const goToSlide = useCallback(async (index: number) => {
    const activeViewer = viewerRef.current
    if (!activeViewer || activeViewer.slideCount === 0) return
    const previous = activeViewer.currentSlideIndex
    const next = Math.max(0, Math.min(index, activeViewer.slideCount - 1))
    if (next === previous) {
      navigationTokenRef.current += 1
      return
    }
    const token = ++navigationTokenRef.current
    try {
      await activeViewer.goToSlide(next)
    } catch (error) {
      if (token !== navigationTokenRef.current || viewerRef.current !== activeViewer) return
      throw error
    }
    if (token !== navigationTokenRef.current || viewerRef.current !== activeViewer) return
    desiredSlideIndexRef.current = next
    setCurrentSlide(next)
    ensureSlideXmlLoaded(activeViewer, next)
    prepareSlideRuntime(activeViewer, next)
    animateSlide(
      next > previous ? 'next' : 'previous',
      getPresentationTransition(activeViewer, next, presentationSlideXmlRef.current[next]),
    )
  }, [animateSlide, ensureSlideXmlLoaded, prepareSlideRuntime])

  useEffect(() => {
    const host = slideHostRef.current
    if (!host) return

    let cancelled = false
    let animationIdleHandle: number | null = null
    let animationIdleUsesRic = false
    let bridgeIdleHandle: number | null = null
    let bridgeIdleUsesRic = false
    const abortController = new AbortController()
    navigationTokenRef.current += 1
    hasAnimatedSlideRef.current = false
    host.classList.remove('presentation-slide-host--changing')
    openedBufferRef.current = null
    extractingSlidesRef.current.clear()
    documentBridge.clear()
    viewerRef.current?.destroy()
    viewerRef.current = null
    setViewer(null)
    setLoading(true)
    setLoadError(null)
    setSlideCount(0)

    const nextViewer: PptxViewer = new PptxViewer(host, {
      fitMode: 'contain',
      zoomPercent: 100,
      zipLimits: RECOMMENDED_ZIP_LIMITS,
      lazyMedia: true,
      lazySlides: true,
      pdfjs: false,
      onSlideChange: (index) => {
        if (!cancelled) setCurrentSlide(index)
      },
      onSlideRendered: (index, element) => {
        normalizeRenderedPresentationSpaces(element)
        queueMicrotask(() => {
          if (cancelled || viewerRef.current !== nextViewer) return
          if (mainSlideElement(host) !== element) return
          prepareSlideRuntime(nextViewer, index, isPresentingRef.current, true)
        })
      },
      onSlideError: (_index, error) => {
        console.error('[PresentationViewer] Slide render failed:', error)
      },
      onNodeError: (nodeId, error) => {
        console.warn(`[PresentationViewer] Node ${nodeId} render failed:`, error)
      },
    })
    viewerRef.current = nextViewer

    void (async () => {
      try {
        let buffer = file.bytes
        if (!buffer) {
          const statPromise = isSamePath(file.targetPath, filePath)
            ? readFileBaselineStat(
              file.targetPath,
              (path) => desktopApi.files.stat(path),
            )
            : Promise.resolve(null)
          let preparedBytes: ArrayBuffer | null = null
          buffer = await prepareCurrentPresentation(filePath, abortController.signal, (bytes) => {
            preparedBytes = bytes
          })
          if (!buffer || cancelled) return
          const openStat = await statPromise
          if (cancelled) return
          file.bytes = preparedBytes ?? buffer
          file.baselineStat = openStat
        } else if (file.baselineStat === null && isSamePath(file.targetPath, filePath)) {
          const openStat = await readFileBaselineStat(
            file.targetPath,
            (path) => desktopApi.files.stat(path),
          )
          if (cancelled) return
          file.baselineStat = openStat
        }
        if (!buffer || cancelled) return
        await nextViewer.open(buffer, {
          renderMode: 'slide',
          signal: abortController.signal,
          lazyMedia: true,
          lazySlides: true,
        })
        if (cancelled) return

        const count = nextViewer.slideCount
        if (count === 0) throw new Error('The presentation contains no slides')
        presentationSlideXmlRef.current = nextViewer.presentationData?.slides.map(
          (slide) => slide.sourceXml,
        ) ?? []
        const desiredSlide = clamp(desiredSlideIndexRef.current, 0, count - 1)
        if (desiredSlide !== nextViewer.currentSlideIndex) {
          await nextViewer.goToSlide(desiredSlide)
          if (cancelled) return
        }
        desiredSlideIndexRef.current = desiredSlide
        setSlideCount(count)
        setCurrentSlide(desiredSlide)
        setAspectRatio(
          nextViewer.slideWidth > 0 && nextViewer.slideHeight > 0
            ? nextViewer.slideWidth / nextViewer.slideHeight
            : DEFAULT_ASPECT_RATIO,
        )
        prepareSlideRuntime(nextViewer, desiredSlide)
        documentBridge.setPresentation(
          `[Presentation: ${count} ${count === 1 ? 'slide' : 'slides'}]`,
          filePath,
        )
        setViewer(nextViewer)
        setLoading(false)
        onReady?.()

        const idleWindow = window as Window & {
          requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
        }
        const scheduleBridgeText = () => {
          bridgeIdleHandle = null
          if (cancelled || viewerRef.current !== nextViewer) return
          documentBridge.setPresentation(
            formatPresentationBridgeText(nextViewer.presentationData),
            filePath,
          )
        }
        if (typeof idleWindow.requestIdleCallback === 'function') {
          bridgeIdleUsesRic = true
          bridgeIdleHandle = idleWindow.requestIdleCallback(scheduleBridgeText, {
            timeout: 500,
          })
        } else {
          bridgeIdleHandle = window.setTimeout(scheduleBridgeText, 150)
        }

        openedBufferRef.current = buffer
        // Extract XML metadata only for the active slide lazily during idle
        // (other slides load on demand during goToSlide or presentation mode)
        // instead of unzipping every slide in large decks on initial open.
        if (presentationSlideXmlRef.current[desiredSlide] === undefined) {
          const scheduleCurrentSlideXml = () => {
            animationIdleHandle = null
            if (cancelled || viewerRef.current !== nextViewer) return
            ensureSlideXmlLoaded(nextViewer, desiredSlide)
          }
          if (typeof idleWindow.requestIdleCallback === 'function') {
            animationIdleUsesRic = true
            animationIdleHandle = idleWindow.requestIdleCallback(scheduleCurrentSlideXml, {
              timeout: 400,
            })
          } else {
            animationIdleHandle = window.setTimeout(scheduleCurrentSlideXml, 120)
          }
        }
      } catch (error) {
        if (cancelled || (error instanceof DOMException && error.name === 'AbortError')) return
        // wps_10 A3: classify by structured code only; the raw message stays
        // in the diagnostic console, never in the error UI.
        const appError = AppError.from(error)
        console.error('[PresentationViewer] Unable to open presentation:', appError.code, appError.message)
        documentBridge.clear()
        setLoadError(classifyPresentationLoadError(filePath, appError.code))
        setLoading(false)
      }
    })()

    return () => {
      cancelled = true
      navigationTokenRef.current += 1
      const cancelIdle = (window as Window & { cancelIdleCallback?: (id: number) => void })
        .cancelIdleCallback
      if (bridgeIdleHandle !== null) {
        if (bridgeIdleUsesRic) {
          cancelIdle?.(bridgeIdleHandle)
        } else {
          window.clearTimeout(bridgeIdleHandle)
        }
        bridgeIdleHandle = null
      }
      if (animationIdleHandle !== null) {
        if (animationIdleUsesRic) {
          cancelIdle?.(animationIdleHandle)
        } else {
          window.clearTimeout(animationIdleHandle)
        }
        animationIdleHandle = null
      }
      openedBufferRef.current = null
      extractingSlidesRef.current.clear()
      abortController.abort()
      nextViewer.destroy()
      motion.clear()
      if (viewerRef.current === nextViewer) viewerRef.current = null
      documentBridge.clear()
    }
  }, [contentRevision, ensureSlideXmlLoaded, file, filePath, isPresentingRef, motion, onReady, prepareSlideRuntime, retryToken])

  useEffect(() => () => {
    navigationTokenRef.current += 1
    if (animationFrameRef.current !== null) cancelAnimationFrame(animationFrameRef.current)
  }, [])

  const adoptEditedSlide = useCallback((index: number, count: number) => {
    navigationTokenRef.current += 1
    desiredSlideIndexRef.current = index
    setSlideCount(count)
    setCurrentSlide(index)
  }, [])

  const advancePresentation = useCallback(() => {
    if (motion.advance()) return
    void goToSlide(currentSlide + 1)
  }, [currentSlide, goToSlide, motion])

  return {
    slideHostRef, viewerRef, viewer, loading, loadError, slideCount, currentSlide, aspectRatio,
    goToSlide, prepareSlideRuntime, adoptEditedSlide, advancePresentation,
  }
}
