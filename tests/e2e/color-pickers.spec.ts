import { expect, test, type Page } from './support/browser-acceptance'
import path from 'node:path'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { selfValidateMockPayloads, validateMockResponses } from './support/mock-payloads'
import { e2eTestTimeout } from './support/timeouts'

function sourceUrl(relativePath: string): string {
  return `/@fs/${path.resolve(relativePath).replaceAll('\\', '/')}`
}

/**
 * Invoke commands the word desktop session is expected to issue. Anything
 * outside this allowlist is recorded and tagged as unhandled so the test can
 * fail closed on an unexpected bridge call instead of silently accepting a
 * fabricated { success: true }.
 */
const MODELED_COMMANDS = new Set([
  'plugin:event|listen',
  'plugin:event|unlisten',
  'files_get_home',
  'files_session_load',
  'files_session_save',
  'documents_save_binary',
  'files_list',
  'files_search',
  'files_get_recent',
  'agents_list',
  'providers_list',
  'documents_list_fonts',
  'providers_auth_status',
  'documents_prepare_word',
  'files_stat',
  'app_take_startup_files',
  // Startup / lifecycle bridge calls the app issues on boot; these are routine
  // and unrelated to the color-picker flow, so model them rather than failing.
  'app_i18n_set_language',
  'app_theme_set',
  'app_startup_healthy',
  'app_take_recovery_notices',
  'documents_set_current_file',
  'documents_set_open_files',
  'agents_conversations_list',
  'agents_conversations_import_codex',
])

async function installWordDesktopMock(page: Page, workbook: number[] | null = null): Promise<void> {
  const bytes = await createMinimalPagedDocx(3)
  await page.addInitScript(({ fixtureBytes, modeled, workbook }) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    const invocations: Array<{ command: string; args?: unknown; handled: boolean }> = []
    // D2: record every mock response for runtime contract validation.
    const mockResponses: Array<{ command: string; result: unknown }> = []
    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const modeledSet = new Set<string>(modeled)
    const handleInvoke = async (command: string, args?: unknown): Promise<unknown> => {
      const handled = modeledSet.has(command)
      invocations.push({ command, args, handled })
      switch (command) {
        case 'plugin:event|listen': return ++callbackId
        case 'plugin:event|unlisten': return null
        case 'files_get_home': return { path: '/mock/home', grantId: 'home-grant' }
        case 'files_session_load':
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path: '/mock/test.docx', grantId: 'word-grant' }, ...(workbook ? [{ path: '/mock/second.xlsx', grantId: 'sheet-grant' }] : [])],
            activeFile: '/mock/test.docx',
          }
        case 'files_session_save':
        case 'documents_save_binary': return null
        case 'files_list':
        case 'files_search':
        case 'files_get_recent': return []
        case 'agents_list':
        case 'providers_list':
        case 'documents_list_fonts': return []
        case 'providers_auth_status': return {}
        case 'documents_read_file':
        case 'documents_prepare_spreadsheet': return workbook ? Uint8Array.from(workbook) : null
        case 'documents_prepare_word':
          return encodeWae1({
            convertedFromLegacy: false,
            converter: null,
            nativeConversionFailed: false,
            normalizedLegacyImageCount: 0,
            normalizedTableCount: 0,
            removedUnderlineRunCount: 0,
          }, Uint8Array.from(fixtureBytes))
        case 'app_take_startup_files': return []
        case 'app_take_recovery_notices': return []
        case 'files_stat':
          return {
            exists: true,
            size: fixtureBytes.length,
            modifiedAt: 1_788_825_600_000,
            createdAt: 1_788_825_600_000,
            extension: workbook && JSON.stringify(args).includes('second.xlsx') ? 'xlsx' : 'docx',
          }
        case 'agents_conversations_list':
        case 'agents_conversations_import_codex': return []
        case 'app_i18n_set_language':
        case 'app_theme_set':
        case 'app_startup_healthy':
        case 'documents_set_current_file':
        case 'documents_set_open_files': return { success: true }
        default:
          // Fail closed: do not pretend an unmodeled command succeeded.
          return { success: false, error: `unhandled test command: ${command}` }
      }
    }
    const invoke = async (command: string, args?: unknown): Promise<unknown> => {
      const result = await handleInvoke(command, args)
      mockResponses.push({ command, result })
      return result
    }
    Object.assign(window, {
      __WAE_INVOKED_COMMANDS__: invocations,
      __WAE_MOCK_RESPONSES__: mockResponses,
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
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, { fixtureBytes: Array.from(bytes), modeled: [...MODELED_COMMANDS, ...(workbook ? ['documents_read_file', 'documents_prepare_spreadsheet'] : [])], workbook })
}

