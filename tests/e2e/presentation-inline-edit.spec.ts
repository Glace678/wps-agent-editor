import JSZip from 'jszip'
import { expect, test } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function makeOverlappingDeck(): Promise<number[]> {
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

  const bgShape = shape(3, 'Background', 600000, 600000, 6500000, 3200000, 'Background rectangle', 'E2E8F0')
  const fgShape = shape(4, 'Foreground', 1600000, 1400000, 3800000, 1400000, 'Foreground callout', 'FEF3C7')
  zip.file('ppt/slides/slide1.xml', `<p:sld ${ns}><p:cSld><p:spTree>${group}${bgShape}${fgShape}</p:spTree></p:cSld></p:sld>`)
  zip.file('ppt/slides/_rels/slide1.xml.rels', relationships(rel('l', 'slideLayout', '../slideLayouts/slideLayout1.xml')))

  const slide2Shape = shape(5, 'SecondBody', 600000, 600000, 6500000, 1400000, 'Second slide body', 'E0F2FE')
  zip.file('ppt/slides/slide2.xml', `<p:sld ${ns}><p:cSld><p:spTree>${group}${slide2Shape}</p:spTree></p:cSld></p:sld>`)
  zip.file('ppt/slides/_rels/slide2.xml.rels', relationships(rel('l', 'slideLayout', '../slideLayouts/slideLayout1.xml')))

  return Array.from(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }))
}

