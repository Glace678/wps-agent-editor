import { expect, test, type Page } from './support/browser-acceptance'
import { createMinimalPagedDocx } from './support/minimal-docx'
import { selfValidateMockPayloads, validateMockResponses } from './support/mock-payloads'
import { e2eTestTimeout } from './support/timeouts'

const PAGE_COUNT = 20
const docxBytesPromise = createMinimalPagedDocx(PAGE_COUNT)

async function installDesktopMock(page: Page): Promise<void> {
  const docxBytes = await docxBytesPromise
  await page.addInitScript((bytes) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    let callbackId = 0
    const unknownCommands: string[] = []
    const mockResponses: Array<{ command: string; result: unknown }> = []
    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const handleInvoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_list' || command === 'files_search') return []
      if (command === 'files_get_recent') return []
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/twenty-pages.docx', grantId: 'word-grant' }],
          activeFile: '/mock/twenty-pages.docx',
        }
      }
      if (command === 'files_session_save') return null
      if (command === 'agents_list') return []
      if (command === 'providers_list') return []
      if (command === 'providers_auth_status') return {}
      if (command === 'documents_list_fonts') return []
      if (
        command === 'app_take_startup_files'
        || command === 'app_take_recovery_notices'
      ) return []
      if (command === 'files_stat') {
        return {
          exists: true,
          size: bytes.length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'docx',
        }
      }
      if (
        command === 'app_i18n_set_language'
        || command === 'app_theme_set'
        || command === 'app_startup_healthy'
        || command === 'documents_set_current_file'
      ) {
        return { success: true }
      }
      if (command === 'agents_conversations_list') return []
      if (command === 'agents_conversations_import_codex') {
        return {
          discovered: 0, imported: 0, updated: 0, skipped: 0,
          failed: 0, messages: 0, failures: [],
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
          Uint8Array.from(bytes),
        )
      }
      if (command === 'documents_read_file') return Uint8Array.from(bytes)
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
  }, Array.from(docxBytes))
}

async function waitForInitialLayoutSettled(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => {
    const host = document.querySelector('.presentation-editor__pages')
    if (!host) {
      resolve()
      return
    }
    let lastSignature = ''
    let stableFrames = 0
    const sample = () => {
      const pages = host.querySelectorAll<HTMLElement>('.superdoc-page[data-page-index]')
      const signature = Array.from(
        pages,
        (p) => `${p.dataset.pageIndex}:${Math.round(p.getBoundingClientRect().height)}`,
      ).join('|')
      if (signature && signature === lastSignature) stableFrames += 1
      else {
        stableFrames = 0
        lastSignature = signature
      }
      if (stableFrames >= 5) resolve()
      else requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    setTimeout(resolve, 30_000)
  }))
}

async function setWordZoomPercent(page: Page, percent: number): Promise<void> {
  await page.getByTestId('word-zoom-trigger').click()
  const input = page.getByTestId('word-zoom-custom-input')
  await input.waitFor({ state: 'visible', timeout: 10_000 })
  await input.fill(String(percent))
  await input.press('Enter')

  await expect
    .poll(async () => {
      const text = (await page.getByTestId('word-zoom-trigger').textContent()) ?? ''
      return Number(/\d+/.exec(text)?.[0] ?? Number.NaN)
    }, { timeout: 15_000 })
    .toBe(percent)

  await expect
    .poll(() => page.evaluate(() => {
      const host = document.querySelector<HTMLElement>(
        '.presentation-editor__pages:not([data-word-mode-swap-cover])',
      )
      const match = /scale\(([0-9.]+)\)/.exec(host?.style.transform ?? '')
      return match ? Number.parseFloat(match[1]) : 1
    }), { timeout: 15_000 })
    .toBeCloseTo(percent / 100, 2)
}

interface ViewportVisibilitySnapshot {
  scrollTop: number
  maxScrollTop: number
  mountedIndices: number[]
  visibleIndices: number[]
  hasVirtualSpacers: boolean
}

