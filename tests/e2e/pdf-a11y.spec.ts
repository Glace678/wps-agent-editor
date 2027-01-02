import { expect, test, type Page } from './support/browser-acceptance'
import zlib from 'node:zlib'
import { e2eTestTimeout } from './support/timeouts'

function makeSolidPng(w: number, h: number): Uint8Array {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 4, 'ascii')
    data.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((1 + w * 3) * h, 120)
  for (let y = 0; y < h; y++) raw[y * (1 + w * 3)] = 0
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

async function buildMultiPageImagePdf(pageCount: number, withImageOnFirstPage = true): Promise<number[]> {
  const { default: mupdf } = await import('mupdf')
  const outBuf = new mupdf.Buffer()
  const writer = new mupdf.DocumentWriter(outBuf, 'pdf', 'compress')
  const helv = new mupdf.Font('Helvetica')

  for (let i = 0; i < pageCount; i += 1) {
    const dev = writer.beginPage([0, 0, 595, 842])
    const text = new mupdf.Text()
    text.showString(helv, [18, 0, 0, -18, 72, 100], `PDF A11y Page ${i + 1}`)
    dev.fillText(text, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, [0, 0, 0], 1)
    text.destroy()
    if (withImageOnFirstPage && i === 0) {
      const img = new mupdf.Image(makeSolidPng(200, 100))
      dev.fillImage(img, [200, 0, 0, 100, 72, 220], 1)
      img.destroy()
    }
    writer.endPage()
  }

  writer.close()
  return Array.from(outBuf.asUint8Array())
}

async function installPdfMock(page: Page, pdfBytes: number[]): Promise<void> {
  await page.addInitScript(({ bytes }: { bytes: number[] }) => {
    let currentPdf = Uint8Array.from(bytes)
    let modifiedAt = 1_788_825_600_000
    const toUint8 = (value: unknown): Uint8Array | null => {
      if (value instanceof Uint8Array) return value
      if (value instanceof ArrayBuffer) return new Uint8Array(value)
      if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      return null
    }
    let callbackId = 0
    const invoke = async (command: string, args: unknown): Promise<unknown> => {
      const binary = toUint8(args)
      switch (command) {
        case 'plugin:event|listen': return 1
        case 'plugin:event|unlisten': return null
        case 'files_get_home': return { path: '/mock/home', grantId: 'home-grant' }
        case 'files_session_load':
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path: '/mock/a11y.pdf', grantId: 'pdf-grant' }],
            activeFile: '/mock/a11y.pdf',
          }
        case 'files_stat':
          return {
            exists: true,
            size: currentPdf.byteLength,
            modifiedAt,
            createdAt: modifiedAt,
            extension: 'pdf',
          }
        case 'documents_read_file':
          return new Uint8Array(currentPdf)
        case 'documents_write_file':
          if (binary) {
            currentPdf = new Uint8Array(binary)
            modifiedAt += 1000
          }
          return { modifiedAt }
        case 'files_list':
        case 'files_search':
        case 'files_get_recent':
        case 'agents_list':
        case 'providers_list':
        case 'agents_conversations_list':
        case 'documents_list_fonts':
        case 'app_take_startup_files':
        case 'app_take_recovery_notices':
          return []
        case 'providers_auth_status': return {}
        case 'providers_detect_ollama': return { available: false, models: [] }
        case 'agents_conversations_import_codex':
          return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
        case 'documents_set_current_file':
        case 'documents_set_open_files':
          return { success: true }
        case 'files_session_save':
        case 'files_set_window_title':
          return null
        default:
          return null
      }
    }
    Object.defineProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', {
      configurable: true,
      value: { unregisterListener() {} },
    })
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {
        invoke,
        transformCallback: () => ++callbackId,
        unregisterCallback: () => {},
        convertFileSrc: (filePath: string) => filePath,
      },
    })
  }, { bytes: pdfBytes })
}

