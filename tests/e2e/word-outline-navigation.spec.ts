import { expect, test, type Page } from './support/browser-acceptance'
import { createOutlineNavigationDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createOutlineNavigationDocx(20)

async function installOutlineWordDesktopMock(page: Page): Promise<void> {
  const bytes = Array.from(await docxBytesPromise)
  await page.addInitScript((rawBytes: number[]) => {
    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const invoke = async (command: string): Promise<unknown> => {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin:event|unlisten') return null
      if (command === 'files_get_home') return { path: '/mock/home', grantId: 'home-grant' }
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/outline-20-pages.docx', grantId: 'word-grant' }],
          activeFile: '/mock/outline-20-pages.docx',
        }
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: rawBytes.length,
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
          Uint8Array.from(rawBytes),
        )
      }
      if (command === 'documents_read_file') return Uint8Array.from(rawBytes)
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
      __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    })
  }, bytes)
}

async function getVisiblePageIndices(page: Page): Promise<{
  mountedPages: number[]
  visiblePages: number[]
  scrollTop: number
}> {
  return page.evaluate(() => {
    const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
    const scRect = sc?.getBoundingClientRect()
    const pages = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page[data-page-index]'))
    const mountedPages = pages
      .map((el) => Number.parseInt(el.dataset.pageIndex ?? '', 10))
      .filter((idx) => Number.isFinite(idx))
      .sort((a, b) => a - b)
    const visiblePages = pages
      .filter((el) => {
        if (!scRect) return false
        const r = el.getBoundingClientRect()
        return r.bottom > scRect.top + 8 && r.top < scRect.bottom - 8
      })
      .map((el) => Number.parseInt(el.dataset.pageIndex ?? '', 10))
      .filter((idx) => Number.isFinite(idx))
      .sort((a, b) => a - b)
    return {
      mountedPages,
      visiblePages,
      scrollTop: sc?.scrollTop ?? 0,
    }
  })
}

test('outline click navigates accurately to unmounted virtualized pages, duplicate headings, and multi-span headings', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(75_000))
  await installOutlineWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await expect(page.locator('.superdoc-page').first()).toBeVisible({ timeout: 45_000 })
  await expect(page.locator('.word-document-layout')).toHaveAttribute('data-word-page-count', '20', { timeout: 30_000 })

  const initialState = await getVisiblePageIndices(page)
  expect(initialState.mountedPages.length).toBeLessThan(20)
  expect(initialState.mountedPages).not.toContain(17)

  // 1. Click heading on unmounted page 18 (index 17).
  await page.getByTestId('word-view-outline').click()
  const outlineView = page.getByTestId('word-outline-view')
  await expect(outlineView).toBeVisible()
  await expect(outlineView.getByRole('treeitem')).toHaveCount(20)

  await outlineView.getByRole('treeitem', { name: 'Chapter 18 Target Heading' }).click()
  await expect(outlineView).toHaveCount(0)

  await expect.poll(async () => {
    const state = await getVisiblePageIndices(page)
    return state.visiblePages.includes(17)
  }, { timeout: 15_000 }).toBe(true)

  const page18Text = await page.locator('.superdoc-page[data-page-index="17"]').textContent()
  expect(page18Text).toContain('Chapter 18 Target Heading')

  // 2. Scroll back to top, then click the SECOND "Duplicate Section" heading (page 16, index 15).
  // SuperDoc's scrollToPositionAsync() schedules follow-up rAF scrollIntoView() calls
  // after page 18 mounts; flush pending animation frames and re-apply scrollTop = 0
  // inside the poll so a late rAF from step 1 cannot snap the container back to page 18.
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
  await expect.poll(async () => {
    const scrollTop = await page.evaluate(() => {
      const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
      if (sc && sc.scrollTop !== 0) sc.scrollTop = 0
      return sc?.scrollTop ?? -1
    })
    if (scrollTop !== 0) return false
    return (await getVisiblePageIndices(page)).visiblePages.includes(0)
  }, { timeout: 15_000 }).toBe(true)

  await page.getByTestId('word-view-outline').click()
  await expect(outlineView).toBeVisible()
  const duplicateItems = outlineView.getByRole('treeitem', { name: 'Duplicate Section' })
  await expect(duplicateItems).toHaveCount(2)
  await duplicateItems.nth(1).click()
  await expect(outlineView).toHaveCount(0)

  await expect.poll(async () => {
    const state = await getVisiblePageIndices(page)
    return state.visiblePages.includes(15) && !state.visiblePages.includes(1)
  }, { timeout: 15_000 }).toBe(true)

  const page16Text = await page.locator('.superdoc-page[data-page-index="15"]').textContent()
  expect(page16Text).toContain('Body marker for page 16')

  // 3. Click the multi-span styled heading on page 19 (index 18).
  await page.getByTestId('word-view-outline').click()
  await expect(outlineView).toBeVisible()
  await outlineView.getByRole('treeitem', { name: 'Styled Split Heading 19' }).click()
  await expect(outlineView).toHaveCount(0)

  await expect.poll(async () => {
    const state = await getVisiblePageIndices(page)
    return state.visiblePages.includes(18)
  }, { timeout: 15_000 }).toBe(true)

  const page19Text = await page.locator('.superdoc-page[data-page-index="18"]').textContent()
  expect(page19Text).toContain('Body marker for page 19')
})
