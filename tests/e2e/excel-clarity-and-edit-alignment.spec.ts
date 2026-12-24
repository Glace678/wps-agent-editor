import { expect, test, type Page } from './support/browser-acceptance'
import ExcelJS from 'exceljs'
import { e2eTestTimeout } from './support/timeouts'

async function buildClarityWorkbook(): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sheet1')
  ws.getColumn(1).width = 14
  ws.getColumn(2).width = 16
  ws.getColumn(3).width = 16
  ws.getColumn(4).width = 16

  // Row 1: default height, default alignment (Fortune centers vertically), Segoe UI 11pt
  ws.getCell('A1').value = 53
  ws.getCell('B1').value = 46
  ws.getCell('C1').value = '奖池奖金(元)'
  ws.getCell('D1').value = '314,954.14'

  // Row 2: tall row (36pt ≈ 48px) with middle / top / bottom / right alignments
  ws.getRow(2).height = 36
  ws.getCell('A2').value = 53
  ws.getCell('A2').font = { name: 'Segoe UI', size: 11 }
  ws.getCell('A2').alignment = { vertical: 'middle', horizontal: 'left' }
  ws.getCell('B2').value = 'TopText'
  ws.getCell('B2').font = { name: 'Segoe UI', size: 11 }
  ws.getCell('B2').alignment = { vertical: 'top', horizontal: 'left' }
  ws.getCell('C2').value = 'BottomText'
  ws.getCell('C2').font = { name: 'Segoe UI', size: 11 }
  ws.getCell('C2').alignment = { vertical: 'bottom', horizontal: 'center' }
  ws.getCell('D2').value = 825893
  ws.getCell('D2').font = { name: 'Segoe UI', size: 11 }
  ws.getCell('D2').alignment = { vertical: 'middle', horizontal: 'right' }

  // Row 3: custom font + size + bold
  ws.getRow(3).height = 28
  ws.getCell('A3').value = 243000
  ws.getCell('A3').font = { name: 'Consolas', size: 13, bold: true }
  ws.getCell('B3').value = '二等奖'
  ws.getCell('B3').font = { name: 'Microsoft YaHei', size: 11 }

  return new Uint8Array(await wb.xlsx.writeBuffer())
}

async function installExcelDesktopMock(page: Page, theme: 'dark' | 'light'): Promise<void> {
  const bytes = await buildClarityWorkbook()
  await page.addInitScript(({ bytes, theme }) => {
    localStorage.setItem('app-theme', theme)
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    const path = '/mock/clarity-test.xlsx'
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path, grantId: 'clarity-grant' }],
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
          extension: 'xlsx',
        }
      }
      if (command === 'documents_prepare_spreadsheet') return Uint8Array.from(bytes)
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
  }, { bytes: Array.from(bytes), theme })
}

async function measureGlyphBoxFromPng(
  page: Page,
  pngBytes: Buffer,
  darkMode: boolean,
  inset = 4,
): Promise<{
  topY: number
  bottomY: number
  centerY: number
  leftX: number
  rightX: number
  maxRB: number
  nonGrayCount: number
}> {
  const b64 = pngBytes.toString('base64')
  return page.evaluate(async ({ b64, darkMode, inset }) => {
    const img = new Image()
    img.src = `data:image/png;base64,${b64}`
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(img, 0, 0)
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    let minY = height
    let maxY = -1
    let minX = width
    let maxX = -1
    let maxRB = 0
    let nonGrayCount = 0
    // Sample background near right-top inside inset (empty cell space) or corner
    const bgIdx = (Math.min(height - 1, inset + 1) * width + Math.max(inset, width - inset - 2)) * 4
    const bgR = data[bgIdx]
    const bgG = data[bgIdx + 1]
    const bgB = data[bgIdx + 2]
    for (let y = inset; y < height - inset; y += 1) {
      for (let x = inset; x < width - inset; x += 1) {
        const i = (y * width + x) * 4
        const r = data[i]
        const g = data[i + 1]
        const b = data[i + 2]
        const lum = (r + g + b) / 3
        const bgLum = (bgR + bgG + bgB) / 3
        const contrast = darkMode ? lum - bgLum : bgLum - lum
        if (contrast > 55) {
          if (y < minY) minY = y
          if (y > maxY) maxY = y
          if (x < minX) minX = x
          if (x > maxX) maxX = x
        }
        if (contrast > 25 && contrast < 210) {
          const rb = Math.abs(r - b)
          if (rb > maxRB) maxRB = rb
          if (rb > 5) nonGrayCount += 1
        }
      }
    }
    return {
      topY: minY,
      bottomY: maxY,
      centerY: (minY + maxY) / 2,
      leftX: minX,
      rightX: maxX,
      maxRB,
      nonGrayCount,
    }
  }, { b64, darkMode, inset })
}

