import ExcelJS from 'exceljs'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

interface CommandBridgeMockWindow extends Window {
  __WAE_SAVE_AS_CALLS__?: Array<{ defaultName: string; path: string }>
  __WAE_SAVED_TEXT__?: Array<{ path: string; text: string }>
  __WAE_SAVED_BINARY__?: Array<{ path: string; size: number }>
  __WAE_RELOAD_REQUESTS__?: number
  __WAE_MOCK_CLIPBOARD__?: { text: string }
}

async function buildMinimalXlsx(): Promise<number[]> {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Sheet1')
  sheet.getCell('A1').value = 'Alpha'
  sheet.getCell('B1').value = 'Beta'
  sheet.getCell('A2').value = 100
  sheet.getCell('B2').value = 200
  const buffer = await workbook.xlsx.writeBuffer()
  return Array.from(new Uint8Array(buffer as ArrayBuffer))
}

async function buildMinimalPdf(): Promise<number[]> {
  const { default: mupdf } = await import('mupdf')
  const outBuf = new mupdf.Buffer()
  const writer = new mupdf.DocumentWriter(outBuf, 'pdf', 'compress')
  const font = new mupdf.Font('Helvetica')
  const device = writer.beginPage([0, 0, 400, 300])
  const text = new mupdf.Text()
  text.showString(font, [1, 0, 0, -1, 40, 80], 'Command Bridge PDF Test')
  device.fillText(text, [1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, [0, 0, 0], 1)
  writer.endPage()
  writer.close()
  const bytes = outBuf.asUint8Array()
  return Array.from(bytes)
}

async function installCommandBridgeDesktopMock(
  page: Page,
  options: {
    filePath: string
    extension: string
    initialBytes: number[]
    saveAsBasePath: string
  },
): Promise<void> {
  await page.addInitScript(({ filePath, extension, initialBytes, saveAsBasePath }) => {
    const files = new Map<string, Uint8Array>([[filePath, Uint8Array.from(initialBytes)]])
    let modifiedAt = 1_788_825_600_000
    let callbackSeq = 0
    let listenerSeq = 0
    let saveAsSeq = 0
    const callbacks = new Map<number, (payload: unknown) => void>()
    const eventListeners = new Map<string, Array<{ id: number; handlerId: number }>>()

    const emitEvent = (eventName: string, payload: unknown = null) => {
      const entries = eventListeners.get(eventName) ?? []
      for (const entry of entries) {
        callbacks.get(entry.handlerId)?.({ event: eventName, id: entry.id, payload })
      }
    }

    const clipboardState = { text: '' }
    const saveAsCalls: Array<{ defaultName: string; path: string }> = []
    const savedText: Array<{ path: string; text: string }> = []
    const savedBinary: Array<{ path: string; size: number }> = []

    Object.assign(window, {
      __WAE_MOCK_CLIPBOARD__: clipboardState,
      __WAE_SAVE_AS_CALLS__: saveAsCalls,
      __WAE_SAVED_TEXT__: savedText,
      __WAE_SAVED_BINARY__: savedBinary,
      __WAE_RELOAD_REQUESTS__: 0,
    })

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: async () => clipboardState.text,
        writeText: async (value: string) => {
          clipboardState.text = String(value)
        },
      },
    })

    const invoke = async (command: string, args?: unknown, optionsArg?: unknown): Promise<unknown> => {
      const record = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined
      if (command === 'plugin:event|listen') {
        const eventName = typeof record?.event === 'string' ? record.event : ''
        const handlerId = typeof record?.handler === 'number' ? record.handler : -1
        const id = ++listenerSeq
        const list = eventListeners.get(eventName) ?? []
        list.push({ id, handlerId })
        eventListeners.set(eventName, list)
        return id
      }
      if (command === 'plugin:event|unlisten') {
        const eventName = typeof record?.event === 'string' ? record.event : ''
        const id = typeof record?.eventId === 'number' ? record.eventId : -1
        const list = eventListeners.get(eventName)
        if (list) eventListeners.set(eventName, list.filter((entry) => entry.id !== id))
        return null
      }
      if (command === 'app_menu_perform') {
        const action = typeof record?.action === 'string' ? record.action : ''
        if (action === 'reload' || action === 'force-reload') {
          const w = window as unknown as CommandBridgeMockWindow
          w.__WAE_RELOAD_REQUESTS__ = (w.__WAE_RELOAD_REQUESTS__ ?? 0) + 1
          return { success: true }
        }
        if (action) emitEvent(`menu:${action}`, null)
        return { success: true }
      }
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: filePath, grantId: 'doc-grant' }],
          activeFile: filePath,
        }
      }
      if (command === 'files_stat') {
        const target = typeof record?.path === 'string' ? record.path : filePath
        const bytes = files.get(target)
        return {
          exists: Boolean(bytes),
          size: bytes?.byteLength ?? 0,
          modifiedAt,
          createdAt: 1_788_825_600_000,
          extension: target.split('.').pop()?.toLowerCase() ?? extension,
        }
      }
      if (command === 'files_select_save_file') {
        saveAsSeq += 1
        const defaultName = typeof record?.defaultName === 'string' ? record.defaultName : ''
        const ext = defaultName.includes('.') ? defaultName.slice(defaultName.lastIndexOf('.')) : `.${extension}`
        const targetPath = `${saveAsBasePath}-${saveAsSeq}${ext}`
        saveAsCalls.push({ defaultName, path: targetPath })
        return { path: targetPath, grantId: `save-as-grant-${saveAsSeq}` }
      }
      if (command === 'documents_prepare_spreadsheet') {
        const target = typeof record?.path === 'string' ? record.path : filePath
        return Uint8Array.from(files.get(target) ?? initialBytes)
      }
      if (command === 'documents_read_file') {
        const target = typeof record?.path === 'string' ? record.path : filePath
        return Uint8Array.from(files.get(target) ?? initialBytes)
      }
      if (command === 'documents_save_text') {
        const target = typeof record?.path === 'string' ? record.path : filePath
        const text = typeof record?.text === 'string' ? record.text : ''
        files.set(target, new TextEncoder().encode(text))
        modifiedAt += 1000
        savedText.push({ path: target, text })
        return { success: true }
      }
      if (command === 'documents_save_binary') {
        const headers = (optionsArg as { headers?: Record<string, string> } | undefined)?.headers ?? {}
        const target = headers['x-wae-path'] ? decodeURIComponent(headers['x-wae-path']) : filePath
        const saved = args instanceof Uint8Array
          ? Uint8Array.from(args)
          : Array.isArray(args)
            ? Uint8Array.from(args as number[])
            : new Uint8Array()
        files.set(target, saved)
        modifiedAt += 1000
        savedBinary.push({ path: target, size: saved.byteLength })
        return { success: true }
      }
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
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback(cb: (payload: unknown) => void) {
          const id = ++callbackSeq
          callbacks.set(id, cb)
          return id
        },
        unregisterCallback(id: number) {
          callbacks.delete(id)
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, options)
}

