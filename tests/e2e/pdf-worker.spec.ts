import { expect, test, type Page } from './support/browser-acceptance'
import fs from 'node:fs'
import path from 'node:path'
import { selfValidateMockPayloads, validateMockResponses } from './support/mock-payloads'
import { e2eStepTimeout, e2eTestTimeout } from './support/timeouts'

function sourceUrl(relativePath: string): string {
  return `/@fs/${path.resolve(relativePath).replaceAll('\\', '/')}`
}

/** 构造一页带一行 Helvetica 正文的 PDF（MuPDF 可提取其结构化文字层）。 */
function buildTextPdfBase64(body: string, fontSize = 18, ruled = false): string {
  const rule = ruled ? `q 1 0 0 RG 0.5 w 35 ${340 - fontSize * 0.35} m 265 ${340 - fontSize * 0.35} l S Q\n` : ''
  const content = `BT /F1 ${fontSize} Tf 40 340 Td (${body.replace(/[()\\]/g, '\\$&')}) Tj ET\n${rule}`
  return buildContentPdfBase64(content)
}

function buildContentPdfBase64(content: string): string {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((objectBody, index) => {
    offsets[index] = pdf.length
    pdf += `${index + 1} 0 obj\n${objectBody}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  const bytes = new TextEncoder().encode(pdf)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const MINIMAL_PDF_BASE64 = 'JVBERi0xLjcKJcK1wrYKJSBXcml0dGVuIGJ5IE11UERGIDEuMjguMQoKMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFIvSW5mbzw8L1Byb2R1Y2VyKE11UERGIDEuMjguMSk+Pj4+CmVuZG9iagoKMiAwIG9iago8PC9UeXBlL1BhZ2VzL0NvdW50IDEvS2lkc1s0IDAgUl0+PgplbmRvYmoKCjMgMCBvYmoKPDw+PgplbmRvYmoKCjQgMCBvYmoKPDwvVHlwZS9QYWdlL01lZGlhQm94WzAgMCAzMDAgNDAwXS9Sb3RhdGUgMC9SZXNvdXJjZXMgMyAwIFIvUGFyZW50IDIgMCBSPj4KZW5kb2JqCgp4cmVmCjAgNQowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwNDIgMDAwMDAgbiAKMDAwMDAwMDEyMCAwMDAwMCBuIAowMDAwMDAwMTcyIDAwMDAwIG4gCjAwMDAwMDAxOTMgMDAwMDAgbiAKCnRyYWlsZXIKPDwvU2l6ZSA1L1Jvb3QgMSAwIFI+PgpzdGFydHhyZWYKMjg0CiUlRU9GCg=='

async function installPdfDesktopMock(page: Page, fixture = MINIMAL_PDF_BASE64): Promise<void> {
  await page.addInitScript((fixture) => {
    let callbackId = 0
    let currentPdf = Uint8Array.from(atob(fixture), (character) => character.charCodeAt(0))
    let modifiedAt = 1_788_825_600_000
    let readCount = 0
    let saveCount = 0
    const saveCalls: Array<{ path: string; size: number; head: number[] }> = []
    const saveDialogDefaults: string[] = []
    const grantToPath = new Map<string, string>([['pdf-grant', '/mock/editable.pdf']])
    // D2: record every mock response for runtime contract validation.
    const mockResponses: Array<{ command: string; result: unknown }> = []

    const binaryBytes = (value: unknown): Uint8Array | null => {
      if (value instanceof Uint8Array) return value
      if (value instanceof ArrayBuffer) return new Uint8Array(value)
      if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      }
      if (Array.isArray(value) && value.every((item) => Number.isInteger(item))) {
        return Uint8Array.from(value as number[])
      }
      return null
    }

    const handleInvoke = async (
      command: string,
      args?: unknown,
      options?: { headers?: Record<string, string> },
    ): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_select_save_file') {
        const defaultName = typeof (args as { defaultName?: unknown } | undefined)?.defaultName === 'string'
          ? (args as { defaultName: string }).defaultName
          : 'saved.pdf'
        saveDialogDefaults.push(defaultName)
        const targetPath = `/mock/${defaultName}`
        const grantId = `save-grant-${saveDialogDefaults.length}`
        grantToPath.set(grantId, targetPath)
        return { path: targetPath, grantId }
      }
      if (command === 'files_open') {
        const filePath = typeof (args as { path?: unknown } | undefined)?.path === 'string'
          ? (args as { path: string }).path
          : '/mock/editable.pdf'
        grantToPath.set('opened-grant', filePath)
        return { path: filePath, grantId: 'opened-grant', recent: [] }
      }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/editable.pdf', grantId: 'pdf-grant' }],
          activeFile: '/mock/editable.pdf',
        }
      }
      if (command === 'documents_read_file') {
        readCount += 1
        ;(window as unknown as { __WAE_PDF_READ_COUNT__: number }).__WAE_PDF_READ_COUNT__ = readCount
        return currentPdf.slice()
      }
      if (command === 'documents_save_binary') {
        const bytes = binaryBytes(args)
        if (!bytes) throw new Error('PDF save did not use the binary desktop channel')
        const grantId = options?.headers?.['x-wae-grant-id'] ?? options?.headers?.['X-WAE-Grant-Id'] ?? ''
        const rawPath = (grantId && grantToPath.get(grantId))
          || options?.headers?.['x-wae-path']
          || options?.headers?.['X-WAE-Path']
          || '/mock/editable.pdf'
        const targetPath = decodeURIComponent(rawPath)
        saveCalls.push({ path: targetPath, size: bytes.byteLength, head: Array.from(bytes.slice(0, 8)) })
        if (targetPath === '/mock/editable.pdf') {
          currentPdf = new Uint8Array(bytes.byteLength)
          currentPdf.set(bytes)
          modifiedAt += 1_000
          saveCount += 1
          const testWindow = window as unknown as {
            __WAE_PDF_SAVE_COUNT__: number
            __WAE_SAVED_PDF__: number[]
          }
          testWindow.__WAE_PDF_SAVE_COUNT__ = saveCount
          testWindow.__WAE_SAVED_PDF__ = Array.from(currentPdf)
        }
        return null
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: currentPdf.byteLength,
          modifiedAt,
          createdAt: 1_788_825_600_000,
          extension: 'pdf',
        }
      }
      if (command === 'files_list' || command === 'files_search' || command === 'files_get_recent') return []
      if (['agents_list', 'agents_conversations_list', 'providers_list', 'documents_list_fonts'].includes(command)) return []
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (command === 'providers_auth_status') return {}
      if (command === 'app_take_startup_files' || command === 'app_take_recovery_notices') return []
      if (command === 'app_dialog_confirm') return false
      if (command === 'app_dialog_alert') return { success: true }
      if (command === 'files_session_save') return null
      if (command === 'documents_set_current_file' || command === 'documents_set_open_files') return { success: true }
      return { success: true }
    }
    const invoke = async (
      command: string,
      args?: unknown,
      options?: { headers?: Record<string, string> },
    ): Promise<unknown> => {
      const result = await handleInvoke(command, args, options)
      mockResponses.push({
        command,
        result: result instanceof Uint8Array ? result.slice() : result,
      })
      return result
    }

    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback() {
          callbackId += 1
          return callbackId
        },
        unregisterCallback() {},
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __WAE_PDF_READ_COUNT__: 0,
      __WAE_PDF_SAVE_COUNT__: 0,
      __WAE_SAVED_PDF__: [],
      __WAE_SAVE_CALLS__: saveCalls,
      __WAE_SAVE_DIALOG_DEFAULTS__: saveDialogDefaults,
      __WAE_MOCK_RESPONSES__: mockResponses,
    })
  }, fixture)
}

// D2: validate the installPdfDesktopMock responses against the generated
// contract. The ad-hoc inline mocks in the pure-worker tests return only
// trivial values, so validation is scoped to this mock.
test.afterEach(async ({ page }) => {
  selfValidateMockPayloads()
  const responses = await page.evaluate(() =>
    (window as unknown as {
      __WAE_MOCK_RESPONSES__?: Array<{ command: string; result: unknown }>
    }).__WAE_MOCK_RESPONSES__ ?? [],
  )
  const contractErrors = validateMockResponses(responses)
  expect(contractErrors, `mock payload contract violations:\n${contractErrors.join('\n')}`).toEqual([])
})

test('MuPDF worker edits, journals, saves, and reopens WAE annotations', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.addInitScript(() => {
    let callbackId = 0
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [],
          activeFile: null,
        }
      }
      if (command === 'files_list' || command === 'files_search' || command === 'files_get_recent') return []
      if (['agents_list', 'agents_conversations_list', 'providers_list', 'documents_list_fonts'].includes(command)) return []
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (command === 'providers_auth_status') return {}
      if (command === 'app_take_startup_files' || command === 'app_take_recovery_notices') return []
      if (command === 'app_dialog_confirm') return false
      if (command === 'app_dialog_alert') return { success: true }
      if (command === 'files_session_save') return null
      if (command === 'documents_set_current_file' || command === 'documents_set_open_files') return { success: true }
      return null
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback() {
          callbackId += 1
          return callbackId
        },
        unregisterCallback() {},
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  })
  await page.goto('/')

  const result = await page.evaluate(async ({ clientUrl, coordinateUrl, fixture, stepTimeoutMs }) => {
    const withTimeout = <T,>(
      label: string,
      promise: Promise<T>,
      onTimeout?: () => void,
    ): Promise<T> => {
      let timer = 0
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => {
          // C5: 超时时主动拆除 worker 客户端，避免挂死的 worker 继续占用页面；
          // dispose 幂等，finally 里再调一次也安全。
          if (onTimeout) {
            try {
              onTimeout()
            } catch {
              /* cleanup must not mask the timeout error */
            }
          }
          reject(new Error(`${label} timed out after ${stepTimeoutMs}ms`))
        }, stepTimeoutMs)
      })
      return Promise.race([promise, timeout]).finally(() => {
        // C5: 操作先完成时必须清掉定时器，否则它稍后会对一个无人处理的
        // Promise 触发 reject（unhandled rejection）。
        window.clearTimeout(timer)
      })
    }
    const { MuPdfWorkerClient } = await withTimeout(
      'client import',
      import(clientUrl) as Promise<typeof import('../../src/lightweight-office/pdf/mupdf-client')>,
    )
    const { pdfCanonicalToViewRect, pdfViewToCanonicalRect } = await withTimeout(
      'coordinate import',
      import(coordinateUrl) as Promise<typeof import('../../src/lightweight-office/pdf/pdf-coordinates')>,
    )
    const source = Uint8Array.from(atob(fixture), (character) => character.charCodeAt(0)).buffer
    const client = new MuPdfWorkerClient(`test-${crypto.randomUUID()}`)
    try {
      const disposeClient = () => client.dispose()
      const opened = await withTimeout('open', client.open(source), disposeClient)
      const authentication = await withTimeout('authenticate open document', client.authenticate(''), disposeClient)
      const rendered = await withTimeout('render', client.render(0, 240, 0), disposeClient)
      const annotation = {
        id: crypto.randomUUID(),
        type: 'text' as const,
        pageIndex: 0,
        rect: { x: 0.1, y: 0.15, width: 0.45, height: 0.12 },
        text: 'Worker save round trip',
        align: 'right' as const,
        font: {
          fontId: 'builtin:Helvetica',
          familyName: 'Helvetica',
          faceIndex: 0,
          weight: 400,
          style: 'normal' as const,
        },
        fontSize: 16,
        underline: true,
        color: '#0F6CBD',
      }
      const inserted = await withTimeout('insert', client.upsertText(annotation), disposeClient)
      const layer = await withTimeout('text layer', client.loadTextLayer(0), disposeClient)
      const undone = await withTimeout('undo', client.undo(), disposeClient)
      const redone = await withTimeout('redo', client.redo(), disposeClient)
      const saved = await withTimeout('save', client.save(), disposeClient)
      const savedBytes = new Uint8Array(saved.data)
      const savedHeader = new TextDecoder().decode(savedBytes.slice(0, 5))
      const reopenData = saved.data.slice(0)
      const renderedBitmapValid = rendered.bitmap instanceof ImageBitmap
        && rendered.bitmap.width === rendered.width
        && rendered.bitmap.height === rendered.height
      rendered.bitmap?.close()

      const rotations = [0, 90, 180, 270] as const
      const coordinateErrors = rotations.map((rotation) => {
        const roundTrip = pdfViewToCanonicalRect(
          pdfCanonicalToViewRect(annotation.rect, rotation),
          rotation,
        )
        return Math.max(
          Math.abs(roundTrip.x - annotation.rect.x),
          Math.abs(roundTrip.y - annotation.rect.y),
          Math.abs(roundTrip.width - annotation.rect.width),
          Math.abs(roundTrip.height - annotation.rect.height),
        )
      })

      client.dispose()
      const reopenedClient = new MuPdfWorkerClient(`reopen-${crypto.randomUUID()}`)
      try {
        const reopened = await withTimeout(
          'reopen',
          reopenedClient.open(reopenData),
          () => reopenedClient.dispose(),
        )
        return {
          pageCount: opened.pages.length,
          canAnnotate: opened.canAnnotate,
          renderedBitmapValid,
          renderedWidth: rendered.width,
          renderedHeight: rendered.height,
          insertedCount: inserted.annotations.length,
          insertDirty: inserted.dirty,
          insertCanUndo: inserted.canUndo,
          textLayerPage: layer.pageIndex,
          textLayerLineCount: layer.lines.length,
          undoCount: undone.annotations.length,
          undoCanRedo: undone.canRedo,
          redoCount: redone.annotations.length,
          savedHeader,
          reopenedText: reopened.annotations[0]?.type === 'text'
            ? reopened.annotations[0].text
            : null,
          reopenedDirty: reopened.dirty,
          authenticated: authentication.authenticated,
          authenticatedPages: authentication.document?.pages.length,
          reopenedAlignment: reopened.annotations[0]?.type === 'text' ? reopened.annotations[0].align : undefined,
          coordinateErrors,
        }
      } finally {
        reopenedClient.dispose()
      }
    } finally {
      client.dispose()
    }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    coordinateUrl: sourceUrl('src/lightweight-office/pdf/pdf-coordinates.ts'),
    fixture: MINIMAL_PDF_BASE64,
    stepTimeoutMs: e2eStepTimeout(),
  })

  expect(result).toMatchObject({
    pageCount: 1,
    canAnnotate: true,
    renderedBitmapValid: true,
    renderedWidth: 240,
    renderedHeight: 320,
    insertedCount: 1,
    insertDirty: true,
    insertCanUndo: true,
    textLayerPage: 0,
    textLayerLineCount: 0,
    undoCount: 0,
    undoCanRedo: true,
    redoCount: 1,
    savedHeader: '%PDF-',
    reopenedText: 'Worker save round trip',
    authenticated: true,
    authenticatedPages: 1,
    reopenedAlignment: 'right',
    reopenedDirty: false,
  })
  expect(Math.max(...result.coordinateErrors)).toBeLessThan(1e-9)
  expect(pageErrors).toEqual([])
})

test('PDF editor portals its menus and persists edits through Ctrl+S', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installPdfDesktopMock(page)
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.setViewportSize({ width: 1_000, height: 800 })
  await page.goto('/?session=pdf')

  const toolbar = page.getByTestId('pdf-toolbar')
  await expect(toolbar).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })

  // 浏览模式：透明文字层接收指针，点击页面不会新建注释
  const textLayer = page.getByTestId('pdf-text-layer-0')
  await expect(textLayer).toBeAttached({ timeout: 20_000 })
  await expect(textLayer).toHaveCSS('pointer-events', 'auto')
  await page.locator('[data-page-num="1"]').click({ position: { x: 100, y: 100 } })
  await expect(page.locator('[data-annot-id]')).toHaveCount(0)

  const editMode = page.getByTestId('pdf-edit-mode')
  await expect(editMode).not.toHaveAttribute('aria-disabled', 'true')
  await editMode.click()
  await expect(editMode).toHaveAttribute('aria-pressed', 'true')
  // 编辑模式下文字层不再拦截指针
  await expect(textLayer).toHaveCSS('pointer-events', 'none')
  await page.getByTestId('pdf-tool-text').click()

  const editPage = page.locator('[data-edit-page="0"]')
  await editPage.click({ position: { x: 100, y: 100 } })
  const annotation = page.locator('[data-annot-id]').first()
  const annotationText = annotation.locator('.pdf-annot-text')
  await expect(annotation).toBeVisible({ timeout: 20_000 })

  // 选中文本工具后单击页面：新文本框立即进入可编辑状态，无需双击
  await expect(annotationText).toHaveAttribute('contenteditable', 'true')
  // 一字未输按 Esc：空框自动消失
  await annotationText.press('Escape')
  await expect(page.locator('[data-annot-id]')).toHaveCount(0)

  // 再建空框后先打开字体菜单改字体：空框必须保留（暂存，等决定性时机再清理）
  await editPage.click({ position: { x: 100, y: 100 } })
  await expect(annotationText).toHaveAttribute('contenteditable', 'true')
  await page.getByTestId('pdf-font-family').click()
  const familyMenu = page.getByTestId('pdf-font-family-menu')
  await expect(familyMenu).toBeVisible()
  await familyMenu.getByRole('option', { name: 'Helvetica', exact: true }).click()
  await expect(page.locator('[data-annot-id]')).toHaveCount(1)
  // 在另一处新建文本框：暂存的空框被清理，页面始终只有一个框，且新框立即进入编辑
  await editPage.click({ position: { x: 220, y: 220 } })
  await expect(page.locator('[data-annot-id]')).toHaveCount(1)
  await expect(annotationText).toHaveAttribute('contenteditable', 'true')
  await annotationText.fill('Persisted PDF annotation')
  await annotationText.press('Tab')
  await expect(annotationText).toHaveText('Persisted PDF annotation')
  // 有内容的框：T 工具下单击直接进入编辑，Esc 只退出编辑、不删除
  await annotation.click()
  await expect(annotationText).toHaveAttribute('contenteditable', 'true')
  await annotationText.press('Escape')
  await expect(annotation).toBeVisible()
  await expect(annotationText).toHaveText('Persisted PDF annotation')

  const assertFixedPortal = async (testId: string) => {
    const popup = page.getByTestId(testId)
    await expect(popup).toBeVisible()
    const geometry = await popup.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return {
        parentIsBody: element.parentElement === document.body,
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      }
    })
    expect(geometry.parentIsBody).toBe(true)
    expect(geometry.left).toBeGreaterThanOrEqual(0)
    expect(geometry.top).toBeGreaterThanOrEqual(0)
    expect(geometry.right).toBeLessThanOrEqual(geometry.viewportWidth)
    expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewportHeight)
    return popup
  }

  await page.getByTestId('pdf-font-family').click()
  const fontMenu = await assertFixedPortal('pdf-font-family-menu')
  await fontMenu.getByRole('option', { name: 'Helvetica', exact: true }).click()

  await page.getByTestId('pdf-font-size').click()
  const sizeMenu = await assertFixedPortal('pdf-font-size-menu')
  await sizeMenu.getByRole('option', { name: '18', exact: true }).click()

  await page.getByTestId('pdf-font-color').click()
  const colorMenu = await assertFixedPortal('pdf-font-color-menu')
  await colorMenu.getByRole('option', { name: '#ff0000', exact: true }).click()

  await page.keyboard.press('Control+b')
  await page.keyboard.press('Control+i')
  await page.keyboard.press('Control+u')
  await expect(page.getByTestId('pdf-edit-bold')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('pdf-edit-italic')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('pdf-edit-underline')).toHaveAttribute('aria-pressed', 'true')
  const expectedFontSize = await editPage.evaluate((element) => (
    18 * element.getBoundingClientRect().width / 300
  ))
  await expect.poll(async () => Number.parseFloat(
    await annotationText.evaluate((element) => getComputedStyle(element).fontSize),
  )).toBeCloseTo(expectedFontSize, 1)
  await expect(annotationText).toHaveCSS('font-weight', '700')
  await expect(annotationText).toHaveCSS('font-style', 'italic')
  await expect(annotationText).toHaveCSS('text-decoration-line', 'underline')
  await expect(annotationText).toHaveCSS('color', 'rgb(255, 0, 0)')

  await page.keyboard.press('Control+z')
  await expect(annotationText).toHaveCSS('text-decoration-line', 'none')
  await expect(page.getByTestId('pdf-edit-underline')).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.press('Control+y')
  await expect(annotationText).toHaveCSS('text-decoration-line', 'underline')
  await expect(page.getByTestId('pdf-edit-underline')).toHaveAttribute('aria-pressed', 'true')

  await annotation.dblclick()
  await expect(annotationText).toHaveAttribute('contenteditable', 'true')
  await annotationText.fill('Persisted PDF annotation')
  await annotationText.press('Tab')
  await expect(annotationText).toHaveText('Persisted PDF annotation')

  const readsBeforeSave = await page.evaluate(() => (
    (window as unknown as { __WAE_PDF_READ_COUNT__: number }).__WAE_PDF_READ_COUNT__
  ))
  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_PDF_SAVE_COUNT__: number }).__WAE_PDF_SAVE_COUNT__
  ))).toBe(1)
  await expect(editMode).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('pdf-tool-text')).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => (
    (window as unknown as { __WAE_PDF_READ_COUNT__: number }).__WAE_PDF_READ_COUNT__
  ))).toBe(readsBeforeSave)
  await expect(page.locator('.pdf-annot-text')).toHaveText('Persisted PDF annotation')
  await expect(page.getByTestId('pdf-edit-undo')).toBeEnabled()

  const saved = await page.evaluate(() => (
    (window as unknown as { __WAE_SAVED_PDF__: number[] }).__WAE_SAVED_PDF__
  ))
  expect(new TextDecoder().decode(Uint8Array.from(saved.slice(0, 5)))).toBe('%PDF-')
  expect(saved.length).toBeGreaterThan(500)

  // Reopen the actual saved bytes in a fresh document to prove the annotation
  // (text, and the red color chosen in the toolbar) survived serialization,
  // rather than trusting the in-memory HTML overlay.
  const reopened = await page.evaluate(async ({ clientUrl, mupdfUrl, savedBytes }) => {
    const { MuPdfWorkerClient } = await import(clientUrl) as typeof import('../../src/lightweight-office/pdf/mupdf-client')
    const { default: mupdf } = await import(mupdfUrl) as typeof import('mupdf')
    const bytes = Uint8Array.from(savedBytes)
    const document = new mupdf.PDFDocument(bytes)
    const page = document.loadPage(0)
    const annotations = page.getAnnotations()
    const rawContents = annotations.map((annotation) => annotation.getContents())
    const client = new MuPdfWorkerClient(crypto.randomUUID())
    try {
      const opened = await client.open(bytes.slice().buffer)
      const textAnnots = opened.annotations.filter((annotation) => annotation.type === 'text')
      return {
        annotCount: annotations.length,
        rawContents,
        reopenedTexts: textAnnots.map((annotation) => annotation.text),
      }
    } finally {
      client.dispose()
      for (const annotation of annotations) annotation.destroy()
      page.destroy()
      document.destroy()
    }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    mupdfUrl: sourceUrl('node_modules/mupdf/dist/mupdf.js'),
    savedBytes: saved,
  })
  expect(reopened.annotCount).toBeGreaterThan(0)
  expect(reopened.reopenedTexts).toContain('Persisted PDF annotation')
  expect(reopened.rawContents.join('\n')).toContain('Persisted PDF annotation')
  expect(pageErrors).toEqual([])
})

test('MuPDF worker replaces body text via redaction and restores it through undo', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.addInitScript(() => {
    let callbackId = 0
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return { mainDirectory: null, currentDirectory: null, recentDirectories: [], openFiles: [], activeFile: null }
      }
      if (command === 'files_list' || command === 'files_search' || command === 'files_get_recent') return []
      if (['agents_list', 'agents_conversations_list', 'providers_list', 'documents_list_fonts'].includes(command)) return []
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (command === 'providers_auth_status') return {}
      if (command === 'app_take_startup_files' || command === 'app_take_recovery_notices') return []
      if (command === 'app_dialog_confirm') return false
      if (command === 'app_dialog_alert') return { success: true }
      if (command === 'files_session_save') return null
      if (command === 'documents_set_current_file' || command === 'documents_set_open_files') return { success: true }
      return null
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback() {
          callbackId += 1
          return callbackId
        },
        unregisterCallback() {},
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  })
  await page.goto('/')

  const result = await page.evaluate(async ({ clientUrl, fixture, stepTimeoutMs }) => {
    const withTimeout = <T,>(
      label: string,
      promise: Promise<T>,
      onTimeout?: () => void,
    ): Promise<T> => {
      let timer = 0
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => {
          // C5: 超时时主动拆除 worker 客户端，避免挂死的 worker 继续占用页面；
          // dispose 幂等，finally 里再调一次也安全。
          if (onTimeout) {
            try {
              onTimeout()
            } catch {
              /* cleanup must not mask the timeout error */
            }
          }
          reject(new Error(`${label} timed out after ${stepTimeoutMs}ms`))
        }, stepTimeoutMs)
      })
      return Promise.race([promise, timeout]).finally(() => {
        // C5: 操作先完成时必须清掉定时器，否则它稍后会对一个无人处理的
        // Promise 触发 reject（unhandled rejection）。
        window.clearTimeout(timer)
      })
    }
    const { MuPdfWorkerClient } = await withTimeout(
      'client import',
      import(clientUrl) as Promise<typeof import('../../src/lightweight-office/pdf/mupdf-client')>,
    )
    const source = Uint8Array.from(atob(fixture), (character) => character.charCodeAt(0)).buffer
    const client = new MuPdfWorkerClient(`body-${crypto.randomUUID()}`)
    const disposeClient = () => client.dispose()
    try {
      await withTimeout('open', client.open(source), disposeClient)
      const before = await withTimeout('text layer', client.loadTextLayer(0), disposeClient)
      const line = before.lines[0]
      const replacement = {
        id: crypto.randomUUID(),
        type: 'text' as const,
        pageIndex: 0,
        rect: { x: line.x, y: line.y, width: line.width, height: line.height },
        text: 'Hello Edited',
        font: {
          fontId: 'builtin:Helvetica',
          familyName: 'Helvetica',
          faceIndex: 0,
          weight: 400,
          style: 'normal' as const,
        },
        fontSize: line.fontSize ?? 12,
        underline: false,
        color: line.color ?? '#000000',
      }
      const replaced = await withTimeout(
        'replace body',
        client.replaceBodyText(0, line, replacement),
        disposeClient,
      )
      // worker 侧缓存仍持有旧层：在 UI 中替换后会显式 invalidate
      client.invalidateTextLayer(0)
      const after = await withTimeout('reload layer', client.loadTextLayer(0), disposeClient)
      const undone = await withTimeout('undo', client.undo(), disposeClient)
      client.invalidateTextLayer(0)
      const restored = await withTimeout('restored layer', client.loadTextLayer(0), disposeClient)
      await withTimeout('redo', client.redo(), disposeClient)
      client.invalidateTextLayer(0)
      const redone = await withTimeout('redone layer', client.loadTextLayer(0), disposeClient)
      const saved = await withTimeout('save', client.save(), disposeClient)

      client.dispose()
      const reopenedClient = new MuPdfWorkerClient(`body-reopen-${crypto.randomUUID()}`)
      try {
        const reopened = await withTimeout(
          'reopen',
          reopenedClient.open(saved.data.slice(0)),
          () => reopenedClient.dispose(),
        )
        return {
          original: line.text,
          annotationCount: replaced.annotations.length,
          annotationText: replaced.annotations[0]?.type === 'text'
            ? replaced.annotations[0].text
            : null,
          bodyLineAfterReplace: after.lines.map((entry) => entry.text).join('|'),
          bodyLineAfterUndo: restored.lines.map((entry) => entry.text).join('|'),
          bodyLineAfterRedo: redone.lines.map((entry) => entry.text).join('|'),
          undoCount: undone.annotations.length,
          savedHeader: new TextDecoder().decode(new Uint8Array(saved.data.slice(0, 5))),
          reopenedAnnotation: reopened.annotations[0]?.type === 'text'
            ? reopened.annotations[0].text
            : null,
        }
      } finally {
        reopenedClient.dispose()
      }
    } finally {
      client.dispose()
    }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    fixture: buildTextPdfBase64('Hello Body Text'),
    stepTimeoutMs: e2eStepTimeout(),
  })

  expect(result.original).toBe('Hello Body Text')
  expect(result.annotationCount).toBe(1)
  expect(result.annotationText).toBe('Hello Edited')
  // 原字已从正文文字层抹除（新文字是注释，不出现在正文层）
  expect(result.bodyLineAfterReplace).toBe('')
  expect(result.bodyLineAfterUndo).toBe('Hello Body Text')
  expect(result.bodyLineAfterRedo).toBe('')
  expect(result.undoCount).toBe(0)
  expect(result.savedHeader).toBe('%PDF-')
  expect(result.reopenedAnnotation).toBe('Hello Edited')
  expect(pageErrors).toEqual([])
})

test('MuPDF worker erases a body line when the replacement text is empty', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.addInitScript(() => {
    let callbackId = 0
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return { mainDirectory: null, currentDirectory: null, recentDirectories: [], openFiles: [], activeFile: null }
      }
      if (command === 'files_list' || command === 'files_search' || command === 'files_get_recent') return []
      if (['agents_list', 'agents_conversations_list', 'providers_list', 'documents_list_fonts'].includes(command)) return []
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (command === 'providers_auth_status') return {}
      if (command === 'app_take_startup_files' || command === 'app_take_recovery_notices') return []
      if (command === 'app_dialog_confirm') return false
      if (command === 'app_dialog_alert') return { success: true }
      if (command === 'files_session_save') return null
      if (command === 'documents_set_current_file' || command === 'documents_set_open_files') return { success: true }
      return null
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback() {
          callbackId += 1
          return callbackId
        },
        unregisterCallback() {},
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  })
  await page.goto('/')

  const result = await page.evaluate(async ({ clientUrl, fixture, stepTimeoutMs }) => {
    const withTimeout = <T,>(
      label: string,
      promise: Promise<T>,
      onTimeout?: () => void,
    ): Promise<T> => {
      let timer = 0
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => {
          // C5: 超时时主动拆除 worker 客户端，避免挂死的 worker 继续占用页面；
          // dispose 幂等，finally 里再调一次也安全。
          if (onTimeout) {
            try {
              onTimeout()
            } catch {
              /* cleanup must not mask the timeout error */
            }
          }
          reject(new Error(`${label} timed out after ${stepTimeoutMs}ms`))
        }, stepTimeoutMs)
      })
      return Promise.race([promise, timeout]).finally(() => {
        // C5: 操作先完成时必须清掉定时器，否则它稍后会对一个无人处理的
        // Promise 触发 reject（unhandled rejection）。
        window.clearTimeout(timer)
      })
    }
    const { MuPdfWorkerClient } = await withTimeout(
      'client import',
      import(clientUrl) as Promise<typeof import('../../src/lightweight-office/pdf/mupdf-client')>,
    )
    const source = Uint8Array.from(atob(fixture), (character) => character.charCodeAt(0)).buffer
    const client = new MuPdfWorkerClient(`erase-${crypto.randomUUID()}`)
    const disposeClient = () => client.dispose()
    try {
      await withTimeout('open', client.open(source), disposeClient)
      const line = (await withTimeout('text layer', client.loadTextLayer(0), disposeClient)).lines[0]
      const erased = await withTimeout(
        'erase',
        client.replaceBodyText(0, line, {
          id: crypto.randomUUID(),
          type: 'text',
          pageIndex: 0,
          rect: { x: line.x, y: line.y, width: line.width, height: line.height },
          text: '',
          font: {
            fontId: 'builtin:Helvetica',
            familyName: 'Helvetica',
            faceIndex: 0,
            weight: 400,
            style: 'normal',
          },
          fontSize: line.fontSize ?? 12,
          underline: false,
          color: line.color ?? '#000000',
        }),
        disposeClient,
      )
      client.invalidateTextLayer(0)
      const after = await withTimeout('reload layer', client.loadTextLayer(0), disposeClient)
      return {
        annotations: erased.annotations.length,
        canUndo: erased.canUndo,
        remaining: after.lines.map((entry) => entry.text).join('|'),
      }
    } finally {
      client.dispose()
    }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    fixture: buildTextPdfBase64('Erase Me Please'),
    stepTimeoutMs: e2eStepTimeout(),
  })

  expect(result.annotations).toBe(0)
  expect(result.canUndo).toBe(true)
  expect(result.remaining).toBe('')
  expect(pageErrors).toEqual([])
})

test('PDF editor edits original body text in place and saves it', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installPdfDesktopMock(page, buildTextPdfBase64('Hello Body Text'))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.setViewportSize({ width: 1_000, height: 800 })
  await page.goto('/?session=pdf')

  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })
  const bodyLine = page.locator('[data-pdf-body-paragraph]').first()
  // 浏览模式下没有原文热区
  await expect(bodyLine).toHaveCount(0)

  await page.getByTestId('pdf-edit-mode').click()
  await expect(bodyLine).toBeAttached({ timeout: 20_000 })
  const box = await bodyLine.boundingBox()
  expect(box).not.toBeNull()
  await bodyLine.click({ position: { x: (box!.width / 2), y: (box!.height / 2) } })

  const editor = page.locator('[data-annot-id] .pdf-annot-text').first()
  await expect(editor).toHaveAttribute('contenteditable', 'true')
  await expect(editor).toHaveText('Hello Body Text')
  await editor.fill('Hello Edited')
  await editor.press('Tab')

  // 提交后：正文热区消失（该行被涂除），新文字以注释形式存在
  await expect.poll(async () => page.locator('[data-pdf-body-paragraph]').count()).toBe(0)
  await expect(editor).toHaveText('Hello Edited')

  // 撤销：不仅热区数量 >0，点击恢复出的热区所打开的正文草稿必须预填
  // 原文 'Hello Body Text' —— 证明撤销恢复了正确文本，而不是任意邻近行。
  await page.keyboard.press('Control+z')
  const restoredLine = page.locator('[data-pdf-body-paragraph]').first()
  await expect(restoredLine).toBeAttached({ timeout: 5_000 })
  await restoredLine.click()
  const restoredEditor = page.locator('[data-annot-id] .pdf-annot-text').first()
  await expect(restoredEditor).toHaveAttribute('contenteditable', 'true')
  await expect(restoredEditor).toHaveText('Hello Body Text')
  // 无改动提交 = 丢弃草稿，不产生新的涂改
  await restoredEditor.press('Tab')

  // 重做：再次抹除原文，正文热区应为空
  await page.keyboard.press('Control+y')
  await expect.poll(async () => page.locator('[data-pdf-body-paragraph]').count()).toBe(0)

  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_PDF_SAVE_COUNT__: number }).__WAE_PDF_SAVE_COUNT__
  ))).toBe(1)
  const saved = await page.evaluate(() => (
    (window as unknown as { __WAE_SAVED_PDF__: number[] }).__WAE_SAVED_PDF__
  ))
  expect(new TextDecoder().decode(Uint8Array.from(saved.slice(0, 5)))).toBe('%PDF-')
  expect(pageErrors).toEqual([])
})

test('PDF body text selects the line once then allows character editing with the mouse', async ({ page }) => {
  await installPdfDesktopMock(page, buildTextPdfBase64('Hello Body Text'))
  await page.setViewportSize({ width: 1_000, height: 800 })
  await page.goto('/?session=pdf')
  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })
  await page.getByTestId('pdf-edit-mode').click()
  await page.locator('[data-pdf-body-paragraph]').first().click()

  const editor = page.locator('.pdf-annot-text').first()
  const selectedText = () => page.evaluate(() => window.getSelection()?.toString())
  const characterPoint = (offset: number) => editor.evaluate((element, offset) => {
    const range = document.createRange()
    range.setStart(element.firstChild!, offset)
    range.setEnd(element.firstChild!, offset + 1)
    const rect = range.getBoundingClientRect()
    return { x: rect.left + rect.width * 0.15, y: rect.top + rect.height / 2 }
  }, offset)
  const clickCharacter = async (offset: number) => {
    const point = await characterPoint(offset)
    await page.mouse.click(point.x, point.y)
    await expect.poll(() => editor.evaluate((element) => {
      const selection = window.getSelection()
      if (!selection?.isCollapsed || !element.contains(selection.anchorNode)) return null
      const prefix = document.createRange()
      prefix.selectNodeContents(element)
      prefix.setEnd(selection.anchorNode!, selection.anchorOffset)
      return prefix.toString().length
    })).toBe(offset)
  }

  await expect(editor).toHaveAttribute('contenteditable', 'true')
  // Branding change: first click now places a native caret (collapsed selection)
  // at the click point instead of selecting the whole paragraph. Assert the
  // selection is collapsed and its anchor lives inside the editor.
  await expect.poll(() => editor.evaluate((element) => {
    const selection = window.getSelection()
    return !!selection && selection.isCollapsed && element.contains(selection.anchorNode)
  })).toBe(true)
  const originalFontSize = await editor.evaluate((element) => getComputedStyle(element).fontSize)
  const originalBox = await editor.locator('xpath=ancestor::*[@data-annot-id]').boundingBox()

  // Use real pointer/keyboard actions: fill() would hide blocked caret placement.
  await clickCharacter(4)
  await page.keyboard.press('Shift+ArrowRight')
  await expect.poll(selectedText).toBe('o')
  await page.keyboard.insertText('a')
  await expect(editor).toHaveText('Hella Body Text')

  const start = await characterPoint(6)
  const end = await characterPoint(10)
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(end.x, end.y, { steps: 5 })
  await page.mouse.up()
  await expect.poll(selectedText).toBe('Body')
  await page.keyboard.insertText('Word')
  await expect(editor).toHaveText('Hella Word Text')
  expect(await editor.locator('xpath=ancestor::*[@data-annot-id]').boundingBox()).toEqual(originalBox)
  await expect(editor).toHaveCSS('font-size', originalFontSize)

  // Saving while the caret is still in the editor must commit the pending text without reloading.
  const readsBeforeSave = await page.evaluate(() => (
    window as unknown as { __WAE_PDF_READ_COUNT__: number }
  ).__WAE_PDF_READ_COUNT__)
  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => (
    window as unknown as { __WAE_PDF_SAVE_COUNT__: number }
  ).__WAE_PDF_SAVE_COUNT__)).toBe(1)
  await expect(page.getByTestId('pdf-edit-mode')).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => (
    window as unknown as { __WAE_PDF_READ_COUNT__: number }
  ).__WAE_PDF_READ_COUNT__)).toBe(readsBeforeSave)
  await expect(editor).toHaveText('Hella Word Text')
  await editor.click()
  await expect(editor).toHaveAttribute('contenteditable', 'true')
  // Clicking the editor places a collapsed caret inside it; the saved text content is already asserted above.
  await expect.poll(() => editor.evaluate((element) => {
    const selection = window.getSelection()
    return !!selection && selection.isCollapsed && element.contains(selection.anchorNode)
  })).toBe(true)
  await clickCharacter(4)
  await page.keyboard.press('Delete')
  await page.keyboard.insertText('o')
  await expect(editor).toHaveText('Hello Word Text')
  await expect(editor).toHaveCSS('font-size', originalFontSize)
  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => (
    window as unknown as { __WAE_PDF_SAVE_COUNT__: number }
  ).__WAE_PDF_SAVE_COUNT__)).toBe(2)
  await expect(page.getByTestId('pdf-edit-mode')).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => (
    window as unknown as { __WAE_PDF_READ_COUNT__: number }
  ).__WAE_PDF_READ_COUNT__)).toBe(readsBeforeSave)
  await expect(editor).toHaveText('Hello Word Text')
})

test('PDF editor edits a whole multiline paragraph without changing neighboring text', async ({ page }, testInfo) => {
  const originalText = 'First paragraph line.\nSecond line to edit.\nThird line ends here.'
  const fixture = buildContentPdfBase64([
    'BT /F1 12 Tf 52 340 Td (First paragraph line.) Tj -12 -18 Td (Second line to edit.) Tj 0 -18 Td (Third line ends here.) Tj ET',
    'BT /F1 12 Tf 40 260 Td (Next paragraph.) Tj 0 -18 Td (Keep this text.) Tj ET',
    'BT /F1 12 Tf 200 340 Td (Side note.) Tj 0 -18 Td (Keep note.) Tj ET',
    'q 1 0 0 RG 0.5 w 35 298 m 170 298 l S Q',
  ].join('\n'))
  await installPdfDesktopMock(page, fixture)
  await page.setViewportSize({ width: 1_200, height: 900 })
  await page.goto('/?session=pdf')
  const pdfPage = page.locator('[data-page-num="1"]')
  await expect(pdfPage.locator('canvas').first()).toBeVisible({ timeout: 30_000 })
  await page.getByTestId('pdf-edit-mode').click()
  const paragraphs = page.locator('[data-pdf-body-paragraph]')
  await expect(paragraphs).toHaveCount(3)
  const paragraphBox = (await paragraphs.first().boundingBox())!
  // Click the middle line; the editor must contain all three lines.
  await paragraphs.first().click({ position: { x: 20, y: paragraphBox.height / 2 } })
  const editor = page.locator('.pdf-annot-text')
  const renderedLineCount = () => editor.evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    const tops = new Set<string>()
    while (walker.nextNode()) {
      range.selectNodeContents(walker.currentNode)
      for (const rect of range.getClientRects()) {
        if (rect.width > 0) tops.add(rect.top.toFixed(1))
      }
    }
    return tops.size
  })
  await expect(editor).toHaveCount(1)
  await expect(editor).toHaveAttribute('contenteditable', 'true')
  expect(await editor.innerText()).toBe(originalText)
  await expect.poll(renderedLineCount).toBe(3)
  // First click now places a native caret (collapsed selection) near the line
  // start ({x:20}) instead of selecting the whole paragraph. Assert the caret is
  // collapsed and anchored inside the editor; do not pin the exact offset.
  await expect.poll(() => editor.evaluate((element) => {
    const selection = window.getSelection()
    return !!selection && selection.isCollapsed && element.contains(selection.anchorNode)
  })).toBe(true)
  await expect(page.getByTestId('pdf-font-size')).toHaveText('12')
  const scale = (await pdfPage.boundingBox())!.width / 300
  await expect(editor).toHaveCSS('white-space', 'pre-wrap')
  expect(await editor.evaluate((element) => Number.parseFloat(getComputedStyle(element).lineHeight))).toBeCloseTo(18 * scale, 2)
  expect(await editor.evaluate((element) => Number.parseFloat(getComputedStyle(element).textIndent))).toBeCloseTo(12 * scale, 2)

  // A second click on the middle line places the caret there, without reselecting the paragraph.
  const middlePoint = await editor.evaluate((element, offset) => {
    const range = document.createRange()
    range.setStart(element.firstChild!, offset)
    range.setEnd(element.firstChild!, offset + 1)
    const rect = range.getBoundingClientRect()
    return { x: rect.left + rect.width * 0.15, y: rect.top + rect.height / 2 }
  }, originalText.indexOf('Second'))
  await page.mouse.click(middlePoint.x, middlePoint.y)
  await page.keyboard.press('Shift+ArrowRight')
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('S')
  await page.keyboard.insertText('s')
  expect(await editor.innerText()).toBe(originalText.replace('Second', 'second'))
  await expect.poll(renderedLineCount).toBe(3)
  await pdfPage.screenshot({ path: testInfo.outputPath('paragraph-editing.png') })

  // Select across the original line break, then replace that partial selection.
  // An element screenshot can scroll the tall PDF under the fixed app chrome.
  // Recenter the actual editor, then verify both glyphs receive real pointer input.
  const points = await editor.evaluate(async (element, offsets) => {
    element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    return offsets.map((offset) => {
      const range = document.createRange()
      range.setStart(element.firstChild!, offset)
      range.setEnd(element.firstChild!, offset + 1)
      const rect = range.getBoundingClientRect()
      const x = rect.left + rect.width * 0.15
      const y = rect.top + rect.height / 2
      return { x, y, editorReceivesPointer: element.contains(document.elementFromPoint(x, y)) }
    })
  }, [originalText.indexOf('line.'), originalText.indexOf('Second') + 'Second'.length])
  expect(points.map((point) => point.editorReceivesPointer)).toEqual([true, true])
  await page.mouse.move(points[0].x, points[0].y)
  await page.mouse.down()
  await page.mouse.move(points[1].x, points[1].y, { steps: 5 })
  await page.mouse.up()
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('line.\nsecond')
  await page.keyboard.insertText('joined')
  expect(await editor.innerText()).toBe('First paragraph joined line to edit.\nThird line ends here.')

  // Replace the paragraph in one operation, with both automatic and explicit wrapping.
  const replacement = 'Edited first line. Changed middle line.\nFinal line is here.'
  await editor.fill(replacement)
  await expect.poll(renderedLineCount).toBe(3)
  await editor.press('Tab')
  await expect(paragraphs).toHaveCount(2)
  await page.getByTestId('pdf-edit-undo').click()
  await expect(paragraphs).toHaveCount(3)
  await expect(editor).toHaveCount(0)
  await page.getByTestId('pdf-edit-redo').click()
  await expect(paragraphs).toHaveCount(2)
  await expect(editor).toHaveCount(1)
  expect(await editor.innerText()).toBe(replacement)
  await expect.poll(renderedLineCount).toBe(3)
  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => (
    window as unknown as { __WAE_PDF_SAVE_COUNT__: number }
  ).__WAE_PDF_SAVE_COUNT__)).toBe(1)
  await expect(page.getByTestId('pdf-edit-mode')).toHaveAttribute('aria-pressed', 'true')
  await expect(editor).toBeVisible()
  expect(await editor.innerText()).toBe(replacement)
  await pdfPage.screenshot({ path: testInfo.outputPath('paragraph-saved.png') })

  const saved = await page.evaluate(async ({ clientUrl, mupdfUrl }) => {
    const { MuPdfWorkerClient } = await import(clientUrl) as typeof import('../../src/lightweight-office/pdf/mupdf-client')
    const { default: mupdf } = await import(mupdfUrl) as typeof import('mupdf')
    const bytes = Uint8Array.from((window as unknown as { __WAE_SAVED_PDF__: number[] }).__WAE_SAVED_PDF__)
    const client = new MuPdfWorkerClient(crypto.randomUUID())
    const document = new mupdf.PDFDocument(bytes)
    const page = document.loadPage(0)
    const annotations = page.getAnnotations()
    const appearance = annotations[0].toDisplayList()
    const text = appearance.toStructuredText({})
    const fonts = new Set<InstanceType<typeof mupdf.Font>>()
    const positions: number[][] = []
    let atLineStart = false
    try {
      const opened = await client.open(bytes.slice().buffer)
      const remaining = await client.loadTextLayer(0)
      text.walk({
        beginLine() { atLineStart = true },
        onChar(_c, origin, font, size) {
          fonts.add(font)
          if (atLineStart) positions.push([origin[0], origin[1], size])
          atLineStart = false
        },
      })
      return { record: opened.annotations[0], remaining: remaining.lines.map((line) => line.text), positions }
    } finally {
      client.dispose()
      for (const font of fonts) font.destroy()
      text.destroy()
      appearance.destroy()
      for (const annotation of annotations) annotation.destroy()
      page.destroy()
      document.destroy()
    }
  }, { clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'), mupdfUrl: sourceUrl('node_modules/mupdf/dist/mupdf.js') })
  expect(saved.record).toMatchObject({ text: replacement, fontSize: 12, paragraph: true })
  expect(saved.remaining).toEqual(['Next paragraph.', 'Keep this text.', 'Side note.', 'Keep note.'])
  expect(saved.positions).toHaveLength(3)
  for (let index = 0; index < 3; index++) {
    expect(saved.positions[index][0]).toBeCloseTo(index === 0 ? 52 : 40, 2)
    expect(saved.positions[index][1]).toBeCloseTo(60 + index * 18, 2)
    expect(saved.positions[index][2]).toBeCloseTo(12, 3)
  }

  await expect(page.getByTestId('pdf-edit-mode')).toHaveAttribute('aria-pressed', 'true')
  await editor.click()
  await expect(editor).toHaveAttribute('contenteditable', 'true')
  // Clicking the editor places a collapsed caret inside it; the saved paragraph text is already asserted above.
  await expect.poll(() => editor.evaluate((element) => {
    const selection = window.getSelection()
    return !!selection && selection.isCollapsed && element.contains(selection.anchorNode)
  })).toBe(true)
})

for (const fontSize of [9, 2.5]) {
  test(`body text keeps its ${fontSize}pt size and baseline inside a ruled editing box`, async ({ page }, testInfo) => {
    const fixture = buildTextPdfBase64('Hello Body Text', fontSize, true)
    await installPdfDesktopMock(page, fixture)
    await page.setViewportSize({ width: 1200, height: 900 })
    await page.goto('/?session=pdf')
    const pdfPage = page.locator('[data-page-num="1"]')
    await expect(pdfPage.locator('canvas').first()).toBeVisible({ timeout: 30_000 })
    await page.getByTestId('pdf-edit-mode').click()
    const bodyLine = page.locator('[data-pdf-body-paragraph]').first()
    await expect(bodyLine).toBeAttached()
    await bodyLine.click()
    const editor = page.locator('.pdf-annot-text').first()
    await expect(editor).toHaveAttribute('contenteditable', 'true')
    await expect(page.getByTestId('pdf-font-size')).toHaveText(String(fontSize))

    const assertLayout = async () => {
      const layout = await editor.evaluate((element) => {
        const style = getComputedStyle(element)
        const frame = element.closest('[data-annot-id]')!.getBoundingClientRect()
        const page = element.closest('[data-page-num]')!.getBoundingClientRect()
        const text = element.getBoundingClientRect()
        const context = document.createElement('canvas').getContext('2d')!
        context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
        const metrics = context.measureText('Mg')
        const baseline = text.top
          + (Number.parseFloat(style.lineHeight) - metrics.fontBoundingBoxAscent - metrics.fontBoundingBoxDescent) / 2
          + metrics.fontBoundingBoxAscent
        const range = document.createRange()
        range.selectNodeContents(element)
        const glyphs = range.getBoundingClientRect()
        return {
          fontSize: Number.parseFloat(style.fontSize),
          scale: page.width / 300,
          baseline: (baseline - page.top) / (page.width / 300),
          belowBox: glyphs.bottom - frame.bottom,
          lineHeight: glyphs.height,
          boxHeight: frame.height,
          overflow: getComputedStyle(element.parentElement!).overflow,
          whiteSpace: style.whiteSpace,
        }
      })
      expect(layout.fontSize).toBeCloseTo(fontSize * layout.scale, 2)
      expect(layout.baseline).toBeCloseTo(60, 1)
      expect(layout.overflow).toBe('hidden')
      expect(layout.whiteSpace).toBe('pre')
      expect(layout.belowBox).toBeLessThanOrEqual(1)
      expect(layout.lineHeight).toBeLessThanOrEqual(layout.boxHeight + 1)
    }
    await editor.press('ArrowRight')
    await assertLayout()
    if (fontSize === 9) await pdfPage.screenshot({ path: testInfo.outputPath('editing-original.png') })

    // A longer replacement must not wrap onto the rule or grow the font.
    const replacementText = 'Hello Edited Text '.repeat(4).trimEnd()
    await editor.fill(replacementText)
    await assertLayout()
    await editor.press('Tab')
    await expect.poll(() => page.locator('[data-pdf-body-paragraph]').count()).toBe(0)
    await assertLayout()
    for (let step = 0; step < 6; step++) await page.getByTestId('pdf-zoom-out').click()
    await assertLayout()
    if (fontSize === 2.5) {
      expect(await editor.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize))).toBeLessThan(4)
    }
    await page.getByTestId('pdf-zoom-reset').click()
    await assertLayout()
    // Resizing the box must repaint at the same point size and baseline.
    const handle = page.locator('[data-annot-id] [data-corner="e"]').first()
    const handleBox = (await handle.boundingBox())!
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(handleBox.x + handleBox.width / 2 + 40, handleBox.y + handleBox.height / 2, { steps: 3 })
    await page.mouse.up()
    await assertLayout()
    const readsBeforeSave = await page.evaluate(() => (
      window as unknown as { __WAE_PDF_READ_COUNT__: number }
    ).__WAE_PDF_READ_COUNT__)
    await page.keyboard.press('Control+s')
    await expect.poll(() => page.evaluate(() => (
      window as unknown as { __WAE_PDF_SAVE_COUNT__: number }
    ).__WAE_PDF_SAVE_COUNT__)).toBe(1)
    expect(await page.evaluate(() => (
      window as unknown as { __WAE_PDF_READ_COUNT__: number }
    ).__WAE_PDF_READ_COUNT__)).toBe(readsBeforeSave)
    await expect(editor).toBeVisible()
    await assertLayout()
    if (fontSize === 9) await pdfPage.screenshot({ path: testInfo.outputPath('saved-replacement.png') })

    // Inspect the actual saved PDF, including annotation appearances, outside
    // our HTML overlay. The strip below the text must remain pixel-identical.
    const savedLayout = await page.evaluate(async ({ moduleUrl, fixture }) => {
      const { default: mupdf } = await import(moduleUrl) as typeof import('mupdf')
      const original = new mupdf.PDFDocument(Uint8Array.from(atob(fixture), (c) => c.charCodeAt(0)))
      const saved = new mupdf.PDFDocument(Uint8Array.from((
        window as unknown as { __WAE_SAVED_PDF__: number[] }
      ).__WAE_SAVED_PDF__))
      const before = original.loadPage(0)
      const after = saved.loadPage(0)
      const annotations = after.getAnnotations()
      const annotation = annotations[0]
      const scale = 4
      const beforePixmap = before.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true)
      const afterPixmap = after.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true)
      const list = annotation.toDisplayList()
      const text = list.toStructuredText({})
      const fonts = new Set<InstanceType<typeof mupdf.Font>>()
      let firstBaseline: number | undefined
      let renderedFontSize: number | undefined
      try {
        text.walk({ onChar(_character, origin, font, size) {
          firstBaseline ??= origin[1]
          renderedFontSize ??= size
          fonts.add(font)
        } })
        const rect = annotation.getRect()
        const pixelsBefore = beforePixmap.getPixels()
        const pixelsAfter = afterPixmap.getPixels()
        let changedBelowBox = 0
        let redRulePixels = 0
        for (let y = Math.ceil(rect[3] * scale); y < Math.ceil((rect[3] + 6) * scale); y++) {
          for (let x = 20 * scale; x < 280 * scale; x++) {
            const offset = y * afterPixmap.getStride() + x * 3
            // Count the red rule from the SAVED render, not the original: this
            // proves the saved PDF still paints the rule rather than just that
            // the fixture originally had one.
            if (pixelsAfter[offset] > 200 && pixelsAfter[offset + 1] < 150) redRulePixels++
            if ([0, 1, 2].some((channel) => pixelsBefore[offset + channel] !== pixelsAfter[offset + channel])) {
              changedBelowBox++
            }
          }
        }
        return { firstBaseline, renderedFontSize, changedBelowBox, redRulePixels, contents: annotation.getContents() }
      } finally {
        for (const font of fonts) font.destroy()
        text.destroy()
        list.destroy()
        beforePixmap.destroy()
        afterPixmap.destroy()
        for (const item of annotations) item.destroy()
        before.destroy()
        after.destroy()
        original.destroy()
        saved.destroy()
      }
    }, { moduleUrl: sourceUrl('node_modules/mupdf/dist/mupdf.js'), fixture })
    expect(savedLayout.renderedFontSize).toBeCloseTo(fontSize, 3)
    expect(savedLayout.firstBaseline).toBeCloseTo(60, 2)
    expect(savedLayout.contents).toBe(replacementText)
    expect(savedLayout.redRulePixels).toBeGreaterThan(0)
    expect(savedLayout.changedBelowBox).toBe(0)
  })
}

function buildMultiPagePdfBase64(pageCount: number, prefix?: string): string {
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  const kidRefs: string[] = []
  for (let i = 0; i < pageCount; i += 1) {
    const pageObjNum = objects.length + 1
    const contentObjNum = pageObjNum + 1
    kidRefs.push(`${pageObjNum} 0 R`)
    const content = prefix
      ? `BT /F1 14 Tf 40 340 Td (${`${prefix} ${i + 1}`.replace(/[()\\]/g, '\\$&')}) Tj ET`
      : [
          `BT /F1 16 Tf 36 360 Td (Page ${i + 1} Heading Marker) Tj ET`,
          `BT /F1 11 Tf 36 320 Td (Dense scroll stress body line alpha for page ${i + 1}) Tj ET`,
          `BT /F1 11 Tf 36 296 Td (Dense scroll stress body line beta for page ${i + 1}) Tj ET`,
        ].join('\n')
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjNum} 0 R >>`,
    )
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`)
  }
  objects[1] = `<< /Type /Pages /Kids [${kidRefs.join(' ')}] /Count ${pageCount} >>`
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((objectBody, index) => {
    offsets[index] = pdf.length
    pdf += `${index + 1} 0 obj\n${objectBody}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  const bytes = new TextEncoder().encode(pdf)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

test('MuPDF worker trims store during extractText, caps warm worker recycling, and clears warm pool on last PDF tab close', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(120_000))
  await installPdfDesktopMock(page, buildTextPdfBase64('Single Tab PDF'))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.setViewportSize({ width: 1_000, height: 800 })
  await page.goto('/?session=pdf')

  // Wait for the PDF tab to finish opening and rendering so the worker is active.
  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })

  // 1. Closing the last PDF tab must clear MuPdfWorkerClient.hasWarmWorker promptly.
  const tabCloseButton = page.getByTestId('shell-document-tab-bar').locator('[role="tab"] button').first()
  await expect(tabCloseButton).toBeVisible()
  await tabCloseButton.click()
  await expect(page.getByTestId('shell-document-tab-bar')).toHaveCount(0)

  await expect.poll(async () => page.evaluate(async ({ clientUrl }) => {
    const { MuPdfWorkerClient } = await import(clientUrl) as typeof import('../../src/lightweight-office/pdf/mupdf-client')
    return MuPdfWorkerClient.hasWarmWorker
  }, { clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts') })).toBe(false)

  // 2. Verify shrinkStore during multi-page extractText and memory/page/recycle caps in dispose().
  const metrics = await page.evaluate(async ({
    clientUrl,
    smallFixture,
    mediumFixture,
    heavyPageFixture,
  }) => {
    const { MuPdfWorkerClient } = await import(clientUrl) as typeof import('../../src/lightweight-office/pdf/mupdf-client')
    const decode = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer

    MuPdfWorkerClient.clearWarmPool()
    MuPdfWorkerClient.configureWarmPoolLimits(null)

    try {
      // 2a. Multi-page extractText triggers periodic shrinkStore and keeps healthy worker warm.
      const extractClient = MuPdfWorkerClient.acquire(`extract-${crypto.randomUUID()}`)
      await extractClient.open(decode(mediumFixture))
      const beforeShrinkCalls = extractClient.memoryStats.shrinkStoreCalls
      const extractedText = await extractClient.extractText()
      const afterShrinkCalls = extractClient.memoryStats.shrinkStoreCalls
      const reportedWasmBytes = extractClient.memoryStats.wasmMemoryBytes
      extractClient.dispose()
      const warmAfterHealthySmall = MuPdfWorkerClient.hasWarmWorker

      // 2b. Opening a heavy (>100 pages) PDF causes dispose() to terminate instead of parking.
      MuPdfWorkerClient.clearWarmPool()
      const heavyPagesClient = MuPdfWorkerClient.acquire(`heavy-pages-${crypto.randomUUID()}`)
      await heavyPagesClient.open(decode(heavyPageFixture))
      const heavyPageCount = heavyPagesClient.memoryStats.cumulativePageCount
      heavyPagesClient.dispose()
      const warmAfterHeavyPages = MuPdfWorkerClient.hasWarmWorker

      // 2c. Exceeding WASM memory threshold causes dispose() to terminate instead of parking.
      MuPdfWorkerClient.clearWarmPool()
      MuPdfWorkerClient.configureWarmPoolLimits({ maxWasmBytes: 1024 * 1024 })
      const wasmCapClient = MuPdfWorkerClient.acquire(`wasm-cap-${crypto.randomUUID()}`)
      await wasmCapClient.open(decode(smallFixture))
      const wasmBytesObserved = wasmCapClient.memoryStats.wasmMemoryBytes
      wasmCapClient.dispose()
      const warmAfterWasmCap = MuPdfWorkerClient.hasWarmWorker

      // 2d. Exceeding recycle cap causes dispose() to terminate instead of parking.
      MuPdfWorkerClient.clearWarmPool()
      MuPdfWorkerClient.configureWarmPoolLimits({ maxRecycles: 2 })
      const recycleStates: boolean[] = []
      for (let i = 0; i < 3; i++) {
        const client = MuPdfWorkerClient.acquire(`recycle-${i}-${crypto.randomUUID()}`)
        await client.open(decode(smallFixture))
        client.dispose()
        recycleStates.push(MuPdfWorkerClient.hasWarmWorker)
      }

      return {
        beforeShrinkCalls,
        afterShrinkCalls,
        reportedWasmBytes,
        extractedHasFirst: extractedText.includes('TrimPage 1'),
        extractedHasLast: extractedText.includes('TrimPage 25'),
        warmAfterHealthySmall,
        heavyPageCount,
        warmAfterHeavyPages,
        wasmBytesObserved,
        warmAfterWasmCap,
        recycleStates,
      }
    } finally {
      MuPdfWorkerClient.configureWarmPoolLimits(null)
      MuPdfWorkerClient.clearWarmPool()
    }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    smallFixture: buildTextPdfBase64('Small Invoice'),
    mediumFixture: buildMultiPagePdfBase64(25, 'TrimPage'),
    heavyPageFixture: buildMultiPagePdfBase64(105, 'HeavyPage'),
  })

  expect(metrics.extractedHasFirst).toBe(true)
  expect(metrics.extractedHasLast).toBe(true)
  expect(metrics.afterShrinkCalls - metrics.beforeShrinkCalls).toBeGreaterThanOrEqual(2)
  expect(metrics.reportedWasmBytes).toBeGreaterThan(0)
  expect(metrics.warmAfterHealthySmall).toBe(true)
  expect(metrics.heavyPageCount).toBe(105)
  expect(metrics.warmAfterHeavyPages).toBe(false)
  expect(metrics.wasmBytesObserved).toBeGreaterThan(1024 * 1024)
  expect(metrics.warmAfterWasmCap).toBe(false)
  expect(metrics.recycleStates).toEqual([true, true, false])
  expect(pageErrors).toEqual([])
})

test('rapid scroll bursts supersede off-screen renders and text layers without poisoning textLayerCache', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pageErrors: Error[] = []
  const consoleErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })

  const fixture50 = buildMultiPagePdfBase64(50)
  await installPdfDesktopMock(page, fixture50)
  await page.setViewportSize({ width: 1_000, height: 800 })
  await page.goto('/?session=pdf')

  // 1. Direct worker-client burst check: verify queued off-screen render & loadTextLayer jobs
  // are evicted before WASM execution and revisiting a canceled page retries cleanly.
  const workerBurst = await page.evaluate(async ({ clientUrl, fixture, stepTimeoutMs }) => {
    const { MuPdfWorkerClient } = await import(clientUrl) as typeof import('../../src/lightweight-office/pdf/mupdf-client')
    const source = Uint8Array.from(atob(fixture), (c) => c.charCodeAt(0)).buffer
    const client = new MuPdfWorkerClient(`scroll-burst-${crypto.randomUUID()}`)
    let degradedCount = 0
    client.onDegraded(() => { degradedCount += 1 })
    const settledOrder: string[] = []
    const canceledRenders: number[] = []
    const canceledLayers: number[] = []
    try {
      await client.open(source)
      // Simulate rapid scroll burst across 40 intermediate pages followed by landing on page 49.
      const intermediatePromises: Promise<unknown>[] = []
      for (let p = 0; p < 40; p += 1) {
        intermediatePromises.push(
          client.render(p, 480, 0, { priority: 'high', epoch: 1 })
            .then(() => { settledOrder.push(`render:${p}`) })
            .catch((err: { code?: string }) => {
              if (err?.code === 'render-superseded') canceledRenders.push(p)
              else throw err
            }),
        )
        intermediatePromises.push(
          client.loadTextLayer(p, 'high')
            .then(() => { settledOrder.push(`layer:${p}`) })
            .catch((err: { code?: string }) => {
              if (err?.code === 'text-layer-cancelled') canceledLayers.push(p)
              else throw err
            }),
        )
      }
      // Viewport settles on pages 48-49: cancel off-screen renders and text layers.
      client.cancelRenders({ keepPages: [48, 49], minEpoch: 1 })
      client.cancelTextLayers({ keepPages: [48, 49] })

      const finalRender = client.render(49, 480, 0, { priority: 'high', epoch: 1 }).then((res) => {
        settledOrder.push('render:49')
        return res
      })
      const finalLayer = client.loadTextLayer(49, 'high').then((layer) => {
        settledOrder.push('layer:49')
        return layer
      })

      await Promise.race([
        Promise.all([...intermediatePromises, finalRender, finalLayer]),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('scroll burst timed out')), stepTimeoutMs)),
      ])

      const finalLayerData = await finalLayer
      // Revisit an intermediate page whose loadTextLayer was canceled: textLayerCache must not be poisoned.
      const canceledPage = canceledLayers[canceledLayers.length - 1] ?? 20
      const retriedLayer = await client.loadTextLayer(canceledPage, 'high')
      return {
        canceledRenderCount: canceledRenders.length,
        canceledLayerCount: canceledLayers.length,
        degradedCount,
        isDegraded: client.isDegraded,
        finalPageText: finalLayerData.lines.map((l) => l.text).join(' '),
        retriedPage: retriedLayer.pageIndex,
        retriedPageText: retriedLayer.lines.map((l) => l.text).join(' '),
        settledOrder,
      }
    } finally {
      client.dispose()
    }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    fixture: fixture50,
    stepTimeoutMs: e2eStepTimeout(),
  })

  expect(workerBurst.canceledRenderCount).toBeGreaterThanOrEqual(35)
  expect(workerBurst.canceledLayerCount).toBeGreaterThanOrEqual(35)
  expect(workerBurst.degradedCount).toBe(0)
  expect(workerBurst.isDegraded).toBe(false)
  expect(workerBurst.finalPageText).toContain('Page 50 Heading Marker')
  expect(workerBurst.retriedPageText).toContain(`Page ${workerBurst.retriedPage + 1} Heading Marker`)

  // 2. Real PdfViewer UI rapid scroll across 50 pages: land on page 50, verify render & text layer,
  // then scroll back to page 20 and verify its text layer loads cleanly.
  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })
  await page.evaluate(async () => {
    const scroller = document.querySelector('[data-page-num="1"]')?.closest('.overflow-auto') as HTMLElement | null
    if (!scroller) throw new Error('PDF scroller not found')
    const maxScroll = scroller.scrollHeight - scroller.clientHeight
    // Rapidly drag across 12 intermediate scroll stops down to the bottom (page 50).
    for (let step = 1; step <= 12; step += 1) {
      scroller.scrollTop = Math.round((maxScroll * step) / 12)
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))
    }
  })

  await expect(page.locator('[data-page-num="50"] canvas')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('pdf-text-layer-49')).toBeAttached({ timeout: 20_000 })
  await expect(page.getByTestId('pdf-text-layer-49')).toContainText('Page 50 Heading Marker')

  // Scroll back to an intermediate page (page 20) to verify textLayerCache is never poisoned.
  await page.locator('[data-page-num="20"]').scrollIntoViewIfNeeded()
  await expect(page.locator('[data-page-num="20"] canvas')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('pdf-text-layer-19')).toBeAttached({ timeout: 20_000 })
  await expect(page.getByTestId('pdf-text-layer-19')).toContainText('Page 20 Heading Marker')

  expect(pageErrors).toEqual([])
  expect(consoleErrors.filter((line) => line.includes('worker-degraded') || line.includes('request-timeout'))).toEqual([])
})

