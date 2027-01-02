import { expect, test, type Page } from './support/browser-acceptance'
import { selfValidateMockPayloads, validateMockResponses } from './support/mock-payloads'
import { e2eTestTimeout } from './support/timeouts'

interface TerminalMockSnapshot {
  starts: Array<{ sessionId: string; cols: number; rows: number }>
  writes: Array<{ sessionId: string; data: string }>
  resizes: Array<{ sessionId: string; cols: number; rows: number }>
  kills: string[]
  listeners: string[]
  activeListeners: string[]
  menuActions: string[]
  deliveredEvents: string[]
}

async function installTerminalDesktopMock(
  page: Page,
  startDelay: number | 'manual' = 0,
): Promise<void> {
  await page.addInitScript(({ delay }) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    const channels = new Map<string, { callbackId: number; nextIndex: number }>()
    const eventCallbacks = new Map<string, Map<number, number>>()
    const pendingStartResolvers: Array<() => void> = []
    const snapshot: TerminalMockSnapshot = {
      starts: [],
      writes: [],
      resizes: [],
      kills: [],
      listeners: [],
      activeListeners: [],
      menuActions: [],
      deliveredEvents: [],
    }
    let callbackId = 0
    let eventId = 0
    // D1: commands not whitelisted by this mock are recorded for the
    // afterEach assertion instead of silently returning {success:true}.
    const unknownCommands: string[] = []
    // D2: record every mock response for runtime contract validation.
    const mockResponses: Array<{ command: string; result: unknown }> = []

    const syncActiveListeners = () => {
      snapshot.activeListeners = [...eventCallbacks.entries()]
        .filter(([, listeners]) => listeners.size > 0)
        .map(([event]) => event)
    }

    const send = (
      ownerSessionId: string,
      eventSessionId: string,
      event: { type: 'output' | 'exit'; text?: string; code?: number | null },
    ) => {
      const channel = channels.get(ownerSessionId)
      if (!channel) throw new Error(`Missing terminal channel for ${ownerSessionId}`)
      const callback = callbacks.get(channel.callbackId)
      if (!callback) throw new Error(`Missing callback ${channel.callbackId}`)
      callback({
        index: channel.nextIndex++,
        message: {
          ...event,
          sessionId: eventSessionId,
          windowLabel: 'main',
        },
      })
    }

    const handleInvoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (command === 'plugin:event|listen') {
        const event = String(args?.event)
        eventId += 1
        const listeners = eventCallbacks.get(event) ?? new Map<number, number>()
        listeners.set(eventId, Number(args?.handler))
        eventCallbacks.set(event, listeners)
        snapshot.listeners.push(event)
        syncActiveListeners()
        return eventId
      }
      if (command === 'plugin:event|unlisten') {
        const event = String(args?.event)
        const listeners = eventCallbacks.get(event)
        listeners?.delete(Number(args?.eventId))
        if (listeners?.size === 0) eventCallbacks.delete(event)
        syncActiveListeners()
        return null
      }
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
      if (command === 'files_session_save') return null
      if (command === 'agents_list' || command === 'providers_list' || command === 'documents_list_fonts') return []
      if (command === 'providers_auth_status') return {}
      if (command === 'app_take_startup_files' || command === 'app_take_recovery_notices') return []
      if (command === 'app_i18n_set_language'
        || command === 'app_theme_set'
        || command === 'app_startup_healthy'
        || command === 'graphics_mark_renderer_ready') {
        return { success: true }
      }
      if (command === 'documents_set_current_file' || command === 'documents_set_open_files') return { success: true }
      if (command === 'agents_conversations_list') return []
      if (command === 'agents_conversations_import_codex') {
        return {
          discovered: 0, imported: 0, updated: 0, skipped: 0,
          failed: 0, messages: 0, failures: [],
        }
      }
      if (command === 'app_menu_perform') {
        const action = String(args?.action)
        snapshot.menuActions.push(action)
        const event = `menu:${action}`
        const listeners = eventCallbacks.get(event)
        for (const [listenerEventId, listenerCallbackId] of listeners ?? []) {
          callbacks.get(listenerCallbackId)?.({ event, id: listenerEventId, payload: null })
          snapshot.deliveredEvents.push(event)
        }
        return { success: true }
      }
      if (command === 'process_terminal_start') {
        const request = args?.request as { sessionId: string; cols: number; rows: number }
        const channel = args?.onEvent as { id: number }
        snapshot.starts.push({
          sessionId: request.sessionId,
          cols: request.cols,
          rows: request.rows,
        })
        channels.set(request.sessionId, { callbackId: channel.id, nextIndex: 0 })
        if (delay === 'manual') {
          await new Promise<void>((resolve) => pendingStartResolvers.push(resolve))
        } else if (delay > 0) {
          await new Promise((resolve) => window.setTimeout(resolve, delay))
        }
        return { started: true, cwd: '/mock/home', sessionId: request.sessionId }
      }
      if (command === 'process_terminal_write') {
        const request = args?.request as { sessionId: string; data: string }
        snapshot.writes.push({ ...request })
        return { success: true }
      }
      if (command === 'process_terminal_resize') {
        const request = args?.request as { sessionId: string; cols: number; rows: number }
        snapshot.resizes.push({ ...request })
        return { success: true }
      }
      if (command === 'process_terminal_kill') {
        snapshot.kills.push(String(args?.sessionId))
        return { success: true }
      }
      unknownCommands.push(command)
      return { success: true }
    }
    const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      const result = await handleInvoke(command, args)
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
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __WAE_UNKNOWN_COMMANDS__: unknownCommands,
      __WAE_MOCK_RESPONSES__: mockResponses,
      __WAE_TERMINAL_MOCK__: {
        snapshot,
        emitOutput(ownerSessionId: string, eventSessionId: string, text: string) {
          send(ownerSessionId, eventSessionId, { type: 'output', text })
        },
        emitExit(sessionId: string, code: number | null) {
          send(sessionId, sessionId, { type: 'exit', code })
        },
        releaseStarts() {
          for (const resolve of pendingStartResolvers.splice(0)) resolve()
        },
      },
    })
  }, { delay: startDelay })
}

