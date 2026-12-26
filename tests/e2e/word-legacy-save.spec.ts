import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { e2eStepTimeout, e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createMinimalPagedDocx(2)

interface LegacySaveMockOptions {
  openFiles?: Array<{ path: string; grantId: string }>
  activeFile?: string
  saveTarget?: { path: string; grantId: string }
  initialDocxBytes?: number[] | null
}

async function installLegacyWordDesktopMock(
  page: Page,
  options: LegacySaveMockOptions = {},
): Promise<void> {
  const bytes = Array.from(await docxBytesPromise)
  const openFiles = options.openFiles ?? [{ path: '/mock/legacy.doc', grantId: 'legacy-doc-grant' }]
  const activeFile = options.activeFile ?? '/mock/legacy.doc'
  const saveTarget = options.saveTarget ?? { path: '/mock/legacy.docx', grantId: 'legacy-docx-grant' }
  const initialDocxBytes = options.initialDocxBytes ?? null

  await page.addInitScript(
    (config: {
      rawBytes: number[]
      openFiles: Array<{ path: string; grantId: string }>
      activeFile: string
      saveTarget: { path: string; grantId: string }
      initialDocxBytes: number[] | null
    }) => {
      const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
        const meta = new TextEncoder().encode(JSON.stringify(metadata))
        const out = new Uint8Array(8 + meta.length + payload.length)
        out.set([0x57, 0x41, 0x45, 0x31], 0)
        new DataView(out.buffer).setUint32(4, meta.length, true)
        out.set(meta, 8)
        out.set(payload, 8 + meta.length)
        return out
      }

      const files = new Map<string, { bytes: Uint8Array; modifiedAt: number }>()
      const grantToPath = new Map<string, string>()
      for (const entry of config.openFiles) {
        files.set(entry.path, {
          bytes: Uint8Array.from(
            entry.path === config.saveTarget.path && config.initialDocxBytes
              ? config.initialDocxBytes
              : config.rawBytes,
          ),
          modifiedAt: 1_788_825_600_000,
        })
        grantToPath.set(entry.grantId, entry.path)
      }

      const savedEvents: Array<{ path: string; byteLength: number }> = []
      const sessionSnapshots: Array<{ openFiles: string[]; activeFile: string | null }> = []
      let currentHostFile: string | null = config.activeFile

      const toBytes = (input: unknown): Uint8Array => {
        if (input instanceof Uint8Array) return new Uint8Array(input)
        if (input instanceof ArrayBuffer) return new Uint8Array(input.slice(0))
        if (ArrayBuffer.isView(input)) {
          return new Uint8Array(input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength))
        }
        if (Array.isArray(input)) return Uint8Array.from(input)
        return new Uint8Array(0)
      }

      const invoke = async (
        command: string,
        args?: Record<string, unknown> | Uint8Array | ArrayBuffer,
        invokeOptions?: { headers?: Record<string, string> },
      ): Promise<unknown> => {
        if (command === 'plugin:event|listen') return 1
        if (command === 'plugin:event|unlisten') return null
        if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
        if (command === 'files_session_load') {
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: config.openFiles,
            activeFile: config.activeFile,
          }
        }
        if (command === 'files_session_save') {
          const payload = (args ?? {}) as { openFiles?: string[]; activeFile?: string | null }
          sessionSnapshots.push({
            openFiles: Array.isArray(payload.openFiles) ? [...payload.openFiles] : [],
            activeFile: payload.activeFile ?? null,
          })
          return { success: true }
        }
        if (command === 'files_select_save_file') {
          grantToPath.set(config.saveTarget.grantId, config.saveTarget.path)
          return { ...config.saveTarget }
        }
        if (command === 'files_stat') {
          const argObj = args as Record<string, unknown> | undefined
          const filePath = typeof argObj?.path === 'string'
            ? argObj.path
            : typeof argObj?.filePath === 'string'
              ? argObj.filePath
              : ''
          const entry = files.get(filePath)
          if (!entry) {
            return {
              exists: false,
              size: 0,
              modifiedAt: 0,
              createdAt: 0,
              extension: filePath.split('.').pop() || '',
            }
          }
          return {
            exists: true,
            size: entry.bytes.byteLength,
            modifiedAt: entry.modifiedAt,
            createdAt: 1_788_825_600_000,
            extension: filePath.split('.').pop() || '',
          }
        }
        if (command === 'documents_prepare_word') {
          const argObj = args as Record<string, unknown> | undefined
          const filePath = typeof argObj?.path === 'string'
            ? argObj.path
            : typeof argObj?.filePath === 'string'
              ? argObj.filePath
              : '/mock/legacy.doc'
          const entry = files.get(filePath)
          const payload = entry ? entry.bytes : Uint8Array.from(config.rawBytes)
          return encodeWae1(
            {
              convertedFromLegacy: filePath.endsWith('.doc') || filePath.endsWith('.odt'),
              converter: filePath.endsWith('.doc') || filePath.endsWith('.odt') ? 'libreoffice' : null,
              nativeConversionFailed: false,
              normalizedLegacyImageCount: 0,
              normalizedTableCount: 0,
              removedUnderlineRunCount: 0,
            },
            payload,
          )
        }
        if (command === 'documents_save_binary') {
          const grantId = invokeOptions?.headers?.['x-wae-grant-id'] ?? ''
          const targetPath = grantToPath.get(grantId) ?? config.saveTarget.path
          const payload = toBytes(args)
          files.set(targetPath, {
            bytes: payload,
            modifiedAt: Date.now(),
          })
          savedEvents.push({ path: targetPath, byteLength: payload.byteLength })
          return { success: true }
        }
        if (command === 'documents_set_current_file') {
          const argObj = args as { path?: string | null; filePath?: string | null } | undefined
          currentHostFile = argObj?.path ?? argObj?.filePath ?? null
          return { success: true }
        }
        if (command === 'documents_read_file') {
          const argObj = args as Record<string, unknown> | undefined
          const filePath = typeof argObj?.path === 'string'
            ? argObj.path
            : typeof argObj?.filePath === 'string'
              ? argObj.filePath
              : '/mock/legacy.doc'
          return files.get(filePath)?.bytes ?? Uint8Array.from(config.rawBytes)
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
        __LEGACY_SAVE_MOCK__: {
          getSavedEvents: () => savedEvents,
          getSessionSnapshots: () => sessionSnapshots,
          getCurrentHostFile: () => currentHostFile,
        },
        __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      })
    },
    { rawBytes: bytes, openFiles, activeFile, saveTarget, initialDocxBytes },
  )
}

