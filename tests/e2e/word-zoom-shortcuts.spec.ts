import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createMinimalPagedDocx(2)

async function installWordDesktopMock(page: Page): Promise<void> {
  const bytes = Array.from(await docxBytesPromise)
  await page.addInitScript((rawBytes: number[]) => {
    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/zoom-shortcuts.docx', grantId: 'word-grant' }],
          activeFile: '/mock/zoom-shortcuts.docx',
        }
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: rawBytes.length,
          modifiedAt: 1_788_825_600_000,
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
          Uint8Array.from(rawBytes),
        )
      }
      if (command === 'documents_read_file') return Uint8Array.from(rawBytes)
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

test('skips Word zoom shortcuts inside toolbar form inputs and IME composition, while allowing canvas zoom', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')

  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  const fontSizeInput = page.locator('.button-text-input--font-size').first()
  await fontSizeInput.waitFor({ state: 'visible', timeout: 15_000 })
  const zoomTrigger = page.getByTestId('word-zoom-trigger')
  await zoomTrigger.waitFor({ state: 'visible', timeout: 15_000 })

  const readZoomPercent = async (): Promise<number> => {
    const text = (await zoomTrigger.textContent()) ?? ''
    return Number(/\d+/.exec(text)?.[0] ?? Number.NaN)
  }

  await expect.poll(readZoomPercent, { timeout: 10_000 }).toBe(100)

  // Focus the toolbar font-size input and press zoom shortcuts: document zoom must stay at 100%.
  await fontSizeInput.click()
  await expect(fontSizeInput).toBeFocused()

  await page.keyboard.press('Control+=')
  await page.keyboard.press('Control+-')
  await page.keyboard.press('Control+0')
  await page.waitForTimeout(200)
  expect(await readZoomPercent()).toBe(100)

  // Focus the document canvas (ProseMirror).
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

  // During IME composition (both event.isComposing and active compositionstart/end session),
  // Ctrl+= must not be intercepted or change document zoom.
  const composingZoom = await page.evaluate(() => {
    const pm = document.querySelector<HTMLElement>('.ProseMirror')
    if (!pm) return null
    const ev = new KeyboardEvent('keydown', {
      key: '=',
      code: 'Equal',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
      isComposing: true,
    })
    pm.dispatchEvent(ev)
    return { defaultPrevented: ev.defaultPrevented }
  })
  expect(composingZoom).not.toBeNull()
  expect(composingZoom?.defaultPrevented).toBe(false)
  expect(await readZoomPercent()).toBe(100)

  const activeSessionZoom = await page.evaluate(() => {
    const pm = document.querySelector<HTMLElement>('.ProseMirror')
    if (!pm) return null
    pm.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: '' }))
    const ev = new KeyboardEvent('keydown', {
      key: '=',
      code: 'Equal',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
      isComposing: false,
    })
    pm.dispatchEvent(ev)
    pm.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '' }))
    return { defaultPrevented: ev.defaultPrevented }
  })
  expect(activeSessionZoom).not.toBeNull()
  expect(activeSessionZoom?.defaultPrevented).toBe(false)
  expect(await readZoomPercent()).toBe(100)

  // Ctrl+Shift+- must not trigger zoom out (must remain at 100%).
  await page.keyboard.press('Control+Shift+Minus')
  await page.waitForTimeout(200)
  expect(await readZoomPercent()).toBe(100)

  // Normal Ctrl+= on the document canvas must zoom to 110%.
  await page.keyboard.press('Control+=')
  await expect.poll(readZoomPercent, { timeout: 10_000 }).toBe(110)

  if (process.env.WAE_ZOOM_SHORTCUTS_SCREENSHOT_PATH) {
    await page.screenshot({ path: process.env.WAE_ZOOM_SHORTCUTS_SCREENSHOT_PATH })
  }

  // Verify Ctrl+- and Ctrl+0 still work on the document canvas.
  await page.keyboard.press('Control+-')
  await expect.poll(readZoomPercent, { timeout: 10_000 }).toBe(100)

  // Verify Ctrl+Shift+= (US keyboard '+') still zooms in via view.zoomIn.plus.
  await page.keyboard.press('Control+Shift+Equal')
  await expect.poll(readZoomPercent, { timeout: 10_000 }).toBe(110)

  await page.keyboard.press('Control+0')
  await expect.poll(readZoomPercent, { timeout: 10_000 }).toBe(100)
})

test('respects rebound Word zoom shortcuts and releases old default chords', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')

  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  const zoomTrigger = page.getByTestId('word-zoom-trigger')
  await zoomTrigger.waitFor({ state: 'visible', timeout: 15_000 })

  const readZoomPercent = async (): Promise<number> => {
    const text = (await zoomTrigger.textContent()) ?? ''
    return Number(/\d+/.exec(text)?.[0] ?? Number.NaN)
  }

  const focusDocumentCanvas = async (): Promise<void> => {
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

  await expect.poll(readZoomPercent, { timeout: 10_000 }).toBe(100)

  // Open Shortcut Settings modal and rebind view.zoomIn, view.zoomOut, view.zoomReset.
  await page.getByTestId('open-shortcut-settings').click()
  const panel = page.getByTestId('shortcut-settings-panel')
  await panel.waitFor({ state: 'visible', timeout: 15_000 })

  const rebindShortcut = async (bindingId: string, pressChord: string, expectedDisplay: string) => {
    const recorder = page.getByTestId(`shortcut-recorder-${bindingId}`)
    await recorder.scrollIntoViewIfNeeded()
    await recorder.click()
    await expect(recorder).toHaveAttribute('data-recording', 'true')
    await page.keyboard.press(pressChord)
    await expect(recorder).toHaveValue(expectedDisplay)
  }

  await rebindShortcut('view.zoomIn', 'Control+Alt+i', 'Ctrl+Alt+I')
  await rebindShortcut('view.zoomOut', 'Control+Alt+o', 'Ctrl+Alt+O')
  await rebindShortcut('view.zoomReset', 'Control+Alt+r', 'Ctrl+Alt+R')

  // Close the modal and refocus the Word document canvas.
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await focusDocumentCanvas()

  // Old default chords Ctrl+= and Ctrl+- must no longer trigger zoom.
  await page.keyboard.press('Control+=')
  await page.keyboard.press('Control+-')
  await page.keyboard.press('Control+Shift+Minus')
  await page.waitForTimeout(200)
  expect(await readZoomPercent()).toBe(100)

  // New custom zoomIn chord must zoom to 110%.
  await page.keyboard.press('Control+Alt+i')
  await expect.poll(readZoomPercent, { timeout: 10_000 }).toBe(110)

  // Old default Ctrl+0 must not reset zoom now that view.zoomReset was rebound.
  await page.keyboard.press('Control+0')
  await page.waitForTimeout(200)
  expect(await readZoomPercent()).toBe(110)

  // New custom zoomOut chord must zoom back to 100%.
  await page.keyboard.press('Control+Alt+o')
  await expect.poll(readZoomPercent, { timeout: 10_000 }).toBe(100)

  // Unmodified view.zoomIn.plus (Ctrl++) must still respond to Ctrl+Shift+= (US '+').
  await page.keyboard.press('Control+Shift+Equal')
  await expect.poll(readZoomPercent, { timeout: 10_000 }).toBe(110)

  // New custom zoomReset chord must reset zoom to 100%.
  await page.keyboard.press('Control+Alt+r')
  await expect.poll(readZoomPercent, { timeout: 10_000 }).toBe(100)
})