test('PdfPageOrganizer roving listbox keyboard navigation, labeled icon buttons, and dark/light placeholder contrast', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  // 26 pages triggers IntersectionObserver lazy thumbnails so lower pages render unloaded page-number placeholders
  await installPdfMock(page, await buildMultiPageImagePdf(26, false))
  await page.setViewportSize({ width: 1360, height: 820 })
  await page.goto('/')
  await expect(page.locator('[data-page-num="1"] > canvas')).toBeVisible({ timeout: 30_000 })

  // Open organizer sidebar
  await page.getByTestId('pdf-toggle-organizer').click()
  const organizer = page.getByTestId('pdf-page-organizer')
  await expect(organizer).toBeVisible({ timeout: 10_000 })

  const listbox = organizer.locator('[role="listbox"]')
  await expect(listbox).toBeVisible()
  await expect(listbox).toHaveAttribute('aria-multiselectable', 'true')

  const page1 = page.getByTestId('pdf-organizer-page-1').locator('[role="option"]')
  const page2 = page.getByTestId('pdf-organizer-page-2').locator('[role="option"]')
  const page3 = page.getByTestId('pdf-organizer-page-3').locator('[role="option"]')

  await expect(page1).toHaveAttribute('role', 'option')
  await expect(page1).toHaveAttribute('tabindex', '0')
  await expect(page2).toHaveAttribute('tabindex', '-1')

  // Focus the last toolbar button before listbox and press Tab: must land on the active page card
  const exportPngBtn = page.getByTestId('pdf-organizer-export-png')
  await exportPngBtn.focus()
  await page.keyboard.press('Tab')
  await expect(page1).toBeFocused()

  // ArrowDown moves focus and selection to page 2
  await page.keyboard.press('ArrowDown')
  await expect(page2).toBeFocused()
  await expect(page2).toHaveAttribute('tabindex', '0')
  await expect(page1).toHaveAttribute('tabindex', '-1')
  await expect(page2).toHaveAttribute('aria-selected', 'true')
  await expect(page1).toHaveAttribute('aria-selected', 'false')

  // Shift+ArrowDown extends selection to page 2 and page 3
  await page.keyboard.press('Shift+ArrowDown')
  await expect(page3).toBeFocused()
  await expect(page2).toHaveAttribute('aria-selected', 'true')
  await expect(page3).toHaveAttribute('aria-selected', 'true')

  // Home returns to page 1, Control+ArrowDown + Space multi-selects page 1 and page 2
  await page.keyboard.press('Home')
  await expect(page1).toBeFocused()
  await expect(page1).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Control+ArrowDown')
  await expect(page2).toBeFocused()
  await page.keyboard.press('Space')
  await expect(page1).toHaveAttribute('aria-selected', 'true')
  await expect(page2).toHaveAttribute('aria-selected', 'true')

  // Verify all 10 icon-only buttons have non-empty aria-label and focus-visible classes
  const tenButtons = [
    'pdf-organizer-insert-blank',
    'pdf-organizer-merge-pdf',
    'pdf-organizer-rotate',
    'pdf-organizer-delete',
    'pdf-organizer-export-pdf',
    'pdf-organizer-export-png',
    'pdf-organizer-move-up-1',
    'pdf-organizer-move-down-1',
    'pdf-organizer-rotate-1',
    'pdf-organizer-delete-1',
  ]
  for (const id of tenButtons) {
    const btn = page.getByTestId(id)
    const label = await btn.getAttribute('aria-label')
    expect((label ?? '').trim().length).toBeGreaterThan(0)
    const cls = await btn.getAttribute('class')
    expect(cls ?? '').toContain('focus-visible:ring-2')
  }

  // Verify unloaded page number placeholder contrast >= 4.5:1 in BOTH light mode and dark mode
  const measurePlaceholderContrast = async () => page.evaluate(() => {
    const parseRgb = (cssColor: string): [number, number, number] => {
      const m = cssColor.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/)
      if (!m) throw new Error(`Cannot parse color: ${cssColor}`)
      return [Number(m[1]), Number(m[2]), Number(m[3])]
    }
    const toLin = (c: number) => {
      const s = c / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    }
    const lum = (rgb: [number, number, number]) => 0.2126 * toLin(rgb[0]) + 0.7152 * toLin(rgb[1]) + 0.0722 * toLin(rgb[2])
    const placeholder = document.querySelector<HTMLElement>('[data-testid^="pdf-organizer-page-placeholder-"]')
    if (!placeholder || !placeholder.parentElement) return null
    const fg = parseRgb(getComputedStyle(placeholder).color)
    const bg = parseRgb(getComputedStyle(placeholder.parentElement).backgroundColor)
    const l1 = Math.max(lum(fg), lum(bg))
    const l2 = Math.min(lum(fg), lum(bg))
    return (l1 + 0.05) / (l2 + 0.05)
  })

  await page.evaluate(() => {
    document.documentElement.classList.remove('dark')
    document.documentElement.classList.add('light')
  })
  const lightContrast = await measurePlaceholderContrast()
  expect(lightContrast).not.toBeNull()
  expect(lightContrast!).toBeGreaterThanOrEqual(4.5)
  if (process.env.WAE_E2E_SCREENSHOTS === '1') {
    await page.screenshot({ path: '/tmp/pdf-a11y-organizer-light.png' })
  }

  await page.evaluate(() => {
    document.documentElement.classList.remove('light')
    document.documentElement.classList.add('dark')
  })
  const darkContrast = await measurePlaceholderContrast()
  expect(darkContrast).not.toBeNull()
  expect(darkContrast!).toBeGreaterThanOrEqual(4.5)
  if (process.env.WAE_E2E_SCREENSHOTS === '1') {
    await page.screenshot({ path: '/tmp/pdf-a11y-organizer-dark.png' })
  }
})

