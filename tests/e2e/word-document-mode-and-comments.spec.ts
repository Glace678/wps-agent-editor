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
    let callbackId = 0
    const docPath = '/mock/review-contract.docx'

    const invoke = async (command: string, args?: unknown): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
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