async function waitForWorksheetCanvas(page: Page) {
  await page.waitForSelector('.excel-editor-shell canvas.fortune-sheet-canvas', {
    timeout: 30_000,
  })
  await page.waitForTimeout(600)
}

test.describe('Excel worksheet clarity & in-place cell editor alignment', () => {
  for (const dpr of [1, 1.25, 1.5]) {
    test.describe('DPR ' + dpr, () => {
      test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: dpr })
      test(`dark mode DPR=${dpr}: opaque ClearType canvas, pixel snapping, and zero-shift cell editing`, async ({ page }) => {
        test.setTimeout(e2eTestTimeout(60_000))
        await installExcelDesktopMock(page, 'dark')
        await page.goto('/')
        await waitForWorksheetCanvas(page)

        const canvasInfo = await page.evaluate(() => {
          const canvas = document.querySelector<HTMLCanvasElement>('.excel-editor-shell canvas.fortune-sheet-canvas')
          if (!canvas) return null
          const ctx = canvas.getContext('2d')
          const rect = canvas.getBoundingClientRect()
          const dprNow = window.devicePixelRatio || 1
          return {
            alpha: ctx?.getContextAttributes?.()?.alpha ?? null,
            width: canvas.width,
            height: canvas.height,
            rectLeftDev: rect.left * dprNow,
            rectTopDev: rect.top * dprNow,
            rectWidthDev: rect.width * dprNow,
            rectHeightDev: rect.height * dprNow,
            darkClass: document.documentElement.classList.contains('dark'),
          }
        })

        expect(canvasInfo).not.toBeNull()
        expect(canvasInfo!.darkClass).toBe(true)
        expect(canvasInfo!.alpha).toBe(false)
        expect(Math.abs(canvasInfo!.rectWidthDev - canvasInfo!.width)).toBeLessThan(0.25)
        expect(Math.abs(canvasInfo!.rectHeightDev - canvasInfo!.height)).toBeLessThan(0.25)
        expect(Math.abs(canvasInfo!.rectLeftDev - Math.round(canvasInfo!.rectLeftDev))).toBeLessThan(0.1)
        expect(Math.abs(canvasInfo!.rectTopDev - Math.round(canvasInfo!.rectTopDev))).toBeLessThan(0.1)

        // Check ClearType subpixel rendering directly on an unselected dark-mode cell (B1 = "46")
        const cellArea = await page.locator('.excel-editor-shell .fortune-cell-area').boundingBox()
        expect(cellArea).not.toBeNull()
        const b1Clip = { x: cellArea!.x + 110, y: cellArea!.y + 1, width: 85, height: 20 }
        const b1Png = await page.screenshot({ clip: b1Clip })
        const b1Metrics = await measureGlyphBoxFromPng(page, b1Png, true, 1)
        expect(b1Metrics.bottomY).toBeGreaterThan(b1Metrics.topY)
        if (process.platform === 'win32') {
          expect(b1Metrics.maxRB).toBeGreaterThan(40)
          expect(b1Metrics.nonGrayCount).toBeGreaterThan(10)
        }

        // Verify in-place editing (zero upward lift) on A1 (default row) and A2/B2/C2/D2 (tall row)
        const cellTargets = [
          { name: 'A1-default-middle', clickX: 35, clickY: 10 },
          { name: 'A2-tall-middle', clickX: 35, clickY: 42 },
          { name: 'B2-tall-top', clickX: 145, clickY: 42 },
          { name: 'C2-tall-bottom-center', clickX: 265, clickY: 42 },
          { name: 'D2-tall-middle-right', clickX: 385, clickY: 42 },
        ]

        for (const target of cellTargets) {
          await page.mouse.click(cellArea!.x + target.clickX, cellArea!.y + target.clickY)
          await page.waitForTimeout(150)
          const selBox = await page.locator('.excel-editor-shell #luckysheet-cell-selected').first().boundingBox()
          expect(selBox).not.toBeNull()
          const clip = {
            x: Math.floor(selBox!.x),
            y: Math.floor(selBox!.y),
            width: Math.ceil(selBox!.width),
            height: Math.ceil(selBox!.height),
          }
          const beforePng = await page.screenshot({ clip })
          const beforeMetrics = await measureGlyphBoxFromPng(page, beforePng, true, Math.ceil(3 * dpr))

          await page.mouse.dblclick(cellArea!.x + target.clickX, cellArea!.y + target.clickY)
          await page.waitForTimeout(180)
          const editorStyle = await page.evaluate(() => {
            const inner = document.querySelector<HTMLElement>('.excel-editor-shell .luckysheet-input-box-inner')
            const cs = inner ? getComputedStyle(inner) : null
            return cs ? { display: cs.display, alignItems: cs.alignItems, fontFamily: cs.fontFamily, fontSize: cs.fontSize } : null
          })
          expect(editorStyle?.display).toBe('flex')
          expect(editorStyle?.fontFamily.toLowerCase()).toContain('segoe ui')

          const afterPng = await page.screenshot({ clip })
          const afterMetrics = await measureGlyphBoxFromPng(page, afterPng, true, Math.ceil(3 * dpr))

          expect(
            Math.abs(afterMetrics.topY - beforeMetrics.topY),
            `${target.name} (DPR=${dpr}) topY shifted: before=${beforeMetrics.topY} after=${afterMetrics.topY}`,
          ).toBeLessThanOrEqual(Math.ceil(1.5 * dpr))
          expect(
            Math.abs(afterMetrics.centerY - beforeMetrics.centerY),
            `${target.name} (DPR=${dpr}) centerY shifted: before=${beforeMetrics.centerY} after=${afterMetrics.centerY}`,
          ).toBeLessThanOrEqual(Math.ceil(2.5 * dpr))
          expect(
            Math.abs(afterMetrics.leftX - beforeMetrics.leftX),
            `${target.name} (DPR=${dpr}) leftX shifted: before=${beforeMetrics.leftX} after=${afterMetrics.leftX}`,
          ).toBeLessThanOrEqual(Math.ceil(2 * dpr))

          await page.keyboard.press('Escape')
          await page.waitForTimeout(100)
        }
      })
    })
  }

  test.describe('light display', () => {
    test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })
    test('light mode DPR=1: opaque ClearType canvas keeps white gutters and matches custom font in editor', async ({ page }) => {
      test.setTimeout(e2eTestTimeout(60_000))
      await installExcelDesktopMock(page, 'light')
      await page.goto('/')
      await waitForWorksheetCanvas(page)

      const lightCheck = await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('.excel-editor-shell canvas.fortune-sheet-canvas')
        if (!canvas) return null
        const ctx = canvas.getContext('2d')!
        // Sample empty cell area near bottom-right of canvas (must be white, not black!)
        const sample = ctx.getImageData(
          Math.max(0, canvas.width - 40),
          Math.max(0, canvas.height - 40),
          1,
          1,
        ).data
        return {
          alpha: ctx.getContextAttributes?.()?.alpha ?? null,
          darkClass: document.documentElement.classList.contains('dark'),
          gutterRgb: [sample[0], sample[1], sample[2]],
        }
      })
      expect(lightCheck).not.toBeNull()
      expect(lightCheck!.darkClass).toBe(false)
      expect(lightCheck!.alpha).toBe(false)
      expect(lightCheck!.gutterRgb[0]).toBeGreaterThan(240)
      expect(lightCheck!.gutterRgb[1]).toBeGreaterThan(240)
      expect(lightCheck!.gutterRgb[2]).toBeGreaterThan(240)

      // Verify A3 (Consolas 13pt bold) keeps Consolas font and stays in-place on double-click
      const cellArea = await page.locator('.excel-editor-shell .fortune-cell-area').boundingBox()
      expect(cellArea).not.toBeNull()
      await page.mouse.click(cellArea!.x + 35, cellArea!.y + 84)
      await page.waitForTimeout(150)
      const selBox = await page.locator('.excel-editor-shell #luckysheet-cell-selected').first().boundingBox()
      expect(selBox).not.toBeNull()
      const clip = {
        x: Math.floor(selBox!.x),
        y: Math.floor(selBox!.y),
        width: Math.ceil(selBox!.width),
        height: Math.ceil(selBox!.height),
      }
      const beforeMetrics = await measureGlyphBoxFromPng(page, await page.screenshot({ clip }), false, 3)

      await page.mouse.dblclick(cellArea!.x + 35, cellArea!.y + 84)
      await page.waitForTimeout(180)
      const editorStyle = await page.evaluate(() => {
        const inner = document.querySelector<HTMLElement>('.excel-editor-shell .luckysheet-input-box-inner')
        const cs = inner ? getComputedStyle(inner) : null
        return cs ? { fontFamily: cs.fontFamily, fontWeight: cs.fontWeight } : null
      })
      expect(editorStyle?.fontFamily.toLowerCase()).toContain('consolas')
      expect(Number(editorStyle?.fontWeight)).toBeGreaterThanOrEqual(700)

      const afterMetrics = await measureGlyphBoxFromPng(page, await page.screenshot({ clip }), false, 3)
      expect(Math.abs(afterMetrics.topY - beforeMetrics.topY)).toBeLessThanOrEqual(2)
      expect(Math.abs(afterMetrics.centerY - beforeMetrics.centerY)).toBeLessThanOrEqual(2)
    })
  })
})
