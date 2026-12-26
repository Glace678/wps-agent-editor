import { expect, test, type Page } from './support/browser-acceptance'
import ExcelJS from 'exceljs'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

type EditorKind = 'excel' | 'word'
const TOOLBAR_A1_FONT = 'Segoe UI'

async function installDesktopMock(page: Page, kind: EditorKind): Promise<void> {
  const bytes = kind === 'excel'
    ? await (async () => {
        const workbook = new ExcelJS.Workbook()
        const cell = workbook.addWorksheet('Toolbar').getCell('A1')
        cell.value = 'Toolbar test'
        cell.font = { name: TOOLBAR_A1_FONT, size: 11 }
        return new Uint8Array(await workbook.xlsx.writeBuffer())
      })()
    : await createMinimalPagedDocx()
  await page.addInitScript(({ kind, bytes }) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    const path = `/mock/toolbar.${kind === 'excel' ? 'xlsx' : 'docx'}`
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path, grantId: 'toolbar-grant' }],
          activeFile: path,
        }
      }
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_list' || command === 'files_search'
        || command === 'files_get_recent' || command === 'agents_list'
        || command === 'agents_conversations_list') return []
      if (command === 'providers_list') return []
      if (command === 'providers_auth_status') return {}
      if (command === 'documents_list_fonts' || command === 'app_take_startup_files'
        || command === 'app_take_recovery_notices') return []
      if (command === 'files_stat') {
        return {
          exists: true,
          size: bytes.length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: kind === 'excel' ? 'xlsx' : 'docx',
        }
      }
      if (command === 'documents_prepare_spreadsheet') return Uint8Array.from(bytes)
      if (command === 'documents_prepare_word') {
        const metadata = new TextEncoder().encode(JSON.stringify({
          convertedFromLegacy: false,
          converter: null,
          nativeConversionFailed: false,
          normalizedLegacyImageCount: 0,
          normalizedTableCount: 0,
          removedUnderlineRunCount: 0,
        }))
        const envelope = new Uint8Array(8 + metadata.length + bytes.length)
        envelope.set([0x57, 0x41, 0x45, 0x31], 0)
        new DataView(envelope.buffer).setUint32(4, metadata.length, true)
        envelope.set(metadata, 8)
        envelope.set(bytes, 8 + metadata.length)
        return envelope
      }
      if (command === 'agents_conversations_import_codex') {
        return {
          discovered: 0, imported: 0, updated: 0, skipped: 0,
          failed: 0, messages: 0, failures: [],
        }
      }
      return { success: true }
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
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, { kind, bytes: Array.from(bytes) })
}

async function toolbarSnapshot(page: Page, kind: EditorKind) {
  return page.evaluate((kind) => {
    const row = document.querySelector<HTMLElement>(
      kind === 'excel' ? '.fortune-toolbar' : '.superdoc-toolbar',
    )
    if (!row) return null
    const rowRect = row.getBoundingClientRect()
    const items = Array.from(row.querySelectorAll<HTMLElement>(
      kind === 'excel' ? '.fortune-toolbar-item' : ':scope > .button-group > .sd-toolbar-item-ctn',
    ))
    const overflow = kind === 'excel'
      ? null
      : row.querySelector<HTMLElement>('.overflow-menu')?.parentElement ?? null
    const overflowRect = overflow?.getBoundingClientRect()
    return {
      width: row.clientWidth,
      rowRight: rowRect.right,
      count: items.length,
      lastRight: items.at(-1)?.getBoundingClientRect().right ?? rowRect.left,
      overlaps: overflowRect
        ? items.some((item) => {
            if (item === overflow) return false
            const rect = item.getBoundingClientRect()
            return rect.right > overflowRect.left && rect.left < overflowRect.right
          })
        : false,
    }
  }, kind)
}

