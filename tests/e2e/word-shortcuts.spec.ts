import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createShortcutTestDocx(): Promise<Uint8Array> {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p>
          <w:r><w:t>Alpha token one and Alpha token two.</w:t></w:r>
        </w:p>
        <w:p>
          <w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>FormattedClearTarget</w:t></w:r>
        </w:p>
        <w:p>
          <w:r><w:t>AlignmentTargetParagraph</w:t></w:r>
        </w:p>
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

const docxBytesPromise = createShortcutTestDocx()

interface WordShortcutsMockOptions {
  clipboardText?: string
  clipboardReadError?: 'NotAllowedError'
  persistAcrossReload?: boolean
}

async function installWordShortcutsMock(
  page: Page,
  options: WordShortcutsMockOptions = {},
): Promise<void> {
  const bytes = Array.from(await docxBytesPromise)
  await page.addInitScript(
    ({
      rawBytes,
      clipboardText,
      clipboardReadError,
      persistAcrossReload,
    }: {
      rawBytes: number[]
      clipboardText: string
      clipboardReadError?: 'NotAllowedError'
      persistAcrossReload: boolean
    }) => {
      const STORAGE_KEY = '__WORD_SHORTCUT_SAVED_DOCX__'
      const savedWrites: Array<{ grantId: string; bytes: number[] }> = []
      let selectSaveFileCalls = 0
      let initialBytes = rawBytes
      if (persistAcrossReload) {
        try {
          const persisted = window.sessionStorage.getItem(STORAGE_KEY)
          if (persisted) {
            const parsed = JSON.parse(persisted) as number[]
            if (Array.isArray(parsed) && parsed.length > 0) {
              initialBytes = parsed
            }
          }
        } catch {
          /* ignore storage read errors */
        }
      }
      let currentBytes: Uint8Array = Uint8Array.from(initialBytes)

      Object.assign(window, {
        __WORD_SHORTCUT_MOCK__: {
          getSavedWrites: () => savedWrites,
          getSelectSaveFileCalls: () => selectSaveFileCalls,
        },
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

      const invoke = async (
        command: string,
        args?: unknown,
        invokeOptions?: { headers?: Record<string, string> },
      ): Promise<unknown> => {
        if (command === 'plugin:event|listen') return 1
        if (command === 'plugin:event|unlisten') return null
        if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
        if (command === 'files_session_load') {
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path: '/mock/shortcuts.docx', grantId: 'word-grant' }],
            activeFile: '/mock/shortcuts.docx',
          }
        }
        if (command === 'files_stat') {
          return {
            exists: true,
            size: currentBytes.length,
            modifiedAt: 1_788_825_600_000,
            createdAt: 1_788_825_600_000,
            extension: 'docx',
          }
        }
        if (command === 'files_select_save_file') {
          selectSaveFileCalls += 1
          return { path: '/mock/shortcuts.docx', grantId: 'word-grant' }
        }
        if (command === 'documents_save_binary') {
          const data = args instanceof Uint8Array
            ? args
            : args instanceof ArrayBuffer
              ? new Uint8Array(args)
              : Array.isArray(args)
                ? Uint8Array.from(args)
                : new Uint8Array()
          currentBytes = data
          const arr = Array.from(data)
          savedWrites.push({
            grantId: invokeOptions?.headers?.['x-wae-grant-id'] ?? '',
            bytes: arr,
          })
          if (persistAcrossReload) {
            try {
              window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(arr))
            } catch {
              /* ignore storage write errors */
            }
          }
          return { success: true }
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
            currentBytes,
          )
        }
        if (command === 'documents_read_file') return currentBytes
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

      // Deterministic plain-text clipboard mock for Ctrl+Shift+V testing.
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          readText: async () => {
            if (clipboardReadError === 'NotAllowedError') {
              throw new DOMException('Clipboard read permission denied', 'NotAllowedError')
            }
            return clipboardText
          },
          writeText: async () => {},
        },
      })
    },
    {
      rawBytes: bytes,
      clipboardText: options.clipboardText ?? 'PLAIN_CLIPBOARD_TEXT',
      clipboardReadError: options.clipboardReadError,
      persistAcrossReload: options.persistAcrossReload ?? false,
    },
  )
}

