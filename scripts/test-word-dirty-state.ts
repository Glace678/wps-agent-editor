/**
 * Unit and structural regression tests for WordEditor dirty-state tracking.
 *
 * Covers:
 * - Async save epoch guarding (mid-save edits keep dirty state)
 * - Startup 500ms settle window (AI edits arm immediately; non-AI init stays clean)
 * - Batched ProseMirror transactions (trailing docChanged: false cannot mask an edit)
 * - Empty-batch fallback on onEditorUpdate
 * - External mutations (e.g. comments-update) advance editEpoch and block stale save clears
 * - Dirty-probe integration via registerDocumentDirtyProbe / hasUnreportedDraft
 * - Conversion saves (target !== filePath), cancelled Save As, and reload resets
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWordDirtyState, fingerprintWordDoc } from '../src/lightweight-office/editors/word-dirty-state'
import { hasUnreportedDraft, registerDocumentDirtyProbe } from '../src/stores/editor.store'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const wordEditorSrc = readFileSync(
  path.join(root, 'src', 'lightweight-office', 'editors', 'WordEditor.tsx'),
  'utf8',
)

let passed = 0
function test(name: string, fn: () => void) {
  try {
    fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

test('trailing docChanged: false transaction does not mask a preceding user edit', () => {
  const state = createWordDirtyState()

  const first = state.recordTransaction(
    { docChanged: true, isAgent: false, addToHistory: true },
    { isReady: true, isArmed: true },
  )
  assert.equal(first.shouldArm, false)
  assert.equal(first.batch?.count, 1)
  assert.equal(first.batch?.hasDocChange, true)
  assert.equal(first.batch?.hasUserDocChange, true)
  assert.equal(first.batch?.hasAgentDocChange, false)

  const trailing = state.recordTransaction(
    { docChanged: false, isAgent: false },
    { isReady: true, isArmed: true },
  )
  assert.equal(trailing.batch?.count, 2)
  assert.equal(trailing.batch?.hasDocChange, true)
  assert.equal(trailing.batch?.hasUserDocChange, true)

  const update = state.consumeEditorUpdate({
    isReady: true,
    isArmed: true,
    isAgentMutating: false,
  })
  assert.equal(update.hasDocChange, true)
  assert.equal(update.shouldMarkDirty, true)
  assert.equal(update.shouldMarkUserEdit, true)
  assert.equal(update.editEpoch, 1)
  assert.equal(state.isDirty(), true)
  assert.equal(state.pendingBatch, null)
})

test('docChanged: false only batch does not mark dirty or increment editEpoch', () => {
  const state = createWordDirtyState()
  state.recordTransaction(
    { docChanged: false, isAgent: false },
    { isReady: true, isArmed: true },
  )
  const update = state.consumeEditorUpdate({
    isReady: true,
    isArmed: true,
    isAgentMutating: false,
  })
  assert.equal(update.hasDocChange, false)
  assert.equal(update.shouldMarkDirty, false)
  assert.equal(update.shouldMarkUserEdit, false)
  assert.equal(update.editEpoch, 0)
  assert.equal(state.isDirty(), false)
})

test('startup AI mutation within 500ms arms tracking and marks dirty without markUserEdit', () => {
  const state = createWordDirtyState()

  // Non-AI initialization updates during the 500ms window stay clean.
  const initNonAi = state.recordTransaction(
    { docChanged: true, isAgent: false },
    { isReady: true, isArmed: false },
  )
  assert.equal(initNonAi.shouldArm, false)
  assert.equal(state.pendingBatch, null)

  // Selection-only AI transaction during the 500ms window does not arm.
  const aiSelectionOnly = state.recordTransaction(
    { docChanged: false, isAgent: true },
    { isReady: true, isArmed: false },
  )
  assert.equal(aiSelectionOnly.shouldArm, false)
  assert.equal(state.pendingBatch, null)

  // Real AI document edit during the 500ms window arms immediately.
  const aiEdit = state.recordTransaction(
    { docChanged: true, isAgent: true },
    { isReady: true, isArmed: false },
  )
  assert.equal(aiEdit.shouldArm, true)
  assert.equal(aiEdit.batch?.hasDocChange, true)
  assert.equal(aiEdit.batch?.hasAgentDocChange, true)
  assert.equal(aiEdit.batch?.hasUserDocChange, false)

  // Trailing non-doc transaction after arming preserves the AI edit.
  state.recordTransaction(
    { docChanged: false, isAgent: false },
    { isReady: true, isArmed: true },
  )

  const update = state.consumeEditorUpdate({
    isReady: true,
    isArmed: true,
    isAgentMutating: true,
  })
  assert.equal(update.armed, true)
  assert.equal(update.hasDocChange, true)
  assert.equal(update.shouldMarkDirty, true)
  assert.equal(update.shouldMarkUserEdit, false)
  assert.equal(update.editEpoch, 1)
  assert.equal(state.isDirty(), true)
})

test('non-AI initialization updates inside 500ms do not leak after timer arms tracking', () => {
  const state = createWordDirtyState()

  // Unarmed normalization transaction arrives without a matching onEditorUpdate.
  state.recordTransaction(
    { docChanged: true, isAgent: false },
    { isReady: true, isArmed: false },
  )
  assert.equal(state.isDirty(), false)

  // 500ms timer expires -> tracking is now armed, and a selection-only update runs.
  state.recordTransaction(
    { docChanged: false, isAgent: false },
    { isReady: true, isArmed: true },
  )
  const update = state.consumeEditorUpdate({
    isReady: true,
    isArmed: true,
    isAgentMutating: false,
  })
  assert.equal(update.shouldMarkDirty, false)
  assert.equal(update.editEpoch, 0)
  assert.equal(state.isDirty(), false)
})

test('onEditorUpdate without preceding onTransaction preserves fallback after initialization', () => {
  const state = createWordDirtyState()

  // Before initialization, non-AI empty update stays clean.
  const preInit = state.consumeEditorUpdate({
    isReady: true,
    isArmed: false,
    isAgentMutating: false,
  })
  assert.equal(preInit.shouldMarkDirty, false)
  assert.equal(state.isDirty(), false)

  // After initialization, empty batch falls back to treating it as a user document change.
  const postInit = state.consumeEditorUpdate({
    isReady: true,
    isArmed: true,
    isAgentMutating: false,
  })
  assert.equal(postInit.hasDocChange, true)
  assert.equal(postInit.shouldMarkDirty, true)
  assert.equal(postInit.shouldMarkUserEdit, true)
  assert.equal(postInit.editEpoch, 1)
  assert.equal(state.isDirty(), true)
})

test('addToHistory: false docChanged edit marks dirty without markUserEdit', () => {
  const state = createWordDirtyState()
  state.recordTransaction(
    { docChanged: true, isAgent: false, addToHistory: false },
    { isReady: true, isArmed: true },
  )
  const update = state.consumeEditorUpdate({
    isReady: true,
    isArmed: true,
    isAgentMutating: false,
  })
  assert.equal(update.shouldMarkDirty, true)
  assert.equal(update.shouldMarkUserEdit, false)
  assert.equal(state.isDirty(), true)
})

test('mid-save edit prevents completeSave from clearing dirty state', () => {
  const state = createWordDirtyState()

  // Initial edit -> epoch 1
  state.recordTransaction({ docChanged: true, isAgent: false }, { isReady: true, isArmed: true })
  state.consumeEditorUpdate({ isReady: true, isArmed: true, isAgentMutating: false })
  assert.equal(state.editEpoch, 1)
  assert.equal(state.savedEpoch, 0)
  assert.equal(state.isDirty(), true)

  // Save starts at epoch 1
  const saveEpoch = state.captureSaveEpoch()
  assert.equal(saveEpoch, 1)

  // Mid-save edit arrives -> epoch 2
  state.recordTransaction({ docChanged: true, isAgent: false }, { isReady: true, isArmed: true })
  state.consumeEditorUpdate({ isReady: true, isArmed: true, isAgentMutating: false })
  assert.equal(state.editEpoch, 2)

  // First save finishes -> must NOT clear dirty or advance savedEpoch
  assert.equal(state.hasEditsSince(saveEpoch), true)
  assert.equal(state.completeSave(saveEpoch), false)
  assert.equal(state.savedEpoch, 0)
  assert.equal(state.isDirty(), true)

  // Subsequent save at epoch 2 finishes with no further edits -> clears dirty
  const secondSaveEpoch = state.captureSaveEpoch()
  assert.equal(secondSaveEpoch, 2)
  assert.equal(state.completeSave(secondSaveEpoch), true)
  assert.equal(state.savedEpoch, 2)
  assert.equal(state.isDirty(), false)
})

test('mid-save transaction not yet flushed by onEditorUpdate still blocks completeSave', () => {
  const state = createWordDirtyState()
  state.recordTransaction({ docChanged: true, isAgent: false }, { isReady: true, isArmed: true })
  state.consumeEditorUpdate({ isReady: true, isArmed: true, isAgentMutating: false })

  const saveEpoch = state.captureSaveEpoch()
  // Transaction arrives mid-save before onEditorUpdate runs
  state.recordTransaction({ docChanged: true, isAgent: false }, { isReady: true, isArmed: true })
  assert.equal(state.hasEditsSince(saveEpoch), true)
  assert.equal(state.completeSave(saveEpoch), false)
  assert.equal(state.isDirty(), true)
})

test('external comment mutations mark dirty and block mid-save clear', () => {
  const state = createWordDirtyState()
  const saveEpoch = state.captureSaveEpoch()
  assert.equal(state.recordExternalMutation(), 1)
  assert.equal(state.isDirty(), true)
  assert.equal(state.hasEditsSince(saveEpoch), true)
  assert.equal(state.completeSave(saveEpoch), false)
  const nextEpoch = state.captureSaveEpoch()
  assert.equal(state.completeSave(nextEpoch), true)
  assert.equal(state.isDirty(), false)
})

test('registerDocumentDirtyProbe reports unsaved Word state and clears on save or reload reset', () => {
  const testPath = '/tmp/word-dirty-probe-test.docx'
  const state = createWordDirtyState()
  const unregister = registerDocumentDirtyProbe(testPath, () => state.isDirty())
  try {
    assert.equal(hasUnreportedDraft(testPath), false)

    // AI edit during startup window
    state.recordTransaction({ docChanged: true, isAgent: true }, { isReady: true, isArmed: false })
    state.consumeEditorUpdate({ isReady: true, isArmed: true, isAgentMutating: true })
    assert.equal(hasUnreportedDraft(testPath), true)

    // Save without newer edits clears probe
    const saveEpoch = state.captureSaveEpoch()
    assert.equal(state.completeSave(saveEpoch), true)
    assert.equal(hasUnreportedDraft(testPath), false)

    // Another edit -> reload reset clears probe and epochs
    state.recordTransaction({ docChanged: true, isAgent: false }, { isReady: true, isArmed: true })
    state.consumeEditorUpdate({ isReady: true, isArmed: true, isAgentMutating: false })
    assert.equal(hasUnreportedDraft(testPath), true)

    state.reset()
    assert.equal(state.editEpoch, 0)
    assert.equal(state.savedEpoch, 0)
    assert.equal(state.pendingBatch, null)
    assert.equal(hasUnreportedDraft(testPath), false)
  } finally {
    unregister()
  }
  assert.equal(hasUnreportedDraft(testPath), false)
})

test('CASE-07: WordDirtyState clears dirty when AI batch rollback or Undo restores saved baseline', () => {
  const docV0 = {
    type: { name: 'doc' },
    childCount: 1,
    child: () => ({
      type: { name: 'paragraph' },
      childCount: 1,
      child: () => ({ type: { name: 'text' }, text: 'Original body' }),
    }),
  }
  const docV1 = {
    type: { name: 'doc' },
    childCount: 1,
    child: () => ({
      type: { name: 'paragraph' },
      childCount: 1,
      child: () => ({ type: { name: 'text' }, text: 'Edited by AI step 1' }),
    }),
  }
  const docBold = {
    type: { name: 'doc' },
    childCount: 1,
    child: () => ({
      type: { name: 'paragraph' },
      childCount: 1,
      child: () => ({
        type: { name: 'text' },
        text: 'Original body',
        marks: [{ type: { name: 'bold' } }],
      }),
    }),
  }

  const fp0 = fingerprintWordDoc(docV0)
  const fp1 = fingerprintWordDoc(docV1)
  const fpBold = fingerprintWordDoc(docBold)
  assert.ok(fp0 && fp1 && fpBold)
  assert.notEqual(fp0, fp1)
  assert.notEqual(fp0, fpBold)
  assert.equal(fp0, fingerprintWordDoc(docV0))

  const state = createWordDirtyState()
  state.setBaselineFingerprint(fp0)
  assert.equal(state.isDirty(), false)

  // Step 1: AI batch mutates document -> dirty
  state.recordTransaction({ docChanged: true, isAgent: true }, { isReady: true, isArmed: true })
  const afterEdit = state.consumeEditorUpdate({
    isReady: true,
    isArmed: true,
    isAgentMutating: true,
    docFingerprint: fp1,
  })
  assert.equal(afterEdit.hasDocChange, true)
  assert.equal(afterEdit.shouldMarkDirty, true)
  assert.equal(afterEdit.isDirty, true)
  assert.equal(state.isDirty(), true)

  // Step 2: AI batch fails and rolls back (or user presses Ctrl+Z) -> back to baseline
  state.recordTransaction({ docChanged: true, isAgent: true }, { isReady: true, isArmed: true })
  const afterRollback = state.consumeEditorUpdate({
    isReady: true,
    isArmed: true,
    isAgentMutating: true,
    docFingerprint: fp0,
  })
  assert.equal(afterRollback.hasDocChange, true)
  assert.equal(afterRollback.shouldMarkDirty, false)
  assert.equal(afterRollback.isDirty, false)
  assert.equal(state.editEpoch, 2)
  assert.equal(state.isDirty(), false)
})

test('CASE-07: async save returns true from completeSave when mid-save AI batch fails and rolls back to save snapshot', () => {
  const fp0 = fingerprintWordDoc({ text: 'v0' })
  const fp1 = fingerprintWordDoc({ text: 'v1-saved' })
  const fp2 = fingerprintWordDoc({ text: 'v2-failed-step' })
  assert.ok(fp0 && fp1 && fp2)

  const state = createWordDirtyState()
  state.setBaselineFingerprint(fp0)

  // Edit to v1
  state.recordTransaction({ docChanged: true, isAgent: false }, { isReady: true, isArmed: true })
  state.consumeEditorUpdate({ isReady: true, isArmed: true, isAgentMutating: false, docFingerprint: fp1 })
  assert.equal(state.isDirty(), true)

  // Save starts at v1
  const saveEpoch = state.captureSaveEpoch()
  assert.equal(saveEpoch, 1)

  // Mid-save: AI step 1 edits to v2, then step 2 fails and rolls back to v1
  state.recordTransaction({ docChanged: true, isAgent: true }, { isReady: true, isArmed: true })
  state.consumeEditorUpdate({ isReady: true, isArmed: true, isAgentMutating: true, docFingerprint: fp2 })
  state.recordTransaction({ docChanged: true, isAgent: true }, { isReady: true, isArmed: true })
  state.consumeEditorUpdate({ isReady: true, isArmed: true, isAgentMutating: true, docFingerprint: fp1 })
  assert.equal(state.editEpoch, 3)

  // Save finishes writing v1 -> content matches save snapshot, so completeSave returns true!
  assert.equal(state.hasEditsSince(saveEpoch), false)
  assert.equal(state.completeSave(saveEpoch), true)
  assert.equal(state.isDirty(), false)
})

test('CASE-07: mid-save edit without rollback stays dirty, then undoing back to written snapshot clears dirty', () => {
  const fp0 = fingerprintWordDoc({ text: 'v0' })
  const fp1 = fingerprintWordDoc({ text: 'v1-written' })
  const fp2 = fingerprintWordDoc({ text: 'v2-inflight' })
  assert.ok(fp0 && fp1 && fp2)

  const state = createWordDirtyState()
  state.setBaselineFingerprint(fp0)
  state.recordTransaction({ docChanged: true, isAgent: false }, { isReady: true, isArmed: true })
  state.consumeEditorUpdate({ isReady: true, isArmed: true, isAgentMutating: false, docFingerprint: fp1 })

  const saveEpoch = state.captureSaveEpoch()
  state.recordTransaction({ docChanged: true, isAgent: false }, { isReady: true, isArmed: true })
  state.consumeEditorUpdate({ isReady: true, isArmed: true, isAgentMutating: false, docFingerprint: fp2 })

  // Save finishes while doc is at v2 -> stays dirty
  assert.equal(state.completeSave(saveEpoch), false)
  assert.equal(state.isDirty(), true)

  // User undoes v2 -> v1 (what was just written to disk) -> clean!
  state.recordTransaction({ docChanged: true, isAgent: false }, { isReady: true, isArmed: true })
  const afterUndo = state.consumeEditorUpdate({
    isReady: true,
    isArmed: true,
    isAgentMutating: false,
    docFingerprint: fp1,
  })
  assert.equal(afterUndo.isDirty, false)
  assert.equal(state.isDirty(), false)
})

test('external comment mutations remain dirty even when ProseMirror doc fingerprint matches baseline', () => {
  const fp0 = fingerprintWordDoc({ text: 'same-body' })
  assert.ok(fp0)

  const state = createWordDirtyState()
  state.setBaselineFingerprint(fp0)
  state.recordExternalMutation()
  assert.equal(state.isDirty(), true)

  const saveEpoch = state.captureSaveEpoch()
  assert.equal(state.completeSave(saveEpoch), true)
  assert.equal(state.isDirty(), false)
})

test('WordEditor wires WordDirtyState, dirty probe, epoch-guarded save, and reload resets', () => {
  assert.match(wordEditorSrc, /registerDocumentDirtyProbe/)
  assert.match(wordEditorSrc, /createWordDirtyState/)
  assert.match(wordEditorSrc, /fingerprintWordDoc/)
  assert.match(wordEditorSrc, /dirtyStateRef\.current\.setBaselineFingerprint\(/)
  assert.match(wordEditorSrc, /dirtyStateRef\.current\.syncContentFingerprint\(/)
  assert.match(wordEditorSrc, /dirtyStateRef\.current\.captureSaveEpoch\(\)/)
  assert.match(wordEditorSrc, /dirtyStateRef\.current\.completeSave\(saveEpoch\)/)
  assert.match(wordEditorSrc, /dirtyStateRef\.current\.hasEditsSince\(saveEpoch\)/)
  assert.match(wordEditorSrc, /dirtyStateRef\.current\.recordTransaction\(/)
  assert.match(wordEditorSrc, /dirtyStateRef\.current\.consumeEditorUpdate\(/)
  assert.match(wordEditorSrc, /dirtyStateRef\.current\.recordExternalMutation\(/)
  assert.match(wordEditorSrc, /dirtyStateRef\.current\.reset\(\)/)
  assert.match(wordEditorSrc, /onDirtyRef\.current\(\)/)
  assert.match(wordEditorSrc, /onDirtyChangeRef\.current\?\.\(false\)/)
  assert.doesNotMatch(wordEditorSrc, /lastTransactionRef/)
})

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
