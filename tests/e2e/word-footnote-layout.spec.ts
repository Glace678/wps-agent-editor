import path from 'node:path'
import { expect, test, type Page } from './support/browser-acceptance'
import {
  createEachPageFootnoteSectEndEndnoteDocx,
  createMixedSectionFootnoteDocx,
  createMultiDigitEachPageFootnoteDocx,
  createOverflowFootnoteDocx,
} from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

async function installWordDesktopMock(page: Page, docxBytes: Uint8Array, filePath: string): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript(({ rawBytes, docPath }: { rawBytes: number[]; docPath: string }) => {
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
          openFiles: [{ path: docPath, grantId: 'word-grant' }],
          activeFile: docPath,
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
  }, { rawBytes: bytes, docPath: filePath })
}

test('single-column page footnote uses full column width even when a later section has 3 columns', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const docxBytes = await createMixedSectionFootnoteDocx()
  await installWordDesktopMock(page, docxBytes, '/mock/mixed-section-footnote.docx')
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForFunction(() => {
    const firstPage = document.querySelector('.superdoc-page')
    return Boolean(firstPage && (firstPage.textContent ?? '').includes('Single-column footnote verification sentence'))
  }, { timeout: 30_000 })
  await page.waitForTimeout(400)

  const metrics = await page.evaluate(() => {
    const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
    const firstPage = pages[0]
    if (!firstPage) return null
    const pageRect = firstPage.getBoundingClientRect()
    const footnoteLines = Array.from(firstPage.querySelectorAll<HTMLElement>('.superdoc-line'))
      .filter((el) => {
        const text = (el.textContent ?? '').trim()
        return text.includes('Single-column footnote') || text.includes('full 624px column width') || text.includes('compressed to the narrow')
      })
      .map((el) => {
        const range = document.createRange()
        range.selectNodeContents(el)
        const textRect = range.getBoundingClientRect()
        const boxRect = el.getBoundingClientRect()
        return {
          text: (el.textContent ?? '').trim(),
          boxWidth: Math.round(boxRect.width * 10) / 10,
          textWidth: Math.round(textRect.width * 10) / 10,
        }
      })

    const maxFootnoteTextWidth = Math.max(0, ...footnoteLines.map((line) => line.textWidth))
    const maxFootnoteBoxWidth = Math.max(0, ...footnoteLines.map((line) => line.boxWidth))
    return {
      pageCount: pages.length,
      pageWidth: Math.round(pageRect.width * 10) / 10,
      footnoteLineCount: footnoteLines.length,
      maxFootnoteTextWidth,
      maxFootnoteBoxWidth,
      footnoteLines,
    }
  })

  expect(metrics).not.toBeNull()
  if (!metrics) return

  expect(metrics.pageCount).toBeGreaterThanOrEqual(2)
  expect(metrics.footnoteLineCount).toBeGreaterThanOrEqual(1)
  // On a 624px single-column page (vs ~184px 3-column), a full-width wrapped footnote line
  // must exceed 400px (well above the ~184px 3-column width compression bug).
  expect(
    metrics.maxFootnoteTextWidth,
    `Expected single-column footnote to span full width (>400px), got: ${JSON.stringify(metrics)}`,
  ).toBeGreaterThan(400)

  if (process.env.WAE_FOOTNOTE_SCREENSHOT_DIR) {
    await page.setViewportSize({ width: 1366, height: 1300 })
    await page.waitForTimeout(200)
    await page.locator('.superdoc-page').first().screenshot({
      path: path.join(process.env.WAE_FOOTNOTE_SCREENSHOT_DIR, 'footnote-mixed-section.png'),
    })
  }
})

test('long footnote overflowing the final document page spawns continuation pages without truncation', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const consoleWarnings: string[] = []
  page.on('console', (msg) => {
    if (msg.type() === 'warning' || msg.type() === 'error') {
      consoleWarnings.push(msg.text())
    }
  })

  const docxBytes = await createOverflowFootnoteDocx(75)
  await installWordDesktopMock(page, docxBytes, '/mock/overflow-footnote.docx')
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForFunction(() => document.querySelectorAll('.superdoc-page').length >= 2, { timeout: 30_000 })

  // Scroll through pages so virtualized pages materialize their DOM and we can inspect the final continuation page.
  const pageCount = await page.locator('.superdoc-page').count()
  expect(pageCount).toBeGreaterThanOrEqual(2)

  await page.locator('.superdoc-page').last().scrollIntoViewIfNeeded()
  await page.waitForFunction(() => {
    const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
    return pages.some((p) => (p.textContent ?? '').includes('FOOTNOTE_OVERFLOW_FINAL_SENTINEL_LINE_75'))
  }, { timeout: 30_000 })
  await page.waitForTimeout(400)

  const summary = await page.evaluate(() => {
    const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
    const sentinelPageIndex = pages.findIndex((p) => (p.textContent ?? '').includes('FOOTNOTE_OVERFLOW_FINAL_SENTINEL_LINE_75'))
    return {
      pageCount: pages.length,
      sentinelPageIndex,
      lastPageTextSample: (pages[pages.length - 1]?.textContent ?? '').trim().slice(-140),
    }
  })

  expect(summary.pageCount).toBeGreaterThanOrEqual(2)
  expect(summary.sentinelPageIndex, `Expected trailing sentinel line on a continuation page, got: ${JSON.stringify(summary)}`).toBeGreaterThanOrEqual(1)

  const truncationWarnings = consoleWarnings.filter((w) => w.includes('Footnote content truncated'))
  expect(truncationWarnings, `Unexpected truncation warnings: ${JSON.stringify(truncationWarnings)}`).toEqual([])

  if (process.env.WAE_FOOTNOTE_SCREENSHOT_DIR) {
    await page.setViewportSize({ width: 1366, height: 1300 })
    await page.locator('.superdoc-page').last().scrollIntoViewIfNeeded()
    await page.waitForTimeout(250)
    await page.locator('.superdoc-page').last().screenshot({
      path: path.join(process.env.WAE_FOOTNOTE_SCREENSHOT_DIR, 'footnote-overflow-continuation.png'),
    })
  }
})

