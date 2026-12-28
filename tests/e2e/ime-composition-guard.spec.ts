import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

async function installDesktopMock(
  page: Page,
  options: {
    filePath: string
    extension: string
    content: string
    recentFiles?: Array<{ path: string; name: string; lastOpened: number }>
    agents?: Array<Record<string, unknown>>
    providers?: Array<Record<string, unknown>>
    authStatus?: Record<string, { configured: boolean; type: string }>
  },
): Promise<void> {
  await page.addInitScript(
    ({ filePath, extension, content, recentFiles, agents, providers, authStatus }) => {
      const encoded = Array.from(new TextEncoder().encode(content))
      const renameCalls: Array<{ path: string; newName: string }> = []
      Object.assign(window, { __IME_E2E_RENAME_CALLS__: renameCalls })

      const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
        if (command === 'plugin:event|listen') return 1
        if (command === 'plugin:event|unlisten') return null
        if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
        if (command === 'files_session_load') {
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path: filePath, grantId: 'doc-grant' }],
            activeFile: filePath,
          }
        }
        if (command === 'files_stat') {
          return {
            exists: true,
            size: encoded.length,
            modifiedAt: 1_788_825_600_000,
            createdAt: 1_788_825_600_000,
            extension,
          }
        }
        if (command === 'documents_read_file') return Uint8Array.from(encoded)
        if (command === 'files_read_text') return content
        if (command === 'files_get_recent') return recentFiles ?? []
        if (command === 'files_rename') {
          renameCalls.push({
            path: String(args?.path ?? ''),
            newName: String(args?.newName ?? ''),
          })
          return { success: true, recent: recentFiles ?? [] }
        }
        if (command === 'providers_auth_status') return authStatus ?? {}
        if (command === 'providers_list') return providers ?? []
        if (command === 'agents_list') return agents ?? []
        if (command === 'agents_conversations_import_codex') {
          return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
        }
        if (
          [
            'files_list',
            'files_search',
            'agents_conversations_list',
            'documents_list_fonts',
            'app_take_startup_files',
            'app_take_recovery_notices',
          ].includes(command)
        ) {
          return []
        }
        return { success: true }
      }

      Object.assign(window, {
        __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      })
    },
    options,
  )
}

test('guards TextEditor FindBar Enter and Escape during IME composition and Safari post-compositionend grace window', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installDesktopMock(page, {
    filePath: '/mock/ime-find.txt',
    extension: 'txt',
    content: '测试一\n测试二\n测试三\n',
  })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  // Wait for TextEditor textarea to mount and open FindBar via Ctrl+F.
  const editorTextarea = page.locator('textarea').first()
  await editorTextarea.waitFor({ state: 'visible', timeout: 30_000 })
  await editorTextarea.click()
  await page.keyboard.press('Control+f')

  const findInput = page.getByTestId('text-find-input')
  await findInput.waitFor({ state: 'visible', timeout: 10_000 })
  await findInput.fill('测试')

  // Verify initial match counter shows 1/3 and selection has not jumped yet.
  const matchCounter = findInput.locator('xpath=following-sibling::span[1]')
  await expect(matchCounter).toHaveText('1/3')
  const selectionBeforeIme = await editorTextarea.evaluate((el) => ({
    start: (el as HTMLTextAreaElement).selectionStart,
    end: (el as HTMLTextAreaElement).selectionEnd,
  }))
  expect(selectionBeforeIme.end - selectionBeforeIme.start).toBe(0)

  // Dispatch compositionstart + composing Enter/Escape (isComposing: true and keyCode: 229)
  // + compositionend + immediate Safari trailing Enter/Escape within the grace window.
  await findInput.evaluate((input) => {
    const dispatchKey = (key: string, opts: { isComposing?: boolean; keyCode?: number }) => {
      const ev = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        isComposing: opts.isComposing ?? false,
      })
      if (typeof opts.keyCode === 'number') {
        Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
      }
      input.dispatchEvent(ev)
    }

    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: 'ceshi' }))
    dispatchKey('Enter', { isComposing: true, keyCode: 13 })
    dispatchKey('Enter', { isComposing: false, keyCode: 229 })
    dispatchKey('Escape', { isComposing: true, keyCode: 27 })
    dispatchKey('Escape', { isComposing: false, keyCode: 229 })
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '测试' }))

    // Safari / macOS WKWebView trailing keydown right after compositionend
    dispatchKey('Enter', { isComposing: false, keyCode: 13 })
    dispatchKey('Escape', { isComposing: false, keyCode: 27 })
  })

  // FindBar must still be visible and selection must NOT have jumped to a match.
  await expect(findInput).toBeVisible()
  await expect(matchCounter).toHaveText('1/3')
  const selectionAfterIme = await editorTextarea.evaluate((el) => ({
    start: (el as HTMLTextAreaElement).selectionStart,
    end: (el as HTMLTextAreaElement).selectionEnd,
  }))
  expect(selectionAfterIme).toEqual(selectionBeforeIme)

  if (process.env.WAE_IME_E2E_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_IME_E2E_SCREENSHOT })
  }

  // Wait past the 50ms post-compositionend grace window; normal Enter navigates matches
  // and normal Escape closes FindBar.
  await page.waitForTimeout(80)
  await findInput.press('Enter')
  const selectionAfterFirstEnter = await editorTextarea.evaluate((el) => ({
    start: (el as HTMLTextAreaElement).selectionStart,
    end: (el as HTMLTextAreaElement).selectionEnd,
  }))
  expect(selectionAfterFirstEnter.end - selectionAfterFirstEnter.start).toBe(2)

  await findInput.click()
  await findInput.press('Enter')
  await expect(matchCounter).toHaveText('2/3')

  await findInput.press('Escape')
  await expect(findInput).toBeHidden()
})

