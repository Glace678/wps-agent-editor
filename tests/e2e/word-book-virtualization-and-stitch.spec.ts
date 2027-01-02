import path from 'node:path'
import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { selfValidateMockPayloads, validateMockResponses } from './support/mock-payloads'
import { e2eTestTimeout } from './support/timeouts'

const PAGE_COUNT = 30
const docxBytesPromise = createMinimalPagedDocx(PAGE_COUNT)

async function installDesktopMock(page: Page): Promise<void> {
  const docxBytes = await docxBytesPromise
  await page.addInitScript((bytes) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    const unknownCommands: string[] = []
    const mockResponses: Array<{ command: string; result: unknown }> = []
    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const handleInvoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_list' || command === 'files_search') return []
      if (command === 'files_get_recent') return []
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/thirty-pages.docx', grantId: 'word-grant' }],
          activeFile: '/mock/thirty-pages.docx',
        }
      }
      if (command === 'files_session_save') return null
      if (command === 'agents_list') return []
      if (command === 'providers_list') return []
      if (command === 'providers_auth_status') return {}
      if (command === 'documents_list_fonts') return []
      if (
        command === 'app_take_startup_files'
        || command === 'app_take_recovery_notices'
      ) return []
      if (command === 'files_stat') {
        return {
          exists: true,
          size: bytes.length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'docx',
        }
      }
      if (
        command === 'app_i18n_set_language'
        || command === 'app_theme_set'
        || command === 'app_startup_healthy'
        || command === 'graphics_mark_renderer_ready'
        || command === 'documents_set_current_file'
        || command === 'documents_set_open_files'
      ) {
        return { success: true }
      }
      if (command === 'agents_conversations_list') return []
      if (command === 'agents_conversations_import_codex') {
        return {
          discovered: 0, imported: 0, updated: 0, skipped: 0,
          failed: 0, messages: 0, failures: [],
        }
      }
      if (command === 'documents_prepare_word') {
        return encodeWae1(
          {
            convertedFromLegacy: false,
            converter: null,
            nativeConversionFailed: false,
            normalizedLegacyImageCount: 0,
            normalizedTableCount: 0,
            removedUnderlineRunCount: 0,
          },
          Uint8Array.from(bytes),
        )
      }
      if (command === 'documents_read_file') return Uint8Array.from(bytes)
      unknownCommands.push(command)
      return { success: true }
    }
    const invoke = async (command: string): Promise<unknown> => {
      const result = await handleInvoke(command)
      mockResponses.push({ command, result })
      return result
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback(callback: (payload: unknown) => void) {
          callbackId += 1
          callbacks.set(callbackId, callback)
          return callbackId
        },
        unregisterCallback(id: number) {
          callbacks.delete(id)
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener() {},
      },
      __WAE_UNKNOWN_COMMANDS__: unknownCommands,
      __WAE_MOCK_RESPONSES__: mockResponses,
    })
  }, Array.from(docxBytes))
}

async function openThirtyPageDocx(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/?session=word', { waitUntil: 'domcontentloaded' })
  const layout = page.locator('.word-document-layout')
  await expect(layout).toBeVisible({ timeout: 30_000 })
  await expect(layout).toHaveAttribute('data-word-page-count', String(PAGE_COUNT), { timeout: 45_000 })
  await expect(
    page.locator('.presentation-editor__pages:not([data-word-mode-swap-cover]) .superdoc-page[data-page-index]').first(),
  ).toBeVisible({ timeout: 30_000 })
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  }))
}

async function setWordZoomPercent(page: Page, percent: number): Promise<void> {
  await page.getByTestId('word-zoom-trigger').click()
  const input = page.getByTestId('word-zoom-custom-input')
  await input.waitFor({ state: 'visible', timeout: 10_000 })
  await input.fill(String(percent))
  await input.press('Enter')

  await expect
    .poll(async () => {
      const text = (await page.getByTestId('word-zoom-trigger').textContent()) ?? ''
      return Number(/\d+/.exec(text)?.[0] ?? Number.NaN)
    }, { timeout: 15_000 })
    .toBe(percent)

  await expect
    .poll(() => page.evaluate(() => {
      const host = document.querySelector<HTMLElement>(
        '.presentation-editor__pages:not([data-word-mode-swap-cover])',
      )
      const match = /scale\(([0-9.]+)\)/.exec(host?.style.transform ?? '')
      return match ? Number.parseFloat(match[1]) : 1
    }), { timeout: 15_000 })
    .toBeCloseTo(percent / 100, 2)

  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  }))
}

