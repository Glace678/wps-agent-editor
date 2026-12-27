import { expect, test, type Page } from './support/browser-acceptance'
import fs from 'node:fs'
import zlib from 'node:zlib'
import { normalizePdfUnicodeText } from '../../src/lightweight-office/pdf/pdf-text-normalize'
import { e2eTestTimeout } from './support/timeouts'

function makeSolidPng(w: number, h: number, r = 140, g = 140, b = 140): Uint8Array {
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
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  const raw = Buffer.alloc((1 + w * 3) * h)
  for (let y = 0; y < h; y++) {
    const rowStart = y * (1 + w * 3)
    raw[rowStart] = 0
    for (let x = 0; x < w; x++) {
      raw[rowStart + 1 + x * 3] = r
      raw[rowStart + 2 + x * 3] = g
      raw[rowStart + 3 + x * 3] = b
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

async function buildFidelityTestPdf(): Promise<number[]> {
  const { default: mupdf } = await import('mupdf')
  const outBuf = new mupdf.Buffer()
  const writer = new mupdf.DocumentWriter(outBuf, 'pdf', 'compress')
  const helv = new mupdf.Font('Helvetica')
  const monoBold = new mupdf.Font('Courier-Bold')
  const cjkPath = ['C:/Windows/Fonts/Deng.ttf', 'C:/Windows/Fonts/msyh.ttc', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'].find((p) => fs.existsSync(p))
  const textFont = cjkPath ? new mupdf.Font('DengXian-Regular', fs.readFileSync(cjkPath), 0) : helv
  const drawText = (dev: ReturnType<typeof writer.beginPage>, font: InstanceType<typeof mupdf.Font>, size: number, x: number, y: number, str: string, rgb: [number, number, number]) => {
    const t = new mupdf.Text()
    t.showString(font, [size, 0, 0, -size, x, y], str)
    dev.fillText(t, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, rgb, 1)
    t.destroy()
  }
  const dev = writer.beginPage([0, 0, 842, 595])
  const fsFloat = 16.00935173034668
  // Multi-line bullet group with hanging-indent space (8.65pt), negative tracking (-0.166pt), mixed red keyword, and Kangxi radicals
  const hasKangxiGlyphs = textFont.encodeCharacter('\u2F24') !== 0 && textFont.encodeCharacter('\u2F5A') !== 0
  const prefix1 = hasKangxiGlyphs ? 'LineOne \u2F24\u2F5A ' : 'LineOne alpha '
  const drawTracked = (font: InstanceType<typeof mupdf.Font>, size: number, x: number, y: number, str: string, rgb: [number, number, number]) => {
    let ax = x
    for (const ch of str) {
      drawText(dev, font, size, ax, y, ch, rgb)
      ax += Math.max(font.advanceGlyph(font.encodeCharacter(ch)), 0.25) * size - 0.166
    }
    return ax
  }
  drawText(dev, helv, fsFloat, 60, 70, '•', [0.15, 0.15, 0.15])
  const redStart = drawTracked(textFont, fsFloat, 74.25, 70, prefix1, [0.15, 0.15, 0.15])
  drawTracked(textFont, fsFloat, redStart, 70, 'REDKEY', [0.92, 0.08, 0.08])
  drawText(dev, helv, fsFloat, 60, 94, '•', [0.15, 0.15, 0.15])
  drawTracked(textFont, fsFloat, 74.25, 94, 'LineTwo beta details', [0.15, 0.15, 0.15])
  drawText(dev, helv, fsFloat, 60, 118, '•', [0.15, 0.15, 0.15])
  drawTracked(textFont, fsFloat, 74.25, 118, 'LineThree must remain completely visible here', [0.15, 0.15, 0.15])
  // Yellow-shaded monospace code box (mupdf Path.rect takes x0, y0, x1, y1)
  const bg = new mupdf.Path(); bg.rect(60, 160, 480, 220)
  dev.fillPath(bg, false, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, [0.94, 0.94, 0.65], 1)
  bg.destroy()
  drawText(dev, monoBold, 13.007599, 72, 194, '400549: mov %rax,(%rbx)', [0, 0, 0])
  // Embedded PNG image
  const img = new mupdf.Image(makeSolidPng(200, 100))
  dev.fillImage(img, [200, 0, 0, 100, 60, 260], 1)
  img.destroy()
  // Right-aligned numeric table cell
  drawText(dev, helv, 14, 560, 194, '123.45', [0, 0, 0])
  writer.endPage()
  writer.close()
  const doc = new mupdf.PDFDocument(Uint8Array.from(outBuf.asUint8Array()))
  doc.subsetFonts()
  const finalBuf = doc.saveToBuffer('compress=yes,garbage=deduplicate')
  return Array.from(finalBuf.asUint8Array())
}

async function installMock(page: Page, pdfBytes: number[], secondDocument = false): Promise<void> {
  await page.addInitScript(({ bytes, secondDocument }) => {
    let currentPdf = Uint8Array.from(bytes)
    let saveCount = 0
    let modifiedAt = 1_788_825_600_000
    const binaryBytes = (value: unknown): Uint8Array | null => {
      if (value instanceof Uint8Array) return value
      if (value instanceof ArrayBuffer) return new Uint8Array(value)
      if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      if (Array.isArray(value) && value.every((item) => Number.isInteger(item))) return Uint8Array.from(value as number[])
      return null
    }
    const invoke = async (command: string, args?: unknown): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null, currentDirectory: null, recentDirectories: [],
          openFiles: secondDocument
            ? [{ path: '/mock/fidelity.pdf', grantId: 'pdf-grant' }, { path: '/mock/second.pdf', grantId: 'second-pdf-grant' }]
            : [{ path: '/mock/fidelity.pdf', grantId: 'pdf-grant' }],
          activeFile: '/mock/fidelity.pdf',
        }
      }
      if (command === 'documents_read_file') return currentPdf.slice()
      if (command === 'documents_save_binary') {
        const nextBytes = binaryBytes(args)
        if (!nextBytes) throw new Error('Expected binary payload for documents_save_binary')
        currentPdf = new Uint8Array(nextBytes.byteLength)
        currentPdf.set(nextBytes)
        modifiedAt += 1_000
        saveCount += 1
        Reflect.set(window, '__WAE_FIDELITY_SAVE_COUNT__', saveCount)
        Reflect.set(window, '__WAE_FIDELITY_SAVED_PDF__', Array.from(currentPdf))
        return null
      }
      if (command === 'files_stat') {
        return { exists: true, size: currentPdf.length, modifiedAt, createdAt: 1_788_825_600_000, extension: 'pdf' }
      }
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (['files_list', 'files_search', 'files_get_recent', 'agents_list', 'agents_conversations_list', 'providers_list', 'documents_list_fonts', 'app_take_startup_files', 'app_take_recovery_notices'].includes(command)) return []
      return { success: true }
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __WAE_FIDELITY_SAVE_COUNT__: 0,
    })
  }, { bytes: pdfBytes, secondDocument })
}

