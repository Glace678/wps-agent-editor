import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createMinimalPagedDocx(1)
const MINIMAL_PDF_BASE64 = 'JVBERi0xLjcKJcK1wrYKJSBXcml0dGVuIGJ5IE11UERGIDEuMjguMQoKMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFIvSW5mbzw8L1Byb2R1Y2VyKE11UERGIDEuMjguMSk+Pj4+CmVuZG9iagoKMiAwIG9iago8PC9UeXBlL1BhZ2VzL0NvdW50IDEvS2lkc1s0IDAgUl0+PgplbmRvYmoKCjMgMCBvYmoKPDw+PgplbmRvYmoKCjQgMCBvYmoKPDwvVHlwZS9QYWdlL01lZGlhQm94WzAgMCAzMDAgNDAwXS9Sb3RhdGUgMC9SZXNvdXJjZXMgMyAwIFIvUGFyZW50IDIgMCBSPj4KZW5kb2JqCgp4cmVmCjAgNQowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwNDIgMDAwMDAgbiAKMDAwMDAwMDEyMCAwMDAwMCBuIAowMDAwMDAwMTcyIDAwMDAwIG4gCjAwMDAwMDAxOTMgMDAwMDAgbiAKCnRyYWlsZXIKPDwvU2l6ZSA1L1Jvb3QgMSAwIFI+PgpzdGFydHhyZWYKMjg0CiUlRU9GCg=='

type MockProvider = {
  id: string
  name: string
  api: string
  npm: string
  env: string[]
  protocol: string
  models: Array<{ id: string; name: string }>
  defaultModel: string
  isCustom: boolean
  isLocal: boolean
}

const DEFAULT_MOCK_PROVIDERS: MockProvider[] = [{
  id: 'ollama',
  name: 'Ollama',
  api: 'http://127.0.0.1:11434/v1',
  npm: '',
  env: [],
  protocol: 'openaiCompatible',
  models: [{ id: 'test-model', name: 'Test Model' }],
  defaultModel: 'test-model',
  isCustom: false,
  isLocal: true,
}]