test('PdfViewer print progress dialog traps Tab focus, exposes aria-labelledby & progressbar, closes on Escape, and restores focus', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  // Slow down print window opening slightly so the progress dialog stays open while we verify focus trapping & progressbar
  await page.addInitScript(() => {
    window.print = () => {}
  })
  await installPdfMock(page, await buildMultiPageImagePdf(24, false))
  await page.setViewportSize({ width: 1360, height: 820 })
  await page.goto('/')
  await expect(page.locator('[data-page-num="1"] > canvas')).toBeVisible({ timeout: 30_000 })

  // Focus a toolbar trigger before pressing Ctrl+P so focus restoration target is deterministic
  const triggerBtn = page.getByTestId('pdf-toggle-organizer')
  await triggerBtn.focus()
  await expect(triggerBtn).toBeFocused()

  await page.keyboard.press('Control+p')
  const dialog = page.getByTestId('pdf-print-progress')
  await expect(dialog).toBeVisible({ timeout: 15_000 })

  // Verify dialog ARIA attributes & aria-labelledby link
  await expect(dialog).toHaveAttribute('role', 'dialog')
  await expect(dialog).toHaveAttribute('aria-modal', 'true')
  const labelledBy = await dialog.getAttribute('aria-labelledby')
  expect(labelledBy).toBeTruthy()
  const titleText = await page.locator(`[id="${labelledBy}"]`).textContent()
  expect((titleText ?? '').trim().length).toBeGreaterThan(0)

  // Verify progressbar semantics
  const progressbar = dialog.locator('[role="progressbar"]')
  await expect(progressbar).toHaveAttribute('aria-valuemin', '0')
  await expect(progressbar).toHaveAttribute('aria-valuemax', '100')
  const valueNow = Number(await progressbar.getAttribute('aria-valuenow'))
  expect(Number.isFinite(valueNow) && valueNow >= 0 && valueNow <= 100).toBe(true)

  // Verify focus moved into dialog and Tab stays trapped inside
  const cancelBtn = page.getByTestId('pdf-print-cancel')
  await expect(cancelBtn).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(cancelBtn).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(cancelBtn).toBeFocused()

  if (process.env.WAE_E2E_SCREENSHOTS === '1') {
    await page.screenshot({ path: '/tmp/pdf-a11y-print-modal.png' })
  }

  // Escape cancels print, closes dialog, and restores focus to trigger
  await page.keyboard.press('Escape')
  await expect(dialog).not.toBeVisible({ timeout: 10_000 })
  await expect(triggerBtn).toBeFocused()
})