async function scrollPage0GapIntoView(page: Page): Promise<void> {
  await page.locator('[data-testid="word-page-stitch-overlay"]').waitFor({ timeout: 10_000 })
  await page.evaluate(() => {
    const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
    const p0 = document.querySelector<HTMLElement>(
      '.presentation-editor__pages:not([data-word-mode-swap-cover]) .superdoc-page[data-page-index="0"]',
    )
    if (sc && p0) {
      const p0Rect = p0.getBoundingClientRect()
      const scRect = sc.getBoundingClientRect()
      sc.scrollTop += (p0Rect.bottom - scRect.top) - scRect.height / 2
      sc.dispatchEvent(new Event('scroll'))
    }
  })
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  }))
}

async function inspectMountedPages(page: Page) {
  return page.evaluate(() => {
    const pages = Array.from(
      document.querySelectorAll<HTMLElement>(
        '.presentation-editor__pages:not([data-word-mode-swap-cover]) .superdoc-page[data-page-index]',
      ),
    )
    const p0 = pages.find((p) => p.dataset.pageIndex === '0')
    const p1 = pages.find((p) => p.dataset.pageIndex === '1')
    const gapPx = p0 && p1
      ? Math.round((p1.getBoundingClientRect().top - p0.getBoundingClientRect().bottom) * 100) / 100
      : null
    const hasVirtualSpacers = Boolean(
      document.querySelector('.presentation-editor__pages:not([data-word-mode-swap-cover]) [data-virtual-spacer="top"]')
      && document.querySelector('.presentation-editor__pages:not([data-word-mode-swap-cover]) [data-virtual-spacer="bottom"]'),
    )
    const layout = document.querySelector<HTMLElement>('.word-document-layout')
    return {
      mountedCount: pages.length,
      gapPx,
      hasVirtualSpacers,
      layoutMode: layout?.getAttribute('data-word-layout-mode') ?? null,
      stitchedAttr: layout?.getAttribute('data-word-stitched') ?? null,
    }
  })
}

async function maybeCaptureScreenshot(page: Page, filename: string): Promise<void> {
  const dir = process.env.WAE_CAPTURE_SCREENSHOTS_DIR
  if (!dir) return
  await page.screenshot({ path: path.join(dir, filename), fullPage: false })
}

test.beforeEach(async ({ page }) => {
  await installDesktopMock(page)
})

test.afterEach(async ({ page }) => {
  selfValidateMockPayloads()
  const [unknown, responses] = await page.evaluate(() => [
    (window as unknown as { __WAE_UNKNOWN_COMMANDS__?: string[] }).__WAE_UNKNOWN_COMMANDS__ ?? [],
    (window as unknown as {
      __WAE_MOCK_RESPONSES__?: Array<{ command: string; result: unknown }>
    }).__WAE_MOCK_RESPONSES__ ?? [],
  ])
  expect(unknown, `unmocked invoke commands: ${unknown.join(', ')}`).toEqual([])
  const contractErrors = validateMockResponses(responses)
  expect(contractErrors, `mock payload contract violations:\n${contractErrors.join('\n')}`).toEqual([])
})

test.setTimeout(e2eTestTimeout(150_000))

test('30-page DOCX restores virtualization after 100% -> 50% (book) -> 100% (vertical) zoom round-trip', async ({ page }) => {
  await openThirtyPageDocx(page)

  const initial = await inspectMountedPages(page)
  expect(initial.layoutMode).toBe('vertical')
  expect(initial.hasVirtualSpacers).toBe(true)
  expect(initial.mountedCount).toBeGreaterThan(0)
  expect(initial.mountedCount).toBeLessThan(15)

  await setWordZoomPercent(page, 50)
  await expect(page.locator('.word-document-layout')).toHaveAttribute('data-word-layout-mode', 'book', {
    timeout: 15_000,
  })
  await expect
    .poll(async () => (await inspectMountedPages(page)).mountedCount, { timeout: 10_000 })
    .toBe(PAGE_COUNT)
  await maybeCaptureScreenshot(page, 'word-book-mode-50pct.png')

  await setWordZoomPercent(page, 100)
  await expect(page.locator('.word-document-layout')).toHaveAttribute('data-word-layout-mode', 'vertical', {
    timeout: 15_000,
  })
  await expect
    .poll(async () => (await inspectMountedPages(page)).mountedCount, { timeout: 10_000 })
    .toBeLessThan(15)

  const restored = await inspectMountedPages(page)
  expect(restored.hasVirtualSpacers).toBe(true)
  expect(restored.mountedCount).toBeLessThanOrEqual(initial.mountedCount + 2)
  await maybeCaptureScreenshot(page, 'word-restored-vertical-100pct.png')
})

