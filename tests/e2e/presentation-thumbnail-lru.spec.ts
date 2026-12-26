import path from 'node:path'
import { expect, test } from './support/browser-acceptance'
import { makeSlideshow } from './support/minimal-slideshow'
import { e2eTestTimeout } from './support/timeouts'

const harnessPath = path.resolve(__dirname, 'support/thumbnail-lru-harness.tsx')

test('shares one IntersectionObserver, evicts offscreen thumbnails via LRU, and ignores stale handle.ready', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const slideCount = 100
  const bytes = await makeSlideshow(slideCount)

  await page.addInitScript((deckBytes) => {
    const path = '/mock/large-100-slides.pptx'
    const grantId = 'test-large-slides'

    const observerCreations: Array<{ rootId: string | null; rootMargin: string; observedCount: number }> = []
    const NativeIntersectionObserver = window.IntersectionObserver
    class InstrumentedIntersectionObserver extends NativeIntersectionObserver {
      private record: { rootId: string | null; rootMargin: string; observedCount: number }
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        super(callback, options)
        const rootEl = options?.root instanceof Element ? options.root : null
        this.record = {
          rootId: rootEl?.id ?? null,
          rootMargin: options?.rootMargin ?? '',
          observedCount: 0,
        }
        observerCreations.push(this.record)
      }
      override observe(target: Element): void {
        this.record.observedCount += 1
        super.observe(target)
      }
    }
    window.IntersectionObserver = InstrumentedIntersectionObserver
    ;(window as unknown as Record<string, unknown>).__THUMBNAIL_OBSERVER_CREATIONS__ = observerCreations

    const invoke = async (command: string) => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock', grantId: 'test-home' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path, grantId }],
          activeFile: path,
        }
      }
      if (command === 'files_stat') {
        return { exists: true, size: deckBytes.length, modifiedAt: 1, createdAt: 1, extension: 'pptx' }
      }
      if (command === 'documents_prepare_presentation') {
        const meta = new TextEncoder().encode(
          JSON.stringify({ convertedFromLegacy: false, converter: null, normalizedWmfCount: 0 }),
        )
        const out = new Uint8Array(8 + meta.length + deckBytes.length)
        out.set([87, 65, 69, 49])
        new DataView(out.buffer).setUint32(4, meta.length, true)
        out.set(meta, 8)
        out.set(deckBytes, 8 + meta.length)
        return out
      }
      if (command === 'documents_read_file') return Uint8Array.from(deckBytes)
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (
        [
          'files_list',
          'files_search',
          'files_get_recent',
          'agents_list',
          'agents_conversations_list',
          'providers_list',
          'documents_list_fonts',
          'app_take_startup_files',
          'app_take_recovery_notices',
        ].includes(command)
      ) {
        return []
      }
      return { success: true }
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, bytes)

  await page.goto('/')

  // Wait for thumbnails panel and all 100 placeholder buttons to be present.
  const panel = page.getByTestId('presentation-thumbnails')
  await expect(panel).toBeVisible({ timeout: 30_000 })
  await expect(panel.locator('button.presentation-thumbnail')).toHaveCount(slideCount, { timeout: 30_000 })
  await expect(panel.locator('[data-pptx-thumbnail="true"]').first()).toBeVisible({ timeout: 30_000 })

  // Verify exactly 1 IntersectionObserver was created for the thumbnail navigator,
  // rooted at #presentation-slides-panel with 300px 0px rootMargin, observing all 100 items.
  const observerCreations = await page.evaluate(() => {
    const all = (window as unknown as Record<string, Array<{ rootId: string | null; rootMargin: string; observedCount: number }>>)
      .__THUMBNAIL_OBSERVER_CREATIONS__ ?? []
    return all.filter((entry) => entry.rootId === 'presentation-slides-panel')
  })
  expect(observerCreations).toHaveLength(1)
  expect(observerCreations[0].rootMargin).toBe('300px 0px')
  expect(observerCreations[0].observedCount).toBe(slideCount)

  // Scroll progressively from top to bottom of the 100-slide thumbnail strip.
  let maxRenderedCount = 0
  const scrollSteps = 12
  for (let step = 0; step <= scrollSteps; step++) {
    await panel.evaluate((el, ratio) => {
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * ratio)
    }, step / scrollSteps)
    await page.waitForTimeout(80)
    const renderedCount = await panel.locator('[data-pptx-thumbnail="true"]').count()
    if (renderedCount > maxRenderedCount) maxRenderedCount = renderedCount
  }

  // Active rendered thumbnail count must remain bounded (<= 32) throughout full-strip scroll.
  expect(maxRenderedCount).toBeGreaterThan(0)
  expect(maxRenderedCount).toBeLessThanOrEqual(32)

  // At the bottom of the strip, slide 100 must be rendered, active slide 1 must remain pinned,
  // and offscreen early slides (e.g. slide 5) must have been evicted with empty host DOM.
  await expect(
    page.getByTestId(`presentation-thumbnail-${slideCount}`).locator('[data-pptx-thumbnail="true"]'),
  ).toHaveCount(1)
  await expect(
    page.getByTestId('presentation-thumbnail-1').locator('[data-pptx-thumbnail="true"]'),
  ).toHaveCount(1)
  await expect(
    page.getByTestId('presentation-thumbnail-5').locator('[data-pptx-thumbnail="true"]'),
  ).toHaveCount(0)

  // Scroll back to slide 10 and verify it re-renders cleanly.
  await page.getByTestId('presentation-thumbnail-10').scrollIntoViewIfNeeded()
  await expect(
    page.getByTestId('presentation-thumbnail-10').locator('[data-pptx-thumbnail="true"]'),
  ).toHaveCount(1, { timeout: 10_000 })
})

test('eviction calls handle.dispose() and late handle.ready after eviction/unmount does not update state', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await page.goto('/')

  const harnessUrl = `/@fs/${harnessPath.replaceAll('\\', '/')}`
  const result = await page.evaluate(async (moduleUrl) => {
    const { runThumbnailLruComponentTest } = await import(/* @vite-ignore */ moduleUrl)
    return runThumbnailLruComponentTest()
  }, harnessUrl)

  expect(result.observerCountFor100).toBe(1)
  expect(result.observedCount).toBe(100)
  expect(result.slide2Disposed).toBe(true)
  expect(result.slide3Disposed).toBe(true)
  expect(result.slide2HostCleared).toBe(true)
  expect(result.activeSlide0StillRendered).toBe(true)
  expect(result.slide2HasErrorIconAfterStaleReject).toBe(false)
  expect(result.slide3HostStillEmptyAfterStaleResolve).toBe(true)
  expect(result.observerDisconnectedOnUnmount).toBe(true)
  expect(result.slide20DisposedOnUnmount).toBe(true)
  expect(result.disposedCount).toBeGreaterThanOrEqual(5)
})
