import { useEffect, useRef } from 'react'
import { MuPdfClientError, type MuPdfWorkerClient } from '../pdf/mupdf-client'
import type { PdfPageInfo, PdfRotation } from '../pdf/mupdf-protocol'
import { scheduleBlobUrlRevoke } from '../pdf/pdf-viewer-utils'
import type { RenderedPage } from './PdfViewer'

export interface InFlightRender {
  width: number
  rotation: PdfRotation
  sequence: number
  priority?: 'high' | 'low'
}

export type PdfRenderClient = Pick<MuPdfWorkerClient, 'render'>
  & Partial<Pick<MuPdfWorkerClient, 'cancelRenders'>>

// Retain rendered page bitmaps in LRU order bounded by both page count and a
// decoded RGBA byte ceiling (default 96 MiB) so scrolling stays crisp without
// pinning hundreds of MiB of decoded bitmaps in Chromium image/GPU caches.
export const MAX_RENDERED_PAGES = 20
export const DEFAULT_MAX_RENDERED_RGBA_BYTES = 96 * 1024 * 1024
// Debounce re-rasterization during continuous Ctrl+Wheel zoom / sidebar drag
// resize while CSS smoothly scales the existing crisp 2x bitmap at 60fps.
const WIDTH_CHANGE_DEBOUNCE_MS = 100

export interface PdfVisibleRendersOptions {
  clientRef: React.MutableRefObject<PdfRenderClient | null>
  pages: PdfPageInfo[]
  visiblePages?: number[]
  renderTargets: number[]
  renderTargetsRef: React.MutableRefObject<Set<number>>
  prevRenderConfigRef: React.MutableRefObject<{
    client?: PdfRenderClient | null
    devicePixelRatio?: number
    displayWidth: number
    rotation: PdfRotation
    pagesLength: number
    targetsKey: string
  }>
  displayWidth: number
  rotation: PdfRotation
  renderEpochRef: React.MutableRefObject<number>
  inFlightRendersRef: React.MutableRefObject<Map<number, InFlightRender>>
  renderedPagesRef: React.MutableRefObject<Map<number, RenderedPage>>
  setRenderRevision: React.Dispatch<React.SetStateAction<number>>
  devicePixelRatio: number
  forcedRerenderRef: React.MutableRefObject<Set<number>>
  renderSequenceRef: React.MutableRefObject<Map<number, number>>
  renderDispatchTick: number
  maxRenderedBytes?: number
}

export function computeRenderedRgbaBytes(width: number, height: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 0
  return Math.round(width) * Math.round(height) * 4
}

export function totalRenderedRgbaBytes(renderedPages: Map<number, RenderedPage>): number {
  let total = 0
  for (const rendered of renderedPages.values()) {
    total += rendered.decodedBytes ?? 0
  }
  return total
}

export function evictRenderedLru(
  renderedPages: Map<number, RenderedPage>,
  protectedTargets: Set<number>,
  options?: {
    maxPages?: number
    maxBytes?: number
    visibleTargets?: Set<number>
  },
): boolean {
  const maxPages = Math.max(1, options?.maxPages ?? MAX_RENDERED_PAGES)
  const maxBytes = Math.max(0, options?.maxBytes ?? DEFAULT_MAX_RENDERED_RGBA_BYTES)
  let totalBytes = totalRenderedRgbaBytes(renderedPages)
  if (renderedPages.size <= maxPages && totalBytes <= maxBytes) return false

  let changed = false
  // Pass 1: evict LRU pages outside the active renderTargets (visible + overscan).
  for (const [index, rendered] of renderedPages) {
    if (renderedPages.size <= maxPages && totalBytes <= maxBytes) break
    if (protectedTargets.has(index)) continue
    scheduleBlobUrlRevoke(rendered.url)
    renderedPages.delete(index)
    totalBytes -= rendered.decodedBytes ?? 0
    changed = true
  }

  // Pass 2: if high zoom still pushes overscan bitmaps above the RGBA byte cap,
  // evict non-visible overscan pages while always protecting currently visible pages.
  const visibleTargets = options?.visibleTargets
  if (visibleTargets && (renderedPages.size > maxPages || totalBytes > maxBytes)) {
    for (const [index, rendered] of renderedPages) {
      if (renderedPages.size <= maxPages && totalBytes <= maxBytes) break
      if (visibleTargets.has(index)) continue
      scheduleBlobUrlRevoke(rendered.url)
      renderedPages.delete(index)
      totalBytes -= rendered.decodedBytes ?? 0
      changed = true
    }
  }
  return changed
}