async function clickLineContaining(page: Page, text: string): Promise<void> {
  const coords = await page.evaluate((needle: string) => {
    const lines = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-line'))
    const hit = lines.find((line) => (line.textContent ?? '').includes(needle))
    if (!hit) return null
    const rect = hit.getBoundingClientRect()
    return { x: rect.left + Math.min(40, rect.width / 2), y: rect.top + rect.height / 2 }
  }, text)
  expect(coords, `Expected rendered line containing "${text}"`).not.toBeNull()
  if (!coords) return
  await page.mouse.click(coords.x, coords.y)
  await page.waitForTimeout(120)
}

test('Word keyboard shortcuts work end-to-end and persist into exported DOCX XML', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installWordShortcutsMock(page)
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  // 1. Ctrl+F from the status bar (outside ProseMirror) opens Find & Replace and focuses its input.
  const statusBarBtn = page.getByTestId('word-status-bar').locator('button').first()
  await expect(statusBarBtn).toBeVisible()
  await statusBarBtn.focus()
  await page.keyboard.press('Control+f')

  const findSurface = page.locator('.sd-find-replace')
  await expect(findSurface).toBeVisible({ timeout: 10_000 })
  const findInput = findSurface.locator('.sd-find-replace__input').first()
  await expect(findInput).toBeFocused()

  // Search for "Alpha" and test F3 / Shift+F3 navigation.
  await findInput.fill('Alpha')
  await page.waitForTimeout(250)
  const countLabel = findSurface.locator('.sd-find-replace__count')
  await expect(countLabel).toContainText('1')
  await page.keyboard.press('F3')
  await page.waitForTimeout(150)
  await expect(countLabel).toContainText('2')
  await page.keyboard.press('Shift+F3')
  await page.waitForTimeout(150)
  await expect(countLabel).toContainText('1')

  // 2. Ctrl+H expands the Replace row and replaces text.
  await page.keyboard.press('Control+h')
  const replaceInput = findSurface.locator('.sd-find-replace__input').nth(1)
  await expect(replaceInput).toBeVisible({ timeout: 5_000 })
  await expect(replaceInput).toBeFocused()

  if (process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR) {
    await page.screenshot({
      path: `${process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR}/word-shortcuts-find-replace.png`,
    })
  }

  await replaceInput.fill('Omega')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(250)
  await expect(page.locator('.ProseMirror')).toContainText('Omega token one')

  // Close Find & Replace via Escape.
  await page.keyboard.press('Escape')
  await expect(findSurface).toBeHidden({ timeout: 5_000 })

  // 3. Ctrl+K opens SuperDoc's Link popover and focuses its URL input.
  await clickLineContaining(page, 'Omega')
  await page.keyboard.press('Control+k')
  const linkPopover = page.locator('.link-input-ctn')
  await expect(linkPopover).toBeVisible({ timeout: 5_000 })
  const urlInput = linkPopover.locator('.url-input-row input').first()
  await expect(urlInput).toBeFocused()

  if (process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR) {
    await page.screenshot({
      path: `${process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR}/word-shortcuts-link-popover.png`,
    })
  }

  // Close Link popover by clicking back into the document.
  await clickLineContaining(page, 'Omega')
  await page.waitForTimeout(150)

  // 4. Ctrl+Shift+V pastes plain text from clipboard.
  await page.keyboard.press('End')
  await page.keyboard.press('Control+Shift+V')
  await page.waitForTimeout(250)
  await expect(page.locator('.ProseMirror')).toContainText('PLAIN_CLIPBOARD_TEXT')

  // 5. Ctrl+Shift+Space clears formatting on the bold+italic paragraph.
  await clickLineContaining(page, 'FormattedClearTarget')
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await page.waitForTimeout(100)
  await page.keyboard.press('Control+Shift+Space')
  await page.waitForTimeout(250)

  // 6. Ctrl+Shift+E / Ctrl+Shift+R / Ctrl+Shift+J align paragraph cleanly.
  await clickLineContaining(page, 'AlignmentTargetParagraph')
  await page.keyboard.press('Control+Shift+R')
  await page.waitForTimeout(150)
  await page.keyboard.press('Control+Shift+E')
  await page.waitForTimeout(200)

  // 7. Custom rebound shortcut in ShortcutSettingsPanel executes inside Word ProseMirror.
  await page.getByTestId('open-shortcut-settings').click()
  await expect(page.getByTestId('shortcut-settings-panel')).toBeVisible({ timeout: 10_000 })

  // Verify unsupported Word entries are not advertised as Word shortcuts.
  const goToScope = await page.locator('tr[data-shortcut-id="edit.goTo"] td').nth(2).textContent()
  expect(goToScope).not.toContain('Word')
  const fontDialogScope = await page.locator('tr[data-shortcut-id="format.fontDialog"] td').nth(2).textContent()
  expect(fontDialogScope).not.toContain('Word')
  await expect(page.locator('tr[data-shortcut-id="edit.spellCheck"]')).toHaveCount(0)

  // Rebind Bold (format.bold) to Ctrl+Alt+B via the recorder.
  const boldRecorder = page.getByTestId('shortcut-recorder-format.bold')
  await boldRecorder.click()
  await boldRecorder.press('Control+Alt+b')
  await expect(boldRecorder).toHaveValue('Ctrl+Alt+B')

  if (process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR) {
    await page.screenshot({
      path: `${process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR}/word-shortcuts-settings.png`,
    })
  }

  // Close ShortcutSettingsModal.
  await page.locator('[role="dialog"] header button').click()
  await expect(page.getByTestId('shortcut-settings-panel')).toBeHidden({ timeout: 5_000 })

  // Select "AlignmentTargetParagraph" and apply Bold using the custom rebound Ctrl+Alt+B!
  await clickLineContaining(page, 'AlignmentTargetParagraph')
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await page.waitForTimeout(100)
  await page.keyboard.press('Control+Alt+b')
  await page.waitForTimeout(250)

  // 8. Ctrl+Shift+S triggers Save As and exports the modified DOCX bytes.
  await page.keyboard.press('Control+Shift+S')
  await expect.poll(async () => {
    return page.evaluate(() => {
      const mock = (window as unknown as {
        __WORD_SHORTCUT_MOCK__?: { getSelectSaveFileCalls: () => number; getSavedWrites: () => Array<{ bytes: number[] }> }
      }).__WORD_SHORTCUT_MOCK__
      return {
        selectCalls: mock?.getSelectSaveFileCalls() ?? 0,
        writes: mock?.getSavedWrites().length ?? 0,
      }
    })
  }, { timeout: 15_000 }).toEqual({ selectCalls: 1, writes: 1 })

  // 9. Inspect exported DOCX XML to verify text replacement, plain-text paste,
  //    cleared formatting, center alignment, and custom-rebound bold formatting!
  const exportedBytes = await page.evaluate(() => {
    const mock = (window as unknown as {
      __WORD_SHORTCUT_MOCK__?: { getSavedWrites: () => Array<{ bytes: number[] }> }
    }).__WORD_SHORTCUT_MOCK__
    return mock?.getSavedWrites().at(-1)?.bytes ?? []
  })
  expect(exportedBytes.length).toBeGreaterThan(500)

  const exportedZip = await JSZip.loadAsync(Uint8Array.from(exportedBytes))
  const docXml = await exportedZip.file('word/document.xml')?.async('string')
  expect(docXml).toBeTruthy()
  if (!docXml) return

  // Replace via Ctrl+H persisted (SuperDoc may split replaced text into adjacent <w:r><w:t> runs)
  const plainText = docXml.replace(/<[^>]+>/g, '')
  expect(plainText).toContain('Omega token one')
  // Paste plain text via Ctrl+Shift+V persisted
  expect(docXml).toContain('PLAIN_CLIPBOARD_TEXT')
  // Center alignment via Ctrl+Shift+E persisted
  expect(docXml).toMatch(/<w:jc\b[^>]*w:val="center"/)
  // FormattedClearTarget had its bold/italic marks cleared via Ctrl+Shift+Space
  const clearParaMatch = docXml.match(/<w:p\b[^>]*>(?:(?!<\/w:p>).)*FormattedClearTarget(?:(?!<\/w:p>).)*<\/w:p>/)
  expect(clearParaMatch).not.toBeNull()
  expect(clearParaMatch?.[0]).not.toMatch(/<w:b(?:\s|\/|>)/)
  expect(clearParaMatch?.[0]).not.toMatch(/<w:i(?:\s|\/|>)/)
  // AlignmentTargetParagraph got bold via custom rebound Ctrl+Alt+B
  const alignParaMatch = docXml.match(/<w:p\b[^>]*>(?:(?!<\/w:p>).)*AlignmentTargetParagraph(?:(?!<\/w:p>).)*<\/w:p>/)
  expect(alignParaMatch).not.toBeNull()
  expect(alignParaMatch?.[0]).toMatch(/<w:b(?:\s|\/|>)/)
})

