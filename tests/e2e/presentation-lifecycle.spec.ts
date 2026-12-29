import JSZip from 'jszip'
import { expect, test } from './support/browser-acceptance'
import { makeSlideshow } from './support/minimal-slideshow'
import { e2eTestTimeout } from './support/timeouts'

test('a late fullscreen notification keeps the consumed slide animation and the next key advances', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await page.addInitScript((bytes) => {
    const path = '/mock/animated-two-slides.pptx', grantId = 'test-slides'
    const invoke = async (command: string) => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return {path:'/mock',grantId:'test-home'}
      if (command === 'files_session_load') return {mainDirectory:null,currentDirectory:null,recentDirectories:[],openFiles:[{path,grantId}],activeFile:path}
      if (command === 'files_stat') return {exists:true,size:bytes.length,modifiedAt:1,createdAt:1,extension:'pptx'}
      if (command === 'documents_prepare_presentation') {
        const meta=new TextEncoder().encode(JSON.stringify({convertedFromLegacy:false,converter:null,normalizedWmfCount:0}))
        const out=new Uint8Array(8+meta.length+bytes.length);out.set([87,65,69,49]);new DataView(out.buffer).setUint32(4,meta.length,true);out.set(meta,8);out.set(bytes,8+meta.length)
        return out
      }
      if (command === 'documents_read_file') return Uint8Array.from(bytes)
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') return {discovered:0,imported:0,updated:0,skipped:0,failed:0,messages:0,failures:[]}
      if (['files_list','files_search','files_get_recent','agents_list','agents_conversations_list','providers_list','documents_list_fonts','app_take_startup_files','app_take_recovery_notices'].includes(command)) return []
      return {success:true}
    }
    Object.assign(window,{__TAURI_INTERNALS__:{invoke,transformCallback:()=>1,unregisterCallback(){}},__TAURI_EVENT_PLUGIN_INTERNALS__:{unregisterListener(){}}})
  }, await makeSlideshow())
  await page.goto('/')
  const id = (name: string) => page.getByTestId(name)
  await expect(id('presentation-thumbnail-2')).toBeVisible({timeout:30_000})
  await id('presentation-start-slideshow').click()
  await expect.poll(()=>page.evaluate(()=>Boolean(document.fullscreenElement))).toBe(true)
  const body = id('presentation-slide-host').locator('[data-presentation-node-id="3"]')
  await expect(body).toContainText('Animated first body')
  await expect(body).toHaveClass(/presentation-animation-target--pending/)
  // Observe the actual browser animation when it starts. Polling a class on a
  // later replacement node cannot establish whether the original frame ran.
  const entrances: string[] = []
  await page.exposeFunction('recordFixtureSlideEntrance', (name: string) => entrances.push(name))
  await id('presentation-slide-host').evaluate(host => {
    const record = Reflect.get(window, 'recordFixtureSlideEntrance')
    host.addEventListener('animationstart', event => {
      if (!(event instanceof AnimationEvent)) return
      const target = event.target
      if (event.animationName !== 'presentation-object-entrance' || !(target instanceof HTMLElement)) return
      if (target.dataset.presentationNodeId === '3' && target.classList.contains('presentation-animation-target--entrance')) {
        record(event.animationName)
      }
    }, true)
  })
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => entrances.includes('presentation-object-entrance')).toBe(true)
  await expect(id('presentation-page-input')).toHaveValue('1')
  // The browser can deliver this after its fullscreen promise and a user's first input.
  await page.evaluate(()=>document.dispatchEvent(new Event('fullscreenchange')))
  await page.keyboard.press('ArrowRight')
  await expect(id('presentation-page-input')).toHaveValue('2')
  await expect(id('presentation-slide-host')).toContainText('Second page body')
  await page.keyboard.press('Escape')
  await expect(id('presentation-start-slideshow')).toBeVisible()
  await id('presentation-slide-host').getByText('Second page body', {exact: true}).first().click()
  const inline = id('presentation-inline-edit').getByRole('textbox')
  await expect(inline).toBeFocused()
  await inline.fill('Owned unsaved edit')
  await inline.click()
  await expect(inline).toHaveValue('Owned unsaved edit')
  await expect(inline).toBeFocused()
  await inline.press('Escape')
  await expect(inline).toHaveCount(0)
  await expect(id('presentation-slide-host')).toContainText('Second page body')
})