test('inline edit selects topmost overlapping shape, tracks resize/zoom, preserves draft on failure, and commits on slide change', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await page.setViewportSize({ width: 1280, height: 800 })

  const deckBytes = await makeOverlappingDeck()
  await page.addInitScript((bytes) => {
    const path = '/mock/overlapping-inline.pptx'
    const grantId = 'test-inline-deck'
    const editOps: Array<Record<string, unknown>> = []
    const expectedErrors: string[] = []
    let failNextEdit = false

    const origConsoleError = console.error.bind(console)
    console.error = (...args: unknown[]) => {
      const rendered = args.map((a) => String(a)).join(' ')
      if (rendered.includes('[PresentationViewer] Presentation edit failed:') && rendered.includes('Simulated backend write failure')) {
        expectedErrors.push(rendered)
        return
      }
      origConsoleError(...args)
    }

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
        return { exists: true, size: bytes.length, modifiedAt: 1, createdAt: 1, extension: 'pptx' }
      }
      if (command === 'documents_prepare_presentation') {
        return encodeWae1(
          { convertedFromLegacy: false, converter: null, normalizedWmfCount: 0 },
          Uint8Array.from(bytes),
        )
      }
      if (command === 'documents_read_file') return Uint8Array.from(bytes)
      if (command === 'documents_edit_presentation') {
        const meta = decodeWae1Meta(args)
        const op = (meta.operation ?? {}) as Record<string, unknown>
        const slideIndex = typeof op.slideIndex === 'number' ? op.slideIndex : 0
        if (op.type === 'inspect') {
          return encodeWae1(
            { slideCount: 2, currentSlideIndex: slideIndex, hasData: false, slide: { title: '', paragraphs: [], notes: '' } },
            new Uint8Array(0),
          )
        }
        editOps.push(op)
        if (failNextEdit) {
          throw { code: 'edit-failed', message: 'Simulated backend write failure' }
        }
        return encodeWae1(
          { slideCount: 2, currentSlideIndex: slideIndex, hasData: true },
          Uint8Array.from(bytes),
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
      __INLINE_EDIT_TEST__: {
        getOps: () => editOps,
        setFailNextEdit: (next: boolean) => { failNextEdit = next },
      },
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, deckBytes)

  await page.goto('/')
  const id = (name: string) => page.getByTestId(name)
  await expect(id('presentation-thumbnail-2')).toBeVisible({ timeout: 30_000 })

  // 1. Overlapping shapes: clicking the foreground callout (which sits inside the background rectangle)
  // must open the foreground shape, not the background rectangle underneath.
  const fgNode = id('presentation-slide-host').locator('[data-presentation-node-id="4"]')
  await expect(fgNode).toBeVisible()
  const fgBoxBefore = await fgNode.boundingBox()
  expect(fgBoxBefore).not.toBeNull()
  await page.mouse.click(
    fgBoxBefore!.x + fgBoxBefore!.width / 2,
    fgBoxBefore!.y + fgBoxBefore!.height / 2,
  )

  const overlay = id('presentation-inline-edit')
  const textarea = overlay.getByRole('textbox')
  await expect(textarea).toBeVisible()
  await expect(textarea).toHaveValue('Foreground callout')

  // 2. Resize viewport while editing: overlay must track the resized shape within 1px without reopening.
  await page.setViewportSize({ width: 960, height: 640 })
  await expect.poll(async () => {
    const [shapeBox, overlayBox] = await Promise.all([fgNode.boundingBox(), overlay.boundingBox()])
    if (!shapeBox || !overlayBox) return 999
    return Math.max(
      Math.abs(shapeBox.x - overlayBox.x),
      Math.abs(shapeBox.y - overlayBox.y),
      Math.abs(shapeBox.width - overlayBox.width),
      Math.abs(shapeBox.height - overlayBox.height),
    )
  }, { timeout: 10_000 }).toBeLessThanOrEqual(1.5)

  // Capture screenshot if requested via env for PR review verification
  if (process.env.WAE_INLINE_EDIT_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_INLINE_EDIT_SCREENSHOT })
  }

  // 3. Failed backend save: draft text must remain in the textarea and not be discarded.
  await textarea.fill('Draft surviving backend failure')
  await page.evaluate(() => {
    (window as unknown as { __INLINE_EDIT_TEST__: { setFailNextEdit: (v: boolean) => void } })
      .__INLINE_EDIT_TEST__.setFailNextEdit(true)
  })
  await textarea.press('Control+Enter')
  await expect(id('presentation-edit-error')).toBeVisible()
  await expect(textarea).toBeVisible()
  await expect(textarea).toHaveValue('Draft surviving backend failure')

  // 4. Slide change with dirty draft: re-enable backend and switch to slide 2;
  // executeEditOperation must be invoked with the original slideIndex (0) before closing.
  await page.evaluate(() => {
    (window as unknown as { __INLINE_EDIT_TEST__: { setFailNextEdit: (v: boolean) => void } })
      .__INLINE_EDIT_TEST__.setFailNextEdit(false)
  })
  await id('presentation-next-slide').click()
  await expect.poll(async () => {
    const ops = await page.evaluate(() => (
      (window as unknown as { __INLINE_EDIT_TEST__: { getOps: () => Array<Record<string, unknown>> } })
        .__INLINE_EDIT_TEST__.getOps()
    ))
    return ops.filter((op) => op.type !== 'inspect').length
  }).toBeGreaterThanOrEqual(2)

  const ops = await page.evaluate(() => (
    (window as unknown as { __INLINE_EDIT_TEST__: { getOps: () => Array<Record<string, unknown>> } })
      .__INLINE_EDIT_TEST__.getOps()
  ))
  const editOps = ops.filter((op) => op.type !== 'inspect')
  const lastOp = editOps[editOps.length - 1]
  expect(lastOp).toMatchObject({
    type: 'updateNodeText',
    slideIndex: 0,
    nodeId: '4',
    text: 'Draft surviving backend failure',
  })
  await expect(textarea).toHaveCount(0)
  // After the background updateNodeText reload completes, the viewer must remain on slide 1 (page 2) without snapping back to slide 0.
  await expect(id('presentation-viewer')).toHaveAttribute('data-presentation-state', 'ready')
  await expect(id('presentation-page-input')).toHaveValue('2')
  await expect(id('presentation-slide-host').locator('[data-presentation-node-id="5"]')).toBeVisible()

  // 5. Toolbar dropdown item while editing inline: commits dirty draft before executing the dropdown command and leaves no stale overlay.
  const slide2Node = id('presentation-slide-host').locator('[data-presentation-node-id="5"]')
  const slide2Box = await slide2Node.boundingBox()
  expect(slide2Box).not.toBeNull()
  await page.mouse.click(
    slide2Box!.x + slide2Box!.width / 2,
    slide2Box!.y + slide2Box!.height / 2,
  )
  await expect(textarea).toBeVisible()
  await textarea.fill('Edited before opening outline importer')

  const opsCountBeforeDropdown = await page.evaluate(() => (
    (window as unknown as { __INLINE_EDIT_TEST__: { getOps: () => Array<Record<string, unknown>> } })
      .__INLINE_EDIT_TEST__.getOps().length
  ))
  await id('presentation-new-slide-menu').click()
  await expect(id('presentation-import-outline')).toBeVisible()
  await id('presentation-import-outline').click()

  await expect.poll(async () => (
    await page.evaluate(() => (
      (window as unknown as { __INLINE_EDIT_TEST__: { getOps: () => Array<Record<string, unknown>> } })
        .__INLINE_EDIT_TEST__.getOps().length
    ))
  )).toBeGreaterThan(opsCountBeforeDropdown)

  const opsAfterDropdown = await page.evaluate(() => (
    (window as unknown as { __INLINE_EDIT_TEST__: { getOps: () => Array<Record<string, unknown>> } })
      .__INLINE_EDIT_TEST__.getOps()
  ))
  expect(opsAfterDropdown[opsAfterDropdown.length - 1]).toMatchObject({
    type: 'updateNodeText',
    slideIndex: 1,
    nodeId: '5',
    text: 'Edited before opening outline importer',
  })
  await expect(textarea).toHaveCount(0)
})

