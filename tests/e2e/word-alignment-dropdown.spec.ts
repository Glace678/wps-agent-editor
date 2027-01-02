import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

type AlignmentKey = 'left' | 'center' | 'right' | 'justify'

const ALIGNMENT_ORDER: ReadonlyArray<AlignmentKey> = ['left', 'center', 'right', 'justify']

async function installWordAlignmentMock(page: Page, initialDocxBytes: Uint8Array): Promise<void> {
  const bytes = Array.from(initialDocxBytes)
  await page.addInitScript((rawBytes: number[]) => {
    localStorage.setItem('officeagentic-language', 'en')

    let currentBytes = rawBytes.slice()
    const win = window as unknown as {
      __WAE_WORD_SAVE_COUNT__?: number
      __WAE_SAVED_DOCX__?: number[]
    }
    win.__WAE_WORD_SAVE_COUNT__ = 0
    win.__WAE_SAVED_DOCX__ = []

    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }

    const invoke = async (command: string, args?: unknown): Promise<unknown> => {
      if (command === 'plugin:event|listen') {
        return 1
      }
      if (command === 'plugin:event|unlisten') {
        return null
      }
      if (command === 'files_get_home') {
        return { path: '/mock/workspace', grantId: 'home-grant' }
      }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/alignment-dropdown.docx', grantId: 'word-grant' }],
          activeFile: '/mock/alignment-dropdown.docx',
        }
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: currentBytes.length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'docx',
        }
      }
      if (command === 'documents_prepare_word') {
        return encodeWae1(
          {
            convertedFromLegacy: false,
            converter: null,
            nativeConversionFailed: false,
            normalizedLegacyImageCount: 0,
            normalizedTableCount: 0,
            removedUnderlineRunCount: 0,
          },
          Uint8Array.from(currentBytes),
        )
      }
      if (command === 'documents_read_file') {
        return Uint8Array.from(currentBytes)
      }
      if (command === 'documents_save_binary') {
        let u8: Uint8Array
        if (args instanceof Uint8Array) {
          u8 = args
        } else if (ArrayBuffer.isView(args)) {
          u8 = new Uint8Array(args.buffer, args.byteOffset, args.byteLength)
        } else {
          u8 = new Uint8Array(args as ArrayBuffer)
        }
        currentBytes = Array.from(u8)
        win.__WAE_SAVED_DOCX__ = currentBytes.slice()
        win.__WAE_WORD_SAVE_COUNT__ = (win.__WAE_WORD_SAVE_COUNT__ ?? 0) + 1
        return { success: true }
      }
      if (command === 'providers_auth_status') {
        return {}
      }
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (
        [
          'files_list',
          'files_search',
          'files_get_recent',
          'agents_list',
          'agents_conversations_list',
          'providers_list',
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
  }, bytes)
}

async function clickFirstLine(page: Page): Promise<void> {
  const firstLine = await page.evaluate(() => {
    const line = document.querySelector<HTMLElement>('.superdoc-line')
    if (!line) {
      return null
    }
    const rect = line.getBoundingClientRect()
    return { x: rect.left + Math.min(80, rect.width / 2), y: rect.top + rect.height / 2 }
  })
  expect(firstLine).not.toBeNull()
  if (!firstLine) {
    return
  }
  await page.mouse.click(firstLine.x, firstLine.y)
  await page.waitForTimeout(200)
}

async function openAlignmentDropdown(page: Page): Promise<void> {
  const trigger = page.locator(".word-editor-panel [data-item='btn-textAlign']").first()
  await expect(trigger).toBeVisible({ timeout: 10_000 })
  await trigger.click()
  await expect(page.locator('.alignment-buttons').first()).toBeVisible({ timeout: 10_000 })
}

async function readAlignmentDropdownState(page: Page): Promise<Record<AlignmentKey, { ariaSelected: string | null; dataActive: string | null }>> {
  return page.evaluate(() => {
    const container = document.querySelector<HTMLElement>('.alignment-buttons')
    if (!container) {
      throw new Error('Expected .alignment-buttons container to be present')
    }
    const buttons = Array.from(container.querySelectorAll<HTMLElement>('.sd-button-icon'))
    const result = {} as Record<AlignmentKey, { ariaSelected: string | null; dataActive: string | null }>
    for (const btn of buttons) {
      const label = (btn.getAttribute('aria-label') || '').toLowerCase()
      let key: AlignmentKey | null = null
      if (label.includes('left')) {
        key = 'left'
      } else if (label.includes('center')) {
        key = 'center'
      } else if (label.includes('right')) {
        key = 'right'
      } else if (label.includes('justify')) {
        key = 'justify'
      }
      if (key) {
        result[key] = {
          ariaSelected: btn.getAttribute('aria-selected'),
          dataActive: btn.getAttribute('data-active'),
        }
      }
    }
    return result
  })
}

