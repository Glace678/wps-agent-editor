import JSZip from 'jszip'
import { expect, test } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function makeFourSlideDeck(): Promise<number[]> {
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

  const slideTitles = ['Alpha Intro', 'Beta Details', 'Gamma Metrics', 'Delta Conclusion']
  const colors = ['DBEAFE', 'FEF3C7', 'DCFCE7', 'FCE7F3']

  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + override('presentation.xml', 'presentation.main')
      + override('slideMasters/slideMaster1.xml', 'slideMaster')
      + override('slideLayouts/slideLayout1.xml', 'slideLayout')
      + slideTitles.map((_, i) => override(`slides/slide${i + 1}.xml`, 'slide')).join('')
      + '</Types>',
  )
  zip.file('_rels/.rels', relationships(rel('doc', 'officeDocument', 'ppt/presentation.xml')))
  zip.file(
    'ppt/presentation.xml',
    `<p:presentation ${ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="m"/></p:sldMasterIdLst>`
      + `<p:sldIdLst>`
      + slideTitles.map((_, i) => `<p:sldId id="${256 + i}" r:id="s${i + 1}"/>`).join('')
      + `</p:sldIdLst>`
      + `<p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
  )
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    relationships(
      rel('m', 'slideMaster', 'slideMasters/slideMaster1.xml'),
      ...slideTitles.map((_, i) => rel(`s${i + 1}`, 'slide', `slides/slide${i + 1}.xml`)),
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

  for (let i = 0; i < slideTitles.length; i++) {
    const title = slideTitles[i]
    const shape = `<p:sp>`
      + `<p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>`
      + `<p:spPr><a:xfrm><a:off x="700000" y="900000"/><a:ext cx="7600000" cy="1800000"/></a:xfrm>`
      + `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
      + `<a:solidFill><a:srgbClr val="${colors[i]}"/></a:solidFill></p:spPr>`
      + `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="3600" b="1"/><a:t>${title}</a:t></a:r></a:p></p:txBody>`
      + `</p:sp>`
    zip.file(`ppt/slides/slide${i + 1}.xml`, `<p:sld ${ns}><p:cSld><p:spTree>${group}${shape}</p:spTree></p:cSld></p:sld>`)
    zip.file(`ppt/slides/_rels/slide${i + 1}.xml.rels`, relationships(rel('l', 'slideLayout', '../slideLayouts/slideLayout1.xml')))
  }

  return Array.from(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }))
}

async function reorderDeckBytes(
  rawBytes: number[],
  fromIndex: number,
  toIndex: number,
): Promise<number[]> {
  const zip = await JSZip.loadAsync(Uint8Array.from(rawBytes))
  const presXml = await zip.file('ppt/presentation.xml')!.async('string')
  const matches = [...presXml.matchAll(/<p:sldId\b[^>]*\/>/g)]
  if (fromIndex < 0 || toIndex < 0 || fromIndex >= matches.length || toIndex >= matches.length || fromIndex === toIndex) {
    return rawBytes
  }
  const items = matches.map((m) => m[0])
  const [moved] = items.splice(fromIndex, 1)
  items.splice(toIndex, 0, moved)
  const replaced = presXml.replace(/<p:sldIdLst>[\s\S]*?<\/p:sldIdLst>/, `<p:sldIdLst>${items.join('')}</p:sldIdLst>`)
  zip.file('ppt/presentation.xml', replaced)
  return Array.from(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }))
}

async function updateSlideNodeTextBytes(
  rawBytes: number[],
  slideIndex: number,
  text: string,
): Promise<number[]> {
  const zip = await JSZip.loadAsync(Uint8Array.from(rawBytes))
  const presXml = await zip.file('ppt/presentation.xml')!.async('string')
  const relsXml = await zip.file('ppt/_rels/presentation.xml.rels')!.async('string')
  const matches = [...presXml.matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"[^>]*\/>/g)]
  const rId = matches[slideIndex]?.[1]
  if (!rId) return rawBytes
  const relMatch = relsXml.match(new RegExp(`Id="${rId}"[^>]*Target="([^"]+)"`))
  if (!relMatch) return rawBytes
  const slidePath = `ppt/${relMatch[1]}`
  const slideXml = await zip.file(slidePath)!.async('string')
  const updated = slideXml.replace(/<a:t>[^<]*<\/a:t>/, `<a:t>${text}</a:t>`)
  zip.file(slidePath, updated)
  return Array.from(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }))
}