async function scrollAndInspect(page: Page, ratio: number): Promise<ViewportVisibilitySnapshot> {
  await page.evaluate((targetRatio) => {
    const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
    if (!sc) throw new Error('word scroll container not found')
    const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight)
    sc.scrollTop = Math.round(maxScroll * targetRatio)
    sc.dispatchEvent(new Event('scroll'))
  }, ratio)

  // Allow rAF-coalesced virtual window update to flush and settle.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      }),
  )

  return page.evaluate(() => {
    const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
    if (!sc) throw new Error('word scroll container not found')
    const scRect = sc.getBoundingClientRect()
    const pages = Array.from(
      document.querySelectorAll<HTMLElement>(
        '.presentation-editor__pages:not([data-word-mode-swap-cover]) .superdoc-page[data-page-index]',
      ),
    )
    const mountedIndices = pages
      .map((p) => Number.parseInt(p.dataset.pageIndex ?? '-1', 10))
      .filter((idx) => Number.isInteger(idx) && idx >= 0)
      .sort((a, b) => a - b)
    const visibleIndices = pages
      .filter((p) => {
        const rect = p.getBoundingClientRect()
        return rect.bottom > scRect.top + 4 && rect.top < scRect.bottom - 4
      })
      .map((p) => Number.parseInt(p.dataset.pageIndex ?? '-1', 10))
      .filter((idx) => Number.isInteger(idx) && idx >= 0)
      .sort((a, b) => a - b)

    const hasVirtualSpacers = Boolean(
      document.querySelector('[data-virtual-spacer="top"]')
      && document.querySelector('[data-virtual-spacer="bottom"]'),
    )
    return {
      scrollTop: Math.round(sc.scrollTop),
      maxScrollTop: Math.max(0, Math.round(sc.scrollHeight - sc.clientHeight)),
      mountedIndices,
      visibleIndices,
      hasVirtualSpacers,
    }
  })
}

test.beforeEach(async ({ page }) => {
  await installDesktopMock(page)
})

test.afterEach(async ({ page }) => {
  selfValidateMockPayloads()
  const [unknown, responses] = await page.evaluate(() => [
    (window as unknown as { __WAE_UNKNOWN_COMMANDS__?: string[] }).__WAE_UNKNOWN_COMMANDS__ ?? [],
    (window as unknown as {
      __WAE_MOCK_RESPONSES__?: Array<{ command: string; result: unknown }>
    }).__WAE_MOCK_RESPONSES__ ?? [],
  ])
  expect(unknown, `unmocked invoke commands: ${unknown.join(', ')}`).toEqual([])
  const contractErrors = validateMockResponses(responses)
  expect(contractErrors, `mock payload contract violations:\n${contractErrors.join('\n')}`).toEqual([])
})

test.setTimeout(e2eTestTimeout(150_000))

test('20-page DOCX virtualized scroll stays aligned with viewport at 50% and 150% zoom', async ({
  page,
}) => {
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))

  // Keep viewport width narrow enough that 50% zoom remains in vertical (virtualized)
  // layout rather than switching to unvirtualized two-page book mode.
  await page.setViewportSize({ width: 820, height: 900 })
  await page.goto('/?session=word', { waitUntil: 'domcontentloaded' })

  await expect
    .poll(
      () => page.locator('.presentation-editor__pages .superdoc-page[data-page-index]').count(),
      { timeout: 45_000 },
    )
    .toBeGreaterThanOrEqual(2)

  await waitForInitialLayoutSettled(page)

  const scrollStops = [0, 0.25, 0.5, 0.75, 1]

  for (const zoomPercent of [50, 150]) {
    await setWordZoomPercent(page, zoomPercent)

    await expect(
      page.locator('.word-document-layout'),
      `zoom ${zoomPercent}% must remain in vertical virtualized mode`,
    ).toHaveAttribute('data-word-layout-mode', 'vertical', { timeout: 15_000 })

    let previousFirstVisible = -1
    for (const ratio of scrollStops) {
      const snap = await scrollAndInspect(page, ratio)
      expect(
        snap.hasVirtualSpacers,
        `zoom ${zoomPercent}% ratio=${ratio}: virtualization spacers must be active`,
      ).toBe(true)
      expect(
        snap.mountedIndices.length,
        `zoom ${zoomPercent}% ratio=${ratio}: must mount virtualized window subset, got ${JSON.stringify(snap)}`,
      ).toBeGreaterThan(0)
      expect(
        snap.visibleIndices.length,
        `zoom ${zoomPercent}% ratio=${ratio}: visible viewport must contain at least one mounted page, got ${JSON.stringify(snap)}`,
      ).toBeGreaterThan(0)

      const firstVisible = snap.visibleIndices[0]
      expect(
        firstVisible,
        `zoom ${zoomPercent}% ratio=${ratio}: visible page index must advance monotonically (prev=${previousFirstVisible}, snap=${JSON.stringify(snap)})`,
      ).toBeGreaterThanOrEqual(previousFirstVisible)
      previousFirstVisible = firstVisible

      if (ratio === 1) {
        expect(
          snap.visibleIndices.includes(PAGE_COUNT - 1),
          `zoom ${zoomPercent}% at bottom must show final page ${PAGE_COUNT - 1}, got ${JSON.stringify(snap)}`,
        ).toBe(true)
      }

      if (process.env.WAE_CAPTURE_VIRTUAL_ZOOM_SHOTS === '1' && ratio === 0.5) {
        await page.screenshot({
          path: `/tmp/word-virtual-scroll-${zoomPercent}pct-mid.png`,
        })
      }
    }
  }

  expect(pageErrors, `page errors: ${pageErrors.map((e) => e.message).join('; ')}`).toEqual([])
})