test('fullscreen slideshow forces viewport-fitted scale and restores editor zoom on exit', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await page.addInitScript((bytes) => {
    const path = '/mock/animated-two-slides.pptx', grantId = 'test-slides'
    const invoke = async (command: string) => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return {path:'/mock',grantId:'test-home'}
      if (command === 'files_session_load') return {mainDirectory:null,currentDirectory:null,recentDirectories:[],openFiles:[{path,grantId}],activeFile:path}
      if (command === 'files_stat') return {exists:true,size:bytes.length,modifiedAt:1,createdAt:1,extension:'pptx'}
      if (command === 'documents_prepare_presentation') {
        const meta=new TextEncoder().encode(JSON.stringify({convertedFromLegacy:false,converter:null,normalizedWmfCount:0}))
        const out=new Uint8Array(8+meta.length+bytes.length);out.set([87,65,69,49]);new DataView(out.buffer).setUint32(4,meta.length,true);out.set(meta,8);out.set(bytes,8+meta.length)
        return out
      }
      if (command === 'documents_read_file') return Uint8Array.from(bytes)
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') return {discovered:0,imported:0,updated:0,skipped:0,failed:0,messages:0,failures:[]}
      if (['files_list','files_search','files_get_recent','agents_list','agents_conversations_list','providers_list','documents_list_fonts','app_take_startup_files','app_take_recovery_notices'].includes(command)) return []
      return {success:true}
    }
    Object.assign(window,{__TAURI_INTERNALS__:{invoke,transformCallback:()=>1,unregisterCallback(){}},__TAURI_EVENT_PLUGIN_INTERNALS__:{unregisterListener(){}}})
  }, await makeSlideshow())
  await page.goto('/')
  const id = (name: string) => page.getByTestId(name)
  await expect(id('presentation-thumbnail-2')).toBeVisible({ timeout: 30_000 })

  const stage = id('presentation-stage')
  const slideHost = id('presentation-slide-host')

  // Zoom in to 200% in the editor.
  for (let i = 0; i < 4; i++) {
    await id('presentation-zoom-in').click()
  }
  await expect(id('presentation-zoom-value')).toHaveText('200%')
  const zoomedEditorBox = await slideHost.boundingBox()
  expect(zoomedEditorBox).not.toBeNull()

  // Enter fullscreen slideshow: slide must fit inside the stage without clipping.
  await id('presentation-start-slideshow').click()
  await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(true)
  await expect.poll(async () => {
    const [stageBox, slideBox] = await Promise.all([stage.boundingBox(), slideHost.boundingBox()])
    if (!stageBox || !slideBox) return false
    return slideBox.width <= stageBox.width && slideBox.height <= stageBox.height
  }).toBe(true)

  const presentingBox = await slideHost.boundingBox()
  const presentingStageBox = await stage.boundingBox()
  expect(presentingBox).not.toBeNull()
  expect(presentingStageBox).not.toBeNull()
  expect(presentingBox!.width).toBeLessThanOrEqual(presentingStageBox!.width)
  expect(presentingBox!.height).toBeLessThanOrEqual(presentingStageBox!.height)

  // Exit fullscreen slideshow: editor zoom (200%) and scaled dimensions must be restored.
  await page.keyboard.press('Escape')
  await expect(id('presentation-start-slideshow')).toBeVisible()
  await expect(id('presentation-zoom-value')).toHaveText('200%')
  await expect.poll(async () => {
    const restoredBox = await slideHost.boundingBox()
    return restoredBox ? Math.abs(restoredBox.width - zoomedEditorBox!.width) <= 2 : false
  }).toBe(true)
})

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

