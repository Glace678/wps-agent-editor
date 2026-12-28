import path from 'node:path'
import JSZip from 'jszip'
import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

interface MockDocxStore {
  bytes: Uint8Array
  modifiedAt: number
  saveCount: number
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
    const callbacks = new Map<number, (payload: unknown) => void>()
    const eventListeners = new Map<string, Array<{ id: number; handlerId: number }>>()
    let callbackId = 0
    let listenerSeq = 0
    const docPath = '/mock/review-contract.docx'

    const emitEvent = (eventName: string, payload: unknown = null) => {
      const entries = eventListeners.get(eventName) ?? []
      for (const entry of entries) {
        const cb = callbacks.get(entry.handlerId)
        cb?.({ event: eventName, id: entry.id, payload })
      }
    }

    const clipboardState = { text: '' }
    Object.assign(window, {
      __WAE_MOCK_CLIPBOARD__: clipboardState,
      __waeEmitMenuEvent: (action: string) => emitEvent(`menu:${action}`, null),
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: async () => clipboardState.text,
        writeText: async (value: string) => {
          clipboardState.text = String(value)
        },
      },
    })

    const invoke = async (command: string, args?: unknown): Promise<unknown> => {
      const record = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined
      if (command === 'plugin:event|listen') {
        const eventName = typeof record?.event === 'string' ? record.event : ''
        const handlerId = typeof record?.handler === 'number' ? record.handler : -1
        const id = ++listenerSeq
        const list = eventListeners.get(eventName) ?? []
        list.push({ id, handlerId })
        eventListeners.set(eventName, list)
        return id
      }
      if (command === 'plugin:event|unlisten') {
        const eventName = typeof record?.event === 'string' ? record.event : ''
        const id = typeof record?.eventId === 'number' ? record.eventId : -1
        const list = eventListeners.get(eventName)
        if (list) {
          eventListeners.set(eventName, list.filter((entry) => entry.id !== id))
        }
        return null
      }
      if (command === 'app_menu_perform') {
        const action = typeof record?.action === 'string' ? record.action : ''
        if (action) emitEvent(`menu:${action}`, null)
        return { success: true }
      }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: docPath, grantId: 'review-grant' }],
          activeFile: docPath,
        }
      }
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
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

      if (command === 'documents_save_binary') {
        const uint8 = args instanceof Uint8Array
          ? args
          : args instanceof ArrayBuffer
            ? new Uint8Array(args)
            : Array.isArray(args)
              ? Uint8Array.from(args)
              : new Uint8Array(0)
        await bridge.__waeMockSaveDocx(Array.from(uint8))
        return null
      }

      return { success: true }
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
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  })

  return store
}

async function waitForWordReady(page: Page): Promise<void> {
  await page.locator('.word-editor-panel').waitFor({ state: 'visible' })
  await page.locator('.superdoc-toolbar').waitFor({ state: 'visible' })
  await page.locator('.superdoc-page').first().waitFor({ state: 'visible' })
  // Wait for toolbar controls to mount and settle
  await page.locator('[data-item="btn-documentMode"], .sd-toolbar-item--doc-mode').first().waitFor({ state: 'visible' })
  await page.waitForTimeout(600)
}

async function clickFirstWordParagraph(page: Page): Promise<void> {
  const firstLine = page.locator('.superdoc-line').first()
  await firstLine.waitFor({ state: 'visible' })
  const box = await firstLine.boundingBox()
  expect(box).not.toBeNull()
  await page.mouse.click(box!.x + Math.min(40, box!.width / 2), box!.y + box!.height / 2)
  await page.locator('.presentation-editor__selection-caret').first().waitFor({ state: 'visible', timeout: 10_000 })
  await page.waitForTimeout(100)
}

