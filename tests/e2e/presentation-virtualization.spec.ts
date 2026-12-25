import { expect, test } from './support/browser-acceptance'
import { makeSlideshow } from './support/minimal-slideshow'
import { e2eTestTimeout } from './support/timeouts'

test('virtualizes 100-slide thumbnails, disposes scrolled-out handles, preserves scrollIntoView and tab keyboard navigation', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const slideCount = 100
  const deckBytes = await makeSlideshow(slideCount)

  await page.addInitScript((bytes) => {
    // Track IntersectionObserver allocations in the page.
    let ioCount = 0
    const NativeIO = window.IntersectionObserver
    if (NativeIO) {
      const WrappedIO = function (this: IntersectionObserver, callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        ioCount += 1
        return new NativeIO(callback, options)
      } as unknown as typeof IntersectionObserver
      WrappedIO.prototype = NativeIO.prototype
      Object.defineProperty(window, 'IntersectionObserver', {
        configurable: true,
        writable: true,
        value: WrappedIO,
      })
    }
    ;(window as unknown as { __getIoCount: () => number }).__getIoCount = () => ioCount

    const path = '/mock/large-100-slides.pptx'
    const grantId = 'test-100-slides'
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
        return { exists: true, size: bytes.length, modifiedAt: 1, createdAt: 1, extension: 'pptx' }
      }
      if (command === 'documents_prepare_presentation') {
        const meta = new TextEncoder().encode(JSON.stringify({
          convertedFromLegacy: false,
          converter: null,
          normalizedWmfCount: 0,
        }))
        const out = new Uint8Array(8 + meta.length + bytes.length)
        out.set([87, 65, 69, 49])
        new DataView(out.buffer).setUint32(4, meta.length, true)
        out.set(meta, 8)
        out.set(bytes, 8 + meta.length)
        return out
      }
      if (command === 'documents_read_file') return Uint8Array.from(bytes)
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if ([
        'files_list', 'files_search', 'files_get_recent', 'agents_list',
        'agents_conversations_list', 'providers_list', 'documents_list_fonts',
        'app_take_startup_files', 'app_take_recovery_notices',
      ].includes(command)) {
        return []
      }
      return { success: true }
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, deckBytes)

  await page.goto('/')
  const id = (name: string) => page.getByTestId(name)

  // Wait for presentation to load
  await expect(id('presentation-viewer')).toHaveAttribute('data-presentation-state', 'ready', { timeout: 30_000 })
  await expect(id('presentation-thumbnail-1')).toBeVisible({ timeout: 30_000 })

  // Verify mounted thumbnail count is bounded (far fewer than 100)
  const initialThumbnails = page.locator('[data-testid^="presentation-thumbnail-"]')
  const initialCount = await initialThumbnails.count()
  expect(initialCount).toBeGreaterThan(2)
  expect(initialCount).toBeLessThanOrEqual(25)

  // Verify zero per-slide IntersectionObserver allocations (100 slides must not create 100 observers)
  const ioCount = await page.evaluate(() => (window as unknown as { __getIoCount: () => number }).__getIoCount())
  expect(ioCount).toBeLessThanOrEqual(1)

  // Verify exact virtualized scroll height
  const metricsAtTop = await id('presentation-thumbnails').evaluate((panel) => {
    const track = panel.querySelector<HTMLElement>('[data-testid="presentation-thumbnails-virtual-track"]')
    const first = panel.querySelector<HTMLElement>('.presentation-thumbnail')
    return {
      trackHeight: track ? track.getBoundingClientRect().height : 0,
      rowHeight: first ? first.getBoundingClientRect().height : 0,
      scrollHeight: panel.scrollHeight,
    }
  })
  expect(metricsAtTop.rowHeight).toBeGreaterThan(40)
  expect(Math.abs(metricsAtTop.trackHeight - slideCount * metricsAtTop.rowHeight)).toBeLessThan(slideCount * 2)

  // Scroll the thumbnail sidebar all the way to slide 100
  await id('presentation-thumbnails').evaluate((panel) => {
    panel.scrollTop = panel.scrollHeight
    panel.dispatchEvent(new Event('scroll'))
  })
  await expect(id('presentation-thumbnail-100')).toBeVisible({ timeout: 10_000 })
  await expect(id('presentation-thumbnail-1')).toHaveCount(0)

  const bottomCount = await initialThumbnails.count()
  expect(bottomCount).toBeGreaterThan(2)
  expect(bottomCount).toBeLessThanOrEqual(25)

  // Click slide 100 and confirm stage updates
  await id('presentation-thumbnail-100').click()
  await expect(id('presentation-page-input')).toHaveValue('100')
  await expect(id('presentation-slide-host')).toContainText('Page 100 body')

  if (process.env.WAE_CAPTURE_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_CAPTURE_SCREENSHOT, fullPage: false })
  }

  // Jump back to slide 1 via keyboard Home and verify virtualized active-slide scrollIntoView
  await id('presentation-stage').click()
  await page.keyboard.press('Home')
  await expect(id('presentation-page-input')).toHaveValue('1')
  await expect(id('presentation-thumbnail-1')).toBeVisible({ timeout: 10_000 })
  await expect(id('presentation-thumbnail-1')).toHaveAttribute('aria-current', 'page')

  // Step through 20 unvisited slides cleanly
  for (let slide = 2; slide <= 21; slide++) {
    await page.keyboard.press('ArrowRight')
    await expect(id('presentation-page-input')).toHaveValue(String(slide))
  }
  const afterStepCount = await initialThumbnails.count()
  expect(afterStepCount).toBeLessThanOrEqual(25)

  // Keyboard tab navigation between Slides and Outline tabs still works
  await id('presentation-slides-tab').focus()
  await page.keyboard.press('ArrowLeft')
  await expect(id('presentation-outline-tab')).toBeFocused()
  await expect(id('presentation-outline')).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(id('presentation-slides-tab')).toBeFocused()
  await expect(id('presentation-thumbnails')).toBeVisible()
})