async function installDesktopMock(
  page: Page,
  options: {
    openWordDoc?: boolean
    openPdfDoc?: boolean
    openTextDoc?: { path: string; content: string }
    providers?: MockProvider[]
  } = {},
): Promise<void> {
  const bytes = options.openWordDoc
    ? Array.from(await docxBytesPromise)
    : options.openPdfDoc
      ? Array.from(Buffer.from(MINIMAL_PDF_BASE64, 'base64'))
      : []
  const textDoc = options.openTextDoc ?? null
  const providers = options.providers ?? DEFAULT_MOCK_PROVIDERS
  await page.addInitScript(({ rawBytes, openWordDoc, openPdfDoc, openTextDoc, mockProviders }: {
    rawBytes: number[]
    openWordDoc: boolean
    openPdfDoc: boolean
    openTextDoc: { path: string; content: string } | null
    mockProviders: MockProvider[]
  }) => {
    const saveCalls: string[] = []
    const printCalls: number[] = []
    const textBytes = openTextDoc ? Array.from(new TextEncoder().encode(openTextDoc.content)) : []
    Object.assign(window, {
      __WAE_MODAL_SHORTCUT_LOG__: { saveCalls, printCalls },
      print: () => { printCalls.push(Date.now()) },
    })
    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const agents = [
      {
        id: 'director',
        name: 'Director',
        role: 'Lead',
        systemPrompt: '',
        providerId: 'ollama',
        model: 'test-model',
        reasoning: null,
        color: '#2563eb',
        enabled: true,
        description: null,
      },
      {
        id: 'peer',
        name: 'Peer',
        role: 'Reviewer',
        systemPrompt: '',
        providerId: 'ollama',
        model: 'test-model',
        reasoning: null,
        color: '#16a34a',
        enabled: true,
        description: null,
      },
    ]
    const invoke = async (command: string): Promise<unknown> => {
      switch (command) {
        case 'plugin:event|listen':
          return 1
        case 'plugin:event|unlisten':
          return null
        case 'files_get_home':
          return { path: '/mock/home', grantId: 'home-grant' }
        case 'files_session_load':
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: openWordDoc
              ? [{ path: '/mock/modal-test.docx', grantId: 'word-grant' }]
              : openPdfDoc
                ? [{ path: '/mock/modal-test.pdf', grantId: 'pdf-grant' }]
                : openTextDoc
                  ? [{ path: openTextDoc.path, grantId: 'text-grant' }]
                  : [],
            activeFile: openWordDoc
              ? '/mock/modal-test.docx'
              : openPdfDoc
                ? '/mock/modal-test.pdf'
                : openTextDoc
                  ? openTextDoc.path
                  : null,
          }
        case 'files_stat':
          if (openTextDoc) {
            return {
              exists: true,
              size: textBytes.length,
              modifiedAt: 1_788_825_600_000,
              createdAt: 1_788_825_600_000,
              extension: 'txt',
            }
          }
          return {
            exists: true,
            size: rawBytes.length,
            modifiedAt: 1_788_825_600_000,
            createdAt: 1_788_825_600_000,
            extension: openPdfDoc ? 'pdf' : 'docx',
          }
        case 'documents_save_binary':
        case 'files_save_text':
          saveCalls.push(command)
          return { success: true, modifiedAt: 1_788_825_601_000 }
        case 'documents_prepare_word':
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
        case 'documents_read_file':
          return Uint8Array.from(openTextDoc ? textBytes : rawBytes)
        case 'files_read_text':
          return openTextDoc?.content ?? ''
        case 'agents_list':
          return agents
        case 'providers_list':
          return mockProviders
        case 'providers_auth_status':
          return {}
        case 'providers_detect_ollama':
          return { available: false, models: [] }
        case 'agents_conversations_import_codex':
          return {
            discovered: 0,
            imported: 0,
            updated: 0,
            skipped: 0,
            failed: 0,
            messages: 0,
            failures: [],
          }
        case 'files_list':
        case 'files_search':
        case 'files_get_recent':
        case 'agents_conversations_list':
        case 'documents_list_fonts':
        case 'app_take_startup_files':
        case 'app_take_recovery_notices':
          return []
        case 'files_session_save':
          return null
        default:
          return { success: true }
      }
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, {
    rawBytes: bytes,
    openWordDoc: Boolean(options.openWordDoc),
    openPdfDoc: Boolean(options.openPdfDoc),
    openTextDoc: textDoc,
    mockProviders: providers,
  })
}

test('AgentConfigDialog, CollaborationConfigDialog, and ProviderSettings trap focus, guard IME, and dismiss on Escape', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')

  // 1. AgentConfigDialog: portaled to document.body, focus trap, IME guard, Escape dismissal, focus restoration
  const newAgentBtn = page.getByTestId('agent-new')
  await newAgentBtn.waitFor({ timeout: 20_000 })
  await newAgentBtn.focus()
  await newAgentBtn.click()

  const agentDialog = page.locator('[role="dialog"][aria-modal="true"]')
  await expect(agentDialog).toHaveCount(1)
  await expect(agentDialog).toHaveAttribute('tabindex', '-1')
  await expect(page.getByTestId('agent-config-dialog-body')).toBeVisible()

  // Verify dialog is portaled directly under document.body (outside <aside>)
  const isPortaledOutsideAside = await agentDialog.evaluate(
    (el) => el.closest('aside') === null && document.body.contains(el),
  )
  expect(isPortaledOutsideAside).toBe(true)

  // Verify Tab and Shift+Tab stay trapped inside AgentConfigDialog
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Tab')
    const activeInside = await agentDialog.evaluate((el) => el.contains(document.activeElement))
    expect(activeInside).toBe(true)
  }
  await page.keyboard.press('Shift+Tab')
  const activeInsideAfterShiftTab = await agentDialog.evaluate((el) => el.contains(document.activeElement))
  expect(activeInsideAfterShiftTab).toBe(true)

  // Verify Escape during IME composition does NOT close AgentConfigDialog
  await page.evaluate(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }),
    )
  })
  await expect(agentDialog).toHaveCount(1)

  // Verify normal Escape closes AgentConfigDialog (before=1, after=0) and restores focus to trigger
  await page.keyboard.press('Escape')
  await expect(agentDialog).toHaveCount(0)
  const restoredToNewAgent = await newAgentBtn.evaluate((el) => document.activeElement === el)
  expect(restoredToNewAgent).toBe(true)

  // 2. CollaborationConfigDialog: nested rootAgentPopup Escape closes popover before parent modal
  const collabTrigger = page.getByTestId('collaboration-open')
  await collabTrigger.focus()
  await collabTrigger.click()

  const collabDialog = page.locator('form[role="dialog"][aria-modal="true"]')
  await expect(collabDialog).toHaveCount(1)
  await expect(collabDialog).toHaveAttribute('tabindex', '-1')

  // Open nested rootAgentPopup
  await page.getByTestId('collaboration-root-agent').click()
  const rootAgentMenu = page.getByTestId('collaboration-root-agent-menu')
  await expect(rootAgentMenu).toBeVisible()

  // First Escape closes popover only; parent modal stays open
  await page.keyboard.press('Escape')
  await expect(rootAgentMenu).toHaveCount(0)
  await expect(collabDialog).toHaveCount(1)

  // Second Escape closes parent CollaborationConfigDialog and restores focus
  await page.keyboard.press('Escape')
  await expect(collabDialog).toHaveCount(0)
  const restoredToCollab = await collabTrigger.evaluate((el) => document.activeElement === el)
  expect(restoredToCollab).toBe(true)

  // 3. ProviderSettings: Tab trap, Escape dismissal, focus restoration
  const providerTrigger = page.locator('aside button:has(svg.lucide-key)').first()
  await providerTrigger.focus()
  await providerTrigger.click()

  const providerDialog = page.locator('[role="dialog"][aria-modal="true"]')
  await expect(providerDialog).toHaveCount(1)
  await expect(providerDialog).toHaveAttribute('tabindex', '-1')

  await page.keyboard.press('Tab')
  const providerFocusInside = await providerDialog.evaluate((el) => el.contains(document.activeElement))
  expect(providerFocusInside).toBe(true)

  await page.keyboard.press('Escape')
  await expect(providerDialog).toHaveCount(0)
  const restoredToProvider = await providerTrigger.evaluate((el) => document.activeElement === el)
  expect(restoredToProvider).toBe(true)
})

