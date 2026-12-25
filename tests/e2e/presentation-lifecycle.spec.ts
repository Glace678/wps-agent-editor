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
