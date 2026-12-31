import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { safeStorage } from '../src/lib/safe-storage'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const excelEditorPath = path.join(root, 'src/lightweight-office/editors/ExcelEditor.tsx')
const excelEditorSource = fs.readFileSync(excelEditorPath, 'utf8')

const LIVE_RESIZE_DISABLED_KEY = 'officeagentic-live-resize-disabled'
const SMOOTH_SCROLL_DISABLED_KEY = 'officeagentic-smooth-excel-scroll-disabled'

function withGlobalWindow(windowMock: unknown, fn: () => void): void {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  try {
    Object.defineProperty(globalThis, 'window', {
      value: windowMock,
      configurable: true,
      writable: true,
    })
    fn()
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, 'window', prevDescriptor)
    } else {
      Reflect.deleteProperty(globalThis, 'window')
    }
  }
}

// 1. Static guard: ExcelEditor.tsx must read both feature flags through safeStorage.get
// and must not contain bare localStorage references.
assert.match(
  excelEditorSource,
  /import\s*\{\s*safeStorage\s*\}\s*from\s*['"]@\/lib\/safe-storage['"]/,
  'ExcelEditor.tsx must import safeStorage from @/lib/safe-storage',
)
assert.match(
  excelEditorSource,
  /safeStorage\.get\(\s*['"]officeagentic-live-resize-disabled['"]\s*\)\s*===\s*['"]1['"]/,
  'ExcelEditor.tsx must read live-resize flag via safeStorage.get',
)
assert.match(
  excelEditorSource,
  /safeStorage\.get\(\s*['"]officeagentic-smooth-excel-scroll-disabled['"]\s*\)\s*===\s*['"]1['"]/,
  'ExcelEditor.tsx must read smooth-excel-scroll flag via safeStorage.get',
)
assert.doesNotMatch(
  excelEditorSource,
  /\blocalStorage\b/,
  'ExcelEditor.tsx must not access bare localStorage directly',
)

// 2. Runtime: window.localStorage.getItem throws SecurityError -> returns null, default enabled.
withGlobalWindow(
  {
    localStorage: {
      getItem(): string | null {
        throw new DOMException('Access is denied for this document.', 'SecurityError')
      },
    },
  },
  () => {
    const liveResizeFlag = safeStorage.get(LIVE_RESIZE_DISABLED_KEY)
    const smoothScrollFlag = safeStorage.get(SMOOTH_SCROLL_DISABLED_KEY)
    assert.equal(liveResizeFlag, null)
    assert.equal(smoothScrollFlag, null)
    assert.equal(liveResizeFlag === '1', false)
    assert.equal(smoothScrollFlag === '1', false)
  },
)

// 3. Runtime: accessing window.localStorage getter itself throws SecurityError -> returns null.
const restrictedWindow = {}
Object.defineProperty(restrictedWindow, 'localStorage', {
  configurable: true,
  get(): never {
    throw new DOMException('Failed to read the localStorage property from Window.', 'SecurityError')
  },
})
withGlobalWindow(restrictedWindow, () => {
  assert.equal(safeStorage.get(LIVE_RESIZE_DISABLED_KEY), null)
  assert.equal(safeStorage.get(SMOOTH_SCROLL_DISABLED_KEY), null)
})

// 4. Runtime: normal localStorage preserves explicit opt-out ('1') and default enabled (null / '0').
const backingStore = new Map<string, string>([
  [LIVE_RESIZE_DISABLED_KEY, '1'],
  [SMOOTH_SCROLL_DISABLED_KEY, '0'],
])
withGlobalWindow(
  {
    localStorage: {
      getItem(key: string): string | null {
        return backingStore.get(key) ?? null
      },
    },
  },
  () => {
    assert.equal(safeStorage.get(LIVE_RESIZE_DISABLED_KEY), '1')
    assert.equal(safeStorage.get(LIVE_RESIZE_DISABLED_KEY) === '1', true)
    assert.equal(safeStorage.get(SMOOTH_SCROLL_DISABLED_KEY), '0')
    assert.equal(safeStorage.get(SMOOTH_SCROLL_DISABLED_KEY) === '1', false)
    backingStore.set(SMOOTH_SCROLL_DISABLED_KEY, '1')
    assert.equal(safeStorage.get(SMOOTH_SCROLL_DISABLED_KEY), '1')
    assert.equal(safeStorage.get(SMOOTH_SCROLL_DISABLED_KEY) === '1', true)
    backingStore.delete(LIVE_RESIZE_DISABLED_KEY)
    assert.equal(safeStorage.get(LIVE_RESIZE_DISABLED_KEY), null)
  },
)

console.log('PASS  ExcelEditor uses safeStorage.get for feature flags and tolerates SecurityError')