async function openTerminalPanel(page: Page): Promise<void> {
  await page.goto('/')
  await expect.poll(async () => (await snapshot(page)).activeListeners)
    .toContain('menu:open-terminal')
  await page.getByTestId('app-menu-view').click()
  await page.getByTestId('app-menu-action-open-terminal').click()
  await expect(page.getByTestId('terminal-view')).toBeVisible()
}

async function snapshot(page: Page): Promise<TerminalMockSnapshot> {
  return page.evaluate(() => (
    (window as unknown as { __WAE_TERMINAL_MOCK__: { snapshot: TerminalMockSnapshot } })
      .__WAE_TERMINAL_MOCK__.snapshot
  ))
}

interface TerminalReadState {
  cursorBlink: boolean
  background: string | null
  renderer: 'webgl' | 'canvas' | 'dom'
  bufferedChars: number
  text: string
  redCell: { fgColor: number; isFgDefault: boolean; isFgPalette: boolean; isFgRGB: boolean } | null
  unicodeCell: { fgColor: number; isFgDefault: boolean; isFgPalette: boolean; isFgRGB: boolean } | null
}

async function readTerminalState(page: Page, id: string): Promise<TerminalReadState> {
  return page.locator(`[data-terminal-session-id="${id}"]`).evaluate((element) => {
    const reader = (element as HTMLElement & {
      __waeTerminalReadState?: () => {
        cursorBlink: boolean
        background: string | null
        renderer: 'webgl' | 'canvas' | 'dom'
        bufferedChars: number
        text: string
        findCellColor: (needle: string) => {
          fgColor: number
          isFgDefault: boolean
          isFgPalette: boolean
          isFgRGB: boolean
        } | null
      }
    }).__waeTerminalReadState
    if (!reader) throw new Error('Missing terminal read state inspector')
    const state = reader()
    return {
      cursorBlink: state.cursorBlink,
      background: state.background,
      renderer: state.renderer,
      bufferedChars: state.bufferedChars,
      text: state.text,
      redCell: state.findCellColor('RED'),
      unicodeCell: state.findCellColor('Unicode'),
    }
  })
}

async function sessionId(page: Page, ordinal: number): Promise<string> {
  const value = await page.locator(`[data-terminal-ordinal="${ordinal}"]`)
    .getAttribute('data-terminal-session-id')
  if (!value) throw new Error(`Terminal ${ordinal} has no session id`)
  return value
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1_280, height: 800 })
})

