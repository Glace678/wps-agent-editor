import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

const MOCK_CODE_PATH = '/mock/zoom-test.ts'
const INITIAL_SOURCE = [
  'export function calculateZoomScore(values: number[]): number {',
  '  let total = 0',
  '  for (const item of values) {',
  '    total += item * 2',
  '  }',
  '  return total',
  '}',
  '',
  'export const SAMPLE_LABEL = "monaco-native-zoom-verification"',
  'export const SECOND_LINE = "accurate-caret-and-selection"',
  'export const THIRD_LINE = "breakpoint-gutter-hit-test"',
  'export const FOURTH_LINE = "save-and-reopen-consistency"',
  ...Array.from({ length: 40 }, (_, index) => `export const PADDING_${index + 1} = ${index + 1}`),
].join('\n')

async function installCodeDesktopMock(page: Page): Promise<void> {
  await page.addInitScript(({ filePath, initialSource }) => {
    const STORAGE_KEY = '__wae_mock_code_source__'
    if (sessionStorage.getItem(STORAGE_KEY) === null) {
      sessionStorage.setItem(STORAGE_KEY, initialSource)
    }
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    let saveCount = 0

    const getSource = () => sessionStorage.getItem(STORAGE_KEY) ?? initialSource
    const encodeUtf8 = (text: string) => new TextEncoder().encode(text)

    const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: filePath, grantId: 'code-zoom-grant' }],
          activeFile: filePath,
        }
      }
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (
        command === 'files_list'
        || command === 'files_search'
        || command === 'files_get_recent'
        || command === 'agents_list'
        || command === 'agents_conversations_list'
        || command === 'providers_list'
        || command === 'documents_list_fonts'
        || command === 'app_take_startup_files'
        || command === 'app_take_recovery_notices'
      ) {
        return []
      }
      if (command === 'providers_auth_status') return {}
      if (command === 'files_stat') {
        const bytes = encodeUtf8(getSource())
        return {
          exists: true,
          size: bytes.byteLength,
          modifiedAt: 1_788_825_600_000 + saveCount * 1000,
          createdAt: 1_788_825_600_000,
          extension: 'ts',
        }
      }
      if (command === 'documents_read_file') {
        return encodeUtf8(getSource())
      }
      if (command === 'documents_save_text') {
        const text = typeof args?.text === 'string' ? args.text : ''
        sessionStorage.setItem(STORAGE_KEY, text)
        saveCount += 1
        ;(window as unknown as { __waeSaveCount?: number }).__waeSaveCount = saveCount
        return { success: true }
      }
      if (command === 'agents_conversations_import_codex') {
        return {
          discovered: 0,
          imported: 0,
          updated: 0,
          skipped: 0,
          failed: 0,
          messages: 0,
          failures: [],
        }
      }
      return { success: true }
    }

    Object.assign(window, {
      __waeSaveCount: 0,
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
  }, { filePath: MOCK_CODE_PATH, initialSource: INITIAL_SOURCE })
}

async function waitForMonacoReady(page: Page): Promise<void> {
  await page.waitForSelector('[data-testid="monaco-editor-host"] .view-lines .view-line', {
    timeout: 30_000,
  })
  await expect(page.getByTestId('code-editor-zoom-status')).toBeVisible({ timeout: 15_000 })
}

async function dispatchCtrlWheel(page: Page, deltaY: number, deltaMode: number, repeat = 1): Promise<void> {
  await page.evaluate(({ deltaY, deltaMode, repeat }) => {
    const host = document.querySelector<HTMLElement>('[data-testid="monaco-editor-host"]')
    if (!host) throw new Error('monaco-editor-host not found')
    for (let i = 0; i < repeat; i += 1) {
      host.dispatchEvent(new WheelEvent('wheel', {
        deltaY,
        deltaMode,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }))
    }
  }, { deltaY, deltaMode, repeat })
}

async function readEditorZoomMetrics(page: Page) {
  return page.evaluate(() => {
    const host = document.querySelector<HTMLElement>('[data-testid="monaco-editor-host"]')
    const parent = host?.parentElement ?? null
    const viewLines = host?.querySelector<HTMLElement>('.view-lines') ?? null
    const firstLine = host?.querySelector<HTMLElement>('.view-lines .view-line') ?? null
    const hostStyle = host ? getComputedStyle(host) : null
    const linesStyle = viewLines ? getComputedStyle(viewLines) : null
    const hostRect = host?.getBoundingClientRect() ?? null
    const parentRect = parent?.getBoundingClientRect() ?? null
    const firstLineRect = firstLine?.getBoundingClientRect() ?? null
    return {
      hostTransform: hostStyle?.transform ?? null,
      hostInlineTransform: host?.style.transform ?? null,
      dataCodeZoom: host?.dataset.codeZoom ?? null,
      computedFontSizePx: linesStyle ? Number.parseFloat(linesStyle.fontSize) : null,
      firstLineHeightPx: firstLineRect ? Math.round(firstLineRect.height) : null,
      hostWidth: hostRect ? Math.round(hostRect.width) : null,
      parentWidth: parentRect ? Math.round(parentRect.width) : null,
      hostHeight: hostRect ? Math.round(hostRect.height) : null,
      parentHeight: parentRect ? Math.round(parentRect.height) : null,
    }
  })
}