// A measured comparison starts after the same document and font are on screen.
async function waitForToolbarGeometry(page: Page, kind: EditorKind): Promise<void> {
  await page.evaluate(async (kind) => {
    await document.fonts.ready
    const selector = kind === 'excel' ? '.fortune-toolbar' : '.superdoc-toolbar'
    const item = kind === 'excel' ? '.fortune-toolbar-item' : ':scope > .button-group > .sd-toolbar-item-ctn'
    let previous = ''
    let identical = 0
    for (let frame = 0; frame < 120; frame++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      const row = document.querySelector<HTMLElement>(selector)
      if (!row) continue
      const buttons = Array.from(row.querySelectorAll<HTMLElement>(item))
      if (!row.clientWidth || !buttons.length) continue
      const signature = [row.clientWidth, ...buttons.map((button) => button.getBoundingClientRect().width)].join(',')
      identical = signature === previous ? identical + 1 : 0
      if (identical === 3) return
      previous = signature
    }
    throw new Error('The selected document toolbar did not settle')
  }, kind)
}

async function excelLiveSyncSnapshot(page: Page) {
  return page.evaluate(() => {
    const container = document.querySelector<HTMLElement>('.fortune-sheet-container')
    const overlay = document.querySelector<HTMLElement>('.fortune-sheet-overlay')
    const canvas = document.querySelector<HTMLCanvasElement>('canvas.fortune-sheet-canvas')
    const bar = document.querySelector<HTMLElement>('.fortune-toolbar')
    if (!container || !overlay || !canvas || !bar) return null
    const barRect = bar.getBoundingClientRect()
    const items = Array.from(bar.querySelectorAll<HTMLElement>('.fortune-toolbar-item'))
    const moreBtn = bar.querySelector<HTMLElement>('.fortune-toolbar-more-button')
    const regularItems = items.filter((el) => el !== moreBtn)
    const lastRegular = regularItems.at(-1)
    const moreRect = moreBtn?.getBoundingClientRect() ?? null
    return {
      containerWidth: Math.round(container.clientWidth),
      overlayWidth: Math.round(overlay.clientWidth),
      canvasCssWidth: Math.round(canvas.getBoundingClientRect().width),
      hasMore: Boolean(moreBtn),
      trailingDividerBeforeMore: Boolean(
        moreBtn && lastRegular?.classList.contains('fortune-toolbar-divider'),
      ),
      moreRightGap: moreRect ? Math.round(barRect.right - moreRect.right) : 0,
      gapBeforeMore: moreRect && lastRegular
        ? Math.round(moreRect.left - lastRegular.getBoundingClientRect().right)
        : 0,
    }
  })
}