async function selectFirstWordText(page: Page): Promise<void> {
  const firstLine = page.locator('.superdoc-line').first()
  await firstLine.waitFor({ state: 'visible' })
  const box = await firstLine.boundingBox()
  expect(box).not.toBeNull()
  await page.mouse.click(box!.x + Math.min(28, box!.width / 3), box!.y + box!.height / 2)
  await page.locator('.presentation-editor__selection-caret').first().waitFor({ state: 'visible', timeout: 10_000 })
  await page.mouse.dblclick(box!.x + Math.min(28, box!.width / 3), box!.y + box!.height / 2)
  await page.waitForTimeout(200)
}

async function expectDirtyDot(page: Page, expectedDirty: boolean): Promise<void> {
  const dirtyDot = page.locator('[aria-label="Document tabs"] [role="tab"][aria-selected="true"] button span.rounded-full')
  if (expectedDirty) {
    await expect(dirtyDot).toBeVisible()
  } else {
    await expect(dirtyDot).toHaveCount(0)
  }
}

test('Word documentMode switches to Suggesting, records <w:ins>, saves, and survives reopen', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))

  const initialDocx = await createMinimalPagedDocx(2)
  const store = await installWordSaveRoundTripMock(page, initialDocx)

  await page.goto('/')
  await waitForWordReady(page)

  await expect(page.locator('.word-editor-panel')).toHaveAttribute('data-word-document-mode', 'editing')

  // Open documentMode switcher dropdown from the toolbar and select Suggesting mode
  const modeButton = page.locator('.superdoc-toolbar .sd-toolbar-item--doc-mode').first()
  await modeButton.click()

  const modeOptions = page.locator('[data-item="btn-documentMode-option"]')
  await expect(modeOptions).toHaveCount(3)
  // Second option is always Suggesting (Editing, Suggesting, Viewing)
  await modeOptions.nth(1).click()

  await expect(page.locator('.word-editor-panel')).toHaveAttribute('data-word-document-mode', 'suggesting')
  await expect(modeOptions).toHaveCount(0)

  // Focus document and type tracked insertion text
  await clickFirstWordParagraph(page)
  const insertedText = 'TRACKED_REV_42 '
  await page.keyboard.type(insertedText, { delay: 20 })

  // Verify dirty dot appears
  await expectDirtyDot(page, true)

  const screenshotDir = process.env.WAE_SCREENSHOT_DIR
  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, 'word-suggesting-mode.png') })
  }

  // Save via Ctrl+S
  await page.keyboard.press('Control+s')
  await expect.poll(() => store.saveCount).toBe(1)
  await expectDirtyDot(page, false)

  // Verify exported DOCX word/document.xml contains <w:ins> with our typed text
  const savedZip = await JSZip.loadAsync(store.bytes)
  const documentXml = await savedZip.file('word/document.xml')?.async('string')
  expect(documentXml).toBeTruthy()
  expect(documentXml).toMatch(/<w:ins\b[\s\S]*?TRACKED_REV_42[\s\S]*?<\/w:ins>/)

  // Reopen the saved document and verify the tracked insertion persists
  await page.reload()
  await waitForWordReady(page)
  await expect(page.locator('.superdoc-page').first()).toContainText('TRACKED_REV_42')
  expect(errors).toEqual([])
})

