// Structural & unit regression test for shared IME composition guard (src/lib/ime.ts).
//
// 1. Verifies all 18 audited keyboard handler modules import and call `isImeComposing`
//    in every audited keydown handler (ignoring comments).
// 2. Unit-tests `isImeComposing` for SSR safety, native & React synthetic KeyboardEvent
//    signals (isComposing, keyCode === 229, key === 'Process'), JSDOM compositionstart /
//    compositionend tracking (including capture phase past inner stopPropagation), and
//    the Safari / macOS WKWebView post-compositionend grace window.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import {
  IME_COMPOSITION_END_GRACE_MS,
  __resetImeCompositionStateForTests,
  ensureImeCompositionTracking,
  isImeComposing,
} from '../src/lib/ime'

function stripJsComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// All 19 directly guarded keyboard handler modules and their minimum required `isImeComposing(` call counts.
// (`PresentationEditDialog.tsx` delegates Escape handling to `useModalDialog`,
// `AgentProviderPicker.tsx` / `CollaborationConfigDialog.tsx` delegate search ArrowDown to
// `usePopover().keyboard.onSearchKeyDown`, and `DocumentZoom.tsx` no longer attaches a keydown
// listener because zoom chords route through `useGlobalOfficeShortcutListener.ts`, all audited below.)
const AUDITED_MODULES: ReadonlyArray<{ file: string; minCalls: number }> = [
  // 8 previously unprotected text-input handler modules
  { file: 'src/lightweight-office/editors/CodeEditor.tsx', minCalls: 2 },
  { file: 'src/lightweight-office/editors/PdfAnnotationText.tsx', minCalls: 1 },
  { file: 'src/components/file-manager/RecentFileDialogs.tsx', minCalls: 1 },
  { file: 'src/lightweight-office/editors/text-editor/FindBar.tsx', minCalls: 1 },
  { file: 'src/lightweight-office/editors/TextEditor.tsx', minCalls: 1 },
  { file: 'src/lightweight-office/editors/use-notepad-table-keyboard.tsx', minCalls: 1 },
  { file: 'src/lightweight-office/editors/PresentationInlineField.tsx', minCalls: 1 },
  { file: 'src/components/layout/panel/DebugConsoleView.tsx', minCalls: 1 },

  // 4 previously unprotected shared dialog, popover, status-bar, and shortcut handler modules
  { file: 'src/lib/use-modal-dialog.ts', minCalls: 1 },
  { file: 'src/hooks/use-popover.ts', minCalls: 3 },
  { file: 'src/lightweight-office/editors/use-pdf-shortcuts.ts', minCalls: 2 },
  { file: 'src/lightweight-office/components/WordViewStatusBar.tsx', minCalls: 3 },

  // 4 already-guarded baseline modules aligned to shared isImeComposing
  { file: 'src/lib/office-shortcuts/useGlobalOfficeShortcutListener.ts', minCalls: 1 },
  { file: 'src/lightweight-office/editors/WordEditor.tsx', minCalls: 1 },
  { file: 'src/lightweight-office/components/SaveConfirmDialog.tsx', minCalls: 1 },
  { file: 'src/components/agent/AgentChat.tsx', minCalls: 1 },

  // 3 Round-2 audited local input and picker modules
  { file: 'src/lightweight-office/word-font-size-input.ts', minCalls: 1 },
  { file: 'src/components/agent/AgentModelPicker.tsx', minCalls: 2 },
  { file: 'src/lightweight-office/editors/text-editor/dialogs/GoToLineDialog.tsx', minCalls: 1 },
]