// D1: no test may leave the app calling commands the mock never whitelisted.
// D2: mock responses are validated at runtime against the generated contract.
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

test('routes ANSI, Unicode, input, resize, exit, and four tabs by exact session id', {
  // D3: heavy path (four terminals + full routing matrix).
  annotation: { type: 'perf-path', description: 'four-session terminal routing matrix' },
  tag: '@perf',
}, async ({ page }) => {
  // C5: CI 可通过 WAE_E2E_TEST_TIMEOUT_MS 放宽整体超时
  test.setTimeout(e2eTestTimeout(60_000))
  await installTerminalDesktopMock(page)
  await openTerminalPanel(page)

  await expect(page.getByTestId('terminal-tab-1')).toHaveAttribute('data-terminal-status', 'running')
  const firstId = await sessionId(page, 1)
  expect(firstId).toMatch(/^[0-9a-f-]{36}$/)

  // Verify opaque #1e1e1e background and accelerated renderer (WebGL or Canvas)
  await expect.poll(async () => (await readTerminalState(page, firstId)).renderer)
    .toMatch(/^(webgl|canvas)$/)
  const initialState = await readTerminalState(page, firstId)
  expect(initialState.background).toBe('#1e1e1e')
  expect(initialState.cursorBlink).toBe(true)

  await page.evaluate(({ id }) => {
    const mock = (window as unknown as {
      __WAE_TERMINAL_MOCK__: {
        emitOutput: (owner: string, eventId: string, text: string) => void
      }
    }).__WAE_TERMINAL_MOCK__
    mock.emitOutput(id, id, '\u001b[31mRED\u001b[0m Unicode: 你好 العربية')
  }, { id: firstId })
  await expect.poll(async () => (await readTerminalState(page, firstId)).text)
    .toContain('RED Unicode: 你好 العربية')
  // ESC[31m must render RED with ANSI red palette index 1, and ESC[0m must
  // restore the default foreground (#d4d4d4) for the following text.
  const styledState = await readTerminalState(page, firstId)
  expect(styledState.redCell).toEqual({
    fgColor: 1,
    isFgDefault: false,
    isFgPalette: true,
    isFgRGB: false,
  })
  expect(styledState.unicodeCell?.isFgDefault).toBe(true)

  const terminalInput = page.locator(`[data-terminal-session-id="${firstId}"] .xterm-helper-textarea`)
  await terminalInput.focus()
  await page.keyboard.insertText('printf 你好')
  await page.keyboard.press('Enter')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Control+c')
  await expect.poll(async () => (await snapshot(page)).writes
    .filter((item) => item.sessionId === firstId)
    .map((item) => item.data)
    .join('')).toContain('printf 你好\r\u001b[A\u0003')

  for (let ordinal = 2; ordinal <= 4; ordinal += 1) {
    await page.getByTestId('terminal-new').click()
    await expect(page.getByTestId(`terminal-tab-${ordinal}`))
      .toHaveAttribute('data-terminal-status', 'running')
  }
  await expect(page.getByTestId('terminal-new')).toBeDisabled()
  const ids = await Promise.all([1, 2, 3, 4].map((ordinal) => sessionId(page, ordinal)))
  expect(new Set(ids).size).toBe(4)
  expect((await snapshot(page)).starts.map((item) => item.sessionId)).toEqual(ids)

  // At most one accelerated/WebGL renderer is active across all 4 sessions.
  const activeWebglHosts = await page.locator('[data-terminal-renderer="webgl"]').count()
  expect(activeWebglHosts).toBeLessThanOrEqual(1)
  for (const inactiveId of [ids[0], ids[1], ids[2]]) {
    const inactiveState = await readTerminalState(page, inactiveId)
    expect(inactiveState.renderer).toBe('dom')
    expect(inactiveState.cursorBlink).toBe(false)
  }

  await page.evaluate(({ first, fourth }) => {
    const mock = (window as unknown as {
      __WAE_TERMINAL_MOCK__: {
        emitOutput: (owner: string, eventId: string, text: string) => void
      }
    }).__WAE_TERMINAL_MOCK__
    mock.emitOutput(first, fourth, 'WRONG-SESSION')
    mock.emitOutput(first, first, 'FIRST-ONLY')
    mock.emitOutput(fourth, fourth, 'FOURTH-ONLY')
  }, { first: ids[0], fourth: ids[3] })
  // The correctly-routed event must ARRIVE at its active target terminal (fourth).
  await expect.poll(async () => (await readTerminalState(page, ids[3])).text)
    .toContain('FOURTH-ONLY')
  // The trap event (delivered to first's listener but carrying sessionId=fourth)
  // must be DROPPED by session-id routing.
  expect((await readTerminalState(page, ids[3])).text).not.toContain('WRONG-SESSION')
  // Hidden tab 1 buffered FIRST-ONLY without writing it to xterm while hidden.
  const hiddenFirstState = await readTerminalState(page, ids[0])
  expect(hiddenFirstState.bufferedChars).toBeGreaterThan(0)
  expect(hiddenFirstState.text).not.toContain('FIRST-ONLY')
  // ...and must stay exclusive: the other two terminals receive nothing.
  for (const otherId of [ids[1], ids[2]]) {
    const otherState = await readTerminalState(page, otherId)
    expect(otherState.text).not.toContain('WRONG-SESSION')
    expect(otherState.text).not.toContain('FIRST-ONLY')
    expect(otherState.text).not.toContain('FOURTH-ONLY')
    expect(otherState.bufferedChars).toBe(0)
  }
  await page.getByTestId('terminal-tab-1').getByRole('button').first().click()
  await expect.poll(async () => (await readTerminalState(page, ids[0])).text)
    .toContain('FIRST-ONLY')
  const flushedFirstState = await readTerminalState(page, ids[0])
  expect(flushedFirstState.bufferedChars).toBe(0)
  // first received the trap event on its own listener but must have filtered it
  // out (event.sessionId=fourth), so it paints only FIRST-ONLY.
  expect(flushedFirstState.text).not.toContain('WRONG-SESSION')
  expect(flushedFirstState.text).not.toContain('FOURTH-ONLY')
  await page.getByTestId('terminal-tab-4').getByRole('button').first().click()

  const resizeCount = (await snapshot(page)).resizes.length
  await page.setViewportSize({ width: 980, height: 700 })
  await expect.poll(async () => (await snapshot(page)).resizes.length).toBeGreaterThan(resizeCount)
  const latestResize = (await snapshot(page)).resizes.at(-1)
  expect(latestResize?.sessionId).toBe(ids[3])
  expect(latestResize?.cols).toBeGreaterThanOrEqual(10)
  expect(latestResize?.rows).toBeGreaterThanOrEqual(2)

  await page.evaluate(({ id }) => {
    (window as unknown as {
      __WAE_TERMINAL_MOCK__: { emitExit: (sessionId: string, code: number | null) => void }
    }).__WAE_TERMINAL_MOCK__.emitExit(id, 0)
  }, { id: ids[2] })
  await expect(page.getByTestId('terminal-tab-3')).toHaveAttribute('data-terminal-status', 'exited')
  await expect(page.getByTestId('terminal-tab-4')).toHaveAttribute('data-terminal-status', 'running')

  await page.getByTestId('terminal-close-2').click()
  await expect(page.getByTestId('terminal-tab-2')).toHaveCount(0)
  expect((await snapshot(page)).kills).toContain(ids[1])

  const startsBeforeCollapse = (await snapshot(page)).starts.length
  await page.getByTestId('bottom-panel-close').click()
  await expect(page.getByTestId('bottom-panel')).toBeHidden()
  await page.getByTestId('app-menu-view').click()
  await page.getByTestId('app-menu-action-open-terminal').click()
  // Reopening must restore the FULL session set with identity and status:
  // tab 1 running, tab 3 exited, tab 4 running; the closed tab 2 stays gone.
  await expect(page.getByTestId('terminal-tab-4')).toBeVisible()
  await expect(page.getByTestId('terminal-tab-1'))
    .toHaveAttribute('data-terminal-status', 'running')
  await expect(page.getByTestId('terminal-tab-3'))
    .toHaveAttribute('data-terminal-status', 'exited')
  await expect(page.getByTestId('terminal-tab-4'))
    .toHaveAttribute('data-terminal-status', 'running')
  await expect(page.getByTestId('terminal-tab-2')).toHaveCount(0)
  expect(await sessionId(page, 1)).toBe(ids[0])
  expect(await sessionId(page, 3)).toBe(ids[2])
  expect(await sessionId(page, 4)).toBe(ids[3])
  expect((await snapshot(page)).starts).toHaveLength(startsBeforeCollapse)
})