test('WordInsertTableDialog traps focus and Enter on Cancel closes without inserting a table', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installDesktopMock(page, { openWordDoc: true })
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')

  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(300)

  // Open table picker dropdown from SuperDoc toolbar
  const tableToolbarBtn = page.getByRole('toolbar').getByRole('button', { name: /Table|表格/i }).first()
  await tableToolbarBtn.waitFor({ timeout: 15_000 })
  await tableToolbarBtn.click()

  const moreRowsBtn = page.locator('.word-table-picker button').last()
  await moreRowsBtn.waitFor({ timeout: 10_000 })
  await moreRowsBtn.click()

  const tableDialog = page.locator('[role="dialog"][aria-modal="true"][aria-labelledby="word-insert-table-title"]')
  await expect(tableDialog).toHaveCount(1)
  await expect(tableDialog).toHaveAttribute('tabindex', '-1')

  // Verify Tab wraps inside WordInsertTableDialog
  for (let i = 0; i < 8; i += 1) {
    await page.keyboard.press('Tab')
    const activeInside = await tableDialog.evaluate((el) => el.contains(document.activeElement))
    expect(activeInside).toBe(true)
  }

  const tablesBefore = await page.locator('.superdoc-page table').count()

  // Focus Cancel button and press Enter: must close dialog WITHOUT inserting a table
  const cancelBtn = tableDialog.locator('button').last()
  await cancelBtn.focus()
  await page.keyboard.press('Enter')

  await expect(tableDialog).toHaveCount(0)
  const tablesAfter = await page.locator('.superdoc-page table').count()
  expect(tablesAfter).toBe(tablesBefore)
})