// --- 1. Structural assertions across all audited modules ---
const IME_IMPORT_PATTERN = /import\s*\{[^}]*\bisImeComposing\b[^}]*\}\s*from\s*['"](?:@\/lib\/ime|\.\.?\/ime)['"]/
const IME_CALL_PATTERN = /\bisImeComposing\s*\(/g

assert.equal(AUDITED_MODULES.length, 19, 'Expected all 19 directly guarded keyboard handler modules to be tracked')

// PresentationEditDialog delegates Escape handling to useModalDialog (which guards Escape via isImeComposing).
const presentationEditDialogSource = stripJsComments(
  fs.readFileSync(path.join(root, 'src/lightweight-office/editors/PresentationEditDialog.tsx'), 'utf8'),
)
assert.match(
  presentationEditDialogSource,
  /\buseModalDialog\b|\bisImeComposing\s*\(/,
  'PresentationEditDialog.tsx must guard Escape via useModalDialog or isImeComposing',
)

// AgentProviderPicker and CollaborationConfigDialog delegate search ArrowDown to usePopover().keyboard.onSearchKeyDown.
for (const delegatedFile of [
  'src/components/agent/AgentProviderPicker.tsx',
  'src/components/agent/CollaborationConfigDialog.tsx',
]) {
  const source = stripJsComments(fs.readFileSync(path.join(root, delegatedFile), 'utf8'))
  assert.match(
    source,
    /onKeyDown=\{keyboard\.onSearchKeyDown\}/,
    `${delegatedFile} must wire search input onKeyDown to keyboard.onSearchKeyDown`,
  )
}

for (const { file, minCalls } of AUDITED_MODULES) {
  const fullPath = path.join(root, file)
  assert.ok(fs.existsSync(fullPath), `Audited module missing: ${file}`)
  const source = stripJsComments(fs.readFileSync(fullPath, 'utf8'))
  assert.match(
    source,
    IME_IMPORT_PATTERN,
    `${file} must import isImeComposing from src/lib/ime`,
  )
  const calls = source.match(IME_CALL_PATTERN) ?? []
  assert.ok(
    calls.length >= minCalls,
    `${file} must invoke isImeComposing(...) at least ${minCalls} time(s), found ${calls.length}`,
  )
}

// --- 2. Unit tests: SSR / Node safety (no window or document) ---
assert.equal(typeof globalThis.document, 'undefined', 'Node environment should start without global document')
assert.equal(ensureImeCompositionTracking(), null, 'ensureImeCompositionTracking should safely return null without document')
assert.equal(isImeComposing(null), false)
assert.equal(isImeComposing(undefined), false)

// --- 3. Unit tests: Native & React synthetic event signal detection ---
assert.equal(isImeComposing({ isComposing: true, key: 'Enter', keyCode: 13 }), true)
assert.equal(isImeComposing({ isComposing: false, key: 'Enter', keyCode: 229 }), true)
assert.equal(isImeComposing({ isComposing: false, key: 'Escape', keyCode: 229 }), true)
assert.equal(isImeComposing({ isComposing: false, key: 'Process', keyCode: 0 }), true)
assert.equal(isImeComposing({ isComposing: false, key: 'Enter', keyCode: 13 }), false)
assert.equal(isImeComposing({ isComposing: false, key: 'Escape', keyCode: 27 }), false)
assert.equal(isImeComposing({ isComposing: false, key: 'Tab', keyCode: 9 }), false)
assert.equal(isImeComposing({ isComposing: false, key: 'Delete', keyCode: 46 }), false)
assert.equal(isImeComposing({ isComposing: false, key: 'Backspace', keyCode: 8 }), false)

// React synthetic event shapes wrapping nativeEvent
assert.equal(
  isImeComposing({ isComposing: false, key: 'Enter', keyCode: 13, nativeEvent: { isComposing: true, key: 'Enter', keyCode: 13 } }),
  true,
)
assert.equal(
  isImeComposing({ isComposing: false, key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, key: 'Enter', keyCode: 229 } }),
  true,
)
assert.equal(
  isImeComposing({ isComposing: false, key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, key: 'Process', keyCode: 0 } }),
  true,
)
assert.equal(
  isImeComposing({ isComposing: false, key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, key: 'Enter', keyCode: 13 } }),
  false,
)

// --- 4. Unit tests: JSDOM compositionstart / compositionend & Safari grace window ---
const dom = new JSDOM('<!doctype html><html><body><input id="ime-input" /></body></html>', {
  url: 'http://localhost/',
})
try {
  const doc = dom.window.document
  const input = doc.getElementById('ime-input')!

  // Inner controls sometimes stop bubbling propagation on composition events;
  // capture-phase listeners in src/lib/ime.ts must still observe them.
  input.addEventListener('compositionstart', (ev: Event) => ev.stopPropagation())
  input.addEventListener('compositionend', (ev: Event) => ev.stopPropagation())

  const tracker = ensureImeCompositionTracking(doc)
  assert.ok(tracker, 'ensureImeCompositionTracking should attach to JSDOM document')

  const makeKeyEvent = (init: { key: string; isComposing?: boolean; keyCode?: number }) => {
    const ev = new dom.window.KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: init.key,
      isComposing: init.isComposing ?? false,
    })
    if (typeof init.keyCode === 'number') {
      Object.defineProperty(ev, 'keyCode', { value: init.keyCode })
    }
    Object.defineProperty(ev, 'target', { value: input })
    return ev
  }

  // Before composition starts, normal keys are not composing.
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Enter', keyCode: 13 })), false)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Escape', keyCode: 27 })), false)

  // Start IME composition.
  input.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Enter', isComposing: false, keyCode: 13 })), true)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Escape', isComposing: false, keyCode: 27 })), true)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Tab', isComposing: false, keyCode: 9 })), true)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Backspace', isComposing: false, keyCode: 8 })), true)

  // End IME composition at a deterministic timestamp so exact grace-window
  // boundary assertions cannot flake if Date.now() ticks by 1ms between
  // compositionend and the next line.
  const endAt = 1_700_000_000_000
  const originalDateNow = Date.now
  Date.now = () => endAt
  try {
    input.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }))
  } finally {
    Date.now = originalDateNow
  }

  // Within Safari / WKWebView grace window: trailing Enter / Escape are guarded.
  assert.equal(IME_COMPOSITION_END_GRACE_MS >= 30 && IME_COMPOSITION_END_GRACE_MS <= 50, true)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Enter', keyCode: 13 }), endAt), true)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Escape', keyCode: 27 }), endAt + 25), true)
  assert.equal(
    isImeComposing(makeKeyEvent({ key: 'Enter', keyCode: 13 }), endAt + IME_COMPOSITION_END_GRACE_MS),
    true,
  )

  // Non-Enter/Escape keys right after compositionend are not blocked.
  assert.equal(isImeComposing(makeKeyEvent({ key: 'a', keyCode: 65 }), endAt + 5), false)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'z', keyCode: 90 }), endAt + 5), false)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Tab', keyCode: 9 }), endAt + 5), false)

  // Outside the grace window: normal Enter and Escape work again.
  assert.equal(
    isImeComposing(makeKeyEvent({ key: 'Enter', keyCode: 13 }), endAt + IME_COMPOSITION_END_GRACE_MS + 1),
    false,
  )
  assert.equal(
    isImeComposing(makeKeyEvent({ key: 'Escape', keyCode: 27 }), endAt + IME_COMPOSITION_END_GRACE_MS + 1),
    false,
  )

  // Reset helper clears state cleanly.
  __resetImeCompositionStateForTests(doc)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Enter', keyCode: 13 }), endAt), false)
} finally {
  dom.window.close()
}

console.log('PASS test-ime-composition-guard (22/22 audited modules + unit tests)')
