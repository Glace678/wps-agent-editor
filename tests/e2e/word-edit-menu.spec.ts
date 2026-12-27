import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createMinimalPagedDocx(2)

interface WordEditMockWindow extends Window {
  __WAE_SAVED_DOCX_BYTES__?: number[] | null
  __WAE_MOCK_CLIPBOARD__?: { text: string }
}

async function installWordEditMenuMock(page: Page, initialBytes: number[]): Promise<void> {
  await page.addInitScript((rawBytes: number[]) => {
    let currentBytes = Uint8Array.from(rawBytes)
    let modifiedAt = 1_788_825_600_000
    let callbackSeq = 0
    let listenerSeq = 0
    const callbacks = new Map<number, (payload: unknown) => void>()
    const eventListeners = new Map<string, Array<{ id: number; handlerId: number }>>()

    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }

    const emitEvent = (eventName: string, payload: unknown = null) => {
      const entries = eventListeners.get(eventName) ?? []
      for (const entry of entries) {
        const cb = callbacks.get(entry.handlerId)
        cb?.({ event: eventName, id: entry.id, payload })
      }
    }

    // Deterministic in-page clipboard mock so headless Chromium tests can verify
    // Copy, Cut, and Paste through navigator.clipboard without OS permission flakes.
    const clipboardState = { text: '' }
    Object.assign(window, { __WAE_MOCK_CLIPBOARD__: clipboardState })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: async () => clipboardState.text,
        writeText: async (value: string) => {
          clipboardState.text = String(value)
        },
      },
    })

    const invoke = async (command: string, args?: unknown): Promise<unknown> => {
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
        if (list) {
          eventListeners.set(eventName, list.filter((entry) => entry.id !== id))
        }
        return null
      }
      if (command === 'app_menu_perform') {
        const action = typeof record?.action === 'string' ? record.action : ''
        if (action) {
          // Match Tauri's directed event emission: window.emit_to(..., "menu:{action}", ())
          emitEvent(`menu:${action}`, null)
        }
        return { success: true }
      }
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/edit-menu-test.docx', grantId: 'word-grant' }],
          activeFile: '/mock/edit-menu-test.docx',
        }
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: currentBytes.length,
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
          Uint8Array.from(currentBytes),
        )
      }
      if (command === 'documents_read_file') return Uint8Array.from(currentBytes)
      if (command === 'documents_save_binary') {
        const saved = args instanceof Uint8Array
          ? Uint8Array.from(args)
          : Array.isArray(args)
            ? Uint8Array.from(args as number[])
            : new Uint8Array()
        currentBytes = saved
        modifiedAt += 1000
        Object.assign(window, { __WAE_SAVED_DOCX_BYTES__: Array.from(saved) })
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
      __WAE_SAVED_DOCX_BYTES__: null,
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback: (cb: (payload: unknown) => void) => {
          const id = ++callbackSeq
          callbacks.set(id, cb)
          return id
        },
        unregisterCallback(id: number) {
          callbacks.delete(id)
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener() {},
      },
    })
  }, initialBytes)
}

async function clickFirstWordLine(page: Page): Promise<void> {
  const firstLine = await page.evaluate(() => {
    const line = document.querySelector<HTMLElement>('.superdoc-line')
    if (!line) return null
    const rect = line.getBoundingClientRect()
    return { x: rect.left + Math.min(80, rect.width / 2), y: rect.top + rect.height / 2 }
  })
  expect(firstLine).not.toBeNull()
  if (!firstLine) return
  await page.mouse.click(firstLine.x, firstLine.y)
  await page.locator('.presentation-editor__selection-caret').first().waitFor({ timeout: 10_000 })
  await page.waitForTimeout(100)
}

async function clickEditMenuItem(
  page: Page,
  action: 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'select-all',
): Promise<void> {
  await page.getByTestId('app-menu-edit').click()
  await page.getByTestId(`app-menu-action-${action}`).click()
}

async function readProseMirrorText(page: Page): Promise<string> {
  return page.evaluate(() => document.querySelector('.ProseMirror')?.textContent ?? '')
}