test('guards CodeEditor inline chat textarea Enter and Escape during IME composition and Safari grace window', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installDesktopMock(page, {
    filePath: '/mock/ime-demo.ts',
    extension: 'ts',
    content: 'export const greeting = "hello"\n',
  })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  // Wait for Monaco editor to mount inside CodeEditor.
  const monacoArea = page.locator('.monaco-editor').first()
  await monacoArea.waitFor({ state: 'visible', timeout: 30_000 })
  await monacoArea.click()

  // Open inline chat via Ctrl+I.
  await page.keyboard.press('Control+i')
  const inlineChat = page.getByTestId('code-inline-chat')
  await inlineChat.waitFor({ state: 'visible', timeout: 10_000 })

  const inlineTextarea = inlineChat.locator('textarea')
  await inlineTextarea.fill('帮我重构这个函数')
  await expect(inlineTextarea).toHaveValue('帮我重构这个函数')

  // Composing Enter (isComposing & keyCode 229), composing Escape, and Safari trailing Enter/Escape
  // must neither submit nor close the inline chat overlay.
  await inlineTextarea.evaluate((textarea) => {
    const dispatchKey = (key: string, opts: { isComposing?: boolean; keyCode?: number }) => {
      const ev = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        isComposing: opts.isComposing ?? false,
      })
      if (typeof opts.keyCode === 'number') {
        Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
      }
      textarea.dispatchEvent(ev)
    }

    textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: 'chonggou' }))
    dispatchKey('Enter', { isComposing: true, keyCode: 13 })
    dispatchKey('Enter', { isComposing: false, keyCode: 229 })
    dispatchKey('Escape', { isComposing: true, keyCode: 27 })
    dispatchKey('Escape', { isComposing: false, keyCode: 229 })
    textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '重构' }))

    // Safari / WKWebView trailing keydown inside grace window
    dispatchKey('Enter', { isComposing: false, keyCode: 13 })
    dispatchKey('Escape', { isComposing: false, keyCode: 27 })
  })

  await expect(inlineChat).toBeVisible()
  await expect(inlineTextarea).toHaveValue('帮我重构这个函数')

  // After the grace window expires, normal Escape closes inline chat.
  await page.waitForTimeout(80)
  await inlineTextarea.press('Escape')
  await expect(inlineChat).toBeHidden()
})

