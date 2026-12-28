import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import tauriConfig from '../../src-tauri/tauri.conf.json'
import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { makeSlideshow } from './support/minimal-slideshow'
import { selfValidateMockPayloads, validateMockResponses } from './support/mock-payloads'
import { e2eTestTimeout } from './support/timeouts'

const isProdServer = process.env.WAE_E2E_PROD_SERVER === '1'

function buildSingleLinePdfBase64(body: string): string {
  const escaped = body.replace(/[()\\]/g, '\\$&')
  const content = `BT /F1 18 Tf 40 340 Td (${escaped}) Tj ET\n`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  for (let i = 0; i < objects.length; i += 1) {
    offsets[i] = pdf.length
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
  }
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  const bytes = new TextEncoder().encode(pdf)
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

async function createExcelFixtureBytes(): Promise<number[]> {
  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('Prod Smoke')
  worksheet.getCell('A1').value = 'Prod CSP Excel'
  return Array.from(new Uint8Array(await workbook.xlsx.writeBuffer()))
}

async function createDarkThemeOverrideSlideshowBytes(): Promise<number[]> {
  const zip = new JSZip()
  const od = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const ppt = 'http://schemas.openxmlformats.org/presentationml/2006/main'
  const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main'
  const rel = (id: string, type: string, target: string) => `<Relationship Id="${id}" Type="${od}/${type}" Target="${target}"/>`
  const relationships = (...links: string[]) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${links.join('')}</Relationships>`
  const ns = `xmlns:p="${ppt}" xmlns:a="${drawing}" xmlns:r="${od}"`
  const group = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'

  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
      + '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>'
      + '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>'
      + '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
      + '<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
      + '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>'
      + '<Override PartName="/ppt/theme/themeOverride1.xml" ContentType="application/vnd.openxmlformats-officedocument.themeOverride+xml"/>'
      + '</Types>',
  )
  zip.file('_rels/.rels', relationships(rel('doc', 'officeDocument', 'ppt/presentation.xml')))
  zip.file(
    'ppt/presentation.xml',
    `<p:presentation ${ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="m"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="s1"/><p:sldId id="257" r:id="s2"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
  )
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    relationships(
      rel('m', 'slideMaster', 'slideMasters/slideMaster1.xml'),
      rel('s1', 'slide', 'slides/slide1.xml'),
      rel('s2', 'slide', 'slides/slide2.xml'),
    ),
  )
  zip.file(
    'ppt/theme/theme1.xml',
    `<?xml version="1.0" encoding="UTF-8"?><a:theme xmlns:a="${drawing}" name="MasterTheme"><a:themeElements>`
      + '<a:clrScheme name="MasterColors">'
      + '<a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>'
      + '<a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="F3F4F6"/></a:lt2>'
      + '<a:accent1><a:srgbClr val="112233"/></a:accent1><a:accent2><a:srgbClr val="224466"/></a:accent2>'
      + '<a:accent3><a:srgbClr val="335577"/></a:accent3><a:accent4><a:srgbClr val="446688"/></a:accent4>'
      + '<a:accent5><a:srgbClr val="557799"/></a:accent5><a:accent6><a:srgbClr val="6688AA"/></a:accent6>'
      + '<a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink>'
      + '</a:clrScheme>'
      + '<a:fontScheme name="MasterFonts"><a:majorFont><a:latin typeface="Georgia"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Verdana"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>'
      + '<a:fmtScheme name="MasterFmt"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>'
      + '</a:themeElements></a:theme>',
  )
  zip.file(
    'ppt/theme/themeOverride1.xml',
    `<?xml version="1.0" encoding="UTF-8"?><a:themeOverride xmlns:a="${drawing}"><a:clrScheme name="SlideOverride"><a:accent1><a:srgbClr val="FF5500"/></a:accent1></a:clrScheme></a:themeOverride>`,
  )
  zip.file(
    'ppt/slideMasters/slideMaster1.xml',
    `<p:sldMaster ${ns}><p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill></p:bgPr></p:bg><p:spTree>${group}</p:spTree></p:cSld>`
      + '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
      + '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="l"/></p:sldLayoutIdLst></p:sldMaster>',
  )
  zip.file(
    'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    relationships(
      rel('l', 'slideLayout', '../slideLayouts/slideLayout1.xml'),
      rel('t', 'theme', '../theme/theme1.xml'),
    ),
  )
  zip.file(
    'ppt/slideLayouts/slideLayout1.xml',
    `<p:sldLayout ${ns} type="blank"><p:cSld><p:spTree>${group}</p:spTree></p:cSld></p:sldLayout>`,
  )
  zip.file(
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    relationships(rel('m', 'slideMaster', '../slideMasters/slideMaster1.xml')),
  )
  zip.file(
    'ppt/slides/slide1.xml',
    `<p:sld ${ns}><p:cSld><p:spTree>${group}`
      + '<p:sp><p:nvSpPr><p:cNvPr id="2" name="CoverTitle"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>'
      + '<p:spPr><a:xfrm><a:off x="800000" y="1200000"/><a:ext cx="7400000" cy="1800000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>'
      + '<p:txBody><a:bodyPr/><a:lstStyle/>'
      + '<a:p><a:r><a:rPr lang="en-US" sz="3600" b="1"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mj-lt"/></a:rPr><a:t>Dark Cover Title</a:t></a:r></a:p>'
      + '<a:p><a:r><a:rPr lang="en-US" sz="2400" b="1"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:rPr><a:t>Accent Override Highlight</a:t></a:r></a:p>'
      + '</p:txBody></p:sp>'
      + '</p:spTree></p:cSld>'
      + '<p:clrMapOvr><a:overrideClrMapping bg1="dk1" tx1="lt1" bg2="dk2" tx2="lt2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:clrMapOvr>'
      + '</p:sld>',
  )
  zip.file(
    'ppt/slides/_rels/slide1.xml.rels',
    relationships(
      rel('l', 'slideLayout', '../slideLayouts/slideLayout1.xml'),
      rel('to', 'themeOverride', '../theme/themeOverride1.xml'),
    ),
  )
  zip.file(
    'ppt/slides/slide2.xml',
    `<p:sld ${ns}><p:cSld><p:spTree>${group}`
      + '<p:sp><p:nvSpPr><p:cNvPr id="3" name="LightBody"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>'
      + '<p:spPr><a:xfrm><a:off x="800000" y="1200000"/><a:ext cx="7400000" cy="1400000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>'
      + '<p:txBody><a:bodyPr/><a:lstStyle/>'
      + '<a:p><a:r><a:rPr lang="en-US" sz="2800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:rPr><a:t>Light Second Slide</a:t></a:r></a:p>'
      + '</p:txBody></p:sp>'
      + '</p:spTree></p:cSld></p:sld>',
  )
  zip.file(
    'ppt/slides/_rels/slide2.xml.rels',
    relationships(rel('l', 'slideLayout', '../slideLayouts/slideLayout1.xml')),
  )
  return Array.from(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }))
}