test('ephemeral save worker isolates unencrypted save optimization and preserves live undo/redo', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await installPdfDesktopMock(page, buildTextPdfBase64('Ephemeral Save Baseline'))
  await page.goto('/?session=pdf')

  const result = await page.evaluate(async ({ clientUrl, fixture }) => {
    const { MuPdfWorkerClient } = await import(clientUrl) as typeof import('../../src/lightweight-office/pdf/mupdf-client')
    const decode = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer

    MuPdfWorkerClient.clearWarmPool()
    MuPdfWorkerClient.configureWarmPoolLimits(null)
    MuPdfWorkerClient.configureEphemeralSaveThreshold(0)

    const client = MuPdfWorkerClient.acquire(`ephemeral-e2e-${crypto.randomUUID()}`)
    try {
      await client.open(decode(fixture))
      const noteId = crypto.randomUUID()
      const edited = await client.upsertText({
        id: noteId,
        type: 'text',
        pageIndex: 0,
        rect: { x: 0.1, y: 0.2, width: 0.6, height: 0.15 },
        text: 'Saved via ephemeral worker',
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 14,
        underline: false,
        color: '#112233',
      })
      const saved = await client.save()
      const postSaveWasmBytes = client.memoryStats.lastSaveWasmMemoryBytes
      const shrinkCallsAfterSave = client.memoryStats.shrinkStoreCalls

      // Live undo/redo must still work after ephemeral save.
      const undone = await client.undo()
      const redone = await client.redo()

      // Verify saved bytes reopen cleanly with the persisted annotation.
      const verifier = new MuPdfWorkerClient(`ephemeral-verify-${crypto.randomUUID()}`)
      let reopenedText = ''
      try {
        const reopened = await verifier.open(saved.data)
        const annot = reopened.annotations.find((item) => item.id === noteId)
        reopenedText = annot?.type === 'text' ? annot.text : ''
      } finally {
        verifier.dispose()
      }

      // Enforce warm cap based on post-save wasmMemoryBytes.
      MuPdfWorkerClient.configureWarmPoolLimits({ maxWasmBytes: Math.max(1, postSaveWasmBytes - 1) })
      const exceedsAfterTightCap = client.exceedsWarmCap
      client.dispose()
      const warmAfterTightCap = MuPdfWorkerClient.hasWarmWorker

      return {
        editedCanUndo: edited.canUndo,
        postSaveWasmBytes,
        shrinkCallsAfterSave,
        undoneCount: undone.annotations.length,
        redoneCount: redone.annotations.length,
        reopenedText,
        exceedsAfterTightCap,
        warmAfterTightCap,
      }
    } finally {
      client.dispose()
      MuPdfWorkerClient.configureEphemeralSaveThreshold(null)
      MuPdfWorkerClient.configureWarmPoolLimits(null)
      MuPdfWorkerClient.clearWarmPool()
    }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    fixture: buildTextPdfBase64('Ephemeral Save Baseline'),
  })

  expect(result.editedCanUndo).toBe(true)
  expect(result.postSaveWasmBytes).toBeGreaterThan(0)
  expect(result.shrinkCallsAfterSave).toBeGreaterThanOrEqual(2)
  expect(result.undoneCount).toBe(0)
  expect(result.redoneCount).toBe(1)
  expect(result.reopenedText).toBe('Saved via ephemeral worker')
  expect(result.exceedsAfterTightCap).toBe(true)
  expect(result.warmAfterTightCap).toBe(false)
  expect(pageErrors).toEqual([])
})

