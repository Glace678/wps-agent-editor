import ExcelJS from 'exceljs'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

const MOCK_EXCEL_PATH = '/mock/centralized-zoom.xlsx'
const MOCK_CODE_PATH = '/mock/centralized-zoom.ts'
const INITIAL_CODE_SOURCE = [
  'export function computeTotal(values: number[]): number {',
  '  let sum = 0',
  '  for (const v of values) {',
  '    sum += v',
  '  }',
  '  return sum',
  '}',
  ...Array.from({ length: 80 }, (_, index) => `export const LINE_${index + 1} = ${index + 1}`),
].join('\n')

async function buildMinimalWorkbook(): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sheet1')
  ws.getCell('A1').value = 'Item'
  ws.getCell('B1').value = 42
  ws.getCell('A2').value = 'Total'
  ws.getCell('B2').value = 84
  return new Uint8Array(await wb.xlsx.writeBuffer())
}

async function installMultiTabDesktopMock(page: Page, activeFile: string): Promise<void> {
  const xlsxBytes = Array.from(await buildMinimalWorkbook())
  await page.addInitScript(
    ({ excelPath, codePath, activePath, rawXlsx, codeSource }) => {
      const callbacks = new Map<number, (payload: unknown) => void>()
      let callbackId = 0
      const encodeUtf8 = (text: string) => new TextEncoder().encode(text)

      const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
        if (command === 'plugin:event|listen') return 1
        if (command === 'plugin:event|unlisten') return null
        if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
        if (command === 'files_session_load') {
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [
              { path: excelPath, grantId: 'excel-grant' },
              { path: codePath, grantId: 'code-grant' },
            ],
            activeFile: activePath,
          }
        }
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
          const targetPath = typeof args?.path === 'string' ? args.path : activePath
          if (targetPath === excelPath) {
            return {
              exists: true,
              size: rawXlsx.length,
              modifiedAt: 1_788_825_600_000,
              createdAt: 1_788_825_600_000,
              extension: 'xlsx',
            }
          }
          const bytes = encodeUtf8(codeSource)
          return {
            exists: true,
            size: bytes.byteLength,
            modifiedAt: 1_788_825_600_000,
            createdAt: 1_788_825_600_000,
            extension: 'ts',
          }
        }
        if (command === 'documents_prepare_spreadsheet') return Uint8Array.from(rawXlsx)
        if (command === 'documents_read_file') return encodeUtf8(codeSource)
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
    },
    {
      excelPath: MOCK_EXCEL_PATH,
      codePath: MOCK_CODE_PATH,
      activePath: activeFile,
      rawXlsx: xlsxBytes,
      codeSource: INITIAL_CODE_SOURCE,
    },
  )
}

async function readExcelZoomPercent(page: Page): Promise<number> {
  const text = (await page.locator('.fortune-zoom-ratio-current').first().textContent()) ?? ''
  return Number.parseInt(text.replace(/[^0-9]/g, ''), 10)
}

async function readCodeZoomPercent(page: Page): Promise<number> {
  const text = (await page.getByTestId('code-editor-zoom-status').textContent()) ?? ''
  return Number.parseInt(text.replace(/[^0-9]/g, ''), 10)
}

