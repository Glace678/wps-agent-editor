import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { PptxViewer, RECOMMENDED_ZIP_LIMITS } from '@aiden0z/pptx-renderer'
import { desktopApi } from '@/platform'
import { AppError } from '@/platform/app-error'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { isSamePath } from '@/lib/path'
import { documentBridge } from '../agent/document-bridge'
import { getExtension, prepareCurrentPresentation } from '../utils/file-io'
import { readFileBaselineStat } from '../utils/save-conflict'
import {
  DEFAULT_ASPECT_RATIO,
  clamp,
  resolvePresentationMediaCacheBudgetBytes,
} from '../utils/presentation-viewer-constants'
import { formatPresentationBridgeText, mainSlideElement } from '../utils/presentation-outline'
import type { PresentationFileSession } from '../utils/presentation-file-session'
import { normalizeRenderedPresentationSpaces } from '../utils/presentation-spaces'
import {
  createPptxZipXmlReader, getPresentationTransition, PresentationMotionController,
  type PptxZipXmlReader,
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

const MAX_CACHED_SLIDE_XML = 6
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

export interface PresentationCacheEvictionHooks {
  readonly filePath: string
  readonly getLastActivityAt: () => number
  readonly disposeZipXmlReader: () => number
  readonly clearBridgeTextCache: () => number
  readonly evictUnpinnedMedia: () => number
  readonly evictDerivedCaches?: (reason: 'idle' | 'clear') => number
}

let nextPresentationCacheParticipantSeq = 0

export function registerPresentationCacheEviction(
  hooks: PresentationCacheEvictionHooks,
): () => void {
  nextPresentationCacheParticipantSeq += 1
  const participantId = `presentationSlidesCache:${nextPresentationCacheParticipantSeq}:${hooks.filePath}`

  const evictAll = (reason: 'idle' | 'clear'): number => {
    let evicted = 0
    evicted += hooks.disposeZipXmlReader()
    evicted += hooks.clearBridgeTextCache()
    evicted += hooks.evictUnpinnedMedia()
    if (hooks.evictDerivedCaches) {
      evicted += hooks.evictDerivedCaches(reason)
    }
    return evicted
  }

  return registerCacheEvictionParticipant({
    id: participantId,
    evictIdle: (maxAgeMs: number, now: number = Date.now()): number => {
      if (now - hooks.getLastActivityAt() < maxAgeMs) {
        return 0
      }
      return evictAll('idle')
    },
    clear: (): void => {
      evictAll('clear')
    },
  })
}

interface SlideDocument {
  file: PresentationFileSession
  contentRevision: number
  retryToken: number
  onReady?: () => void
  isPresentingRef: MutableRefObject<boolean>
  onEvictDerivedCaches?: (reason: 'idle' | 'clear') => number
}

/** Own the live renderer, navigation and animation metadata for exactly one document generation. */
export function usePresentationSlides({
  file, contentRevision, retryToken, onReady, isPresentingRef, onEvictDerivedCaches,
}: SlideDocument) {
  const filePath = file.path
  const slideHostRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<PptxViewer | null>(null)
  const animationFrameRef = useRef<number | null>(null)
  const hasAnimatedSlideRef = useRef(false)
  const slideXmlCacheRef = useRef<Map<number, string>>(new Map())
  const zipXmlReaderRef = useRef<PptxZipXmlReader | null>(null)
  const inFlightSlideXmlRef = useRef<Map<number, Promise<string>>>(new Map())
  const cachedBridgeTextRef = useRef<string | null>(null)
  const lastActivityAtRef = useRef<number>(Date.now())
  const onEvictDerivedCachesRef = useRef(onEvictDerivedCaches)
  onEvictDerivedCachesRef.current = onEvictDerivedCaches
  const desiredSlideIndexRef = useRef(0)
  const navigationTokenRef = useRef(0)
  const [motion] = useState(() => new PresentationMotionController())
  const [viewer, setViewer] = useState<PptxViewer | null>(null)
  const [loadedRevision, setLoadedRevision] = useState(-1)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<PresentationLoadError>(null)
  const [slideCount, setSlideCount] = useState(0)
  const [currentSlide, setCurrentSlide] = useState(0)
  const [aspectRatio, setAspectRatio] = useState(DEFAULT_ASPECT_RATIO)

  const getCachedSlideXml = useCallback((slideIndex: number): string | undefined => {
    const cache = slideXmlCacheRef.current
    const cached = cache.get(slideIndex)
    if (cached === undefined) return undefined
    cache.delete(slideIndex)
    cache.set(slideIndex, cached)
    return cached
  }, [])

  const setCachedSlideXml = useCallback((slideIndex: number, xml: string): void => {
    if (!xml) return
    const cache = slideXmlCacheRef.current
    if (cache.has(slideIndex)) cache.delete(slideIndex)
    cache.set(slideIndex, xml)
    while (cache.size > MAX_CACHED_SLIDE_XML) {
      const oldestKey = cache.keys().next().value
      if (oldestKey === undefined) break
      cache.delete(oldestKey)
    }
  }, [])

  const disposeZipXmlReader = useCallback((): number => {
    const hadReader = zipXmlReaderRef.current !== null
    const cachedXmlCount = slideXmlCacheRef.current.size
    zipXmlReaderRef.current?.dispose()
    zipXmlReaderRef.current = null
    slideXmlCacheRef.current.clear()
    inFlightSlideXmlRef.current.clear()
    return (hadReader ? 1 : 0) + cachedXmlCount
  }, [])

  const ensureZipXmlReader = useCallback((active = isPresentingRef.current): PptxZipXmlReader | null => {
    if (!active) {
      return null
    }
    if (zipXmlReaderRef.current) {
      return zipXmlReaderRef.current
    }
    const buffer = file.bytes
    if (!buffer) {
      return null
    }
    const reader = createPptxZipXmlReader(buffer)
    zipXmlReaderRef.current = reader
    return reader
  }, [file, isPresentingRef])

  const releasePresentationXmlReader = useCallback((): number => {
    return disposeZipXmlReader()
  }, [disposeZipXmlReader])

  useEffect(() => {
    disposeZipXmlReader()
    cachedBridgeTextRef.current = null
    lastActivityAtRef.current = Date.now()
    desiredSlideIndexRef.current = 0
    navigationTokenRef.current += 1
    setLoadedRevision(-1)
  }, [disposeZipXmlReader, filePath])

  useEffect(() => {
    return registerPresentationCacheEviction({
      filePath,
      getLastActivityAt: () => lastActivityAtRef.current,
      disposeZipXmlReader,
      clearBridgeTextCache: () => {
        if (cachedBridgeTextRef.current === null) {
          return 0
        }
        cachedBridgeTextRef.current = null
        return 1
      },
      evictUnpinnedMedia: () => {
        const activeViewer = viewerRef.current
        if (!activeViewer || typeof activeViewer.evictMediaCache !== 'function') {
          return 0
        }
        const result = activeViewer.evictMediaCache({
          mediaKeys: new Set(),
          mediaUrlKeys: new Set(),
        })
        return result.evictedMediaKeys.length + result.revokedMediaUrlKeys.length
      },
      evictDerivedCaches: (reason) => {
        const handler = onEvictDerivedCachesRef.current
        if (!handler) {
          return 0
        }
        return handler(reason)
      },
    })
  }, [disposeZipXmlReader, filePath])

  const loadSlideXml = useCallback((
    activeViewer: PptxViewer,
    slideIndex: number,
    active = isPresentingRef.current,
  ): Promise<string> => {
    if (slideIndex < 0 || !active) {
      return Promise.resolve('')
    }
    lastActivityAtRef.current = Date.now()
    const cached = getCachedSlideXml(slideIndex)
    if (cached) {
      return Promise.resolve(cached)
    }
    const inFlight = inFlightSlideXmlRef.current.get(slideIndex)
    if (inFlight) {
      return inFlight
    }
    const reader = ensureZipXmlReader(active)
    if (!reader) {
      return Promise.resolve('')
    }

    const pending = reader.readSlideXml(slideIndex)
      .then((source) => {
        if (viewerRef.current !== activeViewer || zipXmlReaderRef.current !== reader) {
          return ''
        }
        if (!source) {
          return ''
        }
        setCachedSlideXml(slideIndex, source)
        return source
      })
      .finally(() => {
        if (inFlightSlideXmlRef.current.get(slideIndex) === pending) {
          inFlightSlideXmlRef.current.delete(slideIndex)
        }
      })

    inFlightSlideXmlRef.current.set(slideIndex, pending)
    return pending
  }, [ensureZipXmlReader, getCachedSlideXml, isPresentingRef, setCachedSlideXml])

  useEffect(() => () => {
    documentBridge.clear()
  }, [filePath])

  const ensureSlideXmlLoaded = useCallback((
    activeViewer: PptxViewer,
    slideIndex: number,
    active = isPresentingRef.current,
  ) => {
    if (slideIndex < 0 || !active) {
      return
    }
    if (slideXmlCacheRef.current.has(slideIndex)) {
      return
    }
    const reader = ensureZipXmlReader(active)
    if (!reader) {
      return
    }

    void loadSlideXml(activeViewer, slideIndex, active)
      .then((source) => {
        if (viewerRef.current !== activeViewer || zipXmlReaderRef.current !== reader || source === undefined) {
          return
        }
        if (activeViewer.currentSlideIndex === slideIndex) {
          motion.prepare(
            activeViewer,
            slideIndex,
            mainSlideElement(slideHostRef.current),
            active,
            source,
            false,
          )
        }
      })
      .catch((error) => {
        console.warn('[PresentationViewer] Unable to read slide animation metadata:', error)
      })
  }, [ensureZipXmlReader, isPresentingRef, loadSlideXml, motion])

  const prepareSlideRuntime = useCallback((
    activeViewer: PptxViewer,
    slideIndex: number,
    active = isPresentingRef.current,
    repainted = false,
  ) => {
    const slideXml = getCachedSlideXml(slideIndex)
    if (active && !slideXmlCacheRef.current.has(slideIndex)) {
      ensureSlideXmlLoaded(activeViewer, slideIndex, active)
    }
    motion.prepare(
      activeViewer,
      slideIndex,
      mainSlideElement(slideHostRef.current),
      active,
      slideXml,
      repainted,
    )
  }, [ensureSlideXmlLoaded, getCachedSlideXml, isPresentingRef, motion])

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
      desiredSlideIndexRef.current = next
      return
    }
    const token = ++navigationTokenRef.current
    desiredSlideIndexRef.current = next
    try {
      await activeViewer.goToSlide(next)
    } catch (error) {
      if (token !== navigationTokenRef.current || viewerRef.current !== activeViewer) return
      desiredSlideIndexRef.current = previous
      throw error
    }
    if (token !== navigationTokenRef.current || viewerRef.current !== activeViewer) return
    lastActivityAtRef.current = Date.now()
    file.setSlideState(next, activeViewer.slideCount)
    setCurrentSlide(next)
    if (isPresentingRef.current) {
      ensureSlideXmlLoaded(activeViewer, next)
    }
    prepareSlideRuntime(activeViewer, next)
    animateSlide(
      next > previous ? 'next' : 'previous',
      getPresentationTransition(activeViewer, next, getCachedSlideXml(next)),
    )
  }, [animateSlide, ensureSlideXmlLoaded, file, getCachedSlideXml, isPresentingRef, prepareSlideRuntime])

  useEffect(() => {
    const host = slideHostRef.current
    if (!host) return

    let cancelled = false
    const abortController = new AbortController()
    navigationTokenRef.current += 1
    hasAnimatedSlideRef.current = false
    host.classList.remove('presentation-slide-host--changing')
    disposeZipXmlReader()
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
      maxMediaCacheBytes: resolvePresentationMediaCacheBudgetBytes(),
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
        const desiredSlide = clamp(desiredSlideIndexRef.current, 0, count - 1)
        if (desiredSlide !== nextViewer.currentSlideIndex) {
          await nextViewer.goToSlide(desiredSlide)
          if (cancelled) return
        }
        desiredSlideIndexRef.current = desiredSlide
        lastActivityAtRef.current = Date.now()
        file.setSlideState(desiredSlide, count)
        setSlideCount(count)
        setCurrentSlide(desiredSlide)
        setAspectRatio(
          nextViewer.slideWidth > 0 && nextViewer.slideHeight > 0
            ? nextViewer.slideWidth / nextViewer.slideHeight
            : DEFAULT_ASPECT_RATIO,
        )
        prepareSlideRuntime(nextViewer, desiredSlide)
        cachedBridgeTextRef.current = null
        documentBridge.setPresentationProvider(() => {
          if (cancelled || viewerRef.current !== nextViewer) {
            return ''
          }
          if (cachedBridgeTextRef.current === null) {
            cachedBridgeTextRef.current = formatPresentationBridgeText(nextViewer.presentationData)
          }
          return cachedBridgeTextRef.current
        }, filePath)
        setLoadedRevision(contentRevision)
        setViewer(nextViewer)
        setLoading(false)
        onReady?.()
      } catch (error) {
        if (cancelled || (error instanceof DOMException && error.name === 'AbortError')) return
        // wps_10 A3: classify by structured code only; the raw message stays
        // in the diagnostic console, never in the error UI.
        const appError = AppError.from(error)
        console.error('[PresentationViewer] Unable to open presentation:', appError.code, appError.message)
        disposeZipXmlReader()
        documentBridge.clear()
        setLoadError(classifyPresentationLoadError(filePath, appError.code))
        setLoading(false)
      }
    })()

    return () => {
      cancelled = true
      navigationTokenRef.current += 1
      disposeZipXmlReader()
      cachedBridgeTextRef.current = null
      abortController.abort()
      nextViewer.destroy()
      motion.clear()
      if (viewerRef.current === nextViewer) viewerRef.current = null
    }
  }, [contentRevision, disposeZipXmlReader, file, filePath, isPresentingRef, motion, onReady, prepareSlideRuntime, retryToken])

  useEffect(() => () => {
    navigationTokenRef.current += 1
    if (animationFrameRef.current !== null) cancelAnimationFrame(animationFrameRef.current)
  }, [])

  const adoptEditedSlide = useCallback((
    index: number,
    count: number,
    options?: { preserveCurrentSlide?: boolean },
  ) => {
    lastActivityAtRef.current = Date.now()
    setSlideCount(count)
    if (options?.preserveCurrentSlide) {
      if (count > 0 && desiredSlideIndexRef.current >= count) {
        const clamped = count - 1
        desiredSlideIndexRef.current = clamped
        setCurrentSlide(clamped)
      }
      file.setSlideState(desiredSlideIndexRef.current, count)
      return
    }
    navigationTokenRef.current += 1
    desiredSlideIndexRef.current = index
    file.setSlideState(index, count)
    setCurrentSlide(index)
  }, [file])

  const advancePresentation = useCallback(() => {
    if (motion.advance()) return
    void goToSlide(currentSlide + 1)
  }, [currentSlide, goToSlide, motion])

  const beginPrintMediaScope = useCallback((activeViewer?: PptxViewer | null) => {
    const target = activeViewer ?? viewerRef.current
    if (
      !target
      || typeof target.snapshotMediaCache !== 'function'
      || typeof target.evictMediaCache !== 'function'
    ) {
      return null
    }
    const snapshot = target.snapshotMediaCache()
    return () => {
      if (viewerRef.current !== target) return
      target.evictMediaCache(snapshot)
    }
  }, [])

  return {
    slideHostRef, viewerRef, viewer, loadedRevision, loading, loadError, slideCount, currentSlide, aspectRatio,
    goToSlide, prepareSlideRuntime, adoptEditedSlide, advancePresentation, beginPrintMediaScope,
    releasePresentationXmlReader,
  }
}