test('guards TextEditor GoToLineDialog Enter during IME composition and Safari grace window', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installDesktopMock(page, {
    filePath: '/mock/ime-goto.txt',
    extension: 'txt',
    content: '第一行\n第二行\n第三行\n第四行\n',
  })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  const editorTextarea = page.locator('textarea').first()
  await editorTextarea.waitFor({ state: 'visible', timeout: 30_000 })
  await editorTextarea.click()
  await page.keyboard.press('Control+g')

  const goToInput = page.locator('#notepad-go-to-line')
  await goToInput.waitFor({ state: 'visible', timeout: 10_000 })
  await goToInput.fill('3')

  // Composing Enter (isComposing, keyCode 229, compositionstart) and Safari trailing Enter
  // inside the post-compositionend grace window must NOT confirm or close the dialog.
  await goToInput.evaluate((input) => {
    const dispatchKey = (key: string, opts: { isComposing?: boolean; keyCode?: number }) => {
      const ev = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        isComposing: opts.isComposing ?? false,
      })
      if (typeof opts.keyCode === 'number') {
        Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
      }
      input.dispatchEvent(ev)
    }

    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: '3' }))
    dispatchKey('Enter', { isComposing: true, keyCode: 13 })
    dispatchKey('Enter', { isComposing: false, keyCode: 229 })
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '3' }))
    dispatchKey('Enter', { isComposing: false, keyCode: 13 })
  })

  await expect(goToInput).toBeVisible()

  // Wait past the 50ms post-compositionend grace window; normal Enter confirms and closes the dialog.
  await page.waitForTimeout(80)
  await goToInput.press('Enter')
  await expect(goToInput).toBeHidden()
})

test('guards AgentModelPicker Escape and ArrowDown and AgentProviderPicker ArrowDown during IME composition', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const providers = [
    {
      id: 'ollama',
      name: 'Ollama',
      api: 'http://127.0.0.1:11434/v1',
      npm: '',
      env: [],
      protocol: 'openaiCompatible',
      defaultModel: 'llama3.2',
      models: [
        { id: 'llama3.2', name: 'Llama 3.2' },
        { id: 'qwen2.5', name: 'Qwen 2.5' },
      ],
      isCustom: false,
      isLocal: true,
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      api: 'https://api.deepseek.com/v1',
      npm: '',
      env: [],
      protocol: 'openaiCompatible',
      defaultModel: 'deepseek-chat',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      isCustom: false,
      isLocal: false,
    },
  ]
  const agents = [
    {
      id: 'writer',
      name: 'Writer',
      role: 'Assistant',
      systemPrompt: 'Help edit documents.',
      providerId: 'ollama',
      model: 'llama3.2',
      reasoning: null,
      color: '#2563eb',
      enabled: true,
      description: null,
    },
  ]

  await installDesktopMock(page, {
    filePath: '/mock/ime-agent.txt',
    extension: 'txt',
    content: 'Agent IME test\n',
    providers,
    agents,
    authStatus: { deepseek: { configured: true, type: 'api' } },
  })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  // 1. Open AgentModelPicker by selecting the mocked agent.
  const agentTrigger = page.getByTestId('agent-selector-trigger')
  await expect(agentTrigger).toBeVisible({ timeout: 30_000 })
  await agentTrigger.click()
  await page.getByTestId('agent-option-writer').click()

  const modelTrigger = page.getByTestId('agent-model-picker-trigger')
  await expect(modelTrigger).toBeVisible()
  await modelTrigger.click()

  const modelPicker = page.getByTestId('agent-model-picker')
  const modelSearch = page.getByTestId('agent-model-search')
  await expect(modelPicker).toBeVisible()
  await expect(modelSearch).toBeFocused()
  await expect(modelPicker.locator('[role="option"]').first()).toBeVisible()

  await modelSearch.evaluate((input) => {
    const dispatchKey = (key: string, opts: { isComposing?: boolean; keyCode?: number }) => {
      const ev = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        isComposing: opts.isComposing ?? false,
      })
      if (typeof opts.keyCode === 'number') {
        Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
      }
      input.dispatchEvent(ev)
    }

    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: 'qianwen' }))
    dispatchKey('ArrowDown', { isComposing: true, keyCode: 40 })
    dispatchKey('ArrowDown', { isComposing: false, keyCode: 229 })
    dispatchKey('Escape', { isComposing: true, keyCode: 27 })
    dispatchKey('Escape', { isComposing: false, keyCode: 229 })
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '千问' }))
    // Safari trailing Escape inside grace window must not close the picker
    dispatchKey('Escape', { isComposing: false, keyCode: 27 })
  })

  await expect(modelPicker).toBeVisible()
  await expect(modelSearch).toBeFocused()

  if (process.env.WAE_IME_PICKER_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_IME_PICKER_SCREENSHOT })
  }

  // Wait past grace window; normal ArrowDown moves focus to option 0 and normal Escape closes picker.
  await page.waitForTimeout(80)
  await modelSearch.press('ArrowDown')
  await expect(modelPicker.locator('[role="option"]').first()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(modelPicker).toBeHidden()
  await expect(modelTrigger).toBeFocused()

  // 2. Open AgentProviderPicker inside New Agent dialog and verify keyboard.onSearchKeyDown IME guard.
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('app-menu:new-agent'))
  })
  const providerTrigger = page.getByTestId('agent-provider-select')
  await expect(providerTrigger).toBeVisible()
  await providerTrigger.click()

  const providerMenu = page.getByTestId('agent-provider-menu')
  const providerSearch = page.getByTestId('agent-provider-search')
  await expect(providerMenu).toBeVisible()
  await expect(providerSearch).toBeFocused()

  await providerSearch.evaluate((input) => {
    const dispatchKey = (key: string, opts: { isComposing?: boolean; keyCode?: number }) => {
      const ev = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        isComposing: opts.isComposing ?? false,
      })
      if (typeof opts.keyCode === 'number') {
        Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
      }
      input.dispatchEvent(ev)
    }

    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: 'shendu' }))
    dispatchKey('ArrowDown', { isComposing: true, keyCode: 40 })
    dispatchKey('ArrowDown', { isComposing: false, keyCode: 229 })
    dispatchKey('Escape', { isComposing: true, keyCode: 27 })
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '深度' }))
    dispatchKey('Escape', { isComposing: false, keyCode: 27 })
  })

  await expect(providerMenu).toBeVisible()
  await expect(providerSearch).toBeFocused()

  await page.waitForTimeout(80)
  await providerSearch.press('ArrowDown')
  await expect(providerMenu.locator('[role="option"]').first()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(providerMenu).toBeHidden()
})