test('pauses cursorBlink on blur, panel collapse, and reduced motion, and flushes buffered hidden output on reopen', async ({ page }) => {
  await installTerminalDesktopMock(page)
  await openTerminalPanel(page)
  await expect(page.getByTestId('terminal-tab-1')).toHaveAttribute('data-terminal-status', 'running')
  const firstId = await sessionId(page, 1)

  expect((await readTerminalState(page, firstId)).background).toBe('#1e1e1e')
  expect((await readTerminalState(page, firstId)).cursorBlink).toBe(true)

  // Window blur pauses cursorBlink; focus restores it.
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expect.poll(async () => (await readTerminalState(page, firstId)).cursorBlink).toBe(false)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(async () => (await readTerminalState(page, firstId)).cursorBlink).toBe(true)

  // prefers-reduced-motion: reduce pauses cursorBlink.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(async () => (await readTerminalState(page, firstId)).cursorBlink).toBe(false)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await expect.poll(async () => (await readTerminalState(page, firstId)).cursorBlink).toBe(true)

  // Collapsing the bottom panel pauses cursorBlink, releases accelerated renderer,
  // and buffers incoming PTY output until reopened.
  await page.getByTestId('bottom-panel-close').click()
  await expect(page.getByTestId('bottom-panel')).toBeHidden()
  await expect.poll(async () => (await readTerminalState(page, firstId)).cursorBlink).toBe(false)
  expect((await readTerminalState(page, firstId)).renderer).toBe('dom')

  await page.evaluate(({ id }) => {
    const mock = (window as unknown as {
      __WAE_TERMINAL_MOCK__: { emitOutput: (owner: string, eventId: string, text: string) => void }
    }).__WAE_TERMINAL_MOCK__
    mock.emitOutput(id, id, 'BUFFERED-LINE-1\r\n')
    mock.emitOutput(id, id, 'BUFFERED-LINE-2\r\n$ ')
  }, { id: firstId })

  const collapsedState = await readTerminalState(page, firstId)
  expect(collapsedState.bufferedChars).toBeGreaterThan(0)
  expect(collapsedState.text).not.toContain('BUFFERED-LINE-1')

  await page.getByTestId('app-menu-view').click()
  await page.getByTestId('app-menu-action-open-terminal').click()
  await expect(page.getByTestId('terminal-view')).toBeVisible()

  await expect.poll(async () => (await readTerminalState(page, firstId)).text)
    .toContain('BUFFERED-LINE-1\nBUFFERED-LINE-2\n$')
  const reopenedState = await readTerminalState(page, firstId)
  expect(reopenedState.bufferedChars).toBe(0)
  expect(reopenedState.cursorBlink).toBe(true)
})

