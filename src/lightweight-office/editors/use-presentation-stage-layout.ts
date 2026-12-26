import { useEffect, useMemo, useState, type RefObject } from 'react'

interface StageLayout {
  stageRef: RefObject<HTMLElement>
  aspectRatio: number
  isPresenting: boolean
  zoom: number
}

export interface PresentationStageLayoutInput {
  viewportWidth: number
  viewportHeight: number
  aspectRatio: number
  isPresenting: boolean
  zoom: number
}

export function computePresentationStageLayout({
  viewportWidth,
  viewportHeight,
  aspectRatio,
  isPresenting,
  zoom,
}: PresentationStageLayoutInput) {
  const padding = isPresenting ? 24 : 48
  const availableWidth = Math.max(1, viewportWidth - padding)
  const availableHeight = Math.max(1, viewportHeight - padding)
  const fitWidth = Math.min(availableWidth, availableHeight * aspectRatio)
  const fitHeight = fitWidth / aspectRatio
  const scale = isPresenting ? 1 : zoom / 100
  const slideSize = {
    fitWidth,
    fitHeight,
    width: Math.max(1, Math.round(fitWidth * scale)),
    height: Math.max(1, Math.round(fitHeight * scale)),
  }
  const surfaceInset = isPresenting ? 12 : 24
  // clientWidth is integer-rounded while the flex track may be fractional. Keep
  // the fitted surface just inside that track so a sub-pixel does not create a
  // meaningless scrollbar at 100% zoom.
  const surfaceWidth = Math.max(viewportWidth - 2, slideSize.width + surfaceInset)
  const surfaceHeight = Math.max(viewportHeight - 2, slideSize.height + surfaceInset)
  return { slideSize, surfaceWidth, surfaceHeight }
}

/** Fit the unscaled slide inside the visible stage; zoom expands the scroll surface without clipping. */
export function usePresentationStageLayout({ stageRef, aspectRatio, isPresenting, zoom }: StageLayout) {
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 })

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return

    let animationFrame: number | null = null
    const update = () => {
      if (animationFrame !== null) return
      animationFrame = requestAnimationFrame(() => {
        animationFrame = null
        const width = stage.clientWidth
        const height = stage.clientHeight
        setViewportSize((current) => (
          current.width === width && current.height === height
            ? current
            : { width, height }
        ))
      })
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(stage)
    return () => {
      observer.disconnect()
      if (animationFrame !== null) cancelAnimationFrame(animationFrame)
    }
  }, [stageRef])

  return useMemo(
    () => computePresentationStageLayout({
      viewportWidth: viewportSize.width,
      viewportHeight: viewportSize.height,
      aspectRatio,
      isPresenting,
      zoom,
    }),
    [aspectRatio, isPresenting, viewportSize.height, viewportSize.width, zoom],
  )
}