test('PDF editing preserves colors, formats float font size, samples colored background, deletes embedded images, and renders crisply', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const pdfBytes = await buildFidelityTestPdf()
  await installMock(page, pdfBytes)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  const pageCanvas = page.locator('[data-page-num="1"] > canvas')
  await pageCanvas.waitFor({ timeout: 30_000 })
  await page.waitForTimeout(300)

  // 1. Crisp supersampled rendering even at DPR=1 (>= 1.9x canvasWidth/clientWidth with MIN_PDF_DEVICE_SCALE=2)
  const sharpness = await pageCanvas.evaluate((el: HTMLCanvasElement) => ({
    canvasWidth: el.width,
    clientWidth: el.clientWidth,
  }))
  expect(sharpness.canvasWidth).toBeGreaterThanOrEqual(Math.floor(sharpness.clientWidth * 1.9))

  // Enter edit mode
  await page.getByTestId('pdf-edit-mode').click()
  await page.locator('[data-pdf-body-paragraph]').first().waitFor({ timeout: 15_000 })

  // 2. Click multi-line bullet group with mixed red keyword + float 16.00935173pt size
  await page.locator('[data-pdf-body-paragraph]').first().click()
  const draft = page.locator('[data-pdf-body-draft="true"] .pdf-annot-text')
  await draft.waitFor({ timeout: 5_000 })

  // Font size toolbar label must be cleanly rounded ("16"), never raw 16.00935173034668
  const fontSizeText = (await page.getByTestId('pdf-font-size').textContent())?.trim()
  expect(fontSizeText).toBe('16')
  const fsBox = await page.getByTestId('pdf-font-size').evaluate((el) => ({ scrollW: el.scrollWidth, clientW: el.clientWidth }))
  expect(fsBox.scrollW).toBeLessThanOrEqual(fsBox.clientW + 1)

  // Red inline span must remain red (not turned black) and all 3 bullet lines must be fully unclipped
  const draftInfo = await draft.evaluate((el) => {
    const htmlEl = el as HTMLElement
    const spans = Array.from(htmlEl.querySelectorAll('span')).map((s) => ({
      text: s.textContent ?? '',
      color: getComputedStyle(s).color,
    }))
    const vp = htmlEl.closest<HTMLElement>('[data-pdf-text-viewport]')
    const walker = document.createTreeWalker(htmlEl, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    const tops = new Set<number>()
    while (walker.nextNode()) {
      range.selectNodeContents(walker.currentNode)
      for (const r of range.getClientRects()) if (r.width > 0) tops.add(Math.round(r.top))
    }
    const spaceSpan = htmlEl.querySelector<HTMLElement>('span[data-space-pt]')
    return {
      text: htmlEl.innerText,
      spans,
      hasWideSpaceSpan: Boolean(spaceSpan),
      renderedLines: tops.size,
      overflow: vp ? getComputedStyle(vp).overflow : '',
      scrollW: htmlEl.scrollWidth,
      clientW: htmlEl.clientWidth,
      scrollH: vp ? vp.scrollHeight : htmlEl.scrollHeight,
      clientH: vp ? vp.clientHeight : htmlEl.clientHeight,
    }
  })
  expect(draftInfo.text).toContain('LineThree must remain completely visible here')
  // Kangxi radicals must be normalized to standard CJK Unified Ideographs (一/大/片/入)
  expect(normalizePdfUnicodeText('\u2F00\u2F24\u2F5A\u2F0A')).toBe('一大片入')
  expect(draftInfo.text).not.toMatch(/[\u2F00-\u2FDF]/)
  if (draftInfo.text.includes('大')) expect(draftInfo.text).toContain('大片')
  // Must not wrap onto a 4th line or clip horizontally/vertically, and must preserve hanging-indent space
  expect(draftInfo.renderedLines).toBe(3)
  expect(draftInfo.hasWideSpaceSpan).toBe(true)
  expect(draftInfo.scrollW).toBeLessThanOrEqual(draftInfo.clientW + 2)
  expect(draftInfo.scrollH).toBeLessThanOrEqual(draftInfo.clientH + 3)
  const redSpan = draftInfo.spans.find((s) => s.text.includes('REDKEY'))
  expect(redSpan?.color).toMatch(/rgb\(\s*23[0-9],\s*2[0-9],\s*2[0-9]\s*\)/)
  await page.keyboard.press('Escape')

  // 3. Click assembly code over yellow shaded box: background must be sampled yellow (NOT #ffffff) + monospace
  const codePara = page.locator('[data-pdf-body-paragraph]').nth(1)
  await codePara.click()
  const codeDraft = page.locator('[data-pdf-body-draft="true"]')
  await codeDraft.waitFor({ timeout: 5_000 })
  const codeStyle = await codeDraft.evaluate((el) => {
    const vp = el.querySelector<HTMLElement>('[data-pdf-text-viewport]')
    const txt = el.querySelector<HTMLElement>('.pdf-annot-text')
    return {
      bg: vp ? getComputedStyle(vp).backgroundColor : '',
      ff: txt ? getComputedStyle(txt).fontFamily : '',
    }
  })
  expect(codeStyle.bg).not.toBe('rgb(255, 255, 255)')
  expect(codeStyle.ff.toLowerCase()).toMatch(/courier|consolas|mono/)
  await page.keyboard.press('Escape')

  // 4. Embedded PDF image can be selected, deleted, and undone
  const embeddedImg = page.locator('[data-pdf-page-image="0-0"]')
  await embeddedImg.waitFor({ timeout: 5_000 })
  await embeddedImg.click()
  await page.getByTestId('pdf-page-image-delete-btn').click()
  await expect(page.locator('[data-pdf-page-image]')).toHaveCount(0, { timeout: 10_000 })
  await page.getByTestId('pdf-edit-undo').click()
  await expect(page.locator('[data-pdf-page-image]')).toHaveCount(1, { timeout: 10_000 })
})

