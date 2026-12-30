import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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

  // 5. Realistic SuperDoc setLayoutMode semantics:
  //    - Printing from virtualized vertical mode keeps virtualization disabled during print
  //      (even though setLayoutMode('horizontal') suspended it) and restores enabled=true afterward.
  //    - Printing from book mode (entered from virtualized vertical) expands all pages in vertical
  //      mode, returns to book mode on afterprint, and STILL restores virtualization when later
  //      zooming back to vertical mode.
  {
    const createSuperdocModeSim = (initialGap: number) => {
      let mode: 'vertical' | 'horizontal' | 'book' = 'vertical'
      let virtualization: { enabled?: boolean; gap?: number } = { enabled: true, gap: initialGap }
      let suspendedByLayoutMode = false
      const calls: Array<{ mode: string; restoreVirtualization?: boolean }> = []

      const presentationEditor = {
        getLayoutOptions: () => ({ layoutMode: mode, virtualization }),
        setLayoutMode: (
          next: 'vertical' | 'horizontal' | 'book',
          opts?: { restoreVirtualization?: boolean; clearSuspendedVirtualization?: boolean },
        ) => {
          if (!next || mode === next) return
          mode = next
          calls.push({ mode: next, restoreVirtualization: opts?.restoreVirtualization })
          if (next !== 'vertical' && virtualization?.enabled) {
            suspendedByLayoutMode = true
            virtualization = { ...virtualization, enabled: false }
          } else if (next === 'vertical' && suspendedByLayoutMode) {
            if (opts?.restoreVirtualization !== false) {
              suspendedByLayoutMode = false
              virtualization = { ...virtualization, enabled: true }
            } else if (opts?.clearSuspendedVirtualization) {
              suspendedByLayoutMode = false
            }
          }
        },
      }
      return {
        superdoc: { activeEditor: { presentationEditor } },
        presentationEditor,
        getState: () => ({ mode, virtualization, suspendedByLayoutMode, calls }),
      }
    }

    // 5a. Print from virtualized vertical view
    const simVertical = createSuperdocModeSim(24)
    const ctrlVertical = createWordPrintController({
      getSuperdoc: () => simVertical.superdoc,
      getRoot: () => dom.window.document.querySelector('.word-editor-panel'),
    })
    try {
      assert.equal(ctrlVertical.prepareForPrint(), true)
      assert.equal(simVertical.getState().mode, 'vertical')
      assert.equal(
        simVertical.getState().virtualization.enabled,
        false,
        'prepareForPrint from vertical must suppress automatic virtualization restoration during print',
      )
      ctrlVertical.restoreAfterPrint()
      assert.equal(simVertical.getState().mode, 'vertical')
      assert.equal(simVertical.getState().virtualization.enabled, true)
      assert.equal(simVertical.getState().virtualization.gap, 24)
    } finally {
      ctrlVertical.dispose()
    }

    // 5b. Print from book view (entered from virtualized vertical), then zoom back to vertical
    const simBook = createSuperdocModeSim(20)
    simBook.presentationEditor.setLayoutMode('book')
    assert.equal(simBook.getState().mode, 'book')
    assert.equal(simBook.getState().virtualization.enabled, false)
    assert.equal(simBook.getState().suspendedByLayoutMode, true)

    const ctrlBook = createWordPrintController({
      getSuperdoc: () => simBook.superdoc,
      getRoot: () => dom.window.document.querySelector('.word-editor-panel'),
    })
    try {
      assert.equal(ctrlBook.prepareForPrint(), true)
      assert.equal(simBook.getState().mode, 'vertical')
      assert.equal(
        simBook.getState().virtualization.enabled,
        false,
        'prepareForPrint from book must keep virtualization disabled so all pages print',
      )

      ctrlBook.restoreAfterPrint()
      assert.equal(simBook.getState().mode, 'book')
      assert.equal(simBook.getState().virtualization.enabled, false)

      // Later zooming back from book to vertical must restore virtualization!
      simBook.presentationEditor.setLayoutMode('vertical')
      assert.equal(simBook.getState().mode, 'vertical')
      assert.equal(
        simBook.getState().virtualization.enabled,
        true,
        'returning from book to vertical after printing from book must still restore virtualization',
      )
      assert.equal(simBook.getState().virtualization.gap, 20)
    } finally {
      ctrlBook.dispose()
    }
  }

  // 6. Native beforeprint/afterprint events synchronously expand pages, inject @page rules,
  //    and restore cleanly with single lifecycle execution (no duplicate listeners).
  {
    const panel = dom.window.document.querySelector('.word-editor-panel') as HTMLElement
    panel.innerHTML = `
      <div class="superdoc-page" style="width: 793.7333px; height: 1122.5333px;"></div>
      <div class="superdoc-page" style="width: 1122.5333px; height: 793.7333px;"></div>
    `
    let mode: 'vertical' | 'horizontal' | 'book' = 'vertical'
    const virtualization: { enabled?: boolean; gap?: number } = { enabled: true, gap: 16 }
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
      getRoot: () => panel,
    })

    try {
      dom.window.dispatchEvent(new dom.window.Event('beforeprint'))
      assert.equal(virtualization.enabled, false, 'beforeprint must synchronously disable virtualization')
      assert.equal(
        dom.window.document.querySelectorAll('style[data-word-print-page-rules="true"]').length,
        1,
        'beforeprint must synchronously inject a single [data-word-print-page-rules] style element',
      )
      assert.deepEqual(modeHistory, ['horizontal', 'vertical'])

      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(virtualization.enabled, true, 'afterprint must restore virtualization')
      assert.equal(
        dom.window.document.querySelectorAll('style[data-word-print-page-rules="true"]').length,
        0,
        'afterprint must remove [data-word-print-page-rules] style element',
      )
      assert.deepEqual(modeHistory, ['horizontal', 'vertical', 'horizontal', 'vertical'])
    } finally {
      controller.dispose()
      panel.innerHTML = ''
    }
  }

  // 7. Structural wiring guards in WordEditor.tsx for idle preload, unmount cancellation,
  //    and detaching proxy print listeners once createWordPrintController takes over.
  {
    const wordEditorSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/editors/WordEditor.tsx'),
      'utf8',
    )
    assert.match(
      wordEditorSrc,
      /cancelIdlePreload\s*=\s*scheduleIdleTask\([\s\S]*?void ensureController\(\)/,
      'WordEditor must schedule idle preload of the print controller when superdocInstance is ready',
    )
    assert.match(
      wordEditorSrc,
      /const created = createWordPrintController\(\{[\s\S]*?detachProxyListeners\(\)/,
      'WordEditor must detach proxy print listeners once createWordPrintController takes over',
    )
    assert.match(
      wordEditorSrc,
      /return\s*\(\)\s*=>\s*\{[\s\S]*?cancelPendingIdlePreload\(\)[\s\S]*?detachProxyListeners\(\)/,
      'WordEditor must cancel pending idle preload and detach proxy listeners on cleanup',
    )
  }

  dom.window.close()
  console.log('word print controller lifecycle: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
