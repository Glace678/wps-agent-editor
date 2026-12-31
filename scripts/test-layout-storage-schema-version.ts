import assert from 'node:assert/strict'
import {
  DEFAULT_LEFT_WIDTH,
  DEFAULT_RIGHT_WIDTH,
  PANEL_STORAGE_KEY,
} from '../src/components/layout/resize/constants'
import {
  loadSizes,
  PANEL_SIZES_SCHEMA_VERSION,
  saveSizes,
} from '../src/components/layout/resize/ResizableThreeColumnLayout'

interface MockStorageOptions {
  initial?: Record<string, string>
  throwOnSet?: boolean
}

function withMockWindowStorage(
  options: MockStorageOptions,
  fn: (store: Map<string, string>) => void,
): void {
  const store = new Map<string, string>(Object.entries(options.initial ?? {}))
  const mockLocalStorage = {
    getItem(key: string): string | null {
      return store.has(key) ? (store.get(key) ?? null) : null
    },
    setItem(key: string, value: string): void {
      if (options.throwOnSet) {
        throw new Error('QuotaExceededError: storage is read-only')
      }
      store.set(key, String(value))
    },
    removeItem(key: string): void {
      store.delete(key)
    },
  }
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: { localStorage: mockLocalStorage },
  })
  try {
    fn(store)
  } finally {
    if (prevWindow) {
      Object.defineProperty(globalThis, 'window', prevWindow)
    } else {
      delete (globalThis as Record<string, unknown>).window
    }
  }
}

assert.equal(PANEL_SIZES_SCHEMA_VERSION, 2)

// 1. Legacy data without `version` and `{ left: 260 }` migrates once to 200 and upgrades to version 2.
withMockWindowStorage(
  { initial: { [PANEL_STORAGE_KEY]: JSON.stringify({ left: 260 }) } },
  (store) => {
    const firstLoad = loadSizes()
    assert.deepEqual(firstLoad, {
      left: DEFAULT_LEFT_WIDTH,
      right: DEFAULT_RIGHT_WIDTH,
    })

    const persistedRaw = store.get(PANEL_STORAGE_KEY)
    assert.ok(persistedRaw, 'Migrated record must be written back to storage')
    const persisted = JSON.parse(persistedRaw) as Record<string, unknown>
    assert.deepEqual(persisted, {
      version: 2,
      left: DEFAULT_LEFT_WIDTH,
      right: DEFAULT_RIGHT_WIDTH,
    })
  },
)

// 2. User saves 260px after migration -> persisted with version 2 and preserved on second cold start.
withMockWindowStorage({}, (store) => {
  saveSizes({ left: 260, right: 280 })
  const persisted = JSON.parse(store.get(PANEL_STORAGE_KEY) ?? '{}') as Record<string, unknown>
  assert.deepEqual(persisted, {
    version: 2,
    left: 260,
    right: 280,
  })

  const secondColdStart = loadSizes()
  assert.deepEqual(secondColdStart, {
    left: 260,
    right: 280,
  })
})

// 2b. Pre-existing `{ version: 2, left: 260 }` (without right) preserves left: 260 on cold start.
withMockWindowStorage(
  { initial: { [PANEL_STORAGE_KEY]: JSON.stringify({ version: 2, left: 260 }) } },
  () => {
    const loaded = loadSizes()
    assert.deepEqual(loaded, {
      left: 260,
      right: DEFAULT_RIGHT_WIDTH,
    })
  },
)

// 3. Legacy data without `version` and `{ left: 240 }` preserves 240.
withMockWindowStorage(
  { initial: { [PANEL_STORAGE_KEY]: JSON.stringify({ left: 240 }) } },
  () => {
    const loaded = loadSizes()
    assert.deepEqual(loaded, {
      left: 240,
      right: DEFAULT_RIGHT_WIDTH,
    })
  },
)

// 4. Edge case: read-only localStorage throws on setItem during legacy migration -> still returns migrated 200 without throwing.
withMockWindowStorage(
  {
    initial: { [PANEL_STORAGE_KEY]: JSON.stringify({ left: 260, right: 300 }) },
    throwOnSet: true,
  },
  () => {
    const loaded = loadSizes()
    assert.deepEqual(loaded, {
      left: DEFAULT_LEFT_WIDTH,
      right: 300,
    })
  },
)

// 5. Edge case: corrupt JSON, null, array, or missing keys safely fall back to defaults.
for (const malformed of ['{corrupt-json', 'null', '[]', '{}']) {
  withMockWindowStorage(
    { initial: { [PANEL_STORAGE_KEY]: malformed } },
    () => {
      assert.deepEqual(loadSizes(), {
        left: DEFAULT_LEFT_WIDTH,
        right: DEFAULT_RIGHT_WIDTH,
      })
    },
  )
}

// 6. Edge case: restricted localStorage getter throwing SecurityError falls back to defaults without throwing.
{
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const restrictedWindow = {}
  Object.defineProperty(restrictedWindow, 'localStorage', {
    configurable: true,
    get() {
      throw new DOMException('The operation is insecure.', 'SecurityError')
    },
  })
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: restrictedWindow,
  })
  try {
    assert.deepEqual(loadSizes(), {
      left: DEFAULT_LEFT_WIDTH,
      right: DEFAULT_RIGHT_WIDTH,
    })
    assert.doesNotThrow(() => saveSizes({ left: 260, right: 240 }))
  } finally {
    if (prevWindow) {
      Object.defineProperty(globalThis, 'window', prevWindow)
    } else {
      delete (globalThis as Record<string, unknown>).window
    }
  }
}

console.log('PASS  layout storage schemaVersion migration and persistence')