test('a cold editor switch unmounts Word before the spreadsheet engine is loaded', async ({ page }) => {
  const workbook = new ExcelJS.Workbook()
  workbook.addWorksheet('Open after Word').getCell('A1').value = 'independent sheet'
  await installWordDesktopMock(page, Array.from(new Uint8Array(await workbook.xlsx.writeBuffer())))
  let releaseChunk!: () => void
  const waitForChunk = new Promise<void>((resolve) => { releaseChunk = resolve })
  let requested = false
  await page.route(/\/editors\/ExcelEditor\.tsx(?:\?|$)/, async (route) => {
    requested = true
    await waitForChunk
    await route.continue()
  })
  await page.goto('/')
  const word = page.locator('.word-editor-panel')
  await expect(word).toBeVisible()
  // SuperDoc's editable host lives under document.body, outside its visible page.
  await expect(page.locator('.ProseMirror[contenteditable="true"]').first()).toBeAttached({ timeout: 30_000 })
  try {
    await page.getByTestId('shell-document-tab-bar').getByText('second.xlsx', { exact: true }).click()
    await expect.poll(() => requested).toBe(true)
    // A hidden Word tree still has live external ruler and toolbar observers:
    // wait for real teardown, not visibility:hidden / display:none.
    await expect(word).toHaveCount(0)
  } finally {
    releaseChunk()
  }
  await expect(page.getByTestId('excel-editor-shell').locator('canvas').first()).toBeVisible()
})

test('Excel circular picker reconnects to rerendered Fortune controls', async ({ page }) => {
  await page.goto('/')
  const result = await page.evaluate(async (moduleUrl) => {
    const { mountExcelCircularColorPicker } = await import(moduleUrl)
    const container = document.createElement('div')
    container.id = 'fortune-custom-color'
    container.innerHTML = `
      <div class="color-reset" tabindex="0">Reset</div>
      <div class="custom-color">
        <input type="color" value="#123456" />
        <div class="button-basic button-primary" tabindex="0">Confirm</div>
      </div>
      <div class="fortune-toolbar-color-picker"></div>`
    document.body.appendChild(container)

    const waitFor = async (fn: () => boolean, timeout = 2000) => {
      const start = Date.now()
      while (Date.now() - start < timeout) {
        if (fn()) return
        await new Promise((r) => setTimeout(r, 10))
      }
      throw new Error('waitFor timed out')
    }

    mountExcelCircularColorPicker(container)
    await waitFor(() => Boolean(container.querySelector('.excel-circular-color-picker')))
    container.querySelector('.excel-circular-color-picker-mount')?.remove()
    container.querySelector('.color-reset')?.replaceWith(Object.assign(
      document.createElement('div'),
      { className: 'color-reset', tabIndex: 0, textContent: 'Reset again' },
    ))
    const customColor = document.createElement('div')
    customColor.className = 'custom-color'
    customColor.innerHTML = '<input type="color" value="#654321" /><div class="button-basic button-primary" tabindex="0">Confirm again</div>'
    container.querySelector('.custom-color')?.replaceWith(customColor)

    let resetClicks = 0
    let confirmClicks = 0
    let inputEvents = 0
    let changeEvents = 0
    container.addEventListener('click', (event) => {
      if (!(event.target instanceof Element)) return
      if (event.target.matches('.color-reset')) resetClicks += 1
      if (event.target.matches('.button-primary')) confirmClicks += 1
    })
    container.addEventListener('input', () => { inputEvents += 1 })
    container.addEventListener('change', () => { changeEvents += 1 })

    mountExcelCircularColorPicker(container)
    await waitFor(() => Boolean(container.querySelector('.excel-circular-color-picker')))
    resetClicks = 0
    confirmClicks = 0
    inputEvents = 0
    changeEvents = 0
    container.querySelector<HTMLElement>('.excel-color-reset-btn')?.click()
    container.querySelector<HTMLElement>('.excel-color-confirm-btn')?.click()
    await waitFor(() => {
      const input = container.querySelector<HTMLInputElement>('input[type="color"]')
      return input !== null && input.value.toUpperCase() === '#654321'
    })

    const input = container.querySelector<HTMLInputElement>('input[type="color"]')
    const picker = container.querySelector<HTMLElement>('.excel-circular-color-picker')
    const output = {
      resetClicks,
      confirmClicks,
      inputEvents,
      changeEvents,
      inputValue: input?.value.toUpperCase(),
      selectedColor: picker?.dataset.selectedColor,
      resetHidden: container.querySelector<HTMLElement>('.color-reset')?.style.display,
      customHidden: container.querySelector<HTMLElement>('.custom-color')?.style.display,
    }
    container.remove()
    return output
  }, sourceUrl('src/lightweight-office/components/ExcelCircularColorPicker.tsx'))

  expect(result).toMatchObject({
    resetClicks: 1,
    confirmClicks: 1,
    inputEvents: 1,
    changeEvents: 1,
    resetHidden: 'none',
    customHidden: 'none',
  })
  expect(result.inputValue).toBe(result.selectedColor)
})