test('PdfPageImageLayer avoids nested interactive elements, supports Enter/Space selection, exposes sibling labeled actions, and restores focus on delete', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installPdfMock(page, await buildMultiPageImagePdf(1, true))
  await page.setViewportSize({ width: 1360, height: 820 })
  await page.goto('/')
  await expect(page.locator('[data-page-num="1"] > canvas')).toBeVisible({ timeout: 30_000 })

  // Enter edit mode
  await page.getByTestId('pdf-edit-mode').click()
  const imgHit = page.locator('[data-pdf-page-image="0-0"]')
  await expect(imgHit).toBeVisible({ timeout: 10_000 })

  // Focus image hit target and activate with Enter
  await imgHit.focus()
  await expect(imgHit).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(imgHit).toHaveAttribute('aria-pressed', 'true')

  const replaceBtn = page.getByTestId('pdf-page-image-replace-btn')
  const deleteBtn = page.getByTestId('pdf-page-image-delete-btn')
  await expect(replaceBtn).toBeVisible()
  await expect(deleteBtn).toBeVisible()

  // Verify zero nested interactive elements inside [data-pdf-page-image] and sibling relationship
  const structure = await page.evaluate(() => {
    const hit = document.querySelector('[data-pdf-page-image="0-0"]')
    const rep = document.querySelector('[data-testid="pdf-page-image-replace-btn"]')
    const del = document.querySelector('[data-testid="pdf-page-image-delete-btn"]')
    return {
      nestedCount: hit ? hit.querySelectorAll('button, [role="button"], a[href], input, select, textarea').length : -1,
      parentRole: hit?.parentElement?.getAttribute('role') ?? null,
      replaceInsideHit: Boolean(hit && rep && hit.contains(rep)),
      deleteInsideHit: Boolean(hit && del && hit.contains(del)),
      replaceAriaLabel: rep?.getAttribute('aria-label') ?? '',
      deleteAriaLabel: del?.getAttribute('aria-label') ?? '',
    }
  })
  expect(structure.nestedCount).toBe(0)
  expect(structure.parentRole).toBe('group')
  expect(structure.replaceInsideHit).toBe(false)
  expect(structure.deleteInsideHit).toBe(false)
  expect(structure.replaceAriaLabel.trim().length).toBeGreaterThan(0)
  expect(structure.deleteAriaLabel.trim().length).toBeGreaterThan(0)

  if (process.env.WAE_E2E_SCREENSHOTS === '1') {
    await page.screenshot({ path: '/tmp/pdf-a11y-image-actions.png' })
  }

  // Tab from image hit target -> Replace -> Delete, then press Enter to delete and verify deterministic focus restoration
  await page.keyboard.press('Tab')
  await expect(replaceBtn).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(deleteBtn).toBeFocused()
  await page.keyboard.press('Enter')

  await expect(page.locator('[data-pdf-page-image]')).toHaveCount(0, { timeout: 10_000 })
  const activeAfterDelete = await page.evaluate(() => ({
    tag: document.activeElement?.tagName ?? '',
    isPanel: Boolean(document.activeElement?.classList.contains('pdf-viewer-panel')),
  }))
  expect(activeAfterDelete.tag).not.toBe('BODY')
  expect(activeAfterDelete.isPanel).toBe(true)
})