const fixturesPromise = Promise.all([
  createMinimalPagedDocx(2).then((bytes) => Array.from(bytes)),
  createExcelFixtureBytes(),
  makeSlideshow(2),
  createDarkThemeOverrideSlideshowBytes(),
]).then(([docxBytes, xlsxBytes, pptxBytes, pptxThemeOverrideBytes]) => ({
  docxBytes,
  xlsxBytes,
  pptxBytes,
  pptxThemeOverrideBytes,
  pdfBase64: buildSingleLinePdfBase64('Prod CSP MuPDF Smoke'),
}))

interface SmokeFixtures {
  docxBytes: number[]
  xlsxBytes: number[]
  pptxBytes: number[]
  pptxThemeOverrideBytes: number[]
  pdfBase64: string
}

async function installProdSmokeDesktopMock(page: Page, fixtures: SmokeFixtures): Promise<void> {
  await page.addInitScript((data: SmokeFixtures) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    let startupDrained = false
    const invokedCommands: string[] = []
    const unknownCommands: string[] = []
    const mockResponses: Array<{ command: string; result: unknown }> = []
    const pdfBytes = Uint8Array.from(atob(data.pdfBase64), (ch) => ch.charCodeAt(0))
    const docxBytes = Uint8Array.from(data.docxBytes)
    const xlsxBytes = Uint8Array.from(data.xlsxBytes)
    const pptxBytes = Uint8Array.from(data.pptxBytes)
    const pptxThemeOverrideBytes = Uint8Array.from(data.pptxThemeOverrideBytes)

    const encodeWae1 = (metadata: unknown, payload: Uint8Array): Uint8Array => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }

    const sessionKind = (): string | null => new URL(window.location.href).searchParams.get('session')

    const handleInvoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      invokedCommands.push(command)
      if (command === 'plugin:event|listen') {
        return 1
      }
      if (command === 'plugin:event|unlisten') {
        return null
      }
      if (
        command === 'app_i18n_set_language'
        || command === 'app_theme_set'
        || command === 'app_startup_healthy'
        || command === 'app_dialog_alert'
        || command === 'app_menu_perform'
        || command === 'documents_set_current_file'
        || command === 'documents_set_open_files'
      ) {
        return { success: true }
      }
      if (command === 'app_dialog_confirm') {
        return false
      }
      if (command === 'files_get_home') {
        return { path: '/mock/home', grantId: 'home-grant' }
      }
      if (
        command === 'files_list'
        || command === 'files_search'
        || command === 'files_get_recent'
        || command === 'agents_list'
        || command === 'agents_conversations_list'
        || command === 'providers_list'
        || command === 'documents_list_fonts'
        || command === 'app_take_recovery_notices'
      ) {
        return []
      }
      if (command === 'agents_conversations_import_codex') {
        return {
          discovered: 0,
          imported: 0,
          updated: 0,
          skipped: 0,
          failed: 0,
          messages: 0,
          failures: [],
        }
      }
      if (command === 'providers_auth_status') {
        return {}
      }
      if (command === 'files_session_save') {
        return null
      }
      if (command === 'app_take_startup_files') {
        if (!startupDrained && new URL(window.location.href).searchParams.get('startup') === 'text') {
          startupDrained = true
          return [{ path: '/mock/notes.txt', grantId: 'notes-grant' }]
        }
        return []
      }
      if (command === 'files_open') {
        return { path: '/mock/notes.txt', grantId: 'notes-grant', recent: [] }
      }
      if (command === 'files_session_load') {
        const kind = sessionKind()
        if (kind === 'pdf') {
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path: '/mock/smoke.pdf', grantId: 'pdf-grant' }],
            activeFile: '/mock/smoke.pdf',
          }
        }
        if (kind === 'word') {
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path: '/mock/smoke.docx', grantId: 'word-grant' }],
            activeFile: '/mock/smoke.docx',
          }
        }
        if (kind === 'excel') {
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path: '/mock/smoke.xlsx', grantId: 'excel-grant' }],
            activeFile: '/mock/smoke.xlsx',
          }
        }
        if (kind === 'pptx') {
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path: '/mock/smoke.pptx', grantId: 'pptx-grant' }],
            activeFile: '/mock/smoke.pptx',
          }
        }
        if (kind === 'pptx-theme-override') {
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path: '/mock/theme-override.pptx', grantId: 'pptx-theme-grant' }],
            activeFile: '/mock/theme-override.pptx',
          }
        }
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [],
          activeFile: null,
        }
      }
      if (command === 'files_stat') {
        const kind = sessionKind()
        if (kind === 'pdf') {
          return {
            exists: true,
            size: pdfBytes.byteLength,
            modifiedAt: 1_788_825_600_000,
            createdAt: 1_788_825_600_000,
            extension: 'pdf',
          }
        }
        if (kind === 'word') {
          return {
            exists: true,
            size: docxBytes.byteLength,
            modifiedAt: 1_788_825_600_000,
            createdAt: 1_788_825_600_000,
            extension: 'docx',
          }
        }
        if (kind === 'excel') {
          return {
            exists: true,
            size: xlsxBytes.byteLength,
            modifiedAt: 1_788_825_600_000,
            createdAt: 1_788_825_600_000,
            extension: 'xlsx',
          }
        }
        if (kind === 'pptx') {
          return {
            exists: true,
            size: pptxBytes.byteLength,
            modifiedAt: 1_788_825_600_000,
            createdAt: 1_788_825_600_000,
            extension: 'pptx',
          }
        }
        if (kind === 'pptx-theme-override') {
          return {
            exists: true,
            size: pptxThemeOverrideBytes.byteLength,
            modifiedAt: 1_788_825_600_000,
            createdAt: 1_788_825_600_000,
            extension: 'pptx',
          }
        }
        return {
          exists: true,
          size: 21,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'txt',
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
          docxBytes,
        )
      }
      if (command === 'documents_prepare_presentation') {
        const payload = sessionKind() === 'pptx-theme-override' ? pptxThemeOverrideBytes : pptxBytes
        return encodeWae1(
          {
            convertedFromLegacy: false,
            converter: null,
            normalizedWmfCount: 0,
          },
          payload,
        )
      }
      if (command === 'documents_edit_presentation') {
        return encodeWae1(
          {
            slideCount: 2,
            currentSlideIndex: 0,
            hasData: false,
          },
          new Uint8Array(),
        )
      }
      if (command === 'documents_prepare_spreadsheet') {
        return xlsxBytes.slice()
      }
      if (command === 'documents_read_file') {
        const kind = sessionKind()
        if (kind === 'pdf') {
          return pdfBytes.slice()
        }
        if (kind === 'word') {
          return docxBytes.slice()
        }
        if (kind === 'excel') {
          return xlsxBytes.slice()
        }
        if (kind === 'pptx') {
          return pptxBytes.slice()
        }
        if (kind === 'pptx-theme-override') {
          return pptxThemeOverrideBytes.slice()
        }
        return new TextEncoder().encode('typed desktop bridge\n')
      }
      if (command === 'documents_save_text') {
        Object.assign(window, { __WAE_SAVE_TEXT_CALL__: args })
        return { success: true }
      }
      unknownCommands.push(command)
      return { success: true }
    }

    const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      const result = await handleInvoke(command, args)
      mockResponses.push({
        command,
        result: result instanceof Uint8Array ? result.slice() : result,
      })
      return result
    }

    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback(callback: (payload: unknown) => void) {
          callbackId += 1
          callbacks.set(callbackId, callback)
          return callbackId
        },
        unregisterCallback(id: number) {
          callbacks.delete(id)
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener() {},
      },
      __WAE_TEST_COMMANDS__: invokedCommands,
      __WAE_UNKNOWN_COMMANDS__: unknownCommands,
      __WAE_MOCK_RESPONSES__: mockResponses,
    })
  }, fixtures)
}