test('Word color picker installs palette, custom wheel, and reset behavior', async ({ page }) => {
  await page.goto('/')
  const result = await page.evaluate(async (moduleUrl) => {
    const { installWordFontColorPicker } = await import(moduleUrl)
    const owner = document.createElement('div')
    owner.className = 'word-editor-panel'
    const trigger = document.createElement('div')
    trigger.dataset.item = 'btn-color'
    owner.appendChild(trigger)
    document.body.appendChild(owner)
    const item = {
      name: { value: 'color' },
      expand: { value: false },
      iconColor: { value: '#000000' },
    }
    const calls: Array<string | null> = []
    const toolbar = {
      toolbarContainer: owner,
      toolbarItems: [item],
      overflowItems: [],
      getToolbarItemByName: () => item,
      emitCommand: ({ argument }: { argument: string | null }) => calls.push(argument),
    }
    const cleanup = installWordFontColorPicker({ toolbar, root: owner, language: 'zh-CN' })
    const waitFor = async (fn: () => boolean, timeout = 2000) => {
      const start = Date.now()
      while (Date.now() - start < timeout) {
        if (fn()) return
        await new Promise((r) => setTimeout(r, 10))
      }
      throw new Error('waitFor timed out')
    }
    const openMenu = () => {
      item.expand.value = true
      const menu = document.createElement('div')
      menu.className = 'toolbar-dropdown-menu'
      menu.dataset.sdPart = 'dropdown-menu'
      menu.innerHTML = '<div class="toolbar-dropdown-option"><div><div class="options-grid-wrap"></div></div></div>'
      document.body.appendChild(menu)
      return menu
    }

    trigger.click()
    const palette = openMenu()
    await waitFor(() => palette.querySelectorAll('[data-word-color-swatch]').length === 64)
    const swatchCount = palette.querySelectorAll('[data-word-color-swatch]').length
    // The swatch we click must exist and carry the exact color we expect.
    const swatch = palette.querySelector<HTMLElement>('[data-word-color-swatch="#F00F00"]')
    if (!swatch) throw new Error('expected #F00F00 swatch to be rendered')
    swatch.click()
    await waitFor(() => item.iconColor.value === '#F00F00')
    palette.remove()

    const custom = openMenu()
    trigger.click()
    await waitFor(() => custom.querySelector('[data-word-color-custom]') !== null)
    custom.querySelector<HTMLElement>('[data-word-color-custom]')?.click()
    await waitFor(() => Boolean(custom.querySelector('.excel-circular-color-picker')))
    const hasCircularPicker = Boolean(custom.querySelector('.excel-circular-color-picker'))
    // The wheel must seed its hex field from the color just applied to the
    // toolbar icon (#F00F00), proving selection propagated into the editor state.
    const seededHex = custom.querySelector<HTMLInputElement>('.excel-color-hex-input')?.value.toUpperCase()
    custom.querySelector<HTMLElement>('.excel-color-confirm-btn')?.click()
    await waitFor(() => item.iconColor.value === '#F00F00')
    custom.remove()

    const reset = openMenu()
    trigger.click()
    await waitFor(() => reset.querySelector('[data-word-color-reset]') !== null)
    reset.querySelector<HTMLElement>('[data-word-color-reset]')?.click()
    await waitFor(() => item.iconColor.value === '#000000')
    cleanup()
    owner.remove()
    reset.remove()
    return { swatchCount, calls, itemColor: item.iconColor.value, itemExpanded: item.expand.value, hasCircularPicker, seededHex }
  }, sourceUrl('src/lightweight-office/word-color-picker.tsx'))

  expect(result).toEqual({
    swatchCount: 64,
    calls: ['#F00F00', '#F00F00', null],
    itemColor: '#000000',
    itemExpanded: false,
    hasCircularPicker: true,
    seededHex: '#F00F00',
  })
})

