import { OFFICE_SHORTCUT_CATALOG } from './catalog'
import type {
  CapturedShortcutChord,
  KeyEventLike,
  OfficeActionId,
  ParsedChord,
  ShortcutBinding,
  ShortcutContext,
  ShortcutModifier,
} from './types'

/** Normalize event key to a comparable token (case-insensitive letters). */
export function normalizeEventKey(event: KeyEventLike): string {
  const raw = event.key
  if (raw === ' ') return ' '
  if (raw === 'Spacebar') return ' '

  // Numpad / layout-stable codes for zoom and digits
  if (event.code === 'NumpadAdd' || raw === '+') return '+'
  if (event.code === 'NumpadSubtract' || raw === '-' || raw === '_') return '-'
  if (event.code === 'Equal' || raw === '=') return '='
  if (event.code === 'Numpad0' || event.code === 'Digit0') {
    if (raw === '0' || event.code === 'Numpad0' || event.code === 'Digit0') return '0'
  }

  if (raw.length === 1) return raw.toLowerCase()

  const lower = raw.toLowerCase()
  // Function keys, Delete, Tab, Escape, etc.
  return lower
}

const MAX_PARSED_CHORD_CACHE_SIZE = 512
const parsedChordCache = new Map<string, ParsedChord>()

/**
 * Parse Office-style chords like "Ctrl+S", "Ctrl++", "Ctrl+Shift+Z", "Alt+F4".
 * Note: naive split('+') breaks on "Ctrl++" (trailing Plus) — peel modifiers instead.
 */
export function parseChord(chord: string): ParsedChord {
  // Entry type guard: storage may feed in non-string / empty values.
  if (typeof chord !== 'string' || chord.trim().length === 0) {
    throw new TypeError('parseChord requires a non-empty chord string')
  }
  const cached = parsedChordCache.get(chord)
  if (cached) return cached

  let rest = chord
    .trim()
    .replace(/CmdOrCtrl/gi, 'Ctrl')
    .replace(/Control/gi, 'Ctrl')
    .replace(/Command/gi, 'Ctrl')
    .replace(/Meta/gi, 'Ctrl')
    .replace(/Option/gi, 'Alt')

  let ctrl = false
  let alt = false
  let shift = false

  // Peel leading Modifier+ segments so "Ctrl++" leaves key "+"
  const modRe = /^(Ctrl|Cmd|Alt|Shift)\+/i
  while (modRe.test(rest)) {
    const match = rest.match(modRe)!
    const mod = match[1].toLowerCase()
    if (mod === 'ctrl' || mod === 'cmd') ctrl = true
    else if (mod === 'alt') alt = true
    else if (mod === 'shift') shift = true
    rest = rest.slice(match[0].length)
  }

  let key = rest
  // "Ctrl+" with nothing after last peel shouldn't happen; bare trailing plus
  if (key === '' && chord.trim().endsWith('+')) key = '+'

  const p = key.toLowerCase()
  if (p === 'space' || p === 'spacebar') key = ' '
  else if (p === 'del' || p === 'delete') key = 'delete'
  else if (p === 'esc' || p === 'escape') key = 'escape'
  else if (p === 'plus') key = '+'
  else if (p === 'minus') key = '-'
  else if (p === 'equals') key = '='
  else if (p === 'tab') key = 'tab'
  else if (key.length === 1) key = key.toLowerCase()
  else key = p

  const parsed = Object.freeze({ ctrl, alt, shift, key })
  if (parsedChordCache.size >= MAX_PARSED_CHORD_CACHE_SIZE) {
    parsedChordCache.clear()
  }
  parsedChordCache.set(chord, parsed)
  return parsed
}

/**
 * Match a keyboard event against a chord string.
 * Ctrl and Meta (Cmd) are treated equivalently (Office-like cross-platform).
 * Letter keys are case-insensitive.
 */