test('eachPage footnotes restart at 1 per page without fallback warning and sectEnd endnotes render at section end with separator', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const consoleWarnings: string[] = []
  page.on('console', (msg) => {
    if (msg.type() === 'warning' || msg.type() === 'error') {
      consoleWarnings.push(msg.text())
    }
  })

  const docxBytes = await createEachPageFootnoteSectEndEndnoteDocx({
    footnoteRestart: 'eachPage',
    endnotePos: 'sectEnd',
  })
  await installWordDesktopMock(page, docxBytes, '/mock/eachpage-sectend.docx')
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForFunction(() => document.querySelectorAll('.superdoc-page').length >= 3, { timeout: 30_000 })

  // Inspect each page while scrolled into view so virtualized pages materialize their DOM.
  const report = []
  for (let i = 0; i < 3; i += 1) {
    await page.locator('.superdoc-page').nth(i).scrollIntoViewIfNeeded()
    await page.waitForTimeout(300)
    const pageReport = await page.evaluate((pageIndex) => {
      const pageEl = document.querySelectorAll<HTMLElement>('.superdoc-page')[pageIndex]
      if (!pageEl) return null
      const fnRefs = Array.from(pageEl.querySelectorAll<HTMLElement>('[data-note-reference="footnote"]')).map((el) => ({
        id: el.getAttribute('data-note-id'),
        text: (el.textContent ?? '').trim(),
      }))
      const fnMarkers = Array.from(pageEl.querySelectorAll<HTMLElement>('[data-sd-footnote-number]')).map((el) => (el.textContent ?? '').trim())
      const drawings = Array.from(pageEl.querySelectorAll<HTMLElement>('[data-block-id*="endnote-separator"], svg rect')).map((el) => ({
        blockId: el.getAttribute('data-block-id'),
        tag: el.tagName,
      }))
      const text = pageEl.textContent ?? ''
      return {
        pageIndex,
        fnRefs,
        fnMarkers,
        hasFn1Body: text.includes('FN-PAGE1-FIRST'),
        hasFn2Body: text.includes('FN-PAGE2-SHOULD-BE-1'),
        hasEn1Body: text.includes('EN-SECT1-SHOULD-BE-ON-SECT1-END'),
        hasEn2Body: text.includes('EN-SECT2-AT-DOC-END'),
        endnoteSeparatorCount: drawings.length,
        endnoteSeparatorIds: drawings.map((d) => d.blockId),
      }
    }, i)
    expect(pageReport).not.toBeNull()
    if (pageReport) report.push(pageReport)
  }

  const eachPageWarnings = consoleWarnings.filter((w) => w.includes('eachPage'))
  expect(eachPageWarnings, `Unexpected eachPage fallback warnings: ${JSON.stringify(eachPageWarnings)}`).toEqual([])

  expect(report.length).toBeGreaterThanOrEqual(3)
  // Page 1: footnote 1
  expect(report[0].hasFn1Body).toBe(true)
  expect(report[0].fnRefs.map((r) => r.text)).toContain('1')
  expect(report[0].fnMarkers).toContain('1')
  // Page 2: footnote restarts at 1 (both ref and body), AND Section 1 endnote renders here with separator
  expect(report[1].hasFn2Body).toBe(true)
  expect(report[1].fnRefs.map((r) => r.text)).toEqual(['1'])
  expect(report[1].fnMarkers).toEqual(['1'])
  expect(report[1].hasEn1Body).toBe(true)
  expect(report[1].hasEn2Body).toBe(false)
  expect(report[1].endnoteSeparatorCount).toBeGreaterThanOrEqual(1)
  // Page 3: Section 2 endnote renders here with separator, NOT Section 1 endnote
  expect(report[2].hasEn1Body).toBe(false)
  expect(report[2].hasEn2Body).toBe(true)
  expect(report[2].endnoteSeparatorCount).toBeGreaterThanOrEqual(1)

  if (process.env.WAE_FOOTNOTE_SCREENSHOT_DIR) {
    await page.setViewportSize({ width: 1366, height: 1300 })
    for (let i = 0; i < 3; i += 1) {
      await page.locator('.superdoc-page').nth(i).scrollIntoViewIfNeeded()
      await page.waitForTimeout(250)
      await page.locator('.superdoc-page').nth(i).screenshot({
        path: path.join(process.env.WAE_FOOTNOTE_SCREENSHOT_DIR, `eachpage-sectend-page-${i + 1}.png`),
      })
    }
  }
})