test('Word color picker works inside the editor', async ({ page }, testInfo) => {
  await installWordDesktopMock(page)
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))
  await page.setViewportSize({ width: 1600, height: 1000 })
  await page.goto('/?session=word', { waitUntil: 'domcontentloaded' })

  const trigger = page.locator(".word-editor-panel [data-item='btn-color']").first()
  await expect(trigger).toBeVisible({ timeout: 30_000 })

  // --- Palette swatch applies the color to the toolbar/editor state. ---
  await trigger.click()
  const picker = page.locator('body [data-word-font-color-picker="true"]')
  await expect(picker).toBeVisible()
  await expect(picker.locator('[data-word-color-swatch]')).toHaveCount(64)
  // The chosen swatch must carry the exact color and be visible before clicking.
  const chosenSwatch = picker.locator('[data-word-color-swatch="#F00F00"]')
  await expect(chosenSwatch).toBeVisible()
  await chosenSwatch.click()
  // Applying closes the menu...
  await expect(picker).toBeHidden()

  // ...and propagates to editor state: reopening the custom wheel seeds its hex
  // field from the applied color rather than the default black.
  await trigger.click()
  await expect(picker).toBeVisible()
  await picker.locator('[data-word-color-custom]').click()
  const wheel = picker.locator('.excel-circular-color-picker')
  await expect(wheel).toBeVisible()
  const hexInput = picker.locator('.excel-color-hex-input')
  await expect(hexInput).toHaveValue('#F00F00')

  // --- Wheel geometry: the wheel keeps v (brightness) from the seeded color.
  // Seeding #F00F00 -> v = 240/255. Clicking the wheel center sets saturation
  // to 0, i.e. pure gray at that brightness: rgb(240,240,240) = #F0F0F0.
  // The pointer handler lives on .excel-color-wheel-wrap (not the canvas), so we
  // drive raw pointer coordinates rather than element.click() interception. ---
  const canvas = picker.locator('.excel-color-wheel-canvas')
  const wheelBox = await canvas.boundingBox()
  expect(wheelBox).not.toBeNull()
  await page.mouse.click(wheelBox!.x + wheelBox!.width / 2, wheelBox!.y + wheelBox!.height / 2)
  await expect(hexInput).toHaveValue('#F0F0F0')

  // Clicking the right horizontal midline at 60% radius selects hue 0 (red
  // family) at saturation 0.6 with the same v: hsvToRgb(0, 0.6, 240/255) =
  // rgb(240, 96, 96) = #F06060. This ties the click geometry to an exact color.
  await page.mouse.click(wheelBox!.x + 116, wheelBox!.y + 74)
  await expect(hexInput).toHaveValue('#F06060')

  await page.screenshot({ path: testInfo.outputPath('word-font-color-picker.png') })
  await picker.locator('.excel-color-confirm-btn').click()
  await expect(picker).toBeHidden()

  // Confirm must apply #F06060 to the editor state: reopening the wheel now
  // seeds its hex field with the confirmed color.
  await trigger.click()
  await expect(picker).toBeVisible()
  await picker.locator('[data-word-color-custom]').click()
  await expect(picker.locator('.excel-circular-color-picker')).toBeVisible()
  await expect(picker.locator('.excel-color-hex-input')).toHaveValue('#F06060')

  // --- Fail-closed bridge: the document must have loaded via the modeled
  // prepare/session commands, and no unmodeled Tauri command may have been
  // invoked (those return { success: false } and would surface as errors). ---
  const invocations = await page.evaluate(() => (
    window as unknown as {
      __WAE_INVOKED_COMMANDS__: Array<{ command: string; handled: boolean }>
    }
  ).__WAE_INVOKED_COMMANDS__)
  const commands = invocations.map((entry) => entry.command)
  expect(commands).toContain('files_session_load')
  expect(commands).toContain('documents_prepare_word')
  const unhandled = invocations.filter((entry) => !entry.handled).map((entry) => entry.command)
  expect(unhandled).toEqual([])

  // D2: validate this mock's responses against the generated contract.
  selfValidateMockPayloads()
  const responses = await page.evaluate(() =>
    (window as unknown as {
      __WAE_MOCK_RESPONSES__?: Array<{ command: string; result: unknown }>
    }).__WAE_MOCK_RESPONSES__ ?? [],
  )
  const contractErrors = validateMockResponses(responses)
  expect(contractErrors, `mock payload contract violations:\n${contractErrors.join('\n')}`).toEqual([])

  expect(errors).toEqual([])
})