test('owns document zoom, uses non-passive wheel, and isolates edit modal keys and slide target', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const initialBytes = await makeSlideshow(2)
  const appliedEdits: Array<{ slideIndex: number; title: string; body: string }> = []

  await page.exposeFunction('mockEditPresentation', async (rawBytes: number[]) => {
    const buf = Uint8Array.from(rawBytes)
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    const metaLen = view.getUint32(4, true)
    const meta = JSON.parse(new TextDecoder().decode(buf.slice(8, 8 + metaLen))) as {
      operation: { type: string; slideIndex?: number; title?: string; body?: string }
    }
    const payload = buf.slice(8 + metaLen)
    const zip = await JSZip.loadAsync(payload)
    const slideFiles = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    const slideCount = slideFiles.length
    const op = meta.operation

    const encodeResponse = (responseMeta: Record<string, unknown>, nextPayload: Uint8Array = new Uint8Array(0)) => {
      const encodedMeta = new TextEncoder().encode(JSON.stringify(responseMeta))
      const out = new Uint8Array(8 + encodedMeta.length + nextPayload.length)
      out.set([87, 65, 69, 49])
      new DataView(out.buffer).setUint32(4, encodedMeta.length, true)
      out.set(encodedMeta, 8)
      out.set(nextPayload, 8 + encodedMeta.length)
      return Array.from(out)
    }

    if (op.type === 'inspect') {
      const slideIndex = op.slideIndex ?? 0
      const xml = (await zip.file(`ppt/slides/slide${slideIndex + 1}.xml`)?.async('string')) ?? ''
      const match = xml.match(/<a:t>([\s\S]*?)<\/a:t>/)
      const body = match ? match[1] : ''
      return encodeResponse({
        slideCount,
        currentSlideIndex: slideIndex,
        slide: { title: `Slide ${slideIndex + 1} title`, body },
        converter: 'powerpoint',
        normalizedWmfCount: 0,
        hasData: false,
      })
    }

    if (op.type === 'updateText') {
      const slideIndex = op.slideIndex ?? 0
      const title = op.title ?? ''
      const body = op.body ?? ''
      appliedEdits.push({ slideIndex, title, body })
      const slidePath = `ppt/slides/slide${slideIndex + 1}.xml`
      const xml = (await zip.file(slidePath)?.async('string')) ?? ''
      const combined = [title, body].filter(Boolean).join(' — ')
      const updatedXml = xml.replace(/<a:t>[\s\S]*?<\/a:t>/, `<a:t>${escapeXml(combined)}</a:t>`)
      zip.file(slidePath, updatedXml)
      const nextBytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
      return encodeResponse(
        {
          slideCount,
          currentSlideIndex: slideIndex,
          converter: 'powerpoint',
          normalizedWmfCount: 0,
          hasData: true,
        },
        nextBytes,
      )
    }

    throw new Error(`Unsupported mock presentation operation: ${op.type}`)
  })

  await page.addInitScript((bytes) => {
    const path = '/mock/zoom-modal-two-slides.pptx'
    const grantId = 'test-slides-zoom'
    const invoke = async (command: string, args?: unknown) => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock', grantId: 'test-home' }
      if (command === 'files_session_load') {
        return { mainDirectory: null, currentDirectory: null, recentDirectories: [], openFiles: [{ path, grantId }], activeFile: path }
      }
      if (command === 'files_stat') return { exists: true, size: bytes.length, modifiedAt: 1, createdAt: 1, extension: 'pptx' }
      if (command === 'documents_prepare_presentation') {
        const meta = new TextEncoder().encode(JSON.stringify({ convertedFromLegacy: false, converter: null, normalizedWmfCount: 0 }))
        const out = new Uint8Array(8 + meta.length + bytes.length)
        out.set([87, 65, 69, 49])
        new DataView(out.buffer).setUint32(4, meta.length, true)
        out.set(meta, 8)
        out.set(bytes, 8 + meta.length)
        return out
      }
      if (command === 'documents_edit_presentation') {
        const raw = args instanceof Uint8Array
          ? Array.from(args)
          : ArrayBuffer.isView(args)
            ? Array.from(new Uint8Array(args.buffer, args.byteOffset, args.byteLength))
            : args instanceof ArrayBuffer
              ? Array.from(new Uint8Array(args))
              : []
        const editFn = Reflect.get(window, 'mockEditPresentation') as (payload: number[]) => Promise<number[]>
        return Uint8Array.from(await editFn(raw))
      }
      if (command === 'documents_read_file') return Uint8Array.from(bytes)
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
  }, initialBytes)

  await page.goto('/')
  const id = (name: string) => page.getByTestId(name)
  await expect(id('presentation-thumbnail-2')).toBeVisible({ timeout: 30_000 })

  // 1. Root owns document zoom
  await expect(id('presentation-viewer')).toHaveAttribute('data-manages-document-zoom', 'true')

  // 2. Edit modal isolates keyboard navigation/F5 and locks Apply to Slide 1
  await expect(id('presentation-page-input')).toHaveValue('1')
  await id('presentation-edit-slide').click()
  await expect(id('presentation-text-dialog')).toBeVisible()

  // Focus the modal footer button (non-editable target inside the dialog)
  const submitButton = id('presentation-edit-dialog-submit')
  await submitButton.focus()
  await expect(submitButton).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('PageDown')
  await page.keyboard.press('End')
  await page.keyboard.press('Home')
  await page.keyboard.press('F5')

  await expect(id('presentation-page-input')).toHaveValue('1')
  await expect(id('presentation-start-slideshow')).toBeVisible()
  await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(false)

  await id('presentation-slide-title-input').fill('Updated Slide 1')
  await id('presentation-slide-body-input').fill('Locked slide body')
  await submitButton.click()

  await expect(id('presentation-text-dialog')).toHaveCount(0)
  expect(appliedEdits).toHaveLength(1)
  expect(appliedEdits[0]).toEqual({
    slideIndex: 0,
    title: 'Updated Slide 1',
    body: 'Locked slide body',
  })
  await expect(id('presentation-page-input')).toHaveValue('1')
  await expect(id('presentation-slide-host')).toContainText('Updated Slide 1 — Locked slide body')

  // Verify Slide 2 was not overwritten
  await id('presentation-next-slide').click()
  await expect(id('presentation-page-input')).toHaveValue('2')
  await expect(id('presentation-slide-host')).toContainText('Second page body')

  // Verify Escape still closes the edit dialog
  await id('presentation-edit-slide').click()
  await expect(id('presentation-text-dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(id('presentation-text-dialog')).toHaveCount(0)

  // 3. Ctrl+Wheel and Ctrl+= / Cmd+= zoom only PPTX stage without DocumentZoom interference
  const documentZoomRoot = page.locator('[data-document-zoom]')
  await expect(documentZoomRoot).toHaveAttribute('data-document-zoom', '1')
  await expect(id('presentation-zoom-value')).toHaveText('100%')
  expect(await page.evaluate(() => window.localStorage.getItem('officeagentic-document-zoom'))).toBeNull()

  const wheelPrevented = await id('presentation-stage').evaluate((stage) => {
    const event = new WheelEvent('wheel', {
      deltaY: -120,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    stage.dispatchEvent(event)
    return event.defaultPrevented
  })
  expect(wheelPrevented).toBe(true)
  await expect(id('presentation-zoom-value')).toHaveText('125%')
  await expect(documentZoomRoot).toHaveAttribute('data-document-zoom', '1')
  expect(await page.evaluate(() => window.localStorage.getItem('officeagentic-document-zoom'))).toBeNull()

  const metaWheelPrevented = await id('presentation-stage').evaluate((stage) => {
    const event = new WheelEvent('wheel', {
      deltaY: 120,
      metaKey: true,
      bubbles: true,
      cancelable: true,
    })
    stage.dispatchEvent(event)
    return event.defaultPrevented
  })
  expect(metaWheelPrevented).toBe(true)
  await expect(id('presentation-zoom-value')).toHaveText('100%')
  await expect(documentZoomRoot).toHaveAttribute('data-document-zoom', '1')

  await id('presentation-stage').click()
  await page.keyboard.press('Control+=')
  await expect(id('presentation-zoom-value')).toHaveText('125%')
  await expect(documentZoomRoot).toHaveAttribute('data-document-zoom', '1')
  expect(await page.evaluate(() => window.localStorage.getItem('officeagentic-document-zoom'))).toBeNull()

  await page.evaluate(() => {
    const stage = document.querySelector('[data-testid="presentation-stage"]')
    const isMac = /mac/i.test(navigator.platform)
    stage?.dispatchEvent(new KeyboardEvent('keydown', {
      key: '=',
      code: 'Equal',
      ctrlKey: !isMac,
      metaKey: isMac,
      bubbles: true,
      cancelable: true,
    }))
  })
  await expect(id('presentation-zoom-value')).toHaveText('150%')
  await expect(documentZoomRoot).toHaveAttribute('data-document-zoom', '1')
  expect(await page.evaluate(() => window.localStorage.getItem('officeagentic-document-zoom'))).toBeNull()

  // 4. Ctrl+= and Ctrl+Wheel during fullscreen presentation are no-ops
  await id('presentation-start-slideshow').click()
  await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(true)
  await page.keyboard.press('Control+=')
  await id('presentation-stage').evaluate((stage) => {
    stage.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true }))
  })
  await page.keyboard.press('Escape')
  await expect(id('presentation-start-slideshow')).toBeVisible()
  await expect(id('presentation-zoom-value')).toHaveText('150%')
  await expect(documentZoomRoot).toHaveAttribute('data-document-zoom', '1')
})

