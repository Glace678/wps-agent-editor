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

    const handleInvoke = async (command: string, args?: unknown): Promise<unknown> => {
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
        readCount += 1
        ;(window as unknown as { __WAE_PDF_READ_COUNT__: number }).__WAE_PDF_READ_COUNT__ = readCount
        return currentPdf.slice()
      }
      if (command === 'documents_save_binary') {
        const bytes = binaryBytes(args)
        if (!bytes) throw new Error('PDF save did not use the binary desktop channel')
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
    const invoke = async (command: string, args?: unknown): Promise<unknown> => {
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
  // Unrelated Redact annotation + WAE note + WAE stamp preserved in original order before new FreeText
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
    page1ImagesAfter: 2,
    overlapErrorCode: 'image-not-isolatable',
  })
  expect(pageErrors).toEqual([])
})