test('recovers global shortcuts after composing input unmounts or window blurs without compositionend', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installDesktopMock(page, {
    filePath: '/mock/ime-self-heal.txt',
    extension: 'txt',
    content: '第一行\n第二行\n第三行\n',
  })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  const editorTextarea = page.locator('textarea').first()
  await editorTextarea.waitFor({ state: 'visible', timeout: 30_000 })
  await editorTextarea.click()

  // 1. Start IME composition inside a transient input and remove it without firing compositionend.
  await page.evaluate(() => {
    const tempInput = document.createElement('input')
    tempInput.id = 'ime-transient-unmount-input'
    document.body.appendChild(tempInput)
    tempInput.focus()
    tempInput.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: 'ceshi' }))
    tempInput.remove()
  })

  // Global shortcut Ctrl+F must immediately work again (no permanent IME deadlock).
  await editorTextarea.click()
  await page.keyboard.press('Control+f')
  const findInput = page.getByTestId('text-find-input')
  await expect(findInput).toBeVisible({ timeout: 10_000 })

  // 2. Start IME composition inside FindBar input, then simulate window blur dropping compositionend.
  await findInput.evaluate((input) => {
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: 'diyi' }))
    window.dispatchEvent(new Event('blur'))
  })

  // Normal Escape must immediately close FindBar because window blur reset tracker.composing.
  await findInput.press('Escape')
  await expect(findInput).toBeHidden()

  // Global shortcut Ctrl+G must also open GoToLineDialog immediately.
  await editorTextarea.click()
  await page.keyboard.press('Control+g')
  await expect(page.locator('#notepad-go-to-line')).toBeVisible({ timeout: 10_000 })
})