for (const kind of ['excel', 'word'] as const) {
  test(`${kind} toolbar reflows in both directions before sidebar mouseup`, async ({ page }) => {
    test.setTimeout(e2eTestTimeout(90_000))
    const errors: Error[] = []
    page.on('pageerror', (error) => errors.push(error))
    await installDesktopMock(page, kind)
    await page.goto('/')
    await page.locator(kind === 'excel' ? '.fortune-toolbar' : '.superdoc-toolbar').waitFor()
    await expect.poll(async () => (await toolbarSnapshot(page, kind))?.count ?? 0).toBeGreaterThan(10)
    if (kind === 'excel') {
      await expect(page.locator('.fortune-name-box')).toHaveText('A1')
      const font = page.locator('.fortune-toolbar .fortune-toolbar-combo-text').filter({ hasText: /^Segoe UI$/ })
      await expect(font).toBeVisible()
    }
    await waitForToolbarGeometry(page, kind)

    const before = await toolbarSnapshot(page, kind)
    expect(before).not.toBeNull()
    const canvasWidth = kind === 'excel'
      ? await page.locator('.fortune-sheet-overlay').evaluate((element) => element.clientWidth)
      : null
    const handle = await page.getByRole('separator').last().boundingBox()
    expect(handle).not.toBeNull()
    const startX = handle!.x + handle!.width / 2
    await page.mouse.move(startX, handle!.y + 200)
    await page.mouse.down()

    // Deliberately hold the primary button down throughout these assertions.
    await page.mouse.move(handle!.x - 200, handle!.y + 200, { steps: 15 })
    await expect.poll(async () => (await toolbarSnapshot(page, kind))?.width ?? 0)
      .toBeLessThan(before!.width - 100)
    await expect.poll(async () => (await toolbarSnapshot(page, kind))?.count ?? 0)
      .toBeLessThan(before!.count)
    const narrowed = await toolbarSnapshot(page, kind)
    expect(narrowed!.lastRight).toBeLessThanOrEqual(narrowed!.rowRight + 1)
    expect(narrowed!.overlaps).toBe(false)
    if (kind === 'excel') {
      // Live resize: canvas and sheet overlay must track the container width
      // on drag frames before mouseup (zero right-side black void).
      await expect.poll(async () => {
        const snap = await excelLiveSyncSnapshot(page)
        if (!snap) return 999
        return Math.max(
          Math.abs(snap.overlayWidth - snap.containerWidth),
          Math.abs(snap.canvasCssWidth - snap.containerWidth),
        )
      }).toBeLessThanOrEqual(2)
      const liveNarrow = await excelLiveSyncSnapshot(page)
      expect(liveNarrow!.overlayWidth).toBeLessThan(canvasWidth! - 100)
      expect(liveNarrow!.trailingDividerBeforeMore).toBe(false)
      if (liveNarrow!.hasMore) {
        expect(liveNarrow!.moreRightGap).toBeLessThanOrEqual(14)
        expect(liveNarrow!.gapBeforeMore).toBeLessThan(16)
      }
    }

    await page.mouse.move(handle!.x - 400, handle!.y + 200, { steps: 10 })
    await expect.poll(async () => (await toolbarSnapshot(page, kind))?.width ?? 0)
      .toBeLessThan(narrowed!.width - 100)
    const narrowest = await toolbarSnapshot(page, kind)
    expect(narrowest!.lastRight).toBeLessThanOrEqual(narrowest!.rowRight + 1)
    expect(narrowest!.overlaps).toBe(false)

    await page.mouse.move(startX, handle!.y + 200, { steps: 15 })
    await expect.poll(async () => {
      const live = await toolbarSnapshot(page, kind)
      return live && [live.width, live.count]
    }).toEqual([before!.width, before!.count])
    const restored = await toolbarSnapshot(page, kind)
    expect(restored!.overlaps).toBe(false)
    await page.mouse.up()

    const leftHandle = await page.getByRole('separator').first().boundingBox()
    expect(leftHandle).not.toBeNull()
    await page.mouse.move(leftHandle!.x + leftHandle!.width / 2, leftHandle!.y + 200)
    await page.mouse.down()
    await page.mouse.move(leftHandle!.x + 200, leftHandle!.y + 200, { steps: 10 })
    await expect.poll(async () => (await toolbarSnapshot(page, kind))?.width ?? 0)
      .toBeLessThan(restored!.width - 100)
    const leftDragged = await toolbarSnapshot(page, kind)
    expect(leftDragged!.lastRight).toBeLessThanOrEqual(leftDragged!.rowRight + 1)
    expect(leftDragged!.overlaps).toBe(false)
    if (kind === 'excel') {
      // Left sidebar drag (narrowing and widening) must also live-sync before mouseup.
      await expect.poll(async () => {
        const snap = await excelLiveSyncSnapshot(page)
        if (!snap) return 999
        return Math.max(
          Math.abs(snap.overlayWidth - snap.containerWidth),
          Math.abs(snap.canvasCssWidth - snap.containerWidth),
        )
      }).toBeLessThanOrEqual(2)
      const liveLeft = await excelLiveSyncSnapshot(page)
      expect(liveLeft!.overlayWidth).toBeLessThan(canvasWidth! - 100)
      expect(liveLeft!.trailingDividerBeforeMore).toBe(false)

      // Drag left sidebar outward (widening Excel) while STILL holding mouse down.
      await page.mouse.move(leftHandle!.x - 120, leftHandle!.y + 200, { steps: 10 })
      await expect.poll(async () => {
        const snap = await excelLiveSyncSnapshot(page)
        if (!snap) return 999
        return Math.max(
          Math.abs(snap.overlayWidth - snap.containerWidth),
          Math.abs(snap.canvasCssWidth - snap.containerWidth),
        )
      }).toBeLessThanOrEqual(2)
      const liveWidened = await excelLiveSyncSnapshot(page)
      expect(liveWidened!.overlayWidth).toBeGreaterThan(canvasWidth! + 60)
      expect(liveWidened!.trailingDividerBeforeMore).toBe(false)
      if (liveWidened!.hasMore) {
        expect(liveWidened!.moreRightGap).toBeLessThanOrEqual(14)
        expect(liveWidened!.gapBeforeMore).toBeLessThan(16)
      }
    }
    await page.mouse.up()
    expect(errors).toEqual([])
  })
}