test.beforeEach(async ({ page }) => {
  await installProdSmokeDesktopMock(page, await fixturesPromise)
})

test.afterEach(async ({ page }) => {
  selfValidateMockPayloads()
  const [unknown, responses] = await page.evaluate(() => [
    (window as unknown as { __WAE_UNKNOWN_COMMANDS__?: string[] }).__WAE_UNKNOWN_COMMANDS__ ?? [],
    (window as unknown as {
      __WAE_MOCK_RESPONSES__?: Array<{ command: string; result: unknown }>
    }).__WAE_MOCK_RESPONSES__ ?? [],
  ])
  expect(unknown, `unmocked invoke commands: ${unknown.join(', ')}`).toEqual([])
  const contractErrors = validateMockResponses(responses)
  expect(contractErrors, `mock payload contract violations:\n${contractErrors.join('\n')}`).toEqual([])
})

test('boots shell under Tauri production CSP and hides dev-only menu items', async ({ page }) => {
  const response = await page.goto('/')
  expect(response).not.toBeNull()
  if (isProdServer) {
    expect(response!.headers()['content-security-policy']).toBe(tauriConfig.app.security.csp)
  }

  await expect(page).toHaveTitle('Office Agentic')
  await expect(page.getByTestId('file-manager-home-button')).toBeVisible()
  await expect(page.getByTestId('theme-toggle')).toBeVisible()
  await expect(page.getByTestId('agent-new')).toBeVisible()
  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_TEST_COMMANDS__: string[] }).__WAE_TEST_COMMANDS__
      .includes('app_startup_healthy')
  ))).toBe(true)

  if (isProdServer) {
    await page.getByTestId('app-menu-view').click()
    await expect(page.getByTestId('app-menu-content-view')).toBeVisible()
    await expect(page.getByTestId('app-menu-action-toggle-dev-tools')).toHaveCount(0)
  }
})