test('30-page DOCX resets stitch gap when entering book mode and returning to vertical', async ({ page }) => {
  await openThirtyPageDocx(page)
  await scrollPage0GapIntoView(page)

  const initial = await inspectMountedPages(page)
  expect(initial.gapPx).not.toBeNull()
  expect(initial.gapPx!).toBeGreaterThan(10)

  const gapHit = page.locator('[data-testid="word-page-gap"]').first()
  await expect(gapHit).toBeVisible({ timeout: 10_000 })
  await gapHit.dblclick()

  await expect(page.locator('.word-document-layout')).toHaveAttribute('data-word-stitched', 'true', {
    timeout: 10_000,
  })
  await expect(page.locator('[data-testid="word-page-seam"]').first()).toBeVisible({ timeout: 10_000 })
  const stitchedSnap = await inspectMountedPages(page)
  expect(Math.abs(stitchedSnap.gapPx ?? 99)).toBeLessThan(3)

  await setWordZoomPercent(page, 50)
  await expect(page.locator('.word-document-layout')).toHaveAttribute('data-word-layout-mode', 'book', {
    timeout: 15_000,
  })
  await expect(page.locator('.word-document-layout')).not.toHaveAttribute('data-word-stitched', 'true', {
    timeout: 10_000,
  })

  await setWordZoomPercent(page, 100)
  await expect(page.locator('.word-document-layout')).toHaveAttribute('data-word-layout-mode', 'vertical', {
    timeout: 15_000,
  })
  await expect(page.locator('.word-document-layout')).not.toHaveAttribute('data-word-stitched', 'true')
  await scrollPage0GapIntoView(page)
  await expect(page.locator('[data-testid="word-page-gap"]').first()).toBeVisible({ timeout: 10_000 })

  const restored = await inspectMountedPages(page)
  expect(restored.hasVirtualSpacers).toBe(true)
  expect(restored.mountedCount).toBeLessThan(15)
  expect(restored.gapPx).not.toBeNull()
  expect(restored.gapPx!).toBeGreaterThan(10)
  expect(Math.abs(restored.gapPx! - initial.gapPx!)).toBeLessThanOrEqual(2)
  await maybeCaptureScreenshot(page, 'word-stitch-exit-vertical-100pct.png')
})

test('printing from virtualized vertical and book views expands all 30 pages and restores prior state', async ({ page }) => {
  await openThirtyPageDocx(page)

  // 1. Print from virtualized vertical view
  const initial = await inspectMountedPages(page)
  expect(initial.mountedCount).toBeLessThan(15)

  await page.emulateMedia({ media: 'print' })
  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
  await expect
    .poll(async () => (await inspectMountedPages(page)).mountedCount, { timeout: 10_000 })
    .toBe(PAGE_COUNT)

  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
  await page.emulateMedia({ media: 'screen' })
  await expect
    .poll(async () => (await inspectMountedPages(page)).mountedCount, { timeout: 10_000 })
    .toBeLessThan(15)

  // 2. Print from book view, return to book view on afterprint, then zoom back to vertical
  await setWordZoomPercent(page, 50)
  await expect(page.locator('.word-document-layout')).toHaveAttribute('data-word-layout-mode', 'book', {
    timeout: 15_000,
  })

  await page.emulateMedia({ media: 'print' })
  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
  await expect
    .poll(async () => (await inspectMountedPages(page)).mountedCount, { timeout: 10_000 })
    .toBe(PAGE_COUNT)

  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
  await page.emulateMedia({ media: 'screen' })
  await expect(page.locator('.word-document-layout')).toHaveAttribute('data-word-layout-mode', 'book', {
    timeout: 10_000,
  })

  await setWordZoomPercent(page, 100)
  await expect(page.locator('.word-document-layout')).toHaveAttribute('data-word-layout-mode', 'vertical', {
    timeout: 15_000,
  })
  await expect
    .poll(async () => (await inspectMountedPages(page)).mountedCount, { timeout: 10_000 })
    .toBeLessThan(15)
  const finalSnap = await inspectMountedPages(page)
  expect(finalSnap.hasVirtualSpacers).toBe(true)
})