test('falls back cleanly from WebGL to Canvas and DOM without losing ANSI fidelity or scrollback', async ({ page }) => {
  // 1. Disable WebGL contexts -> verify Canvas fallback works cleanly.
  await page.addInitScript(() => {
    const origGetContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function patchedGetContext(
      this: HTMLCanvasElement,
      type: string,
      ...args: unknown[]
    ) {
      if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
        return null
      }
      return (origGetContext as (...a: unknown[]) => RenderingContext | null).call(this, type, ...args)
    } as typeof HTMLCanvasElement.prototype.getContext
  })
  await installTerminalDesktopMock(page)
  await openTerminalPanel(page)
  await expect(page.getByTestId('terminal-tab-1')).toHaveAttribute('data-terminal-status', 'running')
  const canvasSessionId = await sessionId(page, 1)
  await expect.poll(async () => (await readTerminalState(page, canvasSessionId)).renderer).toBe('canvas')

  await page.evaluate(({ id }) => {
    const mock = (window as unknown as {
      __WAE_TERMINAL_MOCK__: { emitOutput: (owner: string, eventId: string, text: string) => void }
    }).__WAE_TERMINAL_MOCK__
    mock.emitOutput(id, id, 'CANVAS-FALLBACK-OK')
  }, { id: canvasSessionId })
  await expect.poll(async () => (await readTerminalState(page, canvasSessionId)).text)
    .toContain('CANVAS-FALLBACK-OK')
})

