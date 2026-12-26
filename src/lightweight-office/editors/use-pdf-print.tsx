import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { createPortal } from 'react-dom'
import { MuPdfClientError, type MuPdfWorkerClient } from '../pdf/mupdf-client'
import type { PdfPageInfo, PdfRotation } from '../pdf/mupdf-protocol'
import { pdfViewSize } from '../pdf/pdf-coordinates'
import { pdfMessage } from '../pdf/pdf-messages'

/**
 * Print rasterization caps chosen to keep print output crisp while staying
 * comfortably within DEFAULT_WARM_WORKER_LIMITS (128 MiB WASM heap) even on
 * multi-page documents. Pages are rasterized sequentially (concurrency = 1).
 */
export const PDF_PRINT_DPI = 150
export const PDF_PRINT_MAX_LONG_EDGE_PX = 2048

const FALLBACK_CLEANUP_MS = 3_000
const IMAGE_DECODE_TIMEOUT_MS = 3_000

export interface PdfPrintPage {
  pageIndex: number
  url: string
  width: number
  height: number
}

export interface PdfPrintProgress {
  completed: number
  total: number
}

export function computePdfPrintTargetWidth(page: PdfPageInfo, rotation: PdfRotation): number {
  const view = pdfViewSize(page, rotation)
  const dpiScale = PDF_PRINT_DPI / 72
  const longEdge = Math.max(view.width, view.height, 1)
  const edgeCapScale = PDF_PRINT_MAX_LONG_EDGE_PX / longEdge
  const scale = Math.min(dpiScale, edgeCapScale)
  return Math.max(64, Math.round(view.width * scale))
}

function isPrintMediaActive(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('print').matches
  } catch {
    return false
  }
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => resolve())
    } else {
      setTimeout(resolve, 16)
    }
  })
}

async function waitForPrintImagesReady(expectedCount: number): Promise<void> {
  if (typeof document === 'undefined' || expectedCount <= 0) return
  for (let frame = 0; frame < 4; frame += 1) {
    await nextAnimationFrame()
    const images = document.querySelectorAll<HTMLImageElement>('.pdf-print-document .pdf-print-page-image')
    if (images.length >= expectedCount) {
      const decodeAll = Promise.all(
        Array.from(images).map((img) => {
          if (img.complete && img.naturalWidth > 0) return Promise.resolve()
          if (typeof img.decode === 'function') {
            return img.decode().catch(() => undefined)
          }
          return new Promise<void>((resolve) => {
            const done = () => resolve()
            img.addEventListener('load', done, { once: true })
            img.addEventListener('error', done, { once: true })
          })
        }),
      )
      await Promise.race([
        decodeAll,
        new Promise<void>((resolve) => setTimeout(resolve, IMAGE_DECODE_TIMEOUT_MS)),
      ])
      await nextAnimationFrame()
      return
    }
  }
}

export interface UsePdfPrintOptions {
  filePath: string
  language: string
  pages: PdfPageInfo[]
  rotation: PdfRotation
  loading: boolean
  error: string | null
  clientRef: MutableRefObject<MuPdfWorkerClient | null>
  mutationQueueRef: MutableRefObject<Promise<void>>
  discardFreshAnnotations: () => void
  blurActiveTextEditor: () => void
  flushBodyDrafts: () => void
  onRegisterPrint?: (fn: (() => void) | null) => void
}

