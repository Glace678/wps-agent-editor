import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

interface MockOptions {
  activeFile?: string
  fileContent?: string
  pdfBytes?: number[]
  docxBytes?: number[]
  shortcutPosition?: { x: number; y: number }
  providers?: Array<{
    id: string
    name: string
    api: string
    npm: string
    env: string[]
    protocol: string
    models: Array<{ id: string; name: string }>
    isCustom: boolean
    isLocal: boolean
  }>
}

async function buildMinimalPdfBytes(): Promise<number[]> {
  const { default: mupdf } = await import('mupdf')
  const outBuf = new mupdf.Buffer()
  const writer = new mupdf.DocumentWriter(outBuf, 'pdf', 'compress')
  const helv = new mupdf.Font('Helvetica')
  const dev = writer.beginPage([0, 0, 595, 842])
  const text = new mupdf.Text()
  text.showString(helv, [16, 0, 0, -16, 72, 120], 'PDF Toolbar Popover Verification')
  dev.fillText(text, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, [0, 0, 0], 1)
  text.destroy()
  writer.endPage()
  writer.close()
  return Array.from(outBuf.asUint8Array())
}

async function installDesktopMock(page: Page, options: MockOptions = {}): Promise<void> {
  await page.addInitScript((opts) => {
    localStorage.setItem('officeagentic-language', 'en')
    if (opts.shortcutPosition) {
      localStorage.setItem('officeagentic-shortcut-position', JSON.stringify(opts.shortcutPosition))
    } else {
      localStorage.removeItem('officeagentic-shortcut-position')
    }

    let callbackId = 0
    const callbacks = new Map<number, (payload: unknown) => void>()
    const activeFile = opts.activeFile ?? null
    const fileContent = opts.fileContent ?? '# Demo\n\nInitial body text.\n'
    const pdfBytes = opts.pdfBytes ? Uint8Array.from(opts.pdfBytes) : null
    const docxBytes = opts.docxBytes ? Uint8Array.from(opts.docxBytes) : null
    const providers = opts.providers ?? []

    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return ++callbackId
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: activeFile ? [{ path: activeFile, grantId: 'mock-grant' }] : [],
          activeFile,
        }
      }
      if (command === 'files_session_save') return null
      if (command === 'files_list' || command === 'files_search' || command === 'files_get_recent') return []
      if (command === 'agents_list' || command === 'agents_conversations_list') return []
      if (command === 'providers_list') return providers
      if (command === 'providers_auth_status') return {}
      if (command === 'documents_list_fonts') {
        return [
          { familyName: 'Arial', postscriptName: 'Arial', style: 'Regular' },
          { familyName: 'Courier New', postscriptName: 'CourierNew', style: 'Regular' },
          { familyName: 'Georgia', postscriptName: 'Georgia', style: 'Regular' },
          { familyName: 'Times New Roman', postscriptName: 'TimesNewRoman', style: 'Regular' },
          { familyName: 'Verdana', postscriptName: 'Verdana', style: 'Regular' },
        ]
      }
      if (command === 'app_take_startup_files' || command === 'app_take_recovery_notices') return []
      if (command === 'files_stat') {
        const ext = activeFile?.split('.').pop() ?? 'md'
        return {
          exists: true,
          size: pdfBytes ? pdfBytes.length : fileContent.length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: ext,
        }
      }
      if (command === 'documents_read_file') {
        return pdfBytes ? pdfBytes.slice() : new TextEncoder().encode(fileContent)
      }
      if (command === 'documents_prepare_word' && docxBytes) {
        const metadata = new TextEncoder().encode(JSON.stringify({
          convertedFromLegacy: false,
          converter: null,
          nativeConversionFailed: false,
          normalizedLegacyImageCount: 0,
          normalizedTableCount: 0,
          removedUnderlineRunCount: 0,
        }))
        const envelope = new Uint8Array(8 + metadata.length + docxBytes.length)
        envelope.set([0x57, 0x41, 0x45, 0x31], 0)
        new DataView(envelope.buffer).setUint32(4, metadata.length, true)
        envelope.set(metadata, 8)
        envelope.set(docxBytes, 8 + metadata.length)
        return envelope
      }
      if (command === 'documents_save_file' || command === 'documents_save_binary') return { success: true }
      if (command === 'process_run_code') {
        return {
          success: true,
          command: 'node /mock/demo.js',
          stdout: 'hello live output',
          stderr: '',
          exitCode: 0,
          durationMs: 12,
        }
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
  }, options)
}

