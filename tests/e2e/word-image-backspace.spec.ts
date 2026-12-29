import { deflateSync } from 'node:zlib'
import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

interface MockDocxStore {
  bytes: Uint8Array
  modifiedAt: number
  saveCount: number
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i]
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const lengthBuf = Buffer.alloc(4)
  lengthBuf.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBytes, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lengthBuf, typeBytes, data, crcBuf])
}

function createSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowStride = 1 + width * 3
  const raw = Buffer.alloc(rowStride * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowStride
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3
      raw[px] = r
      raw[px + 1] = g
      raw[px + 2] = b
    }
  }

  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(raw)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ])
}

async function createInlineImageTestDocx(initialText: string): Promise<Uint8Array> {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`,
  )
  zip.folder('_rels')?.file(
    '.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`,
  )
  zip.folder('word')?.folder('_rels')?.file(
    'document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`,
  )
  zip.folder('word')?.file(
    'styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`,
  )
  zip.folder('word')?.file(
    'document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p>
          <w:r><w:t>${initialText}</w:t></w:r>
        </w:p>
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`,
  )

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

async function installWordSaveRoundTripMock(page: Page, initialBytes: Uint8Array): Promise<MockDocxStore> {
  const store: MockDocxStore = {
    bytes: initialBytes,
    modifiedAt: 1_788_825_600_000,
    saveCount: 0,
  }

  await page.exposeFunction('__waeMockGetDocx', () => ({
    bytes: Array.from(store.bytes),
    modifiedAt: store.modifiedAt,
  }))

  await page.exposeFunction('__waeMockSaveDocx', (savedBytes: number[]) => {
    store.bytes = Uint8Array.from(savedBytes)
    store.modifiedAt += 1000
    store.saveCount += 1
    return { ok: true }
  })

  await page.addInitScript(() => {
    const docPath = '/mock/image-backspace.docx'
    const invoke = async (command: string, args?: unknown): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: docPath, grantId: 'word-grant' }],
          activeFile: docPath,
        }
      }
      if (
        command === 'files_list'
        || command === 'files_search'
        || command === 'files_get_recent'
        || command === 'agents_list'
        || command === 'agents_conversations_list'
        || command === 'providers_list'
        || command === 'documents_list_fonts'
        || command === 'app_take_startup_files'
        || command === 'app_take_recovery_notices'
      ) {
        return []
      }
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }

      const bridge = window as unknown as {
        __waeMockGetDocx: () => Promise<{ bytes: number[]; modifiedAt: number }>
        __waeMockSaveDocx: (bytes: number[]) => Promise<{ ok: boolean }>
      }

      if (command === 'files_stat') {
        const current = await bridge.__waeMockGetDocx()
        return {
          exists: true,
          size: current.bytes.length,
          modifiedAt: current.modifiedAt,
          createdAt: 1_788_825_600_000,
          extension: 'docx',
        }
      }

      if (command === 'documents_prepare_word') {
        const current = await bridge.__waeMockGetDocx()
        const rawBytes = Uint8Array.from(current.bytes)
        const metadata = new TextEncoder().encode(JSON.stringify({
          convertedFromLegacy: false,
          converter: null,
          nativeConversionFailed: false,
          normalizedLegacyImageCount: 0,
          normalizedTableCount: 0,
          removedUnderlineRunCount: 0,
        }))
        const envelope = new Uint8Array(8 + metadata.length + rawBytes.length)
        envelope.set([0x57, 0x41, 0x45, 0x31], 0)
        new DataView(envelope.buffer).setUint32(4, metadata.length, true)
        envelope.set(metadata, 8)
        envelope.set(rawBytes, 8 + metadata.length)
        return envelope
      }

      if (command === 'documents_read_file') {
        const current = await bridge.__waeMockGetDocx()
        return Uint8Array.from(current.bytes)
      }

      if (command === 'documents_save_binary') {
        const u8 =
          args instanceof Uint8Array
            ? args
            : ArrayBuffer.isView(args)
              ? new Uint8Array(args.buffer, args.byteOffset, args.byteLength)
              : args instanceof ArrayBuffer
                ? new Uint8Array(args)
                : Array.isArray(args)
                  ? Uint8Array.from(args)
                  : new Uint8Array(0)
        await bridge.__waeMockSaveDocx(Array.from(u8))
        return null
      }

      return { success: true }
    }

    Object.assign(window, {
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  })

  return store
}

async function waitForWordReady(page: Page): Promise<void> {
  await page.locator('.word-editor-panel').waitFor({ state: 'visible', timeout: 30_000 })
  await page.locator('.superdoc-toolbar').waitFor({ state: 'visible', timeout: 30_000 })
  await page.locator('.superdoc-page').first().waitFor({ state: 'visible', timeout: 30_000 })
  await page.waitForTimeout(500)
}

async function insertInlinePngViaToolbar(page: Page, pngBuffer: Buffer, name: string): Promise<void> {
  const imageButton = page.locator('.superdoc-toolbar [data-item="btn-image"], .superdoc-toolbar button[aria-label*="Image" i], .superdoc-toolbar button[aria-label*="图片"]').first()
  await imageButton.waitFor({ state: 'visible', timeout: 10_000 })
  const [fileChooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 10_000 }),
    imageButton.click(),
  ])
  await fileChooser.setFiles({
    name,
    mimeType: 'image/png',
    buffer: pngBuffer,
  })
}

test('Backspace deletes adjacent inline image mid-paragraph and at paragraph start, supports Ctrl+Z, and saves without residual w:drawing', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))

  const prefixText = 'KEEP_PREFIX_TEXT'
  const pngBuffer = createSolidPng(120, 80, 42, 133, 244)
  const initialDocx = await createInlineImageTestDocx(prefixText)
  const store = await installWordSaveRoundTripMock(page, initialDocx)

  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/')
  await waitForWordReady(page)

  // Place caret at the end of the first paragraph text
  const firstLine = page.locator('.superdoc-page .superdoc-line').first()
  await firstLine.waitFor({ state: 'visible', timeout: 15_000 })
  const lineBox = await firstLine.boundingBox()
  expect(lineBox).not.toBeNull()
  await page.mouse.click(lineBox!.x + lineBox!.width + 4, lineBox!.y + lineBox!.height / 2)
  await page.locator('.presentation-editor__selection-caret').first().waitFor({ state: 'visible', timeout: 10_000 })
  await page.keyboard.press('End')
  await page.waitForTimeout(150)

  // 1. Mid-paragraph inline image insertion + immediate Backspace
  await insertInlinePngViaToolbar(page, pngBuffer, 'mid-inline.png')
  await expect(page.locator('.superdoc-page img')).toHaveCount(1, { timeout: 15_000 })
  await page.waitForTimeout(250)

  if (process.env.WAE_IMAGE_BS_BEFORE_PATH) {
    await page.locator('.superdoc-page').first().screenshot({ path: process.env.WAE_IMAGE_BS_BEFORE_PATH })
  }

  // Edge guard: IME composing Backspace must NOT delete the image
  const composingResult = await page.evaluate(() => {
    const pm = document.querySelector<HTMLElement>('.ProseMirror')
    if (!pm) return null
    const ev = new KeyboardEvent('keydown', {
      key: 'Backspace',
      code: 'Backspace',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    })
    pm.dispatchEvent(ev)
    return { defaultPrevented: ev.defaultPrevented }
  })
  expect(composingResult).not.toBeNull()
  await expect(page.locator('.superdoc-page img')).toHaveCount(1)

  // Press Backspace immediately after inserting the mid-paragraph image
  await page.keyboard.press('Backspace')
  await expect(page.locator('.superdoc-page img')).toHaveCount(0, { timeout: 10_000 })
  const textAfterMidBackspace = await page.evaluate(() => document.querySelector('.ProseMirror')?.textContent ?? '')
  expect(textAfterMidBackspace).toContain(prefixText)

  if (process.env.WAE_IMAGE_BS_AFTER_PATH) {
    await page.locator('.superdoc-page').first().screenshot({ path: process.env.WAE_IMAGE_BS_AFTER_PATH })
  }

  // 2. Ctrl+Z undo restores the deleted inline image while keeping prefix text intact
  await page.keyboard.press('Control+z')
  await expect(page.locator('.superdoc-page img')).toHaveCount(1, { timeout: 10_000 })
  const textAfterUndo = await page.evaluate(() => document.querySelector('.ProseMirror')?.textContent ?? '')
  expect(textAfterUndo).toContain(prefixText)

  // Edge guard: Viewing (read-only) mode must NOT delete the image on Backspace
  const modeButton = page.locator('.superdoc-toolbar .sd-toolbar-item--doc-mode').first()
  await modeButton.click()
  const modeOptions = page.locator('[data-item="btn-documentMode-option"]')
  await expect(modeOptions).toHaveCount(3)
  await modeOptions.nth(2).click()
  await expect(page.locator('.word-editor-panel')).toHaveAttribute('data-word-document-mode', 'viewing')
  await page.keyboard.press('Backspace')
  await page.waitForTimeout(200)
  await expect(page.locator('.superdoc-page img')).toHaveCount(1)

  // Switch back to Editing mode
  await modeButton.click()
  await expect(modeOptions).toHaveCount(3)
  await modeOptions.nth(0).click()
  await expect(page.locator('.word-editor-panel')).toHaveAttribute('data-word-document-mode', 'editing')
  await page.waitForTimeout(200)

  // Re-focus caret immediately after the restored mid-paragraph image and delete it
  const imgBox = await page.locator('.superdoc-page img').first().boundingBox()
  expect(imgBox).not.toBeNull()
  await page.mouse.click(imgBox!.x + imgBox!.width + 6, imgBox!.y + imgBox!.height / 2)
  await page.waitForTimeout(150)
  await page.keyboard.press('Backspace')
  await expect(page.locator('.superdoc-page img')).toHaveCount(0, { timeout: 10_000 })
  const textAfterSecondDelete = await page.evaluate(() => document.querySelector('.ProseMirror')?.textContent ?? '')
  expect(textAfterSecondDelete).toContain(prefixText)

  // 3. Paragraph-start inline image insertion + immediate Backspace
  await page.keyboard.press('Enter')
  await page.waitForTimeout(150)
  await insertInlinePngViaToolbar(page, pngBuffer, 'start-inline.png')
  await expect(page.locator('.superdoc-page img')).toHaveCount(1, { timeout: 15_000 })
  await page.waitForTimeout(250)

  await page.keyboard.press('Backspace')
  await expect(page.locator('.superdoc-page img')).toHaveCount(0, { timeout: 10_000 })
  const textAfterStartDelete = await page.evaluate(() => document.querySelector('.ProseMirror')?.textContent ?? '')
  expect(textAfterStartDelete).toContain(prefixText)

  // 4. Save via Ctrl+S, verify exported DOCX has no residual <w:drawing>, and verify reopen
  await page.keyboard.press('Control+s')
  await expect.poll(() => store.saveCount, { timeout: 15_000 }).toBeGreaterThanOrEqual(1)

  const savedZip = await JSZip.loadAsync(store.bytes)
  const documentXml = await savedZip.file('word/document.xml')?.async('string')
  expect(documentXml).toBeTruthy()
  expect(documentXml!).toContain(prefixText)
  expect(documentXml!).not.toContain('<w:drawing')

  // Reload and confirm reopened document renders zero images and preserves prefix text
  await page.reload()
  await waitForWordReady(page)
  await expect(page.locator('.superdoc-page img')).toHaveCount(0)
  const reopenedText = await page.evaluate(() => document.querySelector('.ProseMirror')?.textContent ?? '')
  expect(reopenedText).toContain(prefixText)

  expect(errors).toEqual([])
})