test('PPTX slide reorder via thumbnail drag, outline drag, toolbar buttons, shortcuts, and inline-draft commit', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await page.setViewportSize({ width: 1280, height: 800 })

  let currentDeckBytes = await makeFourSlideDeck()
  const recordedOps: Array<Record<string, unknown>> = []

  await page.exposeFunction('__mockApplyPresentationEdit', async (op: Record<string, unknown>) => {
    recordedOps.push(op)
    if (op.type === 'moveSlide') {
      const from = Number(op.fromIndex)
      const to = Number(op.toIndex)
      currentDeckBytes = await reorderDeckBytes(currentDeckBytes, from, to)
      return { bytes: currentDeckBytes, slideCount: 4, currentSlideIndex: to }
    }
    if (op.type === 'updateNodeText') {
      const idx = Number(op.slideIndex)
      currentDeckBytes = await updateSlideNodeTextBytes(currentDeckBytes, idx, String(op.text ?? ''))
      return { bytes: currentDeckBytes, slideCount: 4, currentSlideIndex: idx }
    }
    return { bytes: currentDeckBytes, slideCount: 4, currentSlideIndex: 0 }
  })

  await page.exposeFunction('__mockReadCurrentDeck', async () => currentDeckBytes)

  await page.addInitScript(() => {
    const path = '/mock/reorder-deck.pptx'
    const grantId = 'test-reorder-deck'

    const encodeWae1 = (metaObj: Record<string, unknown>, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metaObj))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([87, 65, 69, 49])
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }

    const decodeWae1Meta = (raw: unknown): Record<string, unknown> => {
      const buf = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer)
      const metaLen = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(4, true)
      return JSON.parse(new TextDecoder().decode(buf.subarray(8, 8 + metaLen))) as Record<string, unknown>
    }

    const invoke = async (command: string, args?: unknown) => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock', grantId: 'test-home' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path, grantId }],
          activeFile: path,
        }
      }
      if (command === 'files_stat') {
        const bytes = await (window as unknown as { __mockReadCurrentDeck: () => Promise<number[]> }).__mockReadCurrentDeck()
        return { exists: true, size: bytes.length, modifiedAt: 1, createdAt: 1, extension: 'pptx' }
      }
      if (command === 'documents_prepare_presentation') {
        const bytes = await (window as unknown as { __mockReadCurrentDeck: () => Promise<number[]> }).__mockReadCurrentDeck()
        return encodeWae1(
          { convertedFromLegacy: false, converter: null, normalizedWmfCount: 0 },
          Uint8Array.from(bytes),
        )
      }
      if (command === 'documents_read_file') {
        const bytes = await (window as unknown as { __mockReadCurrentDeck: () => Promise<number[]> }).__mockReadCurrentDeck()
        return Uint8Array.from(bytes)
      }
      if (command === 'documents_edit_presentation') {
        const meta = decodeWae1Meta(args)
        const op = (meta.operation ?? {}) as Record<string, unknown>
        const res = await (window as unknown as {
          __mockApplyPresentationEdit: (op: Record<string, unknown>) => Promise<{ bytes: number[]; slideCount: number; currentSlideIndex: number }>
        }).__mockApplyPresentationEdit(op)
        return encodeWae1(
          { slideCount: res.slideCount, currentSlideIndex: res.currentSlideIndex, hasData: true },
          Uint8Array.from(res.bytes),
        )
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
    })
  })

  await page.goto('/')
  const id = (name: string) => page.getByTestId(name)
  await expect(id('presentation-thumbnail-4')).toBeVisible({ timeout: 30_000 })

  // 1. Toolbar boundary states on Slide 1: Move Up disabled, Move Down enabled
  await expect(id('presentation-move-slide-up')).toBeDisabled()
  await expect(id('presentation-move-slide-down')).toBeEnabled()

  // Click Move Down -> Alpha Intro moves from index 0 to index 1
  await id('presentation-move-slide-down').click()
  await expect(id('presentation-page-input')).toHaveValue('2')
  await expect(id('presentation-move-slide-up')).toBeEnabled()
  await expect(id('presentation-slide-host')).toContainText('Alpha Intro')

  // 2. Keyboard shortcut Ctrl+Shift+ArrowUp moves Alpha Intro back to index 0
  await id('presentation-viewer').focus()
  await page.keyboard.press('Control+Shift+ArrowUp')
  await expect(id('presentation-page-input')).toHaveValue('1')
  await expect(id('presentation-move-slide-up')).toBeDisabled()
  await expect(id('presentation-slide-host')).toContainText('Alpha Intro')

  // 3. Thumbnail view drag-and-drop: drag Slide 4 (Delta Conclusion) before Slide 2 (Beta Details)
  await page.evaluate(() => {
    const src = document.querySelector('[data-testid="presentation-thumbnail-4"]') as HTMLElement
    const dst = document.querySelector('[data-testid="presentation-thumbnail-2"]') as HTMLElement
    const rect = dst.getBoundingClientRect()
    const dt = new DataTransfer()
    src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
    dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientY: rect.top + 4, dataTransfer: dt }))
  })
  await expect(id('presentation-thumbnail-2')).toHaveAttribute('data-drop-indicator', 'before')

  const screenshotDir = process.env.WAE_SLIDE_REORDER_SCREENSHOT_DIR
  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/pptx-thumbnail-drag-indicator.png` })
  }

  await page.evaluate(() => {
    const dst = document.querySelector('[data-testid="presentation-thumbnail-2"]') as HTMLElement
    const rect = dst.getBoundingClientRect()
    const dt = new DataTransfer()
    dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientY: rect.top + 4, dataTransfer: dt }))
  })
  await expect(id('presentation-page-input')).toHaveValue('2')
  await expect(id('presentation-slide-host')).toContainText('Delta Conclusion')

  // 4. Switch to Outline view: verify order is [Alpha Intro, Delta Conclusion, Beta Details, Gamma Metrics]
  await id('presentation-outline-tab').click()
  await expect(id('presentation-outline-slide-1')).toContainText('Alpha Intro')
  await expect(id('presentation-outline-slide-2')).toContainText('Delta Conclusion')
  await expect(id('presentation-outline-slide-3')).toContainText('Beta Details')
  await expect(id('presentation-outline-slide-4')).toContainText('Gamma Metrics')

  // Drag Outline Slide 1 (Alpha Intro) after Outline Slide 4 (Gamma Metrics) -> index 3
  await page.evaluate(() => {
    const src = document.querySelector('[data-testid="presentation-outline-slide-1"]') as HTMLElement
    const dst = document.querySelector('[data-testid="presentation-outline-slide-4"]') as HTMLElement
    const rect = dst.getBoundingClientRect()
    const dt = new DataTransfer()
    src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
    dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientY: rect.bottom - 4, dataTransfer: dt }))
  })
  await expect(id('presentation-outline-slide-4')).toHaveAttribute('data-drop-indicator', 'after')

  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/pptx-outline-drag-indicator.png` })
  }

  await page.evaluate(() => {
    const dst = document.querySelector('[data-testid="presentation-outline-slide-4"]') as HTMLElement
    const rect = dst.getBoundingClientRect()
    const dt = new DataTransfer()
    dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientY: rect.bottom - 4, dataTransfer: dt }))
  })
  await expect(id('presentation-page-input')).toHaveValue('4')
  await expect(id('presentation-outline-slide-4')).toContainText('Alpha Intro')
  await expect(id('presentation-move-slide-down')).toBeDisabled()

  // 5. Inline text edit draft committed BEFORE moveSlide
  const titleNode = id('presentation-slide-host').locator('[data-presentation-node-id="2"]')
  await expect(titleNode).toBeVisible()
  const box = await titleNode.boundingBox()
  expect(box).not.toBeNull()
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2)
  const textarea = id('presentation-inline-edit').getByRole('textbox')
  await expect(textarea).toBeVisible()
  await textarea.fill('Alpha Edited')

  const opsBeforeInlineMove = recordedOps.length
  await id('presentation-move-slide-up').click()
  await expect(id('presentation-page-input')).toHaveValue('3')
  await expect(id('presentation-slide-host')).toContainText('Alpha Edited')
  await expect(id('presentation-outline-slide-3')).toContainText('Alpha Edited')

  const newOps = recordedOps.slice(opsBeforeInlineMove)
  expect(newOps[0]).toMatchObject({ type: 'updateNodeText', slideIndex: 3, text: 'Alpha Edited' })
  expect(newOps[1]).toMatchObject({ type: 'moveSlide', fromIndex: 3, toIndex: 2 })

  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/pptx-reordered-with-inline-edit.png` })
  }
})