test('excel toolbar repacks dynamically when cell font width changes and omits orphan overflow dividers', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Fonts')
  ws.getColumn(1).width = 23
  ws.getColumn(2).width = 16
  ws.getCell('A1').value = 'Wide'
  ws.getCell('A1').font = { name: 'Times New Roman', size: 11 }
  ws.getCell('B1').value = 'Narrow'
  ws.getCell('B1').font = { name: 'Segoe UI', size: 11 }
  const bytes = new Uint8Array(await wb.xlsx.writeBuffer())
  await page.addInitScript(({ bytes }) => {
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_list' || command === 'files_search'
        || command === 'files_get_recent' || command === 'agents_list'
        || command === 'agents_conversations_list' || command === 'providers_list'
        || command === 'documents_list_fonts' || command === 'app_take_startup_files'
        || command === 'app_take_recovery_notices') return []
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/fonts.xlsx', grantId: 'g' }],
          activeFile: '/mock/fonts.xlsx',
        }
      }
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'h' }
      if (command === 'files_stat') {
        return { exists: true, size: bytes.length, modifiedAt: 1_788_825_600_000, createdAt: 1_788_825_600_000, extension: 'xlsx' }
      }
      if (command === 'documents_prepare_spreadsheet') return Uint8Array.from(bytes)
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      return { success: true }
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, { bytes: Array.from(bytes) })

  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await page.locator('.fortune-toolbar').waitFor()
  await expect.poll(async () => (await toolbarSnapshot(page, 'excel'))?.count ?? 0).toBeGreaterThan(15)
  // Establish the real A1 font, not an intermediate default-font mount.
  const family = page.locator('.fortune-toolbar .fortune-toolbar-combo-text')
  const address = page.locator('.fortune-name-box')
  await expect(address).toHaveText('A1')
  await page.locator('.fortune-cell-area').click({ position: { x: 22, y: 12 } })
  await expect(address).toHaveText('A1')
  await expect(family.filter({ hasText: /^Times New Roman$/ })).toBeVisible()
  await waitForToolbarGeometry(page, 'excel')
  const wideFontSnap = await toolbarSnapshot(page, 'excel')
  // Use A1’s live grid headers. For this deliberately wide first column the
  // old fixed x=110 is still inside A1, not B1, even at the same viewport.
  const [column, row, area] = await Promise.all([
    page.locator('.fortune-col-header-selected').first().boundingBox(),
    page.locator('.fortune-row-header-selected').first().boundingBox(),
    page.locator('.fortune-cell-area').boundingBox(),
  ])
  if (!column || !row || !area) throw new Error('The selected cell has no live grid geometry')
  expect(area.x + 110).toBeLessThan(column.x + column.width)
  await page.mouse.click(column.x + column.width + 8, row.y + row.height / 2)
  await expect(address).toHaveText('B1')
  await expect(family.filter({ hasText: /^Segoe UI$/ })).toBeVisible()
  await expect.poll(async () => (await toolbarSnapshot(page, 'excel'))?.count ?? 0)
    .toBeGreaterThan(wideFontSnap!.count)
  const narrowFontLive = await excelLiveSyncSnapshot(page)
  expect(narrowFontLive!.trailingDividerBeforeMore).toBe(false)
  expect(narrowFontLive!.moreRightGap).toBeLessThanOrEqual(14)
  expect(narrowFontLive!.gapBeforeMore).toBeLessThan(16)

  // Open overflow menu and confirm it has no leading divider.
  await page.locator('.fortune-toolbar-more-button').click()
  const firstOverflowIsDivider = await page.locator('.fortune-toolbar-more-container').evaluate((el) => {
    const first = el.firstElementChild
    return Boolean(first?.classList.contains('fortune-toolbar-divider'))
  })
  expect(firstOverflowIsDivider).toBe(false)
  // Font metrics and the viewport can settle after a click. A repack should
  // update the open overflow, not dismiss the user's menu.
  await page.setViewportSize({ width: 1220, height: 800 })
  const overflow = page.locator('.fortune-toolbar-more-container')
  await expect(overflow).toBeVisible()
  await expect.poll(() => overflow.locator(':scope > :first-child').evaluate(
    (first) => first.classList.contains('fortune-toolbar-divider'),
  )).toBe(false)
  expect(errors).toEqual([])
})