test('PDF Browse mode supports AI undo/redo, in-place save checkpoint, active AI run continuity, and atomic batchReplaceText', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))

  const twoPageFixture = buildMultiPagePdfBase64(2, 'Alpha Item')
  await installPdfDesktopMock(page, twoPageFixture)
  await page.setViewportSize({ width: 1_100, height: 820 })
  await page.goto('/?session=pdf')

  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('pdf-edit-mode')).toHaveAttribute('aria-pressed', 'false')
  // Initially in Browse mode with zero edit history: Undo/Redo buttons are hidden.
  await expect(page.getByTestId('pdf-edit-undo')).toHaveCount(0)
  await expect(page.getByTestId('pdf-edit-redo')).toHaveCount(0)

  const { bridgeUrl, storeUrl } = await page.evaluate(() => {
    const names = performance.getEntriesByType('resource').map((entry) => entry.name)
    const bridgeUrl = names.find((name) => name.includes('lightweight-office/agent/document-bridge.ts'))
    const storeUrl = names.find((name) => name.includes('stores/editor.store.ts'))
    if (!bridgeUrl || !storeUrl) {
      throw new Error(`Could not resolve live module URLs: bridge=${bridgeUrl}, store=${storeUrl}`)
    }
    return { bridgeUrl, storeUrl }
  })

  await expect.poll(() => page.evaluate(async ({ bridgeUrl }) => {
    const { documentBridge } = await import(bridgeUrl) as typeof import('../../src/lightweight-office/agent/document-bridge')
    return documentBridge.getState().kind
  }, { bridgeUrl })).toBe('pdf')

  // Start an active AI run and perform an annotation insert + multi-match replaceText(all: true) in Browse mode.
  const aiEdits = await page.evaluate(async ({ bridgeUrl }) => {
    const { documentBridge } = await import(bridgeUrl) as typeof import('../../src/lightweight-office/agent/document-bridge')
    documentBridge.beginRun('pdf-browse-run', '/mock/editable.pdf')
    const inserted = await documentBridge.execute({
      action: 'insertText',
      runId: 'pdf-browse-run',
      text: 'Alpha Note',
      position: 'end',
    })
    const replaced = await documentBridge.execute({
      action: 'replaceText',
      runId: 'pdf-browse-run',
      search: 'Alpha',
      replace: 'Beta',
      all: true,
    })
    const readAfter = await documentBridge.execute({
      action: 'readDocument',
      runId: 'pdf-browse-run',
    })
    return { inserted, replaced, readAfter }
  }, { bridgeUrl })

  expect((aiEdits.inserted as { success: boolean }).success).toBe(true)
  expect((aiEdits.replaced as { success: boolean; replaced?: number }).success).toBe(true)
  expect((aiEdits.replaced as { replaced?: number }).replaced).toBe(3)
  expect((aiEdits.readAfter as { content?: string }).content).toContain('Beta Item 1')
  expect((aiEdits.readAfter as { content?: string }).content).toContain('Beta Item 2')
  expect((aiEdits.readAfter as { content?: string }).content).toContain('Beta Note')

  // Still in Browse mode: Undo/Redo buttons are now visible, Undo is enabled, edit-only tools stay hidden.
  await expect(page.getByTestId('pdf-edit-mode')).toHaveAttribute('aria-pressed', 'false')
  await expect(page.getByTestId('pdf-edit-undo')).toBeVisible()
  await expect(page.getByTestId('pdf-edit-undo')).toBeEnabled()
  await expect(page.getByTestId('pdf-edit-redo')).toBeVisible()
  await expect(page.getByTestId('pdf-edit-redo')).toBeDisabled()
  await expect(page.getByTestId('pdf-tool-text')).toHaveCount(0)
  await expect(page.locator('[data-page-num="1"]')).toContainText('Beta Item 1')
  await expect(page.locator('[data-page-num="2"]')).toContainText('Beta Item 2')

  const readViaBridge = (runId?: string) => page.evaluate(async ({ bridgeUrl, activeRunId }) => {
    const { documentBridge } = await import(bridgeUrl) as typeof import('../../src/lightweight-office/agent/document-bridge')
    return await documentBridge.execute({
      action: 'readDocument',
      ...(activeRunId ? { runId: activeRunId } : {}),
    }) as {
      success: boolean
      stale?: boolean
      error?: string
      content?: string
    }
  }, { bridgeUrl, activeRunId: runId })

  await page.evaluate(async ({ bridgeUrl }) => {
    const { documentBridge } = await import(bridgeUrl) as typeof import('../../src/lightweight-office/agent/document-bridge')
    documentBridge.endRun('pdf-browse-run')
  }, { bridgeUrl })

  // One Ctrl+Z in Browse mode reverts ALL 3 matches from the atomic batchReplaceText.
  await page.keyboard.press('Control+z')
  await expect(page.locator('[data-page-num="1"]')).toContainText('Alpha Item 1')
  await expect(page.locator('[data-page-num="2"]')).toContainText('Alpha Item 2')
  await expect(page.getByTestId('pdf-edit-redo')).toBeEnabled()
  const afterBrowseUndo = await readViaBridge()
  expect(afterBrowseUndo.success).toBe(true)
  expect(afterBrowseUndo.content).toContain('Alpha Item 1')
  expect(afterBrowseUndo.content).toContain('Alpha Item 2')
  expect(afterBrowseUndo.content).toContain('Alpha Note')

  // Ctrl+Y in Browse mode reapplies all 3 matches cleanly.
  await page.keyboard.press('Control+y')
  await expect(page.locator('[data-page-num="1"]')).toContainText('Beta Item 1')
  await expect(page.locator('[data-page-num="2"]')).toContainText('Beta Item 2')
  await expect(page.getByTestId('pdf-edit-redo')).toBeDisabled()
  const afterBrowseRedo = await readViaBridge()
  expect(afterBrowseRedo.content).toContain('Beta Note')

  const readDirty = () => page.evaluate(async ({ storeUrl }) => {
    const { useEditorStore } = await import(storeUrl) as typeof import('../../src/stores/editor.store')
    return useEditorStore.getState().isDirty
  }, { storeUrl })

  expect(await readDirty()).toBe(true)

  // Start an active AI run before in-place Ctrl+S to verify save does not invalidate the run target.
  await page.evaluate(async ({ bridgeUrl }) => {
    const { documentBridge } = await import(bridgeUrl) as typeof import('../../src/lightweight-office/agent/document-bridge')
    documentBridge.beginRun('pdf-inplace-save-run', '/mock/editable.pdf')
  }, { bridgeUrl })

  // In-place Ctrl+S: must NOT reload worker, must clear dirty, must keep Undo enabled and active AI run alive.
  const readsBeforeSave = await page.evaluate(() => (
    window as unknown as { __WAE_PDF_READ_COUNT__: number }
  ).__WAE_PDF_READ_COUNT__)
  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => (
    window as unknown as { __WAE_PDF_SAVE_COUNT__: number }
  ).__WAE_PDF_SAVE_COUNT__)).toBe(1)
  await expect.poll(readDirty).toBe(false)
  expect(await page.evaluate(() => (
    window as unknown as { __WAE_PDF_READ_COUNT__: number }
  ).__WAE_PDF_READ_COUNT__)).toBe(readsBeforeSave)
  await expect(page.getByTestId('pdf-edit-undo')).toBeEnabled()

  // Active AI run continues seamlessly across in-place save without STALE_DOCUMENT_TARGET.
  const postSaveAiRead = await readViaBridge('pdf-inplace-save-run')
  expect(postSaveAiRead.success).toBe(true)
  expect(postSaveAiRead.stale).not.toBe(true)
  expect(postSaveAiRead.error).toBeUndefined()
  expect(postSaveAiRead.content).toContain('Beta Item 1')
  expect(postSaveAiRead.content).toContain('Beta Note')

  await page.evaluate(async ({ bridgeUrl }) => {
    const { documentBridge } = await import(bridgeUrl) as typeof import('../../src/lightweight-office/agent/document-bridge')
    documentBridge.endRun('pdf-inplace-save-run')
  }, { bridgeUrl })

  // Post-save Ctrl+Z marks dirty again; Ctrl+Y back to saved journal position clears dirty.
  await page.keyboard.press('Control+z')
  await expect(page.locator('[data-page-num="1"]')).toContainText('Alpha Item 1')
  await expect.poll(readDirty).toBe(true)

  await page.keyboard.press('Control+y')
  await expect(page.locator('[data-page-num="1"]')).toContainText('Beta Item 1')
  await expect.poll(readDirty).toBe(false)

  // Direct worker check: simulated mid-batch failure rolls back via abandonOperation and leaves canRedo === false.
  const workerRollback = await page.evaluate(async ({ clientUrl, fixture }) => {
    const { MuPdfWorkerClient } = await import(clientUrl) as typeof import('../../src/lightweight-office/pdf/mupdf-client')
    const source = Uint8Array.from(atob(fixture), (c) => c.charCodeAt(0)).buffer
    const client = new MuPdfWorkerClient(`batch-rollback-${crypto.randomUUID()}`)
    try {
      await client.open(source)
      let errorCode = ''
      try {
        await client.batchReplaceText([
          {
            kind: 'annotation',
            annotation: {
              id: crypto.randomUUID(),
              type: 'text',
              pageIndex: 0,
              rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.1 },
              text: 'Should be abandoned',
              font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
              fontSize: 12,
              underline: false,
              color: '#000000',
            },
          },
          {
            kind: 'body',
            pageIndex: 99,
            redactionRect: { x: 0.1, y: 0.2, width: 0.4, height: 0.1 },
            annotation: {
              id: crypto.randomUUID(),
              type: 'text',
              pageIndex: 99,
              rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.1 },
              text: 'Out of range page',
              font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
              fontSize: 12,
              underline: false,
              color: '#000000',
            },
          },
        ])
      } catch (err) {
        errorCode = (err as { code?: string })?.code ?? String(err)
      }
      let undoErrorCode = ''
      try {
        await client.undo()
      } catch (err) {
        undoErrorCode = (err as { code?: string })?.code ?? String(err)
      }
      const after = await client.redo()
      return {
        errorCode,
        undoErrorCode,
        annotationCount: after.annotations.length,
        canUndo: after.canUndo,
        canRedo: after.canRedo,
        dirty: after.dirty,
      }
    } finally {
      client.dispose()
    }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    fixture: twoPageFixture,
  })

  expect(workerRollback.errorCode).toBe('invalid-page')
  expect(workerRollback.undoErrorCode).toBe('nothing-to-undo')
  expect(workerRollback.annotationCount).toBe(0)
  expect(workerRollback.canUndo).toBe(false)
  expect(workerRollback.canRedo).toBe(false)
  expect(workerRollback.dirty).toBe(false)
  expect(pageErrors).toEqual([])
})