export function matchKeyEvent(event: KeyEventLike, chord: string): boolean {
  const parsed = parseChord(chord)
  const ctrlOrMeta = event.ctrlKey || event.metaKey
  if (parsed.ctrl !== ctrlOrMeta) return false
  if (parsed.alt !== event.altKey) return false

  const eventKey = normalizeEventKey(event)
  // The main-keyboard "+" is physically Shift+= on common layouts. Treat that
  // required Shift as part of the plus key itself, not as an extra chord modifier.
  const shiftedMainKeyboardPlus =
    parsed.key === '+' &&
    event.shiftKey &&
    (eventKey === '+' || event.code === 'Equal')
  if (parsed.shift !== event.shiftKey && !shiftedMainKeyboardPlus) return false

  // Zoom: Ctrl+= and Ctrl++ both produce various key values
  if (parsed.key === '+' || parsed.key === '=') {
    return (
      eventKey === '+'
      || eventKey === '='
      || event.code === 'NumpadAdd'
      || event.code === 'Equal'
    )
  }
  if (parsed.key === '-') {
    return eventKey === '-' || event.code === 'NumpadSubtract' || event.code === 'Minus'
  }
  if (parsed.key === '0') {
    return eventKey === '0' || event.code === 'Digit0' || event.code === 'Numpad0'
  }

  return eventKey === parsed.key
}

export function formatChordDisplay(chord: string): string {
  return chord
    .replace(/CmdOrCtrl/gi, 'Ctrl')
    .replace(/Control/gi, 'Ctrl')
    .replace(/Meta/gi, 'Ctrl')
}

const SHORTCUT_MODIFIER_ORDER: readonly ShortcutModifier[] = ['Ctrl', 'Alt', 'Shift']
const MODIFIER_EVENT_KEYS = new Set(['Control', 'Meta', 'Alt', 'AltGraph', 'Shift'])
const IGNORED_CAPTURE_KEYS = new Set(['dead', 'process', 'unidentified', 'compose'])

function orderedModifiers(modifiers: ReadonlySet<ShortcutModifier>): ShortcutModifier[] {
  return SHORTCUT_MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier))
}

function capturedKeyLabel(event: KeyEventLike): string | null {
  const normalized = normalizeEventKey(event)
  if (!normalized || IGNORED_CAPTURE_KEYS.has(normalized)) return null
  if (normalized === ' ') return 'Space'

  const specialKeys: Record<string, string> = {
    backspace: 'Backspace',
    delete: 'Delete',
    end: 'End',
    enter: 'Enter',
    escape: 'Escape',
    home: 'Home',
    insert: 'Insert',
    pageup: 'PageUp',
    pagedown: 'PageDown',
    tab: 'Tab',
    arrowup: 'ArrowUp',
    arrowdown: 'ArrowDown',
    arrowleft: 'ArrowLeft',
    arrowright: 'ArrowRight',
  }
  if (specialKeys[normalized]) return specialKeys[normalized]
  if (/^f\d{1,2}$/.test(normalized)) return normalized.toUpperCase()
  if (normalized.length === 1 && /[a-z]/i.test(normalized)) {
    return normalized.toUpperCase()
  }
  return normalized
}

/** Convert successive keydown events into the chord format consumed at runtime. */
export function captureShortcutChord(
  event: KeyEventLike,
  latchedModifiers: readonly ShortcutModifier[] = [],
): CapturedShortcutChord | null {
  const modifiers = new Set<ShortcutModifier>(latchedModifiers)
  if (event.ctrlKey || event.metaKey || event.key === 'Control' || event.key === 'Meta') {
    modifiers.add('Ctrl')
  }
  if (event.altKey || event.key === 'Alt' || event.key === 'AltGraph') {
    modifiers.add('Alt')
  }
  if (event.shiftKey || event.key === 'Shift') modifiers.add('Shift')

  if (MODIFIER_EVENT_KEYS.has(event.key)) {
    const ordered = orderedModifiers(modifiers)
    return { chord: ordered.join('+'), complete: false, modifiers: ordered }
  }

  const key = capturedKeyLabel(event)
  if (!key) return null

  // On common layouts the Shift used to type "+" belongs to the key itself.
  if (key === '+' && event.code === 'Equal') modifiers.delete('Shift')

  const ordered = orderedModifiers(modifiers)
  return {
    chord: [...ordered, key].join('+'),
    complete: true,
    modifiers: ordered,
  }
}

