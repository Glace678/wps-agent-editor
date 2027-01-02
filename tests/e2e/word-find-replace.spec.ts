import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function createFindReplaceDocx(paragraphsXml: string): Promise<Uint8Array> {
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
        ${paragraphsXml}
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

async function installWordFindReplaceMock(page: Page, docxBytes: Uint8Array): Promise<void> {
  const bytes = Array.from(docxBytes)
  await page.addInitScript(
    ({ rawBytes }: { rawBytes: number[] }) => {
      const savedWrites: Array<{ bytes: number[] }> = []
      let currentBytes: Uint8Array = Uint8Array.from(rawBytes)

      Object.assign(window, {
        __WORD_FIND_REPLACE_MOCK__: {
          getSavedWrites: () => savedWrites,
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

      const invoke = async (command: string, args?: unknown): Promise<unknown> => {
        if (command === 'plugin:event|listen') {
          return 1
        }
        if (command === 'plugin:event|unlisten') {
          return null
        }
        if (command === 'files_get_home') {
          return { path: '/mock/home', grantId: 'home-grant' }
        }
        if (command === 'files_session_load') {
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path: '/mock/find-replace.docx', grantId: 'word-grant' }],
            activeFile: '/mock/find-replace.docx',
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
          return { path: '/mock/find-replace.docx', grantId: 'word-grant' }
        }
        if (command === 'documents_save_binary') {
          let data: Uint8Array
          if (args instanceof Uint8Array) {
            data = args
          } else if (args instanceof ArrayBuffer) {
            data = new Uint8Array(args)
          } else if (Array.isArray(args)) {
            data = Uint8Array.from(args)
          } else {
            data = new Uint8Array()
          }
          currentBytes = data
          savedWrites.push({ bytes: Array.from(data) })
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
        if (command === 'documents_read_file') {
          return currentBytes
        }
        if (command === 'providers_auth_status') {
          return {}
        }
        if (command === 'agents_conversations_import_codex') {
          return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
        }
        if ([
          'files_list', 'files_search', 'files_get_recent', 'agents_list',
          'agents_conversations_list', 'providers_list', 'documents_list_fonts',
          'app_take_startup_files', 'app_take_recovery_notices',
        ].includes(command)) {
          return []
        }
        return { success: true }
      }

      Object.assign(window, {
        __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      })
    },
    { rawBytes: bytes },
  )
}

async function openWordAndFindReplace(page: Page): Promise<{
  findSurface: ReturnType<Page['locator']>
  findInput: ReturnType<Page['locator']>
  replaceInput: ReturnType<Page['locator']>
  replaceButton: ReturnType<Page['locator']>
}> {
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(500)

  const statusBarBtn = page.getByTestId('word-status-bar').locator('button').first()
  await expect(statusBarBtn).toBeVisible()
  await statusBarBtn.focus()
  await page.keyboard.press('Control+h')

  const findSurface = page.locator('.sd-find-replace')
  await expect(findSurface).toBeVisible({ timeout: 10_000 })
  const findInput = findSurface.locator('.sd-find-replace__input').first()
  const replaceInput = findSurface.locator('.sd-find-replace__input').nth(1)
  await expect(replaceInput).toBeVisible({ timeout: 5_000 })
  const replaceButton = findSurface.locator('.sd-find-replace__btn--action').first()
  return { findSurface, findInput, replaceInput, replaceButton }
}

test('替换框连续按 Enter 保持焦点并依次替换，无误删或多余换行', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docx = await createFindReplaceDocx(`
    <w:p>
      <w:r><w:t>alpha one and alpha two</w:t></w:r>
    </w:p>
  `)
  await installWordFindReplaceMock(page, docx)
  const { findInput, replaceInput } = await openWordAndFindReplace(page)

  await findInput.fill('alpha')
  await page.waitForTimeout(250)
  await replaceInput.fill('beta')
  await replaceInput.focus()
  await expect(replaceInput).toBeFocused()

  await page.keyboard.press('Enter')
  await page.waitForTimeout(200)
  await expect(replaceInput).toBeFocused()

  await page.keyboard.press('Enter')
  await page.waitForTimeout(200)
  await expect(replaceInput).toBeFocused()

  const paragraphs = await page.locator('.ProseMirror p').allInnerTexts()
  const nonEmptyParagraphs = paragraphs.map((p) => p.trim()).filter((p) => p.length > 0)
  expect(nonEmptyParagraphs).toEqual(['beta one and beta two'])

  if (process.env.WAE_FIND_REPLACE_SCREENSHOT_PATH) {
    await page.screenshot({ path: process.env.WAE_FIND_REPLACE_SCREENSHOT_PATH })
  }
})

test('包含查找词的替换（foo -> foobar）连续点击两次 Replace 按写入结束偏移推进，不原地死循环', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docx = await createFindReplaceDocx(`
    <w:p>
      <w:r><w:t>foo and foo</w:t></w:r>
    </w:p>
  `)
  await installWordFindReplaceMock(page, docx)
  const { findInput, replaceInput, replaceButton } = await openWordAndFindReplace(page)

  await findInput.fill('foo')
  await page.waitForTimeout(250)
  await replaceInput.fill('foobar')

  await replaceButton.click()
  await page.waitForTimeout(200)
  await replaceButton.click()
  await page.waitForTimeout(200)

  const paragraphs = await page.locator('.ProseMirror p').allInnerTexts()
  const nonEmptyParagraphs = paragraphs.map((p) => p.trim()).filter((p) => p.length > 0)
  expect(nonEmptyParagraphs).toEqual(['foobar and foobar'])
})

test('单次替换后原粗体格式 <w:b/> 保持不回归', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docx = await createFindReplaceDocx(`
    <w:p>
      <w:r><w:t xml:space="preserve">prefix </w:t></w:r>
      <w:r><w:rPr><w:b/></w:rPr><w:t>BoldTarget</w:t></w:r>
      <w:r><w:t xml:space="preserve"> suffix</w:t></w:r>
    </w:p>
  `)
  await installWordFindReplaceMock(page, docx)
  const { findSurface, findInput, replaceInput, replaceButton } = await openWordAndFindReplace(page)

  await findInput.fill('BoldTarget')
  await page.waitForTimeout(250)
  await replaceInput.fill('BoldReplaced')
  await replaceButton.click()
  await page.waitForTimeout(250)

  await expect(page.locator('.ProseMirror')).toContainText('prefix BoldReplaced suffix')

  await page.keyboard.press('Escape')
  await expect(findSurface).toBeHidden({ timeout: 5_000 })

  await page.keyboard.press('Control+s')
  await expect.poll(async () => {
    return page.evaluate(() => {
      const mock = (window as unknown as {
        __WORD_FIND_REPLACE_MOCK__?: { getSavedWrites: () => Array<{ bytes: number[] }> }
      }).__WORD_FIND_REPLACE_MOCK__
      return mock?.getSavedWrites().length ?? 0
    })
  }, { timeout: 15_000 }).toBeGreaterThanOrEqual(1)

  const exportedBytes = await page.evaluate(() => {
    const mock = (window as unknown as {
      __WORD_FIND_REPLACE_MOCK__?: { getSavedWrites: () => Array<{ bytes: number[] }> }
    }).__WORD_FIND_REPLACE_MOCK__
    return mock?.getSavedWrites().at(-1)?.bytes ?? []
  })
  expect(exportedBytes.length).toBeGreaterThan(500)

  const exportedZip = await JSZip.loadAsync(Uint8Array.from(exportedBytes))
  const documentXml = await exportedZip.file('word/document.xml')?.async('string')
  expect(documentXml).toBeTruthy()
  expect(documentXml).toContain('BoldReplaced')
  expect(documentXml).not.toContain('BoldTarget')
  expect(documentXml).toMatch(/<w:rPr>[\s\S]*?<w:b\b[^>]*\/>[\s\S]*?<\/w:rPr>\s*<w:t[^>]*>BoldReplaced<\/w:t>/)
})