test('Word Ctrl+Shift+V pastes 4-line plain text atomically with single-step undo/redo and DOCX persistence', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const fourLines = [
    'PASTE_LINE_ONE',
    'PASTE_LINE_TWO',
    'PASTE_LINE_THREE',
    'PASTE_LINE_FOUR',
  ]
  const clipboardPayload = `${fourLines[0]}\r\n${fourLines[1]}\n${fourLines[2]}\r\n${fourLines[3]}`

  await installWordShortcutsMock(page, {
    clipboardText: clipboardPayload,
    persistAcrossReload: true,
  })
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  await clickLineContaining(page, 'Alpha token one')
  await page.keyboard.press('End')
  await page.keyboard.press('Control+Shift+V')
  await page.waitForTimeout(300)

  const editor = page.locator('.ProseMirror')
  for (const line of fourLines) {
    await expect(editor).toContainText(line)
  }

  if (process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR) {
    await page.screenshot({
      path: `${process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR}/word-plain-text-paste-4lines.png`,
    })
  }

  // Single Ctrl+Z must atomically undo all 4 pasted lines.
  await page.keyboard.press('Control+z')
  await page.waitForTimeout(300)
  for (const line of fourLines) {
    await expect(editor).not.toContainText(line)
  }

  // Single Ctrl+Y must atomically redo all 4 pasted lines.
  await page.keyboard.press('Control+y')
  await page.waitForTimeout(300)
  for (const line of fourLines) {
    await expect(editor).toContainText(line)
  }

  // Save (Ctrl+S), verify exported DOCX XML has all 4 lines as paragraphs, and reopen.
  await page.keyboard.press('Control+s')
  await expect.poll(async () => {
    return page.evaluate(() => {
      const mock = (window as unknown as {
        __WORD_SHORTCUT_MOCK__?: { getSavedWrites: () => Array<{ bytes: number[] }> }
      }).__WORD_SHORTCUT_MOCK__
      return mock?.getSavedWrites().length ?? 0
    })
  }, { timeout: 15_000 }).toBeGreaterThanOrEqual(1)

  const exportedBytes = await page.evaluate(() => {
    const mock = (window as unknown as {
      __WORD_SHORTCUT_MOCK__?: { getSavedWrites: () => Array<{ bytes: number[] }> }
    }).__WORD_SHORTCUT_MOCK__
    return mock?.getSavedWrites().at(-1)?.bytes ?? []
  })
  expect(exportedBytes.length).toBeGreaterThan(500)

  const exportedZip = await JSZip.loadAsync(Uint8Array.from(exportedBytes))
  const docXml = await exportedZip.file('word/document.xml')?.async('string')
  expect(docXml).toBeTruthy()
  if (!docXml) return

  const paragraphs = Array.from(docXml.matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)).map((m) =>
    m[0].replace(/<[^>]+>/g, ''),
  )
  for (const line of fourLines) {
    expect(
      paragraphs.some((paraText) => paraText.includes(line)),
      `Expected a <w:p> containing "${line}" in word/document.xml`,
    ).toBe(true)
  }
  // Ensure the 4 lines landed in distinct paragraphs rather than collapsed into one.
  const distinctMatchedParagraphs = new Set(
    fourLines.map((line) => paragraphs.findIndex((paraText) => paraText.includes(line))),
  )
  expect(distinctMatchedParagraphs.size).toBe(4)

  // Reopen (reload with persisted saved DOCX bytes) and confirm all 4 lines render.
  await page.reload()
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)
  for (const line of fourLines) {
    await expect(page.locator('.ProseMirror')).toContainText(line)
  }
})

