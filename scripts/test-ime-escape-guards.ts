// Component regression tests for global Escape IME guards in:
// 1. RecentFileContextMenu (document capture Escape listener)
// 2. PdfViewer (window Escape listener for clearing locateHighlight)
//
// Verifies that Escape during IME composition (isComposing: true, keyCode: 229,
// and Safari/WKWebView post-compositionend grace window) is ignored, while a
// normal non-IME Escape still closes the menu / clears the locate highlight.

import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type {
  PdfMutationResult,
  PdfOpenResult,
  PdfWorkerRequest,
} from '../src/lightweight-office/pdf/mupdf-protocol'

class MockPdfWorker extends EventTarget {
  readonly requests: PdfWorkerRequest[] = []

  private mutationResult(): PdfMutationResult {
    return {
      annotations: [],
      canUndo: false,
      canRedo: false,
      dirty: false,
    }
  }

  postMessage(request: PdfWorkerRequest): void {
    const req = structuredClone(request)
    this.requests.push(req)
    queueMicrotask(() => {
      let result: unknown
      switch (req.type) {
        case 'open': {
          const opened: PdfOpenResult = {
            ...this.mutationResult(),
            encrypted: false,
            hasSignatures: false,
            canAnnotate: true,
            canEdit: true,
            canAssemble: true,
            canPrint: true,
            canCopy: true,
            needsPassword: false,
            pages: [{ index: 0, width: 300, height: 400 }],
          }
          result = opened
          break
        }
        case 'render': {
          const w = Math.max(1, Math.round(req.targetWidth))
          const h = Math.max(1, Math.round(w * 4 / 3))
          result = {
            pageIndex: req.pageIndex,
            width: w,
            height: h,
            rgba: new ArrayBuffer(w * h * 4),
          }
          break
        }
        case 'loadTextLayer':
          result = { pageIndex: req.pageIndex, lines: [], paragraphs: [], images: [] }
          break
        case 'loadOutline':
        case 'loadPageLinks':
          result = []
          break
        default:
          result = this.mutationResult()
      }
      this.dispatchEvent(new MessageEvent('message', {
        data: { requestId: req.requestId, documentId: req.documentId, ok: true, result },
      }))
    })
  }

  terminate(): void {}
}

async function flushUi(act: (fn: () => Promise<void> | void) => Promise<void>, ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }
}

async function withDom(fn: (dom: InstanceType<typeof JSDOM>) => Promise<void>): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })
  dom.window.HTMLElement.prototype.scrollTo = () => {}

  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  class NoopIntersectionObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }),
  })
  const origCreateObjectURL = URL.createObjectURL
  const origRevokeObjectURL = URL.revokeObjectURL
  URL.createObjectURL = () => 'blob:http://localhost/mock-pdf-page'
  URL.revokeObjectURL = () => {}

  const env: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Text: dom.window.Text,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    FocusEvent: dom.window.FocusEvent,
    ResizeObserver: NoopResizeObserver,
    IntersectionObserver: NoopIntersectionObserver,
    Worker: MockPdfWorker,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  try {
    await fn(dom)
  } finally {
    URL.createObjectURL = origCreateObjectURL
    URL.revokeObjectURL = origRevokeObjectURL
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
}

async function testRecentFileContextMenuImeEscape(): Promise<void> {
  await withDom(async (dom) => {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { RecentFileContextMenu } = await import('../src/components/file-manager/RecentFileContextMenu')
    const { __resetImeCompositionStateForTests, ensureImeCompositionTracking } = await import('../src/lib/ime')

    const doc = dom.window.document
    ensureImeCompositionTracking(doc)
    __resetImeCompositionStateForTests(doc)

    const host = doc.getElementById('root')!
    const root = createRoot(host)
    let closeCalls = 0

    try {
      await act(async () => {
        root.render(createElement(RecentFileContextMenu, {
          x: 40,
          y: 40,
          onAction: () => {},
          onClose: () => { closeCalls += 1 },
        }))
      })
      assert.ok(doc.querySelector('[data-testid="recent-file-context-menu"]'), 'context menu should render')

      // 1. Escape with isComposing: true must NOT close menu
      await act(async () => {
        doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }))
      })
      assert.equal(closeCalls, 0, 'IME isComposing Escape must not close RecentFileContextMenu')

      // 2. Escape with keyCode === 229 must NOT close menu
      await act(async () => {
        const ev = new dom.window.KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: false,
          bubbles: true,
          cancelable: true,
        })
        Object.defineProperty(ev, 'keyCode', { value: 229 })
        doc.dispatchEvent(ev)
      })
      assert.equal(closeCalls, 0, 'keyCode 229 Escape must not close RecentFileContextMenu')

      // 3. Escape within 50ms post-compositionend grace window must NOT close menu
      const endAt = 1_700_000_000_000
      const origDateNow = Date.now
      try {
        Date.now = () => endAt
        await act(async () => {
          doc.body.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
          doc.body.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }))
        })
        Date.now = () => endAt + 20
        await act(async () => {
          doc.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
            key: 'Escape',
            isComposing: false,
            bubbles: true,
            cancelable: true,
          }))
        })
        assert.equal(closeCalls, 0, 'grace-window Escape must not close RecentFileContextMenu')
      } finally {
        Date.now = origDateNow
        __resetImeCompositionStateForTests(doc)
      }

      // 4. Normal non-IME Escape DOES close menu
      await act(async () => {
        doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: false,
          bubbles: true,
          cancelable: true,
        }))
      })
      assert.equal(closeCalls, 1, 'normal Escape must close RecentFileContextMenu')
    } finally {
      await act(async () => {
        root.unmount()
      })
    }
  })
}