test('PDF fit to page follows a height-only window resize without changing document zoom', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installMock(page, await buildFidelityTestPdf())
  await page.setViewportSize({width: 1360, height: 820})
  await page.goto('/')
  await expect(page.locator('[data-page-num="1"] > canvas')).toBeVisible({timeout: 30_000})
  await page.getByTestId('pdf-fit-page').click()
  const box = () => page.locator('[data-page-num="1"]').first().evaluate(el => ({height:el.getBoundingClientRect().height, width:el.getBoundingClientRect().width}))
  const initial = await box()
  await page.setViewportSize({width: 1360, height: 450})
  await expect.poll(async () => (await box()).height).toBeLessThan(initial.height - 60)
  const short = await box()
  expect(short.height).toBeLessThan(450)
  await page.setViewportSize({width: 1360, height: 820})
  await expect.poll(async () => Math.abs((await box()).height - initial.height)).toBeLessThanOrEqual(2)
  await page.getByTestId('pdf-fit-page').click()
  await expect(page.getByTestId('pdf-fit-page')).toHaveAttribute('aria-pressed','false')
})

test('a delayed image read cannot insert a first PDF’s image into the next document', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installMock(page, await buildFidelityTestPdf(), true)
  await page.addInitScript(() => {
    const read = File.prototype.arrayBuffer
    File.prototype.arrayBuffer = async function () {
      if (this.name === 'held-first.png') {
        await new Promise<void>(resolve => Reflect.set(window, '__WPS_RELEASE_IMAGE_READ__', resolve))
        const bytes = await read.call(this)
        Reflect.set(window, '__WPS_IMAGE_READ_FINISHED__', true)
        return bytes
      }
      return read.call(this)
    }
  })
  await page.goto('/')
  const pageCanvas = page.locator('[data-page-num="1"] > canvas')
  await expect(pageCanvas).toBeVisible({ timeout: 30_000 })
  const firstRenderId = await pageCanvas.getAttribute('data-render-id')
  await page.getByTestId('pdf-edit-mode').click()
  const chooseImage = async (name: string, width: number) => {
    const choosing = page.waitForEvent('filechooser')
    await page.getByTestId('pdf-tool-image').click()
    await (await choosing).setFiles({ name, mimeType: 'image/png', buffer: Buffer.from(makeSolidPng(width, 24)) })
  }
  await chooseImage('held-first.png', 32)
  await expect.poll(() => page.evaluate(() => typeof Reflect.get(window, '__WPS_RELEASE_IMAGE_READ__'))).toBe('function')
  const tab = page.getByTestId('shell-document-tab-bar').getByRole('tab').filter({ hasText: 'second.pdf' })
  await tab.click()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await expect(pageCanvas).toBeVisible()
  await expect(pageCanvas).not.toHaveAttribute('data-render-id', firstRenderId ?? '')
  await page.getByTestId('pdf-edit-mode').click()
  await page.evaluate(() => {
    const release = Reflect.get(window, '__WPS_RELEASE_IMAGE_READ__')
    if (typeof release !== 'function') throw new Error('The held PDF image read was not registered')
    release()
  })
  await expect.poll(() => page.evaluate(() => Reflect.get(window, '__WPS_IMAGE_READ_FINISHED__'))).toBe(true)
  await chooseImage('second-document.png', 256)
  await expect.poll(() => page.locator('[data-annot-id]').evaluateAll(nodes => nodes.some(node =>
    node instanceof HTMLElement && Number.parseFloat(node.style.width) > 12))).toBe(true)
  // The current-worker mutation is a positive control. A leaked old mutation would leave two annotations.
  await expect(page.locator('[data-annot-id] > img')).toHaveCount(1)
  await page.getByTestId('pdf-edit-undo').click()
  await expect(page.locator('[data-annot-id] > img')).toHaveCount(0)
})