async function readTabStates(page: Page) {
  return page.evaluate(() => {
    const bar = document.querySelector('[data-testid="shell-document-tab-bar"]')
    if (!bar) return []
    return Array.from(bar.querySelectorAll<HTMLElement>('[role="tab"]')).map((tab) => ({
      id: tab.dataset.documentTabId ?? '',
      path: tab.dataset.agentAttachmentPath ?? '',
      name: tab.querySelector('span.truncate')?.textContent?.trim() ?? '',
      selected: tab.getAttribute('aria-selected') === 'true',
      hasDirtyDot: Boolean(tab.querySelector('button span.rounded-full')),
    }))
  })
}

async function clickFirstLineAndType(page: Page, marker: string) {
  const firstLine = await page.evaluate(() => {
    const line = document.querySelector<HTMLElement>('.superdoc-line')
    if (!line) return null
    const rect = line.getBoundingClientRect()
    return { x: rect.left + Math.min(80, rect.width / 2), y: rect.top + rect.height / 2 }
  })
  expect(firstLine).not.toBeNull()
  if (!firstLine) return
  await page.mouse.click(firstLine.x, firstLine.y)
  await page.locator('.presentation-editor__selection-caret').first().waitFor({
    timeout: e2eStepTimeout(10_000),
  })
  await page.keyboard.type(marker)
}

