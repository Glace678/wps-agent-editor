import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  readBooleanSetting,
  readNumberSetting,
} from '../src/lightweight-office/editors/text-editor/settings'
import {
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
} from '../src/lightweight-office/editors/use-notepad-fonts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

type MockStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

function withMockWindowStorage(storage: MockStorage, fn: () => void): void {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  try {
    Object.defineProperty(globalThis, 'window', {
      value: { localStorage: storage },
      configurable: true,
    })
    fn()
  } finally {
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow)
    else delete (globalThis as Record<string, unknown>).window
  }
}

function createMapStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial))
  const storage: MockStorage = {
    getItem(key) {
      return data.has(key) ? data.get(key)! : null
    },
    setItem(key, value) {
      data.set(key, String(value))
    },
    removeItem(key) {
      data.delete(key)
    },
  }
  return { data, storage }
}

// 1. readBooleanSetting: strict 'true'/'false' parsing, corrupt values fall back without mutating storage.
{
  const { data, storage } = createMapStorage({
    'bool-true': 'true',
    'bool-false': 'false',
    'bool-empty': '',
    'bool-one': '1',
    'bool-corrupt': 'corrupt',
    'bool-upper': 'TRUE',
  })

  withMockWindowStorage(storage, () => {
    assert.equal(readBooleanSetting('bool-missing', true), true)
    assert.equal(readBooleanSetting('bool-missing', false), false)

    assert.equal(readBooleanSetting('bool-true', false), true)
    assert.equal(readBooleanSetting('bool-true', true), true)

    assert.equal(readBooleanSetting('bool-false', true), false)
    assert.equal(readBooleanSetting('bool-false', false), false)

    for (const key of ['bool-empty', 'bool-one', 'bool-corrupt', 'bool-upper']) {
      assert.equal(readBooleanSetting(key, true), true, `${key} should fall back to true`)
      assert.equal(readBooleanSetting(key, false), false, `${key} should fall back to false`)
    }
  })

  // Reading must not overwrite or remove stored values.
  assert.equal(data.get('bool-empty'), '')
  assert.equal(data.get('bool-one'), '1')
  assert.equal(data.get('bool-corrupt'), 'corrupt')
  assert.equal(data.has('bool-missing'), false)
}

// 2. readBooleanSetting & readNumberSetting tolerate throwing storage via safeStorage.
{
  const throwingStorage: MockStorage = {
    getItem() {
      throw new Error('SecurityError')
    },
    setItem() {
      throw new Error('SecurityError')
    },
    removeItem() {
      throw new Error('SecurityError')
    },
  }

  withMockWindowStorage(throwingStorage, () => {
    assert.equal(readBooleanSetting('notepad-word-wrap', true), true)
    assert.equal(readBooleanSetting('notepad-word-wrap', false), false)
    assert.equal(
      readNumberSetting('notepad-font-size', 11, { min: MIN_FONT_SIZE, max: MAX_FONT_SIZE }),
      11,
    )
  })
}

// 3. readNumberSetting: finite positive parsing + min/max clamping.
{
  assert.equal(MIN_FONT_SIZE, 8)
  assert.equal(MAX_FONT_SIZE, 72)

  const { storage } = createMapStorage({
    'num-tiny': '0.001',
    'num-huge': '99999',
    'num-nan': 'NaN',
    'num-inf': 'Infinity',
    'num-neg': '-12',
    'num-zero': '0',
    'num-empty': '',
    'num-space': '   ',
    'num-valid': '16',
    'num-min': '8',
    'num-max': '72',
  })

  const fontBounds = { min: MIN_FONT_SIZE, max: MAX_FONT_SIZE }

  withMockWindowStorage(storage, () => {
    assert.equal(readNumberSetting('num-missing', 11, fontBounds), 11)
    assert.equal(readNumberSetting('num-tiny', 11, fontBounds), MIN_FONT_SIZE)
    assert.equal(readNumberSetting('num-huge', 11, fontBounds), MAX_FONT_SIZE)
    assert.equal(readNumberSetting('num-nan', 11, fontBounds), 11)
    assert.equal(readNumberSetting('num-inf', 11, fontBounds), 11)
    assert.equal(readNumberSetting('num-neg', 11, fontBounds), 11)
    assert.equal(readNumberSetting('num-zero', 11, fontBounds), 11)
    assert.equal(readNumberSetting('num-empty', 11, fontBounds), 11)
    assert.equal(readNumberSetting('num-space', 11, fontBounds), 11)
    assert.equal(readNumberSetting('num-valid', 11, fontBounds), 16)
    assert.equal(readNumberSetting('num-min', 11, fontBounds), 8)
    assert.equal(readNumberSetting('num-max', 11, fontBounds), 72)

    // Without bounds, positive finite numbers are returned unclamped.
    assert.equal(readNumberSetting('num-tiny', 11), 0.001)
    assert.equal(readNumberSetting('num-huge', 11), 99999)
    // One-sided bounds clamp only the specified boundary.
    assert.equal(readNumberSetting('num-tiny', 11, { min: 8 }), 8)
    assert.equal(readNumberSetting('num-huge', 11, { min: 8 }), 99999)
    assert.equal(readNumberSetting('num-tiny', 11, { max: 72 }), 0.001)
    assert.equal(readNumberSetting('num-huge', 11, { max: 72 }), 72)
  })
}

// 4. Contract checks: useTogglePreference has no mount-time writeback; use-notepad-fonts shares MIN/MAX bounds.
{
  const prefsSource = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/use-notepad-preferences.ts'),
    'utf8',
  )
  const toggleFnMatch = prefsSource.match(/function useTogglePreference[\s\S]*?\n\}/)
  assert.ok(toggleFnMatch, 'useTogglePreference definition must exist')
  const toggleFnSource = toggleFnMatch[0]
  assert.doesNotMatch(
    toggleFnSource,
    /\buseEffect\b/,
    'useTogglePreference must not persist via a mount-time useEffect',
  )
  assert.doesNotMatch(
    toggleFnSource,
    /\bwriteInitial\b/,
    'useTogglePreference must not accept writeInitial',
  )
  assert.match(
    toggleFnSource,
    /safeStorage\.set\(key,\s*String\(/,
    'useTogglePreference must persist via safeStorage.set inside toggle',
  )

  const fontsSource = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/use-notepad-fonts.ts'),
    'utf8',
  )
  assert.match(
    fontsSource,
    /readNumberSetting\('notepad-font-size',\s*11,\s*FONT_SIZE_BOUNDS\)/,
    'use-notepad-fonts must clamp notepad-font-size on read with shared bounds',
  )
  assert.match(
    fontsSource,
    /size < MIN_FONT_SIZE \|\| size > MAX_FONT_SIZE/,
    'use-notepad-fonts must validate writes with the same MIN_FONT_SIZE / MAX_FONT_SIZE constants',
  )
}

console.log('PASS  notepad settings strict boolean parsing, font-size bounds clamping, and no mount-time writeback')
