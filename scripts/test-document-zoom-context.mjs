import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { JSDOM } from 'jsdom'
import React from 'react'
import { createRoot } from 'react-dom/client'
import {
  DocumentZoom,
  useDocumentZoom,
  invokeDocumentZoomCommand,
  registerDocumentZoomOverride,
} from '../src/components/layout/modules/DocumentZoom.tsx'
import { useGlobalOfficeShortcutListener } from '../src/lib/office-shortcuts/index.ts'

const { act, createElement, memo } = React

function installDomGlobals() {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div><div id="app-2"></div></body></html>', {
    url: 'http://localhost/',
  })
  const keys = [
    'window',
    'document',
    'Element',
    'HTMLElement',
    'Node',
    'Event',
    'KeyboardEvent',
    'WheelEvent',
    'localStorage',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ]
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const overrides = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    WheelEvent: dom.window.WheelEvent,
    localStorage: dom.window.localStorage,
    requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  return {
    dom,
    cleanup() {
      for (const [key, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete globalThis[key]
      }
      dom.window.close()
    },
  }
}

describe('DocumentZoom context memoization and handler guards', () => {
  it('does not re-render consumers when the 900ms zoom hint badge hides', async (t) => {
    const env = installDomGlobals()
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const host = document.getElementById('app')
    const root = createRoot(host)
    try {
      const renderCounts = [0, 0, 0, 0]
      const observedValues = []

      const makeConsumer = (index) =>
        memo(function ZoomConsumer() {
          const ctx = useDocumentZoom()
          renderCounts[index] += 1
          if (index === 0) observedValues.push(ctx)
          return createElement('span', { 'data-consumer': String(index) }, `${ctx.percent}%`)
        })

      const Consumers = memo(function Consumers() {
        return createElement(
          'div',
          null,
          createElement(makeConsumer(0)),
          createElement(makeConsumer(1)),
          createElement(makeConsumer(2)),
          createElement(makeConsumer(3)),
        )
      })

      await act(async () => {
        root.render(createElement(DocumentZoom, null, createElement(Consumers)))
      })
      assert.deepEqual(renderCounts, [1, 1, 1, 1], 'initial mount renders each consumer once')

      // Trigger zoom in -> updates zoom and shows the 900ms hint badge.
      await act(async () => {
        assert.equal(invokeDocumentZoomCommand('zoomIn'), true)
      })
      assert.deepEqual(renderCounts, [2, 2, 2, 2], 'zoom change re-renders each consumer once')
      assert.ok(host.querySelector('[role="status"]'), 'zoom hint badge is visible immediately after zoom')
      const valueBeforeHide = observedValues[observedValues.length - 1]
      assert.equal(valueBeforeHide.percent, 110)

      // Advance past 900ms so hintVisible toggles to false.
      await act(async () => {
        t.mock.timers.tick(950)
      })
      assert.equal(host.querySelector('[role="status"]'), null, 'zoom hint badge hides after 900ms')
      assert.deepEqual(
        renderCounts,
        [2, 2, 2, 2],
        'hiding the 900ms zoom badge must not re-render useDocumentZoom consumers',
      )
      assert.equal(
        observedValues[observedValues.length - 1],
        valueBeforeHide,
        'context value identity must remain unchanged when hintVisible hides',
      )
    } finally {
      await act(async () => {
        root.unmount()
      })
      t.mock.timers.reset()
      env.cleanup()
    }
  })

  it('skips querySelector on non-zoom Ctrl shortcuts and short-circuits when overrideZoomBridge is active', async () => {
    const env = installDomGlobals()
    const host = document.getElementById('app')
    const root = createRoot(host)
    try {
      function ZoomHarness() {
        useGlobalOfficeShortcutListener(true)
        return createElement(DocumentZoom, null, createElement('div', { id: 'doc-body' }, 'content'))
      }

      await act(async () => {
        root.render(createElement(ZoomHarness))
      })

      const zoomRoot = host.querySelector('.document-zoom-root')
      assert.ok(zoomRoot, 'document-zoom-root mounted')

      let querySelectorCalls = 0
      const originalQuerySelector = zoomRoot.querySelector.bind(zoomRoot)
      zoomRoot.querySelector = (...args) => {
        querySelectorCalls += 1
        return originalQuerySelector(...args)
      }

      // Dispatch 6 non-zoom Ctrl shortcuts: must not scan DOM at all.
      for (const [key, code] of [
        ['s', 'KeyS'],
        ['c', 'KeyC'],
        ['v', 'KeyV'],
        ['z', 'KeyZ'],
        ['f', 'KeyF'],
        ['w', 'KeyW'],
      ]) {
        await act(async () => {
          window.dispatchEvent(
            new window.KeyboardEvent('keydown', { key, code, ctrlKey: true, bubbles: true, cancelable: true }),
          )
        })
      }
      assert.equal(
        querySelectorCalls,
        0,
        'non-zoom Ctrl shortcuts must not invoke root.querySelector',
      )

      // With an active override bridge, actual zoom shortcuts and Ctrl+wheel must short-circuit in O(1) without querySelector.
      const overrideCalls = []
      const disposeOverride = registerDocumentZoomOverride({
        zoomIn() { overrideCalls.push('zoomIn') },
        zoomOut() { overrideCalls.push('zoomOut') },
        zoomReset() { overrideCalls.push('zoomReset') },
      })
      try {
        await act(async () => {
          window.dispatchEvent(
            new window.KeyboardEvent('keydown', { key: '=', code: 'Equal', ctrlKey: true, bubbles: true, cancelable: true }),
          )
          zoomRoot.dispatchEvent(
            new window.WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }),
          )
        })
        assert.equal(
          querySelectorCalls,
          0,
          'active overrideZoomBridge must skip root.querySelector on zoom shortcuts and Ctrl+wheel',
        )
        assert.deepEqual(overrideCalls, ['zoomIn'], 'centralized Ctrl+= must invoke overrideZoomBridge')
        assert.equal(
          zoomRoot.getAttribute('data-document-zoom'),
          '1',
          'DocumentZoom must not change zoom when overrideZoomBridge is active',
        )
      } finally {
        disposeOverride()
      }

      // Without overrideZoomBridge, Ctrl+= routes through defaultZoomBridge and Ctrl+wheel checks DOM.
      await act(async () => {
        window.dispatchEvent(
          new window.KeyboardEvent('keydown', { key: '=', code: 'Equal', ctrlKey: true, bubbles: true, cancelable: true }),
        )
      })
      assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1.1', 'Ctrl+= zooms in when unmanaged')
      await act(async () => {
        zoomRoot.dispatchEvent(
          new window.WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }),
        )
      })
      assert.equal(querySelectorCalls, 1, 'Ctrl+wheel checks DOM when no override bridge is active')
    } finally {
      await act(async () => {
        root.unmount()
      })
      env.cleanup()
    }
  })

  it('preserves defaultZoomBridge when an older DocumentZoom instance unmounts after a newer one mounts', async () => {
    const env = installDomGlobals()
    const hostA = document.getElementById('app')
    const hostB = document.getElementById('app-2')
    const rootA = createRoot(hostA)
    const rootB = createRoot(hostB)
    try {
      await act(async () => {
        rootA.render(createElement(DocumentZoom, null, createElement('div', null, 'A')))
      })
      await act(async () => {
        rootB.render(createElement(DocumentZoom, null, createElement('div', null, 'B')))
      })

      // Overlapping unmount: unmount instance A while instance B remains mounted.
      await act(async () => {
        rootA.unmount()
      })

      // Instance B's defaultZoomBridge must still be active.
      await act(async () => {
        assert.equal(
          invokeDocumentZoomCommand('zoomIn'),
          true,
          'invokeDocumentZoomCommand must remain active for instance B after instance A unmounts',
        )
      })
      const zoomRootB = hostB.querySelector('.document-zoom-root')
      assert.equal(zoomRootB?.getAttribute('data-document-zoom'), '1.1')
    } finally {
      await act(async () => {
        rootB.unmount()
      })
      env.cleanup()
    }
  })
})
