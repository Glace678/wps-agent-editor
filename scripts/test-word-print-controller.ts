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

  dom.window.close()
  console.log('word print controller lifecycle: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