test('ProviderSettings virtualizes provider rows, falls back to initials on broken logos, and cleans up resize on unmount', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const manyProviders: MockProvider[] = [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      api: 'https://api.deepseek.com/v1',
      npm: '',
      env: ['DEEPSEEK_API_KEY'],
      protocol: 'openaiCompatible',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      defaultModel: 'deepseek-chat',
      isCustom: false,
      isLocal: false,
    },
    {
      id: 'ollama',
      name: 'Ollama',
      api: 'http://127.0.0.1:11434/v1',
      npm: '',
      env: [],
      protocol: 'openaiCompatible',
      models: [{ id: 'test-model', name: 'Test Model' }],
      defaultModel: 'test-model',
      isCustom: false,
      isLocal: true,
    },
    ...Array.from({ length: 178 }, (_, index) => {
      const padded = String(index + 1).padStart(3, '0')
      return {
        id: `provider-${padded}`,
        name: `ZZ Provider ${padded}`,
        api: `https://provider-${padded}.example.com/v1`,
        npm: '',
        env: [],
        protocol: 'openaiCompatible',
        models: [{ id: `model-${padded}`, name: `Model ${padded}` }],
        defaultModel: `model-${padded}`,
        isCustom: false,
        isLocal: false,
      }
    }),
  ]

  // Force the ollama logo image to fail decoding while keeping HTTP 200 so
  // browser-acceptance runtimeSignals stays clean.
  await page.route('**/provider-logos/ollama.*', async (route) => {
    if (route.request().resourceType() !== 'image') {
      await route.continue()
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: Buffer.from('not-a-valid-image'),
    })
  })

  await installDesktopMock(page, { providers: manyProviders })
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')

  const providerTrigger = page.locator('aside button:has(svg.lucide-key)').first()
  await providerTrigger.waitFor({ timeout: 20_000 })
  await providerTrigger.click()

  const providerDialog = page.locator('[role="dialog"][aria-modal="true"]')
  await expect(providerDialog).toHaveCount(1)

  const deepseekRow = providerDialog.getByTestId('provider-option-deepseek')
  await expect(deepseekRow).toBeVisible()

  // 1. Bounded rendered row count on modal open (180 total providers, only viewport + overscan mounted)
  const providerRows = providerDialog.locator('[data-testid^="provider-option-"]')
  const initialRowCount = await providerRows.count()
  expect(initialRowCount).toBeGreaterThan(0)
  expect(initialRowCount).toBeLessThan(50)

  // 2. Lazy image attributes on loaded provider logo + initials fallback on broken image error
  const deepseekImg = deepseekRow.locator('img')
  await expect(deepseekImg).toHaveCount(1)
  await expect(deepseekImg).toHaveAttribute('loading', 'lazy')
  await expect(deepseekImg).toHaveAttribute('decoding', 'async')

  const ollamaRow = providerDialog.getByTestId('provider-option-ollama')
  await expect(ollamaRow).toBeVisible()
  await expect(ollamaRow.locator('img')).toHaveCount(0)
  await expect(ollamaRow.locator('span').filter({ hasText: /^OL$/ })).toHaveCount(1)

  // Scrolling the Radix viewport mounts rows further down while keeping DOM count bounded
  const viewport = providerDialog.locator('[data-radix-scroll-area-viewport]').first()
  await viewport.evaluate((el) => {
    el.scrollTop = 3600
    el.dispatchEvent(new Event('scroll'))
  })
  await expect(providerDialog.getByTestId('provider-option-provider-095')).toBeVisible()
  const scrolledRowCount = await providerRows.count()
  expect(scrolledRowCount).toBeGreaterThan(0)
  expect(scrolledRowCount).toBeLessThan(50)

  // Search filtering still renders empty state on zero matches
  const searchInput = providerDialog.getByTestId('provider-search')
  await searchInput.fill('definitely-no-matching-provider-xyz')
  await expect(providerDialog.getByTestId('provider-search-empty')).toBeVisible()
  await expect(providerRows).toHaveCount(0)
  await searchInput.fill('')
  await expect(providerDialog.getByTestId('provider-search-empty')).toHaveCount(0)

  // 3. Unmounting mid-drag restores document.body.style.cursor and userSelect
  const resizer = providerDialog.getByTestId('provider-list-resizer')
  await resizer.evaluate((el) => {
    el.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      isPrimary: true,
      pointerId: 1,
      clientX: 224,
    }))
  })
  const midDragStyles = await page.evaluate(() => ({
    cursor: document.body.style.cursor,
    userSelect: document.body.style.userSelect,
  }))
  expect(midDragStyles).toEqual({ cursor: 'col-resize', userSelect: 'none' })

  await page.keyboard.press('Escape')
  await expect(providerDialog).toHaveCount(0)

  const afterUnmountStyles = await page.evaluate(() => ({
    cursor: document.body.style.cursor,
    userSelect: document.body.style.userSelect,
  }))
  expect(afterUnmountStyles).toEqual({ cursor: '', userSelect: '' })
})