test('inline edit yields Ctrl+Z while focused and supports Ctrl+Z/Ctrl+Y after commit', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await page.setViewportSize({ width: 1280, height: 800 })
  const deckBytes = await makeOverlappingDeck()

  await page.exposeFunction('mockInlineEditWithXml', async (rawBytes: number[]) => {
    const buf = Uint8Array.from(rawBytes)
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    const metaLen = view.getUint32(4, true)
    const meta = JSON.parse(new TextDecoder().decode(buf.slice(8, 8 + metaLen))) as {
      operation: { type: string; slideIndex?: number; nodeId?: string; text?: string }
    }
    const payload = buf.slice(8 + metaLen)
    const zip = await JSZip.loadAsync(payload)
    const op = meta.operation
    const slideIndex = op.slideIndex ?? 0
    if (op.type === 'inspect') {
      const encodedMeta = new TextEncoder().encode(JSON.stringify({
        slideCount: 2,
        currentSlideIndex: slideIndex,
        converter: 'powerpoint',
        normalizedWmfCount: 0,
        hasData: false,
        slide: { title: '', paragraphs: [], notes: '' },
      }))
      const out = new Uint8Array(8 + encodedMeta.length)
      out.set([87, 65, 69, 49])
      new DataView(out.buffer).setUint32(4, encodedMeta.length, true)
      out.set(encodedMeta, 8)
      return Array.from(out)
    }
    const slidePath = `ppt/slides/slide${slideIndex + 1}.xml`
    const xml = (await zip.file(slidePath)?.async('string')) ?? ''
    const escaped = (op.text ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
    const updatedXml = xml.replace('Foreground callout', escaped)
    zip.file(slidePath, updatedXml)
    const nextBytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
    const encodedMeta = new TextEncoder().encode(JSON.stringify({
      slideCount: 2,
      currentSlideIndex: slideIndex,
      converter: 'powerpoint',
      normalizedWmfCount: 0,
      hasData: true,
    }))
    const out = new Uint8Array(8 + encodedMeta.length + nextBytes.length)
    out.set([87, 65, 69, 49])
    new DataView(out.buffer).setUint32(4, encodedMeta.length, true)
    out.set(encodedMeta, 8)
    out.set(nextBytes, 8 + encodedMeta.length)
    return Array.from(out)
  })

  await page.addInitScript((bytes) => {
    const path = '/mock/inline-undo.pptx'
    const grantId = 'test-inline-undo'
    const invoke = async (command: string, args?: unknown) => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock', grantId: 'test-home' }
      if (command === 'files_session_load') {
        return { mainDirectory: null, currentDirectory: null, recentDirectories: [], openFiles: [{ path, grantId }], activeFile: path }
      }
      if (command === 'files_stat') {
        return { exists: true, size: bytes.length, modifiedAt: 1, createdAt: 1, extension: 'pptx' }
      }
      if (command === 'documents_prepare_presentation') {
        const meta = new TextEncoder().encode(JSON.stringify({ convertedFromLegacy: false, converter: null, normalizedWmfCount: 0 }))
        const out = new Uint8Array(8 + meta.length + bytes.length)
        out.set([87, 65, 69, 49])
        new DataView(out.buffer).setUint32(4, meta.length, true)
        out.set(meta, 8)
        out.set(bytes, 8 + meta.length)
        return out
      }
      if (command === 'documents_read_file') return Uint8Array.from(bytes)
      if (command === 'documents_edit_presentation') {
        const raw = args instanceof Uint8Array
          ? Array.from(args)
          : ArrayBuffer.isView(args)
            ? Array.from(new Uint8Array(args.buffer, args.byteOffset, args.byteLength))
            : args instanceof ArrayBuffer
              ? Array.from(new Uint8Array(args))
              : []
        const editFn = Reflect.get(window, 'mockInlineEditWithXml') as (payload: number[]) => Promise<number[]>
        return Uint8Array.from(await editFn(raw))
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
  }, deckBytes)

  await page.goto('/')
  const id = (name: string) => page.getByTestId(name)
  await expect(id('presentation-thumbnail-2')).toBeVisible({ timeout: 30_000 })

  const fgNode = id('presentation-slide-host').locator('[data-presentation-node-id="4"]')
  await expect(fgNode).toBeVisible()
  const fgBox = await fgNode.boundingBox()
  expect(fgBox).not.toBeNull()
  await page.mouse.click(fgBox!.x + fgBox!.width / 2, fgBox!.y + fgBox!.height / 2)

  const textarea = id('presentation-inline-edit').getByRole('textbox')
  await expect(textarea).toBeVisible()
  await expect(textarea).toBeFocused()
  await textarea.press('End')
  await textarea.type(' edited')
  await expect(textarea).toHaveValue('Foreground callout edited')

  // While focus is inside the editable textarea, Ctrl+Z yields to native text undo
  // and does not close the inline editor.
  await page.keyboard.press('Control+z')
  await expect(textarea).toBeVisible()
  await expect(textarea).toBeFocused()

  // Commit updated text
  await textarea.fill('Committed inline text')
  await textarea.press('Control+Enter')
  await expect(textarea).toHaveCount(0)
  await expect(id('presentation-slide-host')).toContainText('Committed inline text')

  // After commit, Ctrl+Z undoes the committed slide mutation
  await page.keyboard.press('Control+z')
  await expect(id('presentation-slide-host')).toContainText('Foreground callout', { timeout: 15_000 })

  // Ctrl+Y reapplies the committed slide mutation
  await page.keyboard.press('Control+y')
  await expect(id('presentation-slide-host')).toContainText('Committed inline text', { timeout: 15_000 })
})

test('inline edit queues safely behind in-flight speaker notes commit on slide change and Ctrl+S', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await page.setViewportSize({ width: 1280, height: 800 })
  const deckBytes = await makeOverlappingDeck()

  await page.addInitScript((bytes) => {
    const path = '/mock/concurrent-notes-inline.pptx'
    const grantId = 'test-concurrent-deck'
    const editOps: Array<Record<string, unknown>> = []
    const saveCalls: number[] = []
    let releasePendingNotes: (() => void) | null = null
    let holdNotesCommit = false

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
        return { exists: true, size: bytes.length, modifiedAt: 1, createdAt: 1, extension: 'pptx' }
      }
      if (command === 'documents_prepare_presentation') {
        return encodeWae1(
          { convertedFromLegacy: false, converter: null, normalizedWmfCount: 0 },
          Uint8Array.from(bytes),
        )
      }
      if (command === 'documents_read_file') return Uint8Array.from(bytes)
      if (command === 'documents_save_binary') {
        saveCalls.push(Date.now())
        return { success: true }
      }
      if (command === 'documents_edit_presentation') {
        const meta = decodeWae1Meta(args)
        const op = (meta.operation ?? {}) as Record<string, unknown>
        const slideIndex = typeof op.slideIndex === 'number' ? op.slideIndex : 0
        if (op.type === 'inspect') {
          return encodeWae1(
            { slideCount: 2, currentSlideIndex: slideIndex, hasData: false, slide: { title: '', paragraphs: [], notes: '' } },
            new Uint8Array(0),
          )
        }
        editOps.push(op)
        if (op.type === 'updateNotes' && holdNotesCommit) {
          holdNotesCommit = false
          await new Promise<void>((resolve) => { releasePendingNotes = resolve })
        }
        return encodeWae1(
          { slideCount: 2, currentSlideIndex: slideIndex, hasData: true },
          Uint8Array.from(bytes),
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
      __CONCURRENT_PPT_TEST__: {
        getOps: () => editOps,
        getSaveCount: () => saveCalls.length,
        setHoldNotesCommit: (hold: boolean) => { holdNotesCommit = hold },
        isNotesHeld: () => releasePendingNotes !== null,
        releaseNotes: () => {
          const fn = releasePendingNotes
          releasePendingNotes = null
          fn?.()
        },
      },
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, deckBytes)

  await page.goto('/')
  const id = (name: string) => page.getByTestId(name)
  await expect(id('presentation-thumbnail-2')).toBeVisible({ timeout: 30_000 })

  // Open speaker notes pane.
  await id('presentation-notes-toggle').click()
  const notesTextarea = id('presentation-notes-textarea')
  await expect(notesTextarea).toBeVisible()

  // 1. Slide change while speaker notes commit is in flight (editBusy=true):
  //    Type in notes (keep focus), click slide shape (opens inline editor while blur starts held updateNotes),
  //    edit inline text, then switch to slide 2.
  await page.evaluate(() => {
    (window as unknown as { __CONCURRENT_PPT_TEST__: { setHoldNotesCommit: (v: boolean) => void } })
      .__CONCURRENT_PPT_TEST__.setHoldNotesCommit(true)
  })
  await notesTextarea.fill('Slide 1 notes in flight')

  const fgNode = id('presentation-slide-host').locator('[data-presentation-node-id="4"]')
  await expect(fgNode).toBeVisible()
  const fgBox = await fgNode.boundingBox()
  expect(fgBox).not.toBeNull()
  await page.mouse.click(fgBox!.x + fgBox!.width / 2, fgBox!.y + fgBox!.height / 2)

  const inlineTextarea = id('presentation-inline-edit').getByRole('textbox')
  await expect(inlineTextarea).toBeVisible()
  // Confirm notes commit is currently held in flight (editBusy === true)
  await expect.poll(async () => (
    await page.evaluate(() => (
      (window as unknown as { __CONCURRENT_PPT_TEST__: { isNotesHeld: () => boolean } })
        .__CONCURRENT_PPT_TEST__.isNotesHeld()
    ))
  )).toBe(true)

  await inlineTextarea.fill('Slide 1 inline queued behind notes')
  await id('presentation-next-slide').click()

  // Release held notes commit; queued inline commit must run right after and succeed.
  await page.evaluate(() => {
    (window as unknown as { __CONCURRENT_PPT_TEST__: { releaseNotes: () => void } })
      .__CONCURRENT_PPT_TEST__.releaseNotes()
  })

  await expect.poll(async () => {
    const ops = await page.evaluate(() => (
      (window as unknown as { __CONCURRENT_PPT_TEST__: { getOps: () => Array<Record<string, unknown>> } })
        .__CONCURRENT_PPT_TEST__.getOps()
    ))
    return ops.some((op) => op.type === 'updateNodeText' && op.text === 'Slide 1 inline queued behind notes')
  }).toBe(true)

  const opsAfterSlideSwitch = await page.evaluate(() => (
    (window as unknown as { __CONCURRENT_PPT_TEST__: { getOps: () => Array<Record<string, unknown>> } })
      .__CONCURRENT_PPT_TEST__.getOps()
  ))
  expect(opsAfterSlideSwitch[0]).toMatchObject({
    type: 'updateNotes',
    slideIndex: 0,
    notes: 'Slide 1 notes in flight',
  })
  expect(opsAfterSlideSwitch.find((op) => op.type === 'updateNodeText')).toMatchObject({
    type: 'updateNodeText',
    slideIndex: 0,
    nodeId: '4',
    text: 'Slide 1 inline queued behind notes',
  })

  await expect(inlineTextarea).toHaveCount(0)
  await expect(id('presentation-edit-error')).toHaveCount(0)
  await expect(id('presentation-page-input')).toHaveValue('2')

  // 2. Ctrl+S while speaker notes commit is in flight (editBusy=true):
  //    Type in slide 2 notes, click slide 2 shape (holds updateNotes), edit inline text, press Ctrl+S.
  await page.evaluate(() => {
    (window as unknown as { __CONCURRENT_PPT_TEST__: { setHoldNotesCommit: (v: boolean) => void } })
      .__CONCURRENT_PPT_TEST__.setHoldNotesCommit(true)
  })
  await notesTextarea.fill('Slide 2 notes before save')
  const slide2Node = id('presentation-slide-host').locator('[data-presentation-node-id="5"]')
  await expect(slide2Node).toBeVisible()
  const slide2Box = await slide2Node.boundingBox()
  expect(slide2Box).not.toBeNull()
  await page.mouse.click(slide2Box!.x + slide2Box!.width / 2, slide2Box!.y + slide2Box!.height / 2)

  await expect(inlineTextarea).toBeVisible()
  await expect.poll(async () => (
    await page.evaluate(() => (
      (window as unknown as { __CONCURRENT_PPT_TEST__: { isNotesHeld: () => boolean } })
        .__CONCURRENT_PPT_TEST__.isNotesHeld()
    ))
  )).toBe(true)

  await inlineTextarea.fill('Slide 2 inline before Ctrl+S')
  if (process.env.WAE_PPT_CONCURRENT_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_PPT_CONCURRENT_SCREENSHOT })
  }
  await page.keyboard.press('Control+s')

  // Release held notes commit; queued inline commit and file save must both complete cleanly.
  await page.evaluate(() => {
    (window as unknown as { __CONCURRENT_PPT_TEST__: { releaseNotes: () => void } })
      .__CONCURRENT_PPT_TEST__.releaseNotes()
  })

  await expect.poll(async () => (
    await page.evaluate(() => (
      (window as unknown as { __CONCURRENT_PPT_TEST__: { getSaveCount: () => number } })
        .__CONCURRENT_PPT_TEST__.getSaveCount()
    ))
  )).toBe(1)

  const finalOps = await page.evaluate(() => (
    (window as unknown as { __CONCURRENT_PPT_TEST__: { getOps: () => Array<Record<string, unknown>> } })
      .__CONCURRENT_PPT_TEST__.getOps()
  ))
  expect(finalOps.some((op) => op.type === 'updateNotes' && op.slideIndex === 1 && op.notes === 'Slide 2 notes before save')).toBe(true)
  expect(finalOps.some((op) => op.type === 'updateNodeText' && op.slideIndex === 1 && op.nodeId === '5' && op.text === 'Slide 2 inline before Ctrl+S')).toBe(true)
  await expect(id('presentation-edit-error')).toHaveCount(0)
})