test('switches language and theme without eagerly loading heavy editor chunks', async ({ page }) => {
  const heavyEditorRequests: string[] = []
  page.on('response', (response) => {
    if (/WordEditor|ExcelEditor|PresentationViewer|PdfViewer|CodeEditor/.test(response.url())) {
      heavyEditorRequests.push(response.url())
    }
  })

  await page.goto('/')
  await page.getByTestId('language-menu-trigger').click()
  await page.getByTestId('language-option-en').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')

  const beforeClass = await page.locator('html').getAttribute('class')
  await page.getByTestId('theme-toggle').click()
  await expect.poll(async () => page.locator('html').getAttribute('class')).not.toBe(beforeClass)
  expect(heavyEditorRequests).toEqual([])
})

test('opens, edits, and saves a notepad file', async ({ page }) => {
  await page.goto('/?startup=text')

  const editor = page.getByTestId('text-editor-input')
  await expect(editor).toBeVisible()
  await expect(editor).toHaveValue('typed desktop bridge\n')
  await editor.fill('prod bundle smoke edit')
  await editor.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s')

  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_TEST_COMMANDS__: string[] }).__WAE_TEST_COMMANDS__
      .includes('documents_save_text')
  ))).toBe(true)

  const saveCall = await page.evaluate(() => (
    window as unknown as { __WAE_SAVE_TEXT_CALL__?: { path: string; text: string; encoding: string } }
  ).__WAE_SAVE_TEXT_CALL__)
  expect(saveCall).toMatchObject({
    path: '/mock/notes.txt',
    text: 'prod bundle smoke edit',
  })
})