export function areShortcutChordsEquivalent(left: string, right: string): boolean {
  const a = parseChord(left)
  const b = parseChord(right)
  return a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.key === b.key
}

function representativeEventsForChord(chord: string): KeyEventLike[] {
  const parsed = parseChord(chord)
  const makeEvent = (key: string, shiftKey: boolean, code?: string): KeyEventLike => ({
    key,
    code,
    ctrlKey: parsed.ctrl,
    metaKey: false,
    altKey: parsed.alt,
    shiftKey,
  })

  let candidates: KeyEventLike[]
  if (parsed.key === '+' || parsed.key === '=') {
    candidates = [
      makeEvent('=', false, 'Equal'),
      makeEvent('+', true, 'Equal'),
      makeEvent('+', false, 'NumpadAdd'),
    ]
  } else if (parsed.key === '-') {
    candidates = [
      makeEvent('-', false, 'Minus'),
      makeEvent('_', true, 'Minus'),
      makeEvent('-', false, 'NumpadSubtract'),
    ]
  } else if (parsed.key === '0') {
    candidates = [
      makeEvent('0', false, 'Digit0'),
      makeEvent(')', true, 'Digit0'),
      makeEvent('0', false, 'Numpad0'),
    ]
  } else {
    const key = parsed.shift && /^[a-z]$/.test(parsed.key)
      ? parsed.key.toUpperCase()
      : parsed.key
    candidates = [makeEvent(key, parsed.shift)]
  }

  return candidates.filter((event) => matchKeyEvent(event, chord))
}

/** True when at least one real key event can trigger both chord strings. */
export function shortcutChordsConflict(left: string, right: string): boolean {
  const candidates = [
    ...representativeEventsForChord(left),
    ...representativeEventsForChord(right),
  ]
  return candidates.some(
    (event) => matchKeyEvent(event, left) && matchKeyEvent(event, right),
  )
}

export function shortcutContextsOverlap(
  left: readonly (ShortcutContext | 'all')[],
  right: readonly (ShortcutContext | 'all')[],
): boolean {
  if (left.includes('all') || right.includes('all')) return true
  return left.some((context) => right.includes(context))
}

/** Find effective assignments that would invoke a different command in the same scope. */
export function findShortcutConflicts(
  bindingId: string,
  chord: string,
  chordOverrides: Record<string, string> = {},
): ShortcutBinding[] {
  const target = OFFICE_SHORTCUT_CATALOG.find((binding) => binding.id === bindingId)
  if (!target) return []

  return OFFICE_SHORTCUT_CATALOG.filter((binding) => {
    if (binding.id === target.id || binding.actionId === target.actionId) return false
    if (!shortcutContextsOverlap(target.contexts, binding.contexts)) return false
    const effectiveChord = chordOverrides[binding.id] ?? binding.defaultChord
    return shortcutChordsConflict(chord, effectiveChord)
  })
}

export interface ResolveOptions {
  /** Active editor context — filters which bindings can match. */
  context: ShortcutContext | null
  /** Optional per-binding-id chord overrides (from settings). */
  chordOverrides?: Record<string, string>
  /**
   * If true (default), only bindings whose contexts include the active surface
   * (or `all`) can match. Resolution still uses one shared catalog/map.
   */
  filterByContext?: boolean
}

const MOD_CTRL = 1
const MOD_ALT = 2
const MOD_SHIFT = 4

function modifierBitmask(ctrl: boolean, alt: boolean, shift: boolean): number {
  return (ctrl ? MOD_CTRL : 0) | (alt ? MOD_ALT : 0) | (shift ? MOD_SHIFT : 0)
}

interface CompiledBindingEntry {
  readonly binding: ShortcutBinding
  readonly parsed: ParsedChord
  readonly order: number
}

