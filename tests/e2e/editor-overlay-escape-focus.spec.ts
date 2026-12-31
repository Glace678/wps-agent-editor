import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

async function makeMinimalDeck(): Promise<number[]> {
  const zip = new JSZip()
  const od = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const ppt = 'http://schemas.openxmlformats.org/presentationml/2006/main'
  const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main'
  const rel = (id: string, type: string, target: string) =>
    `<Relationship Id="${id}" Type="${od}/${type}" Target="${target}"/>`
  const relationships = (...links: string[]) =>
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + links.join('') + '</Relationships>'
  const mime = 'application/vnd.openxmlformats-officedocument.presentationml.'
  const override = (path: string, kind: string) =>
    `<Override PartName="/ppt/${path}" ContentType="${mime}${kind}+xml"/>`
  const ns = `xmlns:p="${ppt}" xmlns:a="${drawing}" xmlns:r="${od}"`

  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + override('presentation.xml', 'presentation.main')
      + override('slideMasters/slideMaster1.xml', 'slideMaster')
      + override('slideLayouts/slideLayout1.xml', 'slideLayout')
      + override('slides/slide1.xml', 'slide')
      + override('slides/slide2.xml', 'slide')
      + '</Types>',
  )
  zip.file('_rels/.rels', relationships(rel('doc', 'officeDocument', 'ppt/presentation.xml')))
  zip.file(
    'ppt/presentation.xml',
    `<p:presentation ${ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="m"/></p:sldMasterIdLst>`
      + `<p:sldIdLst><p:sldId id="256" r:id="s1"/><p:sldId id="257" r:id="s2"/></p:sldIdLst>`
      + `<p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
  )
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    relationships(
      rel('m', 'slideMaster', 'slideMasters/slideMaster1.xml'),
      rel('s1', 'slide', 'slides/slide1.xml'),
      rel('s2', 'slide', 'slides/slide2.xml'),
    ),
  )

  const group = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
  const empty = `<p:cSld><p:spTree>${group}</p:spTree></p:cSld>`
  zip.file(
    'ppt/slideMasters/slideMaster1.xml',
    `<p:sldMaster ${ns}>${empty}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="l"/></p:sldLayoutIdLst></p:sldMaster>`,
  )
  zip.file('ppt/slideMasters/_rels/slideMaster1.xml.rels', relationships(rel('l', 'slideLayout', '../slideLayouts/slideLayout1.xml')))
  zip.file('ppt/slideLayouts/slideLayout1.xml', `<p:sldLayout ${ns} type="blank">${empty}</p:sldLayout>`)
  zip.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels', relationships(rel('m', 'slideMaster', '../slideMasters/slideMaster1.xml')))

  const shape = (id: number, name: string, x: number, y: number, cx: number, cy: number, text: string, fillHex: string) =>
    `<p:sp>`
      + `<p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>`
      + `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>`
      + `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
      + `<a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill></p:spPr>`
      + `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2400"/><a:t>${text}</a:t></a:r></a:p></p:txBody>`
      + `</p:sp>`

  zip.file(
    'ppt/slides/slide1.xml',
    `<p:sld ${ns}><p:cSld><p:spTree>${group}${shape(3, 'TitleBox', 900000, 900000, 6000000, 2200000, 'Slide 1 Editable Title', 'FEF3C7')}</p:spTree></p:cSld></p:sld>`,
  )
  zip.file('ppt/slides/_rels/slide1.xml.rels', relationships(rel('l', 'slideLayout', '../slideLayouts/slideLayout1.xml')))
  zip.file(
    'ppt/slides/slide2.xml',
    `<p:sld ${ns}><p:cSld><p:spTree>${group}${shape(4, 'Slide2Box', 900000, 900000, 6000000, 2200000, 'Slide 2 Content', 'E0F2FE')}</p:spTree></p:cSld></p:sld>`,
  )
  zip.file('ppt/slides/_rels/slide2.xml.rels', relationships(rel('l', 'slideLayout', '../slideLayouts/slideLayout1.xml')))

  return Array.from(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }))
}

