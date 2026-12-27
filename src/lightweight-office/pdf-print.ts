import type { PdfPageInfo, PdfRenderFormat, PdfRenderResult, PdfRotation } from './pdf/mupdf-protocol'
import { pdfViewSize } from './pdf/pdf-coordinates'

export const PDF_PRINT_ROOT_ATTR = 'data-pdf-print-root'
export const PDF_PRINT_PAGE_ATTR = 'data-pdf-print-page'
export const PDF_PRINT_ORIENTATION_ATTR = 'data-pdf-print-orientation'

export type PdfPrintOrientation = 'portrait' | 'landscape'

/** Default print target resolution in DPI (72 PDF points = 1 inch). */
export const DEFAULT_PRINT_DPI = 150
/** Per-page maximum raster side in pixels to respect MuPDF worker memory limits. */
export const MAX_PRINT_PAGE_SIDE = 2400
/** Per-page maximum pixel count (~18 MiB RGBA) to avoid browser OOM on large pages. */
export const MAX_PRINT_PAGE_PIXELS = 4_500_000
/** Document-wide pixel budget (~720 MiB RGBA) so very long PDFs scale down safely. */
export const MAX_TOTAL_PRINT_PIXELS = 180_000_000
/** Floor for per-page pixel budget so even huge documents remain legible. */
const MIN_PRINT_PAGE_PIXELS = 400_000

export const FALLBACK_CLEANUP_MS = 30_000

export interface PdfPrintRenderClient {
  render: (
    pageIndex: number,
    targetWidth: number,
    rotation: PdfRotation,
    options?: { priority?: 'high' | 'low'; epoch?: number; includeWaeAnnotations?: boolean; format?: PdfRenderFormat },
  ) => Promise<PdfRenderResult>
}

export interface PdfPrintProgress {
  completed: number
  total: number
}

export interface PdfPrintSizeOptions {
  dpi?: number
  maxSide?: number
  maxPixels?: number
  pageCount?: number
  maxTotalPixels?: number
}

export interface PdfPrintControllerOptions {
  getClient: () => PdfPrintRenderClient | null
  getPages: () => readonly PdfPageInfo[]
  getRotation: () => PdfRotation
  getScrollElement?: () => HTMLElement | null
  flushBeforePrint?: () => Promise<void> | void
  onProgress?: (progress: PdfPrintProgress | null) => void
  onError?: (error: unknown) => void
  dpi?: number
  maxSide?: number
  maxPixels?: number
  maxTotalPixels?: number
  fallbackCleanupMs?: number
  createObjectURL?: (blob: Blob) => string
  revokeObjectURL?: (url: string) => void
  print?: () => void
  decodeImage?: (img: HTMLImageElement) => Promise<void>
}

export interface PdfPrintController {
  triggerPrint: () => void
  prepareAndPrint: () => Promise<boolean>
  cancelPrint: () => void
  cleanupAfterPrint: () => void
  isPrinting: () => boolean
  dispose: () => void
}

interface SavedScrollOffset {
  scrollTop: number
  scrollLeft: number
}

/**
 * Determine the target printed sheet orientation for a PDF page under the
 * active view rotation.
 */
export function computePrintPageOrientation(
  page: Pick<PdfPageInfo, 'width' | 'height'>,
  rotation: PdfRotation,
): PdfPrintOrientation {
  const view = pdfViewSize(page, rotation)
  return view.width > view.height ? 'landscape' : 'portrait'
}

/**
 * Compute a bounded print-DPI target raster width for a PDF page under the
 * active view rotation, clamping both maximum side length and pixel area so
 * large-format or very long documents cannot exhaust MuPDF or browser memory.
 */
export function computePrintTargetWidth(
  page: Pick<PdfPageInfo, 'width' | 'height'>,
  rotation: PdfRotation,
  options?: PdfPrintSizeOptions,
): number {
  const view = pdfViewSize(page, rotation)
  if (!Number.isFinite(view.width) || !Number.isFinite(view.height) || view.width <= 0 || view.height <= 0) {
    return 1
  }
  const dpi = options?.dpi ?? DEFAULT_PRINT_DPI
  const maxSide = options?.maxSide ?? MAX_PRINT_PAGE_SIDE
  const maxPixels = options?.maxPixels ?? MAX_PRINT_PAGE_PIXELS
  const pageCount = Math.max(1, options?.pageCount ?? 1)
  const maxTotalPixels = options?.maxTotalPixels ?? MAX_TOTAL_PRINT_PIXELS
  const effectiveMaxPixels = Math.max(
    MIN_PRINT_PAGE_PIXELS,
    Math.min(maxPixels, Math.floor(maxTotalPixels / pageCount)),
  )

  const dpiScale = dpi / 72
  const sideScale = maxSide / Math.max(view.width, view.height)
  const pixelScale = Math.sqrt(effectiveMaxPixels / (view.width * view.height))
  const scale = Math.min(dpiScale, sideScale, pixelScale)
  return Math.max(1, Math.round(view.width * scale))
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

function defaultDecodeImage(img: HTMLImageElement): Promise<void> {
  if (typeof img.decode === 'function') {
    return img.decode().catch(() => undefined)
  }
  if (img.complete) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = () => {
      img.removeEventListener('load', done)
      img.removeEventListener('error', done)
      resolve()
    }
    img.addEventListener('load', done, { once: true })
    img.addEventListener('error', done, { once: true })
  })
}