test('ShortcutSettingsModal releases Tab and Shift+Tab navigation across recorder inputs without mutating overrides', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')

  const openShortcutsBtn = page.getByTestId('open-shortcut-settings-empty')
  await openShortcutsBtn.waitFor({ timeout: 20_000 })
  await openShortcutsBtn.click()

  const panel = page.getByTestId('shortcut-settings-panel')
  await expect(panel).toBeVisible({ timeout: 10_000 })
  const dialog = page.locator('section[role="dialog"][aria-modal="true"]')
  await expect(dialog).toHaveCount(1)

  const recorders = panel.locator('input[data-shortcut-recorder]')
  await expect(recorders.first()).toBeVisible()
  const firstRecorder = recorders.nth(0)
  const secondRecorder = recorders.nth(1)
  const firstDefaultValue = await firstRecorder.inputValue()
  const secondDefaultValue = await secondRecorder.inputValue()

  // 1. Focus first recorder input -> enters recording mode; Tab moves focus to second recorder without writing overrides.
  await firstRecorder.focus()
  await expect(firstRecorder).toHaveAttribute('data-recording', 'true')
  await page.keyboard.press('Tab')
  await expect(secondRecorder).toBeFocused()
  await expect(firstRecorder).toHaveAttribute('data-recording', 'false')
  await expect(firstRecorder).toHaveValue(firstDefaultValue)
  const overridesAfterTab = await page.evaluate(() => localStorage.getItem('office-shortcut-overrides'))
  expect(overridesAfterTab).toBeNull()

  // 2. Hold Shift first (latching Shift) then press Tab -> moves focus back to first recorder without mutating overrides.
  await page.keyboard.down('Shift')
  await page.keyboard.press('Tab')
  await page.keyboard.up('Shift')
  await expect(firstRecorder).toBeFocused()
  await expect(secondRecorder).toHaveAttribute('data-recording', 'false')
  await expect(secondRecorder).toHaveValue(secondDefaultValue)
  const overridesAfterShiftTab = await page.evaluate(() => localStorage.getItem('office-shortcut-overrides'))
  expect(overridesAfterShiftTab).toBeNull()

  // 3. Modal focus trap wraps Tab from the last control back inside the dialog.
  const doneButton = panel.locator('button').last()
  await doneButton.focus()
  await page.keyboard.press('Tab')
  const wrappedInsideDialog = await dialog.evaluate((el) => el.contains(document.activeElement))
  expect(wrappedInsideDialog).toBe(true)

  // 4. Escape cancels recording on a focused recorder input without closing ShortcutSettingsModal.
  await firstRecorder.focus()
  await expect(firstRecorder).toHaveAttribute('data-recording', 'true')
  await page.keyboard.press('Escape')
  await expect(firstRecorder).toHaveAttribute('data-recording', 'false')
  await expect(panel).toBeVisible()

  // 5. Valid chord (Ctrl+Shift+K) still records and persists cleanly.
  await firstRecorder.focus()
  await page.keyboard.press('Control+Shift+K')
  await expect(firstRecorder).toHaveValue('Ctrl+Shift+K')
  const overridesAfterValidChord = await page.evaluate(() => localStorage.getItem('office-shortcut-overrides'))
  expect(overridesAfterValidChord).toContain('Ctrl+Shift+K')

  if (process.env.WAE_SHORTCUT_TAB_SCREENSHOT_PATH) {
    await page.screenshot({ path: process.env.WAE_SHORTCUT_TAB_SCREENSHOT_PATH })
  }
})