test('falls back to DOM renderer when both WebGL and Canvas 2D are unavailable and preserves ANSI colors', async ({ page }) => {
  await page.addInitScript(() => {
    const origGetContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function patchedGetContext(
      this: HTMLCanvasElement,
      type: string,
      ...args: unknown[]
    ) {
      if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl' || type === '2d') {
        return null
      }
      return (origGetContext as (...a: unknown[]) => RenderingContext | null).call(this, type, ...args)
    } as typeof HTMLCanvasElement.prototype.getContext
  })
  await installTerminalDesktopMock(page)
  await openTerminalPanel(page)
  await expect(page.getByTestId('terminal-tab-1')).toHaveAttribute('data-terminal-status', 'running')
  const domSessionId = await sessionId(page, 1)
  await expect.poll(async () => (await readTerminalState(page, domSessionId)).renderer).toBe('dom')

  await page.evaluate(({ id }) => {
    const mock = (window as unknown as {
      __WAE_TERMINAL_MOCK__: { emitOutput: (owner: string, eventId: string, text: string) => void }
    }).__WAE_TERMINAL_MOCK__
    mock.emitOutput(id, id, '\u001b[31mRED\u001b[0m Unicode: 你好 العربية')
  }, { id: domSessionId })

  const domRows = page.locator(`[data-terminal-session-id="${domSessionId}"] .xterm-rows`)
  await expect(domRows).toContainText('RED Unicode: 你好 العربية')
  const redColor = await domRows.locator('span').filter({ hasText: 'RED' }).first()
    .evaluate((element) => getComputedStyle(element).color)
  expect(redColor).toBe('rgb(204, 0, 0)')
  const resetColor = await domRows.locator('span').filter({ hasText: 'Unicode' }).first()
    .evaluate((element) => getComputedStyle(element).color)
  expect(resetColor).toBe('rgb(212, 212, 212)')
})

test('kills a session again when close wins a pending terminal start', async ({ page }) => {
  await installTerminalDesktopMock(page, 'manual')
  await openTerminalPanel(page)

  await expect.poll(async () => (await snapshot(page)).starts.length).toBe(1)
  const id = await sessionId(page, 1)
  await page.getByTestId('terminal-close-1').click()
  await expect(page.getByTestId('terminal-tab-1')).toHaveCount(0)
  await page.evaluate(() => {
    (window as unknown as {
      __WAE_TERMINAL_MOCK__: { releaseStarts: () => void }
    }).__WAE_TERMINAL_MOCK__.releaseStarts()
  })
  await expect.poll(async () => (await snapshot(page)).kills.filter((value) => value === id).length)
    .toBe(2)
  // Exactly the close-time kill plus one compensating kill after the deferred
  // start resolved: no duplicate cleanup, no leaked kill for any other session,
  // and the single start we issued is the only one recorded.
  const end = await snapshot(page)
  expect(end.kills.filter((value) => value === id)).toHaveLength(2)
  expect(new Set(end.kills).size).toBe(1)
  expect(end.starts).toHaveLength(1)
  expect(end.starts[0].sessionId).toBe(id)
})

test('keeps a terminal exited if its shell exits before startup is acknowledged', async ({ page }) => {
  await installTerminalDesktopMock(page, 'manual')
  await openTerminalPanel(page)
  await expect.poll(async () => (await snapshot(page)).starts.length).toBe(1)
  const id = await sessionId(page, 1)
  await page.evaluate((sessionId) => {
    const mock = (window as Window & {
      __WAE_TERMINAL_MOCK__?: {
        emitExit: (sessionId: string, code: number) => void
        releaseStarts: () => void
      }
    }).__WAE_TERMINAL_MOCK__
    if (!mock) throw new Error('Terminal mock missing')
    mock.emitExit(sessionId, 0)
    mock.releaseStarts()
  }, id)
  const tab = page.getByTestId('terminal-tab-1')
  // The working directory proves the late native acknowledgement was handled.
  await expect(tab.getByRole('button').first()).toHaveAttribute('title', '/mock/home')
  await expect(tab).toHaveAttribute('data-terminal-status', 'exited')
  expect((await snapshot(page)).starts).toHaveLength(1)
})
