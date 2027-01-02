import { expect, test, type Page } from './support/browser-acceptance'
import { selfValidateMockPayloads, validateMockResponses } from './support/mock-payloads'
import { e2eTestTimeout } from './support/timeouts'

const SAMPLE_TS_SOURCE = [
  'export function computeZoomMetrics(fontSize: number): { zoom: number; lineHeight: number } {',
  '  const baseSize = 14',
  '  const lineHeight = Math.round(fontSize * (22 / 14))',
  '  return { zoom: fontSize / baseSize, lineHeight }',
  '}',
  '',
  'const result = computeZoomMetrics(18)',
  'console.log("native monaco zoom:", result)',
].join('\n')

async function installCodeEditorDesktopMock(page: Page, source: string): Promise<void> {
  await page.addInitScript((codeSource) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    const unknownCommands: string[] = []
    const mockResponses: Array<{ command: string; result: unknown }> = []
    const encoded = new TextEncoder().encode(codeSource)

    const handleInvoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (
        command === 'app_i18n_set_language'
        || command === 'app_theme_set'
        || command === 'app_startup_healthy'
        || command === 'graphics_mark_renderer_ready'
        || command === 'documents_set_current_file'
        || command === 'documents_set_open_files'
        || command === 'app_menu_perform'
      ) {
        return { success: true }
      }
      if (command === 'agents_conversations_list') return []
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
      if (command === 'app_take_recovery_notices' || command === 'app_take_startup_files') return []
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_list' || command === 'files_search' || command === 'files_get_recent') return []
      if (command === 'files_session_load') {
        return {
          mainDirectory: { path: '/mock/workspace', grantId: 'workspace-grant' },
          currentDirectory: { path: '/mock/workspace', grantId: 'workspace-grant' },
          recentDirectories: [],
          openFiles: [{ path: '/mock/workspace/demo.ts', grantId: 'demo-ts-grant' }],
          activeFile: '/mock/workspace/demo.ts',
        }
      }
      if (command === 'files_session_save') return null
      if (command === 'agents_list' || command === 'providers_list' || command === 'documents_list_fonts') return []
      if (command === 'providers_auth_status') return {}
      if (command === 'files_stat') {
        return {
          exists: true,
          size: encoded.byteLength,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'ts',
        }
      }
      if (command === 'documents_read_file') {
        return encoded
      }
      if (command === 'documents_save_text') {
        return { success: true }
      }
      unknownCommands.push(command)
      return { success: true }
    }

    const invoke = async (command: string): Promise<unknown> => {
      const result = await handleInvoke(command)
      mockResponses.push({ command, result })
      return result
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
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener() {},
      },
      __WAE_UNKNOWN_COMMANDS__: unknownCommands,
      __WAE_MOCK_RESPONSES__: mockResponses,
    })
  }, source)
}

test.beforeAll(() => {
  selfValidateMockPayloads()
})

test.afterEach(async ({ page }) => {
  const unknownCommands = await page.evaluate(
    () => (window as unknown as { __WAE_UNKNOWN_COMMANDS__?: string[] }).__WAE_UNKNOWN_COMMANDS__ ?? [],
  )
  expect(unknownCommands, `Unexpected unstubbed Tauri commands: ${unknownCommands.join(', ')}`).toEqual([])
  const mockResponses = await page.evaluate(
    () => (window as unknown as { __WAE_MOCK_RESPONSES__?: Array<{ command: string; result: unknown }> }).__WAE_MOCK_RESPONSES__ ?? [],
  )
  validateMockResponses(mockResponses)
})

