import { expect, test, type Page } from './support/browser-acceptance'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { e2eTestTimeout } from './support/timeouts'

const MOCK_XLSX_PATH = '/mock/commit-cell-edit.xlsx'

async function buildInitialWorkbook(): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sheet1')
  ws.getColumn(1).width = 20
  ws.getColumn(2).width = 20
  ws.getCell('A1').value = 'OriginalValue'
  ws.getCell('B1').value = 100
  return new Uint8Array(await wb.xlsx.writeBuffer())
}

async function readSavedCellValue(savedBytes: number[], cellRef: string): Promise<unknown> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Uint8Array.from(savedBytes).buffer)
  const ws = wb.getWorksheet('Sheet1') ?? wb.worksheets[0]
  return ws?.getCell(cellRef).value ?? null
}

async function installExcelSaveMock(page: Page, initialBytes: Uint8Array): Promise<void> {
  await page.addInitScript(({ bytes, path }) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    let currentBytes = Uint8Array.from(bytes)
    let modifiedAt = 1_788_825_600_000
    const savedPayloads: number[][] = []
    const confirmMessages: string[] = []
    Object.assign(window, {
      __EXCEL_E2E_SAVED_PAYLOADS__: savedPayloads,
      __EXCEL_E2E_CONFIRM_MESSAGES__: confirmMessages,
      __EXCEL_E2E_CONFIRM_RESULT__: true,
      __EXCEL_E2E_SAVE_AS_PATH__: '/mock/saved-copy.xlsx',
    })

    const invoke = async (command: string, args?: unknown): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_session_load') {
        return {
          mainDirectory: { path: '/mock/home', grantId: 'home-grant' },
          currentDirectory: { path: '/mock/home', grantId: 'home-grant' },
          recentDirectories: [],
          openFiles: [
            { path, grantId: 'excel-commit-grant' },
            { path: '/mock/other.txt', grantId: 'other-tab-grant' },
          ],
          activeFile: path,
        }
      }
      if (command === 'files_session_save' || command === 'files_release_grant') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_list') {
        return [{
          name: 'commit-cell-edit.xlsx',
          path,
          isDirectory: false,
          grantId: 'excel-browse-grant',
        }]
      }
      if (
        command === 'files_search'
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
      if (command === 'files_stat') {
        const targetPath = typeof (args as { path?: unknown } | undefined)?.path === 'string'
          ? (args as { path: string }).path
          : path
        if (targetPath === '/mock/other.txt') {
          return {
            exists: true,
            size: 5,
            modifiedAt: 1_788_825_600_000,
            createdAt: 1_788_825_600_000,
            extension: 'txt',
          }
        }
        return {
          exists: true,
          size: currentBytes.length,
          modifiedAt,
          createdAt: 1_788_825_600_000,
          extension: 'xlsx',
        }
      }
      if (command === 'documents_read_file') {
        return new TextEncoder().encode('hello')
      }
      if (command === 'documents_prepare_spreadsheet') {
        return Uint8Array.from(currentBytes)
      }
      if (command === 'files_select_save_file') {
        const win = window as unknown as { __EXCEL_E2E_SAVE_AS_PATH__?: string | null }
        const selectedPath = win.__EXCEL_E2E_SAVE_AS_PATH__
        if (!selectedPath) {
          return null
        }
        return { path: selectedPath, grantId: 'save-as-grant' }
      }
      if (command === 'app_dialog_confirm') {
        const msg = typeof (args as { message?: unknown } | undefined)?.message === 'string'
          ? (args as { message: string }).message
          : ''
        confirmMessages.push(msg)
        const win = window as unknown as { __EXCEL_E2E_CONFIRM_RESULT__?: boolean }
        return win.__EXCEL_E2E_CONFIRM_RESULT__ !== false
      }
      if (command === 'documents_save_binary') {
        const payload = args instanceof Uint8Array
          ? args
          : args instanceof ArrayBuffer
            ? new Uint8Array(args)
            : Array.isArray(args)
              ? Uint8Array.from(args)
              : null
        if (payload) {
          currentBytes = Uint8Array.from(payload)
          modifiedAt += 1000
          savedPayloads.push(Array.from(payload))
        }
        return { success: true }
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
  }, { bytes: Array.from(initialBytes), path: MOCK_XLSX_PATH })
}

