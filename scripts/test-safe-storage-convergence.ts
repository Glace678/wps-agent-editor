import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

const require = createRequire(import.meta.url)

const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string, options?: { url?: string }) => {
    window: Record<string, unknown> & {
      document: {
        getElementById(id: string): unknown
        documentElement: { classList: { contains(c: string): boolean }; lang: string; dir: string }
        body: { dir: string } | null
      }
      navigator: unknown
      addEventListener(type: string, listener: (event: unknown) => void): void
      removeEventListener(type: string, listener: (event: unknown) => void): void
      dispatchEvent(event: unknown): boolean
      close(): void
    }
  }
}

interface StorageLike {
  length: number
  clear(): void
  getItem(key: string): string | null
  key(index: number): string | null
  removeItem(key: string): void
  setItem(key: string, value: string): void
}

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear() {
      map.clear()
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null
    },
    removeItem(key: string) {
      map.delete(key)
    },
    setItem(key: string, value: string) {
      map.set(key, String(value))
    },
  }
}

function createThrowingStorage(message: string): StorageLike {
  const fail = (): never => {
    throw new Error(message)
  }
  return {
    get length() {
      return fail()
    },
    clear: fail,
    getItem: fail,
    key: fail,
    removeItem: fail,
    setItem: fail,
  }
}