async function getVisibleLineBox(page: Page, targetLineNumber: number) {
  const box = await page.evaluate((lineNumber) => {
    const host = document.querySelector<HTMLElement>('[data-testid="monaco-editor-host"]')
    if (!host) return null
    const lineNumbers = Array.from(host.querySelectorAll<HTMLElement>('.margin-view-overlays .line-numbers'))
    const targetNumEl = lineNumbers.find((el) => el.textContent?.trim() === String(lineNumber))
    if (!targetNumEl) return null
    const numRect = targetNumEl.getBoundingClientRect()
    const lineCenterY = numRect.top + numRect.height / 2

    const viewLines = Array.from(host.querySelectorAll<HTMLElement>('.view-lines .view-line'))
    const targetViewLine = viewLines.find((line) => {
      const rect = line.getBoundingClientRect()
      return lineCenterY >= rect.top - 1 && lineCenterY <= rect.bottom + 1
    })
    if (!targetViewLine) return null
    const textSpan = targetViewLine.querySelector<HTMLElement>('span > span') ?? targetViewLine
    const lineRect = targetViewLine.getBoundingClientRect()
    const textRect = textSpan.getBoundingClientRect()
    const marginEl = targetNumEl.closest<HTMLElement>('.margin-view-overlays > div') ?? targetNumEl
    const marginRect = marginEl.getBoundingClientRect()
    return {
      gutterX: marginRect.left + Math.min(10, Math.max(4, marginRect.width * 0.25)),
      gutterY: lineCenterY,
      textStartX: Math.max(lineRect.left + 8, textRect.left + 8),
      textEndX: Math.max(lineRect.left + 90, Math.min(lineRect.right - 8, textRect.left + 120)),
      textY: lineCenterY,
    }
  }, targetLineNumber)
  expect(box, `Expected visible line ${targetLineNumber} in Monaco`).not.toBeNull()
  return box!
}

async function verifyInteractiveHitTesting(page: Page, lineForCaret: number, lineForSelection: number, lineForBreakpoint: number) {
  // 1. Caret placement on exact target line
  const caretBox = await getVisibleLineBox(page, lineForCaret)
  await page.mouse.click(caretBox.textStartX, caretBox.textY)
  await expect(page.getByTestId('code-editor-root')).toContainText(new RegExp(`(?:Ln|行)\\s*${lineForCaret}\\b`))

  // 2. Drag selection across text on target line
  const selectBox = await getVisibleLineBox(page, lineForSelection)
  await page.mouse.move(selectBox.textStartX, selectBox.textY)
  await page.mouse.down()
  await page.mouse.move(selectBox.textEndX, selectBox.textY, { steps: 6 })
  await page.mouse.up()
  await expect.poll(async () => {
    return page.evaluate(() => {
      const selections = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="monaco-editor-host"] .selected-text'))
      return selections.reduce((sum, el) => sum + el.getBoundingClientRect().width, 0)
    })
  }, { timeout: 5_000 }).toBeGreaterThan(20)

  // 3. Breakpoint gutter click toggles breakpoint glyph on exact target line
  const bpBox = await getVisibleLineBox(page, lineForBreakpoint)
  const beforeCount = await page.locator('[data-testid="monaco-editor-host"] .officeagentic-debug-breakpoint-glyph').count()
  await page.mouse.click(bpBox.gutterX, bpBox.gutterY)
  await expect(page.locator('[data-testid="monaco-editor-host"] .officeagentic-debug-breakpoint-glyph')).toHaveCount(beforeCount + 1)
  const hasAlignedGlyph = await page.evaluate((targetY) => {
    const glyphs = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="monaco-editor-host"] .officeagentic-debug-breakpoint-glyph'))
    return glyphs.some((el) => {
      const rect = el.getBoundingClientRect()
      const centerY = rect.top + rect.height / 2
      return Math.abs(centerY - targetY) <= Math.max(4, rect.height / 2)
    })
  }, bpBox.gutterY)
  expect(hasAlignedGlyph).toBe(true)
}