test('replaceBodyText preserves overlapping WAE notes, stamps, and unrelated pending Redact annotations across undo/redo', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.addInitScript(() => {
    let callbackId = 0
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return { mainDirectory: null, currentDirectory: null, recentDirectories: [], openFiles: [], activeFile: null }
      }
      if (command === 'files_list' || command === 'files_search' || command === 'files_get_recent') return []
      if (['agents_list', 'agents_conversations_list', 'providers_list', 'documents_list_fonts'].includes(command)) return []
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (command === 'providers_auth_status') return {}
      if (command === 'app_take_startup_files' || command === 'app_take_recovery_notices') return []
      if (command === 'app_dialog_confirm') return false
      if (command === 'app_dialog_alert') return { success: true }
      if (command === 'files_session_save') return null
      if (command === 'documents_set_current_file' || command === 'documents_set_open_files') return { success: true }
      return null
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback() {
          callbackId += 1
          return callbackId
        },
        unregisterCallback() {},
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  })
  await page.goto('/')

  const result = await page.evaluate(async ({ clientUrl, mupdfUrl, stepTimeoutMs }) => {
    const withTimeout = <T,>(label: string, promise: Promise<T>, onTimeout?: () => void): Promise<T> => {
      let timer = 0
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => {
          try { onTimeout?.() } catch { /* ignore */ }
          reject(new Error(`${label} timed out after ${stepTimeoutMs}ms`))
        }, stepTimeoutMs)
      })
      return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timer))
    }

    const { MuPdfWorkerClient } = await import(clientUrl) as typeof import('../../src/lightweight-office/pdf/mupdf-client')
    const { default: mupdf } = await import(mupdfUrl) as typeof import('mupdf')

    // Build a 3-line PDF with an unrelated pending Redact annotation on Line 3.
    const doc = new mupdf.PDFDocument()
    const font = new mupdf.Font('Helvetica')
    const fontRef = doc.addSimpleFont(font)
    const resources = doc.newDictionary()
    const fonts = doc.newDictionary()
    fonts.put('F1', fontRef)
    resources.put('Font', fonts)
    const content = [
      'BT /F1 16 Tf 40 340 Td (Line 1 Target) Tj ET',
      'BT /F1 16 Tf 40 280 Td (Line 2 Middle) Tj ET',
      'BT /F1 16 Tf 40 220 Td (Line 3 Unrelated) Tj ET',
    ].join('\n')
    const pageObj = doc.addPage([0, 0, 300, 400], 0, resources, content)
    doc.insertPage(-1, pageObj)
    const setupPage = doc.loadPage(0)
    const pendingRedact = setupPage.createAnnotation('Redact')
    pendingRedact.setRect([30, 160, 260, 200])
    pendingRedact.update()
    pendingRedact.destroy()
    setupPage.destroy()
    const initialBuf = doc.saveToBuffer('compress=yes')
    const initialBytes = new Uint8Array(initialBuf.asUint8Array())
    const initialArrayBuffer = initialBytes.slice().buffer
    initialBuf.destroy()
    doc.destroy()

    // Create a tiny valid PNG for a WAE Stamp annotation
    const pm = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 4, 4], false)
    pm.clear(180)
    const pngBytes = new Uint8Array(pm.asPNG())
    pm.destroy()

    const client = new MuPdfWorkerClient(`isolate-body-${crypto.randomUUID()}`)
    const disposeClient = () => client.dispose()
    try {
      await withTimeout('open', client.open(initialArrayBuffer), disposeClient)
      const beforeLayer = await withTimeout('before layer', client.loadTextLayer(0), disposeClient)
      const line1 = beforeLayer.lines.find((line) => line.text.includes('Line 1 Target'))!

      const noteId = crypto.randomUUID()
      const stampId = crypto.randomUUID()
      const replacedId = crypto.randomUUID()

      // Place an overlapping WAE FreeText note directly over Line 1
      await withTimeout('upsert note', client.upsertText({
        id: noteId,
        type: 'text',
        pageIndex: 0,
        rect: { x: line1.x, y: line1.y, width: Math.max(line1.width, 0.4), height: Math.max(line1.height, 0.1) },
        text: 'Overlapping WAE Note',
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 12,
        underline: false,
        color: '#0F6CBD',
      }), disposeClient)

      // Also place an overlapping WAE Stamp annotation over Line 1
      await withTimeout('create stamp', client.createImage({
        id: stampId,
        type: 'image',
        pageIndex: 0,
        rect: { x: line1.x, y: line1.y, width: 0.2, height: 0.1 },
        mimeType: 'image/png',
      }, pngBytes.slice().buffer), disposeClient)

      // Replace Line 1 body text
      const replaced = await withTimeout('replaceBodyText', client.replaceBodyText(0, line1, {
        id: replacedId,
        type: 'text',
        pageIndex: 0,
        rect: { x: line1.x, y: line1.y, width: line1.width, height: line1.height },
        text: 'Line 1 Updated',
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: line1.fontSize ?? 16,
        underline: false,
        color: '#000000',
      }), disposeClient)

      client.invalidateTextLayer(0)
      const afterLayer = await withTimeout('after layer', client.loadTextLayer(0), disposeClient)
      const savedAfterReplace = await withTimeout('save after replace', client.save(), disposeClient)

      // Inspect raw saved PDF to verify unrelated Redact annotation, /AP, /WAE, and order
      const inspectDoc = new mupdf.PDFDocument(new Uint8Array(savedAfterReplace.data))
      const inspectPage = inspectDoc.loadPage(0)
      const rawAnnots = inspectPage.getAnnotations()
      const rawAnnotSummary = rawAnnots.map((annot) => {
        const obj = annot.getObject()
        const ap = obj.get('AP')
        const wae = obj.get('WAE')
        const entry = {
          type: annot.getType(),
          name: annot.getName(),
          hasAP: !ap.isNull(),
          hasWAE: !wae.isNull(),
        }
        wae.destroy()
        ap.destroy()
        obj.destroy()
        return entry
      })
      rawAnnots.forEach((a) => a.destroy())
      inspectPage.destroy()
      inspectDoc.destroy()

      // Undo and verify exact prior state (Line 1 restored, replacement removed, note & stamp & line 3 intact)
      const undone = await withTimeout('undo', client.undo(), disposeClient)
      client.invalidateTextLayer(0)
      const undoLayer = await withTimeout('undo layer', client.loadTextLayer(0), disposeClient)

      // Redo and verify replacement re-applied with note & stamp & line 3 intact
      const redone = await withTimeout('redo', client.redo(), disposeClient)
      client.invalidateTextLayer(0)
      const redoLayer = await withTimeout('redo layer', client.loadTextLayer(0), disposeClient)

      return {
        keptNote: replaced.annotations.some((a) => a.id === noteId && a.type === 'text' && a.text === 'Overlapping WAE Note'),
        keptStamp: replaced.annotations.some((a) => a.id === stampId && a.type === 'image'),
        hasReplacement: replaced.annotations.some((a) => a.id === replacedId && a.type === 'text' && a.text === 'Line 1 Updated'),
        keptLine3: afterLayer.lines.some((line) => line.text.includes('Line 3 Unrelated')),
        removedLine1: !afterLayer.lines.some((line) => line.text.includes('Line 1 Target')),
        rawAnnotSummary,
        undoRestoredLine1: undoLayer.lines.some((line) => line.text.includes('Line 1 Target')),
        undoKeptLine3: undoLayer.lines.some((line) => line.text.includes('Line 3 Unrelated')),
        undoKeptNote: undone.annotations.some((a) => a.id === noteId),
        undoKeptStamp: undone.annotations.some((a) => a.id === stampId),
        undoRemovedReplacement: !undone.annotations.some((a) => a.id === replacedId),
        redoRemovedLine1: !redoLayer.lines.some((line) => line.text.includes('Line 1 Target')),
        redoKeptLine3: redoLayer.lines.some((line) => line.text.includes('Line 3 Unrelated')),
        redoKeptNote: redone.annotations.some((a) => a.id === noteId),
        redoHasReplacement: redone.annotations.some((a) => a.id === replacedId),
      }
    } finally {
      client.dispose()
    }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    mupdfUrl: sourceUrl('node_modules/mupdf/dist/mupdf.js'),
    stepTimeoutMs: e2eStepTimeout(),
  })

  expect(result.keptNote).toBe(true)
  expect(result.keptStamp).toBe(true)
  expect(result.hasReplacement).toBe(true)
  expect(result.keptLine3).toBe(true)
  expect(result.removedLine1).toBe(true)
  expect(result.rawAnnotSummary.map((a) => a.type)).toEqual(['Redact', 'FreeText', 'Stamp', 'FreeText'])
  expect(result.rawAnnotSummary[1].hasAP).toBe(true)
  expect(result.rawAnnotSummary[1].hasWAE).toBe(true)
  expect(result.rawAnnotSummary[2].hasAP).toBe(true)
  expect(result.rawAnnotSummary[2].hasWAE).toBe(true)
  expect(result.undoRestoredLine1).toBe(true)
  expect(result.undoKeptLine3).toBe(true)
  expect(result.undoKeptNote).toBe(true)
  expect(result.undoKeptStamp).toBe(true)
  expect(result.undoRemovedReplacement).toBe(true)
  expect(result.redoRemovedLine1).toBe(true)
  expect(result.redoKeptLine3).toBe(true)
  expect(result.redoKeptNote).toBe(true)
  expect(result.redoHasReplacement).toBe(true)
  expect(pageErrors).toEqual([])
})

