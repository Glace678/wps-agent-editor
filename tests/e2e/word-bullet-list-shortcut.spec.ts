import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createMinimalPagedDocx(2)

async function installWordDesktopMock(page: Page): Promise<void> {
  const bytes = Array.from(await docxBytesPromise)
  await page.addInitScript((rawBytes: number[]) => {
    let savedDocxBytes: number[] | null = null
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
          openFiles: [{ path: '/mock/bullet-shortcut.docx', grantId: 'word-grant' }],
          activeFile: '/mock/bullet-shortcut.docx',
        }
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: savedDocxBytes ? savedDocxBytes.length : rawBytes.length,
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
          Uint8Array.from(savedDocxBytes ?? rawBytes),
        )
      }
      if (command === 'documents_read_file') return Uint8Array.from(savedDocxBytes ?? rawBytes)
      if (command === 'documents_save_binary' && args instanceof Uint8Array) {
        savedDocxBytes = Array.from(args)
        return null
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
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __WAE_SAVED_DOCX_BYTES__: () => savedDocxBytes,
    })
  }, bytes)
}

async function readToolbarStatus(page: Page, ariaLabel: string): Promise<string | null> {
  return page.evaluate((label) => {
    const nodes = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-toolbar, .sd-toolbar, [class*="toolbar"] *'))
    for (const el of nodes) {
      if (el.children.length === 0) {
        const text = el.textContent?.trim() ?? ''
        if (text === `${label} selected` || text === `${label} unset`) {
          return text
        }
      }
    }
    return null
  }, ariaLabel)
}

test('Ctrl+Shift+8 toggles bullet list without hijacking Formatting marks and saves <w:numPr>', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1680, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(400)

  // Collapse sidebars so the full Word toolbar (including Formatting marks ¶) is visible.
  const collapseFiles = page.getByRole('button', { name: 'Collapse file manager' })
  if (await collapseFiles.isVisible()) await collapseFiles.click()
  const collapseAgent = page.getByRole('button', { name: 'Collapse agent assistant' })
  if (await collapseAgent.isVisible()) await collapseAgent.click()
  await page.waitForTimeout(300)

  // Focus the first Word paragraph.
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
  await page.waitForTimeout(150)

  // Baseline: both Bullet list and Formatting marks are unset.
  await expect.poll(() => readToolbarStatus(page, 'Bullet list')).toBe('Bullet list unset')
  await expect.poll(() => readToolbarStatus(page, 'Formatting marks')).toBe('Formatting marks unset')

  // Press Ctrl+Shift+8 (Mod-Shift-8): must activate Bullet list, NOT Formatting marks.
  await page.keyboard.press('ControlOrMeta+Shift+8')
  await expect.poll(() => readToolbarStatus(page, 'Bullet list')).toBe('Bullet list selected')
  await expect.poll(() => readToolbarStatus(page, 'Formatting marks')).toBe('Formatting marks unset')

  if (process.env.WAE_BULLET_SCREENSHOT_PATH) {
    await page.screenshot({ path: process.env.WAE_BULLET_SCREENSHOT_PATH })
  }

  // Edge case: Enter continues the bullet list onto a second item.
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Second bullet item', { delay: 10 })
  await expect.poll(() => readToolbarStatus(page, 'Bullet list')).toBe('Bullet list selected')

  // Save the document via Ctrl+S and verify saved DOCX XML contains <w:numPr>.
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(async () => {
    return page.evaluate(() => {
      const fn = (window as unknown as { __WAE_SAVED_DOCX_BYTES__?: () => number[] | null }).__WAE_SAVED_DOCX_BYTES__
      const bytes = fn?.()
      return bytes ? bytes.length : 0
    })
  }, { timeout: 15_000 }).toBeGreaterThan(0)

  const savedBytes = await page.evaluate(() => {
    const fn = (window as unknown as { __WAE_SAVED_DOCX_BYTES__?: () => number[] | null }).__WAE_SAVED_DOCX_BYTES__
    return fn?.() ?? null
  })
  expect(savedBytes).not.toBeNull()
  if (!savedBytes) return

  const zip = await JSZip.loadAsync(Uint8Array.from(savedBytes))
  const documentXml = await zip.file('word/document.xml')?.async('string')
  expect(documentXml).toBeTruthy()
  expect(documentXml).toContain('<w:numPr>')
  expect(documentXml).toContain('Second bullet item')

  // Edge case: Ctrl+Shift+7 still toggles Numbered list.
  await page.keyboard.press('ControlOrMeta+Shift+7')
  await expect.poll(() => readToolbarStatus(page, 'Numbered list')).toBe('Numbered list selected')
  await expect.poll(() => readToolbarStatus(page, 'Formatting marks')).toBe('Formatting marks unset')

  // Formatting marks remains accessible via the toolbar button and Alt+Shift+8.
  await page.keyboard.press('Alt+Shift+8')
  await expect.poll(() => readToolbarStatus(page, 'Formatting marks')).toBe('Formatting marks selected')
  await page.keyboard.press('Alt+Shift+8')
  await expect.poll(() => readToolbarStatus(page, 'Formatting marks')).toBe('Formatting marks unset')

  const formattingMarksButton = page.locator('button[aria-label="Formatting marks"]').first()
  if (await formattingMarksButton.isVisible()) {
    await formattingMarksButton.click()
    await expect.poll(() => readToolbarStatus(page, 'Formatting marks')).toBe('Formatting marks selected')
    await formattingMarksButton.click()
    await expect.poll(() => readToolbarStatus(page, 'Formatting marks')).toBe('Formatting marks unset')
  }
})