interface MockFileSpec {
  path: string
  grantId: string
  extension: string
  bytes?: number[]
  text?: string
}

async function installMultiFileMock(page: Page, files: MockFileSpec[], activeFile: string): Promise<void> {
  await page.addInitScript(({ files, activeFile }) => {
    const fileMap = new Map(files.map((file) => [file.path, file]))
    const encodeUtf8 = (text: string) => new TextEncoder().encode(text)
    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const resolveFile = (args: unknown) => {
      const record = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      const path = typeof record.path === 'string'
        ? record.path
        : typeof record.filePath === 'string'
          ? record.filePath
          : activeFile
      return fileMap.get(path) ?? fileMap.get(activeFile)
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
          openFiles: files.map((file) => ({ path: file.path, grantId: file.grantId })),
          activeFile,
        }
      }
      if (command === 'files_stat') {
        const file = resolveFile(args)
        const size = file?.bytes ? file.bytes.length : encodeUtf8(file?.text ?? '').byteLength
        return {
          exists: true,
          size,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: file?.extension ?? 'txt',
        }
      }
      if (command === 'documents_prepare_word') {
        const file = resolveFile(args)
        return encodeWae1(
          {
            convertedFromLegacy: false,
            converter: null,
            nativeConversionFailed: false,
            normalizedLegacyImageCount: 0,
            normalizedTableCount: 0,
            removedUnderlineRunCount: 0,
          },
          Uint8Array.from(file?.bytes ?? []),
        )
      }
      if (command === 'documents_prepare_spreadsheet') {
        const file = resolveFile(args)
        return Uint8Array.from(file?.bytes ?? [])
      }
      if (command === 'documents_prepare_presentation') {
        const file = resolveFile(args)
        return encodeWae1(
          { convertedFromLegacy: false, converter: null, nativeConversionFailed: false },
          Uint8Array.from(file?.bytes ?? []),
        )
      }
      if (command === 'documents_read_file') {
        const file = resolveFile(args)
        return file?.bytes ? Uint8Array.from(file.bytes) : encodeUtf8(file?.text ?? '')
      }
      if (command === 'files_session_save' || command === 'documents_save_binary') return null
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
  }, { files, activeFile })
}

