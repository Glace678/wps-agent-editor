import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createMinimalPagedDocx(2)

async function installWordSaveMock(page: Page): Promise<void> {
  const bytes = Array.from(await docxBytesPromise)
  await page.addInitScript((rawBytes: number[]) => {
    let currentDocx = Uint8Array.from(rawBytes)
    let modifiedAt = 1_788_825_600_000
    let saveCount = 0

    const binaryBytes = (value: unknown): Uint8Array | null => {
      if (value instanceof Uint8Array) return value
      if (value instanceof ArrayBuffer) return new Uint8Array(value)
      if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      }
      if (Array.isArray(value) && value.every((item) => Number.isInteger(item))) {
        return Uint8Array.from(value as number[])
      }
      return null
    }

    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }

    const invoke = async (command: string, args?: unknown): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/table-focus.docx', grantId: 'word-grant' }],
          activeFile: '/mock/table-focus.docx',
        }
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: currentDocx.byteLength,
          modifiedAt,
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
          currentDocx.slice(),
        )
      }
      if (command === 'documents_read_file') return currentDocx.slice()
      if (command === 'documents_save_binary') {
        const saved = binaryBytes(args)
        if (!saved) throw new Error('Word save did not use the binary desktop channel')
        currentDocx = new Uint8Array(saved.byteLength)
        currentDocx.set(saved)
        modifiedAt += 1_000
        saveCount += 1
        const testWindow = window as unknown as {
          __WAE_WORD_SAVE_COUNT__: number
          __WAE_SAVED_DOCX__: number[]
        }
        testWindow.__WAE_WORD_SAVE_COUNT__ = saveCount
        testWindow.__WAE_SAVED_DOCX__ = Array.from(currentDocx)
        return null
      }
      if (command === 'files_session_save') return null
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

test('restores ProseMirror focus after WordTablePickerMenu inserts a table so immediate typing persists', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordSaveMock(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(400)

  // Place caret inside the first line of the document
  const firstLine = await page.evaluate(() => {
    const line = document.querySelector<HTMLElement>('.superdoc-line')
    if (!line) return null
    const rect = line.getBoundingClientRect()
    return { x: rect.left + Math.min(80, rect.width / 2), y: rect.top + rect.height / 2 }
  })
  expect(firstLine).not.toBeNull()
  if (!firstLine) return

  await page.mouse.click(firstLine.x, firstLine.y)
  await page.waitForTimeout(200)

  // Open the Table toolbar dropdown
  const tableTrigger = page.locator(".word-editor-panel [data-item='btn-table']").first()
  await expect(tableTrigger).toBeVisible({ timeout: 10_000 })
  await tableTrigger.click()

  // Wait for the WordTablePickerMenu grid to mount and click the 2x2 cell
  const picker = page.locator('.word-table-picker').first()
  await expect(picker).toBeVisible({ timeout: 10_000 })
  const cell2x2 = picker.locator('.word-table-picker__cell[data-row="2"][data-col="2"]')
  await expect(cell2x2).toBeVisible()
  await cell2x2.click()

  // Dropdown should close after insertion
  await expect(picker).toBeHidden({ timeout: 5_000 })
  await page.waitForTimeout(150)

  // Type immediately without clicking into the table cell
  await page.keyboard.type('GridCellVal')
  await page.waitForTimeout(200)

  if (process.env.WAE_TABLE_FOCUS_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_TABLE_FOCUS_SCREENSHOT })
  }

  // Save with Ctrl+S and wait for documents_save_binary to fire
  await page.keyboard.press('Control+s')
  await page.waitForFunction(
    () => ((window as unknown as { __WAE_WORD_SAVE_COUNT__?: number }).__WAE_WORD_SAVE_COUNT__ ?? 0) >= 1,
    { timeout: 15_000 },
  )

  const savedBytes = await page.evaluate(() => (
    (window as unknown as { __WAE_SAVED_DOCX__?: number[] }).__WAE_SAVED_DOCX__ ?? []
  ))
  expect(savedBytes.length).toBeGreaterThan(0)

  const zip = await JSZip.loadAsync(Uint8Array.from(savedBytes))
  const documentXml = await zip.file('word/document.xml')?.async('string')
  expect(documentXml).toBeDefined()
  expect(documentXml).toContain('<w:tbl>')
  expect(documentXml).toContain('GridCellVal')
  expect(documentXml).toMatch(/<w:tbl>[\s\S]*?<w:tc>[\s\S]*?GridCellVal[\s\S]*?<\/w:tc>[\s\S]*?<\/w:tbl>/)
})