async function main() {
  const safeStoragePath = '../src/lib/safe-storage'
  const settingsPath = '../src/lightweight-office/editors/text-editor/settings'
  const themePath = '../src/lib/theme'
  const i18nRuntimePath = '../src/lib/i18n/runtime'
  const panelStorePath = '../src/stores/panel.store'
  const debugStorePath = '../src/stores/debug.store'
  const notepadPrefsPath = '../src/lightweight-office/editors/use-notepad-preferences'
  const notepadFontsPath = '../src/lightweight-office/editors/use-notepad-fonts'
  const platformPath = '../src/platform/index'

  // 1. Node-only globalThis.localStorage fallback (no window defined)
  const nodeStorage = createMemoryStorage()
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  delete (globalThis as Record<string, unknown>).window
  Object.defineProperty(globalThis, 'localStorage', { value: nodeStorage, configurable: true, writable: true })

  const { safeStorage } = (await import(safeStoragePath)) as {
    safeStorage: {
      get(key: string): string | null
      set(key: string, value: string): void
      remove(key: string): void
    }
  }

  safeStorage.set('node-only-key', 'node-val')
  assert.equal(safeStorage.get('node-only-key'), 'node-val', 'safeStorage should read/write globalThis.localStorage when window is absent')
  safeStorage.remove('node-only-key')
  assert.equal(safeStorage.get('node-only-key'), null, 'safeStorage.remove should clear globalThis.localStorage when window is absent')

  // 2. Set up JSDOM with throwing localStorage (simulating private mode / quota exceeded)
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const throwingStorage = createThrowingStorage('QuotaExceededError: storage disabled')
  Object.defineProperty(dom.window, 'localStorage', { value: throwingStorage, configurable: true, writable: true })
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      media: '',
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false
      },
    }),
  })

  const globalsToInstall: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    Node: dom.window.Node,
    localStorage: throwingStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const savedGlobals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(globalsToInstall)) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }

  const { configureTauriBindings } = (await import(platformPath)) as {
    configureTauriBindings: (bindings: { invoke: (cmd: string) => Promise<unknown> } | undefined) => void
  }
  configureTauriBindings({
    invoke: async (cmd: string) => {
      if (cmd === 'documents_list_fonts') return []
      return null
    },
  })

  try {
    // 2a. safeStorage directly under throwing storage & throwing getter
    assert.equal(safeStorage.get('any'), null)
    assert.doesNotThrow(() => safeStorage.set('any', 'v'))
    assert.doesNotThrow(() => safeStorage.remove('any'))

    Object.defineProperty(dom.window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError: sandboxed origin')
      },
    })
    assert.equal(safeStorage.get('any'), null, 'safeStorage.get should swallow throwing window.localStorage getter')
    assert.doesNotThrow(() => safeStorage.set('any', 'v'), 'safeStorage.set should swallow throwing window.localStorage getter')
    Object.defineProperty(dom.window, 'localStorage', { value: throwingStorage, configurable: true, writable: true })

    // 2b. text-editor/settings.ts
    const { readBooleanSetting, readNumberSetting } = (await import(settingsPath)) as {
      readBooleanSetting(key: string, fallback: boolean): boolean
      readNumberSetting(key: string, fallback: number): number
    }
    assert.equal(readBooleanSetting('notepad-word-wrap', true), true)
    assert.equal(readBooleanSetting('notepad-word-wrap', false), false)
    assert.equal(readNumberSetting('notepad-font-size', 11), 11)

    // 2c. lib/theme.ts
    const { getThemePreference, setThemePreference, APP_THEME_EVENT } = (await import(themePath)) as {
      getThemePreference(): 'system' | 'light' | 'dark'
      setThemePreference(pref: 'system' | 'light' | 'dark'): void
      APP_THEME_EVENT: string
    }
    assert.equal(getThemePreference(), 'system', 'Theme preference should fall back to system when storage throws')
    let themeEventDetail: unknown = null
    dom.window.addEventListener(APP_THEME_EVENT, (ev) => {
      themeEventDetail = (ev as { detail?: unknown }).detail
    })
    assert.doesNotThrow(() => setThemePreference('dark'))
    assert.equal(dom.window.document.documentElement.classList.contains('dark'), true)
    assert.equal(themeEventDetail, 'dark', 'APP_THEME_EVENT should still dispatch when storage throws')

    // 2d. lib/i18n/runtime.ts
    const { initializeLanguage, setAppLanguage, getAppLanguage, APP_LANGUAGE_EVENT } = (await import(i18nRuntimePath)) as {
      initializeLanguage(): string
      setAppLanguage(lang: string): void
      getAppLanguage(): string
      APP_LANGUAGE_EVENT: string
    }
    let langEventDetail: unknown = null
    dom.window.addEventListener(APP_LANGUAGE_EVENT, (ev) => {
      langEventDetail = (ev as { detail?: unknown }).detail
    })
    const initialLang = initializeLanguage()
    assert.ok(typeof initialLang === 'string' && initialLang.length > 0, 'initializeLanguage should succeed under throwing storage')
    assert.doesNotThrow(() => setAppLanguage('zh-CN'))
    assert.equal(getAppLanguage(), 'zh-CN')
    assert.equal(langEventDetail, 'zh-CN', 'APP_LANGUAGE_EVENT should still dispatch when storage throws')

    // 2e. stores/panel.store.ts
    const { usePanelStore } = (await import(panelStorePath)) as {
      usePanelStore: {
        getState(): {
          height: number
          tab: string
          open: boolean
          setHeight(h: number): void
          setTab(t: string): void
          openTab(t: string): void
        }
      }
    }
    assert.equal(usePanelStore.getState().height, 200, 'Panel store should default height to 200 when storage throws')
    assert.equal(usePanelStore.getState().tab, 'output', 'Panel store should default tab to output when storage throws')
    assert.doesNotThrow(() => {
      usePanelStore.getState().setHeight(320)
      usePanelStore.getState().setTab('terminal')
      usePanelStore.getState().openTab('problems')
    })
    assert.equal(usePanelStore.getState().height, 320)
    assert.equal(usePanelStore.getState().tab, 'problems')
    assert.equal(usePanelStore.getState().open, true)

    // 2f. use-notepad-preferences.ts & use-notepad-fonts.ts mounted in JSDOM under throwing storage
    const { useNotepadPreferences } = (await import(notepadPrefsPath)) as {
      useNotepadPreferences(): {
        statusBar: boolean
        toggleStatusBar(): void
        settings: {
          wordWrap: boolean
          onWordWrapChange(): void
          openFileBehavior: 'tab' | 'window'
          onOpenFileBehaviorChange(v: 'tab' | 'window'): void
          startupBehavior: 'restore' | 'new'
          onStartupBehaviorChange(v: 'restore' | 'new'): void
        }
      }
    }
    const { useNotepadFonts } = (await import(notepadFontsPath)) as {
      useNotepadFonts(lang: string): {
        fontFamily: string
        fontSize: number
        fontFaceName: string
        onFontFamilyChange(f: string): void
        onFontSizeChange(v: string): void
      }
    }

    const state: {
      prefs: ReturnType<typeof useNotepadPreferences> | null
      fonts: ReturnType<typeof useNotepadFonts> | null
    } = { prefs: null, fonts: null }
    function Harness() {
      state.prefs = useNotepadPreferences()
      state.fonts = useNotepadFonts('en')
      return React.createElement('div', { id: 'safe-storage-harness' })
    }

    const host = dom.window.document.getElementById('root') as Parameters<typeof createRoot>[0]
    const root = createRoot(host)
    await act(async () => {
      root.render(React.createElement(Harness))
    })
    assert.ok(state.prefs && state.fonts)
    assert.equal(state.prefs.settings.wordWrap, true)
    assert.equal(state.prefs.settings.openFileBehavior, 'tab')
    assert.equal(state.prefs.settings.startupBehavior, 'restore')
    assert.equal(state.fonts.fontFamily, 'Consolas')
    assert.equal(state.fonts.fontSize, 11)
    assert.equal(state.fonts.fontFaceName, 'Regular')

    await act(async () => {
      state.prefs!.settings.onWordWrapChange()
      state.prefs!.settings.onOpenFileBehaviorChange('window')
      state.prefs!.settings.onStartupBehaviorChange('new')
      state.fonts!.onFontFamilyChange('Courier New')
      state.fonts!.onFontSizeChange('16')
    })
    assert.equal(state.prefs.settings.wordWrap, false)
    assert.equal(state.prefs.settings.openFileBehavior, 'window')
    assert.equal(state.prefs.settings.startupBehavior, 'new')
    assert.equal(state.fonts.fontFamily, 'Courier New')
    assert.equal(state.fonts.fontSize, 16)

    await act(async () => {
      root.unmount()
    })

    // 3. debug.store.ts preserves JSON.parse error fallback on corrupted storage
    const memStorage = createMemoryStorage()
    memStorage.setItem('officeagentic-code-breakpoints', '{corrupted-json')
    Object.defineProperty(dom.window, 'localStorage', { value: memStorage, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'localStorage', { value: memStorage, configurable: true, writable: true })

    const { useDebugStore } = (await import(debugStorePath)) as {
      useDebugStore: { getState(): { breakpoints: Record<string, number[]> } }
    }
    assert.deepEqual(
      useDebugStore.getState().breakpoints,
      {},
      'debug.store.ts should safely fall back to empty breakpoint map on corrupted JSON',
    )

    console.log('PASS  safeStorage convergence across 6 modules, throwing storage, globalThis fallback, and debug.store JSON fallback')
  } finally {
    configureTauriBindings(undefined)
    for (const [key, descriptor] of savedGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow)
    else delete (globalThis as Record<string, unknown>).window
    if (prevLocalStorage) Object.defineProperty(globalThis, 'localStorage', prevLocalStorage)
    else delete (globalThis as Record<string, unknown>).localStorage
    dom.window.close()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