test('open modal over active Word document blocks global Office shortcuts and resumes after closing', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installDesktopMock(page, { openWordDoc: true })
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')

  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(300)

  // Open ProviderSettings modal over the active Word document
  const providerTrigger = page.locator('aside button:has(svg.lucide-key)').first()
  await providerTrigger.click()

  const modal = page.locator('[role="dialog"][aria-modal="true"]')
  await expect(modal).toHaveCount(1)

  // Press global Office shortcuts while focus is inside the modal
  await page.keyboard.press('Control+w')
  await page.keyboard.press('Control+s')
  await page.keyboard.press('Control+p')
  await page.keyboard.press('Control+n')

  // Also test with focus moved outside the modal (e.g. document.body)
  await page.evaluate(() => {
    ;(document.activeElement as HTMLElement | null)?.blur()
    document.body.focus()
  })
  await page.keyboard.press('Control+w')
  await page.keyboard.press('Control+s')
  await page.keyboard.press('Control+p')
  await page.keyboard.press('Control+n')

  await page.waitForTimeout(200)

  // Modal and Word document must remain intact; no save or print fired
  await expect(modal).toHaveCount(1)
  await expect(page.locator('.superdoc-page').first()).toBeVisible()
  const log = await page.evaluate(
    () => (window as unknown as { __WAE_MODAL_SHORTCUT_LOG__: { saveCalls: string[]; printCalls: number[] } }).__WAE_MODAL_SHORTCUT_LOG__,
  )
  expect(log.saveCalls).toEqual([])
  expect(log.printCalls).toEqual([])

  // Close the modal with Escape and confirm global Office shortcuts resume immediately
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)

  await page.keyboard.press('Control+w')
  await expect(page.locator('.superdoc-page')).toHaveCount(0)
})

test('open modal over active PDF document blocks PDF shortcuts even when focus is outside, and resumes after closing', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installDesktopMock(page, { openPdfDoc: true })
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')

  const pdfToolbar = page.getByTestId('pdf-toolbar')
  await pdfToolbar.waitFor({ timeout: 30_000 })
  const zoomResetBtn = page.getByTestId('pdf-zoom-reset')
  await expect(zoomResetBtn).toBeVisible()
  const initialZoomText = (await zoomResetBtn.textContent())?.trim() ?? ''

  // Open ProviderSettings modal over the active PDF document
  const providerTrigger = page.locator('aside button:has(svg.lucide-key)').first()
  await providerTrigger.click()

  const modal = page.locator('[role="dialog"][aria-modal="true"]')
  await expect(modal).toHaveCount(1)

  // Move focus outside the modal to simulate a non-focus-stealing modal overlay
  await page.evaluate(() => {
    ;(document.activeElement as HTMLElement | null)?.blur()
    document.body.focus()
  })

  // Press PDF shortcuts (Ctrl+F, Ctrl+Shift+R, Ctrl+=) and global Ctrl+W while modal is open
  await page.keyboard.press('Control+f')
  await page.keyboard.press('Control+Shift+R')
  await page.keyboard.press('Control+=')
  await page.keyboard.press('Control+w')
  await page.waitForTimeout(200)

  await expect(modal).toHaveCount(1)
  await expect(pdfToolbar).toBeVisible()
  await expect(page.getByTestId('pdf-find-bar')).toHaveCount(0)
  await expect(zoomResetBtn).toHaveText(initialZoomText)

  // Close modal via Escape and verify PDF shortcuts resume immediately
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)

  await page.keyboard.press('Control+f')
  await expect(page.getByTestId('pdf-find-bar')).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(page.getByTestId('pdf-find-bar')).toHaveCount(0)

  await page.keyboard.press('Control+=')
  await expect(zoomResetBtn).not.toHaveText(initialZoomText)
})

