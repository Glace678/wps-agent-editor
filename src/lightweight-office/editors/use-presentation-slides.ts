import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { PptxViewer, RECOMMENDED_ZIP_LIMITS } from '@aiden0z/pptx-renderer'
import { AppError } from '@/platform/app-error'
import { documentBridge } from '../agent/document-bridge'
import { getExtension, prepareCurrentPresentation } from '../utils/file-io'
import { DEFAULT_ASPECT_RATIO, clamp } from '../utils/presentation-viewer-constants'
import { mainSlideElement } from '../utils/presentation-outline'
import { normalizeRenderedPresentationSpaces } from '../utils/presentation-spaces'
import {
  clearPresentationAnimations, extractPresentationSlideXml, getPresentationTransition,
  preparePresentationAnimations, runNextPresentationAnimation, type PresentationAnimationRuntime,
  type PresentationTransition,
} from './presentation-animation'

type LoadError = 'legacy' | 'document' | null
type SlideDirection = 'next' | 'previous'

interface SlideDocument {
  filePath: string
  contentRevision: number
  retryToken: number
  onReady?: () => void
  isPresentingRef: MutableRefObject<boolean>
  presentationBufferRef: MutableRefObject<ArrayBuffer | null>
  presentationBufferFileRef: MutableRefObject<string>
}

/** Own the live renderer, navigation and animation metadata for exactly one document generation. */
export function usePresentationSlides({
  filePath, contentRevision, retryToken, onReady, isPresentingRef, presentationBufferRef, presentationBufferFileRef,
}: SlideDocument) {
  const slideHostRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<PptxViewer | null>(null)
  const animationFrameRef = useRef<number | null>(null)
  const presentationSlideXmlRef = useRef<string[]>([])
  const desiredSlideIndexRef = useRef(0)
  const animationRuntimeRef = useRef<PresentationAnimationRuntime | null>(null)
  const [viewer, setViewer] = useState<PptxViewer | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<LoadError>(null)
  const [slideCount, setSlideCount] = useState(0)
  const [currentSlide, setCurrentSlide] = useState(0)
  const [aspectRatio, setAspectRatio] = useState(DEFAULT_ASPECT_RATIO)

  useEffect(() => {
    presentationSlideXmlRef.current = []
    desiredSlideIndexRef.current = 0
  }, [filePath])

  const prepareSlideRuntime = useCallback((
    activeViewer: PptxViewer,
    slideIndex: number,
    active = isPresentingRef.current,
  ) => {
    clearPresentationAnimations(animationRuntimeRef.current)
    animationRuntimeRef.current = preparePresentationAnimations(
      activeViewer,
      slideIndex,
      mainSlideElement(slideHostRef.current),
      active,
      presentationSlideXmlRef.current[slideIndex],
    )
  }, [isPresentingRef])

  const animateSlide = useCallback((
    direction: SlideDirection,
    transition: PresentationTransition,
  ) => {
    const host = slideHostRef.current
    if (!host) return
    host.dataset.slideDirection = direction
    host.dataset.slideTransition = transition.kind
    host.style.setProperty('--presentation-slide-transition-ms', `${transition.durationMs}ms`)
    host.classList.remove('presentation-slide-host--changing')
    void host.offsetWidth
    host.classList.add('presentation-slide-host--changing')
    if (animationFrameRef.current !== null) cancelAnimationFrame(animationFrameRef.current)
    animationFrameRef.current = requestAnimationFrame(() => {
      animationFrameRef.current = null
    })
  }, [])

  const goToSlide = useCallback(async (index: number) => {
    const activeViewer = viewerRef.current
    if (!activeViewer || activeViewer.slideCount === 0) return
    const previous = activeViewer.currentSlideIndex
    const next = Math.max(0, Math.min(index, activeViewer.slideCount - 1))
    if (next === previous) return
    await activeViewer.goToSlide(next)
    desiredSlideIndexRef.current = next
    setCurrentSlide(next)
    prepareSlideRuntime(activeViewer, next)
    animateSlide(
      next > previous ? 'next' : 'previous',
      getPresentationTransition(activeViewer, next, presentationSlideXmlRef.current[next]),
    )
  }, [animateSlide, prepareSlideRuntime])

  useEffect(() => {
    const host = slideHostRef.current
    if (!host) return

    let cancelled = false
    let animationSourceFrame: number | null = null
    const abortController = new AbortController()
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
          prepareSlideRuntime(nextViewer, index)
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
        let buffer = presentationBufferFileRef.current === filePath
          ? presentationBufferRef.current
          : null
        if (!buffer) {
          buffer = await prepareCurrentPresentation(filePath, abortController.signal, (bytes, path) => {
            presentationBufferRef.current = bytes
            presentationBufferFileRef.current = path
          })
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
          (slide) => slide.sourceXml ?? '',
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
        setViewer(nextViewer)
        setLoading(false)
        onReady?.()

        const missingSourceIndex = presentationSlideXmlRef.current.findIndex((source) => !source)
        if (missingSourceIndex >= 0) {
          const openedBuffer = buffer
          animationSourceFrame = requestAnimationFrame(() => {
            animationSourceFrame = null
            void extractPresentationSlideXml(openedBuffer, [missingSourceIndex])
              .then((sources) => {
                if (cancelled || viewerRef.current !== nextViewer) return
                const source = sources[missingSourceIndex]
                if (!source) return
                presentationSlideXmlRef.current[missingSourceIndex] = source
                if (nextViewer.currentSlideIndex === missingSourceIndex) {
                  prepareSlideRuntime(nextViewer, missingSourceIndex)
                }
              })
              .catch((error) => {
                console.warn('[PresentationViewer] Unable to read slide animation metadata:', error)
              })
          })
        }
      } catch (error) {
        if (cancelled || (error instanceof DOMException && error.name === 'AbortError')) return
        // wps_10 A3: classify by structured code only; the raw message stays
        // in the diagnostic console, never in the error UI.
        const appError = AppError.from(error)
        console.error('[PresentationViewer] Unable to open presentation:', appError.code, appError.message)
        setLoadError(
          ['ppt', 'odp'].includes(getExtension(filePath))
            && appError.code === 'dependency-missing'
            ? 'legacy'
            : 'document',
        )
        setLoading(false)
      }
    })()

    return () => {
      cancelled = true
      if (animationSourceFrame !== null) cancelAnimationFrame(animationSourceFrame)
      abortController.abort()
      nextViewer.destroy()
      clearPresentationAnimations(animationRuntimeRef.current)
      animationRuntimeRef.current = null
      if (viewerRef.current === nextViewer) viewerRef.current = null
      documentBridge.clear()
    }
  }, [contentRevision, filePath, onReady, prepareSlideRuntime, presentationBufferFileRef, presentationBufferRef, retryToken])

  useEffect(() => () => {
    if (animationFrameRef.current !== null) cancelAnimationFrame(animationFrameRef.current)
  }, [])

  const adoptEditedSlide = useCallback((index: number, count: number) => {
    desiredSlideIndexRef.current = index
    setSlideCount(count)
    setCurrentSlide(index)
  }, [])

  const advancePresentation = useCallback(() => {
    const runtime = animationRuntimeRef.current
    if (runtime && runNextPresentationAnimation(runtime)) return
    void goToSlide(currentSlide + 1)
  }, [currentSlide, goToSlide])

  return {
    slideHostRef, viewerRef, viewer, loading, loadError, slideCount, currentSlide, aspectRatio,
    goToSlide, prepareSlideRuntime, adoptEditedSlide, advancePresentation,
  }
}