test('clears dirty state and replaces legacy .doc tab with .docx on Ctrl+S', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installLegacyWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: e2eStepTimeout(30_000) })
  await page.waitForTimeout(400)

  const beforeTabs = await readTabStates(page)
  expect(beforeTabs).toHaveLength(1)
  expect(beforeTabs[0]).toMatchObject({
    path: '/mock/legacy.doc',
    name: 'legacy.doc',
    selected: true,
    hasDirtyDot: false,
  })

  const marker = ' [LEGACY_SAVED_OK]'
  await clickFirstLineAndType(page, marker)

  await expect.poll(async () => (await readTabStates(page))[0]?.hasDirtyDot, {
    timeout: e2eStepTimeout(10_000),
  }).toBe(true)

  await page.keyboard.press('Control+s')

  await expect.poll(async () => readTabStates(page), {
    timeout: e2eStepTimeout(15_000),
  }).toEqual([
    expect.objectContaining({
      path: '/mock/legacy.docx',
      name: 'legacy.docx',
      selected: true,
      hasDirtyDot: false,
    }),
  ])

  // Wait for the reloaded .docx document to finish rendering and verify edits persisted.
  await page.locator('.superdoc-page').first().waitFor({ timeout: e2eStepTimeout(30_000) })
  await expect.poll(async () => {
    const text = await page.locator('.superdoc-page').first().innerText()
    return text.includes('LEGACY_SAVED_OK')
  }, { timeout: e2eStepTimeout(15_000) }).toBe(true)

  // Ensure the post-reload settle window does not flip dirty back on.
  await page.waitForTimeout(700)
  const settledTabs = await readTabStates(page)
  expect(settledTabs).toHaveLength(1)
  expect(settledTabs[0]).toMatchObject({
    path: '/mock/legacy.docx',
    name: 'legacy.docx',
    selected: true,
    hasDirtyDot: false,
  })

  const savedEvents = await page.evaluate(() => (
    window as unknown as {
      __LEGACY_SAVE_MOCK__: {
        getSavedEvents: () => Array<{ path: string; byteLength: number }>
      }
    }
  ).__LEGACY_SAVE_MOCK__.getSavedEvents())
  expect(savedEvents).toHaveLength(1)
  expect(savedEvents[0]?.path).toBe('/mock/legacy.docx')
  expect(savedEvents[0]?.byteLength).toBeGreaterThan(0)

  if (process.env.WAE_CAPTURE_LEGACY_SAVE_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_CAPTURE_LEGACY_SAVE_SCREENSHOT })
  }

  // Closing the clean tab should NOT open a SaveConfirmDialog (confirms isDirty === false).
  await page.locator('[data-testid="shell-document-tab-bar"] [role="tab"] button').first().click()
  await expect(page.locator('[role="dialog"]')).toHaveCount(0)
  await expect(page.locator('[data-testid="shell-document-tab-bar"]')).toHaveCount(0)
})

test('switches to and refreshes existing .docx tab without duplicates when saving legacy .doc', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const initialDocxBytes = Array.from(await docxBytesPromise)
  await installLegacyWordDesktopMock(page, {
    openFiles: [
      { path: '/mock/source.doc', grantId: 'source-doc-grant' },
      { path: '/mock/legacy.docx', grantId: 'legacy-docx-grant' },
    ],
    activeFile: '/mock/source.doc',
    saveTarget: { path: '/mock/legacy.docx', grantId: 'legacy-docx-grant' },
    initialDocxBytes,
  })
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: e2eStepTimeout(30_000) })
  await page.waitForTimeout(400)

  expect(await readTabStates(page)).toHaveLength(2)

  await clickFirstLineAndType(page, ' [MERGED_DOCX_TAB]')
  await expect.poll(async () => (await readTabStates(page))[0]?.hasDirtyDot, {
    timeout: e2eStepTimeout(10_000),
  }).toBe(true)

  await page.keyboard.press('Control+s')

  await expect.poll(async () => readTabStates(page), {
    timeout: e2eStepTimeout(15_000),
  }).toEqual([
    expect.objectContaining({
      path: '/mock/legacy.docx',
      name: 'legacy.docx',
      selected: true,
      hasDirtyDot: false,
    }),
  ])

  await page.locator('.superdoc-page').first().waitFor({ timeout: e2eStepTimeout(30_000) })
  await expect.poll(async () => {
    const text = await page.locator('.superdoc-page').first().innerText()
    return text.includes('MERGED_DOCX_TAB')
  }, { timeout: e2eStepTimeout(15_000) }).toBe(true)
})