test('deletePageImage removes only the selected overlapping image while keeping the other image and WAE note across undo/redo', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.addInitScript(() => {
    let callbackId = 0
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return { mainDirectory: null, currentDirectory: null, recentDirectories: [], openFiles: [], activeFile: null }
      }
      if (command === 'files_list' || command === 'files_search' || command === 'files_get_recent') return []
      if (['agents_list', 'agents_conversations_list', 'providers_list', 'documents_list_fonts'].includes(command)) return []
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (command === 'providers_auth_status') return {}
      if (command === 'app_take_startup_files' || command === 'app_take_recovery_notices') return []
      if (command === 'app_dialog_confirm') return false
      if (command === 'app_dialog_alert') return { success: true }
      if (command === 'files_session_save') return null
      if (command === 'documents_set_current_file' || command === 'documents_set_open_files') return { success: true }
      return null
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback() {
          callbackId += 1
          return callbackId
        },
        unregisterCallback() {},
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  })
  await page.goto('/')

  const result = await page.evaluate(async ({ clientUrl, mupdfUrl, stepTimeoutMs }) => {
    const withTimeout = <T,>(label: string, promise: Promise<T>, onTimeout?: () => void): Promise<T> => {
      let timer = 0
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => {
          try { onTimeout?.() } catch { /* ignore */ }
          reject(new Error(`${label} timed out after ${stepTimeoutMs}ms`))
        }, stepTimeoutMs)
      })
      return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timer))
    }

    const { MuPdfWorkerClient } = await import(clientUrl) as typeof import('../../src/lightweight-office/pdf/mupdf-client')
    const { default: mupdf } = await import(mupdfUrl) as typeof import('mupdf')

    // Build a PDF with 2 overlapping images (Im1 and Im2)
    const doc = new mupdf.PDFDocument()
    const pm1 = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 4, 4], false)
    pm1.clear(80)
    const img1 = new mupdf.Image(pm1)
    const imgRef1 = doc.addImage(img1)
    img1.destroy()
    pm1.destroy()

    const pm2 = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 4, 4], false)
    pm2.clear(200)
    const img2 = new mupdf.Image(pm2)
    const imgRef2 = doc.addImage(img2)
    img2.destroy()
    pm2.destroy()

    const resources = doc.newDictionary()
    const xobjects = doc.newDictionary()
    xobjects.put('Im1', imgRef1)
    xobjects.put('Im2', imgRef2)
    resources.put('XObject', xobjects)

    const content = [
      'q 100 0 0 80 40 100 cm /Im1 Do Q',
      'q 100 0 0 80 80 120 cm /Im2 Do Q',
    ].join('\n')

    const pageObj = doc.addPage([0, 0, 300, 400], 0, resources, content)
    doc.insertPage(-1, pageObj)
    const buf = doc.saveToBuffer('compress=yes')
    const bytes = new Uint8Array(buf.asUint8Array()).slice().buffer
    buf.destroy()
    doc.destroy()

    const client = new MuPdfWorkerClient(`isolate-img-${crypto.randomUUID()}`)
    const disposeClient = () => client.dispose()
    try {
      await withTimeout('open', client.open(bytes), disposeClient)
      const beforeLayer = await withTimeout('before layer', client.loadTextLayer(0), disposeClient)
      const [imgRect1, imgRect2] = beforeLayer.images

      const noteId = crypto.randomUUID()
      // Add an overlapping WAE FreeText note on top of both images
      await withTimeout('upsert note', client.upsertText({
        id: noteId,
        type: 'text',
        pageIndex: 0,
        rect: { x: imgRect1.x, y: imgRect1.y, width: 0.35, height: 0.15 },
        text: 'Image Overlay Note',
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 12,
        underline: false,
        color: '#0F6CBD',
      }), disposeClient)

      // Delete only Im1
      const deleted = await withTimeout('deletePageImage', client.deletePageImage(0, imgRect1), disposeClient)
      client.invalidateTextLayer(0)
      const afterLayer = await withTimeout('after layer', client.loadTextLayer(0), disposeClient)

      // Undo -> both images + note restored
      const undone = await withTimeout('undo', client.undo(), disposeClient)
      client.invalidateTextLayer(0)
      const undoLayer = await withTimeout('undo layer', client.loadTextLayer(0), disposeClient)

      // Redo -> only Im2 + note remain
      const redone = await withTimeout('redo', client.redo(), disposeClient)
      client.invalidateTextLayer(0)
      const redoLayer = await withTimeout('redo layer', client.loadTextLayer(0), disposeClient)

      // Save and reopen
      const saved = await withTimeout('save', client.save(), disposeClient)
      client.dispose()

      const reopenedClient = new MuPdfWorkerClient(`isolate-img-reopen-${crypto.randomUUID()}`)
      try {
        const reopened = await withTimeout('reopen', reopenedClient.open(saved.data.slice(0)), () => reopenedClient.dispose())
        const reopenedLayer = await withTimeout('reopened layer', reopenedClient.loadTextLayer(0), () => reopenedClient.dispose())
        return {
          beforeImages: beforeLayer.images.length,
          remainingImages: afterLayer.images.length,
          remainingMatchesImg2: afterLayer.images.length === 1
            && Math.abs(afterLayer.images[0].x - imgRect2.x) < 0.01
            && Math.abs(afterLayer.images[0].y - imgRect2.y) < 0.01,
          keptNote: deleted.annotations.some((a) => a.id === noteId && a.type === 'text' && a.text === 'Image Overlay Note'),
          undoImages: undoLayer.images.length,
          undoKeptNote: undone.annotations.some((a) => a.id === noteId),
          redoImages: redoLayer.images.length,
          redoKeptNote: redone.annotations.some((a) => a.id === noteId),
          reopenedImages: reopenedLayer.images.length,
          reopenedKeptNote: reopened.annotations.some((a) => a.id === noteId),
        }
      } finally {
        reopenedClient.dispose()
      }
    } finally {
      client.dispose()
    }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    mupdfUrl: sourceUrl('node_modules/mupdf/dist/mupdf.js'),
    stepTimeoutMs: e2eStepTimeout(),
  })

  expect(result).toEqual({
    beforeImages: 2,
    remainingImages: 1,
    remainingMatchesImg2: true,
    keptNote: true,
    undoImages: 2,
    undoKeptNote: true,
    redoImages: 1,
    redoKeptNote: true,
    reopenedImages: 1,
    reopenedKeptNote: true,
  })
  expect(pageErrors).toEqual([])
})

test('deletePageImage handles nested Form XObject images safely (stashes annotations when non-overlapping, preserves non-target images when overlapping)', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.addInitScript(() => {
    let callbackId = 0
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return { mainDirectory: null, currentDirectory: null, recentDirectories: [], openFiles: [], activeFile: null }
      }
      if (command === 'files_list' || command === 'files_search' || command === 'files_get_recent') return []
      if (['agents_list', 'agents_conversations_list', 'providers_list', 'documents_list_fonts'].includes(command)) return []
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (command === 'providers_auth_status') return {}
      if (command === 'app_take_startup_files' || command === 'app_take_recovery_notices') return []
      if (command === 'app_dialog_confirm') return false
      if (command === 'app_dialog_alert') return { success: true }
      if (command === 'files_session_save') return null
      if (command === 'documents_set_current_file' || command === 'documents_set_open_files') return { success: true }
      return null
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback() {
          callbackId += 1
          return callbackId
        },
        unregisterCallback() {},
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  })
  await page.goto('/')

  const result = await page.evaluate(async ({ clientUrl, mupdfUrl, stepTimeoutMs }) => {
    const withTimeout = <T,>(label: string, promise: Promise<T>, onTimeout?: () => void): Promise<T> => {
      let timer = 0
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => {
          try { onTimeout?.() } catch { /* ignore */ }
          reject(new Error(`${label} timed out after ${stepTimeoutMs}ms`))
        }, stepTimeoutMs)
      })
      return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timer))
    }

    const { MuPdfWorkerClient } = await import(clientUrl) as typeof import('../../src/lightweight-office/pdf/mupdf-client')
    const { default: mupdf } = await import(mupdfUrl) as typeof import('mupdf')

    // Build a 2-page PDF:
    // Page 0: single image inside a Form XObject (non-overlapping -> safe stashed fallback)
    // Page 1: two overlapping images inside a Form XObject (must NOT silently delete both)
    const doc = new mupdf.PDFDocument()
    const pm1 = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 4, 4], false)
    pm1.clear(90)
    const img1 = new mupdf.Image(pm1)
    const imgRef1 = doc.addImage(img1)
    img1.destroy()
    pm1.destroy()

    const pm2 = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 4, 4], false)
    pm2.clear(210)
    const img2 = new mupdf.Image(pm2)
    const imgRef2 = doc.addImage(img2)
    img2.destroy()
    pm2.destroy()

    const makeForm = (streamText: string) => {
      const formRes = doc.newDictionary()
      const formXObjs = doc.newDictionary()
      formXObjs.put('Im1', imgRef1)
      formXObjs.put('Im2', imgRef2)
      formRes.put('XObject', formXObjs)
      const formDict = doc.newDictionary()
      formDict.put('Type', doc.newName('XObject'))
      formDict.put('Subtype', doc.newName('Form'))
      const bbox = doc.newArray()
      bbox.push(doc.newInteger(0))
      bbox.push(doc.newInteger(0))
      bbox.push(doc.newInteger(300))
      bbox.push(doc.newInteger(400))
      formDict.put('BBox', bbox)
      formDict.put('Resources', formRes)
      return doc.addStream(streamText, formDict)
    }

    const formSolo = makeForm('q 100 0 0 80 40 200 cm /Im1 Do Q')
    const res0 = doc.newDictionary()
    const x0 = doc.newDictionary()
    x0.put('Fm0', formSolo)
    res0.put('XObject', x0)
    doc.insertPage(-1, doc.addPage([0, 0, 300, 400], 0, res0, '/Fm0 Do'))

    const formOverlap = makeForm('q 100 0 0 80 40 200 cm /Im1 Do Q\nq 100 0 0 80 80 220 cm /Im2 Do Q')
    const res1 = doc.newDictionary()
    const x1 = doc.newDictionary()
    x1.put('Fm1', formOverlap)
    res1.put('XObject', x1)
    doc.insertPage(-1, doc.addPage([0, 0, 300, 400], 0, res1, '/Fm1 Do'))

    const buf = doc.saveToBuffer('compress=yes')
    const bytes = new Uint8Array(buf.asUint8Array()).slice().buffer
    buf.destroy()
    doc.destroy()

    const client = new MuPdfWorkerClient(`form-xobj-${crypto.randomUUID()}`)
    const disposeClient = () => client.dispose()
    try {
      await withTimeout('open', client.open(bytes), disposeClient)
      const layer0Before = await withTimeout('layer 0 before', client.loadTextLayer(0), disposeClient)
      const layer1Before = await withTimeout('layer 1 before', client.loadTextLayer(1), disposeClient)

      const note0Id = crypto.randomUUID()
      await withTimeout('note 0', client.upsertText({
        id: note0Id,
        type: 'text',
        pageIndex: 0,
        rect: { x: layer0Before.images[0].x, y: layer0Before.images[0].y, width: 0.35, height: 0.15 },
        text: 'Form Solo Note',
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 12,
        underline: false,
        color: '#0F6CBD',
      }), disposeClient)

      // Page 0: non-overlapping Form XObject image -> safe fallback removes image and keeps note
      const page0Deleted = await withTimeout('delete page 0 image', client.deletePageImage(0, layer0Before.images[0]), disposeClient)
      client.invalidateTextLayer(0)
      const layer0After = await withTimeout('layer 0 after', client.loadTextLayer(0), disposeClient)

      // Page 1: overlapping Form XObject images -> refuses silent deletion with image-not-isolatable
      let overlapErrorCode: string | null = null
      try {
        await withTimeout('delete page 1 image', client.deletePageImage(1, layer1Before.images[0]), disposeClient)
      } catch (err) {
        overlapErrorCode = (err as { code?: string }).code ?? 'unknown'
      }
      client.invalidateTextLayer(1)
      const layer1After = await withTimeout('layer 1 after', client.loadTextLayer(1), disposeClient)

      return {
        page0ImagesBefore: layer0Before.images.length,
        page0ImagesAfter: layer0After.images.length,
        page0KeptNote: page0Deleted.annotations.some((a) => a.id === note0Id),
        page1ImagesBefore: layer1Before.images.length,
        page1ImagesAfter: layer1After.images.length,
        overlapErrorCode,
      }
    } finally {
      client.dispose()
    }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    mupdfUrl: sourceUrl('node_modules/mupdf/dist/mupdf.js'),
    stepTimeoutMs: e2eStepTimeout(),
  })

  expect(result).toEqual({
    page0ImagesBefore: 1,
    page0ImagesAfter: 0,
    page0KeptNote: true,
    page1ImagesBefore: 2,
    page1ImagesAfter: 1,
    overlapErrorCode: null,
  })
  expect(pageErrors).toEqual([])
})

test('in-place save keeps live worker session, Edit Mode, selection, and immediate Undo/Redo', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installPdfDesktopMock(page)
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.setViewportSize({ width: 1_000, height: 800 })
  await page.goto('/?session=pdf')

  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })
  const initialReadCount = await page.evaluate(() => (
    (window as unknown as { __WAE_PDF_READ_COUNT__: number }).__WAE_PDF_READ_COUNT__
  ))
  expect(initialReadCount).toBeGreaterThanOrEqual(1)

  const editMode = page.getByTestId('pdf-edit-mode')
  const textTool = page.getByTestId('pdf-tool-text')
  const undoBtn = page.getByTestId('pdf-edit-undo')
  const redoBtn = page.getByTestId('pdf-edit-redo')

  await editMode.click()
  await expect(editMode).toHaveAttribute('aria-pressed', 'true')
  await textTool.click()
  await expect(textTool).toHaveAttribute('aria-pressed', 'true')

  const editPage = page.locator('[data-edit-page="0"]')
  await editPage.click({ position: { x: 100, y: 120 } })
  const annotation = page.locator('[data-annot-id]').first()
  const annotationText = annotation.locator('.pdf-annot-text')
  await expect(annotationText).toHaveAttribute('contenteditable', 'true')
  await annotationText.fill('Keep live worker after save')
  await annotationText.press('Tab')
  await expect(annotationText).toHaveText('Keep live worker after save')

  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_PDF_SAVE_COUNT__: number }).__WAE_PDF_SAVE_COUNT__
  ))).toBe(1)

  // Zero extra documents_read_file reloads; Edit Mode, active tool, selection, and undo stay intact.
  expect(await page.evaluate(() => (
    (window as unknown as { __WAE_PDF_READ_COUNT__: number }).__WAE_PDF_READ_COUNT__
  ))).toBe(initialReadCount)
  await expect(editMode).toHaveAttribute('aria-pressed', 'true')
  await expect(textTool).toHaveAttribute('aria-pressed', 'true')
  await expect(annotation).toBeVisible()
  await expect(undoBtn).toBeEnabled()

  // Immediate Undo of the saved edit works (text update then creation) and marks
  // the document dirty again so a follow-up Ctrl+S persists the undone state.
  await page.keyboard.press('Control+z')
  await expect(annotationText).not.toHaveText('Keep live worker after save')
  await expect(redoBtn).toBeEnabled()
  await page.keyboard.press('Control+z')
  await expect(page.locator('[data-annot-id]')).toHaveCount(0)

  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_PDF_SAVE_COUNT__: number }).__WAE_PDF_SAVE_COUNT__
  ))).toBe(2)
  expect(await page.evaluate(() => (
    (window as unknown as { __WAE_PDF_READ_COUNT__: number }).__WAE_PDF_READ_COUNT__
  ))).toBe(initialReadCount)

  // Redo restores the annotation and its text in the same live session.
  await page.keyboard.press('Control+y')
  await expect(page.locator('[data-annot-id]')).toHaveCount(1)
  await page.keyboard.press('Control+y')
  await expect(page.locator('.pdf-annot-text')).toHaveText('Keep live worker after save')
  expect(pageErrors).toEqual([])
})

test('saving an unlocked encrypted PDF in place does not re-prompt for password or clear the viewer', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const { default: mupdf } = await import('mupdf')
  const unlockCode = ['wae', 'pdf', 'test'].join('-')
  const sourceDoc = new mupdf.PDFDocument(Buffer.from(MINIMAL_PDF_BASE64, 'base64'))
  const saveOptions = [
    'encrypt=aes-256',
    `user-password=${unlockCode}`,
    `owner-password=${unlockCode}-owner`,
    'permissions=-1',
  ].join(',')
  const encryptedBuf = sourceDoc.saveToBuffer(saveOptions)
  const encryptedBase64 = Buffer.from(encryptedBuf.asUint8Array()).toString('base64')
  encryptedBuf.destroy()
  sourceDoc.destroy()

  await installPdfDesktopMock(page, encryptedBase64)
  await page.addInitScript((code) => {
    let promptCount = 0
    ;(window as unknown as { __WAE_PROMPT_COUNT__: number }).__WAE_PROMPT_COUNT__ = 0
    window.prompt = () => {
      promptCount += 1
      ;(window as unknown as { __WAE_PROMPT_COUNT__: number }).__WAE_PROMPT_COUNT__ = promptCount
      return code
    }
  }, unlockCode)

  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.setViewportSize({ width: 1_000, height: 800 })
  await page.goto('/?session=pdf')

  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })
  const initialReadCount = await page.evaluate(() => (
    (window as unknown as { __WAE_PDF_READ_COUNT__: number }).__WAE_PDF_READ_COUNT__
  ))
  expect(await page.evaluate(() => (
    (window as unknown as { __WAE_PROMPT_COUNT__: number }).__WAE_PROMPT_COUNT__
  ))).toBe(1)

  const editMode = page.getByTestId('pdf-edit-mode')
  await editMode.click()
  await page.getByTestId('pdf-tool-text').click()
  await page.locator('[data-edit-page="0"]').click({ position: { x: 100, y: 120 } })
  const annotationText = page.locator('[data-annot-id] .pdf-annot-text').first()
  await expect(annotationText).toHaveAttribute('contenteditable', 'true')
  await annotationText.fill('Encrypted in-place save')
  await annotationText.press('Tab')

  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_PDF_SAVE_COUNT__: number }).__WAE_PDF_SAVE_COUNT__
  ))).toBe(1)

  // Must not prompt again, must not reload from disk, and must stay in Edit Mode without error screen.
  expect(await page.evaluate(() => (
    (window as unknown as { __WAE_PROMPT_COUNT__: number }).__WAE_PROMPT_COUNT__
  ))).toBe(1)
  expect(await page.evaluate(() => (
    (window as unknown as { __WAE_PDF_READ_COUNT__: number }).__WAE_PDF_READ_COUNT__
  ))).toBe(initialReadCount)
  await expect(editMode).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('pdf-retry-unlock')).toHaveCount(0)
  await expect(annotationText).toHaveText('Encrypted in-place save')

  // Verify saved bytes remain encrypted with the original password and contain the annotation.
  const savedBytes = await page.evaluate(() => (
    (window as unknown as { __WAE_SAVED_PDF__: number[] }).__WAE_SAVED_PDF__
  ))
  const savedDoc = new mupdf.PDFDocument(Uint8Array.from(savedBytes))
  try {
    expect(savedDoc.needsPassword()).toBe(true)
    expect(savedDoc.authenticatePassword(unlockCode)).toBeGreaterThan(0)
    const savedPage = savedDoc.loadPage(0)
    const annots = savedPage.getAnnotations()
    try {
      expect(annots.map((annot) => annot.getContents()).join('\n')).toContain('Encrypted in-place save')
    } finally {
      for (const annot of annots) annot.destroy()
      savedPage.destroy()
    }
  } finally {
    savedDoc.destroy()
  }
  expect(pageErrors).toEqual([])
})

test('Save As completes setCurrentFile to the new path even when an edit occurs while saveBinary is in flight', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await page.addInitScript((fixture) => {
    let callbackId = 0
    const files = new Map<string, Uint8Array>([
      ['/mock/editable.pdf', Uint8Array.from(atob(fixture), (c) => c.charCodeAt(0))],
    ])
    const grantToPath = new Map<string, string>([
      ['pdf-grant', '/mock/editable.pdf'],
      ['copy-grant', '/mock/editable-edited.pdf'],
    ])
    const modifiedAtByPath = new Map<string, number>([
      ['/mock/editable.pdf', 1_788_825_600_000],
    ])
    const mockResponses: Array<{ command: string; result: unknown }> = []
    let releaseFirstCopySave: (() => void) | null = null
    let copySaveCount = 0
    let openedPaths: string[] = []
    let currentFileReports: string[] = []
    let conflictTriggered = false

    const binaryBytes = (value: unknown): Uint8Array | null => {
      if (value instanceof Uint8Array) return value
      if (value instanceof ArrayBuffer) return new Uint8Array(value)
      if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      if (Array.isArray(value) && value.every((item) => Number.isInteger(item))) return Uint8Array.from(value as number[])
      return null
    }

    const resolvePath = (args: unknown, options?: { headers?: Record<string, string> }): string => {
      const grantId = options?.headers?.['x-wae-grant-id']
        ?? (typeof args === 'object' && args !== null && 'grantId' in args ? String((args as { grantId?: string }).grantId ?? '') : '')
      if (grantId && grantToPath.has(grantId)) return grantToPath.get(grantId)!
      if (typeof args === 'object' && args !== null && 'path' in args && typeof (args as { path?: unknown }).path === 'string') {
        return (args as { path: string }).path
      }
      return '/mock/editable.pdf'
    }

    const handleInvoke = async (
      command: string,
      args?: unknown,
      options?: { headers?: Record<string, string> },
    ): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/editable.pdf', grantId: 'pdf-grant' }],
          activeFile: '/mock/editable.pdf',
        }
      }
      if (command === 'documents_read_file') {
        const target = resolvePath(args, options)
        return (files.get(target) ?? files.get('/mock/editable.pdf')!).slice()
      }
      if (command === 'files_stat') {
        const target = resolvePath(args, options)
        const data = files.get(target) ?? files.get('/mock/editable.pdf')!
        const modifiedAt = modifiedAtByPath.get(target) ?? 1_788_825_600_000
        return {
          exists: true,
          size: data.byteLength,
          modifiedAt,
          createdAt: 1_788_825_600_000,
          extension: 'pdf',
        }
      }
      if (command === 'files_select_save_file') {
        return { path: '/mock/editable-edited.pdf', grantId: 'copy-grant' }
      }
      if (command === 'documents_save_binary') {
        const target = resolvePath(args, options)
        const bytes = binaryBytes(args)
        if (!bytes) throw new Error('PDF save did not use the binary desktop channel')
        if (target === '/mock/editable-edited.pdf') {
          copySaveCount += 1
          if (copySaveCount === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstCopySave = resolve
              ;(window as unknown as { __WAE_SAVE_IN_FLIGHT__: boolean }).__WAE_SAVE_IN_FLIGHT__ = true
            })
          }
        }
        const copy = new Uint8Array(bytes.byteLength)
        copy.set(bytes)
        files.set(target, copy)
        modifiedAtByPath.set(target, (modifiedAtByPath.get(target) ?? 1_788_825_600_000) + 1_000)
        ;(window as unknown as { __WAE_COPY_SAVE_COUNT__: number }).__WAE_COPY_SAVE_COUNT__ = copySaveCount
        ;(window as unknown as { __WAE_SAVED_COPY_PDF__: number[] }).__WAE_SAVED_COPY_PDF__ = Array.from(copy)
        return null
      }
      if (command === 'files_open') {
        const target = resolvePath(args, options)
        openedPaths.push(target)
        ;(window as unknown as { __WAE_OPENED_PATHS__: string[] }).__WAE_OPENED_PATHS__ = [...openedPaths]
        return { path: target, grantId: 'copy-grant', recent: [] }
      }
      if (command === 'documents_set_current_file') {
        const hasTarget = typeof args === 'object' && args !== null
          && (('path' in args && Boolean((args as { path?: unknown }).path))
            || ('grantId' in args && Boolean((args as { grantId?: unknown }).grantId)))
        if (hasTarget) {
          const target = resolvePath(args, options)
          currentFileReports.push(target)
          ;(window as unknown as { __WAE_CURRENT_FILES__: string[] }).__WAE_CURRENT_FILES__ = [...currentFileReports]
        }
        return { success: true }
      }
      if (command === 'documents_set_open_files') {
        const openFiles = typeof args === 'object' && args !== null && 'files' in args
          && Array.isArray((args as { files?: unknown }).files)
          ? (args as { files: unknown[] }).files
          : []
        for (const entry of openFiles) {
          const hasTarget = typeof entry === 'object' && entry !== null
            && (('path' in entry && Boolean((entry as { path?: unknown }).path))
              || ('grantId' in entry && Boolean((entry as { grantId?: unknown }).grantId)))
          if (hasTarget) {
            const target = resolvePath(entry, options)
            currentFileReports.push(target)
          }
        }
        ;(window as unknown as { __WAE_CURRENT_FILES__: string[] }).__WAE_CURRENT_FILES__ = [...currentFileReports]
        return { success: true }
      }
      if (command === 'files_list' || command === 'files_search' || command === 'files_get_recent') return []
      if (['agents_list', 'agents_conversations_list', 'providers_list', 'documents_list_fonts'].includes(command)) return []
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (command === 'providers_auth_status') return {}
      if (command === 'app_take_startup_files' || command === 'app_take_recovery_notices') return []
      if (command === 'app_dialog_confirm') return false
      if (command === 'app_dialog_alert') return { success: true }
      if (command === 'files_session_save') return null
      return { success: true }
    }

    const invoke = async (
      command: string,
      args?: unknown,
      options?: { headers?: Record<string, string> },
    ): Promise<unknown> => {
      const result = await handleInvoke(command, args, options)
      mockResponses.push({ command, result: result instanceof Uint8Array ? result.slice() : result })
      return result
    }

    // Decline reload on external modification so resolvePdfSaveTarget enters the Save As (!sameTarget) branch.
    window.confirm = () => false

    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback() {
          callbackId += 1
          return callbackId
        },
        unregisterCallback() {},
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __WAE_MOCK_RESPONSES__: mockResponses,
      __WAE_SAVE_IN_FLIGHT__: false,
      __WAE_COPY_SAVE_COUNT__: 0,
      __WAE_SAVED_COPY_PDF__: [],
      __WAE_OPENED_PATHS__: [],
      __WAE_CURRENT_FILES__: [],
      __WAE_TRIGGER_CONFLICT__: () => {
        if (!conflictTriggered) {
          conflictTriggered = true
          modifiedAtByPath.set('/mock/editable.pdf', 1_788_825_699_000)
        }
      },
      __WAE_RELEASE_COPY_SAVE__: () => {
        releaseFirstCopySave?.()
        releaseFirstCopySave = null
      },
    })
  }, MINIMAL_PDF_BASE64)

  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.setViewportSize({ width: 1_000, height: 800 })
  await page.goto('/?session=pdf')

  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })
  await page.getByTestId('pdf-edit-mode').click()
  await page.getByTestId('pdf-tool-text').click()
  await page.locator('[data-edit-page="0"]').click({ position: { x: 100, y: 120 } })
  const annotation = page.locator('[data-annot-id]').first()
  const annotationText = annotation.locator('.pdf-annot-text')
  await expect(annotationText).toHaveAttribute('contenteditable', 'true')
  await annotationText.fill('Initial Save As text')
  await annotationText.press('Tab')
  await expect(annotationText).toHaveText('Initial Save As text')

  // Simulate external disk change so Ctrl+S triggers Save As to /mock/editable-edited.pdf.
  await page.evaluate(() => (window as unknown as { __WAE_TRIGGER_CONFLICT__: () => void }).__WAE_TRIGGER_CONFLICT__())
  await page.keyboard.press('Control+s')

  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_SAVE_IN_FLIGHT__: boolean }).__WAE_SAVE_IN_FLIGHT__
  ))).toBe(true)

  // Make a follow-up edit while saveBinary is still in flight.
  await annotation.dblclick()
  await expect(annotationText).toHaveAttribute('contenteditable', 'true')
  await annotationText.fill('Mid-save follow-up edit')
  await annotationText.press('Tab')
  await expect(annotationText).toHaveText('Mid-save follow-up edit')

  // Release the in-flight saveBinary and verify Save As finishes switching to the new file cleanly.
  await page.evaluate(() => (window as unknown as { __WAE_RELEASE_COPY_SAVE__: () => void }).__WAE_RELEASE_COPY_SAVE__())

  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_OPENED_PATHS__: string[] }).__WAE_OPENED_PATHS__
  ))).toContain('/mock/editable-edited.pdf')

  await expect(page.getByTestId('shell-document-tab-bar').getByRole('tab')).toHaveCount(1)
  await expect(page.getByTestId('shell-document-tab-bar')).toContainText('editable-edited.pdf')
  await expect(page.locator('.pdf-annot-text')).toHaveText('Mid-save follow-up edit')

  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_CURRENT_FILES__: string[] }).__WAE_CURRENT_FILES__
  ))).toContain('/mock/editable-edited.pdf')

  // Closing the newly active tab succeeds immediately without an unsaved-changes prompt,
  // proving the dirty state was accurately cleared after persisting the mid-save edit.
  // Because copy-save updates the tab in place without leaving a duplicate tab, the tab bar unmounts.
  const activeTabClose = page.getByTestId('shell-document-tab-bar')
    .locator('[role="tab"][aria-selected="true"] button')
    .first()
  await activeTabClose.click()
  await expect(page.getByTestId('shell-document-tab-bar')).toHaveCount(0)
  expect(pageErrors).toEqual([])
})