export interface ConsumeForcedRerendersResult {
  staleWidths: Map<number, number>
  evictedCachedBitmap: boolean
}

export function consumeForcedRerenders(
  forcedRerenders: Set<number>,
  targets: ReadonlySet<number>,
  targetWidthAll: number,
  renderedPages: Map<number, RenderedPage>,
  inFlightRenders: Map<number, InFlightRender>,
  revokeBlobUrl: (url: string) => void = scheduleBlobUrlRevoke,
): ConsumeForcedRerendersResult {
  const staleWidths = new Map<number, number>()
  let evictedCachedBitmap = false
  if (forcedRerenders.size > 0) {
    for (const pageIndex of forcedRerenders) {
      if (targets.has(pageIndex)) {
        staleWidths.set(pageIndex, targetWidthAll)
        continue
      }
      const cached = renderedPages.get(pageIndex)
      if (cached) {
        revokeBlobUrl(cached.url)
        renderedPages.delete(pageIndex)
        evictedCachedBitmap = true
      }
      inFlightRenders.delete(pageIndex)
    }
    forcedRerenders.clear()
  }
  return { staleWidths, evictedCachedBitmap }
}

export function dispatchPdfVisibleRenders(
  options: Omit<PdfVisibleRendersOptions, 'renderDispatchTick'> & {
    visiblePagesRef?: React.MutableRefObject<Set<number>>
  },
  client: PdfRenderClient,
): void {
  const {
    clientRef,
    pages,
    visiblePages,
    renderTargets,
    renderTargetsRef,
    prevRenderConfigRef,
    displayWidth,
    rotation,
    renderEpochRef,
    inFlightRendersRef,
    renderedPagesRef,
    setRenderRevision,
    devicePixelRatio,
    forcedRerenderRef,
    renderSequenceRef,
    maxRenderedBytes = DEFAULT_MAX_RENDERED_RGBA_BYTES,
    visiblePagesRef,
  } = options
  if (clientRef.current !== client) return
  const targets = new Set(renderTargets)
  const visibleSet = new Set(visiblePages && visiblePages.length > 0 ? visiblePages : renderTargets.slice(0, 2))
  renderTargetsRef.current = targets
  if (visiblePagesRef) visiblePagesRef.current = visibleSet
  const targetsKey = renderTargets.join(',')
  const currentPrev = prevRenderConfigRef.current
  const configChanged =
    currentPrev.client !== client
    || currentPrev.devicePixelRatio !== devicePixelRatio
    || currentPrev.displayWidth !== displayWidth
    || currentPrev.rotation !== rotation
    || currentPrev.pagesLength !== pages.length
  const targetsChanged = currentPrev.targetsKey !== targetsKey
  prevRenderConfigRef.current = {
    client,
    devicePixelRatio,
    displayWidth,
    rotation,
    pagesLength: pages.length,
    targetsKey,
  }
  if (configChanged) {
    renderEpochRef.current += 1
    // In-flight results belong to the old geometry; they resolve stale.
    inFlightRendersRef.current.clear()
    client.cancelRenders?.({ keepPages: renderTargets, minEpoch: renderEpochRef.current })
  } else if (targetsChanged) {
    for (const pageIndex of [...inFlightRendersRef.current.keys()]) {
      if (!targets.has(pageIndex)) {
        inFlightRendersRef.current.delete(pageIndex)
      }
    }
    client.cancelRenders?.({ keepPages: renderTargets, minEpoch: renderEpochRef.current })
  }
  const epoch = renderEpochRef.current

  // Touch active target pages in LRU order and only evict beyond the page/RGBA budget.
  for (const pageIndex of renderTargets) {
    const hit = renderedPagesRef.current.get(pageIndex)
    if (hit) {
      renderedPagesRef.current.delete(pageIndex)
      renderedPagesRef.current.set(pageIndex, hit)
    }
  }
  if (evictRenderedLru(renderedPagesRef.current, targets, {
    maxBytes: maxRenderedBytes,
    visibleTargets: visibleSet,
  })) {
    setRenderRevision((value) => value + 1)
  }

  // 正文行替换成功后需要新位图，但保留旧图垫底，等新位图就绪后再替换，
  // 避免提交后出现空白帧（点击外部时的闪烁）。
  // 1K / 100% DPI 屏幕下默认 1x 栅格化发糊；使用 >=2x 超采样并严格对齐像素宽度，
  // 避免 ±10% 旧图拉伸造成的双线性模糊。
  const deviceScale = Math.min(Math.max(devicePixelRatio * 1.5, 2), 3)
  const targetWidthAll = Math.max(64, Math.round(displayWidth * deviceScale))
  const { staleWidths, evictedCachedBitmap } = consumeForcedRerenders(
    forcedRerenderRef.current,
    targets,
    targetWidthAll,
    renderedPagesRef.current,
    inFlightRendersRef.current,
  )
  if (evictedCachedBitmap) {
    setRenderRevision((value) => value + 1)
  }

  for (const pageIndex of renderTargets) {
    const forced = staleWidths.has(pageIndex)
    const requiredWidth = targetWidthAll
    const currentRendered = renderedPagesRef.current.get(pageIndex)
    if (
      !forced
      && currentRendered
      && currentRendered.rotation === rotation
      && currentRendered.deviceScale === deviceScale
      && Math.abs(requiredWidth - currentRendered.targetWidth) <= 1
    ) continue

    const priority = visibleSet.has(pageIndex) ? 'high' : 'low'
    // F8: de-duplicate in-flight requests. Every scroll tick re-runs this
    // effect; without this gate pages already rendering were requested a
    // second time. The sequence makes stale responses (older request
    // resolving after a newer one) drop instead of overwriting a fresh
    // bitmap. Allow upgrading a queued low-priority lookahead to high.
    const inFlight = inFlightRendersRef.current.get(pageIndex)
    if (
      !forced
      && inFlight
      && inFlight.width === requiredWidth
      && inFlight.rotation === rotation
      && !(priority === 'high' && inFlight.priority === 'low')
    ) continue
    const sequence = inFlight?.sequence !== undefined
      ? inFlight.sequence + 1
      : (renderSequenceRef.current.get(pageIndex) ?? 0) + 1
    renderSequenceRef.current.set(pageIndex, sequence)
    inFlightRendersRef.current.set(pageIndex, {
      width: requiredWidth,
      rotation,
      sequence,
      priority,
    })
    // The success and failure paths must agree on ownership. In particular
    // an unmounted worker cannot report an error for the replacement view.
    const ownsRequest = () => clientRef.current === client
      && renderEpochRef.current === epoch
      && inFlightRendersRef.current.get(pageIndex)?.sequence === sequence
    void client.render(pageIndex, requiredWidth, rotation, { priority, epoch })
      .then((result) => {
        if (!ownsRequest()) return
        inFlightRendersRef.current.delete(pageIndex)
        if (!renderTargetsRef.current.has(pageIndex)) return
        const url = URL.createObjectURL(new Blob([result.png], { type: 'image/png' }))
        const pageInfo = pages[pageIndex]
        const swapped = rotation === 90 || rotation === 270
        const fallbackHeight = pageInfo && pageInfo.width > 0 && pageInfo.height > 0
          ? Math.max(1, Math.round(requiredWidth * (swapped ? pageInfo.width / pageInfo.height : pageInfo.height / pageInfo.width)))
          : requiredWidth
        const renderedWidth = Number.isFinite(result.width) && result.width > 0 ? result.width : requiredWidth
        const renderedHeight = Number.isFinite(result.height) && result.height > 0 ? result.height : fallbackHeight
        const decodedBytes = computeRenderedRgbaBytes(renderedWidth, renderedHeight)
        const previous = renderedPagesRef.current.get(pageIndex)
        if (previous) renderedPagesRef.current.delete(pageIndex)
        renderedPagesRef.current.set(pageIndex, {
          url,
          targetWidth: requiredWidth,
          rotation,
          deviceScale,
          width: renderedWidth,
          height: renderedHeight,
          decodedBytes,
        })
        if (previous) scheduleBlobUrlRevoke(previous.url)
        evictRenderedLru(renderedPagesRef.current, renderTargetsRef.current, {
          maxBytes: maxRenderedBytes,
          visibleTargets: visiblePagesRef?.current ?? visibleSet,
        })
        setRenderRevision((value) => value + 1)
      })
      .catch((cause) => {
        if (!ownsRequest()) return
        inFlightRendersRef.current.delete(pageIndex)
        if (cause instanceof MuPdfClientError && cause.code === 'render-superseded') return
        if (renderTargetsRef.current.has(pageIndex)) {
          console.error('[PdfViewer] page render failed:', pageIndex + 1, cause)
        }
      })
  }
}