async function buildHighlightShadingDocx(bodyParagraphsXml: string): Promise<Uint8Array> {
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
      <w:body>${bodyParagraphsXml}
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

async function installStatefulWordMock(page: Page, initialDocxBytes: Uint8Array): Promise<void> {
  await page.addInitScript((initialBytes: number[]) => {
    const win = window as unknown as {
      __WAE_CURRENT_DOCX__?: number[]
      __WAE_SAVE_COUNT__?: number
      __WAE_LAST_SAVED_DOCX__?: number[] | null
      __TAURI_INTERNALS__?: unknown
      __TAURI_EVENT_PLUGIN_INTERNALS__?: unknown
    }
    const stored = sessionStorage.getItem('__WAE_MOCK_DOCX_B64__')
    if (stored) {
      const bin = atob(stored)
      const arr = new Array<number>(bin.length)
      for (let i = 0; i < bin.length; i += 1) {
        arr[i] = bin.charCodeAt(i)
      }
      win.__WAE_CURRENT_DOCX__ = arr
    } else {
      win.__WAE_CURRENT_DOCX__ = initialBytes
    }
    win.__WAE_SAVE_COUNT__ = 0
    win.__WAE_LAST_SAVED_DOCX__ = null

    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const bytesToBase64 = (bytes: number[]) => {
      let binary = ''
      for (let i = 0; i < bytes.length; i += 1) {
        binary += String.fromCharCode(bytes[i])
      }
      return btoa(binary)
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
          openFiles: [{ path: '/mock/highlight-roundtrip.docx', grantId: 'word-grant' }],
          activeFile: '/mock/highlight-roundtrip.docx',
        }
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: (win.__WAE_CURRENT_DOCX__ ?? initialBytes).length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'docx',
        }
      }
      if (command === 'documents_prepare_word') {
        const current = win.__WAE_CURRENT_DOCX__ ?? initialBytes
        return encodeWae1(
          {
            convertedFromLegacy: false,
            converter: null,
            nativeConversionFailed: false,
            normalizedLegacyImageCount: 0,
            normalizedTableCount: 0,
            removedUnderlineRunCount: 0,
          },
          Uint8Array.from(current),
        )
      }
      if (command === 'documents_read_file') {
        return Uint8Array.from(win.__WAE_CURRENT_DOCX__ ?? initialBytes)
      }
      if (command === 'documents_save_binary') {
        let saved: number[] = []
        if (args instanceof Uint8Array) {
          saved = Array.from(args)
        } else if (args instanceof ArrayBuffer) {
          saved = Array.from(new Uint8Array(args))
        } else if (Array.isArray(args)) {
          saved = args.map(Number)
        }
        win.__WAE_CURRENT_DOCX__ = saved
        win.__WAE_LAST_SAVED_DOCX__ = saved
        win.__WAE_SAVE_COUNT__ = (win.__WAE_SAVE_COUNT__ ?? 0) + 1
        sessionStorage.setItem('__WAE_MOCK_DOCX_B64__', bytesToBase64(saved))
        return null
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
  }, Array.from(initialDocxBytes))
}