test('Word comment toolbar entry creates comment, marks dirty, persists word/comments.xml, and survives reopen', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))

  const initialDocx = await createMinimalPagedDocx(2)
  const store = await installWordSaveRoundTripMock(page, initialDocx)

  await page.goto('/')
  await waitForWordReady(page)

  // Select text in the first paragraph and click the Add Comment toolbar button
  await selectFirstWordText(page)
  const addCommentBtn = page.locator('.superdoc-toolbar [data-item="btn-addComment"]').first()
  await expect(addCommentBtn).toBeVisible()
  await addCommentBtn.click()

  // Wait for SuperDoc comments sidebar or compact popover composer to appear
  const commentSidebar = page.locator('.superdoc__right-sidebar, .superdoc__compact-comment-popover').first()
  await expect(commentSidebar).toBeVisible()

  const commentInput = commentSidebar.locator('.ProseMirror, textarea, [contenteditable="true"]').first()
  await expect(commentInput).toBeVisible()
  await commentInput.click()
  const commentBody = 'Please verify clause 4 before signing.'
  await page.keyboard.type(commentBody, { delay: 15 })

  const screenshotDir = process.env.WAE_SCREENSHOT_DIR
  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, 'word-comments-sidebar.png') })
  }

  // Submit the pending comment
  const submitBtn = commentSidebar.locator('button[data-test="comment-submit"], button.primary, button[type="submit"], button').filter({
    hasText: /Comment|Post|Submit|Add|Save|评论|批注|发布|提交|保存/i,
  }).first()
  if (await submitBtn.count()) {
    await submitBtn.click()
  } else {
    // Fallback: SuperDoc comment composer supports Cmd/Ctrl+Enter
    await page.keyboard.press('Control+Enter')
  }

  // Verify the comment is recorded in SuperDoc's commentsStore and dirty dot is shown
  await expect.poll(async () => {
    return page.evaluate(() => {
      const superdocEl = document.querySelector('.superdoc') as (HTMLElement & {
        __vueParentComponent?: { proxy?: { $superdoc?: { commentsStore?: { commentsList?: Array<{ commentText?: string }> } } } }
      }) | null
      const list = superdocEl?.__vueParentComponent?.proxy?.$superdoc?.commentsStore?.commentsList ?? []
      return list.map((c) => c.commentText ?? '').join('\n')
    })
  }).toContain(commentBody)
  await expectDirtyDot(page, true)

  // Save via Ctrl+S
  await page.keyboard.press('Control+s')
  await expect.poll(() => store.saveCount).toBe(1)
  await expectDirtyDot(page, false)

  // Verify exported DOCX word/comments.xml contains the new comment
  const savedZip = await JSZip.loadAsync(store.bytes)
  const commentsXml = await savedZip.file('word/comments.xml')?.async('string')
  expect(commentsXml).toBeTruthy()
  expect(commentsXml).toContain(commentBody)

  // Reopen the saved document and verify the comment persists in SuperDoc
  await page.reload()
  await waitForWordReady(page)
  await expect.poll(async () => {
    return page.evaluate(() => {
      const superdocEl = document.querySelector('.superdoc') as (HTMLElement & {
        __vueParentComponent?: { proxy?: { $superdoc?: { commentsStore?: { commentsList?: Array<{ commentText?: string }> } } } }
      }) | null
      const list = superdocEl?.__vueParentComponent?.proxy?.$superdoc?.commentsStore?.commentsList ?? []
      return list.map((c) => c.commentText ?? '').join('\n')
    })
  }).toContain(commentBody)
  expect(errors).toEqual([])
})