test.describe('toolbar, popover, and shortcut controls', () => {
  test('BottomPanel Copy Output enables reactively on live outputText updates', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(45_000))
    await installDesktopMock(page, {
      activeFile: '/mock/demo.js',
      fileContent: 'console.log("hello")\n',
    })
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/')

    await expect(page.getByTestId('code-run-button')).toBeVisible({ timeout: 20_000 })

    // Run code once to open the bottom panel on the Output tab
    await page.getByTestId('code-run-button').click()
    await expect(page.getByTestId('bottom-panel')).toBeVisible()
    await expect(page.getByTestId('bottom-panel')).toContainText('hello live output')

    const copyBtn = page.getByTestId('bottom-panel').getByRole('button', { name: /copy output/i })
    const clearBtn = page.getByTestId('bottom-panel').getByRole('button', { name: /clear output/i })
    await expect(copyBtn).toBeEnabled()

    // Clearing output while staying on the Output tab disables Copy Output
    await clearBtn.click()
    await expect(copyBtn).toBeDisabled()

    // Triggering live output while already on the Output tab reactively re-enables Copy Output
    await page.getByTestId('code-run-button').click()
    await expect(page.getByTestId('bottom-panel')).toContainText('hello live output')
    await expect(copyBtn).toBeEnabled()
  })

  test('ShortcutSettingsPanel filter input has compact 32px height and ShortcutFloatButton re-clamps on resize', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(45_000))
    const initialStored = { x: 1120, y: 640 }
    const docxBytes = Array.from(await createMinimalPagedDocx())
    await installDesktopMock(page, {
      activeFile: '/mock/demo.docx',
      docxBytes,
      shortcutPosition: initialStored,
    })
    await page.setViewportSize({ width: 1280, height: 760 })
    await page.goto('/')

    const floatBtn = page.getByTestId('open-shortcut-settings')
    await expect(floatBtn).toBeVisible({ timeout: 20_000 })

    // Shrink viewport and verify ShortcutFloatButton stays completely on-screen
    await page.setViewportSize({ width: 640, height: 420 })
    await expect.poll(async () => {
      const box = await floatBtn.boundingBox()
      if (!box) return false
      return box.x >= 0 && box.y >= 0 && box.x + box.width <= 640 && box.y + box.height <= 420
    }).toBe(true)

    // Persisted localStorage coordinates must not be overwritten by transient shrink
    const storedAfterShrink = await page.evaluate(() => localStorage.getItem('officeagentic-shortcut-position'))
    expect(storedAfterShrink).toBe(JSON.stringify(initialStored))

    // Open ShortcutSettingsPanel and verify filter input height is ~32px (h-8)
    await page.setViewportSize({ width: 1024, height: 720 })
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    await floatBtn.click()
    const filterInput = page.getByTestId('shortcut-settings-filter')
    await expect(filterInput).toBeVisible({ timeout: 15_000 })
    const inputBox = await filterInput.boundingBox()
    expect(inputBox).not.toBeNull()
    expect(inputBox!.height).toBeGreaterThanOrEqual(28)
    expect(inputBox!.height).toBeLessThanOrEqual(36)
  })

  test('TableInsertGrid closes dropdown on insert and omits disabled Edit table stub', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(45_000))
    await installDesktopMock(page, {
      activeFile: '/mock/notes.md',
      fileContent: '# Table Demo\n\nParagraph text.\n',
    })
    await page.setViewportSize({ width: 1280, height: 760 })
    await page.goto('/')

    const tableMenuTrigger = page.getByTestId('notepad-table-menu')
    await expect(tableMenuTrigger).toBeVisible()
    await tableMenuTrigger.click()

    const grid = page.getByRole('grid')
    await expect(grid).toBeVisible()

    // No hardcoded disabled Edit table stub in the menu
    await expect(page.locator('[role="menuitem"][aria-disabled="true"]')).toHaveCount(0)
    await expect(page.getByRole('menuitem', { name: /edit table/i })).toHaveCount(0)

    // Clicking a 2x2 cell inserts the table and closes the dropdown menu
    await grid.locator('button').nth(6).click()
    await expect(grid).toBeHidden()
    await expect(tableMenuTrigger).toHaveAttribute('data-state', 'closed')
  })

  test('usePopover clamps without overlapping trigger and dismisses on scroll-out', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(45_000))
    const providers = Array.from({ length: 14 }, (_, i) => ({
      id: `provider-${i + 1}`,
      name: `Provider ${i + 1}`,
      api: `https://api.example${i + 1}.com/v1`,
      npm: '',
      env: [],
      protocol: 'openaiCompatible',
      models: [{ id: `model-${i + 1}`, name: `Model ${i + 1}` }],
      isCustom: false,
      isLocal: true,
    }))
    await installDesktopMock(page, { providers })
    await page.setViewportSize({ width: 1024, height: 340 })
    await page.goto('/')

    // Open New Agent dialog via app-menu event
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('app-menu:new-agent'))
    })
    const trigger = page.getByTestId('agent-provider-select')
    await expect(trigger).toBeVisible()

    await trigger.scrollIntoViewIfNeeded()
    await trigger.click()

    const menu = page.getByTestId('agent-provider-menu')
    await expect(menu).toBeVisible()

    const [triggerBox, menuBox] = await Promise.all([trigger.boundingBox(), menu.boundingBox()])
    expect(triggerBox).not.toBeNull()
    expect(menuBox).not.toBeNull()
    const overlapsTrigger = menuBox!.y < triggerBox!.y + triggerBox!.height
      && menuBox!.y + menuBox!.height > triggerBox!.y
    expect(overlapsTrigger).toBe(false)
    expect(menuBox!.y).toBeGreaterThanOrEqual(0)
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(340)

    // Scroll dialog body until trigger leaves viewport -> popover auto-dismisses
    await page.evaluate(() => {
      const body = document.querySelector<HTMLElement>('[data-testid="agent-config-dialog-body"]')
      const btn = document.querySelector<HTMLElement>('[data-testid="agent-provider-select"]')
      if (body && btn) {
        const spacer = document.createElement('div')
        spacer.style.height = '1200px'
        body.appendChild(spacer)
        body.scrollTop = 900
        body.dispatchEvent(new Event('scroll'))
      }
    })
    await expect(menu).toBeHidden()
  })

  test('AgentProviderPicker resets search query on select, outside click, Escape, and trigger toggle close', async ({ page }) => {
    const providers = [
      {
        id: 'openai',
        name: 'OpenAI',
        api: 'https://api.openai.com/v1',
        npm: '',
        env: [],
        protocol: 'openaiCompatible',
        models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
        isCustom: false,
        isLocal: true,
      },
      {
        id: 'deepseek',
        name: 'DeepSeek',
        api: 'https://api.deepseek.com/v1',
        npm: '',
        env: [],
        protocol: 'openaiCompatible',
        models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
        isCustom: false,
        isLocal: true,
      },
      {
        id: 'anthropic',
        name: 'Anthropic',
        api: 'https://api.anthropic.com/v1',
        npm: '',
        env: [],
        protocol: 'anthropic',
        models: [{ id: 'claude-3-7-sonnet', name: 'Claude 3.7 Sonnet' }],
        isCustom: false,
        isLocal: true,
      },
    ]
    await installDesktopMock(page, { providers })
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/')

    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('app-menu:new-agent'))
    })

    const trigger = page.getByTestId('agent-provider-select')
    const menu = page.getByTestId('agent-provider-menu')
    const search = page.getByTestId('agent-provider-search')
    const options = menu.locator('[role="option"]')

    await expect(trigger).toBeVisible()

    // (a) Select an option after filtering -> reopen shows empty search and all providers
    await trigger.click()
    await expect(menu).toBeVisible()
    await search.fill('deepseek')
    await expect(options).toHaveCount(1)
    await page.getByTestId('agent-provider-option-deepseek').click()
    await expect(menu).toBeHidden()

    await trigger.click()
    await expect(menu).toBeVisible()
    await expect(search).toHaveValue('')
    await expect(options).toHaveCount(3)

    // (b) Click outside popover after filtering -> reopen shows empty search and all providers
    await search.fill('deepseek')
    await expect(options).toHaveCount(1)
    await page.mouse.click(10, 10)
    await expect(menu).toBeHidden()

    await trigger.click()
    await expect(menu).toBeVisible()
    await expect(search).toHaveValue('')
    await expect(options).toHaveCount(3)

    // (c) Press Escape after filtering -> reopen shows empty search and all providers
    await search.fill('deepseek')
    await expect(options).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()

    await trigger.click()
    await expect(menu).toBeVisible()
    await expect(search).toHaveValue('')
    await expect(options).toHaveCount(3)

    // (d) Click trigger button to close after filtering -> reopen shows empty search and all providers
    await search.fill('deepseek')
    await expect(options).toHaveCount(1)
    await trigger.click()
    await expect(menu).toBeHidden()

    await trigger.click()
    await expect(menu).toBeVisible()
    await expect(search).toHaveValue('')
    await expect(options).toHaveCount(3)
  })

  test('PdfToolbar popup clamps in short viewport and dismisses when trigger scrolls out', async ({ page }) => {
    test.setTimeout(e2eTestTimeout(60_000))
    const pdfBytes = await buildMinimalPdfBytes()
    await installDesktopMock(page, {
      activeFile: '/mock/sample.pdf',
      pdfBytes,
    })
    await page.setViewportSize({ width: 960, height: 260 })
    await page.goto('/')

    const editModeBtn = page.getByTestId('pdf-edit-mode')
    await expect(editModeBtn).toBeVisible()
    await expect(editModeBtn).toBeEnabled()
    await editModeBtn.click()

    const fontSizeTrigger = page.getByTestId('pdf-font-size')
    await expect(fontSizeTrigger).toBeVisible()
    await fontSizeTrigger.click()

    const fontSizeMenu = page.getByTestId('pdf-font-size-menu')
    await expect(fontSizeMenu).toBeVisible()

    const [triggerBox, menuBox] = await Promise.all([
      fontSizeTrigger.boundingBox(),
      fontSizeMenu.boundingBox(),
    ])
    expect(triggerBox).not.toBeNull()
    expect(menuBox).not.toBeNull()
    const overlapsTrigger = menuBox!.y < triggerBox!.y + triggerBox!.height
      && menuBox!.y + menuBox!.height > triggerBox!.y
    expect(overlapsTrigger).toBe(false)
    expect(menuBox!.y).toBeGreaterThanOrEqual(0)
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(260)

    // Scroll trigger outside viewport -> popup auto-dismisses
    await page.evaluate(() => {
      const btn = document.querySelector<HTMLElement>('[data-testid="pdf-font-size"]')
      if (btn) {
        btn.style.transform = 'translateX(-2000px)'
        window.dispatchEvent(new Event('scroll'))
      }
    })
    await expect(fontSizeMenu).toBeHidden()
  })
})