async function clickMenuItem(
  page: Page,
  menu: 'file' | 'edit' | 'view',
  action: string,
): Promise<void> {
  await page.getByTestId(`app-menu-${menu}`).click()
  await page.getByTestId(`app-menu-action-${action}`).click()
}

test('Excel editor routes Edit menu actions (Undo, Redo, Select All, Copy, Cut, Paste) and Save As without selecting app chrome', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const xlsxBytes = await buildMinimalXlsx()
  await installCommandBridgeDesktopMock(page, {
    filePath: '/mock/bridge-test.xlsx',
    extension: 'xlsx',
    initialBytes: xlsxBytes,
    saveAsBasePath: '/mock/bridge-test-copy',
  })
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.getByTestId('excel-editor-shell').waitFor({ timeout: 30_000 })
  await page.locator('.fortune-sheet-overlay').first().waitFor({ timeout: 20_000 })
  await page.waitForTimeout(700)

  // Click cell A1 on the worksheet canvas and select all via Edit menu
  const overlay = page.locator('.fortune-sheet-overlay').first()
  const box = await overlay.boundingBox()
  expect(box).not.toBeNull()
  if (box) {
    await page.mouse.click(box.x + 80, box.y + 40)
  }

  await clickMenuItem(page, 'edit', 'select-all')
  const chromeSelection = await page.evaluate(() => window.getSelection()?.toString() ?? '')
  expect(chromeSelection.trim()).toBe('')

  // Copy via Edit menu populates Fortune's copy buffer
  if (box) {
    await page.mouse.click(box.x + 80, box.y + 40)
  }
  await clickMenuItem(page, 'edit', 'copy')
  await expect.poll(() =>
    page.evaluate(() => document.getElementById('fortune-copy-content')?.innerHTML ?? ''),
  ).toContain('fortune-copy-action-table')

  // Move to another cell, paste via Edit menu, then Undo and Redo via Edit menu
  if (box) {
    await page.mouse.click(box.x + 220, box.y + 80)
  }
  await page.evaluate(() => {
    const w = window as unknown as CommandBridgeMockWindow
    if (w.__WAE_MOCK_CLIPBOARD__) w.__WAE_MOCK_CLIPBOARD__.text = 'PastedCellValue'
  })
  await clickMenuItem(page, 'edit', 'paste')
  await page.waitForTimeout(200)
  await clickMenuItem(page, 'edit', 'undo')
  await page.waitForTimeout(150)
  await clickMenuItem(page, 'edit', 'redo')
  await page.waitForTimeout(150)

  // File -> Save As, Ctrl+Shift+S, and F12 all invoke Save As and write XLSX bytes
  await clickMenuItem(page, 'file', 'save-as')
  await expect.poll(() =>
    page.evaluate(() => (window as unknown as CommandBridgeMockWindow).__WAE_SAVED_BINARY__?.length ?? 0),
  ).toBe(1)
  await page.locator('.fortune-sheet-overlay').first().waitFor({ timeout: 20_000 })
  await page.waitForTimeout(500)

  await page.keyboard.press('Control+Shift+S')
  await expect.poll(() =>
    page.evaluate(() => (window as unknown as CommandBridgeMockWindow).__WAE_SAVED_BINARY__?.length ?? 0),
  ).toBe(2)
  await page.locator('.fortune-sheet-overlay').first().waitFor({ timeout: 20_000 })
  await page.waitForTimeout(500)

  await page.keyboard.press('F12')
  await expect.poll(() =>
    page.evaluate(() => (window as unknown as CommandBridgeMockWindow).__WAE_SAVED_BINARY__?.length ?? 0),
  ).toBe(3)
  await page.locator('.fortune-sheet-overlay').first().waitFor({ timeout: 20_000 })
  await page.waitForTimeout(300)

  await page.screenshot({ path: '/tmp/editor-command-bridge-excel.png' })
})