test('renders PDF through MuPDF WASM worker under production CSP', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await page.goto('/?session=pdf')

  const canvas = page.locator('[data-testid="pdf-page-1"] canvas, .pdf-page-canvas, canvas').first()
  await expect(canvas).toBeVisible({ timeout: 30_000 })
  await expect.poll(async () => canvas.evaluate((el) => {
    if (!(el instanceof HTMLCanvasElement)) {
      return false
    }
    return el.width > 0 && el.height > 0
  })).toBe(true)
})

test('lazy-loads Word, Excel, and PowerPoint editors from production chunks', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))

  await test.step('Word (.docx)', async () => {
    await page.goto('/?session=word')
    await expect(
      page.locator('.superdoc-text-run').filter({ hasText: 'WPS Agent Editor test page 1' }).first(),
    ).toBeVisible({ timeout: 30_000 })
  })

  await test.step('Excel (.xlsx)', async () => {
    await page.goto('/?session=excel')
    await expect(page.locator('.fortune-sheet-overlay').first()).toBeVisible({ timeout: 30_000 })
  })

  await test.step('PowerPoint (.pptx)', async () => {
    await page.goto('/?session=pptx')
    await expect(page.getByTestId('presentation-thumbnail-2')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId('presentation-slide-host')).toContainText('Animated first body')
  })
})

test('renders slide-level clrMapOvr dark background and themeOverride accent color in production bundle', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await page.goto('/?session=pptx-theme-override')

  const slideHost = page.getByTestId('presentation-slide-host')
  await expect(page.getByTestId('presentation-thumbnail-2')).toBeVisible({ timeout: 30_000 })
  await expect(slideHost).toContainText('Dark Cover Title')
  await expect(slideHost).toContainText('Accent Override Highlight')

  const slide1Styles = await slideHost.evaluate((host) => {
    const slideRoot = host.firstElementChild?.firstElementChild instanceof HTMLElement
      ? host.firstElementChild.firstElementChild
      : null
    const spans = Array.from(host.querySelectorAll('span'))
    const titleSpan = spans.find((el) => el.textContent === 'Dark Cover Title')
    const accentSpan = spans.find((el) => el.textContent === 'Accent Override Highlight')
    return {
      backgroundColor: slideRoot ? getComputedStyle(slideRoot).backgroundColor : null,
      titleColor: titleSpan ? getComputedStyle(titleSpan).color : null,
      accentColor: accentSpan ? getComputedStyle(accentSpan).color : null,
    }
  })

  expect(slide1Styles).toEqual({
    backgroundColor: 'rgb(0, 0, 0)',
    titleColor: 'rgb(255, 255, 255)',
    accentColor: 'rgb(255, 85, 0)',
  })

  if (process.env.WAE_CAPTURE_PPTX_THEME_SCREENSHOT === '1') {
    await page.screenshot({ path: '/tmp/pptx-dark-theme-override.png' })
  }

  await page.getByTestId('presentation-thumbnail-2').click()
  await expect(slideHost).toContainText('Light Second Slide')

  const slide2Styles = await slideHost.evaluate((host) => {
    const slideRoot = host.firstElementChild?.firstElementChild instanceof HTMLElement
      ? host.firstElementChild.firstElementChild
      : null
    const spans = Array.from(host.querySelectorAll('span'))
    const bodySpan = spans.find((el) => el.textContent === 'Light Second Slide')
    return {
      backgroundColor: slideRoot ? getComputedStyle(slideRoot).backgroundColor : null,
      bodyColor: bodySpan ? getComputedStyle(bodySpan).color : null,
    }
  })

  expect(slide2Styles).toEqual({
    backgroundColor: 'rgb(255, 255, 255)',
    bodyColor: 'rgb(0, 0, 0)',
  })
})