export function usePdfVisibleRenders({
    clientRef, pages, visiblePages, renderTargets, renderTargetsRef, prevRenderConfigRef, displayWidth, rotation,
    renderEpochRef, inFlightRendersRef, renderedPagesRef, setRenderRevision, devicePixelRatio,
    forcedRerenderRef, renderSequenceRef, renderDispatchTick, maxRenderedBytes = DEFAULT_MAX_RENDERED_RGBA_BYTES
}: PdfVisibleRendersOptions) {
  const visiblePagesRef = useRef<Set<number>>(new Set())
  useEffect(() => {
    const client = clientRef.current
    if (!client || pages.length === 0) {
      inFlightRendersRef.current.clear()
      prevRenderConfigRef.current = {
        client: null,
        devicePixelRatio: 0,
        displayWidth: 0,
        rotation: 0,
        pagesLength: 0,
        targetsKey: '',
      }
      return
    }
    const targets = new Set(renderTargets)
    const visibleSet = new Set(visiblePages && visiblePages.length > 0 ? visiblePages : renderTargets.slice(0, 2))
    // Live target sets consulted when renders resolve; the closure `targets`
    // above is stale by then (F8).
    renderTargetsRef.current = targets
    visiblePagesRef.current = visibleSet

    const previousConfig = prevRenderConfigRef.current
    const widthOnlyChange =
      renderedPagesRef.current.size > 0
      && forcedRerenderRef.current.size === 0
      && previousConfig.client === client
      && previousConfig.devicePixelRatio === devicePixelRatio
      && previousConfig.rotation === rotation
      && previousConfig.pagesLength === pages.length
      && previousConfig.displayWidth > 0
      && previousConfig.displayWidth !== displayWidth

    const dispatch = () => {
      dispatchPdfVisibleRenders({
        clientRef,
        pages,
        visiblePages,
        renderTargets,
        renderTargetsRef,
        prevRenderConfigRef,
        displayWidth,
        rotation,
        renderEpochRef,
        inFlightRendersRef,
        renderedPagesRef,
        setRenderRevision,
        devicePixelRatio,
        forcedRerenderRef,
        renderSequenceRef,
        maxRenderedBytes,
        visiblePagesRef,
      }, client)
    }

    if (widthOnlyChange) {
      const timer = window.setTimeout(dispatch, WIDTH_CHANGE_DEBOUNCE_MS)
      return () => window.clearTimeout(timer)
    }
    dispatch()
  }, [devicePixelRatio, displayWidth, maxRenderedBytes, pages.length, renderDispatchTick, renderTargets, rotation, visiblePages])
}