test('PdfViewer layers Escape priority (toolbar dropdown > find bar > selection) and restores focus after closing find bar or page input', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installPdfMock(page, await buildMultiPageImagePdf(3, false))
  await page.setViewportSize({ width: 1360, height: 820 })
  await page.goto('/')
  await expect(page.locator('[data-page-num="1"] > canvas')).toBeVisible({ timeout: 30_000 })

  // Enter edit mode and create a committed text annotation so we have an active annotation selection.
  await page.getByTestId('pdf-edit-mode').click()
  await page.getByTestId('pdf-tool-text').click()
  await page.locator('[data-edit-page="0"]').click({ position: { x: 140, y: 180 } })
  const activeEditor = page.locator('.pdf-annot-text[contenteditable="true"]')
  await expect(activeEditor).toBeVisible({ timeout: 10_000 })
  await page.keyboard.type('Layered Escape test')
  await activeEditor.blur()

  const annotBox = page.locator('[data-annot-id]').first()
  await expect(annotBox).toBeVisible()
  await annotBox.click()
  const deleteBtn = page.getByTestId('pdf-edit-delete')
  await expect(deleteBtn).not.toHaveAttribute('aria-disabled', 'true')

  // Scenario 1: Selected annotation + open color dropdown -> Escape closes ONLY dropdown, annotation remains selected.
  await page.getByTestId('pdf-font-color').click()
  const colorMenu = page.getByTestId('pdf-font-color-menu')
  await expect(colorMenu).toBeVisible()
  await expect(colorMenu).toHaveAttribute('data-pdf-toolbar-popup', 'true')
  await page.keyboard.press('Escape')
  await expect(colorMenu).toHaveCount(0)
  await expect(deleteBtn).not.toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('pdf-font-color')).toBeFocused()

  // Scenario 2: Selected annotation + open FindBar + open color dropdown ->
  // 1st Escape closes dropdown only; 2nd Escape closes FindBar and restores focus; 3rd Escape clears selection.
  const scrollContainer = page.locator('[data-pdf-scroll-container]')
  await scrollContainer.focus()
  await expect(scrollContainer).toBeFocused()

  await page.keyboard.press('Control+f')
  const findBar = page.getByTestId('pdf-find-bar')
  await expect(findBar).toBeVisible()
  await expect(page.getByTestId('pdf-find-input')).toBeFocused()

  await page.getByTestId('pdf-font-color').click()
  await expect(colorMenu).toBeVisible()
  if (process.env.WAE_E2E_SCREENSHOTS === '1') {
    await page.screenshot({ path: '/tmp/pdf-escape-layered-dropdown-and-find.png' })
  }

  // 1st Escape: closes dropdown only; FindBar stays open and annotation stays selected.
  await page.keyboard.press('Escape')
  await expect(colorMenu).toHaveCount(0)
  await expect(findBar).toBeVisible()
  await expect(deleteBtn).not.toHaveAttribute('aria-disabled', 'true')

  // 2nd Escape: closes FindBar and restores focus to scroll container; annotation stays selected.
  await page.keyboard.press('Escape')
  await expect(findBar).toHaveCount(0)
  await expect(scrollContainer).toBeFocused()
  await expect(deleteBtn).not.toHaveAttribute('aria-disabled', 'true')

  // 3rd Escape: clears annotation selection.
  await page.keyboard.press('Escape')
  await expect(deleteBtn).toHaveAttribute('aria-disabled', 'true')

  // Scenario 3: Page input Escape cancels input and restores focus to previously focused control.
  const organizerBtn = page.getByTestId('pdf-toggle-organizer')
  await organizerBtn.focus()
  await expect(organizerBtn).toBeFocused()
  await page.keyboard.press('Control+g')
  const pageInput = page.getByTestId('pdf-page-input')
  await expect(pageInput).toBeFocused()
  await page.keyboard.type('2')
  await page.keyboard.press('Escape')
  await expect(pageInput).toHaveValue('1')
  await expect(organizerBtn).toBeFocused()

  // Scenario 4: Disconnected previous focus target falls back to scrollRef when closing FindBar.
  const editBoldBtn = page.getByTestId('pdf-edit-bold')
  await editBoldBtn.focus()
  await expect(editBoldBtn).toBeFocused()
  await page.keyboard.press('Control+f')
  await expect(findBar).toBeVisible()
  // Exit edit mode while FindBar is open so pdf-edit-bold unmounts (!isConnected).
  await page.getByTestId('pdf-edit-mode').click()
  await expect(editBoldBtn).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(findBar).toHaveCount(0)
  await expect(scrollContainer).toBeFocused()
})