test('places the PDF insertion caret at the clicked glyph on a monospace line', async ({ page }, testInfo) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installMock(page, await buildFidelityTestPdf())
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await page.getByTestId('pdf-edit-mode').click()
  const paragraph = page.locator('[data-pdf-body-paragraph]').nth(1)
  const measurements = []
  for (const fraction of [0.2, 0.48, 0.73]) {
    await expect(paragraph).toBeVisible()
    await paragraph.scrollIntoViewIfNeeded()
    const box = await paragraph.boundingBox()
    if (!box) throw Error('The rendered code paragraph has no geometry')
    const x = box.x + box.width * fraction
    await page.mouse.click(x, box.y + box.height / 2)
    const draft = page.locator('[data-pdf-body-draft="true"] .pdf-annot-text')
    await expect(draft).toBeVisible()
    const measured = await draft.evaluate((element, clickX) => {
      const selection = element.ownerDocument.getSelection()
      if (!selection?.rangeCount || !selection.isCollapsed) throw Error('No collapsed insertion caret')
      const actual = selection.getRangeAt(0)
      if (!element.contains(actual.startContainer)) throw Error('Insertion caret escaped the edited paragraph')
      const caret = actual.getBoundingClientRect()
      const glyph = element.ownerDocument.createRange()
      const node = actual.startContainer
      const length = node.textContent?.length ?? 0
      if (node.nodeType !== Node.TEXT_NODE || length === 0) throw Error('Caret is not on the code text')
      const offset = Math.min(actual.startOffset, length - 1)
      glyph.setStart(node, offset)
      glyph.setEnd(node, offset + 1)
      return { distance: Math.abs(caret.left - clickX), glyphWidth: glyph.getBoundingClientRect().width }
    }, x)
    measurements.push({ fraction, ...measured })
    expect(measured.distance, JSON.stringify({ fraction, ...measured })).toBeLessThanOrEqual(measured.glyphWidth / 2 + 2)
    await page.keyboard.press('Escape')
    await expect(draft).toHaveCount(0)
  }
  await testInfo.attach('pdf-caret-positions', { body: JSON.stringify(measurements), contentType: 'application/json' })
})

