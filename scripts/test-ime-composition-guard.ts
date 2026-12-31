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
  isImeCompositionActive,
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

  // 5 Round-3 migrated legacy raw-check modules (6 raw check sites)
  { file: 'src/lightweight-office/word-font-search.ts', minCalls: 1 },
  { file: 'src/lightweight-office/components/WordInsertTableDialog.tsx', minCalls: 1 },
  { file: 'src/lightweight-office/editors/use-excel-font-pickers.tsx', minCalls: 2 },
  { file: 'src/lightweight-office/editors/use-excel-viewport-layout.tsx', minCalls: 1 },
  { file: 'src/lightweight-office/utils/excel-shortcut-dispatch.ts', minCalls: 1 },

  // 5 Round-3 newly guarded keyboard handler modules
  { file: 'src/lightweight-office/components/PdfToolbar.tsx', minCalls: 1 },
  { file: 'src/lightweight-office/editors/PresentationViewer.tsx', minCalls: 2 },
  { file: 'src/lightweight-office/editors/PdfAnnotationSidebar.tsx', minCalls: 1 },
  { file: 'src/lightweight-office/editors/text-editor/dialogs/InsertLinkDialog.tsx', minCalls: 1 },
  { file: 'src/lightweight-office/presentation-print.ts', minCalls: 1 },
]