function buildOutlinedPdf(): number[] {
  const pageCount = 6
  const pageObjStart = 4
  const outlineRootObj = pageObjStart + pageCount // 10
  const chapter1Obj = outlineRootObj + 1 // 11
  const section11Obj = outlineRootObj + 2 // 12
  const chapter2Obj = outlineRootObj + 3 // 13
  const appendixGroupObj = outlineRootObj + 4 // 14
  const appendixAObj = outlineRootObj + 5 // 15
  const contentObjStart = appendixAObj + 1 // 16

  const kids = Array.from({ length: pageCount }, (_, i) => `${pageObjStart + i} 0 R`).join(' ')
  const objects: string[] = [
    `<< /Type /Catalog /Pages 2 0 R /Outlines ${outlineRootObj} 0 R >>`,
    `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]

  for (let i = 0; i < pageCount; i += 1) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjStart + i} 0 R >>`,
    )
  }

  objects.push(
    `<< /Type /Outlines /First ${chapter1Obj} 0 R /Last ${appendixGroupObj} 0 R /Count 3 >>`,
    `<< /Title (Chapter 1) /Parent ${outlineRootObj} 0 R /Next ${chapter2Obj} 0 R /First ${section11Obj} 0 R /Last ${section11Obj} 0 R /Count -1 /Dest [${pageObjStart} 0 R /Fit] >>`,
    `<< /Title (Section 1.1) /Parent ${chapter1Obj} 0 R /Dest [${pageObjStart + 1} 0 R /Fit] >>`,
    `<< /Title (Chapter 2) /Parent ${outlineRootObj} 0 R /Prev ${chapter1Obj} 0 R /Next ${appendixGroupObj} 0 R /Dest [${pageObjStart + 3} 0 R /Fit] >>`,
    `<< /Title (Appendix Group) /Parent ${outlineRootObj} 0 R /Prev ${chapter2Obj} 0 R /First ${appendixAObj} 0 R /Last ${appendixAObj} 0 R /Count -1 >>`,
    `<< /Title (Appendix A) /Parent ${appendixGroupObj} 0 R /Dest [${pageObjStart + 5} 0 R /Fit] >>`,
  )

  for (let i = 0; i < pageCount; i += 1) {
    const stream = `BT /F1 20 Tf 72 740 Td (PDF Outline A11y Page ${i + 1}) Tj ET`
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  }

  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets[index] = pdf.length
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Array.from(new TextEncoder().encode(pdf))
}

