import { useEffect, useMemo, useState, type RefObject } from 'react'

interface StageLayout {
  stageRef: RefObject<HTMLElement>
  aspectRatio: number
  isPresenting: boolean
  zoom: number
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

  const slideSize = useMemo(() => {
    const padding = isPresenting ? 24 : 48
    const availableWidth = Math.max(1, viewportSize.width - padding)
    const availableHeight = Math.max(1, viewportSize.height - padding)
    const fitWidth = Math.min(availableWidth, availableHeight * aspectRatio)
    const fitHeight = fitWidth / aspectRatio
    const scale = zoom / 100
    return {
      fitWidth,
      fitHeight,
      width: Math.max(1, Math.round(fitWidth * scale)),
      height: Math.max(1, Math.round(fitHeight * scale)),
    }
  }, [aspectRatio, isPresenting, viewportSize.height, viewportSize.width, zoom])

  const surfaceInset = isPresenting ? 12 : 24
  // clientWidth is integer-rounded while the flex track may be fractional. Keep
  // the fitted surface just inside that track so a sub-pixel does not create a
  // meaningless scrollbar at 100% zoom.
  const surfaceWidth = Math.max(viewportSize.width - 2, slideSize.width + surfaceInset)
  const surfaceHeight = Math.max(viewportSize.height - 2, slideSize.height + surfaceInset)
  return { slideSize, surfaceWidth, surfaceHeight }
}
