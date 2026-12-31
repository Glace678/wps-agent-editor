import {
  STATIC_NATIVE_MENU_SHORTCUT_BINDINGS,
  getBindingById,
} from './catalog'
import { parseChord } from './match'
import { getChordOverrides } from './registry'

/**
 * Maps macOS native menu item IDs (in `src-tauri/src/commands/app.rs`) to the
 * Office shortcut catalog binding IDs that own their effective keyboard chord.
 *
 * Lifecycle items (`quit-app`, `close-window`) are intentionally excluded so
 * `Cmd+Q` and `Cmd+Shift+W` close/quit protection can never be overwritten.
 */
export const NATIVE_MENU_SHORTCUT_BINDINGS: Readonly<Record<string, string>> = {
  'open-file': 'file.open',
  save: 'file.save',
  'save-as': 'file.saveAs',
  print: 'file.print',
  'reset-zoom': 'view.zoomReset',
  'zoom-in': 'view.zoomIn',
  'zoom-out': 'view.zoomOut',
}

/**
 * Complete ordered list of all non-lifecycle macOS native menu item IDs with
 * accelerators (both catalog-backed and app-level). Matches
 * `SYNCABLE_NATIVE_MENU_IDS` in `src-tauri/src/commands/app.rs`.
 */
export const ALL_SYNCABLE_NATIVE_MENU_IDS: readonly string[] = [
  'open-file',
  'open-folder',
  'save',
  'save-as',
  'print',
  'reload',
  'reset-zoom',
  'zoom-in',
  'zoom-out',
  'toggle-fullscreen',
  'run-multi-agent',
] as const

const STATIC_NATIVE_MENU_DEFAULTS: Readonly<Record<string, string>> = Object.fromEntries(
  STATIC_NATIVE_MENU_SHORTCUT_BINDINGS.map((binding) => [binding.menuId, binding.defaultChord]),
)

const TAURI_KEY_NAMES: Readonly<Record<string, string>> = {
  ' ': 'Space',
  '+': 'Plus',
  '=': '=',
  '-': '-',
  tab: 'Tab',
  enter: 'Enter',
  escape: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  arrowup: 'Up',
  arrowdown: 'Down',
  arrowleft: 'Left',
  arrowright: 'Right',
  insert: 'Insert',
}

function formatKeyForTauriAccelerator(normalizedKey: string): string | null {
  if (!normalizedKey) return null
  const mapped = TAURI_KEY_NAMES[normalizedKey]
  if (mapped) return mapped
  if (/^f([1-9]|1\d|2[0-4])$/i.test(normalizedKey)) {
    return normalizedKey.toUpperCase()
  }
  if (normalizedKey.length === 1) {
    return normalizedKey.toUpperCase()
  }
  return null
}

/**
 * Converts a frontend Office shortcut chord (e.g. `Ctrl+Alt+R`, `Ctrl+=`,
 * `Ctrl+Shift+S`) into a Tauri/muda native menu accelerator string
 * (`CmdOrCtrl+Alt+R`, `CmdOrCtrl+=`, `CmdOrCtrl+Shift+S`).
 *
 * Returns `null` when the chord is empty, unbound, or cannot be represented as
 * a native accelerator.
 */
export function chordToNativeAccelerator(chord: string | null | undefined): string | null {
  if (typeof chord !== 'string' || !chord.trim()) return null
  try {
    const parsed = parseChord(chord)
    const keyToken = formatKeyForTauriAccelerator(parsed.key)
    if (!keyToken) return null

    const parts: string[] = []
    if (parsed.ctrl) parts.push('CmdOrCtrl')
    if (parsed.alt) parts.push('Alt')
    if (parsed.shift) parts.push('Shift')
    parts.push(keyToken)
    return parts.join('+')
  } catch {
    return null
  }
}

/**
 * Builds the `menuItemId -> accelerator | null` payload for
 * `sync_native_menu_accelerators` from the Office shortcut catalog, active
 * user overrides, and app-level non-lifecycle native menu bindings. An explicit
 * empty override (`""`) or unparseable chord maps to `null` so the native menu
 * item's accelerator is cleared.
 */
export function buildNativeMenuAccelerators(
  overrides: Readonly<Record<string, string | null | undefined>> = getChordOverrides(),
): Record<string, string | null> {
  const result: Record<string, string | null> = {}
  for (const menuId of ALL_SYNCABLE_NATIVE_MENU_IDS) {
    const bindingId = NATIVE_MENU_SHORTCUT_BINDINGS[menuId]
    if (bindingId) {
      const binding = getBindingById(bindingId)
      if (!binding) {
        result[menuId] = null
        continue
      }
      if (Object.prototype.hasOwnProperty.call(overrides, bindingId)) {
        const override = overrides[bindingId]
        result[menuId] = chordToNativeAccelerator(override)
      } else {
        result[menuId] = chordToNativeAccelerator(binding.defaultChord)
      }
    } else if (menuId in STATIC_NATIVE_MENU_DEFAULTS) {
      result[menuId] = chordToNativeAccelerator(STATIC_NATIVE_MENU_DEFAULTS[menuId])
    } else {
      result[menuId] = null
    }
  }
  return result
}

/**
 * Builds a suspension payload that clears all non-lifecycle macOS native menu
 * accelerators while leaving lifecycle items (`quit-app`, `close-window`)
 * untouched so `NSMenu.performKeyEquivalent:` does not intercept keys while
 * recording a shortcut.
 */
export function buildSuspendedNativeMenuAccelerators(): Record<string, null> {
  const result: Record<string, null> = {}
  for (const menuId of ALL_SYNCABLE_NATIVE_MENU_IDS) {
    result[menuId] = null
  }
  return result
}

let nativeMenuAcceleratorsSuspended = false
const nativeMenuSuspensionListeners = new Set<(suspended: boolean) => void>()

export function isNativeMenuAcceleratorsSuspended(): boolean {
  return nativeMenuAcceleratorsSuspended
}

/**
 * Idempotently suspends or restores non-lifecycle macOS native menu
 * accelerators. Returns `true` when the suspension state actually changed.
 */
export function setNativeMenuAcceleratorsSuspended(suspended: boolean): boolean {
  const next = Boolean(suspended)
  if (nativeMenuAcceleratorsSuspended === next) return false
  nativeMenuAcceleratorsSuspended = next
  for (const listener of nativeMenuSuspensionListeners) {
    listener(nativeMenuAcceleratorsSuspended)
  }
  return true
}

export function subscribeNativeMenuSuspension(
  listener: (suspended: boolean) => void,
): () => void {
  nativeMenuSuspensionListeners.add(listener)
  return () => {
    nativeMenuSuspensionListeners.delete(listener)
  }
}

export function buildEffectiveNativeMenuAccelerators(
  overrides: Readonly<Record<string, string | null | undefined>> = getChordOverrides(),
  suspended: boolean = nativeMenuAcceleratorsSuspended,
): Record<string, string | null> {
  return suspended
    ? buildSuspendedNativeMenuAccelerators()
    : buildNativeMenuAccelerators(overrides)
}