export interface CompiledShortcutIndex {
  /** Indexed by modifier bitmask (0..7), then normalized event key, preserving catalog order. */
  readonly buckets: ReadonlyArray<ReadonlyMap<string, readonly CompiledBindingEntry[]>>
  /** True when at least one effective binding has no modifiers (mask === 0). */
  readonly hasBareKeyBindings: boolean
}

function addToBucket(
  buckets: Array<Map<string, CompiledBindingEntry[]>>,
  mask: number,
  key: string,
  entry: CompiledBindingEntry,
): void {
  const map = buckets[mask]
  let list = map.get(key)
  if (!list) {
    list = []
    map.set(key, list)
  }
  if (list.length === 0 || list[list.length - 1] !== entry) {
    list.push(entry)
  }
}

function parseEffectiveChord(binding: ShortcutBinding, chordOverrides?: Record<string, string>): ParsedChord {
  const override = chordOverrides?.[binding.id]
  if (typeof override === 'string' && override.trim().length > 0) {
    try {
      return parseChord(override)
    } catch {
      // Fall back to default chord if an unvalidated override string cannot be parsed.
    }
  }
  return parseChord(binding.defaultChord)
}

/**
 * Compile OFFICE_SHORTCUT_CATALOG + optional chord overrides into an O(1) lookup table
 * grouped by modifier bitmask and normalized key.
 */
export function compileShortcutIndex(
  chordOverrides?: Record<string, string>,
): CompiledShortcutIndex {
  const buckets: Array<Map<string, CompiledBindingEntry[]>> = Array.from(
    { length: 8 },
    () => new Map<string, CompiledBindingEntry[]>(),
  )
  let hasBareKeyBindings = false

  for (let order = 0; order < OFFICE_SHORTCUT_CATALOG.length; order += 1) {
    const binding = OFFICE_SHORTCUT_CATALOG[order]
    const parsed = parseEffectiveChord(binding, chordOverrides)
    const mask = modifierBitmask(parsed.ctrl, parsed.alt, parsed.shift)
    if (mask === 0) hasBareKeyBindings = true

    const entry: CompiledBindingEntry = { binding, parsed, order }
    addToBucket(buckets, mask, parsed.key, entry)

    // Preserve zoom equivalence: '+' and '=' match each other, and main-keyboard
    // Shift+= produces '+' with shiftKey=true while binding has shift=false.
    if (parsed.key === '+') {
      addToBucket(buckets, mask, '=', entry)
      if (!parsed.shift) {
        const shiftedMask = mask | MOD_SHIFT
        addToBucket(buckets, shiftedMask, '+', entry)
        addToBucket(buckets, shiftedMask, '=', entry)
      }
    } else if (parsed.key === '=') {
      addToBucket(buckets, mask, '+', entry)
    }
  }

  return { buckets, hasBareKeyBindings }
}

const DEFAULT_SHORTCUT_INDEX: CompiledShortcutIndex = compileShortcutIndex()

interface OverridesIndexCacheEntry {
  snapshot: Record<string, string>
  keyCount: number
  index: CompiledShortcutIndex
}

const overridesIndexCache = new WeakMap<Record<string, string>, OverridesIndexCacheEntry>()

function isEmptyOverrides(overrides: Record<string, string> | undefined): boolean {
  if (!overrides) return true
  for (const key in overrides) {
    if (Object.prototype.hasOwnProperty.call(overrides, key)) return false
  }
  return true
}

function getOrCompileShortcutIndex(
  chordOverrides?: Record<string, string>,
): CompiledShortcutIndex {
  if (isEmptyOverrides(chordOverrides)) return DEFAULT_SHORTCUT_INDEX
  const overrides = chordOverrides!
  const cached = overridesIndexCache.get(overrides)
  if (cached) {
    let count = 0
    let same = true
    for (const key in overrides) {
      if (!Object.prototype.hasOwnProperty.call(overrides, key)) continue
      if (overrides[key] !== cached.snapshot[key]) {
        same = false
        break
      }
      count += 1
    }
    if (same && count === cached.keyCount) return cached.index
  }

  const snapshot: Record<string, string> = {}
  let keyCount = 0
  for (const key in overrides) {
    if (!Object.prototype.hasOwnProperty.call(overrides, key)) continue
    snapshot[key] = overrides[key]
    keyCount += 1
  }
  const index = compileShortcutIndex(snapshot)
  overridesIndexCache.set(overrides, { snapshot, keyCount, index })
  return index
}