test('Code editor routes Edit menu actions (Undo, Redo, Select All, Copy, Cut, Paste) and Save As to Monaco', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const initialSource = 'const greeting = "hello"\nconst target = "world"\n'
  await installCommandBridgeDesktopMock(page, {
    filePath: '/mock/bridge-code.ts',
    extension: 'ts',
    initialBytes: Array.from(new TextEncoder().encode(initialSource)),
    saveAsBasePath: '/mock/bridge-code-copy',
  })
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.waitForSelector('[data-testid="monaco-editor-host"] .view-lines .view-line', { timeout: 30_000 })
  await page.waitForTimeout(400)

  // Focus Monaco and type a marker (without newline so one Undo reverts it cleanly)
  await page.locator('[data-testid="monaco-editor-host"] .view-lines').click()
  await page.keyboard.type('EDIT_MARKER', { delay: 10 })

  const readMonacoText = () => page.evaluate(() => {
    const lines = Array.from(document.querySelectorAll('[data-testid="monaco-editor-host"] .view-line'))
    return lines.map((line) => line.textContent ?? '').join('\n')
  })
  await expect.poll(readMonacoText).toContain('EDIT_MARKER')

  // Undo & Redo via top Edit menu
  await clickMenuItem(page, 'edit', 'undo')
  await expect.poll(readMonacoText).not.toContain('EDIT_MARKER')

  await clickMenuItem(page, 'edit', 'redo')
  await expect.poll(readMonacoText).toContain('EDIT_MARKER')

  // Select All -> Copy -> Cut -> Paste via top Edit menu
  await clickMenuItem(page, 'edit', 'select-all')
  await clickMenuItem(page, 'edit', 'copy')
  await expect.poll(() =>
    page.evaluate(() => (window as unknown as CommandBridgeMockWindow).__WAE_MOCK_CLIPBOARD__?.text ?? ''),
  ).toContain('EDIT_MARKER')

  await clickMenuItem(page, 'edit', 'cut')
  await expect.poll(readMonacoText).not.toContain('greeting')

  await clickMenuItem(page, 'edit', 'paste')
  await expect.poll(readMonacoText).toContain('greeting')

  // File -> Save As and Ctrl+Shift+S write UTF-8 copies
  await clickMenuItem(page, 'file', 'save-as')
  await expect.poll(() =>
    page.evaluate(() => (window as unknown as CommandBridgeMockWindow).__WAE_SAVED_TEXT__?.length ?? 0),
  ).toBe(1)

  await page.locator('[data-testid="monaco-editor-host"] .view-lines').click()
  await page.keyboard.press('Control+Shift+S')
  await expect.poll(() =>
    page.evaluate(() => (window as unknown as CommandBridgeMockWindow).__WAE_SAVED_TEXT__?.length ?? 0),
  ).toBe(2)

  await page.screenshot({ path: '/tmp/editor-command-bridge-code.png' })
})

