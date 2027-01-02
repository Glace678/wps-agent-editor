export interface WordTransactionRecord {
  docChanged: boolean
  isAgent: boolean
  addToHistory?: unknown
}

export interface WordTransactionBatch {
  count: number
  hasDocChange: boolean
  hasAgentDocChange: boolean
  hasUserDocChange: boolean
}

export interface WordTransactionContext {
  isReady: boolean
  isArmed: boolean
}

export interface WordTransactionOutcome {
  shouldArm: boolean
  batch: WordTransactionBatch | null
}

export interface WordEditorUpdateContext {
  isReady: boolean
  isArmed: boolean
  isAgentMutating: boolean
  /**
   * Optional content fingerprint of the current ProseMirror document.
   * When provided alongside a baseline fingerprint, undo/rollback back to the
   * saved baseline clears dirty state even though `_editEpoch` advanced.
   */
  docFingerprint?: string | null
}

export interface WordEditorUpdateResult {
  armed: boolean
  hasDocChange: boolean
  shouldMarkDirty: boolean
  shouldMarkUserEdit: boolean
  editEpoch: number
  isDirty: boolean
}

interface WordSaveSnapshot {
  fingerprint: string | null
  externalMutationEpoch: number
}

interface DualHash {
  h1: number
  h2: number
}

function hashStep(state: DualHash, value: number): void {
  state.h1 = Math.imul(state.h1 ^ value, 0x01000193)
  state.h2 = Math.imul(state.h2 ^ ((value + 0x9e3779b9) | 0), 0x85ebca6b)
}

function hashString(state: DualHash, value: string): void {
  hashStep(state, 0x53)
  hashStep(state, value.length)
  for (let i = 0; i < value.length; i += 1) {
    hashStep(state, value.charCodeAt(i))
  }
}

function hashUnknown(state: DualHash, value: unknown): void {
  if (value === null) {
    hashStep(state, 0x01)
    return
  }
  if (value === undefined) {
    hashStep(state, 0x02)
    return
  }
  switch (typeof value) {
    case 'boolean':
      hashStep(state, value ? 0x03 : 0x04)
      return
    case 'number':
      hashStep(state, 0x05)
      if (Number.isNaN(value)) {
        hashStep(state, 0x7ff80000)
      } else if (!Number.isFinite(value)) {
        hashStep(state, value > 0 ? 0x7ff00000 : -0x7ff00000)
      } else if (Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff) {
        hashStep(state, value | 0)
      } else {
        hashString(state, String(value))
      }
      return
    case 'string':
      hashString(state, value)
      return
    case 'object': {
      if (Array.isArray(value)) {
        hashStep(state, 0x06)
        hashStep(state, value.length)
        for (let i = 0; i < value.length; i += 1) {
          hashUnknown(state, value[i])
        }
        hashStep(state, 0x07)
        return
      }
      const record = value as Record<string, unknown>
      const keys = Object.keys(record).sort()
      hashStep(state, 0x08)
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]
        const field = record[key]
        if (field === undefined) continue
        hashString(state, key)
        hashUnknown(state, field)
      }
      hashStep(state, 0x09)
      return
    }
    default:
      hashStep(state, 0x0a)
  }
}

interface CachedNodeHash {
  readonly h1: number
  readonly h2: number
}

interface ProseMirrorMarkLike {
  type?: { name?: string }
  attrs?: Record<string, unknown>
}

interface ProseMirrorNodeLike {
  type?: { name?: string }
  text?: string
  attrs?: Record<string, unknown>
  marks?: readonly ProseMirrorMarkLike[]
  childCount?: number
  child?: (index: number) => ProseMirrorNodeLike
  toJSON?: () => unknown
}

const nodeHashCache = new WeakMap<ProseMirrorNodeLike, CachedNodeHash>()
const attrsHashCache = new WeakMap<object, CachedNodeHash>()

function isProseMirrorNodeLike(value: unknown): value is ProseMirrorNodeLike {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const candidate = value as ProseMirrorNodeLike
  if (typeof candidate.type?.name !== 'string') {
    return false
  }
  const hasChildAccessor =
    typeof candidate.childCount === 'number' && typeof candidate.child === 'function'
  const hasText = typeof candidate.text === 'string'
  return hasChildAccessor || hasText
}

function hasToJsonMethod(value: unknown): value is { toJSON: () => unknown } {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  return typeof (value as { toJSON?: unknown }).toJSON === 'function'
}