test.describe('Centralized editor zoom shortcuts and CodeEditor context menu', () => {
  test.use({ viewport: { width: 1280, height: 800 } })

  test('supports unfocused zoom and custom zoom bindings in Excel and Code editors', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(90_000))
    await installMultiTabDesktopMock(page, MOCK_EXCEL_PATH)
    await page.goto('/')

    // 1. Excel loads at 100%
    await page.locator('.fortune-zoom-ratio-current').first().waitFor({ state: 'visible', timeout: 30_000 })
    await expect.poll(() => readExcelZoomPercent(page)).toBe(100)

    // Click the Excel tab in the tab bar so focus is outside the spreadsheet shell
    const excelTab = page.getByTestId('shell-document-tab-bar').getByRole('tab', { name: /centralized-zoom\.xlsx/i })
    await excelTab.click()
    await expect(excelTab).toBeFocused()

    // Default Ctrl+=, Ctrl+-, Ctrl+0 work even while focus is on the tab bar
    await page.keyboard.press('Control+=')
    await expect.poll(() => readExcelZoomPercent(page)).toBe(110)
    await page.keyboard.press('Control+-')
    await expect.poll(() => readExcelZoomPercent(page)).toBe(100)
    await page.keyboard.press('Control+=')
    await expect.poll(() => readExcelZoomPercent(page)).toBe(110)
    await page.keyboard.press('Control+0')
    await expect.poll(() => readExcelZoomPercent(page)).toBe(100)

    // 2. Switch to Code tab (focus remains on the tab bar outside [data-code-editor-root])
    const codeTab = page.getByTestId('shell-document-tab-bar').getByRole('tab', { name: /centralized-zoom\.ts/i })
    await codeTab.click()
    await page.waitForSelector('[data-testid="monaco-editor-host"] .view-lines .view-line', { timeout: 30_000 })
    await expect(page.getByTestId('code-editor-zoom-status')).toHaveText('100%')
    await codeTab.focus()
    await expect(codeTab).toBeFocused()

    // Default Ctrl+=, Ctrl+-, Ctrl+0 zoom CodeEditor while focus is on the tab bar
    await page.keyboard.press('Control+=')
    await expect.poll(() => readCodeZoomPercent(page)).toBeGreaterThan(100)
    await page.keyboard.press('Control+-')
    await expect.poll(() => readCodeZoomPercent(page)).toBe(100)
    await page.keyboard.press('Control+=')
    await expect.poll(() => readCodeZoomPercent(page)).toBeGreaterThan(100)
    await page.keyboard.press('Control+0')
    await expect.poll(() => readCodeZoomPercent(page)).toBe(100)

    // 3. Apply custom zoom overrides (same storage + event path as ShortcutSettingsPanel)
    await page.evaluate(() => {
      localStorage.setItem(
        'office-shortcut-overrides',
        JSON.stringify({
          'view.zoomIn': 'Ctrl+Alt+I',
          'view.zoomOut': 'Ctrl+Alt+O',
          'view.zoomReset': 'Ctrl+Alt+R',
        }),
      )
      window.dispatchEvent(new CustomEvent('office-shortcut-overrides-change'))
    })

    // Custom bindings work inside focused Monaco editor
    await page.locator('[data-testid="monaco-editor-host"] .view-lines .view-line').first().click()
    await page.keyboard.press('Control+Alt+i')
    await expect.poll(() => readCodeZoomPercent(page)).toBeGreaterThan(100)
    await page.keyboard.press('Control+Alt+r')
    await expect.poll(() => readCodeZoomPercent(page)).toBe(100)

    // Old Ctrl+- must not zoom out after rebinding view.zoomOut
    await page.keyboard.press('Control+-')
    await page.waitForTimeout(150)
    expect(await readCodeZoomPercent(page)).toBe(100)

    // Custom bindings also work in Excel while unfocused on the tab bar
    await excelTab.click()
    await page.locator('.fortune-zoom-ratio-current').first().waitFor({ state: 'visible', timeout: 30_000 })
    await expect.poll(() => readExcelZoomPercent(page)).toBe(100)
    await excelTab.focus()
    await page.keyboard.press('Control+Alt+i')
    await expect.poll(() => readExcelZoomPercent(page)).toBe(110)
    await page.keyboard.press('Control+Alt+o')
    await expect.poll(() => readExcelZoomPercent(page)).toBe(100)
    await page.keyboard.press('Control+Alt+i')
    await expect.poll(() => readExcelZoomPercent(page)).toBe(110)
    await page.keyboard.press('Control+Alt+r')
    await expect.poll(() => readExcelZoomPercent(page)).toBe(100)
  })

  test('CodeEditor context menu omits Peek chevron and dismisses on Escape, scroll, and resize', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(90_000))
    await installMultiTabDesktopMock(page, MOCK_CODE_PATH)
    await page.goto('/')

    const firstLine = page.locator('[data-testid="monaco-editor-host"] .view-lines .view-line').first()
    await firstLine.waitFor({ state: 'visible', timeout: 30_000 })

    const editorHost = page.getByTestId('monaco-editor-host')
    const menu = page.locator('[data-code-context-menu]')
    const openContextMenu = async () => {
      await editorHost.click({ button: 'right', position: { x: 180, y: 120 } })
      await expect(menu).toBeVisible({ timeout: 5_000 })
    }

    // 1. Open context menu and verify Peek has no submenu chevron SVG
    await openContextMenu()
    const peekItem = menu.getByRole('menuitem', { name: /^(?:Peek|速览)$/i })
    await expect(peekItem).toBeVisible()
    await expect(peekItem.locator('svg')).toHaveCount(0)

    if (process.env.WAE_CAPTURE_MENU_SHOT) {
      await page.screenshot({ path: process.env.WAE_CAPTURE_MENU_SHOT })
    }

    // 2. Escape dismisses the context menu
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()

    // 3. Scrolling Monaco editor dismisses the context menu
    await openContextMenu()
    const box = await editorHost.boundingBox()
    expect(box).not.toBeNull()
    if (box) {
      await page.mouse.move(box.x + box.width - 60, box.y + 80)
      await page.mouse.wheel(0, 240)
    }
    await expect(menu).toBeHidden()

    // Wait for Monaco smooth wheel momentum to settle before opening the menu again.
    await expect.poll(async () => page.evaluate(async () => {
      const el = document.querySelector<HTMLElement>('[data-testid="monaco-editor-host"] .lines-content')
      if (!el) return true
      const a = Math.round(el.getBoundingClientRect().top)
      for (let i = 0; i < 4; i++) {
        await new Promise<void>((r) => requestAnimationFrame(() => r()))
      }
      return Math.round(el.getBoundingClientRect().top) === a
    })).toBe(true)

    // 4. Window resize dismisses the context menu
    await openContextMenu()
    await page.setViewportSize({ width: 1120, height: 720 })
    await expect(menu).toBeHidden()
  })
})
