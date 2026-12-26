export function computeRetainedThumbnails(
  prevOrder: ReadonlyArray<number>,
  intersecting: ReadonlySet<number>,
  activeIndex: number,
  slideCount: number,
  capacity: number,
): number[] {
  if (slideCount <= 0) return []

  const effectiveCapacity = Math.max(1, Math.floor(Number.isFinite(capacity) ? capacity : 1))
  const nextOrder = new Set<number>()

  for (const index of prevOrder) {
    if (index >= 0 && index < slideCount) nextOrder.add(index)
  }

  const pinned = new Set<number>()
  for (const index of intersecting) {
    if (index >= 0 && index < slideCount) {
      pinned.add(index)
      nextOrder.delete(index)
      nextOrder.add(index)
    }
  }

  if (activeIndex >= 0 && activeIndex < slideCount) {
    pinned.add(activeIndex)
    nextOrder.delete(activeIndex)
    nextOrder.add(activeIndex)
  }

  if (nextOrder.size > effectiveCapacity) {
    for (const index of nextOrder) {
      if (nextOrder.size <= effectiveCapacity) break
      if (!pinned.has(index)) nextOrder.delete(index)
    }
  }

  return [...nextOrder]
}

export function computeFallbackThumbnailWindow(
  activeIndex: number,
  slideCount: number,
  capacity: number,
): number[] {
  if (slideCount <= 0) return []
  const effectiveCapacity = Math.max(1, Math.floor(Number.isFinite(capacity) ? capacity : 1))
  const count = Math.min(slideCount, effectiveCapacity)
  const clampedActive = Math.max(0, Math.min(activeIndex, slideCount - 1))
  const half = Math.floor(count / 2)
  const start = Math.max(0, Math.min(clampedActive - half, slideCount - count))
  return Array.from({ length: count }, (_, offset) => start + offset)
}

export function areNumberSetsEqual(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false
  for (const value of a) {
    if (!b.has(value)) return false
  }
  return true
}
