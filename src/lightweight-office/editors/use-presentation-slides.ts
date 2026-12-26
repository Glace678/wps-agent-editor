import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { PptxViewer, RECOMMENDED_ZIP_LIMITS } from '@aiden0z/pptx-renderer'
import { AppError } from '@/platform/app-error'
import { documentBridge } from '../agent/document-bridge'
import { getExtension, prepareCurrentPresentation, readPresentationBuffer } from '../utils/file-io'
import { DEFAULT_ASPECT_RATIO, clamp } from '../utils/presentation-viewer-constants'
import { formatPresentationBridgeText, mainSlideElement } from '../utils/presentation-outline'
import type { PresentationFileSession } from '../utils/presentation-file-session'
import { normalizeRenderedPresentationSpaces } from '../utils/presentation-spaces'
import {
  DEFAULT_SLIDE_XML_CACHE_CAPACITY,
  getPresentationTransition,
  PresentationArchiveReader,
  PresentationMotionController,
  SlideXmlLruCache,
  type PresentationTransition,
} from './presentation-animation'

type LoadError = 'legacy' | 'document' | null
type SlideDirection = 'next' | 'previous'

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
  const presentationSlideXmlRef = useRef<SlideXmlLruCache>(
    new SlideXmlLruCache(DEFAULT_SLIDE_XML_CACHE_CAPACITY),
  )
  const archiveReaderRef = useRef<PresentationArchiveReader | null>(null)
  const archiveReaderPromiseRef = useRef<Promise<PresentationArchiveReader | null> | null>(null)
  const extractingSlidesRef = useRef<Set<number>>(new Set())
  const desiredSlideIndexRef = useRef(0)
  const navigationTokenRef = useRef(0)
  const [motion] = useState(() => new PresentationMotionController())
  const [viewer, setViewer] = useState<PptxViewer | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<LoadError>(null)
  const [slideCount, setSlideCount] = useState(0)
  const [currentSlide, setCurrentSlide] = useState(0)
  const [aspectRatio, setAspectRatio] = useState(DEFAULT_ASPECT_RATIO)

  const disposeArchiveAndCache = useCallback(() => {
    presentationSlideXmlRef.current.clear()
    archiveReaderRef.current?.dispose()
    archiveReaderRef.current = null
    archiveReaderPromiseRef.current = null
    extractingSlidesRef.current.clear()
  }, [])

  useEffect(() => {
    disposeArchiveAndCache()
    desiredSlideIndexRef.current = 0
    navigationTokenRef.current += 1
  }, [disposeArchiveAndCache, filePath])

  const ensureSlideXmlLoaded = useCallback((
    activeViewer: PptxViewer,
    slideIndex: number,
  ) => {
    if (slideIndex < 0) return
    if (presentationSlideXmlRef.current.get(slideIndex)) return
    if (extractingSlidesRef.current.has(slideIndex)) return
    const existingReader = archiveReaderRef.current
    const pendingReader = archiveReaderPromiseRef.current
    if (!existingReader && !pendingReader) return

    extractingSlidesRef.current.add(slideIndex)
    void Promise.resolve(existingReader ?? pendingReader)
      .then((reader) => {
        if (!reader || reader.isDisposed || viewerRef.current !== activeViewer) return ''
        return reader.readSlideXml(slideIndex)
      })
      .then((source) => {
        if (viewerRef.current !== activeViewer || !source) return
        presentationSlideXmlRef.current.set(slideIndex, source)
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
    const slideXml = presentationSlideXmlRef.current.get(slideIndex)
    if (active && !slideXml) {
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
    const preloadedSourceXml = activeViewer.presentationData?.slides[next]?.sourceXml
    if (preloadedSourceXml) {
      presentationSlideXmlRef.current.set(next, preloadedSourceXml)
    }
    desiredSlideIndexRef.current = next
    setCurrentSlide(next)
    ensureSlideXmlLoaded(activeViewer, next)
    prepareSlideRuntime(activeViewer, next)
    animateSlide(
      next > previous ? 'next' : 'previous',
      getPresentationTransition(activeViewer, next, presentationSlideXmlRef.current.get(next)),
    )
  }, [animateSlide, ensureSlideXmlLoaded, prepareSlideRuntime])

  useEffect(() => {
    const host = slideHostRef.current
    if (!host) return

    let cancelled = false
    let animationIdleHandle: number | null = null
    let animationIdleUsesRic = false
    const abortController = new AbortController()
    navigationTokenRef.current += 1
    disposeArchiveAndCache()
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
        const buffer = file.bytes ?? await prepareCurrentPresentation(
          filePath,
          abortController.signal,
          () => {},
          (path) => readPresentationBuffer(path, { cache: false }),
        )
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
        presentationSlideXmlRef.current.clear()
        const desiredSlide = clamp(desiredSlideIndexRef.current, 0, count - 1)
        const initialSourceXml = nextViewer.presentationData?.slides[desiredSlide]?.sourceXml
        if (initialSourceXml) {
          presentationSlideXmlRef.current.set(desiredSlide, initialSourceXml)
        }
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
          formatPresentationBridgeText(nextViewer.presentationData),
          filePath,
        )
        setViewer(nextViewer)
        setLoading(false)
        onReady?.()

        // Index the PPTX ZIP once into PresentationArchiveReader and drop the raw
        // buffer reference once indexing completes so open tabs avoid retaining
        // duplicate full-deck ArrayBuffers.
        const archivePromise = PresentationArchiveReader.open(buffer)
          .then((reader) => {
            if (cancelled || viewerRef.current !== nextViewer) {
              reader?.dispose()
              return null
            }
            archiveReaderRef.current = reader
            return reader
          })
          .catch((error) => {
            console.warn('[PresentationViewer] Unable to index presentation archive:', error)
            return null
          })
          .finally(() => {
            if (archiveReaderPromiseRef.current === archivePromise) {
              archiveReaderPromiseRef.current = null
            }
          })
        archiveReaderPromiseRef.current = archivePromise

        // Extract XML metadata only for the active slide lazily during idle
        // (other slides load on demand during goToSlide or presentation mode)
        // instead of unzipping every slide in large decks on initial open.
        if (!presentationSlideXmlRef.current.get(desiredSlide)) {
          const scheduleCurrentSlideXml = () => {
            animationIdleHandle = null
            if (cancelled || viewerRef.current !== nextViewer) return
            ensureSlideXmlLoaded(nextViewer, desiredSlide)
          }
          const idleWindow = window as Window & {
            requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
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
      navigationTokenRef.current += 1
      if (animationIdleHandle !== null) {
        if (animationIdleUsesRic) {
          (window as Window & { cancelIdleCallback?: (id: number) => void })
            .cancelIdleCallback?.(animationIdleHandle)
        } else {
          window.clearTimeout(animationIdleHandle)
        }
      }
      disposeArchiveAndCache()
      abortController.abort()
      nextViewer.destroy()
      motion.clear()
      if (viewerRef.current === nextViewer) viewerRef.current = null
      documentBridge.clear()
    }
  }, [contentRevision, disposeArchiveAndCache, ensureSlideXmlLoaded, file, filePath, isPresentingRef, motion, onReady, prepareSlideRuntime, retryToken])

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
