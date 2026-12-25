import { useEffect } from 'react'
import { MuPdfClientError, type MuPdfWorkerClient } from '../pdf/mupdf-client'
import type { PdfPageInfo, PdfRotation } from '../pdf/mupdf-protocol'
import { scheduleBlobUrlRevoke } from '../pdf/pdf-viewer-utils'
import type { RenderedPage } from './PdfViewer'

export interface InFlightRender {
  width: number
  rotation: PdfRotation
  sequence: number
}

export type PdfRenderClient = Pick<MuPdfWorkerClient, 'render'>

// Retain up to 20 rendered page bitmaps in LRU order so scrolling back and
// forth or toggling Single/Two-page layout serves cached pages in 0ms.
const MAX_RENDERED_PAGES = 20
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
}

function evictRenderedLru(
  renderedPages: Map<number, RenderedPage>,
  protectedTargets: Set<number>,
): boolean {
  let changed = false
  if (renderedPages.size <= MAX_RENDERED_PAGES) return false
  for (const [index, rendered] of renderedPages) {
    if (renderedPages.size <= MAX_RENDERED_PAGES) break
    if (protectedTargets.has(index)) continue
    scheduleBlobUrlRevoke(rendered.url)
    renderedPages.delete(index)
    changed = true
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
  options: Omit<PdfVisibleRendersOptions, 'renderDispatchTick'>,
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
  } = options
  if (clientRef.current !== client) return
  const targets = new Set(renderTargets)
  const visibleSet = new Set(visiblePages && visiblePages.length > 0 ? visiblePages : renderTargets.slice(0, 2))
  renderTargetsRef.current = targets
  const targetsKey = renderTargets.join(',')
  const currentPrev = prevRenderConfigRef.current
  const configChanged =
    currentPrev.client !== client
    || currentPrev.devicePixelRatio !== devicePixelRatio
    || currentPrev.displayWidth !== displayWidth
    || currentPrev.rotation !== rotation
    || currentPrev.pagesLength !== pages.length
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
  }
  const epoch = renderEpochRef.current

  // Touch active target pages in LRU order and only evict beyond MAX_RENDERED_PAGES.
  for (const pageIndex of renderTargets) {
    const hit = renderedPagesRef.current.get(pageIndex)
    if (hit) {
      renderedPagesRef.current.delete(pageIndex)
      renderedPagesRef.current.set(pageIndex, hit)
    }
  }
  if (evictRenderedLru(renderedPagesRef.current, targets)) {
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

    // F8: de-duplicate in-flight requests. Every scroll tick re-runs this
    // effect; without this gate pages already rendering were requested a
    // second time. The sequence makes stale responses (older request
    // resolving after a newer one) drop instead of overwriting a fresh
    // bitmap.
    const inFlight = inFlightRendersRef.current.get(pageIndex)
    if (
      !forced
      && inFlight
      && inFlight.width === requiredWidth
      && inFlight.rotation === rotation
    ) continue
    const sequence = inFlight?.sequence !== undefined
      ? inFlight.sequence + 1
      : (renderSequenceRef.current.get(pageIndex) ?? 0) + 1
    renderSequenceRef.current.set(pageIndex, sequence)
    inFlightRendersRef.current.set(pageIndex, {
      width: requiredWidth,
      rotation,
      sequence,
    })
    const priority = visibleSet.has(pageIndex) ? 'high' : 'low'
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
        const previous = renderedPagesRef.current.get(pageIndex)
        if (previous) renderedPagesRef.current.delete(pageIndex)
        renderedPagesRef.current.set(pageIndex, {
          url,
          targetWidth: requiredWidth,
          rotation,
          deviceScale,
        })
        if (previous) scheduleBlobUrlRevoke(previous.url)
        evictRenderedLru(renderedPagesRef.current, renderTargetsRef.current)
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
    forcedRerenderRef, renderSequenceRef, renderDispatchTick
}: PdfVisibleRendersOptions) {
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
    // Live target set consulted when renders resolve; the closure `targets`
    // above is stale by then (F8).
    renderTargetsRef.current = targets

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
      }, client)
    }

    if (widthOnlyChange) {
      const timer = window.setTimeout(dispatch, WIDTH_CHANGE_DEBOUNCE_MS)
      return () => window.clearTimeout(timer)
    }
    dispatch()
  }, [devicePixelRatio, displayWidth, pages.length, renderDispatchTick, renderTargets, rotation, visiblePages])
}