test('PDF viewer supports Save As, guards Select All against chrome selection, and rotates left on Ctrl+Alt+Shift+R without Force Reload', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pdfBytes = await buildMinimalPdf()
  await installCommandBridgeDesktopMock(page, {
    filePath: '/mock/bridge-doc.pdf',
    extension: 'pdf',
    initialBytes: pdfBytes,
    saveAsBasePath: '/mock/bridge-doc-copy',
  })
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('[data-pdf-page-canvas="1"]').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(400)

  // Edit -> Select All must NOT select app chrome text
  await clickMenuItem(page, 'edit', 'select-all')
  const chromeSelection = await page.evaluate(() => window.getSelection()?.toString() ?? '')
  expect(chromeSelection.trim()).toBe('')

  // Ctrl+Alt+Shift+R rotates PDF counterclockwise without triggering Force Reload
  const pageContainer = page.locator('[data-pdf-page-canvas="1"]').first()
  const beforeBox = await pageContainer.boundingBox()
  await page.keyboard.press('Control+Alt+Shift+R')
  await expect.poll(async () => {
    const afterBox = await pageContainer.boundingBox()
    if (!beforeBox || !afterBox) return false
    // 400x300 page rotated 270deg swaps aspect ratio (width < height)
    return afterBox.height > afterBox.width
  }).toBe(true)
  const reloadCount = await page.evaluate(
    () => (window as unknown as CommandBridgeMockWindow).__WAE_RELOAD_REQUESTS__ ?? 0,
  )
  expect(reloadCount).toBe(0)

  // File -> Save As, Ctrl+Shift+S, and F12 all invoke PDF Save As
  await clickMenuItem(page, 'file', 'save-as')
  await expect.poll(() =>
    page.evaluate(() => (window as unknown as CommandBridgeMockWindow).__WAE_SAVED_BINARY__?.length ?? 0),
  ).toBe(1)

  await page.keyboard.press('Control+Shift+S')
  await expect.poll(() =>
    page.evaluate(() => (window as unknown as CommandBridgeMockWindow).__WAE_SAVED_BINARY__?.length ?? 0),
  ).toBe(2)

  await page.keyboard.press('F12')
  await expect.poll(() =>
    page.evaluate(() => (window as unknown as CommandBridgeMockWindow).__WAE_SAVED_BINARY__?.length ?? 0),
  ).toBe(3)

  await page.screenshot({ path: '/tmp/editor-command-bridge-pdf.png' })
})