test('Word toolbar overlays (font search, font size, color picker, table picker, zoom popup) dismiss on Escape and restore ProseMirror focus', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = Array.from(await createMinimalPagedDocx(2))
  await installMultiFileMock(
    page,
    [{ path: '/mock/escape-focus.docx', grantId: 'word-grant', extension: 'docx', bytes: docxBytes }],
    '/mock/escape-focus.docx',
  )
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(400)

  const expectProseMirrorFocused = async () => {
    await page.waitForFunction(
      () => Boolean(document.activeElement?.closest('.ProseMirror')),
      { timeout: 5_000 },
    )
  }

  // 1. Font search picker Escape -> closes and focuses .ProseMirror
  const fontCaret = page.locator('.sd-font-combobox[data-item="btn-fontFamily"] .sd-font-combobox__caret').first()
  await expect(fontCaret).toBeVisible({ timeout: 10_000 })
  await fontCaret.click()
  const fontSearch = page.getByTestId('word-font-search')
  await expect(fontSearch).toBeVisible({ timeout: 5_000 })
  await expect(fontSearch).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(fontSearch).toBeHidden({ timeout: 5_000 })
  await expectProseMirrorFocused()

  // 2. Font size input Escape -> reverts value, blurs, and focuses .ProseMirror
  const fontSizeInput = page.locator('.button-text-input--font-size').first()
  await expect(fontSizeInput).toBeVisible()
  const originalSize = await fontSizeInput.inputValue()
  await fontSizeInput.click()
  await fontSizeInput.fill('36')
  await page.keyboard.press('Escape')
  await expect(fontSizeInput).toHaveValue(originalSize)
  await expectProseMirrorFocused()

  // 3. Word color picker Escape -> closes menu and focuses .ProseMirror
  const colorTrigger = page.locator(".word-editor-panel [data-item='btn-color']").first()
  await expect(colorTrigger).toBeVisible()
  await colorTrigger.click()
  const colorPicker = page.locator('[data-word-font-color-picker="true"]').first()
  await expect(colorPicker).toBeVisible({ timeout: 5_000 })
  const firstSwatch = colorPicker.locator('[data-word-color-swatch]').first()
  await firstSwatch.focus()
  await page.keyboard.press('Escape')
  await expect(colorPicker).toBeHidden({ timeout: 5_000 })
  await expectProseMirrorFocused()

  // 4. Word table picker Escape -> closes menu and focuses .ProseMirror
  const tableTrigger = page.locator(".word-editor-panel [data-item='btn-table']").first()
  await tableTrigger.click()
  const tablePicker = page.locator('.word-table-picker').first()
  await expect(tablePicker).toBeVisible({ timeout: 5_000 })
  await expect(tablePicker.locator('button[role="gridcell"][data-row="1"][data-col="1"]')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(tablePicker).toBeHidden({ timeout: 5_000 })
  await expectProseMirrorFocused()

  // 5. Word zoom popup Escape & custom input Enter -> closes popup and focuses .ProseMirror
  const zoomTrigger = page.getByTestId('word-zoom-trigger')
  await zoomTrigger.click()
  const zoomPopup = page.getByTestId('word-zoom-popup')
  await expect(zoomPopup).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(zoomPopup).toBeHidden()
  await expectProseMirrorFocused()

  await zoomTrigger.click()
  await expect(zoomPopup).toBeVisible()
  const customZoomInput = page.getByTestId('word-zoom-custom-input')
  await customZoomInput.fill('110')
  await customZoomInput.press('Enter')
  await expect(zoomPopup).toBeHidden()
  await expectProseMirrorFocused()

  if (process.env.WAE_OVERLAY_FOCUS_WORD_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_OVERLAY_FOCUS_WORD_SCREENSHOT })
  }
})

test('Excel overlays (font picker, circular color picker, Find & Replace) dismiss on Escape and restore worksheet focus', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const workbook = new ExcelJS.Workbook()
  workbook.addWorksheet('Sheet1').getCell('A1').value = 'FocusTest'
  const xlsxBytes = Array.from(new Uint8Array(await workbook.xlsx.writeBuffer()))

  await installMultiFileMock(
    page,
    [{ path: '/mock/escape-focus.xlsx', grantId: 'xlsx-grant', extension: 'xlsx', bytes: xlsxBytes }],
    '/mock/escape-focus.xlsx',
  )
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  const shell = page.getByTestId('excel-editor-shell')
  await expect(shell.locator('canvas').first()).toBeVisible({ timeout: 30_000 })
  await page.waitForTimeout(400)

  const expectOverlayFocused = async () => {
    await page.waitForFunction(
      () => Boolean(document.activeElement?.matches('.fortune-sheet-overlay')),
      { timeout: 5_000 },
    )
  }

  // 1. Excel font picker Escape -> closes and focuses .fortune-sheet-overlay
  const fontComboArrow = shell.locator('.fortune-toobar-combo-container .fortune-toolbar-combo-arrow').first()
  await expect(fontComboArrow).toBeVisible({ timeout: 10_000 })
  await fontComboArrow.click()
  const excelPickerSearch = shell.locator('.fortune-toolbar-combo-popup input[type="text"]').first()
  await expect(excelPickerSearch).toBeVisible({ timeout: 5_000 })
  await expect(excelPickerSearch).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(excelPickerSearch).toBeHidden({ timeout: 5_000 })
  await expectOverlayFocused()

  // 2. Excel Find & Replace (#fortune-search-replace) dynamically mounted -> decorated & Escape restores overlay focus
  await page.keyboard.press('Control+f')
  const searchDialog = shell.locator('#fortune-search-replace')
  await expect(searchDialog).toBeVisible({ timeout: 5_000 })
  await expect(searchDialog.locator('[data-fortune-close-control="true"]').first()).toBeAttached({ timeout: 5_000 })
  await page.keyboard.press('Escape')
  await expect(searchDialog).toBeHidden({ timeout: 5_000 })
  await expectOverlayFocused()

  // 3. Excel circular color picker Escape -> closes and restores .fortune-sheet-overlay focus
  const bgColorButton = shell.locator('[data-excel-color-combo="background"] .fortune-toolbar-combo-button').first()
  await expect(bgColorButton).toBeVisible({ timeout: 5_000 })
  await bgColorButton.click()
  const circularPicker = shell.locator('.excel-circular-color-picker').first()
  if (!(await circularPicker.isVisible().catch(() => false))) {
    const customColorTrigger = shell.locator('.fortune-toolbar-combo-popup button, .fortune-toolbar-combo-popup .fortune-toolbar-select-option').first()
    if (await customColorTrigger.isVisible().catch(() => false)) {
      await customColorTrigger.click()
    }
  }
  await expect(circularPicker).toBeVisible({ timeout: 5_000 })
  const hexInput = circularPicker.locator('.excel-color-hex-input')
  await hexInput.focus()
  await page.keyboard.press('Escape')
  await expect(circularPicker).toBeHidden({ timeout: 5_000 })
  await expectOverlayFocused()

  if (process.env.WAE_OVERLAY_FOCUS_EXCEL_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_OVERLAY_FOCUS_EXCEL_SCREENSHOT })
  }
})