// --- 1. Structural assertions across all audited modules ---
const IME_IMPORT_PATTERN = /import\s*\{[^}]*\bisImeComposing\b[^}]*\}\s*from\s*['"](?:@\/lib\/ime|\.\.?\/ime)['"]/
const IME_CALL_PATTERN = /\bisImeComposing\s*\(/g

assert.equal(AUDITED_MODULES.length, 29, 'Expected all 29 directly guarded keyboard handler modules to be tracked')

// WordEditor must use shared isImeCompositionActive instead of a separate local isComposingRef.
const wordEditorSource = stripJsComments(
  fs.readFileSync(path.join(root, 'src/lightweight-office/editors/WordEditor.tsx'), 'utf8'),
)
assert.match(
  wordEditorSource,
  /\bisImeCompositionActive\s*\(/,
  'WordEditor.tsx must query shared isImeCompositionActive() to avoid dual-track IME state drift',
)
assert.doesNotMatch(
  wordEditorSource,
  /\bisComposingRef\b/,
  'WordEditor.tsx must not maintain a separate local isComposingRef',
)

// ExcelEditor must use shared isImeCompositionActive(document) instead of reading tracker?.composing directly.
const excelEditorSource = stripJsComments(
  fs.readFileSync(path.join(root, 'src/lightweight-office/editors/ExcelEditor.tsx'), 'utf8'),
)
assert.match(
  excelEditorSource,
  /\bisImeCompositionActive\s*\(\s*document\s*\)/,
  'ExcelEditor.tsx must query isImeCompositionActive(document) so disconnected cell inputs self-heal',
)
assert.doesNotMatch(
  excelEditorSource,
  /\btracker\??\.composing\b/,
  'ExcelEditor.tsx must not directly read internal tracker.composing field',
)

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

  // Non-Enter/Escape keys right after compositionend are not blocked by default.
  assert.equal(isImeComposing(makeKeyEvent({ key: 'a', keyCode: 65 }), endAt + 5), false)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'z', keyCode: 90 }), endAt + 5), false)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Tab', keyCode: 9 }), endAt + 5), false)

  // Explicit includeTab option guards trailing Tab inside the 50ms grace window
  // (used by pickers/inputs where Tab commits the selection) without affecting normal Tab.
  assert.equal(
    isImeComposing(makeKeyEvent({ key: 'Tab', keyCode: 9 }), { nowMs: endAt + 5, includeTab: true }),
    true,
  )
  assert.equal(
    isImeComposing(
      makeKeyEvent({ key: 'Tab', keyCode: 9 }),
      { nowMs: endAt + IME_COMPOSITION_END_GRACE_MS + 1, includeTab: true },
    ),
    false,
  )

  // Outside the grace window: normal Enter and Escape work again.
  assert.equal(
    isImeComposing(makeKeyEvent({ key: 'Enter', keyCode: 13 }), endAt + IME_COMPOSITION_END_GRACE_MS + 1),
    false,
  )
  assert.equal(
    isImeComposing(makeKeyEvent({ key: 'Escape', keyCode: 27 }), endAt + IME_COMPOSITION_END_GRACE_MS + 1),
    false,
  )

  // --- 5. Unit tests: Self-healing resets (blur, focusout, window blur, unmount, target switch) ---
  const makeKeyEventForTarget = (
    target: EventTarget,
    init: {
      key: string
      isComposing?: boolean
      keyCode?: number
      ctrlKey?: boolean
      metaKey?: boolean
      altKey?: boolean
    },
  ) => {
    const ev = new dom.window.KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: init.key,
      isComposing: init.isComposing ?? false,
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      altKey: init.altKey ?? false,
    })
    if (typeof init.keyCode === 'number') {
      Object.defineProperty(ev, 'keyCode', { value: init.keyCode })
    }
    Object.defineProperty(ev, 'target', { value: target })
    return ev
  }

  // 5a. Capture-phase document blur resets composing without triggering grace window.
  __resetImeCompositionStateForTests(doc)
  input.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
  assert.equal(isImeCompositionActive(doc), true)
  input.dispatchEvent(new dom.window.FocusEvent('blur', { bubbles: false }))
  assert.equal(isImeCompositionActive(doc), false)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Enter', keyCode: 13 })), false)

  // 5b. Capture-phase document focusout resets composing.
  input.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
  assert.equal(isImeCompositionActive(doc), true)
  input.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }))
  assert.equal(isImeCompositionActive(doc), false)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Enter', keyCode: 13 })), false)

  // 5c. Window blur resets composing when compositionend is dropped.
  input.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
  assert.equal(isImeCompositionActive(doc), true)
  dom.window.dispatchEvent(new dom.window.Event('blur'))
  assert.equal(isImeCompositionActive(doc), false)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Enter', keyCode: 13 })), false)

  // 5d. Unmounting / disconnecting the composing element self-heals on next query.
  const transientInput = doc.createElement('input')
  doc.body.appendChild(transientInput)
  transientInput.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
  assert.equal(isImeCompositionActive(doc), true)
  transientInput.remove()
  assert.equal(isImeComposing(makeKeyEventForTarget(dom.window, { key: 'f', isComposing: false })), false)
  assert.equal(isImeCompositionActive(doc), false)

  // Also verify isImeCompositionActive itself self-heals a disconnected target.
  const transientInput2 = doc.createElement('input')
  doc.body.appendChild(transientInput2)
  transientInput2.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
  assert.equal(isImeCompositionActive(doc), true)
  transientInput2.remove()
  assert.equal(isImeCompositionActive(doc), false)

  // 5e. Switching keyboard target to a different input with isComposing === false auto-resets.
  const secondInput = doc.createElement('input')
  doc.body.appendChild(secondInput)
  input.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
  assert.equal(isImeCompositionActive(doc), true)
  // Window/document/body target must NOT falsely reset active composition on connected input.
  assert.equal(isImeComposing(makeKeyEventForTarget(dom.window, { key: 'Enter', isComposing: false })), true)
  assert.equal(isImeComposing(makeKeyEventForTarget(doc, { key: 'Enter', isComposing: false })), true)
  assert.equal(isImeComposing(makeKeyEventForTarget(doc.body, { key: 'Enter', isComposing: false })), true)
  assert.equal(isImeCompositionActive(doc), true)
  // Switching to a distinct input with isComposing === false resets stale composing state.
  assert.equal(isImeComposing(makeKeyEventForTarget(secondInput, { key: 'Enter', isComposing: false })), false)
  assert.equal(isImeCompositionActive(doc), false)

  // 5f. Nested contenteditable children and ShadowRoot targets must NOT falsely reset.
  const editableHost = doc.createElement('div')
  const editableChild = doc.createElement('span')
  editableHost.appendChild(editableChild)
  doc.body.appendChild(editableHost)
  editableChild.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
  assert.equal(isImeComposing(makeKeyEventForTarget(editableHost, { key: 'Enter', isComposing: false })), true)
  assert.equal(isImeCompositionActive(doc), true)
  __resetImeCompositionStateForTests(doc)

  const shadowHost = doc.createElement('div')
  const shadowRoot = shadowHost.attachShadow({ mode: 'open' })
  const shadowInput = doc.createElement('input')
  shadowRoot.appendChild(shadowInput)
  doc.body.appendChild(shadowHost)
  shadowInput.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true, composed: true }))
  assert.equal(isImeComposing(makeKeyEventForTarget(shadowInput, { key: 'Enter', isComposing: false })), true)
  assert.equal(isImeComposing(makeKeyEventForTarget(shadowHost, { key: 'Enter', isComposing: false })), true)
  assert.equal(isImeCompositionActive(doc), true)

  // 5g. Document visibilitychange (hidden: true) resets active composition even when returning to the same input.
  __resetImeCompositionStateForTests(doc)
  let simulatedHidden = false
  let simulatedVisibilityState: DocumentVisibilityState = 'visible'
  Object.defineProperty(doc, 'hidden', {
    configurable: true,
    get: () => simulatedHidden,
  })
  Object.defineProperty(doc, 'visibilityState', {
    configurable: true,
    get: () => simulatedVisibilityState,
  })
  input.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
  assert.equal(isImeCompositionActive(doc), true)
  // visibilitychange while still visible must NOT reset active composition.
  doc.dispatchEvent(new dom.window.Event('visibilitychange'))
  assert.equal(isImeCompositionActive(doc), true)
  // Hiding the document clears composing so returning to the same input works immediately.
  simulatedHidden = true
  simulatedVisibilityState = 'hidden'
  doc.dispatchEvent(new dom.window.Event('visibilitychange'))
  assert.equal(isImeCompositionActive(doc), false)
  simulatedHidden = false
  simulatedVisibilityState = 'visible'
  doc.dispatchEvent(new dom.window.Event('visibilitychange'))
  assert.equal(isImeComposing(makeKeyEventForTarget(input, { key: 'Enter', isComposing: false, keyCode: 13 })), false)

  // 5h. Grace window (50ms) excludes command modifier chords and unrelated targets,
  // while preserving bare Enter/Escape/Tab protection on the same target.
  __resetImeCompositionStateForTests(doc)
  const graceEndAt = 1_700_000_010_000
  const savedDateNow = Date.now
  Date.now = () => graceEndAt
  try {
    input.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
    input.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }))
  } finally {
    Date.now = savedDateNow
  }
  // Cross-target Ctrl+Enter (and bare Enter) within 10ms must NOT be swallowed.
  assert.equal(
    isImeComposing(makeKeyEventForTarget(secondInput, { key: 'Enter', ctrlKey: true, keyCode: 13 }), graceEndAt + 10),
    false,
  )
  assert.equal(
    isImeComposing(makeKeyEventForTarget(secondInput, { key: 'Enter', keyCode: 13 }), graceEndAt + 10),
    false,
  )
  // Command-modified chords on the same target within 10ms must NOT be swallowed.
  assert.equal(
    isImeComposing(makeKeyEventForTarget(input, { key: 'Enter', ctrlKey: true, keyCode: 13 }), graceEndAt + 10),
    false,
  )
  assert.equal(
    isImeComposing(makeKeyEventForTarget(input, { key: 'Enter', metaKey: true, keyCode: 13 }), graceEndAt + 10),
    false,
  )
  assert.equal(
    isImeComposing(makeKeyEventForTarget(input, { key: 'Escape', altKey: true, keyCode: 27 }), graceEndAt + 10),
    false,
  )
  // Bare Enter on the same target remains guarded <= 50ms and released > 50ms.
  assert.equal(
    isImeComposing(makeKeyEventForTarget(input, { key: 'Enter', keyCode: 13 }), graceEndAt + 10),
    true,
  )
  assert.equal(
    isImeComposing(makeKeyEventForTarget(input, { key: 'Enter', keyCode: 13 }), graceEndAt + IME_COMPOSITION_END_GRACE_MS),
    true,
  )
  assert.equal(
    isImeComposing(makeKeyEventForTarget(input, { key: 'Enter', keyCode: 13 }), graceEndAt + IME_COMPOSITION_END_GRACE_MS + 1),
    false,
  )

  // Reset helper clears state cleanly.
  __resetImeCompositionStateForTests(doc)
  assert.equal(isImeComposing(makeKeyEvent({ key: 'Enter', keyCode: 13 }), endAt), false)
} finally {
  dom.window.close()
}

console.log('PASS test-ime-composition-guard (32/32 audited modules + unit tests)')
