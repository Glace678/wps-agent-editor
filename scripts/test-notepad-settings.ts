import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { readBooleanSetting, readNumberSetting } from '../src/lightweight-office/editors/text-editor/settings'
import { useNotepadPreferences } from '../src/lightweight-office/editors/use-notepad-preferences'
import { MAX_FONT_SIZE, MIN_FONT_SIZE, useNotepadFonts } from '../src/lightweight-office/editors/use-notepad-fonts'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
const { window: jsdomWindow } = dom
Object.defineProperty(globalThis, 'window', { value: jsdomWindow, configurable: true, writable: true })
Object.defineProperty(globalThis, 'document', { value: jsdomWindow.document, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: jsdomWindow.HTMLElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true })

async function main() {
  const { createRoot } = await import('react-dom/client')
  let passed = 0

  function test(name: string, fn: () => void) {
    jsdomWindow.localStorage.clear()
    try {
      fn()
      console.log(`PASS  ${name}`)
      passed += 1
    } catch (err) {
      console.error(`FAIL  ${name}`)
      console.error(err)
      process.exitCode = 1
    }
  }

  async function testAsync(name: string, fn: () => Promise<void>) {
    jsdomWindow.localStorage.clear()
    try {
      await fn()
      console.log(`PASS  ${name}`)
      passed += 1
    } catch (err) {
      console.error(`FAIL  ${name}`)
      console.error(err)
      process.exitCode = 1
    }
  }

  test('readBooleanSetting strictly accepts only "true" and "false", falling back on null or corrupt values', () => {
    const key = 'notepad-word-wrap'

    // null (key missing)
    assert.equal(readBooleanSetting(key, true), true)
    assert.equal(readBooleanSetting(key, false), false)

    // valid literal booleans
    jsdomWindow.localStorage.setItem(key, 'true')
    assert.equal(readBooleanSetting(key, false), true)
    assert.equal(readBooleanSetting(key, true), true)

    jsdomWindow.localStorage.setItem(key, 'false')
    assert.equal(readBooleanSetting(key, true), false)
    assert.equal(readBooleanSetting(key, false), false)

    // corrupt / non-strict values must fall back to fallback
    for (const corrupt of ['', '1', '0', 'corrupt', 'TRUE', 'FALSE', ' true ']) {
      jsdomWindow.localStorage.setItem(key, corrupt)
      assert.equal(readBooleanSetting(key, true), true, `corrupt value ${JSON.stringify(corrupt)} should fall back to true`)
      assert.equal(readBooleanSetting(key, false), false, `corrupt value ${JSON.stringify(corrupt)} should fall back to false`)
    }
  })

  test('readNumberSetting parses positive finite numbers, clamps optional bounds, and falls back on invalid values', () => {
    const key = 'notepad-font-size'
    const bounds = { min: MIN_FONT_SIZE, max: MAX_FONT_SIZE }

    // Clamping with [8, 72]
    jsdomWindow.localStorage.setItem(key, '0.001')
    assert.equal(readNumberSetting(key, 11, bounds), 8)

    jsdomWindow.localStorage.setItem(key, '99999')
    assert.equal(readNumberSetting(key, 11, bounds), 72)

    jsdomWindow.localStorage.setItem(key, '16')
    assert.equal(readNumberSetting(key, 11, bounds), 16)

    jsdomWindow.localStorage.setItem(key, '8')
    assert.equal(readNumberSetting(key, 11, bounds), 8)

    jsdomWindow.localStorage.setItem(key, '72')
    assert.equal(readNumberSetting(key, 11, bounds), 72)

    // Invalid / non-positive values return fallback
    jsdomWindow.localStorage.removeItem(key)
    assert.equal(readNumberSetting(key, 11, bounds), 11)

    for (const invalid of ['NaN', '', '   ', '0', '-5', 'Infinity', '-Infinity', 'abc']) {
      jsdomWindow.localStorage.setItem(key, invalid)
      assert.equal(readNumberSetting(key, 11, bounds), 11, `invalid value ${JSON.stringify(invalid)} should return fallback`)
    }

    // Without bounds, preserves raw positive finite value
    jsdomWindow.localStorage.setItem(key, '0.001')
    assert.equal(readNumberSetting(key, 11), 0.001)
    jsdomWindow.localStorage.setItem(key, '99999')
    assert.equal(readNumberSetting(key, 11), 99999)

    // Single-sided bounds
    jsdomWindow.localStorage.setItem(key, '4')
    assert.equal(readNumberSetting(key, 11, { min: 8 }), 8)
    jsdomWindow.localStorage.setItem(key, '100')
    assert.equal(readNumberSetting(key, 11, { max: 72 }), 72)
  })

  test('readBooleanSetting and readNumberSetting return fallback when localStorage throws', () => {
    const originalStorage = Object.getOwnPropertyDescriptor(jsdomWindow, 'localStorage')
    Object.defineProperty(jsdomWindow, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('storage blocked')
      },
    })
    try {
      assert.equal(readBooleanSetting('notepad-word-wrap', true), true)
      assert.equal(readBooleanSetting('notepad-word-wrap', false), false)
      assert.equal(readNumberSetting('notepad-font-size', 11, { min: 8, max: 72 }), 11)
    } finally {
      if (originalStorage) {
        Object.defineProperty(jsdomWindow, 'localStorage', originalStorage)
      }
    }
  })

  await testAsync('useNotepadPreferences does not blindly write localStorage on mount and persists only on explicit toggle', async () => {
    jsdomWindow.localStorage.setItem('notepad-word-wrap', 'corrupt')
    jsdomWindow.localStorage.setItem('notepad-status-bar', '')
    jsdomWindow.localStorage.setItem('notepad-spell-check', 'false')

    const originalSetItem = jsdomWindow.Storage.prototype.setItem
    const writes: Array<[string, string]> = []
    jsdomWindow.Storage.prototype.setItem = function (k: string, v: string) {
      writes.push([k, v])
      return originalSetItem.call(this, k, v)
    }

    const container = jsdomWindow.document.createElement('div')
    jsdomWindow.document.body.appendChild(container)
    const root = createRoot(container)
    const state: { latest: ReturnType<typeof useNotepadPreferences> | null } = { latest: null }

    function Harness() {
      state.latest = useNotepadPreferences()
      return null
    }

    try {
      await act(async () => {
        root.render(React.createElement(Harness))
      })

      assert.ok(state.latest !== null, 'hook should render')
      assert.equal(state.latest.settings.wordWrap, true, 'corrupt word-wrap should fall back to true')
      assert.equal(state.latest.statusBar, true, 'empty status-bar should fall back to true')
      assert.equal(state.latest.settings.spellCheck, false, 'valid false should be respected')
      assert.deepEqual(writes, [], 'mounting must not blindly write back to localStorage')
      assert.equal(jsdomWindow.localStorage.getItem('notepad-word-wrap'), 'corrupt', 'corrupt value must remain untouched on mount')
      assert.equal(jsdomWindow.localStorage.getItem('notepad-status-bar'), '', 'empty value must remain untouched on mount')

      await act(async () => {
        state.latest!.settings.onWordWrapChange()
      })
      assert.equal(state.latest!.settings.wordWrap, false)
      assert.equal(jsdomWindow.localStorage.getItem('notepad-word-wrap'), 'false')
      assert.deepEqual(writes, [['notepad-word-wrap', 'false']])

      await act(async () => {
        state.latest!.toggleStatusBar()
      })
      assert.equal(state.latest!.statusBar, false)
      assert.equal(jsdomWindow.localStorage.getItem('notepad-status-bar'), 'false')
      assert.deepEqual(writes, [
        ['notepad-word-wrap', 'false'],
        ['notepad-status-bar', 'false'],
      ])
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
      jsdomWindow.Storage.prototype.setItem = originalSetItem
    }
  })

  await testAsync('useNotepadFonts clamps cold-start notepad-font-size to [MIN_FONT_SIZE, MAX_FONT_SIZE] and validates writes with the same bounds', async () => {
    assert.equal(MIN_FONT_SIZE, 8)
    assert.equal(MAX_FONT_SIZE, 72)

    async function mountWithStoredFontSize(raw: string | null) {
      jsdomWindow.localStorage.clear()
      if (raw !== null) {
        jsdomWindow.localStorage.setItem('notepad-font-size', raw)
      }
      const container = jsdomWindow.document.createElement('div')
      jsdomWindow.document.body.appendChild(container)
      const root = createRoot(container)
      let latest: ReturnType<typeof useNotepadFonts> | null = null

      function Harness() {
        latest = useNotepadFonts('en')
        return null
      }

      await act(async () => {
        root.render(React.createElement(Harness))
      })

      return {
        get current() {
          return latest!
        },
        async unmount() {
          await act(async () => {
            root.unmount()
          })
          container.remove()
        },
      }
    }

    const low = await mountWithStoredFontSize('0.001')
    try {
      assert.equal(low.current.fontSize, 8)
      assert.equal(low.current.fontSizeInput, '8')
    } finally {
      await low.unmount()
    }

    const high = await mountWithStoredFontSize('99999')
    try {
      assert.equal(high.current.fontSize, 72)
      assert.equal(high.current.fontSizeInput, '72')
    } finally {
      await high.unmount()
    }

    const invalid = await mountWithStoredFontSize('NaN')
    try {
      assert.equal(invalid.current.fontSize, 11)
      assert.equal(invalid.current.fontSizeInput, '11')

      // Out-of-bounds writes must be rejected
      await act(async () => {
        invalid.current.onFontSizeChange('7')
      })
      assert.equal(invalid.current.fontSize, 11)
      assert.equal(jsdomWindow.localStorage.getItem('notepad-font-size'), 'NaN')

      await act(async () => {
        invalid.current.onFontSizeChange('73')
      })
      assert.equal(invalid.current.fontSize, 11)

      // In-bounds write persists
      await act(async () => {
        invalid.current.onFontSizeChange('16')
      })
      assert.equal(invalid.current.fontSize, 16)
      assert.equal(jsdomWindow.localStorage.getItem('notepad-font-size'), '16')
    } finally {
      await invalid.unmount()
    }
  })

  if (process.exitCode) {
    process.exit(1)
  }
  console.log(`\nPASSED ${passed} notepad settings unit tests.`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
