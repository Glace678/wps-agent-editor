// Regression tests for:
// 1. src/App.tsx: lastFocusedEditable WeakRef storage and immediate clearing on disconnect/non-editable
// 2. src/lib/use-modal-dialog.ts: previouslyFocusedRef clearing on open->false and effect cleanup
// 3. src/components/agent/ProviderSettings.tsx: startListResize unmount cleanup (4 listeners, rAF, body styles)
// 4. src/components/agent/ProviderSettings.tsx: provider-list-resizer keyboard resize & ARIA semantics

import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Stub unrelated heavy modules imported by App.tsx / ProviderSettings.tsx so
// unit tests can exercise the real exported functions and components in JSDOM.
const origLoad = Module._load
Module._load = function stubbedLoad(request, parent, isMain) {
  if (
    request === '@/components/layout/AppLayout'
    || request === '@/lightweight-office'
    || request === '@/components/layout/modules/DocumentZoom'
    || request === '@/lib/use-native-close-guard'
    || request === '@/lib/file-session-persistence'
    || request === '@/lib/cache-lifecycle'
    || request === '@/lib/window-events'
    || request === '@/lightweight-office/utils/system-fonts'
    || request === '@/lightweight-office/utils/file-io'
    || request === '@/lightweight-office/utils/editor-preload'
  ) {
    return new Proxy({}, {
      get: (_target, prop) => {
        if (prop === '__esModule') return true
        return () => null
      },
    })
  }
  if (
    request === '@/lib/provider-logos'
    || request.endsWith('/lib/provider-logos')
    || request.endsWith('/lib/provider-logos.ts')
  ) {
    return {
      resolveProviderLogoAsset: () => null,
      loadProviderLogoAsset: async () => null,
    }
  }
  return origLoad.call(this, request, parent, isMain)
}

function createDomEnv(html = '<!doctype html><html><body><div id="root"></div></body></html>') {
  const dom = new JSDOM(html, { url: 'http://localhost/' })
  const { window } = dom

  // React 18 IE8 fallback guards for JSDOM
  window.HTMLElement.prototype.attachEvent = () => {}
  window.HTMLElement.prototype.detachEvent = () => {}

  if (!window.PointerEvent) {
    class PointerEventPolyfill extends window.MouseEvent {
      constructor(type, params = {}) {
        super(type, params)
        this.pointerId = params.pointerId ?? 1
        this.pointerType = params.pointerType ?? 'mouse'
        this.isPrimary = params.isPrimary ?? true
      }
    }
    Object.defineProperty(window, 'PointerEvent', {
      value: PointerEventPolyfill,
      configurable: true,
    })
  }

  const keys = [
    'window',
    'document',
    'navigator',
    'localStorage',
    'Element',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLButtonElement',
    'Node',
    'Event',
    'CustomEvent',
    'MouseEvent',
    'PointerEvent',
    'KeyboardEvent',
    'MutationObserver',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const overrides = {
    window,
    document: window.document,
    navigator: window.navigator,
    localStorage: window.localStorage,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Node: window.Node,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MouseEvent: window.MouseEvent,
    PointerEvent: window.PointerEvent,
    KeyboardEvent: window.KeyboardEvent,
    MutationObserver: window.MutationObserver,
    ResizeObserver: class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (cb) => window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id) => window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  return {
    dom,
    cleanup() {
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete globalThis[key]
      }
      dom.window.close()
    },
  }
}

