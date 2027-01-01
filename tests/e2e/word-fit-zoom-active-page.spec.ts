import { expect, test, type Page } from './support/browser-acceptance'
import { createMixedOrientationDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

async function installWordDocxMock(page: Page, filePath: string, docxBytes: Uint8Array): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript(({ rawBytes, path }: { rawBytes: number[]; path: string }) => {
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
          openFiles: [{ path, grantId: 'word-grant' }],
          activeFile: path,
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
  }, { rawBytes: bytes, path: filePath })
}

async function readPageAndViewportMetrics(page: Page, pageIndex: number) {
  return page.evaluate((idx) => {
    const viewport =
      document.querySelector<HTMLElement>('.super-editor-container.contained') ??
      document.querySelector<HTMLElement>('.superdoc__sub-document')
    const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
    const target = pages[idx]
    if (!viewport || !target) return null
    const vpRect = viewport.getBoundingClientRect()
    const rect = target.getBoundingClientRect()
    return {
      pageCount: pages.length,
      viewportWidth: viewport.clientWidth,
      viewportHeight: viewport.clientHeight,
      vpLeft: vpRect.left,
      vpRight: vpRect.right,
      pageWidth: rect.width,
      pageHeight: rect.height,
      pageLeft: rect.left,
      pageRight: rect.right,
      horizontalOverflow: Math.max(0, rect.right - vpRect.right, vpRect.left - rect.left),
      isLandscape: rect.width > rect.height,
    }
  }, pageIndex)
}

test('fit zoom measures active visible page in mixed portrait and landscape DOCX without horizontal overflow', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const docxBytes = await createMixedOrientationDocx()
  await installWordDocxMock(page, '/mock/mixed-orientation-fit-zoom.docx', docxBytes)
  await page.setViewportSize({ width: 1366, height: 860 })
  await page.goto('/')

  await page.locator('.superdoc-page').nth(1).waitFor({ timeout: 30_000 })
  const zoomTrigger = page.getByTestId('word-zoom-trigger')
  await zoomTrigger.waitFor({ state: 'visible', timeout: 15_000 })

  const readZoomPercent = async (): Promise<number> => {
    const text = (await zoomTrigger.textContent()) ?? ''
    return Number(/\d+/.exec(text)?.[0] ?? Number.NaN)
  }

  // Verify fixture rendered page 1 as portrait and page 2 as landscape.
  const initialPage1 = await readPageAndViewportMetrics(page, 0)
  const initialPage2 = await readPageAndViewportMetrics(page, 1)
  expect(initialPage1).not.toBeNull()
  expect(initialPage2).not.toBeNull()
  expect(initialPage1?.pageCount).toBe(2)
  expect(initialPage1?.isLandscape).toBe(false)
  expect(initialPage2?.isLandscape).toBe(true)

  // Fit page-width while viewing portrait page 1.
  await zoomTrigger.click()
  await page.getByTestId('word-zoom-option-page-width').click()
  await page.waitForTimeout(250)
  const page1FitWidthPercent = await readZoomPercent()
  const page1AfterFitWidth = await readPageAndViewportMetrics(page, 0)
  expect(page1AfterFitWidth).not.toBeNull()
  expect(page1AfterFitWidth?.pageWidth ?? 9999).toBeLessThanOrEqual(
    (page1AfterFitWidth?.viewportWidth ?? 0) + 2,
  )

  if (process.env.WAE_FIT_ZOOM_CAPTURE_DIR) {
    await page.screenshot({ path: `${process.env.WAE_FIT_ZOOM_CAPTURE_DIR}/fit-zoom-portrait-page1.png` })
  }

  // Close zoom popup and reset to 100%, wait for Escape focus restoration and
  // SuperDoc's async SelectionSyncCoordinator scroll-to-selection to settle,
  // then scroll to landscape page 2 and confirm it remains centered in view.
  await page.getByTestId('word-zoom-option-100').click()
  await expect.poll(readZoomPercent, { timeout: 10_000 }).toBe(100)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('word-zoom-popup')).toBeHidden()
  await page.waitForFunction(() => Boolean(document.activeElement?.closest('.ProseMirror')))
  await page.waitForTimeout(200)

  await expect.poll(async () => {
    return page.evaluate(() => {
      const scroller =
        document.querySelector<HTMLElement>('.super-editor-container.contained') ??
        document.querySelector<HTMLElement>('.superdoc__sub-document')
      const page2 = document.querySelectorAll<HTMLElement>('.superdoc-page')[1]
      if (!scroller || !page2) return false
      const scrollerRect = scroller.getBoundingClientRect()
      const page2Rect = page2.getBoundingClientRect()
      const viewportCenterY = (scrollerRect.top + scrollerRect.bottom) / 2
      if (page2Rect.top <= viewportCenterY && page2Rect.bottom >= viewportCenterY) {
        return true
      }
      const page2CenterOffset = (page2Rect.top + page2Rect.bottom) / 2 - viewportCenterY
      scroller.scrollTop += page2CenterOffset
      return false
    })
  }, { timeout: 5_000, intervals: [150, 200, 250] }).toBe(true)

  // Click fit page-width while viewing landscape page 2: must fit the wider landscape page without overflow.
  await zoomTrigger.click()
  await page.getByTestId('word-zoom-option-page-width').click()
  await page.waitForTimeout(300)
  const page2FitWidthPercent = await readZoomPercent()
  expect(page2FitWidthPercent).toBeLessThan(page1FitWidthPercent - 15)

  const page2AfterFitWidth = await readPageAndViewportMetrics(page, 1)
  expect(page2AfterFitWidth).not.toBeNull()
  expect(page2AfterFitWidth?.pageWidth ?? 9999).toBeLessThanOrEqual(
    (page2AfterFitWidth?.viewportWidth ?? 0) + 2,
  )
  expect(page2AfterFitWidth?.horizontalOverflow ?? 999).toBeLessThanOrEqual(2)

  if (process.env.WAE_FIT_ZOOM_CAPTURE_DIR) {
    await page.screenshot({ path: `${process.env.WAE_FIT_ZOOM_CAPTURE_DIR}/fit-zoom-landscape-page2-width.png` })
  }

  // Verify keyboard shortcut 'T' (text-width) and 'W' (whole-page) while popup is open on landscape page 2.
  await page.keyboard.press('t')
  await page.waitForTimeout(250)
  const page2TextWidthPercent = await readZoomPercent()
  expect(page2TextWidthPercent).toBeGreaterThanOrEqual(page2FitWidthPercent)
  expect(page2TextWidthPercent).toBeLessThan(page1FitWidthPercent)

  await page.keyboard.press('w')
  await page.waitForTimeout(250)
  const page2WholePagePercent = await readZoomPercent()
  expect(page2WholePagePercent).toBeLessThanOrEqual(page2FitWidthPercent)

  const page2AfterWholePage = await readPageAndViewportMetrics(page, 1)
  expect(page2AfterWholePage).not.toBeNull()
  expect(page2AfterWholePage?.horizontalOverflow ?? 999).toBeLessThanOrEqual(2)

  if (process.env.WAE_FIT_ZOOM_CAPTURE_DIR) {
    await page.screenshot({ path: `${process.env.WAE_FIT_ZOOM_CAPTURE_DIR}/fit-zoom-landscape-page2-whole.png` })
  }
})
