import { expect, test, type Page } from './support/browser-acceptance'
import { createMultipageTableDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createMultipageTableDocx()

async function installWordDesktopMock(page: Page): Promise<void> {
  const bytes = Array.from(await docxBytesPromise)
  await page.addInitScript((rawBytes: number[]) => {
    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/table-report.docx', grantId: 'word-grant' }],
          activeFile: '/mock/table-report.docx',
        }
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: rawBytes.length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'docx',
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
          Uint8Array.from(rawBytes),
        )
      }
      if (command === 'documents_read_file') return Uint8Array.from(rawBytes)
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if ([
        'files_list', 'files_search', 'files_get_recent', 'agents_list',
        'agents_conversations_list', 'providers_list', 'documents_list_fonts',
        'app_take_startup_files', 'app_take_recovery_notices',
      ].includes(command)) return []
      return { success: true }
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, bytes)
}

async function openMultipageWordDoc(page: Page): Promise<void> {
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('[data-testid="word-page-stitch-overlay"]').waitFor({ timeout: 10_000 })
  await page.waitForTimeout(300)
  await page.evaluate(() => {
    const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
    const p0 = document.querySelector<HTMLElement>('.superdoc-page[data-page-index="0"]')
    if (sc && p0) {
      const p0Rect = p0.getBoundingClientRect()
      const scRect = sc.getBoundingClientRect()
      sc.scrollTop += (p0Rect.bottom - scRect.top) - scRect.height / 2
    }
  })
  await page.locator('[data-testid="word-page-gap"]').first().waitFor({ timeout: 10_000 })
  await page.waitForTimeout(400)
}

test('20 style mutations inside .word-document-layout trigger 0 .superdoc-page getBoundingClientRect calls', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await openMultipageWordDoc(page)

  const result = await page.evaluate(async () => {
    const layout = document.querySelector<HTMLElement>('.word-document-layout')
    const pages = document.querySelectorAll('.superdoc-page')
    if (!layout || pages.length < 2) {
      throw new Error(`Expected .word-document-layout with >= 2 .superdoc-page nodes, got ${pages.length}`)
    }

    const probe = document.createElement('div')
    probe.className = 'word-stitch-reflow-probe'
    probe.style.position = 'absolute'
    probe.style.pointerEvents = 'none'
    probe.style.width = '2px'
    probe.style.height = '14px'
    layout.appendChild(probe)

    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))

    const origGetBCR = Element.prototype.getBoundingClientRect
    let pageRectCalls = 0
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this.classList?.contains('superdoc-page')) {
        pageRectCalls++
      }
      return origGetBCR.call(this)
    }

    try {
      for (let i = 0; i < 20; i++) {
        probe.style.opacity = i % 2 === 0 ? '0.4' : '1'
        probe.textContent = `caret-tick-${i}`
        const span = document.createElement('span')
        span.textContent = 'x'
        probe.appendChild(span)
        span.remove()
        await new Promise((r) => requestAnimationFrame(r))
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    } finally {
      Element.prototype.getBoundingClientRect = origGetBCR
      probe.remove()
    }

    return { mountedPages: pages.length, pageRectCalls }
  })

  expect(result.mountedPages).toBeGreaterThanOrEqual(2)
  expect(result.pageRectCalls).toBe(0)
})

test('WordPageStitch updates hit bands on page resize and stitch/split toggle', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await openMultipageWordDoc(page)

  const gap = page.locator('[data-testid="word-page-gap"]').first()
  const initialTop = await gap.evaluate((el) => Number.parseFloat(getComputedStyle(el).top))
  expect(Number.isFinite(initialTop)).toBe(true)

  const origStyles = await page.evaluate(() => {
    const firstPage = document.querySelector<HTMLElement>('.superdoc-page[data-page-index="0"]')
    if (!firstPage) throw new Error('Missing first .superdoc-page')
    const prev = { height: firstPage.style.height, minHeight: firstPage.style.minHeight }
    const origHeightPx = firstPage.getBoundingClientRect().height
    firstPage.style.setProperty('height', `${origHeightPx - 12}px`, 'important')
    firstPage.style.setProperty('min-height', `${origHeightPx - 12}px`, 'important')
    return prev
  })

  try {
    await expect
      .poll(async () => {
        const nextTop = await gap.evaluate((el) => Number.parseFloat(getComputedStyle(el).top))
        return initialTop - nextTop
      }, { timeout: 5_000 })
      .toBeGreaterThan(8)
  } finally {
    await page.evaluate((prev) => {
      const firstPage = document.querySelector<HTMLElement>('.superdoc-page[data-page-index="0"]')
      if (!firstPage) return
      firstPage.style.height = prev.height
      firstPage.style.minHeight = prev.minHeight
    }, origStyles)
  }

  await expect
    .poll(async () => {
      const restoredTop = await gap.evaluate((el) => Number.parseFloat(getComputedStyle(el).top))
      return Math.abs(restoredTop - initialTop)
    }, { timeout: 5_000 })
    .toBeLessThan(3)

  await gap.dblclick()
  await page.locator('[data-testid="word-page-seam"]').first().waitFor({ timeout: 10_000 })
  await expect(page.locator('.word-document-layout')).toHaveAttribute('data-word-stitched', 'true')

  const seam = page.locator('[data-testid="word-page-seam"]').first()
  await seam.dblclick()
  await page.locator('[data-testid="word-page-gap"]').first().waitFor({ timeout: 10_000 })
  await expect(page.locator('.word-document-layout')).not.toHaveAttribute('data-word-stitched', 'true')
})