test('Text/Markdown FindBar, CodeEditor overlays, and Presentation overlays handle Escape and focus restoration', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const deckBytes = await makeMinimalDeck()
  const mdText = '# Heading\n\nAlpha beta gamma alpha.\n'
  const tsText = 'export const greeting = "hello world"\nexport const count = 42\n'

  await installMultiFileMock(
    page,
    [
      { path: '/mock/notes.md', grantId: 'md-grant', extension: 'md', text: mdText },
      { path: '/mock/sample.ts', grantId: 'ts-grant', extension: 'ts', text: tsText },
      { path: '/mock/deck.pptx', grantId: 'ppt-grant', extension: 'pptx', bytes: deckBytes },
    ],
    '/mock/notes.md',
  )
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')

  // --- 1. Text/Markdown Editor (formatted view) ---
  const viewModeBtn = page.getByTestId('notepad-status-view-mode')
  await expect(viewModeBtn).toBeVisible({ timeout: 20_000 })
  await viewModeBtn.click()
  await page.locator('[role="menuitemcheckbox"]').first().click()
  const formattedView = page.getByTestId('text-editor-formatted-view')
  await expect(formattedView).toBeVisible({ timeout: 10_000 })
  await formattedView.click()
  await page.keyboard.press('Control+f')

  const findInput = page.getByTestId('text-find-input')
  await expect(findInput).toBeVisible()
  await expect(findInput).toBeFocused()
  await findInput.fill('Alpha')

  // Expand replace mode -> should focus replace input instead of re-selecting find input
  const expandReplaceBtn = findInput.locator('xpath=ancestor::div[contains(@class, "flex")]/button[1]')
  await expandReplaceBtn.click()
  const replaceInput = page.getByTestId('text-replace-input')
  await expect(replaceInput).toBeVisible()
  await expect(replaceInput).toBeFocused()
  await expect(findInput).toHaveValue('Alpha')

  // Escape closes FindBar and restores focus to formatted preview
  await page.keyboard.press('Escape')
  await expect(findInput).toBeHidden()
  await expect(formattedView).toBeFocused()

  // --- 2. Code Editor ---
  await page.getByTestId('shell-document-tab-bar').getByText('sample.ts', { exact: true }).click()
  const monacoEditor = page.locator('.monaco-editor').first()
  await expect(monacoEditor).toBeVisible({ timeout: 20_000 })
  await page.waitForTimeout(300)

  const expectMonacoFocused = async () => {
    await page.waitForFunction(
      () => Boolean(document.activeElement?.closest('.monaco-editor')),
      { timeout: 5_000 },
    )
  }

  // Right-click context menu -> Escape restores Monaco focus
  const editorBox = await monacoEditor.boundingBox()
  expect(editorBox).not.toBeNull()
  if (!editorBox) return
  await page.mouse.click(editorBox.x + 120, editorBox.y + 40, { button: 'right' })
  const codeContextMenu = page.locator('[data-code-context-menu]')
  await expect(codeContextMenu).toBeVisible({ timeout: 5_000 })
  await page.keyboard.press('Escape')
  await expect(codeContextMenu).toBeHidden()
  await expectMonacoFocused()

  // Inline chat -> Escape restores Monaco focus
  await page.keyboard.press('Control+i')
  const inlineChat = page.getByTestId('code-inline-chat')
  await expect(inlineChat).toBeVisible({ timeout: 5_000 })
  await page.keyboard.press('Escape')
  await expect(inlineChat).toBeHidden()
  await expectMonacoFocused()

  // Inline chat -> Close button restores Monaco focus
  await page.keyboard.press('Control+i')
  await expect(inlineChat).toBeVisible({ timeout: 5_000 })
  await inlineChat.locator('button').last().click()
  await expect(inlineChat).toBeHidden()
  await expectMonacoFocused()

  // --- 3. Presentation Viewer ---
  await page.getByTestId('shell-document-tab-bar').getByText('deck.pptx', { exact: true }).click()
  const viewer = page.getByTestId('presentation-viewer')
  await expect(viewer).toHaveAttribute('data-presentation-state', 'ready', { timeout: 20_000 })

  // Page input Escape -> restores old page number, does not navigate, returns stage focus
  const pageInput = page.getByTestId('presentation-page-input')
  await expect(pageInput).toHaveValue('1')
  await pageInput.click()
  await pageInput.fill('2')
  await page.keyboard.press('Escape')
  await expect(pageInput).toHaveValue('1')
  await expect(viewer).toBeFocused()

  // Inline edit field Escape -> closes inline field and restores stage focus
  const slideCanvas = viewer.locator('.presentation-slide-host svg, .presentation-slide-host canvas, .presentation-slide-host > div').first()
  const slideBox = await slideCanvas.boundingBox()
  expect(slideBox).not.toBeNull()
  if (!slideBox) return
  await page.mouse.click(slideBox.x + slideBox.width * 0.35, slideBox.y + slideBox.height * 0.25)
  const inlineEdit = page.getByTestId('presentation-inline-edit')
  await expect(inlineEdit).toBeVisible({ timeout: 5_000 })
  await page.keyboard.press('Escape')
  await expect(inlineEdit).toBeHidden()
  await expect(viewer).toBeFocused()

  if (process.env.WAE_OVERLAY_FOCUS_PPT_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_OVERLAY_FOCUS_PPT_SCREENSHOT })
  }
})