function buildMultiPageTextPdfBase64(pageTexts: Array<string | null>): string {
  const fontObjNum = 3
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  const kidRefs: string[] = []
  for (let i = 0; i < pageTexts.length; i += 1) {
    const text = pageTexts[i]
    const pageObjNum = objects.length + 1
    kidRefs.push(`${pageObjNum} 0 R`)
    if (text !== null) {
      const contentObjNum = pageObjNum + 1
      const escaped = text.replace(/[()\\]/g, '\\$&')
      const stream = `BT /F1 18 Tf 40 320 Td (${escaped}) Tj ET\n`
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 ${fontObjNum} 0 R >> >> /Contents ${contentObjNum} 0 R >>`,
      )
      objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}endstream`)
    } else {
      objects.push(
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << >> >>',
      )
    }
  }
  objects[1] = `<< /Type /Pages /Kids [${kidRefs.join(' ')}] /Count ${pageTexts.length} >>`

  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets[index] = pdf.length
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  const bytes = new TextEncoder().encode(pdf)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

test('PDF find bar searches across virtualized pages, highlights rotated quads, and detects scanned PDFs', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const fixture = buildMultiPageTextPdfBase64([
    'Alpha needle first and NEEDLE second',
    'Middle page without match',
    'Another middle page without match',
    'Fourth page without match',
    'Fifth page with final Needle match',
  ])
  await installPdfDesktopMock(page, fixture)
  await page.goto('/')
  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })

  // Ctrl+F opens and focuses the PDF find bar without triggering native browser find.
  await page.keyboard.press('Control+f')
  const findInput = page.getByTestId('pdf-find-input')
  await expect(findInput).toBeVisible()
  await expect(findInput).toBeFocused()

  // Search across all 5 pages (including off-screen page 5).
  await findInput.fill('needle')
  await expect(page.getByTestId('pdf-find-count')).toHaveText('1 / 3', { timeout: 15_000 })
  const page0Highlights = page.locator('[data-testid="pdf-search-highlights-0"] [data-pdf-search-match]')
  await expect(page0Highlights).toHaveCount(2)
  await expect(page.locator('[data-testid="pdf-search-highlights-0"] [data-pdf-search-active="true"]')).toHaveCount(1)

  // Step to match 2 -> match 3 (jumps to off-screen page 5 and highlights it).
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('pdf-find-count')).toHaveText('2 / 3')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('pdf-find-count')).toHaveText('3 / 3')
  await expect(page.locator('[data-page-num="5"] canvas')).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('[data-testid="pdf-search-highlights-4"] [data-pdf-search-active="true"]')).toHaveCount(1)

  // Rotate 90 degrees and verify the active highlight box remains visible inside page 5 bounds.
  await page.getByTestId('pdf-rotate-right').click()
  await expect(page.locator('[data-testid="pdf-search-highlights-4"] [data-pdf-search-active="true"]')).toBeVisible()
  const rotatedBoxes = await page.evaluate(() => {
    const pageEl = document.querySelector('[data-page-num="5"]')!.getBoundingClientRect()
    const hlEl = document.querySelector('[data-testid="pdf-search-highlights-4"] [data-pdf-search-active="true"]')!.getBoundingClientRect()
    return {
      inside: hlEl.left >= pageEl.left - 1 && hlEl.right <= pageEl.right + 1
        && hlEl.top >= pageEl.top - 1 && hlEl.bottom <= pageEl.bottom + 1,
      width: hlEl.width,
      height: hlEl.height,
    }
  })
  expect(rotatedBoxes.inside).toBe(true)
  expect(rotatedBoxes.width).toBeGreaterThan(2)
  expect(rotatedBoxes.height).toBeGreaterThan(2)

  // Escape dismisses the find bar and removes all highlight overlays.
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('pdf-find-bar')).toHaveCount(0)
  await expect(page.locator('[data-pdf-search-match]')).toHaveCount(0)
})

test('PDF find bar shows no-searchable-text notice on scanned image-only PDF', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const scannedFixture = buildMultiPageTextPdfBase64([null, null])
  await installPdfDesktopMock(page, scannedFixture)
  await page.goto('/')
  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })

  await page.getByTestId('pdf-find-button').click()
  const findInput = page.getByTestId('pdf-find-input')
  await expect(findInput).toBeFocused()
  await findInput.fill('invoice')
  await expect(page.getByTestId('pdf-find-count')).toHaveText('0 / 0', { timeout: 15_000 })
  await expect(page.getByTestId('pdf-find-no-text-notice')).toBeVisible()
})

test('Ctrl+P prints all 10 virtualized PDF pages via .pdf-print-document and cleans up on afterprint', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.setViewportSize({ width: 1280, height: 800 })

  const totalPages = 10
  const fixture10 = buildMultiPagePdfBase64(totalPages)
  await installPdfDesktopMock(page, fixture10)
  await page.goto('/')

  // Wait for page 1 to render and verify off-screen page 10 is virtualized (placeholder only).
  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('[data-pdf-page-placeholder="10"]')).toBeAttached()
  await expect(page.locator('[data-page-num="10"] canvas')).toHaveCount(0)

  // Spy on URL.revokeObjectURL and mock window.print so we can inspect print media state.
  await page.evaluate(() => {
    const revoked: string[] = []
    const origRevoke = URL.revokeObjectURL.bind(URL)
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url)
      origRevoke(url)
    }
    const record = { called: 0, pageCountAtPrint: 0, printUrls: [] as string[] }
    Object.assign(window, {
      __WAE_PDF_PRINT_RECORD__: record,
      __WAE_PDF_REVOKED_URLS__: revoked,
    })
    window.print = () => {
      record.called += 1
      const imgs = Array.from(document.querySelectorAll<HTMLImageElement>('.pdf-print-document .pdf-print-page-image'))
      record.pageCountAtPrint = imgs.length
      record.printUrls = imgs.map((img) => img.src)
    }
  })

  await page.keyboard.press('Control+p')

  await expect.poll(async () => {
    return page.evaluate(
      () => (window as unknown as { __WAE_PDF_PRINT_RECORD__?: { called: number } }).__WAE_PDF_PRINT_RECORD__?.called ?? 0,
    )
  }, { timeout: 30_000 }).toBe(1)

  await page.emulateMedia({ media: 'print' })

  const audit = await page.evaluate(() => {
    const doc = document.querySelector<HTMLElement>('.pdf-print-document')
    const pages = Array.from(document.querySelectorAll<HTMLElement>('.pdf-print-document .pdf-print-page'))
    const imgs = Array.from(document.querySelectorAll<HTMLImageElement>('.pdf-print-document .pdf-print-page-image'))
    const root = document.querySelector<HTMLElement>('#root')
    const record = (window as unknown as {
      __WAE_PDF_PRINT_RECORD__?: { called: number; pageCountAtPrint: number; printUrls: string[] }
    }).__WAE_PDF_PRINT_RECORD__

    const isHidden = (el: HTMLElement | null) => {
      if (!el) return true
      const s = window.getComputedStyle(el)
      return s.display === 'none' || s.visibility === 'hidden'
    }

    const lastPage = pages[pages.length - 1]
    const lastStyle = lastPage ? window.getComputedStyle(lastPage) : null
    return {
      docExists: Boolean(doc),
      docVisibility: doc ? window.getComputedStyle(doc).visibility : null,
      docDisplay: doc ? window.getComputedStyle(doc).display : null,
      pageCount: pages.length,
      allPagesVisible: pages.length > 0 && pages.every((p) => window.getComputedStyle(p).visibility === 'visible'),
      allImgsLoadedAndVisible: imgs.length > 0 && imgs.every((img) => {
        const s = window.getComputedStyle(img)
        return s.visibility === 'visible' && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0
      }),
      allPrecedingPagesBreakAfter: pages.slice(0, -1).every((p) => {
        const s = window.getComputedStyle(p)
        return s.breakAfter === 'page' || s.pageBreakAfter === 'always'
      }),
      lastPageAutoBreakAfter: Boolean(lastStyle && (lastStyle.breakAfter === 'auto' || lastStyle.pageBreakAfter === 'auto')),
      rootHidden: isHidden(root),
      pageCountAtPrint: record?.pageCountAtPrint ?? 0,
      printUrlsCount: record?.printUrls.length ?? 0,
    }
  })

  expect(audit.docExists).toBe(true)
  expect(audit.docVisibility).toBe('visible')
  expect(audit.docDisplay).toBe('block')
  expect(audit.pageCount).toBe(totalPages)
  expect(audit.pageCountAtPrint).toBe(totalPages)
  expect(audit.printUrlsCount).toBe(totalPages)
  expect(audit.allPagesVisible).toBe(true)
  expect(audit.allImgsLoadedAndVisible).toBe(true)
  expect(audit.allPrecedingPagesBreakAfter).toBe(true)
  expect(audit.lastPageAutoBreakAfter).toBe(true)
  expect(audit.rootHidden).toBe(true)

  // Simulate closing the print dialog: afterprint must remove .pdf-print-document and revoke all temp blob URLs.
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
  await page.emulateMedia({ media: 'screen' })

  await expect(page.locator('.pdf-print-document')).toHaveCount(0)

  const revokeCheck = await page.evaluate(() => {
    const record = (window as unknown as {
      __WAE_PDF_PRINT_RECORD__?: { printUrls: string[] }
      __WAE_PDF_REVOKED_URLS__?: string[]
    })
    const revokedSet = new Set(record.__WAE_PDF_REVOKED_URLS__ ?? [])
    const printUrls = record.__WAE_PDF_PRINT_RECORD__?.printUrls ?? []
    return {
      total: printUrls.length,
      allRevoked: printUrls.length > 0 && printUrls.every((url) => revokedSet.has(url)),
    }
  })

  expect(revokeCheck.total).toBe(totalPages)
  expect(revokeCheck.allRevoked).toBe(true)
  expect(pageErrors).toEqual([])
})

test('PDF print includes unsaved WAE text annotation and current rotation without saving', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.setViewportSize({ width: 1280, height: 800 })

  await installPdfDesktopMock(page, MINIMAL_PDF_BASE64)
  await page.goto('/')

  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })

  // Enter edit mode and add an unsaved text annotation on the blank page.
  await page.getByTestId('pdf-edit-mode').click()
  await page.getByTestId('pdf-tool-text').click()
  const editLayer = page.locator('[data-edit-page="0"]')
  const box = await editLayer.boundingBox()
  expect(box).not.toBeNull()
  await page.mouse.click(box!.x + box!.width * 0.25, box!.y + box!.height * 0.25)

  const editable = page.locator('[data-annot-id] [contenteditable="true"]').first()
  await expect(editable).toBeVisible({ timeout: 10_000 })
  await editable.type('Unsaved Print Note')

  // Rotate 90° clockwise (300x400 portrait becomes 400x300 landscape) without saving.
  await page.locator('[data-testid="pdf-rotate-right"]').click()

  await page.evaluate(() => {
    const record = { called: 0 }
    Object.assign(window, { __WAE_PDF_PRINT_ANNOT_RECORD__: record })
    window.print = () => {
      record.called += 1
    }
  })

  await page.emulateMedia({ media: 'print' })
  await page.keyboard.press('Control+p')

  await expect.poll(async () => {
    return page.evaluate(
      () => (window as unknown as { __WAE_PDF_PRINT_ANNOT_RECORD__?: { called: number } }).__WAE_PDF_PRINT_ANNOT_RECORD__?.called ?? 0,
    )
  }, { timeout: 30_000 }).toBe(1)

  const bitmapAudit = await page.evaluate(() => {
    const img = document.querySelector<HTMLImageElement>('.pdf-print-document .pdf-print-page-image')
    if (!img || !img.complete || img.naturalWidth === 0) return null
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(img, 0, 0)
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    let nonWhitePixels = 0
    for (let i = 0; i < data.length; i += 4) {
      if (data[i]! < 245 || data[i + 1]! < 245 || data[i + 2]! < 245) {
        nonWhitePixels += 1
      }
    }
    return {
      width: img.naturalWidth,
      height: img.naturalHeight,
      nonWhitePixels,
      saveCount: (window as unknown as { __WAE_PDF_SAVE_COUNT__?: number }).__WAE_PDF_SAVE_COUNT__ ?? 0,
    }
  })

  expect(bitmapAudit).not.toBeNull()
  expect(bitmapAudit!.saveCount).toBe(0)
  // Portrait 300x400 rotated 90° => landscape width > height.
  expect(bitmapAudit!.width).toBeGreaterThan(bitmapAudit!.height)
  // Unsaved WAE text annotation rendered dark pixels onto the blank white page.
  expect(bitmapAudit!.nonWhitePixels).toBeGreaterThan(50)

  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
  await page.emulateMedia({ media: 'screen' })
  await expect(page.locator('.pdf-print-document')).toHaveCount(0)
  expect(pageErrors).toEqual([])
})

/** Builds a 1-page PDF containing an embedded 2x2 RGB XObject image so MuPDF extracts it as a page image. */
function buildImagePdfBase64(): string {
  const imageStream = '\xff\x00\x00\x00\xff\x00\x00\x00\xff\xff\xff\x00'
  const content = 'q 120 0 0 80 60 220 cm /Im0 Do Q\nBT /F1 14 Tf 40 340 Td (Image Page Marker) Tj ET\n'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 4 0 R >> /XObject << /Im0 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${imageStream.length} >>\nstream\n${imageStream}\nendstream`,
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((objectBody, index) => {
    offsets[index] = pdf.length
    pdf += `${index + 1} 0 obj\n${objectBody}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1').toString('base64')
}

// 1x1 solid blue PNG
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicDTAAAAAElFTkSuQmCC'

test('MuPDF worker persists page rotation, organizes pages, and replaces embedded images with undo/redo', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await installPdfDesktopMock(page, buildMultiPagePdfBase64(2, 'OrgPage'))
  await page.goto('/')

  const result = await page.evaluate(async ({ clientUrl, twoPageFixture, mergeFixture, imageFixture, pngBase64 }) => {
    const { MuPdfWorkerClient } = await import(clientUrl) as typeof import('../../src/lightweight-office/pdf/mupdf-client')
    const decode = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer

    const client = new MuPdfWorkerClient(`org-${crypto.randomUUID()}`)
    try {
      const opened = await client.open(decode(twoPageFixture))
      // Add a WAE text annotation on page 0 so we can track it across rotation, insert, reorder, and save/reopen.
      const annId = crypto.randomUUID()
      await client.upsertText({
        id: annId,
        type: 'text',
        pageIndex: 0,
        rect: { x: 0.1, y: 0.15, width: 0.4, height: 0.1 },
        text: 'Track me across pages',
        align: 'left',
        font: {
          fontId: 'builtin:Helvetica',
          familyName: 'Helvetica',
          faceIndex: 0,
          weight: 400,
          style: 'normal',
        },
        fontSize: 12,
        underline: false,
        color: '#111827',
      })

      // 1. Persistent rotation + save & reopen round-trip
      const rotated = await client.rotatePages([0], 90)
      const rotatedPage0 = rotated.pages?.[0]
      const savedRotated = (await client.save()).data
      const reopenClient = new MuPdfWorkerClient(`reopen-${crypto.randomUUID()}`)
      let reopenedPage0: { width: number; height: number } | undefined
      let reopenedAnnCount = 0
      try {
        const reopened = await reopenClient.open(savedRotated.slice(0))
        reopenedPage0 = reopened.pages[0]
        reopenedAnnCount = reopened.annotations.filter((a) => a.id === annId).length
      } finally {
        reopenClient.dispose()
      }

      // Undo/redo rotation
      const afterUndoRotate = await client.undo()
      const afterRedoRotate = await client.redo()

      // 2. Insert blank page at index 0 -> annotation should shift from pageIndex 0 to 1
      const inserted = await client.insertBlankPage(0)
      const annAfterInsert = inserted.annotations.find((a) => a.id === annId)?.pageIndex
      const afterUndoInsert = await client.undo()
      const annAfterUndoInsert = afterUndoInsert.annotations.find((a) => a.id === annId)?.pageIndex

      // 3. Reorder pages [1, 0] -> OrgPage 2 becomes page 0, OrgPage 1 (rotated 90deg, with annotation) becomes page 1
      const reordered = await client.reorderPages([1, 0])
      const annAfterReorder = reordered.annotations.find((a) => a.id === annId)?.pageIndex
      const layer0AfterReorder = await client.loadTextLayer(0, 'high')
      const extractedAfterReorder = await client.extractText()

      // 4. Merge another 1-page PDF at index 1
      const merged = await client.mergePdf(decode(mergeFixture), 1)
      const mergedPageCount = merged.pages?.length ?? 0
      const mergedLayer1 = await client.loadTextLayer(1, 'high')

      // 5. Extract pages [0, 1] and verify standalone PDF
      const extractedData = (await client.extractPages([0, 1])).data
      const extractedHeader = new TextDecoder().decode(new Uint8Array(extractedData).slice(0, 5))
      const extractClient = new MuPdfWorkerClient(`extract-check-${crypto.randomUUID()}`)
      let extractedPageCount = 0
      try {
        const extractedOpened = await extractClient.open(extractedData.slice(0))
        extractedPageCount = extractedOpened.pages.length
      } finally {
        extractClient.dispose()
      }

      // 6. Delete pages [1, 2] leaving 1 page, then verify deleting the last remaining page fails with guardrail code
      const afterDelete = await client.deletePages([1, 2])
      let lastPageErrorCode = ''
      try {
        await client.deletePages([0])
      } catch (err) {
        lastPageErrorCode = (err as { code?: string })?.code ?? String(err)
      }

      // 7. In-place image replacement on a PDF with an embedded XObject image
      const imgClient = new MuPdfWorkerClient(`img-replace-${crypto.randomUUID()}`)
      let imageCountBefore = 0
      let imageCountAfter = 0
      let imageCountAfterUndo = 0
      let stampCountAfterReplace = 0
      let stampCountAfterUndo = 0
      try {
        await imgClient.open(decode(imageFixture))
        const layerBefore = await imgClient.loadTextLayer(0, 'high')
        imageCountBefore = layerBefore.images.length
        const targetImage = layerBefore.images[0]
        if (!targetImage) throw new Error('Expected embedded image on fixture page')
        const imageRect = {
          x: targetImage.x,
          y: targetImage.y,
          width: targetImage.width,
          height: targetImage.height,
        }
        const pngBuffer = decode(pngBase64)
        const replacementAnnotation = {
          id: crypto.randomUUID(),
          type: 'image' as const,
          pageIndex: 0,
          rect: imageRect,
          mimeType: 'image/png' as const,
          naturalWidth: 1,
          naturalHeight: 1,
        }
        const replaced = await imgClient.replacePageImage(0, imageRect, replacementAnnotation, pngBuffer)
        stampCountAfterReplace = replaced.annotations.filter((a) => a.type === 'image').length
        const layerAfter = await imgClient.loadTextLayer(0, 'high')
        imageCountAfter = layerAfter.images.length
        const undone = await imgClient.undo()
        stampCountAfterUndo = undone.annotations.filter((a) => a.type === 'image').length
        const layerAfterUndo = await imgClient.loadTextLayer(0, 'high')
        imageCountAfterUndo = layerAfterUndo.images.length
      } finally {
        imgClient.dispose()
      }

      return {
        initialPageCount: opened.pages.length,
        rotatedPage0,
        reopenedPage0,
        reopenedAnnCount,
        undoRotatePage0: afterUndoRotate.pages?.[0],
        redoRotatePage0: afterRedoRotate.pages?.[0],
        insertedPageCount: inserted.pages?.length,
        annAfterInsert,
        annAfterUndoInsert,
        annAfterReorder,
        page0TextAfterReorder: layer0AfterReorder.lines.map((l) => l.text).join(' '),
        extractedAfterReorder,
        mergedPageCount,
        mergedPage1Text: mergedLayer1.lines.map((l) => l.text).join(' '),
        extractedHeader,
        extractedPageCount,
        pageCountAfterDelete: afterDelete.pages?.length,
        lastPageErrorCode,
        imageCountBefore,
        imageCountAfter,
        imageCountAfterUndo,
        stampCountAfterReplace,
        stampCountAfterUndo,
      }
    } finally {
      client.dispose()
    }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    twoPageFixture: buildMultiPagePdfBase64(2, 'OrgPage'),
    mergeFixture: buildTextPdfBase64('Merged Extra Page'),
    imageFixture: buildImagePdfBase64(),
    pngBase64: TINY_PNG_BASE64,
  })

  expect(result.initialPageCount).toBe(2)
  expect(result.rotatedPage0).toMatchObject({ width: 400, height: 300 })
  expect(result.reopenedPage0).toMatchObject({ width: 400, height: 300 })
  expect(result.reopenedAnnCount).toBe(1)
  expect(result.undoRotatePage0).toMatchObject({ width: 300, height: 400 })
  expect(result.redoRotatePage0).toMatchObject({ width: 400, height: 300 })
  expect(result.insertedPageCount).toBe(3)
  expect(result.annAfterInsert).toBe(1)
  expect(result.annAfterUndoInsert).toBe(0)
  expect(result.annAfterReorder).toBe(1)
  expect(result.page0TextAfterReorder).toContain('OrgPage 2')
  expect(result.extractedAfterReorder).toContain('OrgPage 1')
  expect(result.extractedAfterReorder.indexOf('OrgPage 2')).toBeLessThan(result.extractedAfterReorder.indexOf('OrgPage 1'))
  expect(result.mergedPageCount).toBe(3)
  expect(result.mergedPage1Text).toContain('Merged Extra Page')
  expect(result.extractedHeader).toBe('%PDF-')
  expect(result.extractedPageCount).toBe(2)
  expect(result.pageCountAfterDelete).toBe(1)
  expect(result.lastPageErrorCode).toBe('cannot-delete-last-page')
  expect(result.imageCountBefore).toBe(1)
  expect(result.stampCountAfterReplace).toBe(1)
  expect(result.imageCountAfter).toBe(0)
  expect(result.stampCountAfterUndo).toBe(0)
  expect(result.imageCountAfterUndo).toBe(1)
  expect(pageErrors).toEqual([])
})

