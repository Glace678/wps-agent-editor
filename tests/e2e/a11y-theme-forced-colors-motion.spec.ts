import { expect, test, type Page } from './support/browser-acceptance'
import { makeSlideshow } from './support/minimal-slideshow'
import { e2eTestTimeout } from './support/timeouts'

async function installMinimalAppMock(
  page: Page,
  options: { pptxBytes?: number[]; pptxPath?: string } = {},
): Promise<void> {
  await page.addInitScript((opts: { pptxBytes?: number[]; pptxPath?: string }) => {
    let callbackId = 0
    const encodeWae1 = (metadata: unknown, payload: Uint8Array) => {
      const meta = new TextEncoder().encode(JSON.stringify(metadata))
      const out = new Uint8Array(8 + meta.length + payload.length)
      out.set([0x57, 0x41, 0x45, 0x31], 0)
      new DataView(out.buffer).setUint32(4, meta.length, true)
      out.set(meta, 8)
      out.set(payload, 8 + meta.length)
      return out
    }
    const pptxPath = opts.pptxPath ?? null
    const pptxBytes = opts.pptxBytes ?? []
    const invoke = async (command: string): Promise<unknown> => {
      switch (command) {
        case 'plugin:event|listen':
          return ++callbackId
        case 'plugin:event|unlisten':
          return null
        case 'files_get_home':
          return { path: '/mock/workspace', grantId: 'home-grant' }
        case 'files_session_load':
          return {
            mainDirectory: { path: '/mock/workspace', grantId: 'ws-grant' },
            currentDirectory: { path: '/mock/workspace', grantId: 'ws-grant' },
            recentDirectories: [{ path: '/mock/workspace', grantId: 'ws-grant' }],
            openFiles: pptxPath ? [{ path: pptxPath, grantId: 'pptx-grant' }] : [],
            activeFile: pptxPath,
          }
        case 'files_stat':
          return {
            exists: true,
            size: pptxBytes.length || 128,
            modifiedAt: 1_788_825_600_000,
            createdAt: 1_788_825_600_000,
            extension: pptxPath ? 'pptx' : 'txt',
          }
        case 'documents_prepare_presentation':
          return encodeWae1(
            { convertedFromLegacy: false, converter: null, normalizedWmfCount: 0 },
            Uint8Array.from(pptxBytes),
          )
        case 'documents_read_file':
          return Uint8Array.from(pptxBytes)
        case 'providers_auth_status':
          return {}
        case 'agents_conversations_import_codex':
          return { discovered: 0, imported: 0, updated: 0, skipped: 0, failed: 0, messages: 0, failures: [] }
        case 'files_list':
        case 'files_search':
        case 'files_get_recent':
        case 'agents_list':
        case 'agents_conversations_list':
        case 'providers_list':
        case 'documents_list_fonts':
        case 'app_take_startup_files':
        case 'app_take_recovery_notices':
          return []
        default:
          return { success: true }
      }
    }
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback: () => ++callbackId,
        unregisterCallback: () => undefined,
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener: () => undefined,
      },
    })
  }, options)
}

test('dark mode destructive text and destructive buttons exceed WCAG AA 4.5:1 contrast', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(45_000))
  await page.emulateMedia({ colorScheme: 'dark' })
  await installMinimalAppMock(page)
  await page.goto('/')
  await expect(page.getByTestId('language-menu-trigger')).toBeVisible({ timeout: 30_000 })

  const ratios = await page.evaluate(() => {
    document.documentElement.classList.remove('light')
    document.documentElement.classList.add('dark')

    const parseRgb = (str: string): [number, number, number] => {
      const match = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(str)
      if (!match) throw new Error(`Unable to parse color: ${str}`)
      return [Number(match[1]), Number(match[2]), Number(match[3])]
    }
    const luminance = ([r, g, b]: [number, number, number]) => {
      const toLin = (v: number) => {
        const c = v / 255
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b)
    }
    const contrast = (c1: string, c2: string) => {
      const l1 = luminance(parseRgb(c1))
      const l2 = luminance(parseRgb(c2))
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    }

    const host = document.createElement('div')
    host.innerHTML = `
      <div id="probe-bg" class="bg-background"><span id="probe-text-bg" class="text-destructive">Error</span></div>
      <div id="probe-card" class="bg-card"><span id="probe-text-card" class="text-destructive">Error</span></div>
      <div id="probe-muted" class="bg-muted"><span id="probe-text-muted" class="text-destructive">Error</span></div>
      <button id="probe-btn" class="bg-destructive text-destructive-foreground">Delete</button>
    `
    document.body.appendChild(host)
    try {
      const bgColor = getComputedStyle(host.querySelector('#probe-bg')!).backgroundColor
      const cardColor = getComputedStyle(host.querySelector('#probe-card')!).backgroundColor
      const mutedColor = getComputedStyle(host.querySelector('#probe-muted')!).backgroundColor
      const textOnBg = getComputedStyle(host.querySelector('#probe-text-bg')!).color
      const textOnCard = getComputedStyle(host.querySelector('#probe-text-card')!).color
      const textOnMuted = getComputedStyle(host.querySelector('#probe-text-muted')!).color
      const btnStyle = getComputedStyle(host.querySelector('#probe-btn')!)
      return {
        onBackground: contrast(textOnBg, bgColor),
        onCard: contrast(textOnCard, cardColor),
        onMuted: contrast(textOnMuted, mutedColor),
        buttonContrast: contrast(btnStyle.color, btnStyle.backgroundColor),
      }
    } finally {
      host.remove()
    }
  })

  expect(ratios.onBackground).toBeGreaterThanOrEqual(4.5)
  expect(ratios.onCard).toBeGreaterThanOrEqual(4.5)
  expect(ratios.onMuted).toBeGreaterThanOrEqual(4.5)
  expect(ratios.buttonContrast).toBeGreaterThanOrEqual(4.5)
})

