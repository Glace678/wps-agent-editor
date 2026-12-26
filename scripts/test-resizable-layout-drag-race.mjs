import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const source = readFileSync(
  new URL('../src/components/layout/resize/ResizableThreeColumnLayout.tsx', import.meta.url),
  'utf8',
)

function sliceBlock(src, startPattern, endPattern) {
  const startMatch = startPattern.exec(src)
  assert.ok(startMatch, `Expected to find block starting with ${startPattern}`)
  const rest = src.slice(startMatch.index)
  const endMatch = endPattern.exec(rest)
  assert.ok(endMatch, `Expected to find block ending with ${endPattern}`)
  return rest.slice(0, endMatch.index + endMatch[0].length)
}

test('render-time handle bounds use cached container width instead of calling getLimits() / getBoundingClientRect() in JSX', () => {
  assert.doesNotMatch(source, /max=\{getLimits\(\)\.maxLeft\}/)
  assert.doesNotMatch(source, /max=\{getLimits\(\)\.maxRight\}/)
  assert.match(source, /const \[containerWidth, setContainerWidth\] = useState/)
  assert.match(source, /const containerWidthRef = useRef/)
  assert.match(source, /const \{ maxLeft, maxRight \} = useMemo\(/)
  assert.match(source, /max=\{maxLeft\}/)
  assert.match(source, /max=\{maxRight\}/)

  const getLimitsBlock = sliceBlock(
    source,
    /const getLimits = useCallback\(\(\) => \{/,
    /\}, \[\]\)/,
  )
  assert.match(getLimitsBlock, /containerWidthRef\.current/)
  assert.match(
    getLimitsBlock,
    /containerWidthRef\.current\s*>\s*0[\s\S]*containerRef\.current\?\.getBoundingClientRect\(\)\.width/,
  )
})

test('setPanelRevealProgress is coalesced inside flushWidth rather than called synchronously in processMove', () => {
  const flushWidthBlock = sliceBlock(
    source,
    /const flushWidth = \(\) => \{/,
    /\n      \}/,
  )
  assert.match(
    flushWidthBlock,
    /setPanelRevealProgress\(\s*visualElements,\s*side,\s*getPanelRevealProgress\(latestWidth, minWidth\),\s*\)/,
  )

  const processMoveBlock = sliceBlock(
    source,
    /const processMove = \(clientX: number\) => \{/,
    /\n      \}/,
  )
  assert.doesNotMatch(processMoveBlock, /setPanelRevealProgress\(/)
  assert.match(processMoveBlock, /requestAnimationFrame\(flushWidth\)/)
})

test('post-drag cleanup requestAnimationFrame is tracked and cancelled on rapid second drag or unmount', () => {
  assert.match(source, /const postDragCleanupFrameRef = useRef<number \| null>\(null\)/)

  assert.match(
    source,
    /postDragCleanupFrameRef\.current = requestAnimationFrame\(\(\) => \{\s*panel\.style\.removeProperty\('--panel-drag-width'\)\s*clearPanelVisualOverrides\(visualElements\)\s*\}\)/,
  )

  const startResizeHead = sliceBlock(
    source,
    /const startResize = useCallback\(/,
    /const panel = side === 'left'/,
  )
  assert.match(
    startResizeHead,
    /activeResizeCleanupRef\.current\?\.\(\)[\s\S]*if \(postDragCleanupFrameRef\.current !== null\) \{\s*cancelAnimationFrame\(postDragCleanupFrameRef\.current\)\s*postDragCleanupFrameRef\.current = null\s*\}/,
  )

  const unmountEffect = sliceBlock(
    source,
    /useEffect\(\(\) => \(\) => \{/,
    /\}, \[\]\)/,
  )
  assert.match(
    unmountEffect,
    /activeResizeCleanupRef\.current\?\.\(\)[\s\S]*if \(postDragCleanupFrameRef\.current !== null\) \{\s*cancelAnimationFrame\(postDragCleanupFrameRef\.current\)\s*postDragCleanupFrameRef\.current = null\s*\}/,
  )
})

test('ResizeObserver updates cached container width from contentRect and stays stable across collapse toggles', () => {
  const observerEffect = sliceBlock(
    source,
    /useEffect\(\(\) => \{\s*const el = containerRef\.current/,
    /\}, \[[^\]]*\]\)/,
  )
  assert.match(observerEffect, /new ResizeObserver\(\(entries\) => \{/)
  assert.match(observerEffect, /entries\[0\]\?\.contentRect\.width/)
  assert.match(observerEffect, /containerWidthRef\.current = /)
  assert.match(observerEffect, /setContainerWidth\(/)
  assert.match(observerEffect, /collapsedRef\.current/)
  assert.doesNotMatch(observerEffect, /\}, \[[^\]]*collapsed\.left[^\]]*\]\)/)
  assert.doesNotMatch(observerEffect, /\}, \[[^\]]*collapsed\.right[^\]]*\]\)/)
})