/**
 * Coordinates dedicated print-DPI PDF rendering with browser printing.
 *
 * Interactive PdfViewer virtualizes off-screen pages as empty placeholders and
 * draws WAE annotations as editable DOM overlays. Before printing (via Ctrl+P
 * or File -> Print), this controller flushes any active inline text drafts,
 * renders every page sequentially through MuPdfWorkerClient.render at print DPI
 * with the active view rotation and baked WAE annotations (`format: 'png'`),
 * reports progress / supports cancellation, mounts the resulting images inside
 * a dedicated [data-pdf-print-root] container, invokes window.print(), and
 * revokes all temporary blob URLs + unmounts the container on afterprint.
 */
export function createPdfPrintController(options: PdfPrintControllerOptions): PdfPrintController {
  const createUrl = options.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob))
  const revokeUrl = options.revokeObjectURL ?? ((url: string) => URL.revokeObjectURL(url))
  const invokePrint = options.print ?? (() => window.print())
  const decodeImage = options.decodeImage ?? defaultDecodeImage
  const fallbackMs = options.fallbackCleanupMs ?? FALLBACK_CLEANUP_MS

  let printing = false
  let disposed = false
  let activeJobId = 0
  let mountedContainer: HTMLDivElement | null = null
  let savedScroll: SavedScrollOffset | null = null
  let pendingRaf: number | null = null
  let restoreScrollRaf: number | null = null
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null
  let removeFallbackReturnListeners: (() => void) | null = null
  const activeBlobUrls: string[] = []

  const clearPendingRaf = () => {
    if (pendingRaf !== null) {
      window.cancelAnimationFrame(pendingRaf)
      pendingRaf = null
    }
    if (restoreScrollRaf !== null) {
      window.cancelAnimationFrame(restoreScrollRaf)
      restoreScrollRaf = null
    }
  }

  const clearFallbackCleanup = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer)
      fallbackTimer = null
    }
    if (removeFallbackReturnListeners) {
      removeFallbackReturnListeners()
      removeFallbackReturnListeners = null
    }
  }

  const revokeAllBlobUrls = () => {
    while (activeBlobUrls.length > 0) {
      const url = activeBlobUrls.pop()
      if (!url) continue
      try {
        revokeUrl(url)
      } catch {
        // Ignore URL revocation errors during teardown.
      }
    }
  }

  const removeContainer = () => {
    if (mountedContainer) {
      mountedContainer.remove()
      mountedContainer = null
    }
  }

  const restoreScroll = () => {
    const state = savedScroll
    if (!state) return
    savedScroll = null
    const apply = () => {
      const scrollEl = options.getScrollElement?.()
      if (scrollEl) {
        scrollEl.scrollTop = state.scrollTop
        scrollEl.scrollLeft = state.scrollLeft
      }
    }
    apply()
    if (!disposed && typeof window.requestAnimationFrame === 'function') {
      restoreScrollRaf = window.requestAnimationFrame(() => {
        restoreScrollRaf = null
        if (!disposed) apply()
      })
    }
  }

  const cleanupAfterPrint = () => {
    clearPendingRaf()
    clearFallbackCleanup()
    activeJobId += 1
    removeContainer()
    revokeAllBlobUrls()
    restoreScroll()
    printing = false
    options.onProgress?.(null)
  }

  const cancelPrint = () => {
    cleanupAfterPrint()
  }

  const scheduleFallbackCleanup = () => {
    clearFallbackCleanup()
    const onWindowReturn = () => {
      if (disposed || isPrintMediaActive()) return
      cleanupAfterPrint()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      onWindowReturn()
    }
    window.addEventListener('focus', onWindowReturn)
    document.addEventListener('visibilitychange', onVisibilityChange)
    removeFallbackReturnListeners = () => {
      window.removeEventListener('focus', onWindowReturn)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null
      if (disposed || isPrintMediaActive()) return
      cleanupAfterPrint()
    }, fallbackMs)
  }

  const waitForNextFrame = (): Promise<void> => new Promise<void>((resolve) => {
    clearPendingRaf()
    if (typeof window.requestAnimationFrame === 'function') {
      pendingRaf = window.requestAnimationFrame(() => {
        pendingRaf = null
        resolve()
      })
    } else {
      resolve()
    }
  })

  const prepareAndPrint = async (): Promise<boolean> => {
    if (disposed || printing) return false
    const initialClient = options.getClient()
    const initialPages = options.getPages()
    if (!initialClient || initialPages.length === 0) return false

    // Ensure any previous print container, listeners, timers, and blob URLs
    // are cleaned up before starting a new print job.
    clearPendingRaf()
    clearFallbackCleanup()
    removeContainer()
    revokeAllBlobUrls()

    printing = true
    const jobId = ++activeJobId
    const scrollEl = options.getScrollElement?.()
    savedScroll = scrollEl
      ? { scrollTop: scrollEl.scrollTop, scrollLeft: scrollEl.scrollLeft }
      : null

    const isCancelled = () => disposed || jobId !== activeJobId
    options.onProgress?.({ completed: 0, total: initialPages.length })

    try {
      await options.flushBeforePrint?.()
      if (isCancelled()) {
        cleanupAfterPrint()
        return false
      }

      const client = options.getClient()
      const pages = options.getPages()
      const rotation = options.getRotation()
      if (!client || pages.length === 0) {
        cleanupAfterPrint()
        return false
      }

      const container = document.createElement('div')
      container.setAttribute(PDF_PRINT_ROOT_ATTR, 'true')
      container.setAttribute('data-testid', 'pdf-print-document')
      container.setAttribute('data-pdf-print-pages', String(pages.length))
      container.className = 'pdf-print-root pdf-print-document'
      container.setAttribute('aria-hidden', 'true')

      const images: HTMLImageElement[] = []

      for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
        if (isCancelled()) {
          cleanupAfterPrint()
          return false
        }
        const targetWidth = computePrintTargetWidth(pages[pageIndex], rotation, {
          dpi: options.dpi,
          maxSide: options.maxSide,
          maxPixels: options.maxPixels,
          pageCount: pages.length,
          maxTotalPixels: options.maxTotalPixels,
        })
        const rendered = await client.render(pageIndex, targetWidth, rotation, {
          priority: 'high',
          includeWaeAnnotations: true,
          format: 'png',
        })
        if (isCancelled()) {
          rendered.bitmap?.close()
          cleanupAfterPrint()
          return false
        }
        if (!rendered.png) {
          rendered.bitmap?.close()
          throw new Error('PDF print render did not return PNG image data')
        }
        const url = createUrl(new Blob([rendered.png], { type: 'image/png' }))
        activeBlobUrls.push(url)

        const orientation = computePrintPageOrientation(pages[pageIndex], rotation)
        const sheet = document.createElement('div')
        sheet.setAttribute(PDF_PRINT_PAGE_ATTR, String(pageIndex + 1))
        sheet.setAttribute(PDF_PRINT_ORIENTATION_ATTR, orientation)
        sheet.className = 'pdf-print-page'

        const img = document.createElement('img')
        img.className = 'pdf-print-page-image'
        img.src = url
        img.alt = ''
        img.width = rendered.width
        img.height = rendered.height
        img.decoding = 'sync'
        img.draggable = false
        sheet.appendChild(img)
        container.appendChild(sheet)
        images.push(img)
        options.onProgress?.({ completed: pageIndex + 1, total: pages.length })
      }

      if (isCancelled()) {
        cleanupAfterPrint()
        return false
      }

      // Remove any stray container before mounting the fresh print tree.
      removeContainer()
      document.body.appendChild(container)
      mountedContainer = container
      options.onProgress?.(null)

      await Promise.allSettled(images.map((img) => decodeImage(img)))
      if (isCancelled()) {
        cleanupAfterPrint()
        return false
      }

      await waitForNextFrame()
      if (isCancelled()) {
        cleanupAfterPrint()
        return false
      }

      try {
        invokePrint()
      } finally {
        if (!disposed && jobId === activeJobId) {
          scheduleFallbackCleanup()
        }
      }
      return true
    } catch (err) {
      console.warn('[PdfPrint] Failed to prepare PDF pages for print:', err)
      cleanupAfterPrint()
      options.onError?.(err)
      return false
    }
  }

  const triggerPrint = () => {
    void prepareAndPrint()
  }

  const onAfterPrint = () => {
    if (!printing && !mountedContainer && activeBlobUrls.length === 0) return
    cleanupAfterPrint()
  }

  const printMediaQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('print')
    : null

  const onPrintMediaChange = (event: MediaQueryListEvent) => {
    if (!event.matches && (printing || mountedContainer || activeBlobUrls.length > 0)) {
      cleanupAfterPrint()
    }
  }

  window.addEventListener('afterprint', onAfterPrint)
  printMediaQuery?.addEventListener?.('change', onPrintMediaChange)

  const dispose = () => {
    if (disposed) return
    disposed = true
    window.removeEventListener('afterprint', onAfterPrint)
    printMediaQuery?.removeEventListener?.('change', onPrintMediaChange)
    cleanupAfterPrint()
  }

  return {
    triggerPrint,
    prepareAndPrint,
    cancelPrint,
    cleanupAfterPrint,
    isPrinting: () => printing,
    dispose,
  }
}