test('PDF preserves alignment, style-only body edits, live Ctrl+Z, Fit-mode zoom step, and rotated background sampling', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installMock(page, await buildFidelityTestPdf())
  await page.setViewportSize({ width: 1280, height: 600 })
  await page.goto('/')
  const pageCanvas = page.locator('[data-page-num="1"] > canvas')
  await expect(pageCanvas).toBeVisible({ timeout: 30_000 })

  // 1. P2-1: Zoom Out from Fit Page steps below the fitted zoom rather than jumping back to a larger prior zoom.
  for (let i = 0; i < 5; i++) await page.getByTestId('pdf-zoom-in').click()
  const zoomedInPct = Number.parseInt((await page.getByTestId('pdf-zoom-reset').textContent()) ?? '0', 10)
  expect(zoomedInPct).toBeGreaterThanOrEqual(140)
  await page.getByTestId('pdf-fit-page').click()
  const fitPct = Number.parseInt((await page.getByTestId('pdf-zoom-reset').textContent()) ?? '0', 10)
  expect(fitPct).toBeLessThan(100)
  await page.getByTestId('pdf-zoom-out').click()
  const afterOutPct = Number.parseInt((await page.getByTestId('pdf-zoom-reset').textContent()) ?? '0', 10)
  expect(afterOutPct).toBeLessThan(fitPct)
  await page.getByTestId('pdf-zoom-reset').click()

  // 2. P1-1: Right-aligned numeric body cell renders with text-align: right.
  await page.getByTestId('pdf-edit-mode').click()
  const paragraphs = page.locator('[data-pdf-body-paragraph]')
  await expect(paragraphs).toHaveCount(3, { timeout: 15_000 })
  await paragraphs.nth(2).click()
  const rightDraft = page.locator('[data-pdf-body-draft="true"] .pdf-annot-text')
  await expect(rightDraft).toBeVisible()
  await expect(rightDraft).toHaveCSS('text-align', 'right')
  await page.keyboard.press('Escape')

  // 3. P1-4: Under 90° rotation, background color sampling of the yellow code box still samples yellow.
  const beforeRotateRenderId = await pageCanvas.getAttribute('data-render-id')
  await page.getByTestId('pdf-rotate-right').click()
  await expect(pageCanvas).not.toHaveAttribute('data-render-id', beforeRotateRenderId ?? '', { timeout: 15_000 })
  await paragraphs.nth(1).click()
  const rotatedBg = await page.locator('[data-pdf-body-draft="true"] [data-pdf-text-viewport]')
    .evaluate((el) => getComputedStyle(el).backgroundColor)
  expect(rotatedBg).not.toBe('rgb(255, 255, 255)')
  await page.keyboard.press('Escape')
  await page.getByTestId('pdf-rotate-left').click()

  // 4. P0-3: Style-only edit (color change without altering text) on a body draft persists via Ctrl+S.
  await paragraphs.nth(2).click()
  await expect(rightDraft).toBeVisible()
  await page.getByTestId('pdf-font-color').click()
  await page.getByTestId('pdf-font-color-menu').getByRole('option', { name: '#ff0000', exact: true }).click()
  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => Reflect.get(window, '__WAE_FIDELITY_SAVE_COUNT__'))).toBe(1)
  const savedRedAnnot = page.locator('[data-annot-id] .pdf-annot-text').first()
  await expect(savedRedAnnot).toBeVisible({ timeout: 20_000 })
  await expect(savedRedAnnot).toHaveCSS('color', 'rgb(255, 0, 0)')

  // 5. P1-5: Pressing Ctrl+Z while actively typing in a new text box does NOT delete the box via MuPDF journal undo.
  await expect(page.getByTestId('pdf-edit-mode')).toHaveAttribute('aria-pressed', 'true')
  await page.getByTestId('pdf-tool-text').click()
  await page.locator('[data-edit-page="0"]').click({ position: { x: 420, y: 320 } })
  const activeEditor = page.locator('.pdf-annot-text[contenteditable="true"]')
  await expect(activeEditor).toBeVisible({ timeout: 15_000 })
  await page.keyboard.insertText('LiveTyping')
  const countBeforeUndo = await page.locator('[data-annot-id]').count()
  await page.keyboard.press('Control+z')
  expect(await page.locator('[data-annot-id]').count()).toBe(countBeforeUndo)
})

