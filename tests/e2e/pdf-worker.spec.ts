import { expect, test, type Page } from './support/browser-acceptance'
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
        return { path: `/mock/${defaultName}`, grantId: `save-grant-${saveDialogDefaults.length}` }
      }
      if (command === 'files_open') {
        const filePath = typeof (args as { path?: unknown } | undefined)?.path === 'string'
          ? (args as { path: string }).path
          : '/mock/editable.pdf'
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
        const rawPath = options?.headers?.['x-wae-path'] ?? options?.headers?.['X-WAE-Path'] ?? '/mock/editable.pdf'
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
      if (command === 'files_session_save') return null
      if (command === 'documents_set_current_file') return { success: true }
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
      if (command === 'files_session_save') return null
      if (command === 'documents_set_current_file') return { success: true }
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
      const pngBytes = new Uint8Array(rendered.png)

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
          pngSignature: Array.from(pngBytes.slice(0, 8)),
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
    pngSignature: [137, 80, 78, 71, 13, 10, 26, 10],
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
  await expect(page.locator('[data-page-num="1"] img')).toBeVisible({ timeout: 30_000 })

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

  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_PDF_SAVE_COUNT__: number }).__WAE_PDF_SAVE_COUNT__
  ))).toBe(1)
  await expect.poll(() => page.evaluate(() => (
    (window as unknown as { __WAE_PDF_READ_COUNT__: number }).__WAE_PDF_READ_COUNT__
  ))).toBeGreaterThanOrEqual(2)
  await expect(page.locator('.pdf-annot-text')).toHaveText('Persisted PDF annotation')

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
      if (command === 'files_session_save') return null
      if (command === 'documents_set_current_file') return { success: true }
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
      if (command === 'files_session_save') return null
      if (command === 'documents_set_current_file') return { success: true }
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

  await expect(page.locator('[data-page-num="1"] img')).toBeVisible({ timeout: 30_000 })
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
  await expect(page.locator('[data-page-num="1"] img')).toBeVisible({ timeout: 30_000 })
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

  // Saving while the caret is still in the editor must commit the pending text.
  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => (
    window as unknown as { __WAE_PDF_SAVE_COUNT__: number }
  ).__WAE_PDF_SAVE_COUNT__)).toBe(1)
  await expect(page.getByTestId('pdf-edit-mode')).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => page.evaluate(() => (
    window as unknown as { __WAE_PDF_READ_COUNT__: number }
  ).__WAE_PDF_READ_COUNT__)).toBeGreaterThanOrEqual(2)
  await expect(editor).toHaveText('Hella Word Text')
  await page.getByTestId('pdf-edit-mode').click()
  await editor.click()
  await expect(editor).toHaveAttribute('contenteditable', 'true')
  // Clicking the reopened editor places a collapsed caret inside it (branding
  // change); the saved text content is already asserted above.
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
  await expect(page.getByTestId('pdf-edit-mode')).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => page.evaluate(() => (
    window as unknown as { __WAE_PDF_READ_COUNT__: number }
  ).__WAE_PDF_READ_COUNT__)).toBeGreaterThanOrEqual(3)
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
  await expect(pdfPage.locator('img').first()).toBeVisible({ timeout: 30_000 })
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
  await expect(page.getByTestId('pdf-edit-mode')).toHaveAttribute('aria-pressed', 'false')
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

  await page.getByTestId('pdf-edit-mode').click()
  await editor.click()
  await expect(editor).toHaveAttribute('contenteditable', 'true')
  // Re-entering edit mode and clicking places a collapsed caret inside the
  // reopened editor; the saved paragraph text is already asserted above.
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
    await expect(pdfPage.locator('img').first()).toBeVisible({ timeout: 30_000 })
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
    await page.keyboard.press('Control+s')
    await expect.poll(() => page.evaluate(() => (
      window as unknown as { __WAE_PDF_SAVE_COUNT__: number }
    ).__WAE_PDF_SAVE_COUNT__)).toBe(1)
    await expect.poll(() => page.evaluate(() => (
      window as unknown as { __WAE_PDF_READ_COUNT__: number }
    ).__WAE_PDF_READ_COUNT__)).toBeGreaterThanOrEqual(2)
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
  await expect(page.locator('[data-page-num="1"] img')).toBeVisible({ timeout: 30_000 })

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
  await expect(page.locator('[data-page-num="1"] img')).toBeVisible({ timeout: 30_000 })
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

  await expect(page.locator('[data-page-num="50"] img')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('pdf-text-layer-49')).toBeAttached({ timeout: 20_000 })
  await expect(page.getByTestId('pdf-text-layer-49')).toContainText('Page 50 Heading Marker')

  // Scroll back to an intermediate page (page 20) to verify textLayerCache is never poisoned.
  await page.locator('[data-page-num="20"]').scrollIntoViewIfNeeded()
  await expect(page.locator('[data-page-num="20"] img')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('pdf-text-layer-19')).toBeAttached({ timeout: 20_000 })
  await expect(page.getByTestId('pdf-text-layer-19')).toContainText('Page 20 Heading Marker')

  expect(pageErrors).toEqual([])
  expect(consoleErrors.filter((line) => line.includes('worker-degraded') || line.includes('request-timeout'))).toEqual([])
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

  await expect(page.locator('[data-page-num="1"] img')).toBeVisible({ timeout: 30_000 })

  // 1. Open collapsible page organizer sidebar and verify thumbnails render
  await page.getByTestId('pdf-toggle-organizer').click()
  await expect(page.getByTestId('pdf-page-organizer')).toBeVisible()
  await expect(page.getByTestId('pdf-organizer-page-1').locator('img')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('pdf-organizer-page-2').locator('img')).toBeVisible({ timeout: 20_000 })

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

  // 6. Organizer mutations: select page 1, insert blank page, rotate selected page, capture verification screenshot, then delete & save
  await page.getByTestId('pdf-organizer-page-1').click()
  await page.getByTestId('pdf-organizer-insert-blank').click()
  await expect(page.getByTestId('pdf-organizer-page-3')).toBeVisible({ timeout: 15_000 })
  await page.getByTestId('pdf-organizer-rotate').click()
  await expect(page.locator('[data-page-num="1"] img')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('pdf-organizer-page-1').locator('img')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('pdf-organizer-page-2').locator('img')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('pdf-organizer-page-3').locator('img')).toBeVisible({ timeout: 15_000 })
  // Wait briefly for the rotated render to settle cleanly before capturing the screenshot
  await page.waitForTimeout(300)

  // Capture screenshot for PR visual verification
  await page.screenshot({ path: '/tmp/pdf-organizer-toolbar.png' })

  await page.getByTestId('pdf-organizer-delete').click()
  await expect(page.getByTestId('pdf-organizer-page-3')).not.toBeVisible({ timeout: 15_000 })

  // Ctrl+S persists dirty document changes back via binary save channel
  await page.keyboard.press('Control+s')
  await expect.poll(async () => page.evaluate(() => (
    (window as unknown as { __WAE_SAVE_CALLS__: Array<{ path: string; size: number; head: number[] }> }).__WAE_SAVE_CALLS__.length
  ))).toBe(5)

  expect(pageErrors).toEqual([])
})