async function testAppLastFocusedEditableCleanup() {
  const env = createDomEnv(
    '<!doctype html><html><body>'
      + '<div role="menubar"><button id="menu-item" role="menuitem" type="button">Edit</button></div>'
      + '<button id="plain-btn" type="button">Plain</button>'
      + '<div id="editor-host"><input id="editor-input" type="text" /></div>'
      + '</body></html>',
  )
  try {
    const { rememberFocusedEditable, restoreFocusedEditable } = await import('../src/App.tsx')
    const doc = env.dom.window.document
    const input = doc.getElementById('editor-input')
    const menuItem = doc.getElementById('menu-item')
    const plainBtn = doc.getElementById('plain-btn')
    const host = doc.getElementById('editor-host')

    // 1. Normal focus remember + restore when top menu takes focus.
    rememberFocusedEditable(input)
    menuItem.focus()
    rememberFocusedEditable(menuItem)
    const restored = restoreFocusedEditable()
    assert.equal(restored?.id, 'editor-input', 'menu focus should preserve and restore last editable element')
    assert.equal(doc.activeElement?.id, 'editor-input')

    // 2. Focusing a non-editable non-menu control clears lastFocusedEditable.
    plainBtn.focus()
    rememberFocusedEditable(plainBtn)
    assert.equal(restoreFocusedEditable(), null, 'non-editable focus should clear remembered editable')

    // 3. Disconnecting the remembered element clears lastFocusedEditable immediately.
    rememberFocusedEditable(input)
    plainBtn.focus()
    input.remove()
    assert.equal(restoreFocusedEditable(), null, 'detached editable must return null')
    // Re-attach the same element: if the reference was cleared on disconnect, restore still returns null.
    host.appendChild(input)
    assert.equal(
      restoreFocusedEditable(),
      null,
      'lastFocusedEditable must be cleared on disconnect rather than retaining the element',
    )

    // 4. Becoming non-editable also clears lastFocusedEditable immediately.
    rememberFocusedEditable(input)
    plainBtn.focus()
    input.type = 'button'
    assert.equal(restoreFocusedEditable(), null, 'non-editable input must not be restored')
    input.type = 'text'
    assert.equal(
      restoreFocusedEditable(),
      null,
      'lastFocusedEditable must be cleared when target is no longer editable',
    )

    // 5. WeakRef deref returning undefined (simulated GC) clears cleanly.
    const OriginalWeakRef = globalThis.WeakRef
    try {
      let derefValue = input
      class ControlledWeakRef {
        constructor(target) {
          this._target = target
        }
        deref() {
          return derefValue
        }
      }
      globalThis.WeakRef = ControlledWeakRef
      rememberFocusedEditable(input)
      plainBtn.focus()
      derefValue = undefined
      assert.equal(restoreFocusedEditable(), null, 'collected WeakRef must return null')
      // Even if derefValue were restored later, the cleared slot must stay null.
      derefValue = input
      assert.equal(restoreFocusedEditable(), null, 'collected WeakRef slot must be nulled')

      // 6. Safe fallback when WeakRef is unavailable.
      plainBtn.focus()
      globalThis.WeakRef = undefined
      rememberFocusedEditable(input)
      assert.equal(restoreFocusedEditable()?.id, 'editor-input', 'fallback without WeakRef still restores connected element')
      globalThis.WeakRef = OriginalWeakRef
      plainBtn.focus()
      globalThis.WeakRef = undefined
      rememberFocusedEditable(input)
      input.remove()
      assert.equal(restoreFocusedEditable(), null, 'fallback without WeakRef returns null on disconnect')
      host.appendChild(input)
      assert.equal(restoreFocusedEditable(), null, 'fallback without WeakRef still clears ref on disconnect')
    } finally {
      globalThis.WeakRef = OriginalWeakRef
    }
  } finally {
    env.cleanup()
  }
}