test('Word Viewing mode blocks mutating shortcuts and Edit menu writes while preserving read-only actions and external inputs', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(120_000))
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))

  const initialDocx = await createMinimalPagedDocx(2)
  const store = await installWordSaveRoundTripMock(page, initialDocx)

  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await waitForWordReady(page)

  // Seed an undoable edit in Editing mode and save so dirty dot starts clean,
  // while ProseMirror history has an entry that Ctrl+Z / Edit -> Undo could otherwise revert.
  await clickFirstWordParagraph(page)
  const baselineMarker = 'VIEWING_BASELINE_OK '
  await page.keyboard.type(baselineMarker, { delay: 12 })
  await expectDirtyDot(page, true)
  await page.keyboard.press('Control+s')
  await expect.poll(() => store.saveCount).toBe(1)
  await expectDirtyDot(page, false)

  // Switch documentMode to Viewing (3rd option: Editing, Suggesting, Viewing).
  const switchDocumentMode = async (optionIndex: 0 | 1 | 2, expected: 'editing' | 'suggesting' | 'viewing') => {
    const modeButton = page.locator('.superdoc-toolbar .sd-toolbar-item--doc-mode').first()
    await modeButton.click()
    const modeOptions = page.locator('[data-item="btn-documentMode-option"]')
    await expect(modeOptions).toHaveCount(3)
    await modeOptions.nth(optionIndex).click()
    await expect(page.locator('.word-editor-panel')).toHaveAttribute('data-word-document-mode', expected)
    await expect(modeOptions).toHaveCount(0)
  }

  await switchDocumentMode(2, 'viewing')

  // Capture baseline DOM text/HTML before attempting mutations in Viewing mode.
  const readWordDom = () => page.evaluate(() => {
    const pm = document.querySelector('.ProseMirror')
    return {
      text: pm?.textContent ?? '',
      html: (pm?.innerHTML ?? '').replace(/\s+style=""/g, ''),
    }
  })
  const baselineDom = await readWordDom()
  expect(baselineDom.text).toContain(baselineMarker.trim())

  // 1. Open top Edit menu: Undo, Redo, Cut, Paste must be disabled; Copy & Select All enabled.
  await page.getByTestId('app-menu-edit').click()
  await expect(page.getByTestId('app-menu-action-undo')).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('app-menu-action-redo')).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('app-menu-action-cut')).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('app-menu-action-paste')).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('app-menu-action-copy')).not.toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('app-menu-action-select-all')).not.toHaveAttribute('aria-disabled', 'true')

  const viewingScreenshotPath = process.env.WAE_VIEWING_MENU_SCREENSHOT_PATH
  if (viewingScreenshotPath) {
    await page.screenshot({ path: viewingScreenshotPath })
  }

  // Click Edit -> Select All (read-only action) and verify selection works.
  await page.getByTestId('app-menu-action-select-all').click()
  await expect.poll(() => page.evaluate(() => (window.getSelection()?.toString() ?? '').length)).toBeGreaterThan(10)

  // Verify Edit -> Copy works in Viewing mode.
  await page.evaluate(() => {
    const win = window as unknown as { __WAE_MOCK_CLIPBOARD__?: { text: string } }
    if (win.__WAE_MOCK_CLIPBOARD__) win.__WAE_MOCK_CLIPBOARD__.text = ''
  })
  await page.getByTestId('app-menu-edit').click()
  await page.getByTestId('app-menu-action-copy').click()
  await page.waitForTimeout(120)

  // 2. Attempt mutating keyboard shortcuts in Viewing mode.
  await page.evaluate(() => {
    const win = window as unknown as { __WAE_MOCK_CLIPBOARD__?: { text: string } }
    if (win.__WAE_MOCK_CLIPBOARD__) win.__WAE_MOCK_CLIPBOARD__.text = 'PASTED_IN_VIEWING'
  })
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Control+b')
  await page.keyboard.press('Control+Shift+X')
  await page.keyboard.press('Control+z')
  await page.keyboard.press('Control+y')
  await page.keyboard.press('Control+Shift+Z')
  await page.keyboard.press('Control+Shift+V')
  await page.keyboard.press('Control+k')
  await page.keyboard.press('Control+h')
  await page.waitForTimeout(250)

  // 3. Dispatch direct menu:* IPC events (bypassing UI disabled state) — must still be blocked.
  await page.evaluate(() => {
    const win = window as unknown as { __waeEmitMenuEvent?: (action: string) => void }
    win.__waeEmitMenuEvent?.('cut')
    win.__waeEmitMenuEvent?.('paste')
    win.__waeEmitMenuEvent?.('undo')
    win.__waeEmitMenuEvent?.('redo')
  })
  await page.waitForTimeout(250)

  // Verify DOM unchanged, dirty dot stays hidden, and Ctrl+S export contains no mutations.
  const afterViewingDom = await readWordDom()
  expect(afterViewingDom.text).toBe(baselineDom.text)
  expect(afterViewingDom.html).toBe(baselineDom.html)
  await expectDirtyDot(page, false)

  await page.keyboard.press('Control+s')
  await expect.poll(() => store.saveCount).toBe(2)
  const savedViewingZip = await JSZip.loadAsync(store.bytes)
  const viewingXml = await savedViewingZip.file('word/document.xml')?.async('string')
  expect(viewingXml).toBeTruthy()
  expect(viewingXml).not.toContain('PASTED_IN_VIEWING')
  expect(viewingXml).not.toMatch(/<w:b(?:\s|\/|>)/)
  expect(viewingXml).not.toMatch(/<w:strike(?:\s|\/|>)/)
  expect(viewingXml).toContain(baselineMarker.trim())

  // 4. Verify read-only zoom shortcuts (Ctrl+=, Ctrl+-, Ctrl+0) and Find (Ctrl+F) still work.
  const zoomLabel = page.locator('[data-testid="word-zoom-percent"], .word-status-bar').first()
  const readZoomText = async () => (await zoomLabel.textContent()) ?? ''
  const initialZoom = await readZoomText()
  await page.keyboard.press('Control+=')
  await expect.poll(readZoomText).not.toBe(initialZoom)
  await page.keyboard.press('Control+-')
  await page.keyboard.press('Control+0')
  await expect.poll(readZoomText).toBe(initialZoom)

  await page.keyboard.press('Control+f')
  await expect(page.locator('.sd-find-replace')).toBeVisible({ timeout: 10_000 })
  await page.keyboard.press('Escape')

  // 5. Verify external editable input (e.g. Agent Chat) keeps Edit menu write items enabled.
  await page.evaluate(() => {
    const panel = document.createElement('div')
    panel.setAttribute('data-panel', 'agent-assistant')
    panel.style.position = 'fixed'
    panel.style.right = '16px'
    panel.style.bottom = '16px'
    panel.style.zIndex = '50'
    const input = document.createElement('input')
    input.id = 'test-viewing-external-input'
    panel.appendChild(input)
    document.body.appendChild(panel)
  })
  await page.locator('#test-viewing-external-input').click()
  await page.keyboard.type('hello', { delay: 10 })
  await page.getByTestId('app-menu-edit').click()
  await expect(page.getByTestId('app-menu-action-paste')).not.toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('app-menu-action-undo')).not.toHaveAttribute('aria-disabled', 'true')
  await page.getByTestId('app-menu-action-paste').click()
  await expect(page.locator('#test-viewing-external-input')).toHaveValue(/PASTED_IN_VIEWING/)
  expect((await readWordDom()).text).toBe(baselineDom.text)
  // Keep external input connected, click back onto the non-focusable Viewing canvas,
  // and verify Edit menu disables Undo/Redo/Cut/Paste again (audit_A #373 regression).
  const viewingCanvas = page.locator('.word-document-layout .superdoc-page').first()
  await viewingCanvas.click()
  await page.getByTestId('app-menu-edit').click()
  await expect(page.getByTestId('app-menu-action-undo')).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('app-menu-action-redo')).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('app-menu-action-cut')).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('app-menu-action-paste')).toHaveAttribute('aria-disabled', 'true')
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    document.getElementById('test-viewing-external-input')?.parentElement?.remove()
  })

  // 6. Switch back to Editing mode: Edit menu re-enables and mutating commands work again.
  await switchDocumentMode(0, 'editing')
  await page.getByTestId('app-menu-edit').click()
  await expect(page.getByTestId('app-menu-action-undo')).not.toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('app-menu-action-redo')).not.toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('app-menu-action-cut')).not.toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('app-menu-action-paste')).not.toHaveAttribute('aria-disabled', 'true')
  await page.keyboard.press('Escape')

  await clickFirstWordParagraph(page)
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Control+b')
  await expectDirtyDot(page, true)
  await page.keyboard.press('Control+s')
  await expect.poll(() => store.saveCount).toBe(3)
  const savedEditingZip = await JSZip.loadAsync(store.bytes)
  const editingXml = await savedEditingZip.file('word/document.xml')?.async('string')
  expect(editingXml).toMatch(/<w:b(?:\s|\/|>)/)

  expect(errors).toEqual([])
})