test('PDF viewer page organizer, persistent rotation, Save As, and Export workflows', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))

  await installPdfDesktopMock(page, buildMultiPagePdfBase64(2, 'ViewerPage'))
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/?session=pdf')

  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 30_000 })

  // 1. Open collapsible page organizer sidebar and verify thumbnails render
  await page.getByTestId('pdf-toggle-organizer').click()
  await expect(page.getByTestId('pdf-page-organizer')).toBeVisible()
  await expect(page.getByTestId('pdf-organizer-page-1').locator('canvas[role="img"]')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('pdf-organizer-page-2').locator('canvas[role="img"]')).toBeVisible({ timeout: 20_000 })

  // 2. Save As on a clean (non-dirty) PDF must bypass !dirtyRef.current and write a valid PDF
  await page.getByTestId('pdf-save-as').click()
  await expect.poll(async () => page.evaluate(() => (
    (window as unknown as { __WAE_SAVE_CALLS__: Array<{ path: string; size: number; head: number[] }> }).__WAE_SAVE_CALLS__.length
  ))).toBe(1)

  // 3. Export PDF via toolbar dropdown
  await page.getByTestId('pdf-export').click()
  await page.getByTestId('pdf-export-pdf').click()
  await expect.poll(async () => page.evaluate(() => (
    (window as unknown as { __WAE_SAVE_CALLS__: Array<{ path: string; size: number; head: number[] }> }).__WAE_SAVE_CALLS__.length
  ))).toBe(2)

  // 4. Export current page as PNG via toolbar dropdown -> produces raw PNG (\x89PNG)
  await page.getByTestId('pdf-export').click()
  await page.getByTestId('pdf-export-png').click()
  await expect.poll(async () => page.evaluate(() => (
    (window as unknown as { __WAE_SAVE_CALLS__: Array<{ path: string; size: number; head: number[] }> }).__WAE_SAVE_CALLS__.length
  ))).toBe(3)

  // 5. Multi-select both pages in organizer and export as PNG -> produces ZIP archive (PK\x03\x04)
  await page.getByTestId('pdf-organizer-page-1').click()
  await page.getByTestId('pdf-organizer-page-2').click({ modifiers: ['Control'] })
  await page.getByTestId('pdf-organizer-export-png').click()
  await expect.poll(async () => page.evaluate(() => (
    (window as unknown as { __WAE_SAVE_CALLS__: Array<{ path: string; size: number; head: number[] }> }).__WAE_SAVE_CALLS__.length
  ))).toBe(4)

  const exportCalls = await page.evaluate(() => (
    (window as unknown as { __WAE_SAVE_CALLS__: Array<{ path: string; size: number; head: number[] }> }).__WAE_SAVE_CALLS__
  ))
  expect(exportCalls[0]?.head.slice(0, 5)).toEqual([0x25, 0x50, 0x44, 0x46, 0x2d]) // %PDF-
  expect(exportCalls[1]?.head.slice(0, 5)).toEqual([0x25, 0x50, 0x44, 0x46, 0x2d]) // %PDF-
  expect(exportCalls[2]?.head.slice(0, 4)).toEqual([0x89, 0x50, 0x4e, 0x47]) // PNG \x89PNG
  expect(exportCalls[3]?.head.slice(0, 4)).toEqual([0x50, 0x4b, 0x03, 0x04]) // ZIP PK\x03\x04

  // 6. Organizer mutations: select page 1, insert blank page, persistently rotate selected page, then delete & save
  await page.getByTestId('pdf-organizer-page-1').click()
  await page.getByTestId('pdf-organizer-insert-blank').click()
  await expect(page.getByTestId('pdf-organizer-page-3')).toBeVisible({ timeout: 15_000 })
  await page.getByTestId('pdf-organizer-rotate').click()
  await expect(page.locator('[data-page-num="1"] canvas')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('pdf-organizer-page-1').locator('canvas[role="img"]')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('pdf-organizer-page-2').locator('canvas[role="img"]')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('pdf-organizer-page-3').locator('canvas[role="img"]')).toBeVisible({ timeout: 15_000 })

  await page.getByTestId('pdf-organizer-delete').click()
  await expect(page.getByTestId('pdf-organizer-page-3')).not.toBeVisible({ timeout: 15_000 })

  // Ctrl+S persists dirty document changes back via binary save channel
  await page.keyboard.press('Control+s')
  await expect.poll(async () => page.evaluate(() => (
    (window as unknown as { __WAE_SAVE_CALLS__: Array<{ path: string; size: number; head: number[] }> }).__WAE_SAVE_CALLS__.length
  ))).toBe(5)

  expect(pageErrors).toEqual([])
})

test('readImageDimensions walks WebP RIFF chunks and fails closed without decoding', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await installPdfDesktopMock(page)
  await page.goto('/')

  const result = await page.evaluate(async ({ headerUrl }) => {
    const { readImageDimensions, readImageHeaderDimensions } = await import(headerUrl) as typeof import('../../src/lightweight-office/pdf/pdf-image-header')
    let createImageBitmapCalls = 0
    const origCreateImageBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap')
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true, writable: true,
      value: async () => { createImageBitmapCalls += 1; throw new Error('should not decode') },
    })
    const ascii = (text: string) => Array.from(text, (ch) => ch.charCodeAt(0))
    const buildWebp = (chunks: Array<{ fourcc: string; payload: Uint8Array }>): Uint8Array => {
      let bodySize = 4
      for (const c of chunks) bodySize += 8 + c.payload.length + (c.payload.length & 1)
      const out = new Uint8Array(8 + bodySize)
      const view = new DataView(out.buffer)
      out.set(ascii('RIFF'), 0); view.setUint32(4, bodySize, true); out.set(ascii('WEBP'), 8)
      let offset = 12
      for (const c of chunks) {
        out.set(ascii(c.fourcc), offset); view.setUint32(offset + 4, c.payload.length, true)
        out.set(c.payload, offset + 8); offset += 8 + c.payload.length + (c.payload.length & 1)
      }
      return out
    }
    const expectReject = async (bytes: Uint8Array, mime: string) => {
      try { await readImageDimensions(bytes.slice().buffer, mime); return null } catch (e) { return e instanceof Error ? e.message : String(e) }
    }
    try {
      const oddJunk = { fourcc: 'JUNK', payload: new Uint8Array([1, 2, 3]) }
      const vp8xPayload = new Uint8Array(10)
      vp8xPayload[4] = 319 & 0xff; vp8xPayload[5] = (319 >> 8) & 0xff; vp8xPayload[7] = 239 & 0xff; vp8xPayload[8] = (239 >> 8) & 0xff
      const webpVp8x = buildWebp([oddJunk, { fourcc: 'VP8X', payload: vp8xPayload }])
      const w = 159, h = 89
      const webpVp8l = buildWebp([oddJunk, { fourcc: 'VP8L', payload: new Uint8Array([0x2f, w & 0xff, ((w >> 8) & 0x3f) | ((h & 0x03) << 6), (h >> 2) & 0xff, (h >> 10) & 0x0f]) }])
      const vp8Payload = new Uint8Array(10); vp8Payload.set([0x9d, 0x01, 0x2a], 3); vp8Payload[6] = 480 & 0xff; vp8Payload[7] = (480 >> 8) & 0x3f; vp8Payload[8] = 270 & 0xff; vp8Payload[9] = (270 >> 8) & 0x3f
      const webpVp8 = buildWebp([oddJunk, { fourcc: 'VP8 ', payload: vp8Payload }])
      const dnlJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x00, 0x20, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9])
      return {
        vp8xDims: await readImageDimensions(webpVp8x.slice().buffer, 'image/webp'),
        vp8lDims: await readImageDimensions(webpVp8l.slice().buffer, 'image/webp'),
        vp8Dims: await readImageDimensions(webpVp8.slice().buffer, 'image/webp'),
        dnlHeader: readImageHeaderDimensions(dnlJpeg, 'image/jpeg'),
        dnlErr: await expectReject(dnlJpeg, 'image/jpeg'),
        junkErr: await expectReject(buildWebp([oddJunk]), 'image/webp'),
        createImageBitmapCalls,
      }
    } finally {
      if (origCreateImageBitmap) Object.defineProperty(globalThis, 'createImageBitmap', origCreateImageBitmap)
      else Reflect.deleteProperty(globalThis, 'createImageBitmap')
    }
  }, { headerUrl: sourceUrl('src/lightweight-office/pdf/pdf-image-header.ts') })

  expect(result.vp8xDims).toEqual({ width: 320, height: 240 })
  expect(result.vp8lDims).toEqual({ width: 160, height: 90 })
  expect(result.vp8Dims).toEqual({ width: 480, height: 270 })
  expect(result.dnlHeader).toEqual({ width: 8192, height: 0 })
  expect(result.dnlErr).toBeTruthy()
  expect(result.junkErr).toBeTruthy()
  expect(result.createImageBitmapCalls).toBe(0)
  expect(pageErrors).toEqual([])
})

test('deletePageImage copy-on-writes shared single and array /Contents streams without corrupting sibling pages', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installPdfDesktopMock(page)
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.goto('/')

  const result = await page.evaluate(async ({ clientUrl, mupdfUrl, stepTimeoutMs }) => {
    const withTimeout = <T,>(label: string, promise: Promise<T>, onTimeout?: () => void): Promise<T> => {
      let timer = 0
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => { try { onTimeout?.() } catch {} reject(new Error(`${label} timed out`)) }, stepTimeoutMs)
      })
      return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timer))
    }
    const { MuPdfWorkerClient } = await import(clientUrl) as typeof import('../../src/lightweight-office/pdf/mupdf-client')
    const { default: mupdf } = await import(mupdfUrl) as typeof import('mupdf')
    const inspectSavedDoc = (savedData: ArrayBuffer) => {
      const reopened = new mupdf.PDFDocument(savedData.slice(0))
      try {
        const inspectPage = (pageIndex: number) => {
          const pdfPage = reopened.loadPage(pageIndex)
          try {
            const st = pdfPage.toStructuredText('preserve-images')
            const bboxes: Array<[number, number, number, number]> = []
            try { st.walk({ onImageBlock(bbox, _m, img) { try { bboxes.push([bbox[0], bbox[1], bbox[2], bbox[3]]) } finally { img.destroy() } } }) }
            finally { st.destroy() }
            return { imageCount: bboxes.length }
          } finally { pdfPage.destroy() }
        }
        return { page0: inspectPage(0), page1: inspectPage(1) }
      } finally { reopened.destroy() }
    }
    const buildSharedPdf = (useArray: boolean): ArrayBuffer => {
      const doc = new mupdf.PDFDocument()
      try {
        const pm1 = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 4, 4], false); pm1.clear(60)
        const img1 = new mupdf.Image(pm1); const ref1 = doc.addImage(img1); img1.destroy(); pm1.destroy()
        const resources = doc.newDictionary(); const xobj = doc.newDictionary(); xobj.put('Im1', ref1); resources.put('XObject', xobj)
        let contentsObj
        if (!useArray) {
          contentsObj = doc.addStream('q 100 0 0 80 60 220 cm /Im1 Do Q\n', {})
        } else {
          const pm2 = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 4, 4], false); pm2.clear(140)
          const img2 = new mupdf.Image(pm2); const ref2 = doc.addImage(img2); img2.destroy(); pm2.destroy()
          xobj.put('Im2', ref2)
          const arr = doc.newArray()
          arr.push(doc.addStream('q 80 0 0 60 40 260 cm /Im1 Do Q\n', {}))
          arr.push(doc.addStream('q 80 0 0 60 160 120 cm /Im2 Do Q\n', {}))
          contentsObj = doc.addObject(arr)
        }
        const p0 = doc.addPage([0, 0, 300, 400], 0, resources, ''); p0.put('Contents', contentsObj); doc.insertPage(-1, p0)
        const p1 = doc.addPage([0, 0, 300, 400], 0, resources, ''); p1.put('Contents', contentsObj); doc.insertPage(-1, p1)
        const buf = doc.saveToBuffer('compress=yes')
        try { return new Uint8Array(buf.asUint8Array()).slice().buffer } finally { buf.destroy() }
      } finally { doc.destroy() }
    }
    const runCase = async (useArray: boolean) => {
      const client = new MuPdfWorkerClient(`cow-${useArray ? 'array' : 'single'}-${crypto.randomUUID()}`)
      try {
        await withTimeout('open', client.open(buildSharedPdf(useArray)))
        const p0Before = await withTimeout('p0', client.loadTextLayer(0))
        await withTimeout('del', client.deletePageImage(0, p0Before.images[0]))
        client.invalidateTextLayer(0); client.invalidateTextLayer(1)
        const p0After = await withTimeout('p0 after', client.loadTextLayer(0))
        const p1After = await withTimeout('p1 after', client.loadTextLayer(1))
        const reopened = inspectSavedDoc((await withTimeout('save', client.save())).data)
        return { p0After: p0After.images.length, p1After: p1After.images.length, reopened }
      } finally { client.dispose() }
    }
    return { single: await runCase(false), array: await runCase(true) }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    mupdfUrl: sourceUrl('node_modules/mupdf/dist/mupdf.js'),
    stepTimeoutMs: e2eStepTimeout(),
  })

  expect(result.single).toEqual({ p0After: 0, p1After: 1, reopened: { page0: { imageCount: 0 }, page1: { imageCount: 1 } } })
  expect(result.array).toEqual({ p0After: 1, p1After: 2, reopened: { page0: { imageCount: 1 }, page1: { imageCount: 2 } } })
  expect(pageErrors).toEqual([])
})

test('PDF annotation sidebar auto-commits comments on switch, close, Ctrl+S, and tab close dirty probe', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  await installPdfDesktopMock(page, buildTextPdfBase64('PDF Sidebar Auto Commit Regression'))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await page.goto('/')

  // Wait for PDF page to finish rendering
  const pageSurface = page.locator('[data-page-num="1"]').first()
  await expect(pageSurface).toBeVisible({ timeout: e2eStepTimeout() })

  // Enter edit mode and create two sticky note annotations
  await page.getByTestId('pdf-edit-mode').click()
  await page.getByTestId('pdf-tool-note').click()

  const editPage = page.locator('[data-edit-page="0"]').first()
  await expect(editPage).toBeVisible({ timeout: e2eStepTimeout() })

  // Note A
  await editPage.click({ position: { x: 70, y: 120 } })
  const sidebar = page.getByTestId('pdf-annotation-sidebar')
  await expect(sidebar).toBeVisible({ timeout: e2eStepTimeout() })
  await expect(sidebar.locator('[data-testid^="pdf-annotation-item-"]')).toHaveCount(1, { timeout: e2eStepTimeout() })

  // Note B (keep note tool active and click a distinct position on page 1)
  const noteTool = page.getByTestId('pdf-tool-note')
  if (await noteTool.getAttribute('aria-pressed') !== 'true') {
    await noteTool.click()
  }
  await editPage.click({ position: { x: 140, y: 240 } })
  await expect(sidebar.locator('[data-testid^="pdf-annotation-item-"]')).toHaveCount(2, { timeout: e2eStepTimeout() })

  const items = sidebar.locator('[data-testid^="pdf-annotation-item-"]')
  const commentInput = page.getByTestId('pdf-annotation-comment-input')

  // 1. Switch annotation path: type in Note B (currently selected), click Note A -> Note B comment auto-commits
  await expect(commentInput).toBeVisible()
  await commentInput.fill('Note B auto-committed on switch')
  await items.nth(0).click()
  await expect(commentInput).toHaveValue('')

  // Verify Note B retained its comment in the list preview
  await expect(items.nth(1)).toContainText('Note B auto-committed on switch')

  // 2. Close sidebar path: type in Note A, close sidebar -> reopen -> Note A comment retained
  await commentInput.fill('Note A auto-committed on sidebar close')
  await page.getByTestId('pdf-annotation-sidebar-close').click()
  await expect(sidebar).toBeHidden()
  await page.getByTestId('pdf-toggle-annotations').click()
  await expect(sidebar).toBeVisible()
  await expect(commentInput).toHaveValue('Note A auto-committed on sidebar close')

  // 3. Direct Ctrl+S path: edit Note A in textarea and press Ctrl+S without blurring
  await commentInput.click()
  await commentInput.fill('Note A saved via direct Ctrl+S')
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(
    () => page.evaluate(() => (window as unknown as { __WAE_PDF_SAVE_COUNT__?: number }).__WAE_PDF_SAVE_COUNT__ ?? 0),
    { timeout: e2eStepTimeout() },
  ).toBe(1)

  const readSavedComments = async (): Promise<string[]> => page.evaluate(async ({ mupdfUrl }) => {
    const saved = (window as unknown as { __WAE_SAVED_PDF__?: number[] }).__WAE_SAVED_PDF__
    if (!saved) return []
    const { default: mupdf } = await import(mupdfUrl) as typeof import('mupdf')
    const doc = new mupdf.PDFDocument(new Uint8Array(saved))
    try {
      const pdfPage = doc.loadPage(0)
      try {
        const annots = pdfPage.getAnnotations()
        try {
          return annots.map((annot) => annot.getContents()).sort()
        } finally {
          annots.forEach((annot) => annot.destroy())
        }
      } finally {
        pdfPage.destroy()
      }
    } finally {
      doc.destroy()
    }
  }, { mupdfUrl: sourceUrl('node_modules/mupdf/dist/mupdf.js') })

  expect(await readSavedComments()).toEqual([
    'Note A saved via direct Ctrl+S',
    'Note B auto-committed on switch',
  ])

  // 4. Close PDF tab with unsaved sidebar comment draft on a clean document -> triggers SaveConfirmDialog
  await commentInput.click()
  await commentInput.fill('Note A saved on tab close')
  await page.keyboard.press('ControlOrMeta+w')

  const saveConfirmDialog = page.getByRole('dialog')
  await expect(saveConfirmDialog).toBeVisible({ timeout: e2eStepTimeout() })
  // Cancel close -> save the committed comment -> close the now-clean tab without prompt
  await saveConfirmDialog.getByRole('button', { name: /^(Cancel|取消)$/i }).last().click()
  await expect(saveConfirmDialog).toBeHidden({ timeout: e2eStepTimeout() })

  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(
    () => page.evaluate(() => (window as unknown as { __WAE_PDF_SAVE_COUNT__?: number }).__WAE_PDF_SAVE_COUNT__ ?? 0),
    { timeout: e2eStepTimeout() },
  ).toBe(2)

  expect(await readSavedComments()).toEqual([
    'Note A saved on tab close',
    'Note B auto-committed on switch',
  ])

  await page.keyboard.press('ControlOrMeta+w')
  await expect(page.getByTestId('shell-document-tab-bar')).toHaveCount(0, { timeout: e2eStepTimeout() })
  expect(pageErrors).toEqual([])
})

/**
 * Builds a 1-page PDF with customizable MediaBox, optional CropBox, optional
 * page or inherited `/Pages` `/Rotate`, body text, and an optional standard
 * non-WAE annotation.
 */
function buildCustomPagePdfBase64(options: {
  mediaBox?: [number, number, number, number]
  cropBox?: [number, number, number, number]
  pageRotate?: number
  inheritedRotate?: number
  bodyText?: string
  bodyPos?: [number, number]
  includeNonWaeAnnot?: boolean
}): string {
  const mediaBox = options.mediaBox ?? [0, 0, 300, 400]
  const bodyText = options.bodyText ?? 'BODY_MARKER'
  const [bx, by] = options.bodyPos ?? [mediaBox[0] + 40, mediaBox[1] + 320]
  const content = `BT /F1 18 Tf ${bx} ${by} Td (${bodyText.replace(/[()\\]/g, '\\$&')}) Tj ET\n`
  const pagesRotate = options.inheritedRotate !== undefined ? ` /Rotate ${options.inheritedRotate}` : ''
  const pageRotate = options.pageRotate !== undefined ? ` /Rotate ${options.pageRotate}` : ''
  const cropBoxStr = options.cropBox ? ` /CropBox [${options.cropBox.join(' ')}]` : ''
  const annotsRef = options.includeNonWaeAnnot ? ' /Annots [6 0 R]' : ''
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [3 0 R] /Count 1${pagesRotate} >>`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [${mediaBox.join(' ')}]${cropBoxStr}${pageRotate}${annotsRef} /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
  ]
  if (options.includeNonWaeAnnot) {
    objects.push('<< /Type /Annot /Subtype /Text /Rect [20 20 44 44] /Contents (Standard Non-WAE Note) >>')
  }
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((objectBody, index) => {
    offsets[index] = pdf.length
    pdf += `${index + 1} 0 obj\n${objectBody}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1').toString('base64')
}

