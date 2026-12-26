import { expect, test, type Page } from './support/browser-acceptance'
import { makeSlideshow } from './support/minimal-slideshow'
import { e2eTestTimeout } from './support/timeouts'

function installPresentationMocks(
  page: Page,
  deckBytes: number[],
  deckPath: string,
) {
  return page.addInitScript(
    ({ bytes, path }) => {
      const grantId = 'test-perf-slides'
      const invoke = async (command: string) => {
        if (command === 'plugin:event|listen') return 1
        if (command === 'plugin:event|unlisten') return null
        if (command === 'files_get_home') return { path: '/mock', grantId: 'test-home' }
        if (command === 'files_session_load') {
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path, grantId }],
            activeFile: path,
          }
        }
        if (command === 'files_stat') {
          return { exists: true, size: bytes.length, modifiedAt: 1, createdAt: 1, extension: 'pptx' }
        }
        if (command === 'documents_prepare_presentation') {
          const meta = new TextEncoder().encode(
            JSON.stringify({ convertedFromLegacy: false, converter: null, normalizedWmfCount: 0 }),
          )
          const out = new Uint8Array(8 + meta.length + bytes.length)
          out.set([87, 65, 69, 49])
          new DataView(out.buffer).setUint32(4, meta.length, true)
          out.set(meta, 8)
          out.set(bytes, 8 + meta.length)
          return out
        }
        if (command === 'documents_read_file') return Uint8Array.from(bytes)
        if (command === 'providers_auth_status') return {}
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
    },
    { bytes: deckBytes, path: deckPath },
  )
}