test('guards PdfToolbar page input Enter and Escape during IME composition and WKWebView grace window', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))

  // Build a minimal 2-page PDF so PdfToolbar renders page 1 / 2 and allows page navigation.
  const twoPagePdfBytes = (() => {
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] >>',
    ]
    let pdf = '%PDF-1.4\n'
    const offsets: number[] = []
    objects.forEach((body, idx) => {
      offsets[idx] = pdf.length
      pdf += `${idx + 1} 0 obj\n${body}\nendobj\n`
    })
    const xref = pdf.length
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
    return Array.from(new TextEncoder().encode(pdf))
  })()

  await page.addInitScript((pdfBytes) => {
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/ime-pages.pdf', grantId: 'pdf-grant' }],
          activeFile: '/mock/ime-pages.pdf',
        }
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: pdfBytes.length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'pdf',
        }
      }
      if (command === 'documents_read_file') return Uint8Array.from(pdfBytes)
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (
        [
          'files_list',
          'files_search',
          'files_get_recent',
          'providers_list',
          'agents_list',
          'agents_conversations_list',
          'documents_list_fonts',
          'app_take_startup_files',
          'app_take_recovery_notices',
        ].includes(command)
      ) {
        return []
      }
      return { success: true }
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, twoPagePdfBytes)

  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  const pageInput = page.getByTestId('pdf-page-input')
  await pageInput.waitFor({ state: 'visible', timeout: 45_000 })
  await expect(page.getByTestId('pdf-page-total')).toContainText('2', { timeout: 30_000 })

  await pageInput.click()
  await pageInput.fill('2')
  await expect(pageInput).toHaveValue('2')
  await expect(pageInput).toBeFocused()

  // Composing Enter/Escape and WKWebView trailing Enter/Escape within 50ms of compositionend
  // must neither blur the page input nor revert the draft back to '1'.
  await pageInput.evaluate((input) => {
    const dispatchKey = (key: string, opts: { isComposing?: boolean; keyCode?: number }) => {
      const ev = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        isComposing: opts.isComposing ?? false,
      })
      if (typeof opts.keyCode === 'number') {
        Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
      }
      input.dispatchEvent(ev)
    }

    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: '2' }))
    dispatchKey('Enter', { isComposing: true, keyCode: 13 })
    dispatchKey('Escape', { isComposing: false, keyCode: 229 })
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '2' }))
    // WKWebView trailing Enter and Escape inside 50ms grace window
    dispatchKey('Enter', { isComposing: false, keyCode: 13 })
    dispatchKey('Escape', { isComposing: false, keyCode: 27 })
  })

  await expect(pageInput).toBeFocused()
  await expect(pageInput).toHaveValue('2')

  if (process.env.WAE_IME_PDF_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_IME_PDF_SCREENSHOT })
  }

  // Wait past the 50ms grace window; normal Escape restores '1' and blurs the input.
  await page.waitForTimeout(80)
  await pageInput.press('Escape')
  await expect(pageInput).not.toBeFocused()
  await expect(pageInput).toHaveValue('1')
})

test('TextEditor commits >600ms Chinese IME composition as a single undo step and leaves no dirty state on cancel', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installDesktopMock(page, {
    filePath: '/mock/ime-history.txt',
    extension: 'txt',
    content: '初始文本 ',
  })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  const editorTextarea = page.getByTestId('text-editor-input')
  await editorTextarea.waitFor({ state: 'visible', timeout: 30_000 })
  await expect(editorTextarea).toHaveValue('初始文本 ')
  await editorTextarea.click()

  // 1. Cancel IME composition after >600ms: no ghost history entry and document must not become dirty.
  await editorTextarea.evaluate((el) => {
    const textarea = el as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: '' }))
    setter.call(textarea, '初始文本 pinyin')
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: 'pinyin' }))
  })
  await page.waitForTimeout(700)
  await editorTextarea.evaluate((el) => {
    const textarea = el as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(textarea, '初始文本 ')
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '' }))
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false, data: '' }))
  })

  await expect(editorTextarea).toHaveValue('初始文本 ')
  await expect(page.locator('[data-testid="document-tab-dirty-dot"]')).toHaveCount(0)
  await page.keyboard.press('Control+z')
  await expect(editorTextarea).toHaveValue('初始文本 ')

  // 2. Commit Chinese IME word spanning >600ms: single Ctrl+Z must undo the whole word.
  await editorTextarea.evaluate((el) => {
    const textarea = el as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: '' }))
    setter.call(textarea, '初始文本 zhong')
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: 'zhong' }))
  })
  await page.waitForTimeout(700)
  await editorTextarea.evaluate((el) => {
    const textarea = el as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(textarea, '初始文本 中文')
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: '中文' }))
    textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: '中文' }))
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false, data: '中文' }))
  })

  await expect(editorTextarea).toHaveValue('初始文本 中文')
  if (process.env.WAE_TEXT_IME_HISTORY_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_TEXT_IME_HISTORY_SCREENSHOT })
  }

  await page.keyboard.press('Control+z')
  await expect(editorTextarea).toHaveValue('初始文本 ')
})
