import { expect, test, type Page } from './support/browser-acceptance'
import { e2eTestTimeout } from './support/timeouts'

interface CommitRecord {
  component: string
  actualDuration: number
}

declare global {
  interface Window {
    __NOTEPAD_COMMITS__?: CommitRecord[]
    __NOTEPAD_RESET_COMMITS__?: () => void
    __NOTEPAD_GET_COMMITS__?: () => CommitRecord[]
    __NOTEPAD_RESIZE_LISTENERS__?: number
  }
}

async function installNotepadTestEnv(
  page: Page,
  content = 'Line 1\nLine 2\nLine 3\n',
): Promise<void> {
  await page.addInitScript((initialContent: string) => {
    const commitLog: CommitRecord[] = []
    const PERFORMED_WORK = 1
    const tracked = new Set(['NotepadCommandBar', 'TextEditor'])

    function typeName(t: unknown): string | null {
      if (!t || typeof t === 'string') return null
      const obj = t as {
        displayName?: string
        name?: string
        type?: { displayName?: string; name?: string }
      }
      return obj.displayName || obj.name || obj.type?.displayName || obj.type?.name || null
    }

    function fiberName(fiber: { type?: unknown; elementType?: unknown }): string | null {
      return typeName(fiber.elementType) || typeName(fiber.type)
    }

    let prevCommitted = new Set<object>()

    function walkFiber(
      fiber: {
        type?: unknown
        elementType?: unknown
        flags?: number
        actualDuration?: number
        child?: unknown
        sibling?: unknown
      } | null,
      nextCommitted: Set<object>,
    ): void {
      if (!fiber) return
      nextCommitted.add(fiber)
      const name = fiberName(fiber)
      if (
        name
        && tracked.has(name)
        && !prevCommitted.has(fiber)
        && ((fiber.flags ?? 0) & PERFORMED_WORK) !== 0
      ) {
        commitLog.push({
          component: name,
          actualDuration: typeof fiber.actualDuration === 'number' ? fiber.actualDuration : 0,
        })
      }
      walkFiber((fiber.child as typeof fiber) ?? null, nextCommitted)
      walkFiber((fiber.sibling as typeof fiber) ?? null, nextCommitted)
    }

    const renderers = new Map<number, unknown>()
    let nextRendererId = 0
    Object.defineProperty(window, '__REACT_DEVTOOLS_GLOBAL_HOOK__', {
      value: {
        supportsFiber: true,
        isDisabled: false,
        renderers,
        checkDCE: () => {},
        inject: (renderer: unknown) => {
          const id = ++nextRendererId
          renderers.set(id, renderer)
          return id
        },
        onCommitFiberRoot: (_id: number, root: { current?: unknown }) => {
          if (root?.current) {
            const nextCommitted = new Set<object>()
            walkFiber(root.current as Parameters<typeof walkFiber>[0], nextCommitted)
            prevCommitted = nextCommitted
          }
        },
        onCommitFiberUnmount: () => {},
        onPostCommitFiberRoot: () => {},
      },
      configurable: true,
      writable: true,
    })

    window.__NOTEPAD_COMMITS__ = commitLog
    window.__NOTEPAD_RESET_COMMITS__ = () => {
      commitLog.length = 0
    }
    window.__NOTEPAD_GET_COMMITS__ = () => commitLog.slice()

    const filePath = '/mock/notepad-memo.txt'
    const encoded = Array.from(new TextEncoder().encode(initialContent))
    const invoke = async (command: string): Promise<unknown> => {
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
          extension: 'txt',
        }
      }
      if (command === 'documents_read_file') return Uint8Array.from(encoded)
      if (command === 'files_read_text') return initialContent
      if (command === 'files_get_recent') return []
      if (command === 'providers_auth_status') return {}
      if (command === 'agents_conversations_import_codex') {
        return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
      }
      if (
        [
          'files_list',
          'files_search',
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
  }, content)
}

test('memoizes NotepadCommandBar during typing while preserving state transitions, dialogs, and responsive resize', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await page.setViewportSize({ width: 1280, height: 800 })
  await installNotepadTestEnv(page, 'Line 1\nLine 2\nLine 3\n')

  await page.goto('/')
  const textarea = page.locator('[data-testid="text-editor"] textarea')
  await expect(textarea).toBeVisible()
  const commandBar = page.getByTestId('notepad-commandbar')
  await expect(commandBar).toBeVisible()

  // 1. Typing 12 characters triggers at most 2 NotepadCommandBar renders (only canUndo transition).
  await textarea.click()
  await page.waitForTimeout(100)
  await page.evaluate(() => window.__NOTEPAD_RESET_COMMITS__?.())
  await page.keyboard.type('hello world ', { delay: 10 })
  await page.waitForTimeout(80)

  const commits = await page.evaluate(() => window.__NOTEPAD_GET_COMMITS__?.() ?? [])
  const commandBarRenders = commits.filter((c) => c.component === 'NotepadCommandBar').length
  const textEditorRenders = commits.filter((c) => c.component === 'TextEditor').length
  expect(textEditorRenders).toBeGreaterThanOrEqual(12)
  expect(commandBarRenders).toBeLessThanOrEqual(2)

  // 2. Verify canUndo, canRedo, and hasSelection immediately update Edit menu button states.
  const editTrigger = page.getByTestId('notepad-menu-edit')
  const editContent = page.getByTestId('notepad-menu-content-edit')
  const undoItem = editContent.locator('[role="menuitem"]', { hasText: 'Ctrl+Z' })
  const redoItem = editContent.locator('[role="menuitem"]', { hasText: 'Ctrl+Y' })
  const cutItem = editContent.locator('[role="menuitem"]', { hasText: 'Ctrl+X' })
  const copyItem = editContent.locator('[role="menuitem"]', { hasText: 'Ctrl+C' })

  await editTrigger.click()
  await expect(editContent).toBeVisible()
  await expect(undoItem).not.toHaveAttribute('data-disabled', '')
  await expect(redoItem).toHaveCount(0)
  await expect(cutItem).toHaveAttribute('data-disabled', '')
  await expect(copyItem).toHaveAttribute('data-disabled', '')

  // Undo -> Redo appears immediately.
  await undoItem.click()
  await editTrigger.click()
  await expect(redoItem).toBeVisible()
  // Redo -> Redo disappears immediately.
  await redoItem.click()
  await editTrigger.click()
  await expect(redoItem).toHaveCount(0)
  await page.keyboard.press('Escape')

  // Selecting text -> Cut and Copy become enabled immediately.
  await textarea.click()
  await textarea.evaluate((el: HTMLTextAreaElement) => {
    el.focus()
    el.setSelectionRange(0, 5)
    el.dispatchEvent(new Event('select', { bubbles: true }))
  })
  await editTrigger.click()
  await expect(cutItem).not.toHaveAttribute('data-disabled', '')
  await expect(copyItem).not.toHaveAttribute('data-disabled', '')
  await page.keyboard.press('Escape')

  // 3. Move caret to line 3 and verify onGoTo opens Go To dialog with line "3".
  await textarea.evaluate((el: HTMLTextAreaElement) => {
    const line3Offset = el.value.indexOf('Line 3')
    el.focus()
    el.setSelectionRange(line3Offset, line3Offset)
    el.dispatchEvent(new Event('select', { bubbles: true }))
  })
  await editTrigger.click()
  await editContent.locator('[role="menuitem"]', { hasText: 'Ctrl+G' }).click()
  const goToInput = page.locator('#notepad-go-to-line')
  await expect(goToInput).toBeVisible()
  await expect(goToInput).toHaveValue('3')
  await page.keyboard.press('Escape')
  await expect(goToInput).toBeHidden()

  // 4. Verify onFont opens Settings with font section expanded, and onSettings opens default Settings.
  await editTrigger.click()
  await editContent.locator('[role="menuitem"]').last().click()
  const fontPanel = page.locator('#notepad-settings-font-panel')
  await expect(fontPanel).toHaveClass(/is-open/)
  await page.keyboard.press('Escape')
  await expect(fontPanel).toHaveCount(0)

  await page.getByTestId('notepad-settings-button').click()
  await expect(page.locator('#notepad-settings-font-panel')).not.toHaveClass(/is-open/)
  await page.keyboard.press('Escape')
  await expect(page.locator('#notepad-settings-font-panel')).toHaveCount(0)

  // 5. Window resize updates formattingTier accurately across wide, medium, and narrow widths.
  await page.setViewportSize({ width: 1440, height: 800 })
  await expect(commandBar).toHaveAttribute('data-formatting-tier', '6')

  // Narrow enough that the editor pane sits below 408px (still > 0 with sidebars open).
  await page.setViewportSize({ width: 920, height: 800 })
  await expect.poll(async () => {
    const info = await commandBar.evaluate((el) => ({
      width: el.clientWidth,
      tier: Number(el.getAttribute('data-formatting-tier')),
    }))
    return info.width > 0 && info.tier < 6
  }).toBe(true)

  // Shrink further to tier 0 (format-brush button) while keeping editor width > 0.
  await page.setViewportSize({ width: 820, height: 800 })
  await expect(commandBar).toHaveAttribute('data-formatting-tier', '0')
  await expect(page.getByTestId('notepad-format-brush-button')).toBeVisible()

  await page.setViewportSize({ width: 1440, height: 800 })
  await expect(commandBar).toHaveAttribute('data-formatting-tier', '6')
  await expect(page.getByTestId('notepad-format-brush-button')).toHaveCount(0)
})
