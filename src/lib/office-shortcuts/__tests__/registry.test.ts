import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CHORD_OVERRIDES_EVENT,
  getChordOverrides,
  initChordOverridesFromStorage,
  resolveActiveOfficeShortcut,
  saveChordOverrides,
} from '../registry'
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

function withMockedWindowAndStorage(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  fn: (mockWindow: EventTarget) => void,
): void {
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const origLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const mockWindow = new EventTarget()

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: mockWindow,
  })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: storage,
  })

  try {
    fn(mockWindow)
  } finally {
    saveChordOverrides({})
    if (origWindow) {
      Object.defineProperty(globalThis, 'window', origWindow)
    } else {
      delete (globalThis as Record<string, unknown>).window
    }
    if (origLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', origLocalStorage)
    } else {
      delete (globalThis as Record<string, unknown>).localStorage
    }
  }
}

describe('chordOverrides same-window CustomEvent.detail sync', () => {
  it('retains in-memory overrides and notifies subscribers when localStorage throws SecurityError', () => {
    const securityError = () => {
      throw new DOMException('The operation is insecure.', 'SecurityError')
    }

    withMockedWindowAndStorage(
      {
        getItem: securityError,
        setItem: securityError,
      },
      (mockWindow) => {
        initChordOverridesFromStorage()

        const observedSnapshots: Array<Record<string, string>> = []
        const observedDetails: unknown[] = []
        mockWindow.addEventListener(CHORD_OVERRIDES_EVENT, (event) => {
          // Mirrors App.tsx:425-427 subscribing to CHORD_OVERRIDES_EVENT and calling getChordOverrides()
          observedSnapshots.push(getChordOverrides())
          observedDetails.push((event as CustomEvent).detail)
        })

        saveChordOverrides({ 'file.save': 'Ctrl+Alt+S' })

        assert.deepEqual(getChordOverrides(), { 'file.save': 'Ctrl+Alt+S' })
        assert.deepEqual(observedSnapshots, [{ 'file.save': 'Ctrl+Alt+S' }])
        assert.deepEqual(observedDetails, [{ 'file.save': 'Ctrl+Alt+S' }])
        assert.equal(
          resolveActiveOfficeShortcut(keyEvent({ key: 's', ctrlKey: true, altKey: true }), 'word')?.actionId,
          'save',
        )
        assert.equal(
          resolveActiveOfficeShortcut(keyEvent({ key: 's', ctrlKey: true }), 'word'),
          null,
        )
      },
    )
  })

  it('retains in-memory overrides and supports reset-all ({}) when localStorage throws QuotaExceededError', () => {
    let persisted = JSON.stringify({ 'file.save': 'F2' })

    withMockedWindowAndStorage(
      {
        getItem: () => persisted,
        setItem: () => {
          throw new DOMException('Quota exceeded.', 'QuotaExceededError')
        },
      },
      (mockWindow) => {
        initChordOverridesFromStorage()
        assert.deepEqual(getChordOverrides(), { 'file.save': 'F2' })

        const observedSnapshots: Array<Record<string, string>> = []
        mockWindow.addEventListener(CHORD_OVERRIDES_EVENT, () => {
          observedSnapshots.push(getChordOverrides())
        })

        // Updating to a new chord must not roll back to stale persisted 'F2'
        saveChordOverrides({ 'file.save': 'Ctrl+Alt+S' })
        assert.deepEqual(getChordOverrides(), { 'file.save': 'Ctrl+Alt+S' })
        assert.equal(
          resolveActiveOfficeShortcut(keyEvent({ key: 's', ctrlKey: true, altKey: true }), 'word')?.actionId,
          'save',
        )
        assert.equal(
          resolveActiveOfficeShortcut(keyEvent({ key: 'F2' }), 'word'),
          null,
        )

        // Resetting all overrides with {} must be treated as a valid detail snapshot,
        // not as missing detail that falls back to stale persisted 'F2'
        saveChordOverrides({})
        assert.deepEqual(getChordOverrides(), {})
        assert.equal(
          resolveActiveOfficeShortcut(keyEvent({ key: 's', ctrlKey: true }), 'word')?.actionId,
          'save',
        )
        assert.equal(
          resolveActiveOfficeShortcut(keyEvent({ key: 'F2' }), 'word'),
          null,
        )
        assert.deepEqual(observedSnapshots, [{ 'file.save': 'Ctrl+Alt+S' }, {}])
      },
    )
  })

  it('falls back to loadChordOverrides() when CHORD_OVERRIDES_EVENT has no detail and on cross-window storage events', () => {
    let persisted = JSON.stringify({ 'file.save': 'F2' })

    withMockedWindowAndStorage(
      {
        getItem: () => persisted,
        setItem: (_key, value) => {
          persisted = value
        },
      },
      (mockWindow) => {
        initChordOverridesFromStorage()
        assert.deepEqual(getChordOverrides(), { 'file.save': 'F2' })

        // External code updates storage and dispatches payload-less CustomEvent
        persisted = JSON.stringify({ 'file.save': 'Ctrl+Alt+K' })
        mockWindow.dispatchEvent(new CustomEvent(CHORD_OVERRIDES_EVENT))
        assert.deepEqual(getChordOverrides(), { 'file.save': 'Ctrl+Alt+K' })

        // Cross-window storage event reloads from localStorage
        persisted = JSON.stringify({ 'file.save': 'Ctrl+Alt+M' })
        const storageEvent = new Event('storage') as Event & { key: string | null }
        Object.defineProperty(storageEvent, 'key', { value: 'office-shortcut-overrides' })
        mockWindow.dispatchEvent(storageEvent)
        assert.deepEqual(getChordOverrides(), { 'file.save': 'Ctrl+Alt+M' })
      },
    )
  })
})
