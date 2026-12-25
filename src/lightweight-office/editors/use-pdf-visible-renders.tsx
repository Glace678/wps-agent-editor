import { useEffect } from 'react'
import { MuPdfWorkerClient } from '../pdf/mupdf-client'
import type { PdfPageInfo, PdfRotation } from '../pdf/mupdf-protocol'
import { scheduleBlobUrlRevoke } from '../pdf/pdf-viewer-utils'
import type { RenderedPage } from './PdfViewer'

interface PdfVisibleRendersOptions {
  clientRef: React.MutableRefObject<MuPdfWorkerClient | null>
  pages: PdfPageInfo[]
  renderTargets: number[]
  renderTargetsRef: React.MutableRefObject<Set<number>>
  prevRenderConfigRef: React.MutableRefObject<{
    client?: MuPdfWorkerClient | null
    devicePixelRatio?: number
    displayWidth: number
    rotation: PdfRotation
    pagesLength: number
    targetsKey: string
  }>
  displayWidth: number
  rotation: PdfRotation
  renderEpochRef: React.MutableRefObject<number>
  inFlightRendersRef: React.MutableRefObject<Map<number, { width: number; rotation: PdfRotation; sequence: number }>>
  renderedPagesRef: React.MutableRefObject<Map<number, RenderedPage>>
  setRenderRevision: React.Dispatch<React.SetStateAction<number>>
  devicePixelRatio: number
  forcedRerenderRef: React.MutableRefObject<Set<number>>
  renderSequenceRef: React.MutableRefObject<Map<number, number>>
  renderDispatchTick: number
}

export function usePdfVisibleRenders({
    clientRef, pages, renderTargets, renderTargetsRef, prevRenderConfigRef, displayWidth, rotation,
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

    // Only a real change of the document-level render inputs invalidates
    // in-flight renders. Scrolling (targetsKey) used to bump the epoch too,
    // discarding renders of pages that stayed visible and re-requesting
    // them (F8). A forced-page tick also reuses the current epoch.
    const targetsKey = renderTargets.join(',')
    const previousConfig = prevRenderConfigRef.current
    const configChanged =
      previousConfig.client !== client
      || previousConfig.devicePixelRatio !== devicePixelRatio
      || previousConfig.displayWidth !== displayWidth
      || previousConfig.rotation !== rotation
      || previousConfig.pagesLength !== pages.length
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

    let changed = false
    for (const [index, rendered] of renderedPagesRef.current) {
      if (!targets.has(index)) {
        scheduleBlobUrlRevoke(rendered.url)
        renderedPagesRef.current.delete(index)
        changed = true
      }
    }
    if (changed) setRenderRevision((value) => value + 1)

    // 正文行替换成功后需要新位图，但保留旧图垫底，等新位图就绪后再替换，
    // 避免提交后出现空白帧（点击外部时的闪烁）。
    // 1K / 100% DPI 屏幕下默认 1x 栅格化发糊；使用 >=2x 超采样并严格对齐像素宽度，
    // 避免 ±10% 旧图拉伸造成的双线性模糊。
    const deviceScale = Math.min(Math.max(devicePixelRatio * 1.5, 2), 3)
    const targetWidthAll = Math.max(64, Math.round(displayWidth * deviceScale))
    const staleWidths = new Map<number, number>()
    if (forcedRerenderRef.current.size > 0) {
      for (const pageIndex of forcedRerenderRef.current) {
        staleWidths.set(pageIndex, targetWidthAll)
      }
      forcedRerenderRef.current.clear()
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
      // The success and failure paths must agree on ownership. In particular
      // an unmounted worker cannot report an error for the replacement view.
      const ownsRequest = () => clientRef.current === client
        && renderEpochRef.current === epoch
        && inFlightRendersRef.current.get(pageIndex)?.sequence === sequence
      void client.render(pageIndex, requiredWidth, rotation)
        .then((result) => {
          if (!ownsRequest()) return
          if (!renderTargetsRef.current.has(pageIndex)) {
            inFlightRendersRef.current.delete(pageIndex)
            return
          }
          inFlightRendersRef.current.delete(pageIndex)
          const url = URL.createObjectURL(new Blob([result.png], { type: 'image/png' }))
          const previous = renderedPagesRef.current.get(pageIndex)
          renderedPagesRef.current.set(pageIndex, {
            url,
            targetWidth: requiredWidth,
            rotation,
            deviceScale,
          })
          if (previous) scheduleBlobUrlRevoke(previous.url)
          setRenderRevision((value) => value + 1)
        })
        .catch((cause) => {
          if (!ownsRequest()) return
          inFlightRendersRef.current.delete(pageIndex)
          if (renderTargetsRef.current.has(pageIndex)) {
            console.error('[PdfViewer] page render failed:', pageIndex + 1, cause)
          }
        })
    }
  }, [devicePixelRatio, displayWidth, pages.length, renderDispatchTick, renderTargets, rotation])
}