async function testUseModalDialogRefCleanup() {
  const env = createDomEnv(
    '<!doctype html><html><body>'
      + '<button id="trigger-a" type="button">A</button>'
      + '<button id="trigger-b" type="button">B</button>'
      + '<div id="root"></div>'
      + '</body></html>',
  )
  try {
    const { StrictMode, act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { useModalDialog } = await import('../src/lib/use-modal-dialog.ts')
    const { WordInsertTableDialog } = await import('../src/lightweight-office/components/WordInsertTableDialog.tsx')

    const doc = env.dom.window.document
    const triggerA = doc.getElementById('trigger-a')
    const triggerB = doc.getElementById('trigger-b')
    const rootEl = doc.getElementById('root')

    const focusCounts = new WeakMap()
    const origFocus = env.dom.window.HTMLElement.prototype.focus
    env.dom.window.HTMLElement.prototype.focus = function trackedFocus(opts) {
      focusCounts.set(this, (focusCounts.get(this) ?? 0) + 1)
      return origFocus.call(this, opts)
    }

    // 1. Always-mounted WordInsertTableDialog toggling open true -> false restores connected trigger
    //    and skips detached trigger without retaining it.
    const root = createRoot(rootEl)
    triggerA.focus()
    focusCounts.set(triggerA, 0)

    await act(async () => {
      root.render(createElement(WordInsertTableDialog, { open: false, onInsert: () => {}, onClose: () => {} }))
    })
    await act(async () => {
      root.render(createElement(WordInsertTableDialog, { open: true, onInsert: () => {}, onClose: () => {} }))
    })
    assert.ok(doc.querySelector('[role="dialog"]'), 'WordInsertTableDialog should open')

    await act(async () => {
      root.render(createElement(WordInsertTableDialog, { open: false, onInsert: () => {}, onClose: () => {} }))
    })
    assert.equal(doc.activeElement?.id, 'trigger-a', 'closing always-mounted dialog restores focus to triggerA')
    assert.equal(focusCounts.get(triggerA), 1)

    // Open from a temporary trigger, detach it before close, then close: must not focus detached trigger.
    const tempTrigger = doc.createElement('button')
    tempTrigger.id = 'temp-trigger'
    doc.body.appendChild(tempTrigger)
    tempTrigger.focus()
    focusCounts.set(tempTrigger, 0)

    await act(async () => {
      root.render(createElement(WordInsertTableDialog, { open: true, onInsert: () => {}, onClose: () => {} }))
    })
    tempTrigger.remove()
    await act(async () => {
      root.render(createElement(WordInsertTableDialog, { open: false, onInsert: () => {}, onClose: () => {} }))
    })
    assert.equal(focusCounts.get(tempTrigger), 0, 'detached trigger must not be focused on close')

    // 2. Rapid consecutive open toggles with an autoFocus child still capture trigger before autoFocus runs.
    function AutoFocusControlledDialog({ open }) {
      const ref = useModalDialog({ open })
      if (!open) return null
      return createElement(
        'div',
        { ref, id: 'autofocus-dialog', role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
        createElement('input', { id: 'autofocus-input', autoFocus: true }),
      )
    }

    triggerA.focus()
    await act(async () => {
      root.render(createElement(AutoFocusControlledDialog, { open: true }))
    })
    await act(async () => {
      root.render(createElement(AutoFocusControlledDialog, { open: false }))
    })
    assert.equal(doc.activeElement?.id, 'trigger-a', 'first toggle restores focus to triggerA')

    triggerB.focus()
    await act(async () => {
      root.render(createElement(AutoFocusControlledDialog, { open: true }))
    })
    await act(async () => {
      root.render(createElement(AutoFocusControlledDialog, { open: false }))
    })
    assert.equal(doc.activeElement?.id, 'trigger-b', 'second toggle restores focus to triggerB')

    // 3. StrictMode double-effect invocation still restores focus on unmount.
    triggerA.focus()
    await act(async () => {
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(AutoFocusControlledDialog, { open: true }),
        ),
      )
    })
    await act(async () => {
      root.render(null)
    })
    assert.equal(doc.activeElement?.id, 'trigger-a', 'StrictMode unmount still restores focus to triggerA')

    await act(async () => {
      root.unmount()
    })

    // 4. Source contract: previouslyFocusedRef.current is nulled on both close transition and effect cleanup.
    const modalSource = fs.readFileSync(path.join(repoRoot, 'src/lib/use-modal-dialog.ts'), 'utf8')
    const nullAssignments = modalSource.match(/previouslyFocusedRef\.current\s*=\s*null/g) ?? []
    assert.ok(
      nullAssignments.length >= 2,
      `Expected at least 2 previouslyFocusedRef.current = null assignments (close + cleanup), found ${nullAssignments.length}`,
    )
  } finally {
    env.cleanup()
  }
}