async function readVirtualizationGap(page: Page): Promise<{
  found: boolean
  gap: number | undefined
  hasGap: boolean
}> {
  return page.evaluate(() => {
    const superdocEl = document.querySelector('.superdoc') as (HTMLElement & {
      __vueParentComponent?: {
        proxy?: {
          $superdoc?: {
            activeEditor?: {
              presentationEditor?: {
                getLayoutOptions?: () => {
                  virtualization?: { gap?: number; enabled?: boolean }
                } | null
              } | null
            } | null
          }
        }
      }
    }) | null
    const virt =
      superdocEl?.__vueParentComponent?.proxy?.$superdoc?.activeEditor?.presentationEditor?.getLayoutOptions?.()
        ?.virtualization
    if (!virt || typeof virt !== 'object') {
      return { found: false, gap: undefined, hasGap: false }
    }
    return {
      found: true,
      gap: virt.gap,
      hasGap: Object.prototype.hasOwnProperty.call(virt, 'gap'),
    }
  })
}

async function setZoomPercent(page: Page, percent: number): Promise<void> {
  const trigger = page.getByTestId('word-zoom-trigger')
  await trigger.click()
  const input = page.getByTestId('word-zoom-custom-input')
  await input.waitFor({ state: 'visible', timeout: 5_000 })
  await input.fill(String(percent))
  await input.press('Enter')
  await expect(trigger).toContainText(`${percent}%`, { timeout: 10_000 })
}

test('WordPageStitch restores virtualization.gap when leaving vertical mode via zoom 100% -> 50% -> 100%', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('[data-testid="word-page-stitch-overlay"]').waitFor({ timeout: 10_000 })
  await page.waitForTimeout(300)
  await page.evaluate(() => {
    const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
    const p0 = document.querySelector<HTMLElement>('.superdoc-page[data-page-index="0"]')
    if (sc && p0) {
      const p0Rect = p0.getBoundingClientRect()
      const scRect = sc.getBoundingClientRect()
      sc.scrollTop += (p0Rect.bottom - scRect.top) - scRect.height / 2
    }
  })
  await page.locator('[data-testid="word-page-gap"]').first().waitFor({ timeout: 10_000 })
  await page.waitForTimeout(400)

  const layout = page.locator('.word-document-layout')
  await expect(layout).toHaveAttribute('data-word-layout-mode', 'vertical')

  const preStitch = await readVirtualizationGap(page)
  expect(preStitch.found, 'expected SuperDoc virtualization options to be present').toBe(true)
  expect(preStitch.gap, 'pre-stitch virtualization.gap should not be 0').not.toBe(0)

  // Stitch pages by double-clicking the inter-page gap.
  await page.locator('[data-testid="word-page-gap"]').first().dblclick()
  await page.locator('[data-testid="word-page-seam"]').first().waitFor({ timeout: 10_000 })
  await expect(layout).toHaveAttribute('data-word-stitched', 'true')
  await expect
    .poll(async () => (await readVirtualizationGap(page)).gap, { timeout: 5_000 })
    .toBe(0)

  // Zoom 100% -> 50% (enters book mode, leaving vertical mode).
  await setZoomPercent(page, 50)
  await expect(layout).toHaveAttribute('data-word-layout-mode', 'book', { timeout: 10_000 })
  await expect(layout).not.toHaveAttribute('data-word-stitched', 'true')

  // Zoom 50% -> 100% (returns to vertical mode).
  await setZoomPercent(page, 100)
  await expect(layout).toHaveAttribute('data-word-layout-mode', 'vertical', { timeout: 10_000 })
  await expect(layout).not.toHaveAttribute('data-word-stitched', 'true')

  const postZoom = await readVirtualizationGap(page)
  expect(postZoom.found).toBe(true)
  expect(postZoom.gap, 'virtualization.gap must not remain 0 after returning from book mode').not.toBe(0)
  expect(postZoom.gap, 'virtualization.gap must match pre-stitch baseline').toBe(preStitch.gap)

  // Verify re-stitching in vertical mode still works cleanly.
  await page.locator('[data-testid="word-page-stitch-overlay"]').waitFor({ timeout: 10_000 })
  await page.evaluate(() => {
    const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
    const p0 = document.querySelector<HTMLElement>('.superdoc-page[data-page-index="0"]')
    if (sc && p0) {
      const p0Rect = p0.getBoundingClientRect()
      const scRect = sc.getBoundingClientRect()
      sc.scrollTop += (p0Rect.bottom - scRect.top) - scRect.height / 2
    }
  })
  const restoredGap = page.locator('[data-testid="word-page-gap"]').first()
  await restoredGap.waitFor({ timeout: 10_000 })
  await restoredGap.dblclick()
  await page.locator('[data-testid="word-page-seam"]').first().waitFor({ timeout: 10_000 })
  await expect(layout).toHaveAttribute('data-word-stitched', 'true')
  await expect
    .poll(async () => (await readVirtualizationGap(page)).gap, { timeout: 5_000 })
    .toBe(0)
})
