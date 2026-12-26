import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

async function main() {
  // Dynamic URL import keeps tsconfig.node.json (which omits --jsx) from
  // traversing transitive .tsx component imports inside word-print.ts.
  const modUrl = new URL('../src/lightweight-office/word-print.ts', import.meta.url).href
  const { createWordPrintController } = await import(modUrl) as {
    createWordPrintController: (options: {
      getSuperdoc: () => unknown
      getRoot: () => HTMLElement | null
    }) => {
      prepareForPrint: () => boolean
      restoreAfterPrint: () => void
      triggerPrint: () => void
      dispose: () => void
    }
  }

  const dom = new JSDOM('<!doctype html><html><body><div class="word-editor-panel"></div></body></html>')
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
  })

  // 1. Printing from book mode temporarily disables virtualization in vertical mode
  //    AND restores both layoutMode='book' and virtualization.enabled=true on afterprint.
  {
    let mode: 'vertical' | 'horizontal' | 'book' = 'book'
    const virtualization: { enabled?: boolean; gap?: number } = { enabled: true, gap: 24 }
    const modeHistory: string[] = []

    const fakeSuperdoc = {
      activeEditor: {
        presentationEditor: {
          getLayoutOptions: () => ({ layoutMode: mode, virtualization }),
          setLayoutMode: (next: 'vertical' | 'horizontal' | 'book') => {
            mode = next
            modeHistory.push(next)
          },
        },
      },
    }

    const controller = createWordPrintController({
      getSuperdoc: () => fakeSuperdoc,
      getRoot: () => dom.window.document.querySelector('.word-editor-panel'),
    })

    try {
      assert.equal(controller.prepareForPrint(), true)
      assert.equal(mode, 'vertical', 'print must switch book mode to vertical')
      assert.equal(virtualization.enabled, false, 'print must disable virtualization')

      controller.restoreAfterPrint()
      assert.equal(mode, 'book', 'afterprint must restore book layout mode')
      assert.equal(
        virtualization.enabled,
        true,
        'afterprint from book mode must restore virtualization.enabled=true so returning to vertical stays virtualized',
      )
      assert.equal(virtualization.gap, 24)
      assert.deepEqual(modeHistory, ['vertical', 'book'])
    } finally {
      controller.dispose()
    }
  }

  // 2. Printing from virtualized vertical mode bounces through horizontal and restores cleanly.
  {
    let mode: 'vertical' | 'horizontal' | 'book' = 'vertical'
    const virtualization: { enabled?: boolean; gap?: number } = { enabled: true, gap: 18 }
    const modeHistory: string[] = []

    const fakeSuperdoc = {
      activeEditor: {
        presentationEditor: {
          getLayoutOptions: () => ({ layoutMode: mode, virtualization }),
          setLayoutMode: (next: 'vertical' | 'horizontal' | 'book') => {
            mode = next
            modeHistory.push(next)
          },
        },
      },
    }

    const controller = createWordPrintController({
      getSuperdoc: () => fakeSuperdoc,
      getRoot: () => dom.window.document.querySelector('.word-editor-panel'),
    })

    try {
      assert.equal(controller.prepareForPrint(), true)
      assert.equal(mode, 'vertical')
      assert.equal(virtualization.enabled, false)

      controller.restoreAfterPrint()
      assert.equal(mode, 'vertical')
      assert.equal(virtualization.enabled, true)
      assert.equal(virtualization.gap, 18)
      assert.deepEqual(modeHistory, ['horizontal', 'vertical', 'horizontal', 'vertical'])
    } finally {
      controller.dispose()
    }
  }

  // 3. Dynamic @page rules are injected for mixed portrait/landscape pages and
  //    cleaned up cleanly on restoreAfterPrint() (even when virtualization did not change).
  {
    const panel = dom.window.document.querySelector('.word-editor-panel') as HTMLElement
    panel.innerHTML = `
      <div class="superdoc-page" style="width: 793.7333px; height: 1122.5333px;"></div>
      <div class="superdoc-page" style="width: 793.7333px; height: 1122.5333px;"></div>
      <div class="superdoc-page" style="width: 1122.5333px; height: 793.7333px;"></div>
    `
    const pages = Array.from(panel.querySelectorAll<HTMLElement>('.superdoc-page'))
    const virtualization: { enabled?: boolean } = { enabled: false }

    const fakeSuperdoc = {
      activeEditor: {
        presentationEditor: {
          getLayoutOptions: () => ({ layoutMode: 'vertical' as const, virtualization }),
          setLayoutMode: () => {},
        },
      },
    }

    const controller = createWordPrintController({
      getSuperdoc: () => fakeSuperdoc,
      getRoot: () => panel,
    })

    try {
      assert.equal(controller.prepareForPrint(), true)
      const styleEl = dom.window.document.querySelector('style[data-word-print-page-rules="true"]')
      assert.ok(styleEl, 'dynamic @page <style> element must be injected')
      const css = styleEl?.textContent ?? ''
      assert.match(css, /@page\s*\{\s*size:\s*793\.74px\s+1122\.54px;\s*margin:\s*0;\s*\}/)
      assert.match(css, /@page\s+wae-word-page-1\s*\{\s*size:\s*1122\.54px\s+793\.74px;\s*margin:\s*0;\s*\}/)
      assert.equal(pages[0].style.getPropertyValue('page'), '')
      assert.equal(pages[1].style.getPropertyValue('page'), '')
      assert.equal(pages[2].style.getPropertyValue('page'), 'wae-word-page-1')

      controller.restoreAfterPrint()
      assert.equal(
        dom.window.document.querySelector('style[data-word-print-page-rules="true"]'),
        null,
        'dynamic @page <style> must be removed on restoreAfterPrint even when virtualization did not change',
      )
      assert.equal(pages[2].style.getPropertyValue('page'), '', 'inline page property must be removed on restore')
    } finally {
      controller.dispose()
      panel.innerHTML = ''
    }
  }

  // 4. Non-blocking triggerPrint() does NOT prematurely restore after 1000ms,
  //    and restores on focus recovery when a dialog cancels silently.
  {
    let mode: 'vertical' | 'horizontal' | 'book' = 'vertical'
    const virtualization: { enabled?: boolean } = { enabled: true }
    let printCalls = 0

    const fakeSuperdoc = {
      activeEditor: {
        presentationEditor: {
          getLayoutOptions: () => ({ layoutMode: mode, virtualization }),
          setLayoutMode: (next: 'vertical' | 'horizontal' | 'book') => {
            mode = next
          },
        },
      },
    }

    const origRaf = dom.window.requestAnimationFrame
    const origCancelRaf = dom.window.cancelAnimationFrame
    const origPrint = dom.window.print
    dom.window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    }
    dom.window.cancelAnimationFrame = () => {}
    dom.window.print = () => {
      printCalls += 1
    }

    const controller = createWordPrintController({
      getSuperdoc: () => fakeSuperdoc,
      getRoot: () => dom.window.document.querySelector('.word-editor-panel'),
    })

    try {
      controller.triggerPrint()
      assert.equal(printCalls, 1)
      assert.equal(virtualization.enabled, false)

      await new Promise((resolve) => setTimeout(resolve, 1150))
      assert.equal(
        virtualization.enabled,
        false,
        'non-blocking print session must NOT prematurely restore virtualization after 1000ms',
      )

      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.equal(
        virtualization.enabled,
        true,
        'focus recovery after non-blocking print dialog must restore virtualization',
      )
    } finally {
      controller.dispose()
      dom.window.requestAnimationFrame = origRaf
      dom.window.cancelAnimationFrame = origCancelRaf
      dom.window.print = origPrint
    }
  }

  dom.window.close()
  console.log('word print controller lifecycle: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