test('rotatePages rotates existing WAE FreeText and Stamp annotations naturally with page content', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(120_000))
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  await installPdfDesktopMock(page)
  await page.goto('/')

  const customFontBase64 = fs
    .readFileSync(path.resolve('node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf'))
    .toString('base64')

  const result = await page.evaluate(async ({
    clientUrl,
    mupdfUrl,
    basePdf,
    cropBoxPdf,
    inheritedRotatePdf,
    customFontB64,
  }) => {
    const { MuPdfWorkerClient } = await import(clientUrl) as typeof import('../../src/lightweight-office/pdf/mupdf-client')
    const { default: mupdf } = await import(mupdfUrl) as typeof import('mupdf')
    const decode = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer

    // Build an asymmetric 160x90 PNG via OffscreenCanvas:
    // top-left quadrant red (#dc2626), bottom-right quadrant blue (#1d4ed8).
    const makeAsymmetricPng = async (width: number, height: number): Promise<ArrayBuffer> => {
      const canvas = new OffscreenCanvas(width, height)
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = '#e5e7eb'
      ctx.fillRect(0, 0, width, height)
      ctx.fillStyle = '#dc2626'
      ctx.fillRect(0, 0, width / 2, height / 2)
      ctx.fillStyle = '#1d4ed8'
      ctx.fillRect(width / 2, height / 2, width / 2, height / 2)
      const blob = await canvas.convertToBlob({ type: 'image/png' })
      return blob.arrayBuffer()
    }

    const inspectPdfBytes = (
      pdfData: ArrayBuffer,
      predicate: (r: number, g: number, b: number) => boolean,
    ) => {
      const doc = new mupdf.PDFDocument(new Uint8Array(pdfData))
      try {
        const p = doc.loadPage(0)
        try {
          const bounds = p.getBounds('CropBox')
          const pix = p.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true)
          try {
            const w = pix.getWidth()
            const h = pix.getHeight()
            const data = pix.getPixels()
            let x0 = w
            let y0 = h
            let x1 = -1
            let y1 = -1
            let count = 0
            for (let y = 0; y < h; y += 1) {
              for (let x = 0; x < w; x += 1) {
                const idx = (y * w + x) * 3
                if (predicate(data[idx]!, data[idx + 1]!, data[idx + 2]!)) {
                  count += 1
                  if (x < x0) x0 = x
                  if (y < y0) y0 = y
                  if (x > x1) x1 = x
                  if (y > y1) y1 = y
                }
              }
            }
            const pageObj = doc.findPage(0)
            const rotateObj = pageObj.getInheritable('Rotate')
            const pageRotate = rotateObj.isNumber() ? rotateObj.asNumber() : 0
            rotateObj.destroy()
            pageObj.destroy()
            const annots = p.getAnnotations()
            const annotMeta = annots.map((a) => {
              const obj = a.getObject()
              const rawRect = obj.get('Rect').toString()
              const wae = obj.get('WAE')
              const payloadStr = wae.isDictionary() ? wae.get('Payload').asString() : null
              wae.destroy()
              obj.destroy()
              const visualRect = a.getRect()
              const name = a.getName()
              const contents = a.getContents()
              a.destroy()
              return { name, contents, rawRect, visualRect, payload: payloadStr ? JSON.parse(payloadStr) : null }
            })
            return {
              pageW: bounds[2] - bounds[0],
              pageH: bounds[3] - bounds[1],
              pageRotate,
              ink: count > 0 ? { x0, y0, x1: x1 + 1, y1: y1 + 1, w: x1 - x0 + 1, h: y1 - y0 + 1, count } : null,
              annotMeta,
            }
          } finally {
            pix.destroy()
          }
        } finally {
          p.destroy()
        }
      } finally {
        doc.destroy()
      }
    }

    const isRed = (r: number, g: number, b: number) => r > 170 && g < 80 && b < 80
    const isBlue = (r: number, g: number, b: number) => b > 170 && r < 80 && g < 110
    const isGreen = (r: number, g: number, b: number) => g > 130 && r < 80 && b < 80

    // --- Case 1b: Built-in font FreeText ("HELLO_WORLD") rotated 90, 180, 270 + undo/redo + non-WAE preservation ---
    const client1b = new MuPdfWorkerClient(`rot-1b-${crypto.randomUUID()}`)
    let case1b: Record<string, unknown>
    try {
      await client1b.open(decode(basePdf))
      const textId = crypto.randomUUID()
      await client1b.upsertText({
        id: textId,
        type: 'text',
        pageIndex: 0,
        rect: { x: 0.1, y: 0.25, width: 0.65, height: 0.1 },
        text: 'HELLO_WORLD',
        align: 'left',
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 18,
        underline: false,
        color: '#cc0000',
      })
      const snap0 = inspectPdfBytes((await client1b.save()).data, isRed)
      const rot90 = await client1b.rotatePages([0], 90)
      const snap90 = inspectPdfBytes((await client1b.save()).data, isRed)
      await client1b.rotatePages([0], 90)
      const snap180 = inspectPdfBytes((await client1b.save()).data, isRed)
      await client1b.rotatePages([0], 90)
      const snap270 = inspectPdfBytes((await client1b.save()).data, isRed)

      // Undo back to 180, 90, 0 and verify restoration
      await client1b.undo()
      await client1b.undo()
      const undoneTo0 = await client1b.undo()
      const snapUndo0 = inspectPdfBytes((await client1b.save()).data, isRed)
      const redoneTo90 = await client1b.redo()
      const snapRedo90 = inspectPdfBytes((await client1b.save()).data, isRed)

      const wae0 = snap0.annotMeta.find((a) => a.name === `WAE:${textId}`)!
      const wae90 = snap90.annotMeta.find((a) => a.name === `WAE:${textId}`)!
      const nonWae0 = snap0.annotMeta.find((a) => a.contents === 'Standard Non-WAE Note')!
      const nonWae90 = snap90.annotMeta.find((a) => a.contents === 'Standard Non-WAE Note')!

      const rec90 = rot90.annotations.find((a) => a.id === textId)
      case1b = {
        ink0: snap0.ink,
        ink90: snap90.ink,
        ink180: snap180.ink,
        ink270: snap270.ink,
        rawRectUnchanged: wae0.rawRect === wae90.rawRect,
        nonWaeRawRectUnchanged: nonWae0.rawRect === nonWae90.rawRect,
        appearanceRotAt90: rec90 && 'appearanceRotation' in rec90 ? rec90.appearanceRotation : undefined,
        payloadAppearanceRotAt90: wae90.payload?.appearanceRotation,
        undoRotate: snapUndo0.pageRotate,
        undoRectMatchesOrig: Math.abs((undoneTo0.annotations.find((a) => a.id === textId)?.rect.x ?? -1) - wae0.payload.rect.x) < 1e-4,
        redoRotate: snapRedo90.pageRotate,
        redoRectMatches90: Math.abs((redoneTo90.annotations.find((a) => a.id === textId)?.rect.x ?? -1) - wae90.payload.rect.x) < 1e-4,
      }
    } finally {
      client1b.dispose()
    }

    // --- Case 1c: Uncached custom-font FreeText rotated 90 degrees ---
    let case1c: Record<string, unknown>
    const client1cCreate = new MuPdfWorkerClient(`rot-1c-create-${crypto.randomUUID()}`)
    let saved1c: ArrayBuffer
    const customId = crypto.randomUUID()
    try {
      await client1cCreate.open(decode(basePdf))
      await client1cCreate.upsertText(
        {
          id: customId,
          type: 'text',
          pageIndex: 0,
          rect: { x: 0.1, y: 0.3, width: 0.65, height: 0.1 },
          text: 'CUSTOM_FONT_LINE',
          align: 'left',
          font: { fontId: 'custom:liberation-sans', familyName: 'Liberation Sans', faceIndex: 0, weight: 400, style: 'normal' },
          fontSize: 16,
          underline: false,
          color: '#008800',
        },
        decode(customFontB64),
      )
      saved1c = (await client1cCreate.save()).data
    } finally {
      client1cCreate.dispose()
    }
    const snap1cBefore = inspectPdfBytes(saved1c, isGreen)
    // Reopen in a fresh worker where custom:liberation-sans is NOT cached
    const client1cRotate = new MuPdfWorkerClient(`rot-1c-rotate-${crypto.randomUUID()}`)
    try {
      await client1cRotate.open(saved1c.slice(0))
      const rotated1c = await client1cRotate.rotatePages([0], 90)
      const saved1cAfter = (await client1cRotate.save()).data
      const snap1cAfter = inspectPdfBytes(saved1cAfter, isGreen)
      // Also verify moving rotated custom-font FreeText via updateGeometry preserves rotated appearance without throwing
      const rotatedRec = rotated1c.annotations.find((a) => a.id === customId)!
      await client1cRotate.updateGeometry({
        ...rotatedRec,
        rect: {
          ...rotatedRec.rect,
          x: Math.min(0.85, rotatedRec.rect.x + 0.05),
          y: Math.min(0.85, rotatedRec.rect.y + 0.05),
        },
      })
      const snap1cMoved = inspectPdfBytes((await client1cRotate.save()).data, isGreen)
      case1c = {
        before: snap1cBefore.ink,
        after: snap1cAfter.ink,
        moved: snap1cMoved.ink,
        appearanceRotation: 'appearanceRotation' in rotatedRec ? rotatedRec.appearanceRotation : undefined,
      }
    } finally {
      client1cRotate.dispose()
    }

    // --- Cases 1d, 4.2-rotatePages-wae-orientation, and move rotated Stamp via updateGeometry ---
    const pngBuf = await makeAsymmetricPng(160, 90)
    const client1d = new MuPdfWorkerClient(`rot-1d-${crypto.randomUUID()}`)
    let case1d: Record<string, unknown>
    try {
      await client1d.open(decode(basePdf))
      const stampId = crypto.randomUUID()
      // 160x90pt on a 300x400pt page: width=160/300, height=90/400
      await client1d.createImage(
        {
          id: stampId,
          type: 'image',
          pageIndex: 0,
          rect: { x: 30 / 300, y: 40 / 400, width: 160 / 300, height: 90 / 400 },
          mimeType: 'image/png',
        },
        pngBuf.slice(0),
      )
      const snap0Red = inspectPdfBytes((await client1d.save()).data, isRed)
      const snap0Blue = inspectPdfBytes((await client1d.save()).data, isBlue)
      const rot90 = await client1d.rotatePages([0], 90)
      const saved90 = (await client1d.save()).data
      const snap90Red = inspectPdfBytes(saved90, isRed)
      const snap90Blue = inspectPdfBytes(saved90, isBlue)

      // Move rotated Stamp by (+20pt, +15pt) on 400x300 rotated page via updateGeometry
      const stampRec90 = rot90.annotations.find((a) => a.id === stampId)!
      await client1d.updateGeometry({
        ...stampRec90,
        rect: {
          x: stampRec90.rect.x + 20 / 400,
          y: stampRec90.rect.y + 15 / 300,
          width: stampRec90.rect.width,
          height: stampRec90.rect.height,
        },
      })
      const savedMoved = (await client1d.save()).data
      const snapMovedRed = inspectPdfBytes(savedMoved, isRed)
      const snapMovedBlue = inspectPdfBytes(savedMoved, isBlue)

      case1d = {
        red0: snap0Red.ink,
        blue0: snap0Blue.ink,
        red90: snap90Red.ink,
        blue90: snap90Blue.ink,
        redMoved: snapMovedRed.ink,
        blueMoved: snapMovedBlue.ink,
        appearanceRotation: 'appearanceRotation' in stampRec90 ? stampRec90.appearanceRotation : undefined,
      }
    } finally {
      client1d.dispose()
    }

    // --- Case 1e: Add new FreeText + Stamp on a 90-deg page, then rotate to 180 + save & reopen ---
    const client1e = new MuPdfWorkerClient(`rot-1e-${crypto.randomUUID()}`)
    let case1e: Record<string, unknown>
    try {
      await client1e.open(decode(basePdf))
      await client1e.rotatePages([0], 90)
      const text90Id = crypto.randomUUID()
      const stamp90Id = crypto.randomUUID()
      await client1e.upsertText({
        id: text90Id,
        type: 'text',
        pageIndex: 0,
        rect: { x: 0.1, y: 0.15, width: 0.5, height: 0.12 },
        text: 'UPRIGHT_AT_90',
        align: 'left',
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 16,
        underline: false,
        color: '#008800',
      })
      await client1e.createImage(
        {
          id: stamp90Id,
          type: 'image',
          pageIndex: 0,
          rect: { x: 40 / 400, y: 120 / 300, width: 160 / 400, height: 90 / 300 },
          mimeType: 'image/png',
        },
        pngBuf.slice(0),
      )
      const savedAt90 = (await client1e.save()).data
      const textAt90 = inspectPdfBytes(savedAt90, isGreen).ink
      const stampAt90 = inspectPdfBytes(savedAt90, isRed).ink

      await client1e.rotatePages([0], 90) // now 180
      const savedAt180 = (await client1e.save()).data
      const textAt180 = inspectPdfBytes(savedAt180, isGreen).ink
      const stampAt180 = inspectPdfBytes(savedAt180, isRed).ink

      // Save & reopen in fresh client
      const reopen1e = new MuPdfWorkerClient(`rot-1e-reopen-${crypto.randomUUID()}`)
      let reopenedAnnots: Array<{ id: string; appearanceRotation?: number }> = []
      try {
        const opened = await reopen1e.open(savedAt180.slice(0))
        reopenedAnnots = opened.annotations.map((a) => ({
          id: a.id,
          appearanceRotation: 'appearanceRotation' in a ? a.appearanceRotation : undefined,
        }))
      } finally {
        reopen1e.dispose()
      }
      case1e = {
        textAt90,
        stampAt90,
        textAt180,
        stampAt180,
        text90AppRot: reopenedAnnots.find((a) => a.id === text90Id)?.appearanceRotation,
        stamp90AppRot: reopenedAnnots.find((a) => a.id === stamp90Id)?.appearanceRotation,
      }
    } finally {
      client1e.dispose()
    }

    // --- Case 1h: Non-zero origin MediaBox + CropBox + inherited /Rotate ---
    const client1h = new MuPdfWorkerClient(`rot-1h-${crypto.randomUUID()}`)
    let case1h: Record<string, unknown>
    try {
      await client1h.open(decode(cropBoxPdf))
      const cropId = crypto.randomUUID()
      await client1h.upsertText({
        id: cropId,
        type: 'text',
        pageIndex: 0,
        rect: { x: 0.1, y: 0.25, width: 0.7, height: 0.1 },
        text: 'CROPBOX_LINE',
        align: 'left',
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 16,
        underline: false,
        color: '#cc0000',
      })
      const snapBefore = inspectPdfBytes((await client1h.save()).data, isRed)
      await client1h.rotatePages([0], 90)
      const savedAfter = (await client1h.save()).data
      const snapAfter = inspectPdfBytes(savedAfter, isRed)
      const reopen1h = new MuPdfWorkerClient(`rot-1h-reopen-${crypto.randomUUID()}`)
      let reopenedRectMatch = false
      try {
        const opened = await reopen1h.open(savedAfter.slice(0))
        const rec = opened.annotations.find((a) => a.id === cropId)
        const waeAfter = snapAfter.annotMeta.find((a) => a.name === `WAE:${cropId}`)
        reopenedRectMatch = Boolean(
          rec && waeAfter
          && Math.abs(rec.rect.x - waeAfter.payload.rect.x) < 1e-4
          && Math.abs(rec.rect.y - waeAfter.payload.rect.y) < 1e-4
          && Math.abs(rec.rect.width - waeAfter.payload.rect.width) < 1e-4
          && Math.abs(rec.rect.height - waeAfter.payload.rect.height) < 1e-4,
        )
      } finally {
        reopen1h.dispose()
      }

      // Inherited /Rotate 90 on parent /Pages
      const clientInh = new MuPdfWorkerClient(`rot-inh-${crypto.randomUUID()}`)
      let inhRotateAfter = 0
      let inhAppRot: number | undefined
      try {
        await clientInh.open(decode(inheritedRotatePdf))
        const inhId = crypto.randomUUID()
        await clientInh.upsertText({
          id: inhId,
          type: 'text',
          pageIndex: 0,
          rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.12 },
          text: 'INHERITED_ROT',
          align: 'left',
          font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
          fontSize: 14,
          underline: false,
          color: '#cc0000',
        })
        const rotInh = await clientInh.rotatePages([0], 90)
        const inhRec = rotInh.annotations.find((a) => a.id === inhId)
        inhAppRot = inhRec && 'appearanceRotation' in inhRec ? inhRec.appearanceRotation : undefined
        inhRotateAfter = inspectPdfBytes((await clientInh.save()).data, isRed).pageRotate
      } finally {
        clientInh.dispose()
      }

      case1h = {
        before: snapBefore.ink,
        after: snapAfter.ink,
        reopenedRectMatch,
        inhRotateAfter,
        inhAppRot,
      }
    } finally {
      client1h.dispose()
    }

    return { case1b, case1c, case1d, case1e, case1h }
  }, {
    clientUrl: sourceUrl('src/lightweight-office/pdf/mupdf-client.ts'),
    mupdfUrl: sourceUrl('node_modules/mupdf/dist/mupdf.js'),
    basePdf: buildCustomPagePdfBase64({ includeNonWaeAnnot: true }),
    cropBoxPdf: buildCustomPagePdfBase64({
      mediaBox: [50, 100, 350, 500],
      cropBox: [70, 120, 330, 480],
      bodyPos: [100, 420],
    }),
    inheritedRotatePdf: buildCustomPagePdfBase64({ inheritedRotate: 90 }),
    customFontB64: customFontBase64,
  })

  // Case 1b assertions: single-line HELLO_WORLD rotates cleanly 90/180/270, undo/redo restores, non-WAE untouched
  const c1b = result.case1b as {
    ink0: { w: number; h: number }
    ink90: { w: number; h: number }
    ink180: { w: number; h: number }
    ink270: { w: number; h: number }
    rawRectUnchanged: boolean
    nonWaeRawRectUnchanged: boolean
    appearanceRotAt90: number
    payloadAppearanceRotAt90: number
    undoRotate: number
    undoRectMatchesOrig: boolean
    redoRotate: number
    redoRectMatches90: boolean
  }
  expect(c1b.rawRectUnchanged).toBe(true)
  expect(c1b.nonWaeRawRectUnchanged).toBe(true)
  expect(c1b.appearanceRotAt90).toBe(0)
  expect(c1b.payloadAppearanceRotAt90).toBe(0)
  expect(c1b.ink0.w).toBeGreaterThan(c1b.ink0.h * 3)
  expect(c1b.ink90.h / c1b.ink0.w).toBeGreaterThan(0.92)
  expect(c1b.ink90.h / c1b.ink0.w).toBeLessThan(1.08)
  expect(c1b.ink90.w / c1b.ink0.h).toBeGreaterThan(0.85)
  expect(c1b.ink90.w / c1b.ink0.h).toBeLessThan(1.15)
  expect(c1b.ink180.w / c1b.ink0.w).toBeGreaterThan(0.92)
  expect(c1b.ink180.w / c1b.ink0.w).toBeLessThan(1.08)
  expect(c1b.ink270.h / c1b.ink0.w).toBeGreaterThan(0.92)
  expect(c1b.ink270.h / c1b.ink0.w).toBeLessThan(1.08)
  expect(c1b.undoRotate).toBe(0)
  expect(c1b.undoRectMatchesOrig).toBe(true)
  expect(c1b.redoRotate).toBe(90)
  expect(c1b.redoRectMatches90).toBe(true)

  // Case 1c assertions: uncached custom font keeps ~1.00x width/height ratios (no 0.30x/3.33x stretch)
  const c1c = result.case1c as {
    before: { w: number; h: number }
    after: { w: number; h: number }
    moved: { w: number; h: number }
    appearanceRotation: number
  }
  expect(c1c.appearanceRotation).toBe(0)
  expect(c1c.after.h / c1c.before.w).toBeGreaterThan(0.92)
  expect(c1c.after.h / c1c.before.w).toBeLessThan(1.08)
  expect(c1c.after.w / c1c.before.h).toBeGreaterThan(0.85)
  expect(c1c.after.w / c1c.before.h).toBeLessThan(1.15)
  // Moving rotated custom-font FreeText preserves rotated dimensions
  expect(c1c.moved.h / c1c.after.h).toBeGreaterThan(0.92)
  expect(c1c.moved.h / c1c.after.h).toBeLessThan(1.08)

  // Case 1d & 4.2 assertions: 160x90 Stamp rotates clockwise with page, keeps ~1.00x aspect fidelity, and moves cleanly
  const c1d = result.case1d as {
    red0: { x0: number; y0: number; w: number; h: number }
    blue0: { x0: number; y0: number; w: number; h: number }
    red90: { x0: number; y0: number; w: number; h: number }
    blue90: { x0: number; y0: number; w: number; h: number }
    redMoved: { x0: number; y0: number; w: number; h: number }
    blueMoved: { x0: number; y0: number; w: number; h: number }
    appearanceRotation: number
  }
  expect(c1d.appearanceRotation).toBe(0)
  // At 0 deg: red is top-left (80x45), blue is bottom-right (80x45)
  expect(c1d.red0.x0).toBeLessThan(c1d.blue0.x0)
  expect(c1d.red0.y0).toBeLessThan(c1d.blue0.y0)
  // At 90 deg CW: red moves to top-right (45x80), blue moves to bottom-left (45x80)
  expect(c1d.red90.x0).toBeGreaterThan(c1d.blue90.x0)
  expect(c1d.red90.y0).toBeLessThan(c1d.blue90.y0)
  expect(c1d.red90.w / c1d.red0.h).toBeGreaterThan(0.95)
  expect(c1d.red90.w / c1d.red0.h).toBeLessThan(1.05)
  expect(c1d.red90.h / c1d.red0.w).toBeGreaterThan(0.95)
  expect(c1d.red90.h / c1d.red0.w).toBeLessThan(1.05)
  // Moving rotated Stamp by (+20, +15) shifts both quadrants cleanly without distortion
  expect(Math.abs((c1d.redMoved.x0 - c1d.red90.x0) - 20)).toBeLessThanOrEqual(2)
  expect(Math.abs((c1d.redMoved.y0 - c1d.red90.y0) - 15)).toBeLessThanOrEqual(2)
  expect(c1d.redMoved.x0).toBeGreaterThan(c1d.blueMoved.x0)
  expect(c1d.redMoved.w / c1d.red90.w).toBeGreaterThan(0.95)
  expect(c1d.redMoved.h / c1d.red90.h).toBeGreaterThan(0.95)

  // Case 1e assertions: annotations created on a 90 deg page are upright at 90, rotate rigidly at 180, persist across save/reopen
  const c1e = result.case1e as {
    textAt90: { w: number; h: number }
    stampAt90: { w: number; h: number }
    textAt180: { w: number; h: number }
    stampAt180: { w: number; h: number }
    text90AppRot: number
    stamp90AppRot: number
  }
  expect(c1e.textAt90.w).toBeGreaterThan(c1e.textAt90.h * 3)
  expect(c1e.stampAt90.w).toBeGreaterThan(c1e.stampAt90.h)
  expect(c1e.textAt180.h / c1e.textAt90.w).toBeGreaterThan(0.92)
  expect(c1e.textAt180.h / c1e.textAt90.w).toBeLessThan(1.08)
  expect(c1e.stampAt180.h / c1e.stampAt90.w).toBeGreaterThan(0.95)
  expect(c1e.stampAt180.h / c1e.stampAt90.w).toBeLessThan(1.05)
  expect(c1e.text90AppRot).toBe(90)
  expect(c1e.stamp90AppRot).toBe(90)

  // Case 1h assertions: non-zero origin MediaBox/CropBox + inherited /Rotate
  const c1h = result.case1h as {
    before: { w: number; h: number }
    after: { w: number; h: number }
    reopenedRectMatch: boolean
    inhRotateAfter: number
    inhAppRot: number
  }
  expect(c1h.after.h / c1h.before.w).toBeGreaterThan(0.92)
  expect(c1h.after.h / c1h.before.w).toBeLessThan(1.08)
  expect(c1h.reopenedRectMatch).toBe(true)
  expect(c1h.inhRotateAfter).toBe(180)
  expect(c1h.inhAppRot).toBe(90)

  expect(pageErrors).toEqual([])
})
