import { MuPdfClientError } from './pdf/mupdf-client'
import type { PdfPageInfo, PdfRenderFormat, PdfRenderResult, PdfRenderScope, PdfRotation } from './pdf/mupdf-protocol'
import { pdfViewSize } from './pdf/pdf-coordinates'
import {
  injectDynamicPageRules,
  type DynamicPageRulesHandle,
  type PrintPageSizeTarget,
} from './print-page-rules'
import { bindPrintMediaLifecycle, isPrintMediaActive } from './utils/print-media-lifecycle'

export const PDF_PRINT_ROOT_ATTR = 'data-pdf-print-root'
export const PDF_PRINT_PAGE_ATTR = 'data-pdf-print-page'
export const PDF_PRINT_PAGE_RULES_ATTR = 'data-pdf-print-page-rules'
const PDF_PRINT_NAMED_PAGE_PREFIX = 'wae-pdf-page-'

/** Default print target resolution in DPI (72 PDF points = 1 inch). */
export const DEFAULT_PRINT_DPI = 150
/** Per-page maximum raster side in pixels to respect MuPDF worker memory limits. */
export const MAX_PRINT_PAGE_SIDE = 2400
/** Per-page maximum pixel count (~18 MiB RGBA) to avoid browser OOM on large pages. */
export const MAX_PRINT_PAGE_PIXELS = 4_500_000
/** Document-wide pixel budget (~720 MiB RGBA) so very long PDFs scale down safely. */
export const MAX_TOTAL_PRINT_PIXELS = 180_000_000
/** Maximum number of PDF pages supported for browser DOM print rendering. */
export const MAX_PRINT_PAGES = 450
/** Floor for per-page pixel budget when total document pixels stay within MAX_TOTAL_PRINT_PIXELS. */
const MIN_PRINT_PAGE_PIXELS = 400_000
/** Maximum number of print images decoded concurrently to avoid simultaneous RGBA spikes. */
export const PRINT_IMAGE_DECODE_BATCH_SIZE = 4

/** Long safety-net cleanup timeout when a WebView never fires lifecycle or focus events. */
export const DEFAULT_FALLBACK_CLEANUP_MS = 60_000

export interface PdfPrintRenderClient {
  render: (
    pageIndex: number,
    targetWidth: number,
    rotation: PdfRotation,
    options?: {
      priority?: 'high' | 'low'
      epoch?: number
      includeWaeAnnotations?: boolean
      format?: PdfRenderFormat
      scope?: PdfRenderScope
    },
  ) => Promise<PdfRenderResult>
  cancelRenders?: (options?: { keepPages?: number[]; minEpoch?: number; scope?: PdfRenderScope }) => void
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
  canPrint?: () => boolean
  getScrollElement?: () => HTMLElement | null
  flushBeforePrint?: () => Promise<void> | void
  onProgress?: (progress: PdfPrintProgress | null) => void
  onError?: (error: unknown) => void
  dpi?: number
  maxSide?: number
  maxPixels?: number
  maxTotalPixels?: number
  maxPages?: number
  fallbackCleanupMs?: number
  createObjectURL?: (blob: Blob) => string
  revokeObjectURL?: (url: string) => void
  print?: () => void
  decodeImage?: (img: HTMLImageElement) => Promise<void>
  decodeBatchSize?: number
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
  const totalBudgetPerPage = Math.max(1, Math.floor(maxTotalPixels / pageCount))
  const perPageCap = Math.min(maxPixels, totalBudgetPerPage)
  const effectiveMaxPixels = pageCount * MIN_PRINT_PAGE_PIXELS <= maxTotalPixels
    ? Math.min(totalBudgetPerPage, Math.max(MIN_PRINT_PAGE_PIXELS, perPageCap))
    : Math.max(1, perPageCap)