test('right agent sidebar collapse/expand syncs Excel live without GPU-layer flash or post-collapse lag', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error' && msg.text().includes('ResizeObserver')) errors.push(msg.text())
  })
  await installDesktopMock(page, 'excel')
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('.fortune-toolbar').waitFor()
  await expect.poll(async () => (await toolbarSnapshot(page, 'excel'))?.count ?? 0).toBeGreaterThan(15)

  const initial = await excelLiveSyncSnapshot(page)
  expect(initial).not.toBeNull()

  type AnimationSample = { t: number; anim: boolean; promoted: boolean; ctW: number; ovW: number }
  const traceDuring = async (selector: string) => {
    await page.evaluate((selector) => {
      // Start the same 240 ms trace at real input, after Playwright actionability waits.
      const target = window as unknown as { __animSamples: Promise<AnimationSample[]> }
      target.__animSamples = new Promise<AnimationSample[]>((done) => {
        const capture = (event: MouseEvent) => {
          if (!(event.target instanceof Element) || !event.target.closest(selector)) return
          document.removeEventListener('click', capture, true)
          const samples: AnimationSample[] = []
          const t0 = performance.now()
          const tick = () => {
            const center = document.querySelector<HTMLElement>('[data-panel="document-editor"]')
            const shell = document.querySelector<HTMLElement>('.excel-editor-shell')
            const canvas = document.querySelector<HTMLCanvasElement>('canvas.fortune-sheet-canvas')
            const ct = document.querySelector<HTMLElement>('.fortune-sheet-container')
            const ov = document.querySelector<HTMLElement>('.fortune-sheet-overlay')
            const csCenter = center ? getComputedStyle(center) : null
            const csShell = shell ? getComputedStyle(shell) : null
            const csCanvas = canvas ? getComputedStyle(canvas) : null
            samples.push({
              t: Math.round(performance.now() - t0),
              anim: center?.getAttribute('data-animating') === 'true',
              promoted: (csCenter?.transform !== 'none')
                || (csShell?.transform !== 'none')
                || (csCanvas?.transform !== 'none')
                || (csShell?.perspective !== 'none')
                || (csCanvas?.imageRendering === 'crisp-edges'),
              ctW: Math.round(ct?.clientWidth ?? 0),
              ovW: Math.round(ov?.clientWidth ?? 0),
            })
            if (performance.now() - t0 < 240) requestAnimationFrame(tick)
            else done(samples)
          }
          tick()
        }
        document.addEventListener('click', capture, true)
      })
    }, selector)
    await page.locator(selector).first().click()
    return page.evaluate(() => (window as unknown as { __animSamples: Promise<AnimationSample[]> }).__animSamples)
  }

  const collapseSamples = await traceDuring('[data-panel="agent-assistant"] [data-panel-content] button')
  expect(collapseSamples.some((s) => s.promoted)).toBe(false)
  expect(collapseSamples.some((s) => s.ovW > initial!.overlayWidth + 40 && Math.abs(s.ovW - s.ctW) <= 4)).toBe(true)
  const afterCollapse = await excelLiveSyncSnapshot(page)
  expect(Math.abs(afterCollapse!.overlayWidth - afterCollapse!.containerWidth)).toBeLessThanOrEqual(2)
  expect(Math.abs(afterCollapse!.canvasCssWidth - afterCollapse!.containerWidth)).toBeLessThanOrEqual(2)

  // Expand right Agent sidebar: zero GPU-layer promotion flash and live shrink sync.
  const expandSamples = await traceDuring('[data-panel="agent-assistant"] [data-panel-collapsed-rail] button')
  expect(expandSamples.some((s) => s.promoted)).toBe(false)
  expect(expandSamples.some((s) => s.ovW < afterCollapse!.overlayWidth - 40 && Math.abs(s.ovW - s.ctW) <= 4)).toBe(true)
  const afterExpand = await excelLiveSyncSnapshot(page)
  expect(Math.abs(afterExpand!.overlayWidth - afterExpand!.containerWidth)).toBeLessThanOrEqual(2)
  expect(Math.abs(afterExpand!.canvasCssWidth - afterExpand!.containerWidth)).toBeLessThanOrEqual(2)
  expect(errors).toEqual([])
})