test('PdfViewer sidebar tablist and PdfOutlinePanel support full keyboard navigation without hijacking scroll keys', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installPdfMock(page, buildOutlinedPdf())
  await page.setViewportSize({ width: 1360, height: 820 })
  await page.goto('/')
  await expect(page.locator('[data-page-num="1"] > canvas')).toBeVisible({ timeout: 30_000 })

  // Open navigation sidebar
  await page.getByTestId('pdf-toggle-organizer').click()
  const sidebar = page.getByTestId('pdf-navigation-sidebar')
  await expect(sidebar).toBeVisible({ timeout: 10_000 })

  const thumbTab = page.getByTestId('pdf-sidebar-tab-thumbnails')
  const outlineTab = page.getByTestId('pdf-sidebar-tab-outline')
  await expect(thumbTab).toHaveAttribute('role', 'tab')
  await expect(thumbTab).toHaveAttribute('aria-selected', 'true')
  await expect(thumbTab).toHaveAttribute('tabindex', '0')
  await expect(outlineTab).toHaveAttribute('tabindex', '-1')

  const thumbControls = await thumbTab.getAttribute('aria-controls')
  const outlineControls = await outlineTab.getAttribute('aria-controls')
  expect(thumbControls).toBeTruthy()
  expect(outlineControls).toBeTruthy()
  await expect(sidebar.locator(`[id="${thumbControls}"][role="tabpanel"]`)).toBeVisible()

  // Switch from Thumbnails to Outline using ArrowRight
  await thumbTab.focus()
  await expect(thumbTab).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(outlineTab).toBeFocused()
  await expect(outlineTab).toHaveAttribute('aria-selected', 'true')
  await expect(outlineTab).toHaveAttribute('tabindex', '0')
  await expect(thumbTab).toHaveAttribute('tabindex', '-1')

  const outlineTabpanel = sidebar.locator(`[id="${outlineControls}"][role="tabpanel"]`)
  await expect(outlineTabpanel).toBeVisible()
  const outlinePanel = page.getByTestId('pdf-outline-panel')
  await expect(outlinePanel).toBeVisible()

  // Wait for outline tree to load and verify direct <ul role="tree"> ownership & zero nested buttons
  const tree = outlinePanel.locator('ul[role="tree"]')
  await expect(tree).toBeVisible({ timeout: 10_000 })
  const treeAudit = await page.evaluate(() => {
    const treeEl = document.querySelector('[data-testid="pdf-outline-panel"] [role="tree"]')
    if (!treeEl) {
      return null
    }
    return {
      tagName: treeEl.tagName,
      directChildRoles: Array.from(treeEl.children).map((el) => el.getAttribute('role')),
      nestedButtons: treeEl.querySelectorAll('button').length,
    }
  })
  expect(treeAudit).toEqual({
    tagName: 'UL',
    directChildRoles: ['treeitem', 'treeitem', 'treeitem'],
    nestedButtons: 0,
  })

  // Tab from Outline tab into the first treeitem (Chapter 1)
  await page.keyboard.press('Tab')
  const chapter1 = tree.locator('> li[role="treeitem"]').nth(0)
  const chapter2 = tree.locator('> li[role="treeitem"]').nth(1)
  const appendixGroup = tree.locator('> li[role="treeitem"]').nth(2)
  await expect(chapter1).toBeFocused()
  await expect(chapter1).toHaveAttribute('aria-expanded', 'false')

  // Expand Chapter 1 with ArrowRight, then move into Section 1.1 with second ArrowRight
  await page.keyboard.press('ArrowRight')
  await expect(chapter1).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('ArrowRight')
  const section11 = chapter1.locator('ul[role="group"] > li[role="treeitem"]').first()
  await expect(section11).toBeFocused()

  if (process.env.WAE_E2E_SCREENSHOTS === '1') {
    await page.screenshot({ path: '/tmp/pdf-a11y-outline-tree-focus.png' })
  }

  // Press Enter on Section 1.1 -> navigates to page 2
  await page.keyboard.press('Enter')
  const pageInput = page.getByTestId('pdf-page-input')
  await expect(pageInput).toHaveValue('2', { timeout: 10_000 })

  // Press End and PageDown while focus is inside the outline tree -> main PDF scroll viewport must NOT jump
  const scrollContainer = page.locator('[data-pdf-scroll-container]')
  const scrollTopBefore = await scrollContainer.evaluate((el) => el.scrollTop)
  await page.keyboard.press('End')
  await expect(appendixGroup).toBeFocused()
  await page.keyboard.press('PageDown')
  const scrollTopAfter = await scrollContainer.evaluate((el) => el.scrollTop)
  expect(Math.abs(scrollTopAfter - scrollTopBefore)).toBeLessThanOrEqual(2)

  // ArrowUp moves to Chapter 2, Enter jumps to page 4
  await page.keyboard.press('ArrowUp')
  await expect(chapter2).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(pageInput).toHaveValue('4', { timeout: 10_000 })
})