const NON_SEMANTIC_NODE_ATTR_KEYS = new Set([
  'sdBlockRev',
])

function computeAttrsHash(attrs: object): CachedNodeHash {
  const cached = attrsHashCache.get(attrs)
  if (cached !== undefined) {
    return cached
  }
  const state: DualHash = { h1: 0x811c9dc5 | 0, h2: 0x9e3779b1 | 0 }
  const record = attrs as Record<string, unknown>
  const hasEmptyInlineRunKeys =
    Array.isArray(record.runPropertiesInlineKeys) &&
    record.runPropertiesInlineKeys.length === 0 &&
    record.runPropertiesOverrideKeys == null
  const keys = Object.keys(record).sort()
  hashStep(state, 0x08)
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    if (NON_SEMANTIC_NODE_ATTR_KEYS.has(key)) continue
    const field = key === 'runProperties' && hasEmptyInlineRunKeys ? null : record[key]
    if (field === undefined) continue
    hashString(state, key)
    hashUnknown(state, field)
  }
  hashStep(state, 0x09)
  const result: CachedNodeHash = { h1: state.h1, h2: state.h2 }
  attrsHashCache.set(attrs, result)
  return result
}

function computeNodeHash(node: ProseMirrorNodeLike): CachedNodeHash {
  const cached = nodeHashCache.get(node)
  if (cached !== undefined) {
    return cached
  }
  const state: DualHash = { h1: 0x811c9dc5 | 0, h2: 0x9e3779b1 | 0 }
  hashStep(state, 0x11)
  hashString(state, node.type?.name ?? '')
  if (typeof node.text === 'string') {
    hashStep(state, 0x12)
    hashString(state, node.text)
  }
  if (node.attrs && typeof node.attrs === 'object') {
    const attrsHash = computeAttrsHash(node.attrs)
    hashStep(state, 0x13)
    hashStep(state, attrsHash.h1)
    hashStep(state, attrsHash.h2)
  }
  if (Array.isArray(node.marks) && node.marks.length > 0) {
    hashStep(state, 0x14)
    hashStep(state, node.marks.length)
    for (let i = 0; i < node.marks.length; i += 1) {
      const mark = node.marks[i]
      hashString(state, mark?.type?.name ?? '')
      if (mark?.attrs && typeof mark.attrs === 'object') {
        const markAttrsHash = computeAttrsHash(mark.attrs)
        hashStep(state, markAttrsHash.h1)
        hashStep(state, markAttrsHash.h2)
      }
    }
  }
  if (typeof node.childCount === 'number' && typeof node.child === 'function') {
    hashStep(state, 0x15)
    hashStep(state, node.childCount)
    for (let i = 0; i < node.childCount; i += 1) {
      const child = node.child(i)
      if (isProseMirrorNodeLike(child)) {
        const childHash = computeNodeHash(child)
        hashStep(state, childHash.h1)
        hashStep(state, childHash.h2)
      } else {
        hashUnknown(state, child)
      }
    }
  }
  hashStep(state, 0x16)
  const result: CachedNodeHash = { h1: state.h1, h2: state.h2 }
  nodeHashCache.set(node, result)
  return result
}

/**
 * Computes a deterministic 64-bit content fingerprint for a ProseMirror doc node
 * (or JSON-serializable doc snapshot). Returns `null` when no doc is available.
 */
export function fingerprintWordDoc(doc: unknown): string | null {
  if (doc === null || doc === undefined) {
    return null
  }
  let hash: CachedNodeHash
  if (isProseMirrorNodeLike(doc)) {
    hash = computeNodeHash(doc)
  } else {
    const state: DualHash = { h1: 0x811c9dc5 | 0, h2: 0x9e3779b1 | 0 }
    if (hasToJsonMethod(doc)) {
      hashUnknown(state, doc.toJSON())
    } else {
      hashUnknown(state, doc)
    }
    hash = { h1: state.h1, h2: state.h2 }
  }
  const hi = (hash.h1 >>> 0).toString(16).padStart(8, '0')
  const lo = (hash.h2 >>> 0).toString(16).padStart(8, '0')
  return `w64:${hi}:${lo}`
}