export function usePdfPrint({
  filePath,
  language,
  pages,
  rotation,
  loading,
  error,
  clientRef,
  mutationQueueRef,
  discardFreshAnnotations,
  blurActiveTextEditor,
  flushBodyDrafts,
  onRegisterPrint,
}: UsePdfPrintOptions) {
  const [printPages, setPrintPages] = useState<PdfPrintPage[] | null>(null)
  const [printProgress, setPrintProgress] = useState<PdfPrintProgress | null>(null)

  const sessionIdRef = useRef(0)
  const preparingRef = useRef(false)
  const activeUrlsRef = useRef<string[]>([])
  const fallbackTimerRef = useRef<number | null>(null)

  const pagesRef = useRef(pages)
  pagesRef.current = pages
  const rotationRef = useRef(rotation)
  rotationRef.current = rotation
  const languageRef = useRef(language)
  languageRef.current = language
  const flushHooksRef = useRef({
    discardFreshAnnotations,
    blurActiveTextEditor,
    flushBodyDrafts,
  })
  flushHooksRef.current = {
    discardFreshAnnotations,
    blurActiveTextEditor,
    flushBodyDrafts,
  }

  const clearFallbackTimer = useCallback(() => {
    if (fallbackTimerRef.current !== null) {
      window.clearTimeout(fallbackTimerRef.current)
      fallbackTimerRef.current = null
    }
  }, [])

  const revokeActiveUrls = useCallback(() => {
    const urls = activeUrlsRef.current
    if (urls.length === 0) return
    activeUrlsRef.current = []
    if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return
    for (const url of urls) {
      URL.revokeObjectURL(url)
    }
  }, [])

  const cleanupPrintPortal = useCallback(() => {
    clearFallbackTimer()
    preparingRef.current = false
    setPrintProgress(null)
    setPrintPages(null)
    revokeActiveUrls()
  }, [clearFallbackTimer, revokeActiveUrls])

  const cancelPrint = useCallback(() => {
    sessionIdRef.current += 1
    cleanupPrintPortal()
  }, [cleanupPrintPortal])

  const scheduleFallbackCleanup = useCallback((sessionId: number) => {
    clearFallbackTimer()
    fallbackTimerRef.current = window.setTimeout(() => {
      fallbackTimerRef.current = null
      if (sessionIdRef.current !== sessionId) return
      if (isPrintMediaActive()) return
      cleanupPrintPortal()
    }, FALLBACK_CLEANUP_MS)
  }, [clearFallbackTimer, cleanupPrintPortal])

  const triggerPrint = useCallback(() => {
    if (preparingRef.current) return
    const client = clientRef.current
    const currentPages = pagesRef.current
    if (!client || client.isDegraded || currentPages.length === 0) return

    // Clear any leftover portal state before starting a fresh print session.
    clearFallbackTimer()
    revokeActiveUrls()
    setPrintPages(null)

    const sessionId = ++sessionIdRef.current
    const currentRotation = rotationRef.current
    preparingRef.current = true
    setPrintProgress({ completed: 0, total: currentPages.length })

    const isStale = () => sessionIdRef.current !== sessionId || clientRef.current !== client

    void (async () => {
      try {
        flushHooksRef.current.discardFreshAnnotations()
        flushHooksRef.current.blurActiveTextEditor()
        flushHooksRef.current.flushBodyDrafts()
        await mutationQueueRef.current
        if (isStale() || client.isDegraded) {
          if (sessionIdRef.current === sessionId) cleanupPrintPortal()
          return
        }

        const rendered: PdfPrintPage[] = []
        // Sequential rendering (concurrency = 1) avoids flooding the single-threaded
        // MuPDF worker, allows immediate cancellation between pages, and lets
        // worker store trimming run cleanly within DEFAULT_WARM_WORKER_LIMITS.
        for (let pageIndex = 0; pageIndex < currentPages.length; pageIndex += 1) {
          if (isStale()) return
          const pageInfo = currentPages[pageIndex]!
          const targetWidth = computePdfPrintTargetWidth(pageInfo, currentRotation)
          let result = null
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              result = await client.render(pageIndex, targetWidth, currentRotation, {
                priority: 'low',
                includeWaeAnnotations: true,
              })
              break
            } catch (cause) {
              if (
                attempt === 0
                && cause instanceof MuPdfClientError
                && cause.code === 'render-superseded'
                && !isStale()
              ) {
                continue
              }
              throw cause
            }
          }
          if (isStale() || !result) return
          const url = URL.createObjectURL(new Blob([result.png], { type: 'image/png' }))
          activeUrlsRef.current.push(url)
          rendered.push({
            pageIndex,
            url,
            width: result.width,
            height: result.height,
          })
          setPrintProgress({ completed: pageIndex + 1, total: currentPages.length })
        }

        if (isStale()) return
        setPrintPages(rendered)
        setPrintProgress(null)

        await waitForPrintImagesReady(rendered.length)
        if (isStale()) return

        try {
          window.print()
        } finally {
          preparingRef.current = false
          if (!isStale()) {
            scheduleFallbackCleanup(sessionId)
          }
        }
      } catch (cause) {
        if (sessionIdRef.current === sessionId) {
          cleanupPrintPortal()
          console.error('[PdfPrint] Failed to prepare PDF for printing:', cause)
          window.alert(pdfMessage(languageRef.current, 'printFailed'))
        }
      }
    })()
  }, [cleanupPrintPortal, clearFallbackTimer, clientRef, mutationQueueRef, revokeActiveUrls, scheduleFallbackCleanup])

  // Clean up portal and revoke temporary print blob URLs as soon as the print dialog closes.
  useEffect(() => {
    if (!printPages) return
    const handleAfterPrint = () => {
      sessionIdRef.current += 1
      cleanupPrintPortal()
    }
    window.addEventListener('afterprint', handleAfterPrint)
    return () => window.removeEventListener('afterprint', handleAfterPrint)
  }, [printPages, cleanupPrintPortal])

  // Allow Escape to cancel print preparation while rasterizing.
  useEffect(() => {
    if (!printProgress) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        cancelPrint()
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [printProgress, cancelPrint])

  // Register PDF print handler with LightweightDocumentEditor whenever a PDF is loaded.
  const readyToPrint = !loading && !error && pages.length > 0
  useEffect(() => {
    if (!readyToPrint) {
      onRegisterPrint?.(null)
      return
    }
    onRegisterPrint?.(triggerPrint)
    return () => {
      onRegisterPrint?.(null)
    }
  }, [onRegisterPrint, readyToPrint, triggerPrint])

  // Always cancel and revoke temporary blob URLs on document switch or unmount.
  useEffect(() => () => {
    sessionIdRef.current += 1
    cleanupPrintPortal()
  }, [filePath, cleanupPrintPortal])

  return {
    printPages,
    printProgress,
    triggerPrint,
    cancelPrint,
  }
}

export function PdfPrintPortal({
  pages,
  pageAlt,
}: {
  pages: PdfPrintPage[] | null
  pageAlt: (pageNumber: number) => string
}) {
  if (!pages || pages.length === 0 || typeof document === 'undefined') return null
  return createPortal(
    <div
      className="pdf-print-document"
      data-testid="pdf-print-document"
      data-pdf-print-pages={pages.length}
      aria-hidden="true"
    >
      {pages.map((page) => (
        <div
          key={page.pageIndex}
          className="pdf-print-page"
          data-pdf-print-page={page.pageIndex + 1}
        >
          <img
            src={page.url}
            alt={pageAlt(page.pageIndex + 1)}
            className="pdf-print-page-image"
            width={page.width}
            height={page.height}
            decoding="sync"
          />
        </div>
      ))}
    </div>,
    document.body,
  )
}