test('routes top Edit menu actions (Undo, Redo, Select All, Copy, Cut, Paste) to SuperDoc and persists to DOCX', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const initialBytes = Array.from(await docxBytesPromise)
  await installWordEditMenuMock(page, initialBytes)
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(500)

  await clickFirstWordLine(page)

  // 1. Type text, then Undo and Redo via top Edit menu.
  const typedMarker = 'MENU_UNDO_MARKER'
  await page.keyboard.type(typedMarker, { delay: 12 })
  await expect.poll(() => readProseMirrorText(page)).toContain(typedMarker)

  await clickEditMenuItem(page, 'undo')
  await expect.poll(() => readProseMirrorText(page)).not.toContain(typedMarker)

  // Focus should return to ProseMirror after Edit -> Undo.
  const focusedAfterUndo = await page.evaluate(() => Boolean(document.activeElement?.closest('.ProseMirror')))
  expect(focusedAfterUndo).toBe(true)

  await clickEditMenuItem(page, 'redo')
  await expect.poll(() => readProseMirrorText(page)).toContain(typedMarker)

  // 2. Keyboard shortcuts Ctrl+Z and Ctrl+Y still work without regression.
  await page.keyboard.press('Control+z')
  await expect.poll(() => readProseMirrorText(page)).not.toContain(typedMarker)
  await page.keyboard.press('Control+y')
  await expect.poll(() => readProseMirrorText(page)).toContain(typedMarker)

  // 3. Edit -> Paste inserts clipboard text into ProseMirror.
  const pastedMarker = 'MENU_PASTE_MARKER'
  await page.evaluate((text) => {
    const win = window as WordEditMockWindow
    if (win.__WAE_MOCK_CLIPBOARD__) win.__WAE_MOCK_CLIPBOARD__.text = text
  }, pastedMarker)

  await clickEditMenuItem(page, 'paste')
  await expect.poll(() => readProseMirrorText(page)).toContain(pastedMarker)
  const pastedAt = Date.now()

  if (process.env.WAE_EDIT_MENU_SCREENSHOT_PATH) {
    await page.screenshot({ path: process.env.WAE_EDIT_MENU_SCREENSHOT_PATH })
  }

  // 4. Edit -> Select All selects document text inside ProseMirror, then Edit -> Copy copies it.
  await clickEditMenuItem(page, 'select-all')
  await expect.poll(() => page.evaluate(() => {
    const sel = window.getSelection()
    return (sel?.toString() ?? '').length
  })).toBeGreaterThan(20)

  await page.evaluate(() => {
    const win = window as WordEditMockWindow
    if (win.__WAE_MOCK_CLIPBOARD__) win.__WAE_MOCK_CLIPBOARD__.text = ''
  })
  await clickEditMenuItem(page, 'copy')
  await page.waitForTimeout(150)

  // ProseMirror's history plugin defaults to newGroupDelay = 500ms and merges
  // adjacent transactions (such as Paste followed by Select All + Cut) into a
  // single undo step if they occur within 500ms. Ensure the group window has
  // elapsed so Edit -> Undo after Cut reliably restores the pasted content.
  const remainingGroupDelay = 600 - (Date.now() - pastedAt)
  if (remainingGroupDelay > 0) {
    await page.waitForTimeout(remainingGroupDelay)
  }

  // 5. Edit -> Cut removes selected text and Edit -> Undo restores it.
  await clickEditMenuItem(page, 'cut')
  await expect.poll(() => readProseMirrorText(page)).not.toContain(pastedMarker)

  await clickEditMenuItem(page, 'undo')
  await expect.poll(() => readProseMirrorText(page)).toContain(pastedMarker)
  await expect.poll(() => readProseMirrorText(page)).toContain(typedMarker)

  // 6. Save via File -> Save and verify saved DOCX XML contains menu-edited content.
  await page.getByTestId('app-menu-file').click()
  await page.getByTestId('app-menu-action-save').click()

  await expect.poll(() => page.evaluate(() => {
    const saved = (window as WordEditMockWindow).__WAE_SAVED_DOCX_BYTES__
    return Array.isArray(saved) ? saved.length : 0
  }), { timeout: 15_000 }).toBeGreaterThan(0)

  const savedBytes = await page.evaluate(() => (window as WordEditMockWindow).__WAE_SAVED_DOCX_BYTES__ ?? [])
  const zip = await JSZip.loadAsync(Uint8Array.from(savedBytes))
  const documentXml = await zip.file('word/document.xml')?.async('string')
  expect(documentXml).toBeTruthy()
  expect(documentXml).toContain(typedMarker)
  expect(documentXml).toContain(pastedMarker)

  // 7. Reopen the saved DOCX in a fresh page load and verify edits persisted cleanly.
  await installWordEditMenuMock(page, savedBytes)
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await expect.poll(() => readProseMirrorText(page)).toContain(typedMarker)
  await expect.poll(() => readProseMirrorText(page)).toContain(pastedMarker)
})

test('does not hijack top Edit menu actions when focus is inside an unrelated input', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const initialBytes = Array.from(await docxBytesPromise)
  await installWordEditMenuMock(page, initialBytes)
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(400)

  await clickFirstWordLine(page)
  const wordMarker = 'WORD_KEEP_INTACT'
  await page.keyboard.type(wordMarker, { delay: 12 })
  await expect.poll(() => readProseMirrorText(page)).toContain(wordMarker)

  // Inject an unrelated input simulating Agent Chat / Search input and type into it.
  await page.evaluate(() => {
    const panel = document.createElement('div')
    panel.setAttribute('data-panel', 'agent-assistant')
    panel.style.position = 'fixed'
    panel.style.right = '16px'
    panel.style.bottom = '16px'
    panel.style.zIndex = '50'
    const input = document.createElement('input')
    input.id = 'test-foreign-chat-input'
    panel.appendChild(input)
    document.body.appendChild(panel)
    input.focus()
  })
  await page.locator('#test-foreign-chat-input').click()
  await page.keyboard.type('chat draft', { delay: 10 })
  await expect(page.locator('#test-foreign-chat-input')).toHaveValue('chat draft')

  // Clicking Edit -> Paste must NOT paste into Word when focus belonged to the chat input.
  await page.evaluate(() => {
    const win = window as WordEditMockWindow
    if (win.__WAE_MOCK_CLIPBOARD__) win.__WAE_MOCK_CLIPBOARD__.text = 'CHAT_CLIPBOARD_ONLY'
  })
  await clickEditMenuItem(page, 'paste')
  await page.waitForTimeout(200)
  expect(await readProseMirrorText(page)).not.toContain('CHAT_CLIPBOARD_ONLY')
  expect(await readProseMirrorText(page)).toContain(wordMarker)

  // Clicking Edit -> Undo must NOT undo Word's text via SuperDoc's command bridge.
  await clickEditMenuItem(page, 'undo')
  await page.waitForTimeout(200)
  expect(await readProseMirrorText(page)).toContain(wordMarker)
})
