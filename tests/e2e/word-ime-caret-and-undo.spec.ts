import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createMinimalPagedDocx(3)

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
          openFiles: [{ path: '/mock/ime-test.docx', grantId: 'word-grant' }],
          activeFile: '/mock/ime-test.docx',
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

test('anchors hidden ProseMirror host to caret during IME composition and guards Ctrl+Z', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(400)

  // Click into the first visible paragraph line to place the caret.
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

  // Verify hidden .ProseMirror host tracks caret during compositionstart and compositionupdate
  // without causing horizontal scrollbars or becoming visually opaque.
  const imeMetrics = await page.evaluate(() => {
    const pm = document.querySelector<HTMLElement>('.ProseMirror')
    const wrapper = pm?.closest<HTMLElement>('.presentation-editor__hidden-host-wrapper') ?? null
    const caret = document.querySelector<HTMLElement>('.presentation-editor__selection-caret')
    if (!pm || !wrapper || !caret) return null

    pm.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: '' }))
    const startHostRect = pm.getBoundingClientRect()
    const startWrapperRect = wrapper.getBoundingClientRect()
    const startCaretRect = caret.getBoundingClientRect()
    const wrapperScroll = { left: wrapper.scrollLeft, top: wrapper.scrollTop }

    pm.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, cancelable: true, data: 'nihao' }))
    const updateHostRect = pm.getBoundingClientRect()
    const updateCaretRect = caret.getBoundingClientRect()

    pm.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '' }))

    const wrapperStyle = window.getComputedStyle(wrapper)
    return {
      startHostRect: { left: startHostRect.left, top: startHostRect.top },
      startWrapperRect: { left: startWrapperRect.left, top: startWrapperRect.top },
      wrapperScroll,
      startCaretRect: { left: startCaretRect.left, top: startCaretRect.top },
      updateHostRect: { left: updateHostRect.left, top: updateHostRect.top },
      updateCaretRect: { left: updateCaretRect.left, top: updateCaretRect.top },
      wrapperOpacity: wrapperStyle.opacity,
      wrapperPointerEvents: wrapperStyle.pointerEvents,
      hasHorizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    }
  })

  expect(imeMetrics).not.toBeNull()
  if (!imeMetrics) return

  expect(imeMetrics.startHostRect.left).toBeGreaterThanOrEqual(0)
  expect(imeMetrics.startHostRect.top).toBeGreaterThanOrEqual(0)
  expect(
    Math.abs(imeMetrics.startHostRect.left - imeMetrics.startCaretRect.left),
    `imeMetrics=${JSON.stringify(imeMetrics)}`,
  ).toBeLessThanOrEqual(40)
  expect(Math.abs(imeMetrics.startHostRect.top - imeMetrics.startCaretRect.top)).toBeLessThanOrEqual(40)

  expect(imeMetrics.updateHostRect.left).toBeGreaterThanOrEqual(0)
  expect(imeMetrics.updateHostRect.top).toBeGreaterThanOrEqual(0)
  expect(Math.abs(imeMetrics.updateHostRect.left - imeMetrics.updateCaretRect.left)).toBeLessThanOrEqual(40)
  expect(Math.abs(imeMetrics.updateHostRect.top - imeMetrics.updateCaretRect.top)).toBeLessThanOrEqual(40)

  expect(imeMetrics.wrapperOpacity).toBe('0')
  expect(imeMetrics.wrapperPointerEvents).toBe('none')
  expect(imeMetrics.hasHorizontalOverflow).toBe(false)

  // Scroll the editor and verify compositionstart re-anchors the host to the scrolled caret viewport coordinates.
  const scrolledMetrics = await page.evaluate(() => {
    const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
    if (sc) sc.scrollTop = 120
    const pm = document.querySelector<HTMLElement>('.ProseMirror')
    const caret = document.querySelector<HTMLElement>('.presentation-editor__selection-caret')
    if (!pm || !caret) return null
    pm.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: '' }))
    const hostRect = pm.getBoundingClientRect()
    const caretRect = caret.getBoundingClientRect()
    pm.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '' }))
    if (sc) sc.scrollTop = 0
    return {
      hostRect: { left: hostRect.left, top: hostRect.top },
      caretRect: { left: caretRect.left, top: caretRect.top },
    }
  })
  expect(scrolledMetrics).not.toBeNull()
  if (scrolledMetrics) {
    expect(scrolledMetrics.hostRect.left).toBeGreaterThanOrEqual(0)
    expect(scrolledMetrics.hostRect.top).toBeGreaterThanOrEqual(0)
    expect(Math.abs(scrolledMetrics.hostRect.left - scrolledMetrics.caretRect.left)).toBeLessThanOrEqual(40)
    expect(Math.abs(scrolledMetrics.hostRect.top - scrolledMetrics.caretRect.top)).toBeLessThanOrEqual(40)
  }

  // Type an undoable edit so we can verify Ctrl+Z guard during composition vs normal Ctrl+Z.
  const marker = 'IMEGUARD'
  await page.keyboard.type(marker, { delay: 15 })
  await page.waitForTimeout(300)

  const textAfterType = await page.evaluate(() => document.querySelector('.ProseMirror')?.textContent ?? '')
  expect(textAfterType).toContain(marker)

  // 1) Dispatching Ctrl+Z with isComposing: true must NOT preventDefault or undo.
  const composingCtrlZ = await page.evaluate(() => {
    const pm = document.querySelector<HTMLElement>('.ProseMirror')
    if (!pm) return null
    const ev = new KeyboardEvent('keydown', {
      key: 'z',
      code: 'KeyZ',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
      isComposing: true,
    })
    pm.dispatchEvent(ev)
    return {
      defaultPrevented: ev.defaultPrevented,
      text: pm.textContent ?? '',
    }
  })
  expect(composingCtrlZ).not.toBeNull()
  expect(composingCtrlZ?.defaultPrevented).toBe(false)
  expect(composingCtrlZ?.text).toContain(marker)

  // 2) Dispatching Ctrl+Z between compositionstart and compositionend must NOT preventDefault or undo.
  const activeSessionCtrlZ = await page.evaluate(() => {
    const pm = document.querySelector<HTMLElement>('.ProseMirror')
    if (!pm) return null
    pm.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: '' }))
    const ev = new KeyboardEvent('keydown', {
      key: 'z',
      code: 'KeyZ',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
      isComposing: false,
    })
    pm.dispatchEvent(ev)
    pm.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '' }))
    return {
      defaultPrevented: ev.defaultPrevented,
      text: pm.textContent ?? '',
    }
  })
  expect(activeSessionCtrlZ).not.toBeNull()
  expect(activeSessionCtrlZ?.defaultPrevented).toBe(false)
  expect(activeSessionCtrlZ?.text).toContain(marker)

  // 3) Normal non-composing Ctrl+Z still undoes the last edit, and Ctrl+Y redoes it.
  await page.keyboard.press('Control+z')
  await page.waitForTimeout(300)
  const textAfterUndo = await page.evaluate(() => document.querySelector('.ProseMirror')?.textContent ?? '')
  expect(textAfterUndo).not.toContain(marker)

  await page.keyboard.press('Control+y')
  await page.waitForTimeout(300)
  const textAfterRedo = await page.evaluate(() => document.querySelector('.ProseMirror')?.textContent ?? '')
  expect(textAfterRedo).toContain(marker)

  if (process.env.WAE_IME_SCREENSHOT_PATH) {
    await page.screenshot({ path: process.env.WAE_IME_SCREENSHOT_PATH })
  }
})