  const dpiScale = dpi / 72
  const sideScale = maxSide / Math.max(view.width, view.height)
  const pixelScale = Math.sqrt(effectiveMaxPixels / (view.width * view.height))
  const scale = Math.min(dpiScale, sideScale, pixelScale)
  let width = Math.max(1, Math.round(view.width * scale))
  while (width > 1 && width * Math.round(width * (view.height / view.width)) > totalBudgetPerPage) {
    width -= 1
  }
  return width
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

async function decodeImagesBounded(
  images: readonly HTMLImageElement[],
  decodeImage: (img: HTMLImageElement) => Promise<void>,
  isCancelled: () => boolean,
  batchSize: number,
): Promise<void> {
  const step = Math.max(1, Math.floor(batchSize))
  for (let index = 0; index < images.length; index += step) {
    if (isCancelled()) return
    const batch = images.slice(index, index + step)
    await Promise.allSettled(batch.map((img) => decodeImage(img)))
  }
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
  const fallbackMs = options.fallbackCleanupMs ?? DEFAULT_FALLBACK_CLEANUP_MS
  const maxPages = typeof options.maxPages === 'number'
    && Number.isFinite(options.maxPages)
    && options.maxPages >= 1
    ? Math.floor(options.maxPages)
    : MAX_PRINT_PAGES

  let printing = false
  let disposed = false
  let activeJobId = 0
  let mountedContainer: HTMLDivElement | null = null
  let mountedPageRules: DynamicPageRulesHandle | null = null
  let savedScroll: SavedScrollOffset | null = null
  let pendingRaf: number | null = null
  let restoreScrollRaf: number | null = null
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null
  let recoveryAttached = false
  const activeBlobUrls: string[] = []

  const hasActivePrintState = () => (
    printing
    || mountedContainer !== null
    || mountedPageRules !== null
    || activeBlobUrls.length > 0
  )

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

  const clearFallbackTimer = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer)
      fallbackTimer = null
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

