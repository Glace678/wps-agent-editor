export interface NotepadHistoryEntry {
  readonly text: string
  readonly start: number
  readonly end: number
  readonly at: number
}

export interface NotepadHistoryMeta {
  readonly start: number
  readonly end: number
  readonly at: number
}

export interface NotepadHistoryDelta {
  readonly offset: number
  readonly removed: string
  readonly inserted: string
  readonly start: number
  readonly end: number
  readonly at: number
}

/** Immutable delta history lets open tabs share snapshots without duplicating full documents. */
export interface NotepadHistorySnapshot {
  readonly currentText: string
  readonly baseMeta: NotepadHistoryMeta
  readonly deltas: readonly NotepadHistoryDelta[]
  readonly position: number
  readonly characters: number
}

export const DEFAULT_NOTEPAD_HISTORY_CHAR_BUDGET = 2_000_000
export const DEFAULT_TOTAL_NOTEPAD_HISTORY_CHAR_BUDGET = 4_000_000

const EMPTY_META: NotepadHistoryMeta = { start: 0, end: 0, at: 0 }
const V8_SLICED_STRING_MIN_LENGTH = 13
const DETACH_CHUNK_SIZE = 8192

function detachSlicedString(slice: string, sourceLength: number): string {
  const len = slice.length
  if (len < V8_SLICED_STRING_MIN_LENGTH || len === sourceLength) {
    return slice
  }
  if (len <= DETACH_CHUNK_SIZE) {
    const codes = new Array<number>(len)
    for (let i = 0; i < len; i += 1) {
      codes[i] = slice.charCodeAt(i)
    }
    return String.fromCharCode(...codes)
  }
  const chunks: string[] = []
  for (let offset = 0; offset < len; offset += DETACH_CHUNK_SIZE) {
    const end = Math.min(offset + DETACH_CHUNK_SIZE, len)
    const chunkLen = end - offset
    const codes = new Array<number>(chunkLen)
    for (let i = 0; i < chunkLen; i += 1) {
      codes[i] = slice.charCodeAt(offset + i)
    }
    chunks.push(String.fromCharCode(...codes))
  }
  return chunks.join('')
}

function deltaCharacters(delta: NotepadHistoryDelta): number {
  return delta.removed.length + delta.inserted.length
}

function findCommonPrefix(before: string, after: string, limit: number): number {
  if (limit === 0) return 0
  if (before.slice(0, limit) === after.slice(0, limit)) return limit
  let low = 0
  let high = limit
  while (high - low > 32) {
    const mid = (low + high) >>> 1
    if (before.slice(low, mid) === after.slice(low, mid)) {
      low = mid
    } else {
      high = mid
    }
  }
  while (low < high && before.charCodeAt(low) === after.charCodeAt(low)) {
    low += 1
  }
  return low
}

function findCommonSuffix(before: string, after: string, limit: number): number {
  if (limit === 0) return 0
  const bLen = before.length
  const aLen = after.length
  if (before.slice(bLen - limit) === after.slice(aLen - limit)) return limit
  let low = 0
  let high = limit
  while (high - low > 32) {
    const mid = (low + high) >>> 1
    if (before.slice(bLen - mid, bLen - low) === after.slice(aLen - mid, aLen - low)) {
      low = mid
    } else {
      high = mid
    }
  }
  while (low < high && before.charCodeAt(bLen - 1 - low) === after.charCodeAt(aLen - 1 - low)) {
    low += 1
  }
  return low
}

export function computeTextDelta(before: string, after: string): {
  offset: number
  removed: string
  inserted: string
} {
  if (before === after) {
    return { offset: before.length, removed: '', inserted: '' }
  }
  const minLen = Math.min(before.length, after.length)
  const prefix = findCommonPrefix(before, after, minLen)
  const suffix = findCommonSuffix(before, after, minLen - prefix)
  const removed = before.slice(prefix, before.length - suffix)
  const inserted = after.slice(prefix, after.length - suffix)
  return {
    offset: prefix,
    removed: detachSlicedString(removed, before.length),
    inserted: detachSlicedString(inserted, after.length),
  }
}

function applyDeltaForward(text: string, delta: NotepadHistoryDelta): string {
  return text.slice(0, delta.offset) + delta.inserted + text.slice(delta.offset + delta.removed.length)
}

function applyDeltaBackward(text: string, delta: NotepadHistoryDelta): string {
  return text.slice(0, delta.offset) + delta.removed + text.slice(delta.offset + delta.inserted.length)
}

export function initialNotepadHistory(text: string): NotepadHistorySnapshot {
  return {
    currentText: text,
    baseMeta: EMPTY_META,
    deltas: [],
    position: 0,
    characters: 0,
  }
}

export function trimNotepadHistorySnapshot(
  snapshot: NotepadHistorySnapshot,
  maxCharacters: number,
): NotepadHistorySnapshot {
  const cap = Math.max(0, maxCharacters)
  if (snapshot.characters <= cap || snapshot.deltas.length === 0) return snapshot

  let characters = snapshot.characters
  let endIndex = snapshot.deltas.length
  while (characters > cap && endIndex > snapshot.position) {
    endIndex -= 1
    characters -= deltaCharacters(snapshot.deltas[endIndex])
  }

  let startIndex = 0
  let baseMeta = snapshot.baseMeta
  while (characters > cap && startIndex < snapshot.position) {
    const dropped = snapshot.deltas[startIndex]
    startIndex += 1
    characters -= deltaCharacters(dropped)
    baseMeta = { start: dropped.start, end: dropped.end, at: dropped.at }
  }

  const deltas = startIndex === 0 && endIndex === snapshot.deltas.length
    ? snapshot.deltas
    : snapshot.deltas.slice(startIndex, endIndex)
  return {
    currentText: snapshot.currentText,
    baseMeta,
    deltas,
    position: snapshot.position - startIndex,
    characters: Math.max(0, characters),
  }
}