async function testPdfViewerLocateHighlightImeEscape(): Promise<void> {
  await withDom(async (dom) => {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { desktopApi } = await import('../src/platform/desktop')
    const { configureTauriBindings } = await import('../src/platform/transport')
    const { documentBridge } = await import('../src/lightweight-office/agent/document-bridge')
    const { __resetImeCompositionStateForTests, ensureImeCompositionTracking } = await import('../src/lib/ime')
    const { PdfViewer } = await import('../src/lightweight-office/editors/PdfViewer')

    const doc = dom.window.document
    ensureImeCompositionTracking(doc)
    __resetImeCompositionStateForTests(doc)

    const pdfBytes = new TextEncoder().encode('%PDF-1.7\nminimal mock')
    configureTauriBindings({
      invoke: async <T,>(command: string): Promise<T> => {
        if (command === 'documents_read_file') return pdfBytes as T
        if (command === 'files_stat') {
          return {
            exists: true,
            size: pdfBytes.byteLength,
            modifiedAt: 1_700_000_000_000,
            createdAt: 1_700_000_000_000,
            extension: 'pdf',
          } as T
        }
        if (command === 'documents_list_fonts') return [] as T
        return null as T
      },
    })
    desktopApi.files.registerGrant({ path: '/mock/locate-ime.pdf', grantId: 'mock-locate-ime-grant' })

    const host = doc.getElementById('root')!
    const root = createRoot(host)
    let ready = false

    try {
      await act(async () => {
        root.render(createElement(PdfViewer, {
          filePath: '/mock/locate-ime.pdf',
          onReady: () => { ready = true },
          onDirty: () => {},
          onSaveSuccess: () => {},
          onRegisterSave: () => {},
        }))
      })
      await flushUi(act, 10)
      assert.equal(ready, true, 'PdfViewer should open the mock PDF')

      // Trigger locateHighlight via documentBridge.locateDetailed with bbox
      await act(async () => {
        const result = await documentBridge.locateDetailed({
          filePath: '/mock/locate-ime.pdf',
          position: { page: 1 },
          bbox: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
        })
        assert.equal(result.ok, true, 'locateDetailed should succeed for page 1 bbox')
      })
      await flushUi(act, 4)
      assert.ok(
        host.querySelector('[data-testid="pdf-locate-highlight-0"]'),
        'locateHighlight overlay should be rendered',
      )

      // 1. Escape with isComposing: true must NOT clear locateHighlight
      await act(async () => {
        dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }))
      })
      assert.ok(
        host.querySelector('[data-testid="pdf-locate-highlight-0"]'),
        'IME isComposing Escape must not clear PdfViewer locateHighlight',
      )

      // 2. Escape with keyCode === 229 must NOT clear locateHighlight
      await act(async () => {
        const ev = new dom.window.KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: false,
          bubbles: true,
          cancelable: true,
        })
        Object.defineProperty(ev, 'keyCode', { value: 229 })
        dom.window.dispatchEvent(ev)
      })
      assert.ok(
        host.querySelector('[data-testid="pdf-locate-highlight-0"]'),
        'keyCode 229 Escape must not clear PdfViewer locateHighlight',
      )

      // 3. Normal non-IME Escape DOES clear locateHighlight
      await act(async () => {
        dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: false,
          bubbles: true,
          cancelable: true,
        }))
      })
      assert.equal(
        host.querySelector('[data-testid="pdf-locate-highlight-0"]'),
        null,
        'normal Escape must clear PdfViewer locateHighlight',
      )
    } finally {
      await act(async () => {
        root.unmount()
      })
    }
  })
}

async function main(): Promise<void> {
  await testRecentFileContextMenuImeEscape()
  await testPdfViewerLocateHighlightImeEscape()
  console.log('All global Escape IME guard component tests passed.')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