test('CodeEditor zooms natively via Monaco fontSize without CSS transform scaling and guards animations', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await page.setViewportSize({ width: 1280, height: 800 })
  await installCodeEditorDesktopMock(page, SAMPLE_TS_SOURCE)

  await page.goto('/')

  const host = page.getByTestId('monaco-editor-host')
  const zoomStatus = page.getByTestId('code-editor-zoom-status')
  await expect(host).toBeVisible({ timeout: 20_000 })
  await expect(host.locator('.view-lines .view-line').first()).toBeVisible({ timeout: 20_000 })

  const readMetrics = async () => page.evaluate(() => {
    const hostEl = document.querySelector('[data-testid="monaco-editor-host"]') as HTMLElement | null
    const parentEl = hostEl?.parentElement
    const viewLine = hostEl?.querySelector('.view-lines .view-line') as HTMLElement | null
    const cursorsLayer = hostEl?.querySelector('.cursors-layer') as HTMLElement | null
    const minimap = hostEl?.querySelector('.minimap') as HTMLElement | null
    const hostStyle = hostEl ? getComputedStyle(hostEl) : null
    const lineStyle = viewLine ? getComputedStyle(viewLine) : null
    return {
      zoomAttr: hostEl?.getAttribute('data-code-zoom'),
      transform: hostStyle?.transform ?? null,
      hostWidth: hostEl?.getBoundingClientRect().width ?? 0,
      hostHeight: hostEl?.getBoundingClientRect().height ?? 0,
      parentWidth: parentEl?.getBoundingClientRect().width ?? 0,
      parentHeight: parentEl?.getBoundingClientRect().height ?? 0,
      fontSize: lineStyle ? parseFloat(lineStyle.fontSize) : 0,
      lineHeight: lineStyle ? parseFloat(lineStyle.lineHeight) : 0,
      cursorsClass: cursorsLayer?.className ?? '',
      hasMinimap: Boolean(minimap),
    }
  })

  // 1) Initial 100% state: native 14px fontSize, 22px lineHeight, no CSS transform, minimap present
  await expect(zoomStatus).toHaveText('100%')
  const initial = await readMetrics()
  expect(initial.transform).toBe('none')
  expect(Math.abs(initial.hostWidth - initial.parentWidth)).toBeLessThanOrEqual(1)
  expect(Math.abs(initial.hostHeight - initial.parentHeight)).toBeLessThanOrEqual(1)
  expect(initial.fontSize).toBe(14)
  expect(initial.lineHeight).toBe(22)
  expect(initial.hasMinimap).toBe(true)

  // 2) Zoom in via Ctrl+wheel (4 discrete wheel notches -> fontSize 18, lineHeight 28)
  const hostBox = await host.boundingBox()
  expect(hostBox).not.toBeNull()
  await page.mouse.move(hostBox!.x + hostBox!.width / 2, hostBox!.y + hostBox!.height / 2)
  await page.keyboard.down('Control')
  for (let i = 0; i < 4; i += 1) {
    await page.mouse.wheel(0, -100)
  }
  await page.keyboard.up('Control')

  await expect(zoomStatus).toHaveText('129%')
  await expect.poll(async () => (await readMetrics()).fontSize).toBe(18)
  const zoomedIn = await readMetrics()
  expect(zoomedIn.transform).toBe('none')
  expect(Math.abs(zoomedIn.hostWidth - zoomedIn.parentWidth)).toBeLessThanOrEqual(1)
  expect(Math.abs(zoomedIn.hostHeight - zoomedIn.parentHeight)).toBeLessThanOrEqual(1)
  expect(zoomedIn.lineHeight).toBe(Math.round(18 * (22 / 14)))
  expect(zoomedIn.zoomAttr).toBe(String(18 / 14))

  if (process.env.WAE_CAPTURE_CODE_ZOOM_SCREENSHOT) {
    await page.screenshot({ path: process.env.WAE_CAPTURE_CODE_ZOOM_SCREENSHOT })
  }

  // 3) Zoom out below 100% (8 discrete wheel notches -> fontSize 10, lineHeight 16) without 4x canvas inflation
  await page.keyboard.down('Control')
  for (let i = 0; i < 8; i += 1) {
    await page.mouse.wheel(0, 100)
  }
  await page.keyboard.up('Control')

  await expect(zoomStatus).toHaveText('71%')
  await expect.poll(async () => (await readMetrics()).fontSize).toBe(10)
  const zoomedOut = await readMetrics()
  expect(zoomedOut.transform).toBe('none')
  expect(Math.abs(zoomedOut.hostWidth - zoomedOut.parentWidth)).toBeLessThanOrEqual(1)
  expect(Math.abs(zoomedOut.hostHeight - zoomedOut.parentHeight)).toBeLessThanOrEqual(1)
  expect(zoomedOut.lineHeight).toBe(Math.round(10 * (22 / 14)))

  // 4) Reset zoom via status bar button -> back to 14px / 22px
  await zoomStatus.click()
  await expect(zoomStatus).toHaveText('100%')
  await expect.poll(async () => (await readMetrics()).fontSize).toBe(14)

  // 5) Focus editor -> active blinking uses cursor-smooth; emulating reduced motion switches to cursor-solid
  await host.click()
  await expect.poll(async () => (await readMetrics()).cursorsClass).toContain('cursor-smooth')

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(async () => (await readMetrics()).cursorsClass).toContain('cursor-solid')
  await expect.poll(async () => (await readMetrics()).cursorsClass).not.toContain('cursor-smooth')

  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await expect.poll(async () => (await readMetrics()).cursorsClass).toContain('cursor-smooth')
})