test('undo and redo restore deleted slides with Ctrl+Z and Ctrl+Y and clear dirty state', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const twoSlideBytes = await makeSlideshow(2)
  const oneSlideBytes = await makeSlideshow(1)
  let prepareCalls = 0

  await page.exposeFunction('mockDeleteSlide', async (rawBytes: number[]) => {
    const buf = Uint8Array.from(rawBytes)
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    const metaLen = view.getUint32(4, true)
    const meta = JSON.parse(new TextDecoder().decode(buf.slice(8, 8 + metaLen))) as {
      operation: { type: string; slideIndex?: number }
    }
    if (meta.operation.type !== 'delete') {
      throw new Error(`Unexpected mock operation: ${meta.operation.type}`)
    }
    const payload = Uint8Array.from(oneSlideBytes)
    const encodedMeta = new TextEncoder().encode(JSON.stringify({
      slideCount: 1,
      currentSlideIndex: 0,
      converter: 'powerpoint',
      normalizedWmfCount: 0,
      hasData: true,
    }))
    const out = new Uint8Array(8 + encodedMeta.length + payload.length)
    out.set([87, 65, 69, 49])
    new DataView(out.buffer).setUint32(4, encodedMeta.length, true)
    out.set(encodedMeta, 8)
    out.set(payload, 8 + encodedMeta.length)
    return Array.from(out)
  })

  await page.exposeFunction('recordUndoPrepareCall', () => {
    prepareCalls += 1
  })

  await page.addInitScript((bytes) => {
    const path = '/mock/undo-delete-slides.pptx'
    const grantId = 'test-undo-slides'
    const invoke = async (command: string, args?: unknown) => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock', grantId: 'test-home' }
      if (command === 'files_session_load') {
        return { mainDirectory: null, currentDirectory: null, recentDirectories: [], openFiles: [{ path, grantId }], activeFile: path }
      }
      if (command === 'files_stat') return { exists: true, size: bytes.length, modifiedAt: 1, createdAt: 1, extension: 'pptx' }
      if (command === 'documents_prepare_presentation') {
        const record = Reflect.get(window, 'recordUndoPrepareCall') as () => Promise<void>
        await record()
        const meta = new TextEncoder().encode(JSON.stringify({ convertedFromLegacy: false, converter: null, normalizedWmfCount: 0 }))
        const out = new Uint8Array(8 + meta.length + bytes.length)
        out.set([87, 65, 69, 49])
        new DataView(out.buffer).setUint32(4, meta.length, true)
        out.set(meta, 8)
        out.set(bytes, 8 + meta.length)
        return out
      }
      if (command === 'documents_edit_presentation') {
        const raw = args instanceof Uint8Array
          ? Array.from(args)
          : ArrayBuffer.isView(args)
            ? Array.from(new Uint8Array(args.buffer, args.byteOffset, args.byteLength))
            : args instanceof ArrayBuffer
              ? Array.from(new Uint8Array(args))
              : []
        const editFn = Reflect.get(window, 'mockDeleteSlide') as (payload: number[]) => Promise<number[]>
        return Uint8Array.from(await editFn(raw))
      }
      if (command === 'documents_read_file') return Uint8Array.from(bytes)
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
  }, twoSlideBytes)

  await page.goto('/')
  const id = (name: string) => page.getByTestId(name)
  await expect(id('presentation-thumbnail-2')).toBeVisible({ timeout: 30_000 })
  const prepareCallsAfterLoad = prepareCalls
  expect(prepareCallsAfterLoad).toBeGreaterThanOrEqual(1)

  const dirtyDot = page.locator('[role="tablist"] span.rounded-full.h-2.w-2')
  await expect(dirtyDot).toHaveCount(0)

  // Delete slide 2 -> only 1 slide remains and tab shows dirty indicator
  await id('presentation-next-slide').click()
  await expect(id('presentation-page-input')).toHaveValue('2')
  await id('presentation-delete-slide').click()
  await expect(id('presentation-thumbnail-2')).toHaveCount(0)
  await expect(id('presentation-page-input')).toHaveValue('1')
  await expect(dirtyDot).toHaveCount(1)

  // Ctrl+Z restores slide 2 from in-memory snapshot without calling preparePresentation, and clears dirty indicator
  await page.keyboard.press('Control+z')
  await expect(id('presentation-thumbnail-2')).toBeVisible({ timeout: 15_000 })
  await expect(id('presentation-page-input')).toHaveValue('2')
  await expect(id('presentation-slide-host')).toContainText('Second page body')
  await expect(dirtyDot).toHaveCount(0)
  expect(prepareCalls).toBe(prepareCallsAfterLoad)

  if (process.env.WAE_PRESENTATION_UNDO_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_PRESENTATION_UNDO_SCREENSHOT })
  }

  // Ctrl+Y reapplies slide deletion and marks dirty again
  await page.keyboard.press('Control+y')
  await expect(id('presentation-thumbnail-2')).toHaveCount(0)
  await expect(id('presentation-page-input')).toHaveValue('1')
  await expect(dirtyDot).toHaveCount(1)
  expect(prepareCalls).toBe(prepareCallsAfterLoad)
})