test('Word Ctrl+Shift+V shows paste hint when clipboard permission is denied', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordShortcutsMock(page, { clipboardReadError: 'NotAllowedError' })
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  await clickLineContaining(page, 'Alpha token one')
  await page.keyboard.press('Control+Shift+V')

  const pasteHint = page.locator('#officeagentic-paste-hint')
  await expect(pasteHint).toBeVisible({ timeout: 5_000 })
  await expect(pasteHint).toHaveAttribute('role', 'status')
  const hintText = (await pasteHint.textContent())?.trim() ?? ''
  expect(hintText.length).toBeGreaterThan(0)

  if (process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR) {
    await page.screenshot({
      path: `${process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR}/word-plain-text-paste-hint.png`,
    })
  }
})

test('Ctrl+K expands overflow menu and persists hyperlink at 760x800 narrow viewport', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installWordShortcutsMock(page, { persistAcrossReload: true })
  await page.setViewportSize({ width: 760, height: 800 })
  await page.goto('/')
  await page.locator('.superdoc-toolbar').waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  // Verify the overflow trigger is visible and the link button is NOT directly mounted in the primary toolbar.
  const overflowTrigger = page.locator('.overflow-menu-trigger button, [data-item="btn-overflow"]').first()
  await expect(overflowTrigger).toBeVisible({ timeout: 10_000 })
  const primaryLinkCount = await page.evaluate(() => {
    const candidates = Array.from(
      document.querySelectorAll<HTMLElement>('[aria-label="Link dropdown"], [data-item="btn-link"]'),
    )
    return candidates.filter((el) => !el.closest('.superdoc-toolbar-overflow')).length
  })
  expect(primaryLinkCount).toBe(0)

  // Edge case: when the overflow menu is already open, Ctrl+K must not toggle it closed;
  // it should directly open the link popover from the mounted overflow toolbar.
  await clickLineContaining(page, 'Alpha')
  await overflowTrigger.click()
  await expect(page.locator('.superdoc-toolbar-overflow')).toBeVisible({ timeout: 5_000 })
  await page.keyboard.press('Control+k')
  const linkPopover = page.locator('.link-input-ctn')
  await expect(linkPopover).toBeVisible({ timeout: 5_000 })
  const urlInput = linkPopover.locator('.url-input-row input:not([readonly])').first()
  await expect(urlInput).toBeFocused()

  // Close the popover and overflow menu by clicking back into the document.
  await clickLineContaining(page, 'AlignmentTargetParagraph')
  await expect(linkPopover).toBeHidden({ timeout: 5_000 })
  await expect(page.locator('.superdoc-toolbar-overflow')).toBeHidden({ timeout: 5_000 })

  // Select body text and press Ctrl+K while overflow is closed to open the link popover through two-stage expansion.
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await page.waitForTimeout(100)
  await page.keyboard.press('Control+k')

  await expect(linkPopover).toBeVisible({ timeout: 5_000 })
  await expect(urlInput).toBeFocused()

  if (process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR) {
    await page.screenshot({
      path: `${process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR}/word-link-popover-overflow-760x800.png`,
    })
  }

  // Fill a valid hyperlink URL and submit with Enter.
  const targetUrl = 'https://example.com/overflow-link'
  await urlInput.fill(targetUrl)
  await page.keyboard.press('Enter')
  await expect(linkPopover).toBeHidden({ timeout: 5_000 })
  await page.waitForTimeout(200)

  // Trigger Save As (Ctrl+Shift+S) and inspect exported DOCX XML.
  await page.keyboard.press('Control+Shift+S')
  await expect.poll(async () => {
    return page.evaluate(() => {
      const mock = (window as unknown as {
        __WORD_SHORTCUT_MOCK__?: { getSelectSaveFileCalls: () => number; getSavedWrites: () => Array<{ bytes: number[] }> }
      }).__WORD_SHORTCUT_MOCK__
      return {
        selectCalls: mock?.getSelectSaveFileCalls() ?? 0,
        writes: mock?.getSavedWrites().length ?? 0,
      }
    })
  }, { timeout: 15_000 }).toEqual({ selectCalls: 1, writes: 1 })

  const exportedBytes = await page.evaluate(() => {
    const mock = (window as unknown as {
      __WORD_SHORTCUT_MOCK__?: { getSavedWrites: () => Array<{ bytes: number[] }> }
    }).__WORD_SHORTCUT_MOCK__
    return mock?.getSavedWrites().at(-1)?.bytes ?? []
  })
  expect(exportedBytes.length).toBeGreaterThan(500)

  const exportedZip = await JSZip.loadAsync(Uint8Array.from(exportedBytes))
  const docXml = await exportedZip.file('word/document.xml')?.async('string')
  const relsXml = await exportedZip.file('word/_rels/document.xml.rels')?.async('string')
  expect(docXml).toBeTruthy()
  expect(relsXml).toBeTruthy()
  expect(docXml).toMatch(/<w:hyperlink\b/)
  expect(docXml).toContain('AlignmentTargetParagraph')
  expect(relsXml).toContain(targetUrl)

  // Reopen the saved document via reload and verify the hyperlink persisted in the rendered document.
  await page.reload()
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)
  const reopenedHref = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>('.ProseMirror a[href]'))
    return anchors.map((a) => ({ href: a.getAttribute('href'), text: a.textContent ?? '' }))
  })
  expect(
    reopenedHref.some((entry) => entry.href === targetUrl && entry.text.includes('AlignmentTargetParagraph')),
  ).toBe(true)
})