test('NotepadSettingsPage traps Tab/Shift+Tab, dismisses on Escape with exit animation, and restores focus', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installDesktopMock(page, {
    openTextDoc: { path: '/mock/notepad-settings.txt', content: 'hello notepad settings\n' },
  })
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')

  const settingsTrigger = page.getByTestId('notepad-settings-button')
  await settingsTrigger.waitFor({ state: 'visible', timeout: 30_000 })
  await settingsTrigger.focus()
  await settingsTrigger.click()

  const settingsDialog = page.getByTestId('notepad-settings-page')
  await expect(settingsDialog).toHaveCount(1)
  await expect(settingsDialog).toHaveAttribute('role', 'dialog')
  await expect(settingsDialog).toHaveAttribute('aria-modal', 'true')
  await expect(settingsDialog).toHaveAttribute('tabindex', '-1')

  // Initial focus lands on the dialog container via useModalDialog({ initialFocus: 'container' })
  const containerFocused = await settingsDialog.evaluate((el) => document.activeElement === el)
  expect(containerFocused).toBe(true)

  // Verify Tab wraps from last visible control back to first, and stays inside the dialog
  const visibleCount = await settingsDialog.evaluate((container) => {
    const selector = [
      'a[href]',
      'button:not([disabled])',
      'input:not([disabled]):not([type="hidden"])',
      'select:not([disabled])',
      'textarea:not([disabled])',
      '[tabindex]:not([tabindex="-1"])',
    ].join(',')
    return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter((el) =>
      typeof el.checkVisibility === 'function' ? el.checkVisibility({ checkVisibilityCSS: true }) : true,
    ).length
  })
  expect(visibleCount).toBeGreaterThan(2)

  // Tab from container into first control, then Shift+Tab wraps to last control
  await page.keyboard.press('Tab')
  const firstActive = await settingsDialog.evaluate((el) => {
    const firstBtn = el.querySelector<HTMLElement>('button.notepad-settings-back')
    return document.activeElement === firstBtn
  })
  expect(firstActive).toBe(true)

  await page.keyboard.press('Shift+Tab')
  const wrappedToLast = await settingsDialog.evaluate((container) => {
    const selector = [
      'a[href]',
      'button:not([disabled])',
      'input:not([disabled]):not([type="hidden"])',
      'select:not([disabled])',
      'textarea:not([disabled])',
      '[tabindex]:not([tabindex="-1"])',
    ].join(',')
    const visible = Array.from(container.querySelectorAll<HTMLElement>(selector)).filter((el) =>
      typeof el.checkVisibility === 'function' ? el.checkVisibility({ checkVisibilityCSS: true }) : true,
    )
    return document.activeElement === visible[visible.length - 1]
  })
  expect(wrappedToLast).toBe(true)

  // Tab from last control wraps back to first control
  await page.keyboard.press('Tab')
  const wrappedBackToFirst = await settingsDialog.evaluate((el) => {
    const firstBtn = el.querySelector<HTMLElement>('button.notepad-settings-back')
    return document.activeElement === firstBtn
  })
  expect(wrappedBackToFirst).toBe(true)

  // Cycle more Tabs than visible controls to confirm focus never escapes
  for (let i = 0; i < visibleCount + 2; i += 1) {
    await page.keyboard.press('Tab')
    const activeInside = await settingsDialog.evaluate((el) => el.contains(document.activeElement))
    expect(activeInside).toBe(true)
  }

  // Verify Escape during IME composition does NOT close NotepadSettingsPage
  await page.evaluate(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }),
    )
  })
  await expect(settingsDialog).toHaveCount(1)

  // Track exit animation on the dialog section, then dismiss with Escape even if focus is outside TextEditor
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="notepad-settings-page"]') as HTMLElement | null
    if (!el) return
    const origAnimate = el.animate.bind(el)
    ;(window as unknown as { __NOTEPAD_EXIT_ANIM_COUNT__?: number }).__NOTEPAD_EXIT_ANIM_COUNT__ = 0
    el.animate = (...args: Parameters<HTMLElement['animate']>) => {
      ;(window as unknown as { __NOTEPAD_EXIT_ANIM_COUNT__?: number }).__NOTEPAD_EXIT_ANIM_COUNT__! += 1
      return origAnimate(...args)
    }
  })

  // Move focus outside TextEditor (to left sidebar search input, without opening a tooltip)
  // and press Escape: document-level useModalDialog handler still closes NotepadSettingsPage.
  const outsideFocusTarget = page.getByRole('textbox', { name: /Search files|搜索文件/i })
  await expect(outsideFocusTarget).toBeVisible()
  await outsideFocusTarget.focus()

  await page.keyboard.press('Escape')
  await expect(settingsDialog).toHaveCount(0)

  const exitAnimCount = await page.evaluate(
    () => (window as unknown as { __NOTEPAD_EXIT_ANIM_COUNT__?: number }).__NOTEPAD_EXIT_ANIM_COUNT__ ?? 0,
  )
  expect(exitAnimCount).toBe(1)

  // Focus is restored to the settings trigger button after unmount
  const restoredToTrigger = await settingsTrigger.evaluate((el) => document.activeElement === el)
  expect(restoredToTrigger).toBe(true)

  // Also verify prefers-reduced-motion: reduce closes immediately and restores focus
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await settingsTrigger.focus()
  await settingsTrigger.click()
  await expect(settingsDialog).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(settingsDialog).toHaveCount(0)
  const restoredWithReducedMotion = await settingsTrigger.evaluate((el) => document.activeElement === el)
  expect(restoredWithReducedMotion).toBe(true)
})