test('120-slide deck promotes 0 idle thumbnail layers, coalesces 40-tick wheel zoom, and avoids offsetWidth reflow on slide transitions', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(90_000))
  const slideCount = 120
  const bytes = await makeSlideshow(slideCount)
  await installPresentationMocks(page, bytes, '/mock/perf-120-slides.pptx')

  const cdp = await page.context().newCDPSession(page)
  await cdp.send('DOM.enable')
  await cdp.send('LayerTree.enable')
  let latestLayers: Array<{ layerId: string; backendNodeId?: number }> = []
  cdp.on('LayerTree.layerTreeDidChange', (event) => {
    latestLayers = event.layers ?? []
  })

  await page.goto('/')
  const panel = page.getByTestId('presentation-thumbnails')
  await expect(panel).toBeVisible({ timeout: 30_000 })
  await expect(panel.locator('button.presentation-thumbnail')).toHaveCount(slideCount, { timeout: 30_000 })
  await expect(panel.locator('[data-pptx-thumbnail="true"]').first()).toBeVisible({ timeout: 30_000 })

  // 1. Verify 0 thumbnail hosts declare will-change: transform and 0 are promoted to compositor layers.
  const willChangeValues = await page.evaluate(() => {
    const hosts = Array.from(document.querySelectorAll<HTMLElement>('.presentation-thumbnail-host'))
    return {
      total: hosts.length,
      promotedCssCount: hosts.filter((el) => getComputedStyle(el).willChange !== 'auto').length,
    }
  })
  expect(willChangeValues.total).toBe(slideCount)
  expect(willChangeValues.promotedCssCount).toBe(0)

  // Force a frame so LayerTree has settled, then inspect backendNodeIds of promoted layers.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  let promotedThumbnailLayers = 0
  for (const layer of latestLayers) {
    if (!layer.backendNodeId) continue
    try {
      const { node } = await cdp.send('DOM.describeNode', { backendNodeId: layer.backendNodeId })
      const attrs = node.attributes ?? []
      const classIdx = attrs.indexOf('class')
      const classValue = classIdx >= 0 ? attrs[classIdx + 1] ?? '' : ''
      if (classValue.includes('presentation-thumbnail-host')) {
        promotedThumbnailLayers += 1
      }
    } catch {
      // Node may have been detached between snapshots.
    }
  }
  expect(promotedThumbnailLayers).toBe(0)

  // 2. Verify 40-tick Ctrl+wheel burst across 4 animation frames commits at most 4 zoom updates (<= 1/frame).
  const zoomBurstResult = await page.evaluate(async () => {
    const stage = document.querySelector<HTMLElement>('[data-testid="presentation-stage"]')
    const zoomValue = document.querySelector<HTMLElement>('[data-testid="presentation-zoom-value"]')
    if (!stage || !zoomValue) throw new Error('Missing stage or zoom readout')

    const observedZoomTexts: string[] = []
    const observer = new MutationObserver(() => {
      observedZoomTexts.push(zoomValue.textContent?.trim() ?? '')
    })
    observer.observe(zoomValue, { childList: true, characterData: true, subtree: true })

    // 4 frames x 10 ticks = 40 ticks; alternate direction per frame so each frame changes zoom
    // (+25, -25, +25, -25 net per frame: 6 up / 4 down = +50 -> +25x2, then 4 up / 6 down = -50, etc.)
    const frameDeltas = [
      [-120, -120, -120, -120, -120, -120, 120, 120, 120, 120], // net +2 steps (+50%) -> 150%
      [-120, -120, -120, -120, -120, -120, 120, 120, 120, 120], // net +2 steps (+50%) -> 200%
      [120, 120, 120, 120, 120, 120, -120, -120, -120, -120],   // net -2 steps (-50%) -> 150%
      [120, 120, 120, 120, 120, 120, -120, -120, -120, -120],   // net -2 steps (-50%) -> 100%
    ]

    let preventedCount = 0
    for (const ticks of frameDeltas) {
      for (const deltaY of ticks) {
        const event = new WheelEvent('wheel', {
          deltaY,
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
        stage.dispatchEvent(event)
        if (event.defaultPrevented) preventedCount += 1
      }
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    }

    observer.disconnect()
    return {
      totalTicks: frameDeltas.flat().length,
      preventedCount,
      commitCount: observedZoomTexts.length,
      observedZoomTexts,
      finalZoom: zoomValue.textContent?.trim() ?? '',
    }
  })

  expect(zoomBurstResult.totalTicks).toBe(40)
  expect(zoomBurstResult.preventedCount).toBe(40)
  expect(zoomBurstResult.commitCount).toBeGreaterThan(0)
  expect(zoomBurstResult.commitCount).toBeLessThanOrEqual(4)
  expect(zoomBurstResult.finalZoom).toBe('100%')

  // 3. Verify consecutive slide transitions restart without reading host.offsetWidth.
  await page.evaluate(() => {
    const host = document.querySelector<HTMLElement>('[data-testid="presentation-slide-host"]')
    if (!host) throw new Error('Missing slide host')
    const nativeDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
    let reads = 0
    Object.defineProperty(host, 'offsetWidth', {
      configurable: true,
      get() {
        reads += 1
        return nativeDescriptor?.get?.call(this) ?? 0
      },
    })
    ;(window as unknown as Record<string, () => number>).__GET_SLIDE_HOST_OFFSET_WIDTH_READS__ = () => reads
  })

  await page.getByTestId('presentation-next-slide').click()
  await expect(page.getByTestId('presentation-page-input')).toHaveValue('2')
  await page.getByTestId('presentation-next-slide').click()
  await expect(page.getByTestId('presentation-page-input')).toHaveValue('3')

  const offsetWidthReads = await page.evaluate(() => {
    const getter = (window as unknown as Record<string, () => number>).__GET_SLIDE_HOST_OFFSET_WIDTH_READS__
    return getter()
  })
  expect(offsetWidthReads).toBe(0)
})