/**
 * Pure, framework-free dirty-state tracker for WordEditor.
 *
 * Tracks edit/saved epochs AND optional content fingerprints across async saves,
 * accumulates multiple ProseMirror transactions before a single `onEditorUpdate`,
 * arms dirty detection when an AI mutation modifies the document during the
 * post-`onReady` settle window, and clears dirty state when undo or rollback
 * restores the saved baseline content.
 */
export class WordDirtyState {
  private _editEpoch = 0
  private _savedEpoch = 0
  private _externalMutationEpoch = 0
  private _savedExternalMutationEpoch = 0
  private _savedFingerprint: string | null = null
  private _currentFingerprint: string | null = null
  private _saveSnapshots = new Map<number, WordSaveSnapshot>()
  private _pendingBatch: WordTransactionBatch | null = null

  get editEpoch(): number {
    return this._editEpoch
  }

  get savedEpoch(): number {
    return this._savedEpoch
  }

  get savedFingerprint(): string | null {
    return this._savedFingerprint
  }

  get currentFingerprint(): string | null {
    return this._currentFingerprint
  }

  get pendingBatch(): WordTransactionBatch | null {
    return this._pendingBatch
  }

  reset(): void {
    this._editEpoch = 0
    this._savedEpoch = 0
    this._externalMutationEpoch = 0
    this._savedExternalMutationEpoch = 0
    this._savedFingerprint = null
    this._currentFingerprint = null
    this._saveSnapshots.clear()
    this._pendingBatch = null
  }

  setBaselineFingerprint(fingerprint: string | null): void {
    this._savedFingerprint = fingerprint
    this._currentFingerprint = fingerprint
  }

  syncContentFingerprint(fingerprint: string | null): void {
    if (fingerprint === null) return
    this._currentFingerprint = fingerprint
  }

  recordTransaction(
    tx: WordTransactionRecord,
    context: WordTransactionContext,
  ): WordTransactionOutcome {
    const shouldArm = !context.isArmed && context.isReady && tx.docChanged && tx.isAgent
    if (!context.isArmed && !shouldArm) {
      return { shouldArm: false, batch: null }
    }

    if (shouldArm || !this._pendingBatch) {
      this._pendingBatch = {
        count: 0,
        hasDocChange: false,
        hasAgentDocChange: false,
        hasUserDocChange: false,
      }
    }

    const batch = this._pendingBatch
    batch.count += 1
    if (tx.docChanged) {
      batch.hasDocChange = true
      if (tx.isAgent) {
        batch.hasAgentDocChange = true
      } else if (tx.addToHistory !== false) {
        batch.hasUserDocChange = true
      }
    }

    return { shouldArm, batch }
  }

  /**
   * Records a non-ProseMirror document mutation (e.g. SuperDoc comments store
   * add/update/delete/resolve/accept/reject events) so dirty-probe and async
   * save epoch tracking stay consistent with body edits.
   */
  recordExternalMutation(): number {
    this._editEpoch += 1
    this._externalMutationEpoch += 1
    return this._editEpoch
  }

  consumeEditorUpdate(context: WordEditorUpdateContext): WordEditorUpdateResult {
    const batch = this._pendingBatch
    this._pendingBatch = null

    const armedByEmptyAgentUpdate =
      !context.isArmed && context.isReady && !batch && context.isAgentMutating
    const armed = context.isArmed || armedByEmptyAgentUpdate

    if (!armed) {
      return {
        armed: false,
        hasDocChange: false,
        shouldMarkDirty: false,
        shouldMarkUserEdit: false,
        editEpoch: this._editEpoch,
        isDirty: this.isDirty(),
      }
    }

    // Preserve the fallback where an armed `onEditorUpdate` without a preceding
    // `onTransaction` is treated as a document change.
    const hasDocChange = batch ? batch.hasDocChange : true
    const shouldMarkUserEdit = batch
      ? batch.hasUserDocChange
      : !context.isAgentMutating

    if (hasDocChange) {
      this._editEpoch += 1
    }
    if (context.docFingerprint !== undefined && context.docFingerprint !== null) {
      this._currentFingerprint = context.docFingerprint
    }

    const dirty = this.isDirty()
    return {
      armed: true,
      hasDocChange,
      shouldMarkDirty: hasDocChange && dirty,
      shouldMarkUserEdit,
      editEpoch: this._editEpoch,
      isDirty: dirty,
    }
  }