test('multi-digit footnote 10 renumbers to 1 on page 2 and re-measures without extra horizontal whitespace', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const docxBytes = await createMultiDigitEachPageFootnoteDocx()
  await installWordDesktopMock(page, docxBytes, '/mock/multidigit-eachpage.docx')
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForFunction(() => document.querySelectorAll('.superdoc-page').length >= 2, { timeout: 30_000 })

  await page.locator('.superdoc-page').nth(1).scrollIntoViewIfNeeded()
  await page.waitForFunction(() => {
    const p2 = document.querySelectorAll<HTMLElement>('.superdoc-page')[1]
    return Boolean(p2 && (p2.textContent ?? '').includes('FN-TEN-TO-ONE-PAGE2'))
  }, { timeout: 30_000 })
  await page.waitForTimeout(300)

  const page2Info = await page.evaluate(() => {
    const page2 = document.querySelectorAll<HTMLElement>('.superdoc-page')[1]
    if (!page2) return null
    const refEl = page2.querySelector<HTMLElement>('[data-note-reference="footnote"][data-note-id="10"]')
    const markerEl = page2.querySelector<HTMLElement>('[data-sd-footnote-number]')
    const refRect = refEl?.getBoundingClientRect()
    const followingEl = Array.from(page2.querySelectorAll<HTMLElement>('span')).find((el) =>
      (el.textContent ?? '').includes('FOLLOWING_TEXT_IMMEDIATELY_AFTER_REF'),
    )
    const followingRect = followingEl?.getBoundingClientRect()
    return {
      refText: (refEl?.textContent ?? '').trim(),
      markerText: (markerEl?.textContent ?? '').trim(),
      gapPx: refRect && followingRect ? Math.round((followingRect.left - refRect.right) * 10) / 10 : null,
    }
  })

  expect(page2Info).not.toBeNull()
  expect(page2Info?.refText).toBe('1')
  expect(page2Info?.markerText).toBe('1')
  expect(page2Info?.gapPx).not.toBeNull()
  if (page2Info?.gapPx != null) {
    // Re-measured gap between "1" and following text must be tight (not leaving a stale second-digit gap).
    expect(page2Info.gapPx).toBeGreaterThanOrEqual(-1)
    expect(page2Info.gapPx).toBeLessThan(3)
  }

  if (process.env.WAE_FOOTNOTE_SCREENSHOT_DIR) {
    await page.setViewportSize({ width: 1366, height: 1300 })
    await page.locator('.superdoc-page').nth(1).scrollIntoViewIfNeeded()
    await page.waitForTimeout(250)
    await page.locator('.superdoc-page').nth(1).screenshot({
      path: path.join(process.env.WAE_FOOTNOTE_SCREENSHOT_DIR, 'eachpage-multidigit-page-2.png'),
    })
  }
})

test('continuous footnotes and docEnd endnotes preserve baseline numbering and document-end placement', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const docxBytes = await createEachPageFootnoteSectEndEndnoteDocx({
    footnoteRestart: 'continuous',
    endnotePos: 'docEnd',
  })
  await installWordDesktopMock(page, docxBytes, '/mock/continuous-docend.docx')
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForFunction(() => document.querySelectorAll('.superdoc-page').length >= 3, { timeout: 30_000 })

  for (let i = 0; i < 3; i += 1) {
    await page.locator('.superdoc-page').nth(i).scrollIntoViewIfNeeded()
    await page.waitForTimeout(250)
  }

  const report = await page.evaluate(() => {
    const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page'))
    return pages.map((pageEl) => {
      const fnRefs = Array.from(pageEl.querySelectorAll<HTMLElement>('[data-note-reference="footnote"]')).map((el) => (el.textContent ?? '').trim())
      const fnMarkers = Array.from(pageEl.querySelectorAll<HTMLElement>('[data-sd-footnote-number]')).map((el) => (el.textContent ?? '').trim())
      const text = pageEl.textContent ?? ''
      return {
        fnRefs,
        fnMarkers,
        hasEn1Body: text.includes('EN-SECT1-SHOULD-BE-ON-SECT1-END'),
        hasEn2Body: text.includes('EN-SECT2-AT-DOC-END'),
      }
    })
  })

  expect(report.length).toBeGreaterThanOrEqual(3)
  expect(report[0].fnRefs).toEqual(['1'])
  expect(report[1].fnRefs).toEqual(['2'])
  expect(report[1].fnMarkers).toEqual(['2'])
  expect(report[1].hasEn1Body).toBe(false)
  expect(report[2].hasEn1Body).toBe(true)
  expect(report[2].hasEn2Body).toBe(true)
})