async function testProviderSettingsUnmountMidDragCleanup() {
  const env = createDomEnv('<!doctype html><html><body><div id="root"></div></body></html>')
  try {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { desktopApi } = await import('../src/platform/index.ts')
    const { ProviderSettings } = await import('../src/components/agent/ProviderSettings.tsx')

    const doc = env.dom.window.document
    const win = env.dom.window
    const rootEl = doc.getElementById('root')

    // Track active listeners on document and window.
    const docListeners = new Map()
    const winListeners = new Map()
    const trackMap = (map, type, listener, capture) => {
      const key = `${type}:${Boolean(capture)}`
      if (!map.has(key)) map.set(key, new Set())
      map.get(key).add(listener)
    }
    const untrackMap = (map, type, listener, capture) => {
      const key = `${type}:${Boolean(capture)}`
      map.get(key)?.delete(listener)
    }
    const countListeners = (map, type, capture) => map.get(`${type}:${Boolean(capture)}`)?.size ?? 0

    const origDocAdd = doc.addEventListener.bind(doc)
    const origDocRemove = doc.removeEventListener.bind(doc)
    doc.addEventListener = (type, listener, options) => {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      trackMap(docListeners, type, listener, capture)
      return origDocAdd(type, listener, options)
    }
    doc.removeEventListener = (type, listener, options) => {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      untrackMap(docListeners, type, listener, capture)
      return origDocRemove(type, listener, options)
    }

    const origWinAdd = win.addEventListener.bind(win)
    const origWinRemove = win.removeEventListener.bind(win)
    win.addEventListener = (type, listener, options) => {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      trackMap(winListeners, type, listener, capture)
      return origWinAdd(type, listener, options)
    }
    win.removeEventListener = (type, listener, options) => {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      untrackMap(winListeners, type, listener, capture)
      return origWinRemove(type, listener, options)
    }

    // Track pending requestAnimationFrame callbacks.
    let nextRafId = 1
    const pendingRafs = new Map()
    const canceledRafIds = []
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextRafId++
      pendingRafs.set(id, cb)
      return id
    }
    globalThis.cancelAnimationFrame = (id) => {
      if (pendingRafs.delete(id)) {
        canceledRafIds.push(id)
      }
    }

    // Mock desktopApi.providers
    const origList = desktopApi.providers.list
    const origAuthGetAll = desktopApi.providers.auth.getAll
    desktopApi.providers.list = async () => ([
      {
        id: 'deepseek',
        name: 'DeepSeek',
        sortName: 'deepseek',
        api: 'https://api.deepseek.com',
        npm: '@ai-sdk/openai-compatible',
        protocol: 'openai',
        doc: 'https://api-docs.deepseek.com',
        defaultModel: 'deepseek-chat',
        env: ['DEEPSEEK_API_KEY'],
        models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      },
    ])
    desktopApi.providers.auth.getAll = async () => ({})

    const consoleErrors = []
    const origConsoleError = console.error
    console.error = (...args) => {
      consoleErrors.push(args.map(String).join(' '))
    }

    try {
      const root = createRoot(rootEl)
      let isOpen = true
      const renderModal = async () => {
        await act(async () => {
          root.render(isOpen ? createElement(ProviderSettings, { onClose: () => { isOpen = false } }) : null)
          await Promise.resolve()
          await Promise.resolve()
        })
      }

      doc.body.style.cursor = 'default'
      doc.body.style.userSelect = 'auto'

      await renderModal()
      const resizer = doc.querySelector('[data-testid="provider-list-resizer"]')
      assert.ok(resizer, 'provider-list-resizer must be rendered')

      // 1. Start drag, move pointer (schedules rAF), then press Escape and unmount mid-drag.
      await act(async () => {
        resizer.dispatchEvent(new win.PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          isPrimary: true,
          pointerId: 7,
          clientX: 240,
        }))
      })

      assert.equal(resizer.getAttribute('data-resizing'), 'true')
      assert.equal(doc.body.style.cursor, 'col-resize')
      assert.equal(doc.body.style.userSelect, 'none')
      assert.equal(countListeners(docListeners, 'pointermove', true), 1)
      assert.equal(countListeners(docListeners, 'pointerup', true), 1)
      assert.equal(countListeners(docListeners, 'pointercancel', true), 1)
      assert.equal(countListeners(winListeners, 'blur', false), 1)

      doc.dispatchEvent(new win.PointerEvent('pointermove', {
        bubbles: true,
        pointerId: 7,
        clientX: 300,
      }))
      assert.equal(pendingRafs.size, 1, 'pointermove should schedule a requestAnimationFrame')

      // Press Escape to trigger onClose, then unmount the dialog while drag is still active.
      doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      assert.equal(isOpen, false, 'Escape should invoke onClose during drag')
      await renderModal()

      assert.equal(countListeners(docListeners, 'pointermove', true), 0, 'unmount must remove pointermove listener')
      assert.equal(countListeners(docListeners, 'pointerup', true), 0, 'unmount must remove pointerup listener')
      assert.equal(countListeners(docListeners, 'pointercancel', true), 0, 'unmount must remove pointercancel listener')
      assert.equal(countListeners(winListeners, 'blur', false), 0, 'unmount must remove window blur listener')
      assert.equal(pendingRafs.size, 0, 'unmount must cancel pending requestAnimationFrame')
      assert.equal(canceledRafIds.length, 1, 'cancelAnimationFrame must be invoked for pending rAF')
      assert.equal(doc.body.style.cursor, 'default', 'unmount must restore document.body.style.cursor')
      assert.equal(doc.body.style.userSelect, 'auto', 'unmount must restore document.body.style.userSelect')
      assert.equal(resizer.hasAttribute('data-resizing'), false, 'unmount must remove data-resizing attribute')
      assert.equal(consoleErrors.length, 0, `unexpected console.error during unmount mid-drag: ${consoleErrors.join('\n')}`)

      // 2. Re-mount and verify overlapping drag start cleans up the first drag before capturing body styles,
      //    and normal pointerup completes cleanly.
      isOpen = true
      await renderModal()
      const resizer2 = doc.querySelector('[data-testid="provider-list-resizer"]')
      assert.ok(resizer2)

      await act(async () => {
        resizer2.dispatchEvent(new win.PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          isPrimary: true,
          pointerId: 11,
          clientX: 240,
        }))
        resizer2.dispatchEvent(new win.PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          isPrimary: true,
          pointerId: 12,
          clientX: 250,
        }))
      })
      assert.equal(countListeners(docListeners, 'pointermove', true), 1, 'overlapping drag must not stack pointermove listeners')
      assert.equal(countListeners(winListeners, 'blur', false), 1, 'overlapping drag must not stack blur listeners')

      await act(async () => {
        doc.dispatchEvent(new win.PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 12,
          clientX: 310,
        }))
        doc.dispatchEvent(new win.PointerEvent('pointerup', {
          bubbles: true,
          pointerId: 12,
          clientX: 310,
        }))
      })
      assert.equal(countListeners(docListeners, 'pointermove', true), 0)
      assert.equal(countListeners(docListeners, 'pointerup', true), 0)
      assert.equal(countListeners(docListeners, 'pointercancel', true), 0)
      assert.equal(countListeners(winListeners, 'blur', false), 0)
      assert.equal(doc.body.style.cursor, 'default', 'overlapping drag must restore original cursor, not col-resize')
      assert.equal(doc.body.style.userSelect, 'auto', 'overlapping drag must restore original userSelect, not none')

      await act(async () => {
        root.unmount()
      })
    } finally {
      console.error = origConsoleError
      desktopApi.providers.list = origList
      desktopApi.providers.auth.getAll = origAuthGetAll
    }
  } finally {
    env.cleanup()
  }
}