async function createTablePropertyRevisionsDocx(): Promise<Uint8Array> {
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
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:r><w:t>Contract table revision review intro</w:t></w:r></w:p>
        <w:tbl>
          <w:tblPr>
            <w:tblW w:w="9000" w:type="dxa"/>
            <w:tblPrChange w:id="501" w:author="Reviewer A" w:date="2026-01-10T09:00:00Z">
              <w:tblPr><w:tblW w:w="8200" w:type="dxa"/></w:tblPr>
            </w:tblPrChange>
          </w:tblPr>
          <w:tblGrid>
            <w:gridCol w:w="4500"/>
            <w:gridCol w:w="4500"/>
            <w:tblGridChange w:id="502">
              <w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4200"/></w:tblGrid>
            </w:tblGridChange>
          </w:tblGrid>
          <w:tr>
            <w:trPr>
              <w:trHeight w:val="420" w:hRule="atLeast"/>
              <w:ins w:id="510" w:author="Reviewer B" w:date="2026-01-10T09:05:00Z"/>
              <w:trPrChange w:id="503" w:author="Reviewer A" w:date="2026-01-10T09:01:00Z">
                <w:trPr><w:trHeight w:val="360" w:hRule="atLeast"/></w:trPr>
              </w:trPrChange>
            </w:trPr>
            <w:tc>
              <w:tcPr>
                <w:tcW w:w="4500" w:type="dxa"/>
                <w:vMerge w:val="restart"/>
                <w:tcPrChange w:id="504" w:author="Reviewer A" w:date="2026-01-10T09:02:00Z">
                  <w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>
                </w:tcPrChange>
              </w:tcPr>
              <w:p><w:r><w:t>Clause Item A1</w:t></w:r></w:p>
            </w:tc>
            <w:tc>
              <w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr>
              <w:p><w:r><w:t>Amount B1</w:t></w:r></w:p>
            </w:tc>
          </w:tr>
          <w:tr>
            <w:tc>
              <w:tcPr><w:tcW w:w="4500" w:type="dxa"/><w:vMerge/></w:tcPr>
              <w:p/>
            </w:tc>
            <w:tc>
              <w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr>
              <w:p><w:r><w:t>Amount B2</w:t></w:r></w:p>
            </w:tc>
          </w:tr>
        </w:tbl>
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
          <w:sectPrChange w:id="505" w:author="Reviewer A" w:date="2026-01-10T09:03:00Z">
            <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
          </w:sectPrChange>
        </w:sectPr>
      </w:body>
    </w:document>`)
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

function expectTablePropertyRevisionsIntact(xml: string): void {
  expect(xml).toMatch(/<w:tblPrChange\b[^>]*w:id="501"[^>]*w:author="Reviewer A"[^>]*w:date="2026-01-10T09:00:00Z"[^>]*>[\s\S]*?<w:tblW\b[^>]*w:w="8200"[^>]*\/>[\s\S]*?<\/w:tblPrChange>/)
  expect(xml).toMatch(/<w:tblGridChange\b[^>]*w:id="502"[^>]*>[\s\S]*?<w:gridCol\b[^>]*w:w="4000"[^>]*\/>[\s\S]*?<w:gridCol\b[^>]*w:w="4200"[^>]*\/>[\s\S]*?<\/w:tblGridChange>/)
  expect(xml).toMatch(/<w:trPrChange\b[^>]*w:id="503"[^>]*w:author="Reviewer A"[^>]*w:date="2026-01-10T09:01:00Z"[^>]*>[\s\S]*?<w:trHeight\b[^>]*w:val="360"[^>]*\/>[\s\S]*?<\/w:trPrChange>/)
  expect(xml).toMatch(/<w:tcPrChange\b[^>]*w:id="504"[^>]*w:author="Reviewer A"[^>]*w:date="2026-01-10T09:02:00Z"[^>]*>[\s\S]*?<w:tcW\b[^>]*w:w="4000"[^>]*\/>[\s\S]*?<\/w:tcPrChange>/)
  expect(xml).toMatch(/<w:sectPrChange\b[^>]*w:id="505"[^>]*w:author="Reviewer A"[^>]*w:date="2026-01-10T09:03:00Z"[^>]*>/)
  expect(xml).toMatch(/<\/w:tblPrChange><\/w:tblPr>/)
  expect(xml).toMatch(/<w:gridCol\b[^>]*\/><w:tblGridChange\b[\s\S]*?<\/w:tblGridChange><\/w:tblGrid>/)
  const trPrMatch = xml.match(/<w:trPr>([\s\S]*?<\/w:trPrChange>)<\/w:trPr>/)
  expect(trPrMatch).not.toBeNull()
  const trPrInner = trPrMatch![1]
  expect(trPrInner.indexOf('<w:ins')).toBeGreaterThanOrEqual(0)
  expect(trPrInner.indexOf('<w:ins')).toBeLessThan(trPrInner.indexOf('<w:trPrChange'))
  expect(xml).toMatch(/<\/w:tcPrChange><\/w:tcPr>/)
  expect(xml.match(/<w:tcPrChange\b/g)?.length ?? 0).toBe(1)
}

test('Word preserves tblPrChange, tblGridChange, trPrChange, and tcPrChange across open, body edit, save, and reopen', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))

  const initialDocx = await createTablePropertyRevisionsDocx()
  const store = await installWordSaveRoundTripMock(page, initialDocx)

  await page.goto('/')
  await waitForWordReady(page)

  // Pass 1: Save immediately without editing
  await page.keyboard.press('Control+s')
  await expect.poll(() => store.saveCount).toBe(1)
  const firstZip = await JSZip.loadAsync(store.bytes)
  const firstXml = await firstZip.file('word/document.xml')?.async('string')
  expect(firstXml).toBeTruthy()
  expectTablePropertyRevisionsIntact(firstXml!)

  // Pass 2: Edit body paragraph text and save
  await clickFirstWordParagraph(page)
  const bodyEditMarker = 'BODY_EDIT_PRESERVES_TBL_REVS '
  await page.keyboard.type(bodyEditMarker, { delay: 15 })
  await expectDirtyDot(page, true)

  const screenshotPath = process.env.WAE_TABLE_REVISIONS_SCREENSHOT_PATH
  if (screenshotPath) {
    await page.screenshot({ path: screenshotPath })
  }

  await page.keyboard.press('Control+s')
  await expect.poll(() => store.saveCount).toBe(2)
  await expectDirtyDot(page, false)

  const secondZip = await JSZip.loadAsync(store.bytes)
  const secondXml = await secondZip.file('word/document.xml')?.async('string')
  expect(secondXml).toBeTruthy()
  expect(secondXml).toContain(bodyEditMarker.trim())
  expectTablePropertyRevisionsIntact(secondXml!)

  // Pass 3: Reopen saved document and save once more
  await page.reload()
  await waitForWordReady(page)
  await expect(page.locator('.superdoc-page').first()).toContainText(bodyEditMarker.trim())

  await page.keyboard.press('Control+s')
  await expect.poll(() => store.saveCount).toBe(3)
  const thirdZip = await JSZip.loadAsync(store.bytes)
  const thirdXml = await thirdZip.file('word/document.xml')?.async('string')
  expect(thirdXml).toBeTruthy()
  expectTablePropertyRevisionsIntact(thirdXml!)

  expect(errors).toEqual([])
})
