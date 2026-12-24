import { expect, test, type Page } from './support/browser-acceptance'
import { createMultipageTableDocx } from './support/minimal-docx'
import { e2eTestTimeout } from './support/timeouts'

const docxBytesPromise = createMultipageTableDocx()

async function installWordDesktopMock(page: Page): Promise<void> {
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
          openFiles: [{ path: '/mock/table-report.docx', grantId: 'word-grant' }],
          activeFile: '/mock/table-report.docx',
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

test('clicking text in a multipage split table causes zero vertical wobble and no page thrash', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  await installWordDesktopMock(page)
  await page.setViewportSize({ width: 1366, height: 800 })
  await page.goto('/')
  await page.locator('.superdoc-page').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(400)

  const scrollTargets = await page.evaluate(() => {
    const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
    const maxScroll = sc ? Math.max(0, sc.scrollHeight - sc.clientHeight) : 0
    return [0.35, 0.65, 0.88].map((ratio) => Math.round(maxScroll * ratio))
  })
  expect(scrollTargets[0]).toBeGreaterThan(2000)

  for (const scrollY of scrollTargets) {
    await page.evaluate((y) => {
      const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
      if (sc) sc.scrollTop = y
    }, scrollY)
    await page.waitForTimeout(200)

    const before = await page.evaluate(() => {
      const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
      const lines = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-line'))
        .filter((el) => {
          const r = el.getBoundingClientRect()
          return r.top > 150 && r.bottom < 700 && (el.textContent ?? '').trim().length > 8
        })
      const idx = Math.max(1, Math.floor(lines.length / 2))
      const cur = lines[idx]
      const prev = lines[idx - 1]
      if (!cur || !prev) return null
      const r = cur.getBoundingClientRect()
      return {
        pm: cur.dataset.pmStart ?? '',
        prevPm: prev.dataset.pmStart ?? '',
        curTop: r.top,
        prevTop: prev.getBoundingClientRect().top,
        x: r.left + 80,
        y: r.top + r.height / 2,
        scrollTop: sc?.scrollTop ?? 0,
        pages: Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page')).map((p) => p.dataset.pageIndex).join(','),
      }
    })
    expect(before).not.toBeNull()
    if (!before) continue

    await page.mouse.move(before.x, before.y)
    await page.mouse.down()
    await page.waitForTimeout(70)
    const down = await page.evaluate(({ pm, prevPm }) => {
      const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
      const c = document.querySelector<HTMLElement>(`.superdoc-line[data-pm-start="${pm}"]`)
      const p = document.querySelector<HTMLElement>(`.superdoc-line[data-pm-start="${prevPm}"]`)
      const caret = document.querySelector<HTMLElement>('.presentation-editor__selection-caret')
      return {
        curTop: c?.getBoundingClientRect().top ?? NaN,
        prevTop: p?.getBoundingClientRect().top ?? NaN,
        caretTop: caret?.getBoundingClientRect().top ?? NaN,
        scrollTop: sc?.scrollTop ?? 0,
        pages: Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page')).map((el) => el.dataset.pageIndex).join(','),
      }
    }, before)

    await page.mouse.up()
    await page.waitForTimeout(70)
    const up = await page.evaluate(({ pm, prevPm }) => {
      const sc = document.querySelector<HTMLElement>('.super-editor-container.contained')
      const c = document.querySelector<HTMLElement>(`.superdoc-line[data-pm-start="${pm}"]`)
      const p = document.querySelector<HTMLElement>(`.superdoc-line[data-pm-start="${prevPm}"]`)
      const caret = document.querySelector<HTMLElement>('.presentation-editor__selection-caret')
      return {
        curTop: c?.getBoundingClientRect().top ?? NaN,
        prevTop: p?.getBoundingClientRect().top ?? NaN,
        caretTop: caret?.getBoundingClientRect().top ?? NaN,
        scrollTop: sc?.scrollTop ?? 0,
        pages: Array.from(document.querySelectorAll<HTMLElement>('.superdoc-page')).map((el) => el.dataset.pageIndex).join(','),
      }
    }, before)

    expect(Math.abs(down.curTop - before.curTop), `scrollY=${scrollY} clicked line shifted on mousedown`).toBeLessThan(0.01)
    expect(Math.abs(down.prevTop - before.prevTop), `scrollY=${scrollY} line above shifted on mousedown`).toBeLessThan(0.01)
    expect(Math.abs(up.curTop - before.curTop), `scrollY=${scrollY} clicked line shifted on mouseup`).toBeLessThan(0.01)
    expect(Math.abs(up.prevTop - before.prevTop), `scrollY=${scrollY} line above shifted on mouseup`).toBeLessThan(0.01)
    expect(down.scrollTop).toBe(before.scrollTop)
    expect(up.scrollTop).toBe(before.scrollTop)
    expect(down.pages, `scrollY=${scrollY} spurious page mount on mousedown`).toBe(before.pages)
    expect(up.pages, `scrollY=${scrollY} spurious page unmount on mouseup`).toBe(before.pages)
    expect(Math.abs(up.caretTop - up.curTop), `scrollY=${scrollY} caret misaligned`).toBeLessThan(4)
  }

  // Verify normal drag selection still works after gating drag-buffer virtualization pins
  const dragLine = await page.evaluate(() => {
    const el = Array.from(document.querySelectorAll<HTMLElement>('.superdoc-line'))
      .find((line) => {
        const r = line.getBoundingClientRect()
        return r.top > 200 && r.bottom < 600 && (line.textContent ?? '').trim().length > 20
      })
    return el ? el.getBoundingClientRect().toJSON() : null
  })
  expect(dragLine).not.toBeNull()
  if (dragLine) {
    await page.mouse.move(dragLine.left + 20, dragLine.top + dragLine.height / 2)
    await page.mouse.down()
    await page.mouse.move(dragLine.left + 180, dragLine.top + dragLine.height / 2, { steps: 6 })
    await page.mouse.up()
    await page.waitForTimeout(80)
    const selRectCount = await page.locator('.presentation-editor__selection-rect').count()
    expect(selRectCount).toBeGreaterThan(0)
  }
})