test.describe('CodeEditor native Monaco zoom and normalized wheel deltas', () => {
  test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1.5 })

  test('renders unscaled native font sizing at 125% and 150% under DPR 1.5 with accurate hit-testing and save/reopen consistency', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(90_000))
    await installCodeDesktopMock(page)
    await page.goto('/')
    await waitForMonacoReady(page)

    // Baseline 100% check
    await expect(page.getByTestId('code-editor-zoom-status')).toHaveText('100%')
    const baseMetrics = await readEditorZoomMetrics(page)
    expect(baseMetrics.hostTransform).toBe('none')
    expect(baseMetrics.hostInlineTransform).toBe('')
    expect(baseMetrics.computedFontSizePx).toBe(14)
    expect(baseMetrics.firstLineHeightPx).toBe(22)
    expect(Math.abs((baseMetrics.hostWidth ?? 0) - (baseMetrics.parentWidth ?? 0))).toBeLessThanOrEqual(2)
    expect(Math.abs((baseMetrics.hostHeight ?? 0) - (baseMetrics.parentHeight ?? 0))).toBeLessThanOrEqual(2)

    // Step zoom using DOM_DELTA_LINE (deltaMode = 1) Ctrl+Wheel events to ~125% (14 -> 18 = 129%)
    await dispatchCtrlWheel(page, -3, 1, 4)
    await expect(page.getByTestId('code-editor-zoom-status')).toHaveText('129%')
    await expect.poll(async () => (await readEditorZoomMetrics(page)).computedFontSizePx).toBe(18)

    const zoom125Metrics = await readEditorZoomMetrics(page)
    expect(zoom125Metrics.hostTransform).toBe('none')
    expect(zoom125Metrics.hostInlineTransform).toBe('')
    expect(zoom125Metrics.firstLineHeightPx).toBe(28)
    expect(Math.abs((zoom125Metrics.hostWidth ?? 0) - (zoom125Metrics.parentWidth ?? 0))).toBeLessThanOrEqual(2)

    await verifyInteractiveHitTesting(page, 4, 9, 3)

    // Step zoom further via DOM_DELTA_LINE to 150% (18 -> 21 = 150%)
    await dispatchCtrlWheel(page, -3, 1, 3)
    await expect(page.getByTestId('code-editor-zoom-status')).toHaveText('150%')
    await expect.poll(async () => (await readEditorZoomMetrics(page)).computedFontSizePx).toBe(21)

    const zoom150Metrics = await readEditorZoomMetrics(page)
    expect(zoom150Metrics.hostTransform).toBe('none')
    expect(zoom150Metrics.hostInlineTransform).toBe('')
    expect(zoom150Metrics.firstLineHeightPx).toBe(33)
    expect(Math.abs((zoom150Metrics.hostWidth ?? 0) - (zoom150Metrics.parentWidth ?? 0))).toBeLessThanOrEqual(2)

    await verifyInteractiveHitTesting(page, 6, 10, 5)

    if (process.env.WAE_CAPTURE_ZOOM_SHOT) {
      await page.screenshot({ path: process.env.WAE_CAPTURE_ZOOM_SHOT })
    }

    // Verify direction reversal on DOM_DELTA_LINE wheel zooms back out immediately, then return to 150%
    await dispatchCtrlWheel(page, 3, 1, 1)
    await expect(page.getByTestId('code-editor-zoom-status')).toHaveText('143%')
    await expect.poll(async () => (await readEditorZoomMetrics(page)).computedFontSizePx).toBe(20)
    await dispatchCtrlWheel(page, -3, 1, 1)
    await expect(page.getByTestId('code-editor-zoom-status')).toHaveText('150%')
    await expect.poll(async () => (await readEditorZoomMetrics(page)).computedFontSizePx).toBe(21)

    // Save at 150% zoom and confirm status + Monaco fontSize remain consistent
    const line12Box = await getVisibleLineBox(page, 12)
    await page.mouse.click(line12Box.textStartX, line12Box.textY)
    await page.keyboard.press('End')
    await page.keyboard.type(' // saved')
    await page.keyboard.press('Control+s')
    await expect.poll(async () => page.evaluate(() => (window as unknown as { __waeSaveCount?: number }).__waeSaveCount ?? 0)).toBeGreaterThanOrEqual(1)
    await expect(page.getByTestId('code-editor-zoom-status')).toHaveText('150%')
    expect((await readEditorZoomMetrics(page)).computedFontSizePx).toBe(21)

    // Reopen file (full reload of session) and confirm status + Monaco fontSize stay consistent
    await page.reload()
    await waitForMonacoReady(page)
    const reopenedStatus = (await page.getByTestId('code-editor-zoom-status').textContent())?.trim() ?? ''
    const reopenedPercent = Number.parseInt(reopenedStatus.replace('%', ''), 10)
    const expectedReopenedFontSize = Math.round(14 * (reopenedPercent / 100))
    const reopenedMetrics = await readEditorZoomMetrics(page)
    expect(reopenedMetrics.hostTransform).toBe('none')
    expect(reopenedMetrics.computedFontSizePx).toBe(expectedReopenedFontSize)
    await expect(page.locator('[data-testid="monaco-editor-host"] .view-lines')).toContainText('// saved')
  })
})
