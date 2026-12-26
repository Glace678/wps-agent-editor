import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  areNumberSetsEqual,
  computeFallbackThumbnailWindow,
  computeRetainedThumbnails,
} from '../src/lightweight-office/utils/presentation-thumbnail-lru'
import {
  THUMBNAIL_LRU_CAPACITY,
  THUMBNAIL_OBSERVER_ROOT_MARGIN,
} from '../src/lightweight-office/utils/presentation-viewer-constants'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function testBoundedLruEviction() {
  const slideCount = 150
  const capacity = 28
  let order: number[] = []
  const activeIndex = 0

  // Scroll down through all 150 slides in windows of 8 intersecting thumbnails.
  for (let start = 0; start < slideCount; start += 6) {
    const intersecting = new Set<number>()
    for (let i = start; i < Math.min(slideCount, start + 8); i++) {
      intersecting.add(i)
    }
    order = computeRetainedThumbnails(order, intersecting, activeIndex, slideCount, capacity)

    assert.ok(order.length <= capacity, `Retained count ${order.length} exceeded capacity ${capacity}`)
    assert.ok(order.includes(activeIndex), 'Active slide must never be evicted')
    for (const idx of intersecting) {
      assert.ok(order.includes(idx), `Intersecting slide ${idx} must never be evicted`)
    }
  }

  // Oldest non-active offscreen slides (e.g. slides 1..100) must have been evicted.
  assert.ok(!order.includes(1), 'Offscreen slide 1 should have been evicted')
  assert.ok(!order.includes(50), 'Offscreen slide 50 should have been evicted')
  assert.ok(order.includes(0), 'Active slide 0 must remain pinned')
  assert.ok(order.includes(slideCount - 1), 'Last intersecting slide must remain mounted')
}

function testIntersectingExceedsCapacityNeverEvictsVisible() {
  const intersecting = new Set<number>(Array.from({ length: 12 }, (_, i) => i + 10))
  const retained = computeRetainedThumbnails([0, 1, 2, 3], intersecting, 5, 50, 8)
  assert.equal(retained.length, 13, 'All 12 intersecting + 1 active slide must stay pinned')
  assert.ok(retained.includes(5), 'Active slide must stay pinned')
  for (const idx of intersecting) {
    assert.ok(retained.includes(idx), `Intersecting slide ${idx} must stay pinned`)
  }
  assert.ok(!retained.includes(0), 'Unpinned offscreen slide 0 must be evicted')
}

function testSlideCountShrinkPrunesOutOfRange() {
  const retained = computeRetainedThumbnails([0, 5, 10, 15, 20], new Set([10, 20]), 15, 12, 28)
  assert.deepEqual(retained.sort((a, b) => a - b), [0, 5, 10])
  assert.deepEqual(computeRetainedThumbnails([0, 1], new Set([0]), 0, 0, 28), [])
}

function testFallbackWindowAndSetEquality() {
  const windowAtStart = computeFallbackThumbnailWindow(0, 100, 28)
  assert.equal(windowAtStart.length, 28)
  assert.equal(windowAtStart[0], 0)
  assert.equal(windowAtStart[27], 27)

  const windowAtEnd = computeFallbackThumbnailWindow(99, 100, 28)
  assert.equal(windowAtEnd.length, 28)
  assert.equal(windowAtEnd[0], 72)
  assert.equal(windowAtEnd[27], 99)

  assert.equal(areNumberSetsEqual(new Set([1, 2, 3]), new Set([3, 2, 1])), true)
  assert.equal(areNumberSetsEqual(new Set([1, 2]), new Set([1, 2, 3])), false)
  assert.equal(areNumberSetsEqual(new Set([1, 2]), new Set([1, 4])), false)
}

function testSourceContracts() {
  assert.ok(
    THUMBNAIL_LRU_CAPACITY >= 24 && THUMBNAIL_LRU_CAPACITY <= 32,
    `Expected THUMBNAIL_LRU_CAPACITY in [24, 32], got ${THUMBNAIL_LRU_CAPACITY}`,
  )
  assert.equal(THUMBNAIL_OBSERVER_ROOT_MARGIN, '300px 0px')

  const controlsSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/presentation-controls.tsx'),
    'utf8',
  )
  assert.equal(
    /new\s+IntersectionObserver/.test(controlsSrc),
    false,
    'SlideThumbnail must not instantiate per-item IntersectionObserver',
  )
  assert.ok(
    controlsSrc.includes('disposed || handleRef.current !== handle'),
    'SlideThumbnail must guard handle.ready callbacks with disposed and handleRef.current === handle',
  )

  const navSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/PresentationSlideNavigator.tsx'),
    'utf8',
  )
  const observerMatches = navSrc.match(/new\s+IntersectionObserver/g) ?? []
  assert.equal(
    observerMatches.length,
    1,
    'PresentationSlideNavigator must instantiate exactly one shared IntersectionObserver',
  )
  assert.ok(
    navSrc.includes('root, rootMargin: THUMBNAIL_OBSERVER_ROOT_MARGIN'),
    'Shared IntersectionObserver must be rooted at the scroll container with THUMBNAIL_OBSERVER_ROOT_MARGIN',
  )
}

testBoundedLruEviction()
testIntersectingExceedsCapacityNeverEvictsVisible()
testSlideCountShrinkPrunesOutOfRange()
testFallbackWindowAndSetEquality()
testSourceContracts()
console.log('Presentation thumbnail LRU and shared observer invariants passed')
