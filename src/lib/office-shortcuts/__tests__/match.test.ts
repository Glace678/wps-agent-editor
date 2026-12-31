import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  captureShortcutChord,
  findShortcutConflicts,
  formatChordDisplay,
  isMacPlatform,
  isReservedImeToggleShortcut,
  matchKeyEvent,
  resolveActionFromEvent,
  shortcutChordsConflict,
} from '../match'
import type { KeyEventLike } from '../types'

function keyEvent(partial: Partial<KeyEventLike> = {}): KeyEventLike {
  return {
    key: 'a',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...partial,
  }
}

function withMockedNavigator(
  mockNav: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } } | undefined,
  fn: () => void,
): void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  if (mockNav === undefined) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: undefined,
    })
  } else {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: mockNav,
    })
  }
  try {
    fn()
  } finally {
    if (descriptor) {
      Object.defineProperty(globalThis, 'navigator', descriptor)
    } else {
      delete (globalThis as Record<string, unknown>).navigator
    }
  }
}

describe('isMacPlatform', () => {
  it('detects macOS vs Windows/Linux/unknown from navigator', () => {
    withMockedNavigator({ platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }, () => {
      assert.equal(isMacPlatform(), true)
    })
    withMockedNavigator({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, () => {
      assert.equal(isMacPlatform(), false)
    })
    withMockedNavigator({ platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }, () => {
      assert.equal(isMacPlatform(), false)
    })
    withMockedNavigator(undefined, () => {
      assert.equal(isMacPlatform(), false)
    })
  })
})

describe('matchKeyEvent platform matrix', () => {
  it('macOS: matches Meta (Command) and releases physical Control', () => {
    // Primary Cmd shortcuts match
    assert.equal(matchKeyEvent(keyEvent({ key: 's', metaKey: true }), 'Ctrl+S', { isMac: true }), true)
    assert.equal(matchKeyEvent(keyEvent({ key: 'S', metaKey: true }), 'Ctrl+S', { isMac: true }), true)
    assert.equal(matchKeyEvent(keyEvent({ key: 'f', metaKey: true }), 'Ctrl+F', { isMac: true }), true)
    assert.equal(matchKeyEvent(keyEvent({ key: 'z', metaKey: true }), 'Ctrl+Z', { isMac: true }), true)
    assert.equal(matchKeyEvent(keyEvent({ key: 'z', metaKey: true, shiftKey: true }), 'Ctrl+Shift+Z', { isMac: true }), true)
    assert.equal(matchKeyEvent(keyEvent({ key: '0', code: 'Digit0', metaKey: true }), 'Ctrl+0', { isMac: true }), true)
    assert.equal(matchKeyEvent(keyEvent({ key: '=', code: 'Equal', metaKey: true }), 'Ctrl+=', { isMac: true }), true)
    assert.equal(matchKeyEvent(keyEvent({ key: '+', code: 'Equal', metaKey: true, shiftKey: true }), 'Ctrl++', { isMac: true }), true)

    // Physical Control+A/B/E/F/H/K/N/P must NOT match logical Ctrl chords on macOS
    for (const [key, chord] of [
      ['a', 'Ctrl+A'],
      ['b', 'Ctrl+B'],
      ['e', 'Ctrl+E'],
      ['f', 'Ctrl+F'],
      ['h', 'Ctrl+H'],
      ['k', 'Ctrl+K'],
      ['n', 'Ctrl+N'],
      ['p', 'Ctrl+P'],
      ['s', 'Ctrl+S'],
    ] as const) {
      assert.equal(
        matchKeyEvent(keyEvent({ key, ctrlKey: true }), chord, { isMac: true }),
        false,
        `macOS physical Control+${key.toUpperCase()} must not match ${chord}`,
      )
    }

    // Simultaneous Control+Command must not match a single-primary chord
    assert.equal(
      matchKeyEvent(keyEvent({ key: 's', ctrlKey: true, metaKey: true }), 'Ctrl+S', { isMac: true }),
      false,
    )

    // Modifier-free chords must reject both physical Control and Command
    assert.equal(matchKeyEvent(keyEvent({ key: 'Delete', ctrlKey: true }), 'Delete', { isMac: true }), false)
    assert.equal(matchKeyEvent(keyEvent({ key: 'Delete', metaKey: true }), 'Delete', { isMac: true }), false)
    assert.equal(matchKeyEvent(keyEvent({ key: 'Delete' }), 'Delete', { isMac: true }), true)
  })

  it('Windows/Linux: matches Ctrl and rejects Meta (Win/Super)', () => {
    assert.equal(matchKeyEvent(keyEvent({ key: 's', ctrlKey: true }), 'Ctrl+S', { isMac: false }), true)
    assert.equal(matchKeyEvent(keyEvent({ key: 'S', ctrlKey: true }), 'Ctrl+S', { isMac: false }), true)
    assert.equal(matchKeyEvent(keyEvent({ key: 'f', ctrlKey: true }), 'Ctrl+F', { isMac: false }), true)
    assert.equal(matchKeyEvent(keyEvent({ key: 'z', ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+Z', { isMac: false }), true)
    assert.equal(matchKeyEvent(keyEvent({ key: '=', code: 'Equal', ctrlKey: true }), 'Ctrl+=', { isMac: false }), true)

    assert.equal(matchKeyEvent(keyEvent({ key: 's', metaKey: true }), 'Ctrl+S', { isMac: false }), false)
    assert.equal(matchKeyEvent(keyEvent({ key: 's', ctrlKey: true, metaKey: true }), 'Ctrl+S', { isMac: false }), false)
    assert.equal(matchKeyEvent(keyEvent({ key: 'Delete', metaKey: true }), 'Delete', { isMac: false }), false)
    assert.equal(matchKeyEvent(keyEvent({ key: 'Delete', ctrlKey: true }), 'Delete', { isMac: false }), false)
    assert.equal(matchKeyEvent(keyEvent({ key: 'Delete' }), 'Delete', { isMac: false }), true)
  })

  it('defaults platform from navigator when options.isMac is omitted', () => {
    withMockedNavigator({ platform: 'MacIntel', userAgent: 'Macintosh' }, () => {
      assert.equal(matchKeyEvent(keyEvent({ key: 's', metaKey: true }), 'Ctrl+S'), true)
      assert.equal(matchKeyEvent(keyEvent({ key: 's', ctrlKey: true }), 'Ctrl+S'), false)
    })
    withMockedNavigator({ platform: 'Win32', userAgent: 'Windows NT 10.0' }, () => {
      assert.equal(matchKeyEvent(keyEvent({ key: 's', ctrlKey: true }), 'Ctrl+S'), true)
      assert.equal(matchKeyEvent(keyEvent({ key: 's', metaKey: true }), 'Ctrl+S'), false)
    })
  })
})

describe('resolveActionFromEvent platform matrix', () => {
  it('macOS: resolves Cmd shortcuts and ignores physical Control Emacs keys', () => {
    assert.equal(
      resolveActionFromEvent(keyEvent({ key: 's', metaKey: true }), { context: 'word', isMac: true })?.actionId,
      'save',
    )
    assert.equal(
      resolveActionFromEvent(keyEvent({ key: 'f', metaKey: true }), { context: 'word', isMac: true })?.actionId,
      'find',
    )
    assert.equal(
      resolveActionFromEvent(keyEvent({ key: 'z', metaKey: true }), { context: 'word', isMac: true })?.actionId,
      'undo',
    )
    assert.equal(
      resolveActionFromEvent(keyEvent({ key: '0', code: 'Digit0', metaKey: true }), { context: 'word', isMac: true })?.actionId,
      'zoomReset',
    )
    assert.equal(
      resolveActionFromEvent(keyEvent({ key: '=', code: 'Equal', metaKey: true }), { context: 'word', isMac: true })?.actionId,
      'zoomIn',
    )

    // Physical Control+A/B/E/F/H/K/N/P must pass through untouched (null)
    for (const key of ['a', 'b', 'e', 'f', 'h', 'k', 'n', 'p']) {
      assert.equal(
        resolveActionFromEvent(keyEvent({ key, ctrlKey: true }), { context: 'word', isMac: true }),
        null,
        `macOS Control+${key.toUpperCase()} must not be hijacked`,
      )
    }

    // Physical Control+Delete must not match bare Delete
    assert.equal(
      resolveActionFromEvent(keyEvent({ key: 'Delete', ctrlKey: true }), { context: 'word', isMac: true }),
      null,
    )
  })

  it('Windows/Linux: resolves Ctrl shortcuts and ignores Meta', () => {
    assert.equal(
      resolveActionFromEvent(keyEvent({ key: 's', ctrlKey: true }), { context: 'word', isMac: false })?.actionId,
      'save',
    )
    assert.equal(
      resolveActionFromEvent(keyEvent({ key: 'f', ctrlKey: true }), { context: 'word', isMac: false })?.actionId,
      'find',
    )
    assert.equal(
      resolveActionFromEvent(keyEvent({ key: 's', metaKey: true }), { context: 'word', isMac: false }),
      null,
    )
    assert.equal(
      resolveActionFromEvent(keyEvent({ key: 'Delete', metaKey: true }), { context: 'word', isMac: false }),
      null,
    )
  })
})

describe('formatChordDisplay platform matrix', () => {
  it('formats macOS symbols aligned with menu-shortcut-label.ts', () => {
    assert.equal(formatChordDisplay('Ctrl+S', true), '⌘S')
    assert.equal(formatChordDisplay('CmdOrCtrl+S', true), '⌘S')
    assert.equal(formatChordDisplay('Control+S', true), '⌘S')
    assert.equal(formatChordDisplay('Meta+S', true), '⌘S')
    assert.equal(formatChordDisplay('Ctrl+Shift+Z', true), '⌘⇧Z')
    assert.equal(formatChordDisplay('Ctrl+Alt+S', true), '⌘⌥S')
    assert.equal(formatChordDisplay('Alt+F4', true), '⌥F4')
    assert.equal(formatChordDisplay('Ctrl++', true), '⌘+')
    assert.equal(formatChordDisplay('Ctrl+=', true), '⌘=')
    assert.equal(formatChordDisplay('Ctrl+-', true), '⌘-')
    assert.equal(formatChordDisplay('F12', true), 'F12')
    // Draft / partial modifier strings during shortcut recording
    assert.equal(formatChordDisplay('Ctrl', true), '⌘')
    assert.equal(formatChordDisplay('Ctrl+Shift', true), '⌘⇧')
    assert.equal(formatChordDisplay('Shift', true), '⇧')
    assert.equal(formatChordDisplay('', true), '')
  })

  it('formats Windows/Linux labels with + separator', () => {
    assert.equal(formatChordDisplay('Ctrl+S', false), 'Ctrl+S')
    assert.equal(formatChordDisplay('CmdOrCtrl+S', false), 'Ctrl+S')
    assert.equal(formatChordDisplay('Control+S', false), 'Ctrl+S')
    assert.equal(formatChordDisplay('Meta+S', false), 'Ctrl+S')
    assert.equal(formatChordDisplay('Ctrl+Shift+Z', false), 'Ctrl+Shift+Z')
    assert.equal(formatChordDisplay('Ctrl+Alt+S', false), 'Ctrl+Alt+S')
    assert.equal(formatChordDisplay('Alt+F4', false), 'Alt+F4')
    assert.equal(formatChordDisplay('Ctrl++', false), 'Ctrl++')
    assert.equal(formatChordDisplay('Ctrl+=', false), 'Ctrl+=')
    assert.equal(formatChordDisplay('F12', false), 'F12')
    assert.equal(formatChordDisplay('Ctrl', false), 'Ctrl')
    assert.equal(formatChordDisplay('Ctrl+Shift', false), 'Ctrl+Shift')
    assert.equal(formatChordDisplay('Shift', false), 'Shift')
    assert.equal(formatChordDisplay('', false), '')
  })
})

describe('captureShortcutChord platform matrix', () => {
  it('macOS: records Cmd+X as canonical Ctrl+X and ignores physical Control', () => {
    assert.deepEqual(captureShortcutChord(keyEvent({ key: 'Meta', metaKey: true }), [], { isMac: true }), {
      chord: 'Ctrl',
      complete: false,
      modifiers: ['Ctrl'],
    })
    assert.deepEqual(captureShortcutChord(keyEvent({ key: 'x', metaKey: true }), [], { isMac: true }), {
      chord: 'Ctrl+X',
      complete: true,
      modifiers: ['Ctrl'],
    })
    assert.deepEqual(captureShortcutChord(keyEvent({ key: 'Tab', metaKey: true }), [], { isMac: true }), {
      chord: 'Ctrl+Tab',
      complete: true,
      modifiers: ['Ctrl'],
    })
    // Latched Cmd + subsequent key
    assert.deepEqual(captureShortcutChord(keyEvent({ key: 'x' }), ['Ctrl'], { isMac: true }), {
      chord: 'Ctrl+X',
      complete: true,
      modifiers: ['Ctrl'],
    })

    // Physical Control alone or Control+F must be ignored so it cannot be recorded as primary Ctrl+F
    assert.equal(captureShortcutChord(keyEvent({ key: 'Control', ctrlKey: true }), [], { isMac: true }), null)
    assert.equal(captureShortcutChord(keyEvent({ key: 'f', ctrlKey: true }), [], { isMac: true }), null)
    assert.equal(captureShortcutChord(keyEvent({ key: 'f', ctrlKey: true, metaKey: true }), [], { isMac: true }), null)
  })

  it('Windows/Linux: records Ctrl+X as Ctrl+X and ignores Meta', () => {
    assert.deepEqual(captureShortcutChord(keyEvent({ key: 'Control', ctrlKey: true }), [], { isMac: false }), {
      chord: 'Ctrl',
      complete: false,
      modifiers: ['Ctrl'],
    })
    assert.deepEqual(captureShortcutChord(keyEvent({ key: 'x', ctrlKey: true }), [], { isMac: false }), {
      chord: 'Ctrl+X',
      complete: true,
      modifiers: ['Ctrl'],
    })
    assert.equal(captureShortcutChord(keyEvent({ key: 'Meta', metaKey: true }), [], { isMac: false }), null)
    assert.equal(captureShortcutChord(keyEvent({ key: 'x', metaKey: true }), [], { isMac: false }), null)
    assert.equal(captureShortcutChord(keyEvent({ key: 'Tab', metaKey: true }), [], { isMac: false }), null)
  })

  it('rejects IME composing and keyCode === 229 events', () => {
    assert.equal(
      captureShortcutChord(keyEvent({ key: 'Enter', isComposing: true, keyCode: 229 }), [], { isMac: false }),
      null,
    )
    assert.equal(
      captureShortcutChord(keyEvent({ key: 'a', isComposing: true, keyCode: 229 }), [], { isMac: false }),
      null,
    )
    assert.equal(
      captureShortcutChord(keyEvent({ key: 'a', isComposing: false, keyCode: 229 }), [], { isMac: false }),
      null,
    )
    assert.equal(
      captureShortcutChord(keyEvent({ key: 'Enter', isComposing: true }), [], { isMac: true }),
      null,
    )
    assert.equal(
      captureShortcutChord(keyEvent({ key: 'Control', ctrlKey: true, isComposing: true, keyCode: 229 }), [], { isMac: false }),
      null,
    )
  })

  it('rejects non-macOS Ctrl+Space system IME toggle shortcut and reports it via isReservedImeToggleShortcut', () => {
    assert.equal(
      captureShortcutChord(keyEvent({ key: ' ', code: 'Space', ctrlKey: true }), [], { isMac: false }),
      null,
    )
    assert.equal(
      captureShortcutChord(keyEvent({ key: ' ', code: 'Space' }), ['Ctrl'], { isMac: false }),
      null,
    )
    assert.equal(
      isReservedImeToggleShortcut(keyEvent({ key: ' ', code: 'Space', ctrlKey: true }), [], { isMac: false }),
      true,
    )
    assert.equal(
      isReservedImeToggleShortcut(keyEvent({ key: ' ', code: 'Space' }), ['Ctrl'], { isMac: false }),
      true,
    )
    // Ctrl+Shift+Space is not bare Ctrl+Space
    assert.equal(
      isReservedImeToggleShortcut(keyEvent({ key: ' ', code: 'Space', ctrlKey: true, shiftKey: true }), [], { isMac: false }),
      false,
    )
    assert.deepEqual(
      captureShortcutChord(keyEvent({ key: ' ', code: 'Space', ctrlKey: true, shiftKey: true }), [], { isMac: false }),
      { chord: 'Ctrl+Shift+Space', complete: true, modifiers: ['Ctrl', 'Shift'] },
    )
    // macOS Cmd+Space is not treated as Windows/Linux Ctrl+Space IME toggle
    assert.equal(
      isReservedImeToggleShortcut(keyEvent({ key: ' ', code: 'Space', metaKey: true }), [], { isMac: true }),
      false,
    )
  })
})

describe('shortcutChordsConflict remains platform-independent on macOS', () => {
  it('detects conflicts accurately even when navigator.platform is MacIntel', () => {
    withMockedNavigator({ platform: 'MacIntel', userAgent: 'Macintosh' }, () => {
      assert.equal(shortcutChordsConflict('Ctrl+S', 'Ctrl+S'), true)
      assert.equal(shortcutChordsConflict('Ctrl+S', 'CmdOrCtrl+S'), true)
      assert.equal(shortcutChordsConflict('Ctrl++', 'Ctrl+='), false)
      const conflicts = findShortcutConflicts('file.new', 'Ctrl+S')
      assert.ok(conflicts.some((binding) => binding.id === 'file.save'))
    })
  })
})