test('supports roving-tabindex keyboard navigation, Home/End, Escape, and Enter insertion in WordTablePickerMenu', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordSaveMock(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(400)

  // Place caret inside the first line of the document
  const firstLine = await page.evaluate(() => {
    const line = document.querySelector<HTMLElement>('.superdoc-line')
    if (!line) return null
    const rect = line.getBoundingClientRect()
    return { x: rect.left + Math.min(80, rect.width / 2), y: rect.top + rect.height / 2 }
  })
  expect(firstLine).not.toBeNull()
  if (!firstLine) return

  await page.mouse.click(firstLine.x, firstLine.y)
  await page.waitForTimeout(200)

  const tableTrigger = page.locator(".word-editor-panel [data-item='btn-table']").first()
  await expect(tableTrigger).toBeVisible({ timeout: 10_000 })
  await tableTrigger.click()

  const picker = page.locator('.word-table-picker').first()
  await expect(picker).toBeVisible({ timeout: 10_000 })

  // Verify ARIA grid structure: role="grid", 8 rows, 112 button gridcells
  const grid = picker.locator('[role="grid"]')
  await expect(grid).toBeVisible()
  await expect(grid.locator('[role="row"]')).toHaveCount(8)
  const cells = grid.locator('button[role="gridcell"]')
  await expect(cells).toHaveCount(112)

  // Roving tabIndex starts at (1, 1) and survives pointer hover + leave
  const cell1x1 = grid.locator('button[role="gridcell"][data-row="1"][data-col="1"]')
  const cell2x3 = grid.locator('button[role="gridcell"][data-row="2"][data-col="3"]')
  const cell2x14 = grid.locator('button[role="gridcell"][data-row="2"][data-col="14"]')
  const cell2x1 = grid.locator('button[role="gridcell"][data-row="2"][data-col="1"]')
  await expect(cell1x1).toHaveAttribute('tabindex', '0')
  await expect(cell2x3).toHaveAttribute('tabindex', '-1')

  await cell2x3.hover()
  await expect(cell2x3).toHaveAttribute('data-selected', 'true')
  // Move pointer outside grid to trigger pointer leave
  await page.mouse.move(10, 10)
  await expect(cell2x3).toHaveAttribute('data-selected', 'false')
  await expect(grid.locator('button[role="gridcell"][tabindex="0"]')).toHaveCount(1)

  // Focus active cell (1, 1) and traverse with Arrow keys, End, Home
  await cell1x1.focus()
  await expect(cell1x1).toBeFocused()
  await expect(cell1x1).toHaveAttribute('data-selected', 'true')

  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowDown')
  await expect(cell2x3).toBeFocused()
  await expect(cell2x3).toHaveAttribute('tabindex', '0')
  await expect(cell1x1).toHaveAttribute('tabindex', '-1')
  await expect(cell2x3).toHaveAttribute('data-selected', 'true')

  if (process.env.WAE_TABLE_PICKER_KBD_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_TABLE_PICKER_KBD_SCREENSHOT })
  }

  await page.keyboard.press('End')
  await expect(cell2x14).toBeFocused()
  await page.keyboard.press('Home')
  await expect(cell2x1).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(cell1x1).toBeFocused()

  // Escape closes the dropdown without inserting a table
  await page.keyboard.press('Escape')
  await expect(picker).toBeHidden({ timeout: 5_000 })

  // Reopen, navigate to (2, 2), and press Enter to insert table
  await tableTrigger.click()
  await expect(picker).toBeVisible({ timeout: 10_000 })
  const reopenedCell1x1 = picker.locator('button[role="gridcell"][data-row="1"][data-col="1"]')
  const reopenedCell2x2 = picker.locator('button[role="gridcell"][data-row="2"][data-col="2"]')
  await reopenedCell1x1.focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowDown')
  await expect(reopenedCell2x2).toBeFocused()
  await page.keyboard.press('Enter')

  await expect(picker).toBeHidden({ timeout: 5_000 })
  await page.waitForTimeout(150)

  // Type immediately after keyboard insertion to confirm ProseMirror focus restoration
  await page.keyboard.type('KbdTableVal')
  await page.waitForTimeout(200)
  await page.keyboard.press('Control+s')
  await page.waitForFunction(
    () => ((window as unknown as { __WAE_WORD_SAVE_COUNT__?: number }).__WAE_WORD_SAVE_COUNT__ ?? 0) >= 1,
    { timeout: 15_000 },
  )

  const savedBytes = await page.evaluate(() => (
    (window as unknown as { __WAE_SAVED_DOCX__?: number[] }).__WAE_SAVED_DOCX__ ?? []
  ))
  const zip = await JSZip.loadAsync(Uint8Array.from(savedBytes))
  const documentXml = await zip.file('word/document.xml')?.async('string')
  expect(documentXml).toBeDefined()
  expect(documentXml).toMatch(/<w:tbl>[\s\S]*?<w:tc>[\s\S]*?KbdTableVal[\s\S]*?<\/w:tc>[\s\S]*?<\/w:tbl>/)
})