  captureSaveEpoch(saveFingerprint?: string | null): number {
    if (saveFingerprint !== undefined && saveFingerprint !== null) {
      this._currentFingerprint = saveFingerprint
    }
    const epoch = this._editEpoch
    this._saveSnapshots.set(epoch, {
      fingerprint: this._currentFingerprint,
      externalMutationEpoch: this._externalMutationEpoch,
    })
    return epoch
  }

  hasEditsSince(saveEpoch: number, currentFingerprint?: string | null): boolean {
    if (currentFingerprint !== undefined && currentFingerprint !== null) {
      this._currentFingerprint = currentFingerprint
    }
    if (this._pendingBatch?.hasDocChange) {
      return true
    }
    const snapshot = this._saveSnapshots.get(saveEpoch)
    if (snapshot && this._externalMutationEpoch !== snapshot.externalMutationEpoch) {
      return true
    }
    if (this._editEpoch === saveEpoch) {
      return false
    }
    if (snapshot && snapshot.fingerprint !== null && this._currentFingerprint !== null) {
      return this._currentFingerprint !== snapshot.fingerprint
    }
    return true
  }

  completeSave(saveEpoch: number, currentFingerprint?: string | null): boolean {
    const snapshot = this._saveSnapshots.get(saveEpoch)
    if (this.hasEditsSince(saveEpoch, currentFingerprint)) {
      if (snapshot && snapshot.fingerprint !== null) {
        // The written snapshot is now on disk; update the saved baseline so
        // undoing the in-flight edits back to that snapshot restores clean state.
        this._savedFingerprint = snapshot.fingerprint
        this._savedExternalMutationEpoch = snapshot.externalMutationEpoch
      }
      return false
    }
    this._savedEpoch = this._editEpoch
    const nextSavedFingerprint = this._currentFingerprint ?? snapshot?.fingerprint ?? null
    if (nextSavedFingerprint !== null) {
      this._savedFingerprint = nextSavedFingerprint
    }
    this._savedExternalMutationEpoch = snapshot
      ? snapshot.externalMutationEpoch
      : this._externalMutationEpoch
    for (const key of this._saveSnapshots.keys()) {
      if (key <= saveEpoch) {
        this._saveSnapshots.delete(key)
      }
    }
    return true
  }

  isDirty(): boolean {
    if (this._pendingBatch?.hasDocChange) {
      return true
    }
    if (this._externalMutationEpoch !== this._savedExternalMutationEpoch) {
      return true
    }
    if (this._savedFingerprint !== null && this._currentFingerprint !== null) {
      return this._currentFingerprint !== this._savedFingerprint
    }
    return this._editEpoch !== this._savedEpoch
  }
}

export function createWordDirtyState(): WordDirtyState {
  return new WordDirtyState()
}

export const MUTATING_COMMENT_EVENTS: ReadonlySet<string> = new Set([
  'add',
  'new',
  'update',
  'deleted',
  'resolved',
  'change-accepted',
  'change-rejected',
])

export interface WordCommentEventPayload {
  type?: unknown
  comment?: {
    trackedChange?: unknown
    trackedChangeType?: unknown
    parentCommentId?: unknown
    trackedChangeParentId?: unknown
  } | null
}

function hasNonEmptyCommentId(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0
  if (typeof value === 'number') return Number.isFinite(value)
  return false
}

/**
 * Returns `true` when a SuperDoc `comments-update` event represents an external
 * comment-store mutation (standalone comments or independent text replies to
 * tracked-change bubbles) rather than a tracked-change mirror bubble synced
 * from ProseMirror.
 */
export function isExternalCommentMutationEvent(
  commentEvent?: WordCommentEventPayload | null,
): boolean {
  const eventType = typeof commentEvent?.type === 'string' ? commentEvent.type : ''
  if (!MUTATING_COMMENT_EVENTS.has(eventType)) return false

  const comment = commentEvent?.comment
  if (!comment || typeof comment !== 'object') {
    return true
  }

  if (comment.trackedChange === true) {
    return false
  }

  const hasTrackedChangeType =
    typeof comment.trackedChangeType === 'string' && comment.trackedChangeType.trim().length > 0
  if (hasTrackedChangeType) {
    const isIndependentReply =
      hasNonEmptyCommentId(comment.parentCommentId) ||
      hasNonEmptyCommentId(comment.trackedChangeParentId)
    if (!isIndependentReply) {
      return false
    }
  }

  return true
}