test('forced-colors keeps open Radix dropdown menu on Canvas/CanvasText and highlights active item', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(45_000))
  await page.emulateMedia({ forcedColors: 'active' })
  await installMinimalAppMock(page)
  await page.goto('/')

  const trigger = page.getByTestId('language-menu-trigger')
  await expect(trigger).toBeVisible({ timeout: 30_000 })
  await trigger.click()

  const menu = page.getByTestId('language-menu')
  await expect(menu).toBeVisible()

  // Move focus/highlight to an unchecked language item to verify [data-highlighted] styling.
  const uncheckedOption = menu.locator('[role="menuitemradio"][aria-checked="false"]').first()
  await uncheckedOption.hover()
  await expect(uncheckedOption).toHaveAttribute('data-highlighted', '')

  const styles = await page.evaluate(() => {
    const probe = document.createElement('div')
    probe.innerHTML = `
      <div id="sys-canvas" style="forced-color-adjust: none; background-color: Canvas; color: CanvasText;"></div>
      <div id="sys-highlight" style="forced-color-adjust: none; background-color: Highlight; color: HighlightText;"></div>
    `
    document.body.appendChild(probe)
    try {
      const canvasStyle = getComputedStyle(probe.querySelector('#sys-canvas')!)
      const highlightStyle = getComputedStyle(probe.querySelector('#sys-highlight')!)
      const triggerEl = document.querySelector<HTMLElement>('[data-testid="language-menu-trigger"]')!
      const menuEl = document.querySelector<HTMLElement>('[data-testid="language-menu"]')!
      const highlightedItem = menuEl.querySelector<HTMLElement>('[role="menuitemradio"][data-highlighted]')!
      const plainItem = menuEl.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="false"]:not([data-highlighted])')!
      return {
        canvasBg: canvasStyle.backgroundColor,
        canvasText: canvasStyle.color,
        highlightBg: highlightStyle.backgroundColor,
        highlightText: highlightStyle.color,
        triggerBg: getComputedStyle(triggerEl).backgroundColor,
        triggerColor: getComputedStyle(triggerEl).color,
        menuBg: getComputedStyle(menuEl).backgroundColor,
        menuColor: getComputedStyle(menuEl).color,
        highlightedBg: getComputedStyle(highlightedItem).backgroundColor,
        highlightedColor: getComputedStyle(highlightedItem).color,
        plainItemBg: getComputedStyle(plainItem).backgroundColor,
        plainItemColor: getComputedStyle(plainItem).color,
      }
    } finally {
      probe.remove()
    }
  })

  expect(styles.canvasBg).not.toBe(styles.highlightBg)
  expect(styles.menuBg).toBe(styles.canvasBg)
  expect(styles.menuColor).toBe(styles.canvasText)
  expect(styles.plainItemBg).not.toBe(styles.highlightBg)
  expect(styles.plainItemColor).toBe(styles.canvasText)
  expect(styles.triggerBg).toBe(styles.highlightBg)
  expect(styles.triggerColor).toBe(styles.highlightText)
  expect(styles.highlightedBg).toBe(styles.highlightBg)
  expect(styles.highlightedColor).toBe(styles.highlightText)
})

test('prefers-reduced-motion disables Tailwind infinite animations, notepad caret blink, and presentation exit animation', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const bytes = await makeSlideshow(2)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await installMinimalAppMock(page, { pptxBytes: bytes, pptxPath: '/mock/reduced-motion-exit.pptx' })
  await page.goto('/')

  // Wait for presentation viewer and presentation-viewer.css to mount.
  await expect(page.getByTestId('presentation-thumbnail-2')).toBeVisible({ timeout: 30_000 })

  const results = await page.evaluate(() => {
    const host = document.createElement('div')
    host.innerHTML = `
      <span id="p-ping" class="animate-ping"></span>
      <span id="p-pulse" class="animate-pulse"></span>
      <span id="p-spin" class="animate-spin"></span>
      <div class="notepad-markdown-preview">
        <table><tbody><tr data-notepad-row-insert-after="true"><td id="p-caret-cell">Cell</td></tr></tbody></table>
      </div>
      <div id="p-exit" class="presentation-animation-target--exit">Exited object</div>
    `
    document.body.appendChild(host)
    try {
      const ping = getComputedStyle(host.querySelector('#p-ping')!)
      const pulse = getComputedStyle(host.querySelector('#p-pulse')!)
      const spin = getComputedStyle(host.querySelector('#p-spin')!)
      const caretAfter = getComputedStyle(host.querySelector('#p-caret-cell')!, '::after')
      const exitTarget = getComputedStyle(host.querySelector('#p-exit')!)
      return {
        pingAnimation: ping.animationName,
        pulseAnimation: pulse.animationName,
        spinAnimation: spin.animationName,
        caretAnimation: caretAfter.animationName,
        caretOpacity: caretAfter.opacity,
        exitAnimation: exitTarget.animationName,
        exitVisibility: exitTarget.visibility,
        exitOpacity: exitTarget.opacity,
      }
    } finally {
      host.remove()
    }
  })

  expect(results.pingAnimation).toBe('none')
  expect(results.pulseAnimation).toBe('none')
  expect(results.spinAnimation).toBe('none')
  expect(results.caretAnimation).toBe('none')
  expect(results.caretOpacity).toBe('1')
  expect(results.exitAnimation).toBe('none')
  expect(results.exitVisibility).toBe('hidden')
  expect(results.exitOpacity).toBe('0')
})