test('Word toolbar link button preserves aria-label and never renders undefined text', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))

  await installDesktopMock(page, 'word')
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('.superdoc-toolbar').waitFor()
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  const linkBtn = page.locator('.superdoc-toolbar [data-item="btn-link"]')
  await expect(linkBtn).toBeVisible()

  const auditToolbarItems = async () => page.evaluate(() => {
    const items = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-toolbar .sd-toolbar-item'))
    const undefinedItems = items
      .map((el) => ({
        item: el.querySelector<HTMLElement>('[data-item]')?.getAttribute('data-item') ?? null,
        aria: el.getAttribute('aria-label'),
        text: (el.textContent ?? '').trim(),
      }))
      .filter((entry) => /undefined/i.test(entry.text) || (entry.aria !== null && /undefined/i.test(entry.aria)))
    const linkEl = document.querySelector<HTMLElement>('.superdoc-toolbar [data-item="btn-link"]')
      ?.closest<HTMLElement>('.sd-toolbar-item')
    return {
      totalItems: items.length,
      undefinedItems,
      linkAria: linkEl?.getAttribute('aria-label') ?? null,
      linkText: (linkEl?.textContent ?? '').trim(),
    }
  })

  const initialAudit = await auditToolbarItems()
  expect(initialAudit.totalItems).toBeGreaterThan(5)
  expect(initialAudit.undefinedItems).toEqual([])
  expect(initialAudit.linkAria).toBeTruthy()
  expect(initialAudit.linkText).not.toMatch(/undefined/i)

  // Click into the visible document line to trigger selection sync (handlers.link / onDeactivate).
  const firstLine = await page.evaluate(() => {
    const line = document.querySelector<HTMLElement>('.superdoc-line')
    if (!line) return null
    const rect = line.getBoundingClientRect()
    return { x: rect.left + Math.min(80, rect.width / 2), y: rect.top + rect.height / 2 }
  })
  expect(firstLine).not.toBeNull()
  if (firstLine) {
    await page.mouse.click(firstLine.x, firstLine.y)
  }

  // Open the link popover, insert a hyperlink, then move selection off and back onto it.
  await linkBtn.click()
  const linkInput = page.locator('.link-input-ctn input[name="link"]')
  await expect(linkInput).toBeVisible()
  const textInput = page.locator('.link-input-ctn input[name="text"]')
  if (await textInput.isVisible()) {
    await textInput.fill('Example Link')
  }
  await linkInput.fill('https://example.com')
  await page.locator('.link-input-ctn .sd-submit-btn').click()

  const afterLinkAudit = await auditToolbarItems()
  expect(afterLinkAudit.undefinedItems).toEqual([])
  expect(afterLinkAudit.linkAria).toBeTruthy()
  expect(afterLinkAudit.linkText).not.toMatch(/undefined/i)

  // Move cursor onto the hyperlink (ArrowLeft) and then off it to exercise both onActivate and onDeactivate.
  await page.keyboard.press('ArrowLeft')
  const onLinkAudit = await auditToolbarItems()
  expect(onLinkAudit.undefinedItems).toEqual([])
  expect(onLinkAudit.linkAria).toBeTruthy()
  expect(onLinkAudit.linkText).not.toMatch(/undefined/i)

  await page.keyboard.press('ArrowRight')
  await page.keyboard.type(' plain text')

  const afterDeactivateAudit = await auditToolbarItems()
  expect(afterDeactivateAudit.undefinedItems).toEqual([])
  expect(afterDeactivateAudit.linkAria).toBeTruthy()
  expect(afterDeactivateAudit.linkText).not.toMatch(/undefined/i)
  if (process.env.WAE_LINK_ARIA_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_LINK_ARIA_SCREENSHOT })
  }
  expect(errors).toEqual([])
})