test('TextEditor Escape dismisses only top-most overlay (FindBar menu, GoToLineDialog, PageSetupDialog, IME)', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const noteText = 'Line 1 Alpha\nLine 2 Beta\nLine 3 Alpha\n'

  await installMultiFileMock(
    page,
    [{ path: '/mock/layered-escape.txt', grantId: 'txt-grant', extension: 'txt', text: noteText }],
    '/mock/layered-escape.txt',
  )
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  const textarea = page.getByTestId('text-editor-input')
  await expect(textarea).toBeVisible({ timeout: 30_000 })
  await textarea.click()

  // 1. FindBar + "More options" dropdown menu:
  //    1st Escape closes only the dropdown menu, keeps FindBar open, and returns focus to trigger button.
  //    2nd Escape closes FindBar and restores focus to textarea.
  await page.keyboard.press('Control+f')
  const findInput = page.getByTestId('text-find-input')
  await expect(findInput).toBeVisible()
  await expect(findInput).toBeFocused()
  await findInput.fill('Alpha')

  const moreOptionsBtn = findInput.locator('xpath=ancestor::div[contains(@class, "items-center")][1]//button[@aria-haspopup="menu"]')
  await expect(moreOptionsBtn).toBeVisible()
  await moreOptionsBtn.click()
  const dropdownMenu = page.locator('[role="menu"]').first()
  await expect(dropdownMenu).toBeVisible({ timeout: 5_000 })

  if (process.env.WAE_TEXT_ESCAPE_MENU_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_TEXT_ESCAPE_MENU_SCREENSHOT })
  }

  await page.keyboard.press('Escape')
  await expect(dropdownMenu).toBeHidden({ timeout: 5_000 })
  await expect(findInput).toBeVisible()
  await expect(moreOptionsBtn).toBeFocused()

  await page.keyboard.press('Escape')
  await expect(findInput).toBeHidden({ timeout: 5_000 })
  await expect(textarea).toBeFocused()

  // 2. FindBar + GoToLineDialog:
  //    1st Escape closes only GoToLineDialog, keeps FindBar open, and restores focus to FindBar input.
  //    2nd Escape closes FindBar and restores focus to textarea.
  await page.keyboard.press('Control+f')
  await expect(findInput).toBeVisible()
  await expect(findInput).toBeFocused()

  await page.keyboard.press('Control+g')
  const goToInput = page.locator('#notepad-go-to-line')
  await expect(goToInput).toBeVisible({ timeout: 5_000 })
  await expect(page.locator('[role="dialog"][aria-modal="true"]')).toBeVisible()

  if (process.env.WAE_TEXT_ESCAPE_MODAL_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_TEXT_ESCAPE_MODAL_SCREENSHOT })
  }

  await page.keyboard.press('Escape')
  await expect(goToInput).toBeHidden({ timeout: 5_000 })
  await expect(findInput).toBeVisible()
  await expect(findInput).toBeFocused()

  await page.keyboard.press('Escape')
  await expect(findInput).toBeHidden({ timeout: 5_000 })
  await expect(textarea).toBeFocused()

  // 3. FindBar + PageSetupDialog:
  //    1st Escape closes only PageSetupDialog and keeps FindBar open.
  //    2nd Escape closes FindBar and restores focus to textarea.
  await page.keyboard.press('Control+f')
  await expect(findInput).toBeVisible()
  await expect(findInput).toBeFocused()

  const fileMenuBtn = page.getByTestId('notepad-menu-file')
  await fileMenuBtn.click()
  const fileMenuContent = page.getByTestId('notepad-menu-content-file')
  await expect(fileMenuContent).toBeVisible({ timeout: 5_000 })
  await fileMenuContent.getByRole('menuitem', { name: /Page setup|页面设置/i }).click()

  const pageSizeSelect = page.locator('#notepad-page-size')
  await expect(pageSizeSelect).toBeVisible({ timeout: 5_000 })

  await page.keyboard.press('Escape')
  await expect(pageSizeSelect).toBeHidden({ timeout: 5_000 })
  await expect(findInput).toBeVisible()

  await findInput.focus()
  await page.keyboard.press('Escape')
  await expect(findInput).toBeHidden({ timeout: 5_000 })
  await expect(textarea).toBeFocused()

  // 4. Chinese IME composition in FindBar input:
  //    Escape during composition must NOT close FindBar.
  await page.keyboard.press('Control+f')
  await expect(findInput).toBeVisible()
  await expect(findInput).toBeFocused()

  await findInput.evaluate((input) => {
    const dispatchKey = (key: string, opts: { isComposing?: boolean; keyCode?: number }) => {
      const ev = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        isComposing: opts.isComposing ?? false,
      })
      if (typeof opts.keyCode === 'number') {
        Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
      }
      input.dispatchEvent(ev)
    }

    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: 'ceshi' }))
    dispatchKey('Escape', { isComposing: true, keyCode: 27 })
    dispatchKey('Escape', { isComposing: false, keyCode: 229 })
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '测试' }))
    dispatchKey('Escape', { isComposing: false, keyCode: 27 })
  })
  await expect(findInput).toBeVisible()

  await page.waitForTimeout(80)
  await findInput.press('Escape')
  await expect(findInput).toBeHidden({ timeout: 5_000 })
  await expect(textarea).toBeFocused()
})
