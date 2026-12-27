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
}

export interface WordEditorUpdateResult {
  armed: boolean
  hasDocChange: boolean
  shouldMarkDirty: boolean
  shouldMarkUserEdit: boolean
  editEpoch: number
}

/**
 * Pure, framework-free dirty-state tracker for WordEditor.
 *
 * Tracks edit/saved epochs across async saves, accumulates multiple ProseMirror
 * transactions before a single `onEditorUpdate`, and arms dirty detection when
 * an AI mutation modifies the document during the post-`onReady` settle window.
 */
export class WordDirtyState {
  private _editEpoch = 0
  private _savedEpoch = 0
  private _pendingBatch: WordTransactionBatch | null = null

  get editEpoch(): number {
    return this._editEpoch
  }

  get savedEpoch(): number {
    return this._savedEpoch
  }

  get pendingBatch(): WordTransactionBatch | null {
    return this._pendingBatch
  }

  reset(): void {
    this._editEpoch = 0
    this._savedEpoch = 0
    this._pendingBatch = null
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

    return {
      armed: true,
      hasDocChange,
      shouldMarkDirty: hasDocChange,
      shouldMarkUserEdit,
      editEpoch: this._editEpoch,
    }
  }

  captureSaveEpoch(): number {
    return this._editEpoch
  }

  hasEditsSince(saveEpoch: number): boolean {
    return this._editEpoch !== saveEpoch || Boolean(this._pendingBatch?.hasDocChange)
  }

  completeSave(saveEpoch: number): boolean {
    if (this.hasEditsSince(saveEpoch)) {
      return false
    }
    this._savedEpoch = saveEpoch
    return true
  }

  isDirty(): boolean {
    return this._editEpoch !== this._savedEpoch || Boolean(this._pendingBatch?.hasDocChange)
  }
}

export function createWordDirtyState(): WordDirtyState {
  return new WordDirtyState()
}