  const removePageRules = () => {
    if (mountedPageRules) {
      mountedPageRules.cleanup()
      mountedPageRules = null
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

  const onPostDialogRecovery = () => {
    if (disposed || !hasActivePrintState() || isPrintMediaActive()) return
    cleanupAfterPrint()
  }

  const onVisibilityRecovery = () => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    onPostDialogRecovery()
  }

  const detachPostDialogRecovery = () => {
    if (!recoveryAttached) return
    recoveryAttached = false
    window.removeEventListener('focus', onPostDialogRecovery)
    window.removeEventListener('pointerdown', onPostDialogRecovery)
    window.removeEventListener('keydown', onPostDialogRecovery)
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityRecovery)
    }
  }

  const attachPostDialogRecovery = () => {
    if (recoveryAttached || disposed || !hasActivePrintState()) return
    recoveryAttached = true
    window.addEventListener('focus', onPostDialogRecovery)
    window.addEventListener('pointerdown', onPostDialogRecovery)
    window.addEventListener('keydown', onPostDialogRecovery)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityRecovery)
    }
  }

  const cleanupAfterPrint = () => {
    clearPendingRaf()
    clearFallbackTimer()
    detachPostDialogRecovery()
    activeJobId += 1
    removePageRules()
    removeContainer()
    revokeAllBlobUrls()
    restoreScroll()
    printing = false
    options.onProgress?.(null)
  }

  const cancelPrint = () => {
    options.getClient()?.cancelRenders?.({ scope: 'print' })
    cleanupAfterPrint()
  }

  const scheduleFallbackCleanup = () => {
    clearFallbackTimer()
    if (disposed) return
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

  const rejectPageLimitExceeded = (pageCount: number): false => {
    const err = new Error(
      `PDF print page limit exceeded: document has ${pageCount} pages (maximum supported: ${maxPages}).`,
    )
    cleanupAfterPrint()
    options.onError?.(err)
    return false
  }

  const prepareAndPrint = async (): Promise<boolean> => {
    if (disposed || printing) {
      return false
    }
    if (options.canPrint && !options.canPrint()) {
      const err = new MuPdfClientError('print-not-permitted', 'This PDF does not permit printing')
      cleanupAfterPrint()
      options.onError?.(err)
      return false
    }
    const initialClient = options.getClient()
    const initialPages = options.getPages()
    if (!initialClient || initialPages.length === 0) return false
    if (initialPages.length > maxPages) {
      return rejectPageLimitExceeded(initialPages.length)
    }

    // Clear any leftover print state before starting a fresh job.
    clearPendingRaf()
    clearFallbackTimer()
    detachPostDialogRecovery()
    removePageRules()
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
        return false
      }

      const client = options.getClient()
      const pages = options.getPages()
      const rotation = options.getRotation()
      if (!client || pages.length === 0) {
        cleanupAfterPrint()
        return false
      }
      if (pages.length > maxPages) {
        return rejectPageLimitExceeded(pages.length)
      }

      const container = document.createElement('div')
      container.setAttribute(PDF_PRINT_ROOT_ATTR, 'true')
      container.setAttribute('data-testid', 'pdf-print-document')
      container.setAttribute('data-pdf-print-pages', String(pages.length))
      container.className = 'pdf-print-root pdf-print-document'
      container.setAttribute('aria-hidden', 'true')

      const images: HTMLImageElement[] = []
      const pageTargets: PrintPageSizeTarget[] = []

      for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
        if (isCancelled()) {
          return false
        }
        const pageInfo = pages[pageIndex]
        const targetWidth = computePrintTargetWidth(pageInfo, rotation, {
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
          scope: 'print',
        })
        if (isCancelled()) {
          rendered.bitmap?.close()
          return false
        }
        if (!rendered.png) {
          rendered.bitmap?.close()
          throw new Error('PDF print render did not return PNG image data')
        }
        const url = createUrl(new Blob([rendered.png], { type: 'image/png' }))
        activeBlobUrls.push(url)

        const sheet = document.createElement('div')
        sheet.setAttribute(PDF_PRINT_PAGE_ATTR, String(pageIndex + 1))
        sheet.className = 'pdf-print-page'

        const viewSize = pdfViewSize(pageInfo, rotation)
        if (
          Number.isFinite(viewSize.width)
          && Number.isFinite(viewSize.height)
          && viewSize.width > 0
          && viewSize.height > 0
        ) {
          sheet.style.width = `${viewSize.width}pt`
          sheet.style.height = `${viewSize.height}pt`
          pageTargets.push({
            element: sheet,
            width: viewSize.width,
            height: viewSize.height,
          })
        }

        const img = document.createElement('img')
        img.className = 'pdf-print-page-image'
        img.src = url
        img.alt = ''
        img.width = rendered.width
        img.height = rendered.height
        img.decoding = 'async'
        img.draggable = false
        sheet.appendChild(img)
        container.appendChild(sheet)
        images.push(img)
        options.onProgress?.({ completed: pageIndex + 1, total: pages.length })
      }

      if (isCancelled()) {
        return false
      }

      // Remove any stray container/rules before mounting the fresh print tree.
      removePageRules()
      removeContainer()
      mountedPageRules = injectDynamicPageRules({
        items: pageTargets,
        unit: 'pt',
        styleAttr: PDF_PRINT_PAGE_RULES_ATTR,
        namedPagePrefix: PDF_PRINT_NAMED_PAGE_PREFIX,
      })
      document.body.appendChild(container)
      mountedContainer = container
      options.onProgress?.(null)

      const decodeBatchSize = Math.max(1, options.decodeBatchSize ?? PRINT_IMAGE_DECODE_BATCH_SIZE)
      await decodeImagesBounded(images, decodeImage, isCancelled, decodeBatchSize)
      if (isCancelled()) {
        return false
      }

      await waitForNextFrame()
      if (isCancelled()) {
        return false
      }

      let printThrew = false
      try {
        invokePrint()
      } catch (err) {
        printThrew = true
        throw err
      } finally {
        if (!printThrew && !disposed && jobId === activeJobId && hasActivePrintState()) {
          attachPostDialogRecovery()
          scheduleFallbackCleanup()
        }
      }
      return true
    } catch (err) {
      if (isCancelled()) {
        return false
      }
      console.warn('[PdfPrint] Failed to prepare PDF pages for print:', err)
      cleanupAfterPrint()
      options.onError?.(err)
      return false
    }
  }

  const triggerPrint = () => {
    void prepareAndPrint()
  }

  const onExitPrint = () => {
    if (!hasActivePrintState()) return
    cleanupAfterPrint()
  }

  const unbindPrintMedia = bindPrintMediaLifecycle({
    onExitPrint,
  })

  const dispose = () => {
    if (disposed) return
    const wasPrinting = printing
    disposed = true
    unbindPrintMedia()
    if (wasPrinting) {
      options.getClient()?.cancelRenders?.({ scope: 'print' })
    }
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