function entryMatchesContextAndShift(
  entry: CompiledBindingEntry,
  event: KeyEventLike,
  eventKey: string,
  context: ShortcutContext | null,
  filterByContext: boolean,
): boolean {
  if (filterByContext && context) {
    const contexts = entry.binding.contexts
    if (!contexts.includes('all') && !contexts.includes(context)) return false
  }
  if (entry.parsed.shift !== event.shiftKey) {
    // Main-keyboard "+" is physically Shift+= on common layouts.
    const shiftedMainKeyboardPlus =
      entry.parsed.key === '+' &&
      event.shiftKey &&
      (eventKey === '+' || event.code === 'Equal')
    if (!shiftedMainKeyboardPlus) return false
  }
  return true
}

/**
 * Resolve a key event against a pre-compiled shortcut index in O(1) average time.
 * Calls normalizeEventKey(event) at most once per keystroke.
 */
export function resolveActionFromIndex(
  event: KeyEventLike,
  index: CompiledShortcutIndex,
  context: ShortcutContext | null,
  filterByContext = true,
): { actionId: OfficeActionId; binding: ShortcutBinding } | null {
  const mask = modifierBitmask(event.ctrlKey || event.metaKey, event.altKey, event.shiftKey)
  if (mask === 0 && !index.hasBareKeyBindings) return null

  const bucket = index.buckets[mask]
  if (bucket.size === 0) return null

  const eventKey = normalizeEventKey(event)
  const primary = bucket.get(eventKey)
  // Edge case: matchKeyEvent also matches parsed.key === '-' when event.code === 'Minus'
  // even if a non-US layout produced an event.key that did not normalize to '-'.
  const minusFallback =
    event.code === 'Minus' && eventKey !== '-' ? bucket.get('-') : undefined

  if (!primary && !minusFallback) return null

  if (!minusFallback) {
    for (let i = 0; i < primary!.length; i += 1) {
      const entry = primary![i]
      if (entryMatchesContextAndShift(entry, event, eventKey, context, filterByContext)) {
        return { actionId: entry.binding.actionId, binding: entry.binding }
      }
    }
    return null
  }

  if (!primary) {
    for (let i = 0; i < minusFallback.length; i += 1) {
      const entry = minusFallback[i]
      if (entryMatchesContextAndShift(entry, event, eventKey, context, filterByContext)) {
        return { actionId: entry.binding.actionId, binding: entry.binding }
      }
    }
    return null
  }

  // Both primary and minusFallback exist: merge in catalog declaration order.
  let i = 0
  let j = 0
  while (i < primary.length || j < minusFallback.length) {
    const entry =
      j >= minusFallback.length || (i < primary.length && primary[i].order <= minusFallback[j].order)
        ? primary[i++]
        : minusFallback[j++]
    if (entryMatchesContextAndShift(entry, event, eventKey, context, filterByContext)) {
      return { actionId: entry.binding.actionId, binding: entry.binding }
    }
  }
  return null
}

/**
 * Resolve a key event to an action using the shared catalog.
 * Does not branch default chords by editor kind — same registry for all.
 */
export function resolveActionFromEvent(
  event: KeyEventLike,
  options: ResolveOptions,
): { actionId: OfficeActionId; binding: ShortcutBinding } | null {
  const { context, chordOverrides, filterByContext = true } = options
  const index = getOrCompileShortcutIndex(chordOverrides)
  return resolveActionFromIndex(event, index, context, filterByContext)
}

/** Build actionId → defaultChord map (first binding wins) for tests/settings. */
export function getDefaultActionChordMap(): Record<string, string> {
  const map: Record<string, string> = {}
  for (const b of OFFICE_SHORTCUT_CATALOG) {
    if (!(b.actionId in map)) map[b.actionId] = b.defaultChord
  }
  return map
}