async function testProviderSettingsResizerKeyboardAndAria() {
  const env = createDomEnv('<!doctype html><html><body><div id="root"></div></body></html>')
  try {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { desktopApi } = await import('../src/platform/index.ts')
    const { ProviderSettings } = await import('../src/components/agent/ProviderSettings.tsx')

    const doc = env.dom.window.document
    const win = env.dom.window
    const rootEl = doc.getElementById('root')

    let nextRafId = 1
    const pendingRafs = new Map()
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextRafId++
      pendingRafs.set(id, cb)
      return id
    }
    globalThis.cancelAnimationFrame = (id) => {
      pendingRafs.delete(id)
    }

    const origList = desktopApi.providers.list
    const origAuthGetAll = desktopApi.providers.auth.getAll
    desktopApi.providers.list = async () => ([
      {
        id: 'deepseek',
        name: 'DeepSeek',
        sortName: 'deepseek',
        api: 'https://api.deepseek.com',
        npm: '@ai-sdk/openai-compatible',
        protocol: 'openai',
        doc: 'https://api-docs.deepseek.com',
        defaultModel: 'deepseek-chat',
        env: ['DEEPSEEK_API_KEY'],
        models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      },
    ])
    desktopApi.providers.auth.getAll = async () => ({})

    try {
      const root = createRoot(rootEl)
      let closeCount = 0
      await act(async () => {
        root.render(createElement(ProviderSettings, { onClose: () => { closeCount += 1 } }))
        await Promise.resolve()
        await Promise.resolve()
      })

      const resizer = doc.querySelector('[data-testid="provider-list-resizer"]')
      const listPanel = doc.querySelector('[data-testid="provider-list"]')
      assert.ok(resizer, 'provider-list-resizer must be rendered')
      assert.ok(listPanel, 'provider-list must be rendered')

      // Initial ARIA attributes and width
      assert.equal(resizer.getAttribute('role'), 'separator')
      assert.equal(resizer.getAttribute('aria-orientation'), 'vertical')
      assert.ok((resizer.getAttribute('aria-label') ?? '').trim().length > 0, 'aria-label must be non-empty')
      assert.equal(resizer.getAttribute('aria-valuemin'), '168')
      assert.equal(resizer.getAttribute('aria-valuemax'), '336')
      assert.equal(resizer.getAttribute('aria-valuenow'), '224')
      assert.equal(listPanel.style.width, '224px')

      const dispatchKey = async (key, init = {}) => {
        let ev
        await act(async () => {
          ev = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
          resizer.dispatchEvent(ev)
        })
        return ev
      }

      // ArrowRight: 224 -> 240
      let ev = await dispatchKey('ArrowRight')
      assert.equal(ev.defaultPrevented, true, 'ArrowRight must be prevented')
      assert.equal(resizer.getAttribute('aria-valuenow'), '240')
      assert.equal(listPanel.style.width, '240px')

      // Shift+ArrowRight: 240 -> 288
      ev = await dispatchKey('ArrowRight', { shiftKey: true })
      assert.equal(ev.defaultPrevented, true, 'Shift+ArrowRight must be prevented')
      assert.equal(resizer.getAttribute('aria-valuenow'), '288')
      assert.equal(listPanel.style.width, '288px')

      // ArrowLeft: 288 -> 272
      ev = await dispatchKey('ArrowLeft')
      assert.equal(ev.defaultPrevented, true, 'ArrowLeft must be prevented')
      assert.equal(resizer.getAttribute('aria-valuenow'), '272')
      assert.equal(listPanel.style.width, '272px')

      // End: -> 336, and ArrowRight at max clamps at 336
      ev = await dispatchKey('End')
      assert.equal(ev.defaultPrevented, true, 'End must be prevented')
      assert.equal(resizer.getAttribute('aria-valuenow'), '336')
      assert.equal(listPanel.style.width, '336px')

      await dispatchKey('ArrowRight')
      assert.equal(resizer.getAttribute('aria-valuenow'), '336')
      assert.equal(listPanel.style.width, '336px')

      // Home: -> 168, and ArrowLeft at min clamps at 168
      ev = await dispatchKey('Home')
      assert.equal(ev.defaultPrevented, true, 'Home must be prevented')
      assert.equal(resizer.getAttribute('aria-valuenow'), '168')
      assert.equal(listPanel.style.width, '168px')

      await dispatchKey('ArrowLeft')
      assert.equal(resizer.getAttribute('aria-valuenow'), '168')
      assert.equal(listPanel.style.width, '168px')

      // Modifier combinations must be ignored and not prevented
      for (const mod of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
        ev = await dispatchKey('ArrowRight', mod)
        assert.equal(ev.defaultPrevented, false, `ArrowRight with ${JSON.stringify(mod)} must not be prevented`)
        assert.equal(resizer.getAttribute('aria-valuenow'), '168')
      }

      // Keyboard resize -> subsequent pointer drag starts from updated width (168 + 32 = 200)
      await act(async () => {
        resizer.dispatchEvent(new win.PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          isPrimary: true,
          pointerId: 21,
          clientX: 200,
        }))
        doc.dispatchEvent(new win.PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 21,
          clientX: 232,
        }))
        doc.dispatchEvent(new win.PointerEvent('pointerup', {
          bubbles: true,
          pointerId: 21,
          clientX: 232,
        }))
      })
      assert.equal(resizer.getAttribute('aria-valuenow'), '200')
      assert.equal(listPanel.style.width, '200px')

      // Mid-drag keyboard resize cleans up active drag and syncs DOM even if returning to prior React state (200)
      doc.body.style.cursor = 'default'
      doc.body.style.userSelect = 'auto'
      await act(async () => {
        resizer.dispatchEvent(new win.PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          isPrimary: true,
          pointerId: 22,
          clientX: 200,
        }))
        doc.dispatchEvent(new win.PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 22,
          clientX: 216,
        }))
      })
      assert.equal(resizer.getAttribute('data-resizing'), 'true')
      await dispatchKey('ArrowLeft')
      assert.equal(resizer.hasAttribute('data-resizing'), false, 'keyboard resize mid-drag must clear data-resizing')
      assert.equal(doc.body.style.cursor, 'default', 'keyboard resize mid-drag must restore body cursor')
      assert.equal(doc.body.style.userSelect, 'auto', 'keyboard resize mid-drag must restore body userSelect')
      assert.equal(resizer.getAttribute('aria-valuenow'), '200')
      assert.equal(listPanel.style.width, '200px')

      // Tab and Escape are not intercepted by resizer onKeyDown
      ev = await dispatchKey('Tab')
      assert.equal(ev.defaultPrevented, false, 'Tab must not be prevented by resizer')
      assert.equal(closeCount, 0)

      ev = await dispatchKey('Escape')
      assert.equal(closeCount, 1, 'Escape must still propagate and close ProviderSettings')

      await act(async () => {
        root.unmount()
      })
    } finally {
      desktopApi.providers.list = origList
      desktopApi.providers.auth.getAll = origAuthGetAll
    }
  } finally {
    env.cleanup()
  }
}

async function main() {
  await testAppLastFocusedEditableCleanup()
  await testUseModalDialogRefCleanup()
  await testProviderSettingsUnmountMidDragCleanup()
  await testProviderSettingsResizerKeyboardAndAria()
  console.log('PASS focus refs and ProviderSettings resize cleanup regressions')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
