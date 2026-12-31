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

  test.describe('lifecycle teardown and dark-mode scroll', () => {
    test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })
    test('dark mode mount/scroll/unmount cleans up resize observers, pointermove, per-cell context mutations, and popup listeners', async ({ page }) => {
      test.setTimeout(e2eTestTimeout(60_000))
      const bytes = await buildClarityWorkbook()

      await page.addInitScript(({ bytes }) => {
        localStorage.setItem('app-theme', 'dark')

        // Instrument window resize / pointermove listeners and ResizeObserver targets.
        type ListenerEntry = { listener: EventListenerOrEventListenerObject; capture: boolean }
        const activeWindowListeners: Record<string, ListenerEntry[]> = {
          resize: [],
          pointermove: [],
        }
        const getCapture = (options?: boolean | AddEventListenerOptions) => (
          typeof options === 'boolean' ? options : Boolean(options?.capture)
        )
        const origAdd = window.addEventListener.bind(window)
        const origRemove = window.removeEventListener.bind(window)
        window.addEventListener = function (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
          if (listener && (type === 'resize' || type === 'pointermove')) {
            const capture = getCapture(options)
            const list = activeWindowListeners[type]
            if (!list.some((item) => item.listener === listener && item.capture === capture)) {
              list.push({ listener, capture })
            }
          }
          return origAdd(type, listener as EventListenerOrEventListenerObject, options)
        } as typeof window.addEventListener
        window.removeEventListener = function (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
          if (listener && (type === 'resize' || type === 'pointermove')) {
            const capture = getCapture(options)
            const list = activeWindowListeners[type]
            const idx = list.findIndex((item) => item.listener === listener && item.capture === capture)
            if (idx >= 0) list.splice(idx, 1)
          }
          return origRemove(type, listener as EventListenerOrEventListenerObject, options)
        } as typeof window.removeEventListener

        const observedTargetsByObserver = new Map<ResizeObserver, Set<Element>>()
        const origObserve = ResizeObserver.prototype.observe
        const origUnobserve = ResizeObserver.prototype.unobserve
        const origDisconnect = ResizeObserver.prototype.disconnect
        ResizeObserver.prototype.observe = function (target: Element, options?: ResizeObserverOptions) {
          let set = observedTargetsByObserver.get(this)
          if (!set) {
            set = new Set<Element>()
            observedTargetsByObserver.set(this, set)
          }
          set.add(target)
          return origObserve.call(this, target, options)
        }
        ResizeObserver.prototype.unobserve = function (target: Element) {
          observedTargetsByObserver.get(this)?.delete(target)
          return origUnobserve.call(this, target)
        }
        ResizeObserver.prototype.disconnect = function () {
          observedTargetsByObserver.get(this)?.clear()
          observedTargetsByObserver.delete(this)
          return origDisconnect.call(this)
        }

        const excelProbe = {
          getWindowListenerCount(type: 'resize' | 'pointermove') {
            return activeWindowListeners[type].length
          },
          getObservedExcelTargetCount() {
            let count = 0
            for (const set of observedTargetsByObserver.values()) {
              for (const el of set) {
                if (
                  el.classList?.contains('excel-editor-shell')
                  || el.classList?.contains('fortune-sheet-container')
                  || el.classList?.contains('fortune-cell-area')
                  || el.closest?.('.excel-editor-shell') !== null
                ) {
                  count += 1
                }
              }
            }
            return count
          },
          getDetachedObservedTargetCount() {
            let count = 0
            for (const set of observedTargetsByObserver.values()) {
              for (const el of set) {
                if (!el.isConnected) count += 1
              }
            }
            return count
          },
        }
        Object.assign(window, { __EXCEL_LIFECYCLE_PROBE__: excelProbe })

        const callbacks = new Map<number, (payload: unknown) => void>()
        let callbackId = 0
        const path1 = '/mock/clarity-tab-1.xlsx'
        const path2 = '/mock/clarity-tab-2.xlsx'
        const invoke = async (command: string): Promise<unknown> => {
          if (command === 'plugin:event|listen') return 1
          if (command === 'plugin:event|unlisten') return null
          if (command === 'files_session_load') {
            return {
              mainDirectory: null,
              currentDirectory: null,
              recentDirectories: [],
              openFiles: [
                { path: path1, grantId: 'clarity-grant-1' },
                { path: path2, grantId: 'clarity-grant-2' },
              ],
              activeFile: path1,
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
      }, { bytes: Array.from(bytes) })

      await page.goto('/')
      await waitForWorksheetCanvas(page)

      // 1. At rest with no border submenu open, no window pointermove listener should be attached.
      const initialProbe = await page.evaluate(() => {
        const probe = (window as unknown as {
          __EXCEL_LIFECYCLE_PROBE__: {
            getWindowListenerCount: (type: 'resize' | 'pointermove') => number
            getObservedExcelTargetCount: () => number
            getDetachedObservedTargetCount: () => number
          }
        }).__EXCEL_LIFECYCLE_PROBE__
        return {
          resizeListeners: probe.getWindowListenerCount('resize'),
          pointerMoveListeners: probe.getWindowListenerCount('pointermove'),
          observedExcelTargets: probe.getObservedExcelTargetCount(),
        }
      })
      expect(initialProbe.pointerMoveListeners).toBe(0)
      expect(initialProbe.observedExcelTargets).toBeGreaterThan(0)

      // 2. Dark-mode scroll: verify no per-cell own-property fillRect/fillText thrashing
      //    and dark-mode surface legibility stays intact.
      const cellArea = await page.locator('.excel-editor-shell .fortune-cell-area').boundingBox()
      expect(cellArea).not.toBeNull()

      await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('.excel-editor-shell canvas.fortune-sheet-canvas')
        if (!canvas) throw new Error('missing worksheet canvas')
        const ctx = canvas.getContext('2d')!
        let fillRectAssignments = 0
        let fillTextAssignments = 0
        let fillRectCalls = 0
        const protoFillRect = CanvasRenderingContext2D.prototype.fillRect
        const protoFillText = CanvasRenderingContext2D.prototype.fillText
        let currentFillRect: CanvasRenderingContext2D['fillRect'] | undefined
        let currentFillText: CanvasRenderingContext2D['fillText'] | undefined

        Object.defineProperty(ctx, 'fillRect', {
          configurable: true,
          get() {
            const fn = currentFillRect ?? protoFillRect
            return function (this: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
              fillRectCalls += 1
              return fn.call(this, x, y, w, h)
            }
          },
          set(val: CanvasRenderingContext2D['fillRect']) {
            fillRectAssignments += 1
            currentFillRect = val
          },
        })
        Object.defineProperty(ctx, 'fillText', {
          configurable: true,
          get() {
            return currentFillText ?? protoFillText
          },
          set(val: CanvasRenderingContext2D['fillText']) {
            fillTextAssignments += 1
            currentFillText = val
          },
        })
        Object.assign(window, {
          __DARK_SCROLL_METRICS__: () => ({
            fillRectAssignments,
            fillTextAssignments,
            fillRectCalls,
          }),
        })
      })

      await page.mouse.move(cellArea!.x + 200, cellArea!.y + 120)
      for (let i = 0; i < 4; i += 1) {
        await page.mouse.wheel(0, 120)
        await page.waitForTimeout(80)
      }
      await page.waitForTimeout(200)

      const scrollMetrics = await page.evaluate(() => {
        const getMetrics = (window as unknown as {
          __DARK_SCROLL_METRICS__: () => {
            fillRectAssignments: number
            fillTextAssignments: number
            fillRectCalls: number
          }
        }).__DARK_SCROLL_METRICS__
        const canvas = document.querySelector<HTMLCanvasElement>('.excel-editor-shell canvas.fortune-sheet-canvas')!
        const ctx = canvas.getContext('2d')!
        const sample = ctx.getImageData(Math.max(0, canvas.width - 40), Math.max(0, canvas.height - 40), 1, 1).data
        return {
          ...getMetrics(),
          bgRgb: [sample[0], sample[1], sample[2]],
        }
      })
      // Dark worksheet surface stays opaque black.
      expect(scrollMetrics.bgRgb[0]).toBeLessThan(15)
      expect(scrollMetrics.bgRgb[1]).toBeLessThan(15)
      expect(scrollMetrics.bgRgb[2]).toBeLessThan(15)
      // Frame-level wrapping assigns fillRect/fillText at most a few times per draw pass,
      // never once per cell (which would be > 100 assignments on scroll).
      expect(scrollMetrics.fillRectCalls).toBeGreaterThan(20)
      expect(scrollMetrics.fillRectAssignments).toBeLessThan(scrollMetrics.fillRectCalls / 4)
      expect(scrollMetrics.fillTextAssignments).toBeLessThan(scrollMetrics.fillRectCalls / 4)

      // 3. Open font-size popup and verify it decorates with excelPickerSearchReady and option.onclick,
      //    then switch to tab 2 and close both Excel tabs to verify full teardown.
      const fontSizeArrow = page.locator('.excel-editor-shell .fortune-toobar-combo-container').filter({
        has: page.locator('.fortune-toolbar-combo-text', { hasText: /^\d+$/ }),
      }).first().locator('.fortune-toolbar-combo-arrow')
      if (await fontSizeArrow.count() > 0) {
        await fontSizeArrow.click()
        await page.waitForTimeout(150)
        const popupState = await page.evaluate(() => {
          const popup = document.querySelector<HTMLElement>('.excel-editor-shell .fortune-toolbar-combo-popup[data-excel-picker-kind="font-size"]')
          if (!popup) return null
          const option = popup.querySelector<HTMLElement>('.fortune-toolbar-select-option')
          // Keep a reference on window to verify cleanup clears option.onclick & dataset on unmount.
          Object.assign(window, { __TEST_FONT_SIZE_POPUP__: popup, __TEST_FONT_SIZE_OPTION__: option })
          return {
            ready: popup.dataset.excelPickerSearchReady,
            hasOnClick: typeof option?.onclick === 'function',
          }
        })
        expect(popupState?.ready).toBe('true')
        expect(popupState?.hasOnClick).toBe(true)
      }

      // Close first Excel tab -> second Excel tab mounts.
      const tabs = page.locator('[data-testid="shell-document-tab-bar"] [role="tab"]')
      expect(await tabs.count()).toBe(2)
      await tabs.first().locator('button').click()
      await waitForWorksheetCanvas(page)

      // Close remaining Excel tab -> ExcelEditor unmounts completely.
      await tabs.first().locator('button').click()
      await expect(page.locator('.excel-editor-shell')).toHaveCount(0, { timeout: 10_000 })
      await page.waitForTimeout(200)

      const teardownProbe = await page.evaluate(() => {
        const probe = (window as unknown as {
          __EXCEL_LIFECYCLE_PROBE__: {
            getWindowListenerCount: (type: 'resize' | 'pointermove') => number
            getObservedExcelTargetCount: () => number
            getDetachedObservedTargetCount: () => number
          }
        }).__EXCEL_LIFECYCLE_PROBE__
        const popup = (window as unknown as { __TEST_FONT_SIZE_POPUP__?: HTMLElement }).__TEST_FONT_SIZE_POPUP__
        const option = (window as unknown as { __TEST_FONT_SIZE_OPTION__?: HTMLElement | null }).__TEST_FONT_SIZE_OPTION__
        return {
          resizeListeners: probe.getWindowListenerCount('resize'),
          pointerMoveListeners: probe.getWindowListenerCount('pointermove'),
          observedExcelTargets: probe.getObservedExcelTargetCount(),
          detachedObservedTargets: probe.getDetachedObservedTargetCount(),
          popupSearchReady: popup?.dataset.excelPickerSearchReady ?? null,
          optionOnClick: option?.onclick ?? null,
        }
      })

      expect(teardownProbe.observedExcelTargets).toBe(0)
      expect(teardownProbe.detachedObservedTargets).toBe(0)
      expect(teardownProbe.pointerMoveListeners).toBe(0)
      expect(teardownProbe.resizeListeners).toBeLessThan(initialProbe.resizeListeners)
      expect(teardownProbe.popupSearchReady).toBeNull()
      expect(teardownProbe.optionOnClick).toBeNull()
    })
  })

  test.describe('dynamic DPR transition via CDP', () => {
    test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })
    test('CDP Emulation.setDeviceMetricsOverride 1.5x and 2x resizes canvas backing store to 1200/1600 with zero window.resize dispatches', async ({ page }) => {
      test.setTimeout(e2eTestTimeout(60_000))
      await installExcelDesktopMock(page, 'dark')
      await page.goto('/')
      await waitForWorksheetCanvas(page)

      // Fix the worksheet shell width to 800px so placeholder.clientWidth === 800
      // and canvas backing store width is deterministically 800 * DPR (1200 at 1.5x, 1600 at 2x).
      await page.evaluate(() => {
        const shell = document.querySelector<HTMLElement>('.excel-editor-shell')
        if (!shell) {
          throw new Error('missing .excel-editor-shell')
        }
        shell.style.width = '800px'
        shell.style.flex = '0 0 800px'
        shell.style.maxWidth = '800px'
      })
      await page.waitForFunction(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('.excel-editor-shell canvas.fortune-sheet-canvas')
        return Boolean(canvas && canvas.width === 800)
      }, undefined, { timeout: 10_000 })

      // Start counting window.resize events AFTER initial 800px layout settles.
      await page.evaluate(() => {
        let count = 0
        window.addEventListener('resize', () => {
          count += 1
        })
        Object.assign(window, {
          __EXCEL_DPR_RESIZE_COUNT__: () => count,
        })
      })

      const cellArea = await page.locator('.excel-editor-shell .fortune-cell-area').boundingBox()
      expect(cellArea).not.toBeNull()

      const cdp = await page.context().newCDPSession(page)

      // Transition 1x -> 1.5x without changing viewport dimensions.
      // Pure cell clicks intentionally skip redundant canvas draws, so wheel-scroll
      // triggers a real Fortune canvas draw, exercising scheduleCanvasDprResync ->
      // controlled syncExcelDpr -> Sheet DPR prop useEffect -> syncViewport(false) with zero window.resize.
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1.5,
        mobile: false,
      })
      await page.mouse.move(cellArea!.x + 40, cellArea!.y + 40)
      await page.mouse.wheel(0, 120)
      await expect.poll(async () => {
        return page.evaluate(() => {
          const canvas = document.querySelector<HTMLCanvasElement>('.excel-editor-shell canvas.fortune-sheet-canvas')
          const placeholder = document.querySelector<HTMLElement>('.excel-editor-shell .fortune-sheet-canvas-placeholder')
          const getResizeCount = (window as unknown as { __EXCEL_DPR_RESIZE_COUNT__: () => number }).__EXCEL_DPR_RESIZE_COUNT__
          return {
            dpr: window.devicePixelRatio,
            canvasWidth: canvas?.width ?? 0,
            placeholderWidth: placeholder?.clientWidth ?? 0,
            cssWidth: canvas ? Number.parseFloat(canvas.style.width) : 0,
            resizeCount: getResizeCount(),
          }
        })
      }, { timeout: 10_000 }).toMatchObject({
        dpr: 1.5,
        canvasWidth: 1200,
        resizeCount: 0,
      })

      const stateAt15 = await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('.excel-editor-shell canvas.fortune-sheet-canvas')
        const getResizeCount = (window as unknown as { __EXCEL_DPR_RESIZE_COUNT__: () => number }).__EXCEL_DPR_RESIZE_COUNT__
        return {
          dpr: window.devicePixelRatio,
          canvasWidth: canvas?.width ?? 0,
          cssWidth: canvas ? Number.parseFloat(canvas.style.width) : 0,
          resizeCount: getResizeCount(),
        }
      })
      expect(stateAt15.dpr).toBe(1.5)
      expect(stateAt15.canvasWidth).toBe(1200)
      expect(Math.abs(stateAt15.canvasWidth / stateAt15.cssWidth - 1.5)).toBeLessThan(0.05)
      expect(stateAt15.resizeCount).toBe(0)

      // Transition 1.5x -> 2x without changing viewport dimensions.
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 800,
        deviceScaleFactor: 2,
        mobile: false,
      })
      await page.mouse.move(cellArea!.x + 140, cellArea!.y + 40)
      await page.mouse.wheel(0, -120)
      await expect.poll(async () => {
        return page.evaluate(() => {
          const canvas = document.querySelector<HTMLCanvasElement>('.excel-editor-shell canvas.fortune-sheet-canvas')
          const getResizeCount = (window as unknown as { __EXCEL_DPR_RESIZE_COUNT__: () => number }).__EXCEL_DPR_RESIZE_COUNT__
          return {
            dpr: window.devicePixelRatio,
            canvasWidth: canvas?.width ?? 0,
            resizeCount: getResizeCount(),
          }
        })
      }, { timeout: 10_000 }).toMatchObject({
        dpr: 2,
        canvasWidth: 1600,
        resizeCount: 0,
      })

      // Wait a couple of frames to confirm no delayed resize storm fires.
      await page.waitForTimeout(200)

      const stateAt2 = await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('.excel-editor-shell canvas.fortune-sheet-canvas')
        const getResizeCount = (window as unknown as { __EXCEL_DPR_RESIZE_COUNT__: () => number }).__EXCEL_DPR_RESIZE_COUNT__
        return {
          dpr: window.devicePixelRatio,
          canvasWidth: canvas?.width ?? 0,
          cssWidth: canvas ? Number.parseFloat(canvas.style.width) : 0,
          resizeCount: getResizeCount(),
        }
      })
      expect(stateAt2.dpr).toBe(2)
      expect(stateAt2.canvasWidth).toBe(1600)
      expect(Math.abs(stateAt2.canvasWidth / stateAt2.cssWidth - 2)).toBeLessThan(0.05)
      expect(stateAt2.resizeCount).toBe(0)

      if (process.env.WAE_DPR_SCREENSHOT_PATH) {
        await page.screenshot({ path: process.env.WAE_DPR_SCREENSHOT_PATH })
      }
      await cdp.detach()
    })

    test('pure selection clicks and non-scrolling drag avoid redundant canvas redraws and paste listener churn while updating status bar stats', async ({ page }) => {
      test.setTimeout(e2eTestTimeout(60_000))
      await page.addInitScript(() => {
        const state = {
          armed: false,
          strokeCalls: 0,
          fillTextCalls: 0,
          pasteAdds: 0,
          pasteRemoves: 0,
        }
        const origStroke = CanvasRenderingContext2D.prototype.stroke
        const origFillText = CanvasRenderingContext2D.prototype.fillText
        CanvasRenderingContext2D.prototype.stroke = function (this: CanvasRenderingContext2D, path?: Path2D) {
          if (state.armed && this.canvas?.classList.contains('fortune-sheet-canvas')) {
            state.strokeCalls += 1
          }
          if (path !== undefined) {
            return Reflect.apply(origStroke, this, [path])
          }
          return Reflect.apply(origStroke, this, [])
        }
        CanvasRenderingContext2D.prototype.fillText = function (...args: Parameters<CanvasRenderingContext2D['fillText']>) {
          if (state.armed && this.canvas?.classList.contains('fortune-sheet-canvas')) {
            state.fillTextCalls += 1
          }
          return origFillText.apply(this, args)
        }
        const origAdd = Document.prototype.addEventListener
        const origRemove = Document.prototype.removeEventListener
        Document.prototype.addEventListener = function (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) {
          if (state.armed && type === 'paste') {
            state.pasteAdds += 1
          }
          return origAdd.call(this, type, listener, options)
        }
        Document.prototype.removeEventListener = function (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) {
          if (state.armed && type === 'paste') {
            state.pasteRemoves += 1
          }
          return origRemove.call(this, type, listener, options)
        }
        Object.assign(window, {
          __EXCEL_SELECTION_PERF_STATE__: state,
        })
      })

      await installExcelDesktopMock(page, 'dark')
      await page.goto('/')
      await waitForWorksheetCanvas(page)
      // Wait for initial mount & settle to complete before arming counters.
      await page.waitForTimeout(450)
      await page.evaluate(() => {
        const state = (window as unknown as {
          __EXCEL_SELECTION_PERF_STATE__: {
            armed: boolean
            strokeCalls: number
            fillTextCalls: number
            pasteAdds: number
            pasteRemoves: number
          }
        }).__EXCEL_SELECTION_PERF_STATE__
        state.strokeCalls = 0
        state.fillTextCalls = 0
        state.pasteAdds = 0
        state.pasteRemoves = 0
        state.armed = true
      })

      const cellArea = await page.locator('.excel-editor-shell .fortune-cell-area').boundingBox()
      expect(cellArea).not.toBeNull()

      // 5 single-cell clicks across visible cells (no scroll, no edit)
      const clicks = [
        { x: 40, y: 12 },
        { x: 145, y: 12 },
        { x: 265, y: 12 },
        { x: 40, y: 42 },
        { x: 145, y: 42 },
      ]
      for (const pt of clicks) {
        await page.mouse.click(cellArea!.x + pt.x, cellArea!.y + pt.y)
      }

      // Non-scrolling drag across A1:B1 (A1=53, B1=46)
      await page.mouse.move(cellArea!.x + 40, cellArea!.y + 12)
      await page.mouse.down()
      await page.mouse.move(cellArea!.x + 145, cellArea!.y + 12, { steps: 6 })
      await page.mouse.up()

      // Wait past the 80ms calcSelectionInfo debounce so status bar stats settle
      await page.waitForTimeout(200)

      const afterSelection = await page.evaluate(() => {
        const state = (window as unknown as {
          __EXCEL_SELECTION_PERF_STATE__: {
            strokeCalls: number
            fillTextCalls: number
            pasteAdds: number
            pasteRemoves: number
          }
        }).__EXCEL_SELECTION_PERF_STATE__
        const calInfoText = document.querySelector('.excel-editor-shell .luckysheet-sheet-selection-calInfo')?.textContent ?? ''
        return {
          strokeCalls: state.strokeCalls,
          fillTextCalls: state.fillTextCalls,
          pasteAdds: state.pasteAdds,
          pasteRemoves: state.pasteRemoves,
          calInfoText,
        }
      })

      expect(afterSelection.strokeCalls).toBe(0)
      expect(afterSelection.fillTextCalls).toBe(0)
      expect(afterSelection.pasteAdds).toBe(0)
      expect(afterSelection.pasteRemoves).toBe(0)
      expect(afterSelection.calInfoText).toContain('2')
      expect(afterSelection.calInfoText).toContain('99')

      if (process.env.WAE_SELECTION_SCREENSHOT_PATH) {
        await page.screenshot({ path: process.env.WAE_SELECTION_SCREENSHOT_PATH })
      }

      // Verify a real pixel-affecting action (scroll) still redraws immediately
      await page.mouse.move(cellArea!.x + 40, cellArea!.y + 40)
      await page.mouse.wheel(0, 120)
      await expect.poll(async () => {
        return page.evaluate(() => {
          const state = (window as unknown as {
            __EXCEL_SELECTION_PERF_STATE__: { strokeCalls: number; fillTextCalls: number }
          }).__EXCEL_SELECTION_PERF_STATE__
          return state.strokeCalls + state.fillTextCalls
        })
      }, { timeout: 5_000 }).toBeGreaterThan(0)
    })
  })
})
