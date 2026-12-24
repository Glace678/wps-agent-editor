export interface NotepadHistoryEntry {
  readonly text: string
  readonly start: number
  readonly end: number
  readonly at: number
}

/** Immutable entries let open tabs share an undo snapshot until the next edit. */
export interface NotepadHistorySnapshot {
  readonly entries: readonly NotepadHistoryEntry[]
  readonly position: number
  readonly characters: number
}

export function initialNotepadHistory(text: string): NotepadHistorySnapshot {
  return { entries: [{ text, start: 0, end: 0, at: 0 }], position: 0, characters: text.length }
}

export class NotepadHistory {
  private state: NotepadHistorySnapshot = { entries: [], position: -1, characters: 0 }

  constructor(private readonly characterBudget = 20_000_000, private readonly coalesceMs = 600) {}

  get snapshot() { return this.state }
  get current() { return this.state.entries[this.state.position] }
  get canUndo() { return this.state.position > 0 }
  get canRedo() { return this.state.position < this.state.entries.length - 1 }

  restore(state: NotepadHistorySnapshot) { this.state = state }
  reset(text: string) { this.restore(initialNotepadHistory(text)) }

  record(text: string, start: number, end: number, now = Date.now()) {
    const previous = this.state
    let characters = previous.characters
    const next = previous.entries.slice(0, previous.position + 1)
    for (let i = next.length; i < previous.entries.length; i++) characters -= previous.entries[i].text.length

    const last = next[next.length - 1]
    if (last && now - last.at <= this.coalesceMs) {
      characters -= last.text.length
      // Coalescing keeps the burst's original caret and timestamp, but must not mutate a saved tab snapshot.
      next[next.length - 1] = { ...last, text }
    } else {
      next.push({ text, start, end, at: now })
    }

    characters += text.length
    let drop = 0
    while (characters > this.characterBudget && drop + 1 < next.length) {
      characters -= next[drop++].text.length
    }
    const entries = drop ? next.slice(drop) : next
    this.state = { entries, position: entries.length - 1, characters }
  }

  move(offset: -1 | 1) {
    const position = this.state.position + offset
    const entry = this.state.entries[position]
    if (!entry) return undefined
    this.state = { ...this.state, position }
    return entry
  }
}