async function saveAndExtractDocumentXml(page: Page): Promise<string> {
  const prevCount = await page.evaluate(() => (
    (window as unknown as { __WAE_SAVE_COUNT__?: number }).__WAE_SAVE_COUNT__ ?? 0
  ))
  await page.keyboard.press('Control+s')
  await expect.poll(
    async () => page.evaluate(() => (
      (window as unknown as { __WAE_SAVE_COUNT__?: number }).__WAE_SAVE_COUNT__ ?? 0
    )),
    { timeout: 15_000, message: 'Expected Ctrl+S to persist DOCX via documents_save_binary' },
  ).toBeGreaterThan(prevCount)

  const savedBytes = await page.evaluate(() => (
    (window as unknown as { __WAE_LAST_SAVED_DOCX__: number[] }).__WAE_LAST_SAVED_DOCX__
  ))
  const zip = await JSZip.loadAsync(Uint8Array.from(savedBytes))
  const xml = await zip.file('word/document.xml')?.async('string')
  expect(xml).toBeTruthy()
  return xml!
}

function extractRunsMatching(docXml: string, textNeedle: string): string[] {
  const matches = docXml.match(/<w:r\b[^>]*>[\s\S]*?<\/w:r>/g) ?? []
  return matches.filter((runXml) => runXml.includes(textNeedle))
}

async function clickHighlightMenuOption(page: Page, selector: string): Promise<void> {
  const trigger = page.locator(".word-editor-panel [data-item='btn-highlight']").first()
  await expect(trigger).toBeVisible({ timeout: 20_000 })
  await trigger.click()
  const option = page.locator(`.toolbar-dropdown-menu ${selector}`).first()
  await expect(option).toBeVisible({ timeout: 10_000 })
  await option.click()
  await expect(page.locator('.toolbar-dropdown-menu')).toBeHidden({ timeout: 10_000 })
}