async function waitForExcelReady(page: Page): Promise<{ x: number; y: number; width: number; height: number }> {
  await page.waitForSelector('.excel-editor-shell canvas.fortune-sheet-canvas', {
    timeout: 30_000,
  })
  // Allow FortuneSheet's 500ms post-mount baseline settle window to finish so the workbook starts clean.
  await page.waitForTimeout(700)
  const cellArea = await page.locator('.excel-editor-shell .fortune-cell-area').boundingBox()
  expect(cellArea).not.toBeNull()
  return cellArea!
}

async function enterCellEditAndType(
  page: Page,
  cellArea: { x: number; y: number },
  offsetX: number,
  offsetY: number,
  newText: string,
): Promise<void> {
  await page.mouse.dblclick(cellArea.x + offsetX, cellArea.y + offsetY)
  const cellInput = page.locator('.excel-editor-shell .luckysheet-cell-input')
  await expect(cellInput).toBeFocused({ timeout: 5_000 })
  await page.keyboard.press('Control+a')
  await page.keyboard.type(newText)
  await expect(cellInput).toContainText(newText)
}

async function getSavedPayloads(page: Page): Promise<number[][]> {
  return page.evaluate(() => {
    const win = window as unknown as { __EXCEL_E2E_SAVED_PAYLOADS__?: number[][] }
    return win.__EXCEL_E2E_SAVED_PAYLOADS__ ?? []
  })
}