test('PDF viewer replaces inserted and native-converted WAE image annotations in place with undo, redo, and persistence', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installMock(page, await buildFidelityTestPdf())
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  const pageCanvas = page.locator('[data-page-num="1"] > canvas')
  await expect(pageCanvas).toBeVisible({ timeout: 30_000 })
  await page.getByTestId('pdf-edit-mode').click()
  await expect(page.locator('[data-pdf-page-image="0-0"]')).toBeVisible({ timeout: 15_000 })

  const redPng = Buffer.from(makeSolidPng(80, 60, 220, 24, 24))
  const greenPng = Buffer.from(makeSolidPng(80, 60, 24, 200, 32))
  const bluePng = Buffer.from(makeSolidPng(80, 60, 24, 48, 220))

  const sampleAnnotImgCenter = async (annotId: string): Promise<[number, number, number]> => {
    const img = page.locator(`[data-annot-id="${annotId}"] img`)
    await expect(img).toBeVisible({ timeout: 15_000 })
    return img.evaluate(async (el: HTMLImageElement) => {
      if (!el.complete || el.naturalWidth === 0) {
        await new Promise<void>((resolve, reject) => {
          el.addEventListener('load', () => resolve(), { once: true })
          el.addEventListener('error', () => reject(new Error('Image failed to load')), { once: true })
        })
      }
      const canvas = document.createElement('canvas')
      canvas.width = el.naturalWidth || 10
      canvas.height = el.naturalHeight || 10
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('2d context unavailable')
      ctx.drawImage(el, 0, 0)
      const data = ctx.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data
      return [data[0], data[1], data[2]] as [number, number, number]
    })
  }

  // 1. Insert a WAE image annotation and replace it in place via toolbar button
  const insertInput = page.locator('input[type="file"][accept="image/png,image/jpeg,image/webp"]:not([data-testid="pdf-replace-image-input"])')
  await insertInput.setInputFiles({ name: 'red.png', mimeType: 'image/png', buffer: redPng })

  const insertedAnnot = page.locator('[data-annot-id]').first()
  await expect(insertedAnnot).toBeVisible({ timeout: 15_000 })
  const insertedId = (await insertedAnnot.getAttribute('data-annot-id')) ?? ''
  expect(insertedId).toBeTruthy()
  await expect(page.getByTestId('pdf-replace-image')).toBeEnabled()
  await expect(page.getByTestId('pdf-image-annot-replace-btn')).toBeVisible()

  const insertedBoxBefore = await insertedAnnot.boundingBox()
  expect(insertedBoxBefore).not.toBeNull()
  const redSample = await sampleAnnotImgCenter(insertedId)
  expect(redSample[0]).toBeGreaterThan(180)
  expect(redSample[1]).toBeLessThan(60)

  // Replace inserted image in place via toolbar button
  await page.getByTestId('pdf-replace-image').click()
  await page.getByTestId('pdf-replace-image-input').setInputFiles({ name: 'green.png', mimeType: 'image/png', buffer: greenPng })

  await expect.poll(async () => (await sampleAnnotImgCenter(insertedId))[1], { timeout: 15_000 }).toBeGreaterThan(160)
  const insertedBoxAfter = await insertedAnnot.boundingBox()
  expect(insertedBoxAfter?.x).toBeCloseTo(insertedBoxBefore!.x, 0)
  expect(insertedBoxAfter?.y).toBeCloseTo(insertedBoxBefore!.y, 0)
  expect(insertedBoxAfter?.width).toBeCloseTo(insertedBoxBefore!.width, 0)
  expect(insertedBoxAfter?.height).toBeCloseTo(insertedBoxBefore!.height, 0)

  // Undo & Redo must refresh the Stamp preview
  await page.getByTestId('pdf-edit-undo').click()
  await expect.poll(async () => (await sampleAnnotImgCenter(insertedId))[0], { timeout: 15_000 }).toBeGreaterThan(180)
  await page.getByTestId('pdf-edit-redo').click()
  await expect.poll(async () => (await sampleAnnotImgCenter(insertedId))[1], { timeout: 15_000 }).toBeGreaterThan(160)

  // 2. Replace a native embedded PDF image twice consecutively
  const embeddedImg = page.locator('[data-pdf-page-image="0-0"]')
  await embeddedImg.click()
  await page.getByTestId('pdf-page-image-replace-btn').click()
  await page.getByTestId('pdf-replace-image-input').setInputFiles({ name: 'native-red.png', mimeType: 'image/png', buffer: redPng })

  await expect(page.locator('[data-annot-id]')).toHaveCount(2, { timeout: 15_000 })
  const convertedAnnot = page.locator(`[data-annot-id]:not([data-annot-id="${insertedId}"])`)
  await expect(convertedAnnot).toBeVisible({ timeout: 15_000 })
  const convertedId = (await convertedAnnot.getAttribute('data-annot-id')) ?? ''
  expect(convertedId).toBeTruthy()
  await expect.poll(async () => (await sampleAnnotImgCenter(convertedId))[0], { timeout: 15_000 }).toBeGreaterThan(180)

  // After replacing native image, the newly selected WAE Stamp annotation must remain replaceable via toolbar & overlay button
  await expect(page.getByTestId('pdf-replace-image')).toBeEnabled()
  const overlayReplaceBtn = convertedAnnot.getByTestId('pdf-image-annot-replace-btn')
  await expect(overlayReplaceBtn).toBeVisible()
  const convertedBoxBefore = await convertedAnnot.boundingBox()
  expect(convertedBoxBefore).not.toBeNull()

  // Replace a second time via the floating overlay button
  await overlayReplaceBtn.click()
  await page.getByTestId('pdf-replace-image-input').setInputFiles({ name: 'native-blue.png', mimeType: 'image/png', buffer: bluePng })

  await expect.poll(async () => (await sampleAnnotImgCenter(convertedId))[2], { timeout: 15_000 }).toBeGreaterThan(180)
  const convertedBoxAfter = await convertedAnnot.boundingBox()
  expect(convertedBoxAfter?.x).toBeCloseTo(convertedBoxBefore!.x, 0)
  expect(convertedBoxAfter?.y).toBeCloseTo(convertedBoxBefore!.y, 0)

  // Single-step undo/redo on the second replacement
  await page.getByTestId('pdf-edit-undo').click()
  await expect.poll(async () => (await sampleAnnotImgCenter(convertedId))[0], { timeout: 15_000 }).toBeGreaterThan(180)
  await page.getByTestId('pdf-edit-redo').click()
  await expect.poll(async () => (await sampleAnnotImgCenter(convertedId))[2], { timeout: 15_000 }).toBeGreaterThan(180)

  // 3. Save and reopen persists both replaced WAE image annotations
  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => Reflect.get(window, '__WAE_FIDELITY_SAVE_COUNT__')), { timeout: 15_000 }).toBe(1)
  const savedPdfBytes = await page.evaluate(() => Reflect.get(window, '__WAE_FIDELITY_SAVED_PDF__') as number[])
  expect(savedPdfBytes.length).toBeGreaterThan(100)

  const reopenedPage = await page.context().newPage()
  try {
    await installMock(reopenedPage, savedPdfBytes)
    await reopenedPage.setViewportSize({ width: 1280, height: 800 })
    await reopenedPage.goto('/')
    await expect(reopenedPage.locator('[data-page-num="1"] > canvas')).toBeVisible({ timeout: 30_000 })
    await expect(reopenedPage.locator(`[data-annot-id="${insertedId}"] img`)).toBeVisible({ timeout: 15_000 })
    await expect(reopenedPage.locator(`[data-annot-id="${convertedId}"] img`)).toBeVisible({ timeout: 15_000 })
    const sampleOnReopened = async (annotId: string): Promise<[number, number, number]> => {
      const img = reopenedPage.locator(`[data-annot-id="${annotId}"] img`)
      return img.evaluate(async (el: HTMLImageElement) => {
        if (!el.complete || el.naturalWidth === 0) {
          await new Promise<void>((resolve, reject) => {
            el.addEventListener('load', () => resolve(), { once: true })
            el.addEventListener('error', () => reject(new Error('Image failed to load')), { once: true })
          })
        }
        const canvas = document.createElement('canvas')
        canvas.width = el.naturalWidth || 10
        canvas.height = el.naturalHeight || 10
        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('2d context unavailable')
        ctx.drawImage(el, 0, 0)
        const data = ctx.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data
        return [data[0], data[1], data[2]] as [number, number, number]
      })
    }
    const reopenedGreen = await sampleOnReopened(insertedId)
    const reopenedBlue = await sampleOnReopened(convertedId)
    expect(reopenedGreen[1]).toBeGreaterThan(160)
    expect(reopenedBlue[2]).toBeGreaterThan(180)
  } finally {
    await reopenedPage.close()
  }
})