test('clicking Retry on presentation load error invalidates stale preparedFileCache', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const validBytes = await makeSlideshow(2)
  let prepareCalls = 0
  let serveCorruptBuffer = true

  await page.exposeFunction('mockRetryPrepare', async () => {
    prepareCalls += 1
    // Initially returns a non-empty corrupt buffer (cached in preparedFileCache);
    // after Retry flips the flag, returns valid PPTX bytes even though files_stat never changes.
    const payload = serveCorruptBuffer ? Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]) : Uint8Array.from(validBytes)
    const meta = new TextEncoder().encode(JSON.stringify({
      convertedFromLegacy: true,
      converter: 'libreoffice',
      normalizedWmfCount: 0,
    }))
    const out = new Uint8Array(8 + meta.length + payload.length)
    out.set([87, 65, 69, 49])
    new DataView(out.buffer).setUint32(4, meta.length, true)
    out.set(meta, 8)
    out.set(payload, 8 + meta.length)
    return Array.from(out)
  })

  await page.addInitScript(() => {
    const path = '/mock/flaky-legacy.ppt'
    const grantId = 'test-flaky-ppt'

    const origConsoleError = console.error.bind(console)
    console.error = (...args: unknown[]) => {
      const rendered = args.map((a) => String(a)).join(' ')
      if (rendered.includes('[PresentationViewer] Unable to open presentation:')) {
        return
      }
      origConsoleError(...args)
    }

    const invoke = async (command: string) => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock', grantId: 'test-home' }
      if (command === 'files_session_load') {
        return { mainDirectory: null, currentDirectory: null, recentDirectories: [], openFiles: [{ path, grantId }], activeFile: path }
      }
      if (command === 'files_stat') {
        return { exists: true, size: 512, modifiedAt: 1700000000000, createdAt: 1700000000000, extension: 'ppt' }
      }
      if (command === 'documents_prepare_presentation') {
        const prepareFn = Reflect.get(window, 'mockRetryPrepare') as () => Promise<number[]>
        return Uint8Array.from(await prepareFn())
      }
      if (command === 'process_probe_dependencies') return {}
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
  const retryButton = page.getByRole('button', { name: /try again|retry|重试/i })
  await expect(retryButton).toBeVisible({ timeout: 30_000 })
  const callsBeforeRetry = prepareCalls
  expect(callsBeforeRetry).toBeGreaterThanOrEqual(1)

  serveCorruptBuffer = false
  await retryButton.click()
  await expect(id('presentation-thumbnail-2')).toBeVisible({ timeout: 30_000 })
  await expect(id('presentation-slide-host')).toContainText('Animated first body')
  expect(prepareCalls).toBe(callsBeforeRetry + 1)
})