test('prefers-reduced-motion disables object entrance and emphasis filter animations while keeping slide content visible', async ({ page }) => {
  test.setTimeout(e2eTestTimeout(60_000))
  const bytes = await makeSlideshow(2)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await installPresentationMocks(page, bytes, '/mock/reduced-motion.pptx')

  await page.goto('/')
  const id = (name: string) => page.getByTestId(name)
  await expect(id('presentation-thumbnail-2')).toBeVisible({ timeout: 30_000 })

  const slideHost = id('presentation-slide-host')
  const preFullscreenWidth = await slideHost.evaluate((el) => el.clientWidth)

  await id('presentation-start-slideshow').click()
  await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(true)
  await expect(id('presentation-thumbnails')).toHaveCount(0)

  // Wait for fullscreen layout and PptxViewer's ResizeObserver rAF repaint to settle
  // before advancing animations; otherwise a late repaint can detach the slide node
  // between class assertion and getComputedStyle().
  await expect.poll(async () => page.evaluate(async (beforeWidth) => {
    const stage = document.querySelector<HTMLElement>('[data-testid="presentation-stage"]')
    const host = document.querySelector<HTMLElement>('[data-testid="presentation-slide-host"]')
    if (!document.fullscreenElement || !stage || !host) return false

    const readState = () => {
      const stageRect = stage.getBoundingClientRect()
      const hostRect = host.getBoundingClientRect()
      const slideEl = host.firstElementChild as HTMLElement | null
      const slideRect = slideEl?.getBoundingClientRect()
      const node = host.querySelector<HTMLElement>('[data-presentation-node-id="3"]')
      return {
        stageRect,
        hostRect,
        hostClientWidth: host.clientWidth,
        hostClientHeight: host.clientHeight,
        slideEl,
        slideRect,
        node,
      }
    }

    const first = readState()
    if (
      first.hostRect.width <= 0
      || first.hostRect.height <= 0
      || first.hostRect.width > first.stageRect.width + 1
      || first.hostRect.height > first.stageRect.height + 1
      || (beforeWidth > 0 && first.stageRect.width > beforeWidth + 20 && first.hostClientWidth <= beforeWidth)
      || !first.slideEl
      || !first.slideRect
      || Math.abs(first.slideRect.width - first.hostRect.width) > 2
      || !first.node
      || !first.node.isConnected
      || !first.node.classList.contains('presentation-animation-target--pending')
    ) {
      return false
    }

    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    await Promise.resolve()

    const second = readState()
    return (
      second.hostClientWidth === first.hostClientWidth
      && second.hostClientHeight === first.hostClientHeight
      && second.slideEl === first.slideEl
      && second.node === first.node
      && Boolean(second.node?.isConnected)
      && Boolean(second.node?.classList.contains('presentation-animation-target--pending'))
    )
  }, preFullscreenWidth)).toBe(true)

  const body = slideHost.locator('[data-presentation-node-id="3"]')
  await expect(body).toContainText('Animated first body')
  await expect(body).toHaveClass(/presentation-animation-target--pending/)

  await page.keyboard.press('ArrowRight')
  await expect(body).toHaveClass(/presentation-animation-target--entrance/)

  // Read computed styles atomically on a live, connected node so transient DOM
  // detachment can never yield empty strings from getComputedStyle().
  let entranceStyles: {
    animationName: string
    filter: string
    visibility: string
    opacity: string
  } | null = null
  await expect.poll(async () => {
    entranceStyles = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-testid="presentation-slide-host"] [data-presentation-node-id="3"]',
      )
      if (!el || !el.isConnected || !el.classList.contains('presentation-animation-target--entrance')) {
        return null
      }
      const style = getComputedStyle(el)
      return {
        animationName: style.animationName,
        filter: style.filter,
        visibility: style.visibility,
        opacity: style.opacity,
      }
    })
    return entranceStyles !== null
  }).toBe(true)
  expect(entranceStyles).toEqual({
    animationName: 'none',
    filter: 'none',
    visibility: 'visible',
    opacity: '1',
  })

  // Also verify emphasis class has filter and animation disabled under reduced motion.
  let emphasisStyles: {
    animationName: string
    filter: string
    visibility: string
  } | null = null
  await expect.poll(async () => {
    emphasisStyles = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-testid="presentation-slide-host"] [data-presentation-node-id="3"]',
      )
      if (!el || !el.isConnected) return null
      el.classList.remove('presentation-animation-target--entrance')
      el.classList.add('presentation-animation-target--emphasis')
      const style = getComputedStyle(el)
      return {
        animationName: style.animationName,
        filter: style.filter,
        visibility: style.visibility,
      }
    })
    return emphasisStyles !== null
  }).toBe(true)
  expect(emphasisStyles).toEqual({
    animationName: 'none',
    filter: 'none',
    visibility: 'visible',
  })
})