export function enforceAggregateHistoryBudget<T extends { id: string; history: NotepadHistorySnapshot }>(
  tabs: readonly T[],
  activeTabId: string,
  maxTotalCharacters = DEFAULT_TOTAL_NOTEPAD_HISTORY_CHAR_BUDGET,
  activeHistoryCharacters?: number,
): T[] {
  const cap = Math.max(0, maxTotalCharacters)
  let total = 0
  for (const tab of tabs) {
    total += tab.id === activeTabId && activeHistoryCharacters !== undefined
      ? activeHistoryCharacters
      : tab.history.characters
  }
  if (total <= cap) return tabs as T[]

  let excess = total - cap
  let changed = false
  const next = tabs.map((tab) => {
    if (excess <= 0 || tab.id === activeTabId || tab.history.characters === 0) return tab
    const target = Math.max(0, tab.history.characters - excess)
    const trimmed = trimNotepadHistorySnapshot(tab.history, target)
    const freed = tab.history.characters - trimmed.characters
    if (freed <= 0) return tab
    excess -= freed
    changed = true
    return { ...tab, history: trimmed }
  })
  return changed ? next : (tabs as T[])
}

export class NotepadHistory {
  private state: NotepadHistorySnapshot = {
    currentText: '',
    baseMeta: EMPTY_META,
    deltas: [],
    position: -1,
    characters: 0,
  }

  constructor(
    private readonly characterBudget = DEFAULT_NOTEPAD_HISTORY_CHAR_BUDGET,
    private readonly coalesceMs = 600,
  ) {}

  get snapshot() { return this.state }

  get current(): NotepadHistoryEntry | undefined {
    if (this.state.position < 0) return undefined
    const meta = this.state.position === 0
      ? this.state.baseMeta
      : this.state.deltas[this.state.position - 1]
    if (!meta) return undefined
    return {
      text: this.state.currentText,
      start: meta.start,
      end: meta.end,
      at: meta.at,
    }
  }

  get canUndo() { return this.state.position > 0 }
  get canRedo() { return this.state.position >= 0 && this.state.position < this.state.deltas.length }

  restore(state: NotepadHistorySnapshot) { this.state = state }
  reset(text: string) { this.restore(initialNotepadHistory(text)) }

  record(
    text: string,
    start: number,
    end: number,
    now = Date.now(),
    options?: { readonly forceNewEntry?: boolean },
  ) {
    const previous = this.state
    if (previous.position < 0) {
      this.state = {
        currentText: text,
        baseMeta: { start, end, at: now },
        deltas: [],
        position: 0,
        characters: 0,
      }
      return
    }

    let characters = previous.characters
    const keptDeltas = previous.deltas.slice(0, previous.position)
    for (let i = keptDeltas.length; i < previous.deltas.length; i += 1) {
      characters -= deltaCharacters(previous.deltas[i])
    }

    let baseMeta = previous.baseMeta
    const lastMeta = keptDeltas.length > 0 ? keptDeltas[keptDeltas.length - 1] : baseMeta
    const forceNewEntry = options?.forceNewEntry === true

    if (!forceNewEntry && keptDeltas.length > 0 && now - lastMeta.at <= this.coalesceMs) {
      const last = keptDeltas[keptDeltas.length - 1]
      characters -= deltaCharacters(last)
      const prevText = applyDeltaBackward(previous.currentText, last)
      const patch = computeTextDelta(prevText, text)
      // Coalescing keeps the burst's original caret and timestamp, without mutating parked snapshots.
      const coalesced: NotepadHistoryDelta = {
        offset: patch.offset,
        removed: patch.removed,
        inserted: patch.inserted,
        start: last.start,
        end: last.end,
        at: last.at,
      }
      keptDeltas[keptDeltas.length - 1] = coalesced
      characters += deltaCharacters(coalesced)
    } else {
      const patch = computeTextDelta(previous.currentText, text)
      const nextDelta: NotepadHistoryDelta = {
        offset: patch.offset,
        removed: patch.removed,
        inserted: patch.inserted,
        start,
        end,
        at: now,
      }
      keptDeltas.push(nextDelta)
      characters += deltaCharacters(nextDelta)
    }

    let drop = 0
    while (characters > this.characterBudget && drop < keptDeltas.length) {
      const dropped = keptDeltas[drop]
      drop += 1
      characters -= deltaCharacters(dropped)
      baseMeta = { start: dropped.start, end: dropped.end, at: dropped.at }
    }
    const deltas = drop ? keptDeltas.slice(drop) : keptDeltas
    this.state = {
      currentText: text,
      baseMeta,
      deltas,
      position: deltas.length,
      characters: Math.max(0, characters),
    }
  }

  move(offset: -1 | 1): NotepadHistoryEntry | undefined {
    const position = this.state.position + offset
    if (position < 0 || position > this.state.deltas.length) return undefined
    const nextText = offset === -1
      ? applyDeltaBackward(this.state.currentText, this.state.deltas[this.state.position - 1])
      : applyDeltaForward(this.state.currentText, this.state.deltas[this.state.position])
    this.state = {
      ...this.state,
      currentText: nextText,
      position,
    }
    return this.current
  }
}