test('LinkInput text input submits hyperlink on Enter and persists custom display text in OOXML', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installWordShortcutsMock(page, { persistAcrossReload: true })
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-toolbar').waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)

  // Select body text and open the hyperlink popover via Ctrl+K.
  await clickLineContaining(page, 'AlignmentTargetParagraph')
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await page.waitForTimeout(100)
  await page.keyboard.press('Control+k')

  const linkPopover = page.locator('.link-input-ctn')
  await expect(linkPopover).toBeVisible({ timeout: 5_000 })
  const textInput = linkPopover.locator('input[name="text"]')
  const urlInput = linkPopover.locator('input[name="link"]')
  await expect(textInput).toBeVisible()
  await expect(urlInput).toBeVisible()

  // Edge case: pressing Enter in input[name="text"] with an invalid URL must trigger validation
  // rather than closing the popover.
  await urlInput.fill('javascript:alert(1)')
  await textInput.fill('InvalidLinkShouldNotSubmit')
  await textInput.focus()
  await page.keyboard.press('Enter')
  await expect(linkPopover).toBeVisible()
  await expect(urlInput).toHaveClass(/sd-error/)

  // Fill a valid URL and custom display text, then press Enter while focused in input[name="text"].
  const targetUrl = 'https://example.com/text-enter-submit'
  const customDisplayText = 'CustomEnterSubmittedLink'
  await urlInput.fill(targetUrl)
  await textInput.fill(customDisplayText)
  await textInput.focus()

  if (process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR) {
    await page.screenshot({
      path: `${process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR}/word-link-input-text-before-enter.png`,
    })
  }

  await page.keyboard.press('Enter')
  await expect(linkPopover).toBeHidden({ timeout: 5_000 })
  await page.waitForTimeout(200)

  if (process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR) {
    await page.screenshot({
      path: `${process.env.WAE_WORD_SHORTCUTS_SCREENSHOT_DIR}/word-link-input-text-after-enter.png`,
    })
  }

  // Save the document (Ctrl+Shift+S) and inspect the exported OOXML.
  await page.keyboard.press('Control+Shift+S')
  await expect.poll(async () => {
    return page.evaluate(() => {
      const mock = (window as unknown as {
        __WORD_SHORTCUT_MOCK__?: { getSelectSaveFileCalls: () => number; getSavedWrites: () => Array<{ bytes: number[] }> }
      }).__WORD_SHORTCUT_MOCK__
      return {
        selectCalls: mock?.getSelectSaveFileCalls() ?? 0,
        writes: mock?.getSavedWrites().length ?? 0,
      }
    })
  }, { timeout: 15_000 }).toEqual({ selectCalls: 1, writes: 1 })

  const exportedBytes = await page.evaluate(() => {
    const mock = (window as unknown as {
      __WORD_SHORTCUT_MOCK__?: { getSavedWrites: () => Array<{ bytes: number[] }> }
    }).__WORD_SHORTCUT_MOCK__
    return mock?.getSavedWrites().at(-1)?.bytes ?? []
  })
  expect(exportedBytes.length).toBeGreaterThan(500)

  const exportedZip = await JSZip.loadAsync(Uint8Array.from(exportedBytes))
  const docXml = await exportedZip.file('word/document.xml')?.async('string')
  const relsXml = await exportedZip.file('word/_rels/document.xml.rels')?.async('string')
  expect(docXml).toBeTruthy()
  expect(relsXml).toBeTruthy()
  expect(docXml).toMatch(/<w:hyperlink\b/)
  expect(docXml).toContain(customDisplayText)
  expect(relsXml).toContain(targetUrl)

  // Reopen the saved document via reload and confirm the hyperlink and custom text persisted.
  await page.reload()
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)
  const reopenedHref = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>('.ProseMirror a[href]'))
    return anchors.map((a) => ({ href: a.getAttribute('href'), text: a.textContent ?? '' }))
  })
  expect(
    reopenedHref.some((entry) => entry.href === targetUrl && entry.text.includes(customDisplayText)),
  ).toBe(true)
})