test('Word non-standard highlight clears cleanly in same session and after save/reopen (full and partial selection)', async ({ page }, testInfo) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await buildHighlightShadingDocx(`
    <w:p><w:r><w:t>ALPHA_SAME_SESSION_LINE</w:t></w:r></w:p>
    <w:p><w:r><w:t>BETA_FIRST_HALF BETA_SECOND_HALF</w:t></w:r></w:p>
  `)
  await installStatefulWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.goto('/?session=word', { waitUntil: 'domcontentloaded' })
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-text-run').first().waitFor({ timeout: 30_000 })

  // 1. Same-session apply #E7C302 -> save -> verify <w:shd w:fill="E7C302">
  const line1Run = page.locator('.superdoc-text-run', { hasText: 'ALPHA_SAME_SESSION_LINE' }).first()
  await line1Run.click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await clickHighlightMenuOption(page, '.sd-option[aria-label="mustard yellow"]')

  let docXml = await saveAndExtractDocumentXml(page)
  let line1Runs = extractRunsMatching(docXml, 'ALPHA_SAME_SESSION_LINE')
  expect(line1Runs.length).toBeGreaterThan(0)
  expect(line1Runs.some((r) => r.includes('<w:shd') && r.includes('w:fill="E7C302"'))).toBe(true)

  // 2. Same-session clear via .none-option -> save -> verify no <w:shd> or <w:highlight>
  await line1Run.click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await clickHighlightMenuOption(page, '.none-option')

  docXml = await saveAndExtractDocumentXml(page)
  line1Runs = extractRunsMatching(docXml, 'ALPHA_SAME_SESSION_LINE')
  expect(line1Runs.length).toBeGreaterThan(0)
  for (const runXml of line1Runs) {
    expect(runXml).not.toContain('<w:shd')
    expect(runXml).not.toContain('<w:highlight')
  }

  // 3. Apply #E7C302 to Line 2 -> save -> reload to reopen saved DOCX
  const line2Run = page.locator('.superdoc-text-run', { hasText: 'BETA_FIRST_HALF' }).first()
  await line2Run.click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await clickHighlightMenuOption(page, '.sd-option[aria-label="mustard yellow"]')

  docXml = await saveAndExtractDocumentXml(page)
  const line2BeforeReopen = extractRunsMatching(docXml, 'BETA_FIRST_HALF')
  expect(line2BeforeReopen.some((r) => r.includes('<w:shd') && r.includes('w:fill="E7C302"'))).toBe(true)

  await page.goto('/?session=word', { waitUntil: 'domcontentloaded' })
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  const reopenedLine2 = page.locator('.superdoc-text-run', { hasText: 'BETA_FIRST_HALF' }).first()
  await reopenedLine2.waitFor({ timeout: 30_000 })

  // 4. Partial selection clear: select only BETA_FIRST_HALF (15 chars) and click .none-option
  await reopenedLine2.click()
  await page.keyboard.press('Home')
  for (let i = 0; i < 'BETA_FIRST_HALF'.length; i += 1) {
    await page.keyboard.press('Shift+ArrowRight')
  }
  await clickHighlightMenuOption(page, '.none-option')

  docXml = await saveAndExtractDocumentXml(page)
  const firstHalfRuns = extractRunsMatching(docXml, 'BETA_FIRST_HALF')
  const secondHalfRuns = extractRunsMatching(docXml, 'BETA_SECOND_HALF')
  expect(firstHalfRuns.length).toBeGreaterThan(0)
  expect(secondHalfRuns.length).toBeGreaterThan(0)
  for (const runXml of firstHalfRuns) {
    expect(runXml).not.toContain('<w:shd')
    expect(runXml).not.toContain('<w:highlight')
  }
  expect(secondHalfRuns.some((r) => r.includes('<w:shd') && r.includes('w:fill="E7C302"'))).toBe(true)

  // Verify rendered background color is cleared on BETA_FIRST_HALF
  const firstHalfBg = await page.locator('.superdoc-text-run', { hasText: 'BETA_FIRST_HALF' }).first().evaluate((el) => (
    getComputedStyle(el).backgroundColor
  ))
  expect(['rgba(0, 0, 0, 0)', 'transparent']).toContain(firstHalfBg)
  await page.locator('.superdoc-page').first().screenshot({ path: testInfo.outputPath('word-highlight-partial-clear.png') })

  // 5. Clear remaining BETA_SECOND_HALF -> save -> verify entire Line 2 has no <w:shd> or <w:highlight>
  const remainingRun = page.locator('.superdoc-text-run', { hasText: 'BETA_SECOND_HALF' }).first()
  await remainingRun.click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await clickHighlightMenuOption(page, '.none-option')

  docXml = await saveAndExtractDocumentXml(page)
  for (const needle of ['BETA_FIRST_HALF', 'BETA_SECOND_HALF']) {
    const runs = extractRunsMatching(docXml, needle)
    expect(runs.length).toBeGreaterThan(0)
    for (const runXml of runs) {
      expect(runXml).not.toContain('<w:shd')
      expect(runXml).not.toContain('<w:highlight')
    }
  }
  await page.locator('.superdoc-page').first().screenshot({ path: testInfo.outputPath('word-highlight-full-clear.png') })
})