test.describe('Excel commit active cell edit before save and dirty probe', () => {
  test.use({ viewport: { width: 1280, height: 800 } })

  test('Ctrl+S while editing a cell commits the uncommitted text before serializing .xlsx', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(60_000))
    const initialBytes = await buildInitialWorkbook()
    await installExcelSaveMock(page, initialBytes)
    await page.goto('/')

    const cellArea = await waitForExcelReady(page)

    // Double-click A1 and type new text WITHOUT pressing Enter.
    await enterCellEditAndType(page, cellArea, 40, 10, 'CommittedViaCtrlS')

    // Trigger Ctrl+S directly while .luckysheet-cell-input is still focused and editing.
    await page.keyboard.press('Control+s')

    await expect.poll(async () => (await getSavedPayloads(page)).length, {
      timeout: 15_000,
      message: 'Expected Ctrl+S to commit the active cell edit and invoke documents_save_binary',
    }).toBe(1)

    const payloads = await getSavedPayloads(page)
    const savedA1 = await readSavedCellValue(payloads[0], 'A1')
    expect(savedA1).toBe('CommittedViaCtrlS')

    // Confirm edit mode has exited cleanly.
    const inputBoxZIndex = await page.locator('.excel-editor-shell .luckysheet-input-box').evaluate(
      (el) => getComputedStyle(el).zIndex,
    )
    expect(inputBoxZIndex).toBe('-1')

    if (process.env.WAE_EXCEL_COMMIT_SCREENSHOT_DIR) {
      await page.screenshot({
        path: `${process.env.WAE_EXCEL_COMMIT_SCREENSHOT_DIR}/excel-after-ctrl-s-commit.png`,
      })
    }

    // Closing the tab right after saving should NOT open SaveConfirmDialog because the document is clean.
    const tabCloseButton = page.getByTestId('shell-document-tab-bar')
      .locator('[data-document-tab-id]')
      .filter({ hasText: 'commit-cell-edit.xlsx' })
      .locator('button:not([role="tab"])')
    await tabCloseButton.click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
  })

  test('closing a clean spreadsheet tab with an uncommitted cell edit opens SaveConfirmDialog and Save persists it', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(60_000))
    const initialBytes = await buildInitialWorkbook()
    await installExcelSaveMock(page, initialBytes)
    await page.goto('/')

    const cellArea = await waitForExcelReady(page)

    // Double-click A1 and type new text WITHOUT pressing Enter.
    await enterCellEditAndType(page, cellArea, 40, 10, 'UnsavedBeforeClose')

    // Click the tab close button while cell edit is still uncommitted.
    const tabCloseButton = page.getByTestId('shell-document-tab-bar')
      .locator('[data-document-tab-id]')
      .filter({ hasText: 'commit-cell-edit.xlsx' })
      .locator('button:not([role="tab"])')
    await tabCloseButton.click()

    // SaveConfirmDialog must appear because the dirty probe detects the uncommitted cell edit.
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible({ timeout: 5_000 })

    if (process.env.WAE_EXCEL_COMMIT_SCREENSHOT_DIR) {
      await page.screenshot({
        path: `${process.env.WAE_EXCEL_COMMIT_SCREENSHOT_DIR}/excel-save-confirm-dialog.png`,
      })
    }

    // Click the primary Save button in SaveConfirmDialog and confirm the uncommitted edit is persisted.
    await dialog.locator('footer button').first().click()

    await expect.poll(async () => (await getSavedPayloads(page)).length, {
      timeout: 15_000,
      message: 'Expected SaveConfirmDialog Save to commit and persist the active cell edit',
    }).toBe(1)

    const payloads = await getSavedPayloads(page)
    const savedA1 = await readSavedCellValue(payloads[0], 'A1')
    expect(savedA1).toBe('UnsavedBeforeClose')
  })

  test('handles no-op edit, invalid formula, and active IME composition safely on Ctrl+S', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(60_000))
    const initialBytes = await buildInitialWorkbook()
    await installExcelSaveMock(page, initialBytes)
    await page.goto('/')

    const cellArea = await waitForExcelReady(page)

    // 1. No-op edit: double-click A1 without changing text -> Ctrl+S should exit edit mode cleanly.
    await page.mouse.dblclick(cellArea.x + 40, cellArea.y + 10)
    const cellInput = page.locator('.excel-editor-shell .luckysheet-cell-input')
    await expect(cellInput).toBeFocused({ timeout: 5_000 })
    await expect(cellInput).toContainText('OriginalValue', { timeout: 5_000 })
    await page.keyboard.press('Control+s')

    await expect.poll(async () => (await getSavedPayloads(page)).length, { timeout: 15_000 }).toBe(1)
    expect(await readSavedCellValue((await getSavedPayloads(page))[0], 'A1')).toBe('OriginalValue')

    // 2. Invalid formula: double-click B1 and type '=SUM(' -> Ctrl+S should not throw or stall.
    await enterCellEditAndType(page, cellArea, 200, 10, '=SUM(')
    await page.keyboard.press('Control+s')

    await expect.poll(async () => (await getSavedPayloads(page)).length, { timeout: 15_000 }).toBe(2)

    // 3. IME composition guard: while composing, Ctrl+S must NOT interrupt composition or save early.
    await enterCellEditAndType(page, cellArea, 40, 10, '中文测试')
    await cellInput.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: 'zhongwen' }))
    })
    await page.keyboard.press('Control+s')
    await page.waitForTimeout(300)
    // Still 2 saves — did not interrupt composition.
    expect((await getSavedPayloads(page)).length).toBe(2)

    // End composition, then press Ctrl+S -> commits and saves the composed Chinese text.
    await cellInput.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '中文测试' }))
    })
    await page.waitForTimeout(80)
    await page.keyboard.press('Control+s')

    await expect.poll(async () => (await getSavedPayloads(page)).length, { timeout: 15_000 }).toBe(3)
    expect(await readSavedCellValue((await getSavedPayloads(page))[2], 'A1')).toBe('中文测试')
  })

  test('preserves unmodeled OOXML parts across Ctrl+S and Save As, and prompts on degraded CSV Save As', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(60_000))
    const baseBytes = await buildInitialWorkbook()
    const zip = await JSZip.loadAsync(baseBytes)
    zip.file(
      'xl/tables/table1.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="SalesTable" displayName="SalesTable" ref="A1:B1">'
      + '<tableColumns count="2"><tableColumn id="1" name="Col1"/><tableColumn id="2" name="Col2"/></tableColumns></table>',
    )
    zip.file(
      'xl/metadata.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<metadata xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><metadataTypes count="1"><metadataType name="XLDAPR"/></metadataTypes></metadata>',
    )
    zip.file(
      'xl/charts/chart1.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart/></c:chartSpace>',
    )
    zip.file(
      'xl/drawings/drawing1.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + '<xdr:twoCellAnchor><xdr:graphicFrame><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame></xdr:twoCellAnchor></xdr:wsDr>',
    )
    zip.file(
      'xl/drawings/_rels/drawing1.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>'
      + '</Relationships>',
    )
    zip.file(
      'xl/chartsheets/sheet1.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"/></sheetViews></chartsheet>',
    )
    zip.file(
      'xl/worksheets/_rels/sheet1.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/>'
      + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>'
      + '</Relationships>',
    )
    let sheet1Xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
    if (!sheet1Xml.includes('xmlns:r=')) {
      sheet1Xml = sheet1Xml.replace('<worksheet ', '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ')
    }
    sheet1Xml = sheet1Xml.replace(
      '</worksheet>',
      '<drawing r:id="rId2"/><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>',
    )
    zip.file('xl/worksheets/sheet1.xml', sheet1Xml)
    let wbRels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
    wbRels = wbRels.replace(
      '</Relationships>',
      '<Relationship Id="rId90" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sheetMetadata" Target="metadata.xml"/>'
      + '<Relationship Id="rId91" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="chartsheets/sheet1.xml"/>'
      + '</Relationships>',
    )
    zip.file('xl/_rels/workbook.xml.rels', wbRels)
    let wbXml = await zip.file('xl/workbook.xml')!.async('string')
    wbXml = wbXml.replace('</sheets>', '<sheet name="ChartTab" sheetId="99" r:id="rId91"/></sheets>')
    zip.file('xl/workbook.xml', wbXml)
    let contentTypes = await zip.file('[Content_Types].xml')!.async('string')
    contentTypes = contentTypes.replace(
      '</Types>',
      '<Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/>'
      + '<Override PartName="/xl/metadata.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheetMetadata+xml"/>'
      + '<Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>'
      + '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>'
      + '<Override PartName="/xl/chartsheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.chartsheet+xml"/>'
      + '</Types>',
    )
    zip.file('[Content_Types].xml', contentTypes)
    const complexBytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }))

    await installExcelSaveMock(page, complexBytes)
    await page.goto('/')

    const cellArea = await waitForExcelReady(page)

    // 1. Unified lossless preservation banner is visible with preserved mode.
    const banner = page.getByTestId('excel-unsupported-charts-banner')
    await expect(banner).toBeVisible({ timeout: 10_000 })
    await expect(banner).toHaveAttribute('data-preservation-mode', 'preserved')

    if (process.env.WAE_EXCEL_COMMIT_SCREENSHOT_DIR) {
      await page.screenshot({
        path: `${process.env.WAE_EXCEL_COMMIT_SCREENSHOT_DIR}/excel-preserved-ooxml-banner.png`,
      })
    }

    // 2. Edit an unrelated cell and press Ctrl+S -> lossless save without loss confirm.
    await enterCellEditAndType(page, cellArea, 40, 10, 'PreservedEdit')
    await page.keyboard.press('Control+s')

    await expect.poll(async () => (await getSavedPayloads(page)).length, { timeout: 15_000 }).toBe(1)
    const savedZip1 = await JSZip.loadAsync(Uint8Array.from((await getSavedPayloads(page))[0]))
    expect(savedZip1.file('xl/tables/table1.xml')).not.toBeNull()
    expect(savedZip1.file('xl/metadata.xml')).not.toBeNull()
    expect(savedZip1.file('xl/charts/chart1.xml')).not.toBeNull()
    expect(savedZip1.file('xl/chartsheets/sheet1.xml')).not.toBeNull()
    expect(await readSavedCellValue((await getSavedPayloads(page))[0], 'A1')).toBe('PreservedEdit')

    // 3. Save As to CSV (degraded format dropping OOXML) MUST trigger confirmation; cancelling must NOT write.
    await page.evaluate(() => {
      Object.assign(window, {
        __EXCEL_E2E_SAVE_AS_PATH__: '/mock/export-lossy.csv',
        __EXCEL_E2E_CONFIRM_RESULT__: false,
      })
    })
    await page.keyboard.press('Control+Shift+s')
    await expect.poll(async () => {
      return page.evaluate(() => {
        const win = window as unknown as { __EXCEL_E2E_CONFIRM_MESSAGES__?: string[] }
        return (win.__EXCEL_E2E_CONFIRM_MESSAGES__ ?? []).length
      })
    }, { timeout: 10_000 }).toBe(1)
    // Cancelled confirm must NOT write a second payload.
    expect((await getSavedPayloads(page)).length).toBe(1)
  })
})