async function expectOnlyActiveAlignment(page: Page, expected: AlignmentKey): Promise<void> {
  await expect
    .poll(
      async () => {
        const state = await readAlignmentDropdownState(page)
        return ALIGNMENT_ORDER.every((key) => {
          const item = state[key]
          if (!item) {
            return false
          }
          if (key === expected) {
            return item.ariaSelected === 'true' && item.dataActive === 'true'
          }
          return item.ariaSelected !== 'true' && item.dataActive !== 'true'
        })
      },
      {
        timeout: 5_000,
        message: `Expected only "${expected}" to have aria-selected="true" and data-active="true"`,
      },
    )
    .toBe(true)
}

const ALIGNMENT_LABEL_MATCHERS: Record<AlignmentKey, RegExp> = {
  left: /left/i,
  center: /center/i,
  right: /right/i,
  justify: /justify/i,
}

async function selectAlignmentOption(page: Page, key: AlignmentKey): Promise<void> {
  const container = page.locator('.alignment-buttons').first()
  const labelMatcher = ALIGNMENT_LABEL_MATCHERS[key]
  const buttons = container.locator('.sd-button-icon')
  const count = await buttons.count()
  for (let i = 0; i < count; i += 1) {
    const btn = buttons.nth(i)
    const ariaLabel = (await btn.getAttribute('aria-label')) ?? ''
    if (labelMatcher.test(ariaLabel)) {
      await btn.click()
      return
    }
  }
  throw new Error(`Could not find alignment option for "${key}"`)
}

test('alignment dropdown highlights active SuperDoc justification after reopening menu and after save-reopen', async ({ page, browser }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const initialDocx = await createMinimalPagedDocx(2)
  await installWordAlignmentMock(page, initialDocx)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.locator('.superdoc-line').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(400)

  await clickFirstLine(page)

  // Verify setting Center, Right, and Justify (stored as OOXML 'both') and reopening .alignment-buttons.
  for (const target of ['center', 'right', 'justify'] as const) {
    await openAlignmentDropdown(page)
    await selectAlignmentOption(page, target)
    await expect(page.locator('.alignment-buttons')).toBeHidden({ timeout: 5_000 })
    await page.waitForTimeout(150)

    await openAlignmentDropdown(page)
    await expectOnlyActiveAlignment(page, target)

    if (target === 'justify' && process.env.WAE_ALIGNMENT_SCREENSHOT) {
      await page.screenshot({ path: process.env.WAE_ALIGNMENT_SCREENSHOT })
    }

    // Close dropdown before next step
    await page.keyboard.press('Escape')
    await expect(page.locator('.alignment-buttons')).toBeHidden({ timeout: 5_000 })
  }

  // Save the document (currently set to Justify / justification='both') and verify persistence after reopen.
  await page.keyboard.press('Control+s')
  await page.waitForFunction(
    () => ((window as unknown as { __WAE_WORD_SAVE_COUNT__?: number }).__WAE_WORD_SAVE_COUNT__ ?? 0) >= 1,
    { timeout: 15_000 },
  )
  const savedBytes = await page.evaluate(
    () => (window as unknown as { __WAE_SAVED_DOCX__?: number[] }).__WAE_SAVED_DOCX__ ?? [],
  )
  expect(savedBytes.length).toBeGreaterThan(0)

  // Reopen the saved DOCX in a fresh page context to confirm persisted justification highlights correctly.
  const reopenedContext = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const reopenedPage = await reopenedContext.newPage()
  try {
    await installWordAlignmentMock(reopenedPage, Uint8Array.from(savedBytes))
    await reopenedPage.goto('/')
    await reopenedPage.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
    await reopenedPage.locator('.superdoc-line').first().waitFor({ timeout: 30_000 })
    await reopenedPage.waitForTimeout(400)

    await clickFirstLine(reopenedPage)
    await openAlignmentDropdown(reopenedPage)
    await expectOnlyActiveAlignment(reopenedPage, 'justify')

    if (process.env.WAE_ALIGNMENT_REOPEN_SCREENSHOT) {
      await reopenedPage.screenshot({ path: process.env.WAE_ALIGNMENT_REOPEN_SCREENSHOT })
    }
  } finally {
    await reopenedContext.close()
  }
})