test('Word reopened non-standard highlight overwrite and patterned/theme shading preservation', async ({ page }, testInfo) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const docxBytes = await buildHighlightShadingDocx(`
    <w:p>
      <w:r>
        <w:rPr><w:shd w:color="auto" w:val="clear" w:fill="E7C302"/></w:rPr>
        <w:t>OVERWRITE_NONSTD_LINE</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:rPr><w:shd w:color="auto" w:val="clear" w:fill="E7C302"/></w:rPr>
        <w:t>OVERWRITE_STD_LINE</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:rPr><w:shd w:val="pct25" w:color="FF0000" w:fill="E7C302"/></w:rPr>
        <w:t>PATTERN_SHADING_LINE</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:rPr><w:shd w:val="clear" w:themeFill="accent1" w:themeFillTint="33"/></w:rPr>
        <w:t>THEME_SHADING_LINE</w:t>
      </w:r>
    </w:p>
  `)
  await installStatefulWordMock(page, docxBytes)
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.goto('/?session=word', { waitUntil: 'domcontentloaded' })
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-text-run').first().waitFor({ timeout: 30_000 })

  // 1. Overwrite E7C302 with another non-standard color (#07834F green)
  const nonStdRun = page.locator('.superdoc-text-run', { hasText: 'OVERWRITE_NONSTD_LINE' }).first()
  await nonStdRun.click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await clickHighlightMenuOption(page, '.sd-option[aria-label="green"]')

  // 2. Overwrite E7C302 with a 16-standard OOXML keyword color (#FFFFFF white)
  const stdRun = page.locator('.superdoc-text-run', { hasText: 'OVERWRITE_STD_LINE' }).first()
  await stdRun.click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await clickHighlightMenuOption(page, '.sd-option[aria-label="white"]')

  // 3. Unrelated Bold edit on patterned shading run (do not touch highlight)
  const patternRun = page.locator('.superdoc-text-run', { hasText: 'PATTERN_SHADING_LINE' }).first()
  await patternRun.click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await page.keyboard.press('Control+b')

  // 4. Unrelated Bold edit on theme shading run (do not touch highlight)
  const themeRun = page.locator('.superdoc-text-run', { hasText: 'THEME_SHADING_LINE' }).first()
  await themeRun.click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await page.keyboard.press('Control+b')

  const docXml = await saveAndExtractDocumentXml(page)

  // Assert P1: single <w:shd ... w:fill="07834F"/>, no E7C302, no <w:highlight>
  const p1Runs = extractRunsMatching(docXml, 'OVERWRITE_NONSTD_LINE')
  expect(p1Runs.length).toBe(1)
  expect((p1Runs[0].match(/<w:shd\b/g) ?? []).length).toBe(1)
  expect(p1Runs[0]).toContain('w:fill="07834F"')
  expect(p1Runs[0]).not.toContain('E7C302')
  expect(p1Runs[0]).not.toContain('<w:highlight')

  // Assert P2: <w:highlight w:val="white"/>, no <w:shd>, no E7C302
  const p2Runs = extractRunsMatching(docXml, 'OVERWRITE_STD_LINE')
  expect(p2Runs.length).toBe(1)
  expect(p2Runs[0]).toContain('<w:highlight')
  expect(p2Runs[0]).toContain('w:val="white"')
  expect(p2Runs[0]).not.toContain('<w:shd')
  expect(p2Runs[0]).not.toContain('E7C302')

  // Assert P3: patterned shading preserved verbatim + bold applied, no duplicate <w:shd> or <w:highlight>
  const p3Runs = extractRunsMatching(docXml, 'PATTERN_SHADING_LINE')
  expect(p3Runs.length).toBe(1)
  expect(p3Runs[0]).toContain('<w:b')
  expect((p3Runs[0].match(/<w:shd\b/g) ?? []).length).toBe(1)
  expect(p3Runs[0]).toContain('w:val="pct25"')
  expect(p3Runs[0]).toContain('w:color="FF0000"')
  expect(p3Runs[0]).toContain('w:fill="E7C302"')
  expect(p3Runs[0]).not.toContain('<w:highlight')

  // Assert P4: theme shading preserved verbatim + bold applied, no duplicate <w:shd> or <w:highlight>
  const p4Runs = extractRunsMatching(docXml, 'THEME_SHADING_LINE')
  expect(p4Runs.length).toBe(1)
  expect(p4Runs[0]).toContain('<w:b')
  expect((p4Runs[0].match(/<w:shd\b/g) ?? []).length).toBe(1)
  expect(p4Runs[0]).toContain('w:val="clear"')
  expect(p4Runs[0]).toContain('w:themeFill="accent1"')
  expect(p4Runs[0]).toContain('w:themeFillTint="33"')
  expect(p4Runs[0]).not.toContain('<w:highlight')

  await page.locator('.superdoc-page').first().screenshot({ path: testInfo.outputPath('word-highlight-overwrite-and-shading-preserve.png') })
})