test('closing a real Word document releases only its pending Pinia devtools registrations', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(75_000))
  await installWordDesktopMock(page)
  await page.goto('/')
  await expect(page.locator('.superdoc-page').first()).toBeVisible({ timeout: 45_000 })
  await expect(page.locator('.superdoc-toolbar').first()).toBeAttached()

  const realRegistrations = await page.evaluate(() => {
    type Descriptor = { id: string; app: object }
    type Entry = { pluginDescriptor: Descriptor } | [Descriptor, () => void]
    const queue: Entry[] = Reflect.get(window, '__VUE_DEVTOOLS_PLUGINS__')
    if (!Array.isArray(queue)) throw new Error('Real Vue devtools queue not installed')
    const descriptor = (entry: Entry) => Array.isArray(entry) ? entry[0] : entry.pluginDescriptor
    const live = queue.map(descriptor).filter((item) => item?.id === 'dev.esm.pinia')
    const owners = new Set(live.map((item) => item.app))
    if (owners.size !== 1) throw new Error('Expected one real Word app')
    const owner = live[0].app
    // Both Vue queue shapes occur in the wild. A separate live app must survive.
    const foreign: Entry = { pluginDescriptor: { id: 'dev.esm.pinia', app: {} } }
    const unrelated: Entry = [{ id: 'test.unrelated', app: {} }, () => undefined]
    queue.push([{ id: 'dev.esm.pinia', app: owner }, () => undefined], foreign, unrelated)
    Reflect.set(window, '__WAE_WORD_QUEUE_STATE__', () => ({
      remaining: queue.filter((entry) => descriptor(entry)?.app === owner).length,
      preservesForeign: queue.includes(foreign) && queue.includes(unrelated),
    }))
    return live.length
  })
  expect(realRegistrations).toBeGreaterThan(0)
  await page.getByTestId('shell-document-tab-bar').getByRole('button', { name: /table-report\.docx/ }).last().click()
  await expect(page.locator('.word-editor-panel')).toHaveCount(0)
  await expect.poll(() => page.evaluate(() =>
    Reflect.get(window, '__WAE_WORD_QUEUE_STATE__')())).toEqual({ remaining: 0, preservesForeign: true })
})

test('closing Word disposes viewport listeners owned by the real page painter', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(75_000))
  await page.addInitScript(() => {
    // Observe the real painter's registrations, not unrelated resize/scroll handlers.
    const active = new Map<EventListener, string>()
    const seen = new Set<string>()
    window.addEventListener = new Proxy(window.addEventListener, {
      apply(target, owner, args) {
        const [event, listener] = args
        const result = Reflect.apply(target, owner, args)
        if ((event === 'resize' || event === 'scroll') &&
            new Error().stack?.includes('bindVirtualizationHandlers')) {
          seen.add(event)
          active.set(listener, event)
        }
        return result
      },
    })
    window.removeEventListener = new Proxy(window.removeEventListener, {
      apply(target, owner, args) {
        const result = Reflect.apply(target, owner, args)
        if (args[0] === active.get(args[1])) active.delete(args[1])
        return result
      },
    })
    Reflect.set(window, '__WAE_WORD_VIEWPORT_LISTENERS__', () => ({
      seen: [...seen].sort(), active: [...active.values()].sort(),
    }))
  })
  await installWordDesktopMock(page)
  await page.goto('/')
  await expect(page.locator('.superdoc-page').first()).toBeVisible({ timeout: 45_000 })
  const listeners = () => page.evaluate(() => Reflect.get(window, '__WAE_WORD_VIEWPORT_LISTENERS__')())
  const both = ['resize', 'scroll']
  await expect.poll(listeners).toEqual({ seen: both, active: both })
  await page.getByTestId('shell-document-tab-bar').getByRole('button', { name: /table-report\.docx/ }).last().click()
  await expect(page.locator('.word-editor-panel')).toHaveCount(0)
  await expect.poll(listeners).toEqual({ seen: both, active: [] })
})

test('a closed document releases the last real Word toolbar', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(75_000))
  await installWordDesktopMock(page)
  await page.goto('/')
  await expect(page.locator('.superdoc-page').first()).toBeVisible({ timeout: 45_000 })
  const toolbar = page.locator('.superdoc-toolbar').first()
  await expect(toolbar).toBeAttached()
  await toolbar.evaluate((element) => {
    // The test must not itself keep an old editor alive.
    Reflect.set(window, '__WAE_CLOSED_WORD_TOOLBAR__', new WeakRef(element))
  })
  await page.getByTestId('shell-document-tab-bar').getByRole('button', { name: /table-report\.docx/ }).last().click()
  await expect(page.locator('.word-editor-panel')).toHaveCount(0)
  const devtools = await page.context().newCDPSession(page)
  try {
    await expect.poll(async () => {
      await devtools.send('HeapProfiler.collectGarbage')
      return page.evaluate(() => Reflect.get(window, '__WAE_CLOSED_WORD_TOOLBAR__').deref() === undefined)
    }, { timeout: 8_000 }).toBe(true)
  } finally {
    await devtools.detach()
  }
})
