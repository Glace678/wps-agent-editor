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
import { documentBridge, SaveBarrierError } from '../src/lightweight-office/agent/document-bridge'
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

test('WeakMap node/attrs cache skips unchanged sibling subtrees and stays deterministic on rollback', () => {
  interface MockNode {
    type: { name: string }
    text?: string
    attrs?: Record<string, unknown>
    marks?: Array<{ type: { name: string }; attrs?: Record<string, unknown> }>
    childCount?: number
    child?: (index: number) => MockNode
  }

  let sharedAttrsReads = 0
  const sharedAttrs: Record<string, unknown> = {}
  Object.defineProperty(sharedAttrs, 'align', {
    enumerable: true,
    get() {
      sharedAttrsReads += 1
      return 'justify'
    },
  })

  const siblingChildCalls = [0, 0, 0]
  const makeParagraph = (idx: number, text: string, attrs: Record<string, unknown>): MockNode => {
    const leaf: MockNode = { type: { name: 'text' }, text }
    return {
      type: { name: 'paragraph' },
      attrs,
      childCount: 1,
      child: (i: number) => {
        siblingChildCalls[idx] += 1
        assert.equal(i, 0)
        return leaf
      },
    }
  }

  const p0 = makeParagraph(0, 'Unchanged chapter 1', sharedAttrs)
  const p1 = makeParagraph(1, 'Editable chapter 2', sharedAttrs)
  const p2 = makeParagraph(2, 'Unchanged chapter 3', sharedAttrs)

  const docV0: MockNode = {
    type: { name: 'doc' },
    attrs: sharedAttrs,
    childCount: 3,
    child: (i: number) => [p0, p1, p2][i],
  }

  const fp0 = fingerprintWordDoc(docV0)
  assert.ok(fp0)
  assert.match(fp0, /^w64:[0-9a-f]{8}:[0-9a-f]{8}$/)
  assert.deepEqual(siblingChildCalls, [1, 1, 1])
  assert.equal(sharedAttrsReads, 1)

  // Re-hashing the exact same root hits nodeHashCache in O(1).
  assert.equal(fingerprintWordDoc(docV0), fp0)
  assert.deepEqual(siblingChildCalls, [1, 1, 1])
  assert.equal(sharedAttrsReads, 1)

  // Structural-sharing edit: replace only p1 while keeping p0, p2, and sharedAttrs by reference.
  const p1Edited = makeParagraph(1, 'Edited chapter 2!', sharedAttrs)
  const docV1: MockNode = {
    type: { name: 'doc' },
    attrs: sharedAttrs,
    childCount: 3,
    child: (i: number) => [p0, p1Edited, p2][i],
  }

  const fp1 = fingerprintWordDoc(docV1)
  assert.ok(fp1)
  assert.notEqual(fp1, fp0)
  // Unchanged siblings p0 and p2 must have 0 additional traversals; sharedAttrs must not be re-read.
  assert.deepEqual(siblingChildCalls, [1, 2, 1])
  assert.equal(sharedAttrsReads, 1)

  // Rollback with brand-new node & attrs instances (zero reference sharing with docV0)
  // must reproduce the exact same baseline fingerprint.
  const makeFreshParagraph = (text: string): MockNode => {
    const leaf: MockNode = { type: { name: 'text' }, text }
    return {
      type: { name: 'paragraph' },
      attrs: { align: 'justify' },
      childCount: 1,
      child: () => leaf,
    }
  }
  const docRollback: MockNode = {
    type: { name: 'doc' },
    attrs: { align: 'justify' },
    childCount: 3,
    child: (i: number) => [
      makeFreshParagraph('Unchanged chapter 1'),
      makeFreshParagraph('Editable chapter 2'),
      makeFreshParagraph('Unchanged chapter 3'),
    ][i],
  }
  assert.equal(fingerprintWordDoc(docRollback), fp0)

  // Plain mutable objects without ProseMirror node shape must NOT be cached across mutations.
  const mutablePlain = { text: 'before' }
  const plainFpBefore = fingerprintWordDoc(mutablePlain)
  mutablePlain.text = 'after'
  const plainFpAfter = fingerprintWordDoc(mutablePlain)
  assert.notEqual(plainFpBefore, plainFpAfter)
})

test('incremental WeakMap fingerprint outperforms uncached full-tree hashing on 2000+ node trees', () => {
  interface BenchNode {
    type: { name: string }
    text?: string
    attrs?: Record<string, unknown>
    childCount?: number
    child?: (index: number) => BenchNode
  }

  const sectionCount = 50
  const paragraphsPerSection = 42 // 50 * 42 = 2100 paragraphs (+ 2100 text leaves = 4200+ nodes)
  const sharedSectionAttrs = { marginTop: 1440, marginBottom: 1440, columns: 1, orientation: 'portrait' }
  const sharedParagraphAttrs = { align: 'left', indent: 0, lineSpacing: 1.15, styleId: 'Normal' }

  const makeParagraph = (s: number, p: number, suffix: string): BenchNode => {
    const leaf: BenchNode = {
      type: { name: 'text' },
      text: `Section ${s} paragraph ${p} body content ${suffix}`,
    }
    return {
      type: { name: 'paragraph' },
      attrs: sharedParagraphAttrs,
      childCount: 1,
      child: () => leaf,
    }
  }

  const makeSection = (paragraphs: BenchNode[]): BenchNode => ({
    type: { name: 'section' },
    attrs: sharedSectionAttrs,
    childCount: paragraphs.length,
    child: (i: number) => paragraphs[i],
  })

  const makeDoc = (sections: BenchNode[]): BenchNode => ({
    type: { name: 'doc' },
    childCount: sections.length,
    child: (i: number) => sections[i],
  })

  const buildFreshDoc = (suffix: string): BenchNode => {
    const sections: BenchNode[] = []
    for (let s = 0; s < sectionCount; s += 1) {
      const paragraphs: BenchNode[] = []
      for (let p = 0; p < paragraphsPerSection; p += 1) {
        paragraphs.push(makeParagraph(s, p, suffix))
      }
      sections.push(makeSection(paragraphs))
    }
    return makeDoc(sections)
  }

  // Baseline: 20 uncached full-tree hashes (brand-new nodes each iteration).
  const uncachedStart = performance.now()
  for (let step = 0; step < 20; step += 1) {
    const fresh = buildFreshDoc(`uncached-${step}`)
    const fp = fingerprintWordDoc(fresh)
    assert.ok(fp)
  }
  const uncachedMs = performance.now() - uncachedStart

  // Incremental: build one tree, warm cache, then perform 20 single-leaf path edits.
  const sections: BenchNode[] = []
  const sectionParagraphs: BenchNode[][] = []
  for (let s = 0; s < sectionCount; s += 1) {
    const paragraphs: BenchNode[] = []
    for (let p = 0; p < paragraphsPerSection; p += 1) {
      paragraphs.push(makeParagraph(s, p, 'v0'))
    }
    sectionParagraphs.push(paragraphs)
    sections.push(makeSection(paragraphs))
  }
  const initialDoc = makeDoc(sections)
  const initialFp = fingerprintWordDoc(initialDoc)
  assert.ok(initialFp)

  const seenFingerprints = new Set<string>([initialFp])
  const incrementalStart = performance.now()
  for (let step = 1; step <= 20; step += 1) {
    const targetSection = step % sectionCount
    const targetParagraph = step % paragraphsPerSection
    const nextParagraphs = sectionParagraphs[targetSection].slice()
    nextParagraphs[targetParagraph] = makeParagraph(targetSection, targetParagraph, `edit-${step}`)
    sectionParagraphs[targetSection] = nextParagraphs
    const nextSections = sections.slice()
    nextSections[targetSection] = makeSection(nextParagraphs)
    sections[targetSection] = nextSections[targetSection]
    const nextDoc = makeDoc(nextSections)
    const fp = fingerprintWordDoc(nextDoc)
    assert.ok(fp)
    assert.equal(seenFingerprints.has(fp), false, `step ${step} must produce a distinct fingerprint`)
    seenFingerprints.add(fp)
  }
  const incrementalMs = performance.now() - incrementalStart

  assert.equal(seenFingerprints.size, 21)
  assert.ok(
    incrementalMs < uncachedMs * 0.5,
    `Expected incremental 20-edit time (${incrementalMs.toFixed(2)}ms) to be < 50% of uncached full-tree time (${uncachedMs.toFixed(2)}ms)`,
  )
})

test('NEW-06: mid-export mutation F1->F2 followed by rollback to F1 keeps dirty=true and completeSave=false', () => {
  const makeDoc = (text: string) => ({
    type: { name: 'doc' },
    childCount: 1,
    child: () => ({
      type: { name: 'paragraph' },
      childCount: 1,
      child: () => ({ type: { name: 'text' }, text }),
    }),
  })

  const state = createWordDirtyState()
  const fp0 = fingerprintWordDoc(makeDoc('Initial'))!
  const fp1 = fingerprintWordDoc(makeDoc('BATCH_1'))!
  const fp2 = fingerprintWordDoc(makeDoc('BATCH_1 + HALF_BATCH_2'))!

  state.setBaselineFingerprint(fp0)

  // Batch 1 commits F1
  state.recordTransaction({ docChanged: true, isAgent: true }, { isReady: true, isArmed: true })
  state.consumeEditorUpdate({ isReady: true, isArmed: true, isAgentMutating: true, docFingerprint: fp1 })
  assert.equal(state.isDirty(), true)

  // Save starts at F1
  const saveEpoch = state.captureSaveEpoch(fp1)

  // Concurrent Batch 2 step 1 mutates doc to F2 during async instance.export()
  state.recordTransaction({ docChanged: true, isAgent: true }, { isReady: true, isArmed: true })
  state.consumeEditorUpdate({ isReady: true, isArmed: true, isAgentMutating: true, docFingerprint: fp2 })

  // Export finishes while doc is at F2 -> recordExportSnapshot records F2 & mid-export mutation
  state.recordExportSnapshot(saveEpoch, fp2)

  // Batch 2 step 2 fails and rolls back memory to F1
  state.recordTransaction({ docChanged: true, isAgent: true }, { isReady: true, isArmed: true })
  state.consumeEditorUpdate({ isReady: true, isArmed: true, isAgentMutating: true, docFingerprint: fp1 })

  // Disk has F2 while memory has F1 -> completeSave MUST return false and isDirty MUST stay true!
  assert.equal(state.hasEditsSince(saveEpoch, fp1), true)
  assert.equal(state.completeSave(saveEpoch, fp1), false, 'completeSave must reject clearing dirty when export saw F2 and memory rolled back to F1')
  assert.equal(state.isDirty(), true, 'isDirty must remain true because disk (F2) !== memory (F1)')

  // Subsequent clean save at F1 (no mutation during export) restores clean state
  const cleanEpoch = state.captureSaveEpoch(fp1)
  state.recordExportSnapshot(cleanEpoch, fp1)
  assert.equal(state.completeSave(cleanEpoch, fp1), true)
  assert.equal(state.isDirty(), false)
})

test('NEW-06: WordEditor wraps exportWordDocumentForSave in documentBridge.runWithSaveBarrier and records exported snapshot', () => {
  assert.match(
    wordEditorSrc,
    /documentBridge\.runWithSaveBarrier\([\s\S]*?const saveEpoch = dirtyStateRef\.current\.captureSaveEpoch\(\)[\s\S]*?exportWordDocumentForSave\([\s\S]*?dirtyStateRef\.current\.recordExportSnapshot\(saveEpoch,\s*readWordDocFingerprint\(\)\)/,
    'WordEditor must hold documentBridge.runWithSaveBarrier around export and record exported snapshot',
  )
})

async function runAsyncBarrierTests() {
  const wordPath = '/tmp/word-barrier-interleaving.docx'
  let docText = 'BATCH_1'
  let exportCalls = 0
  let batch2MutatedDuringExport = false
  let exportInFlight = false

  const makeMockSuperdoc = () => {
    const editor = {
      state: {
        doc: {
          type: { name: 'doc' },
          childCount: 1,
          child: () => ({
            type: { name: 'paragraph' },
            childCount: 1,
            child: () => ({ type: { name: 'text' }, text: docText }),
          }),
          textContent: docText,
          descendants: (cb: (node: { isText?: boolean; text?: string; type: { name: string } }, pos: number) => boolean | void) => {
            cb({ type: { name: 'paragraph' } }, 0)
            cb({ type: { name: 'text' }, isText: true, text: docText }, 1)
          },
        },
      },
      getText: () => docText,
    }
    return {
      activeEditor: editor,
    }
  }

  documentBridge.clear()
  try {
    // 1. Export holding save barrier blocks concurrent AI mutation until export finishes.
    documentBridge.setWord(makeMockSuperdoc() as never, wordPath)
    let releaseExport!: () => void
    const exportStarted = new Promise<void>((resolve) => {
      void (async () => {
        await documentBridge.runWithSaveBarrier({ filePath: wordPath }, async () => {
          exportInFlight = true
          exportCalls += 1
          resolve()
          await new Promise<void>((res) => { releaseExport = res })
          exportInFlight = false
        })
      })()
    })
    await exportStarted
    assert.equal(exportCalls, 1)

    // Enqueue a mutating command while export holds the save barrier
    let agentRanAfterExport = false
    documentBridge.setWordEditHandler(() => {
      if (exportInFlight) batch2MutatedDuringExport = true
      agentRanAfterExport = !exportInFlight
      docText = 'BATCH_2'
      return true
    })
    const editPromise = documentBridge.execute({
      action: 'insertText',
      text: 'BATCH_2',
      position: 'end',
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
    assert.equal(batch2MutatedDuringExport, false, 'AI mutation must be blocked while Word export holds save barrier')
    assert.equal(agentRanAfterExport, false, 'AI mutation must wait until export releases save barrier')

    releaseExport()
    await editPromise
    assert.equal(batch2MutatedDuringExport, false)

    // 2. Zero extra latency when no AI batch is active
    const t0 = performance.now()
    const lease = await documentBridge.acquireSaveBarrier({ filePath: wordPath })
    lease.release()
    const elapsedMs = performance.now() - t0
    assert.ok(elapsedMs < 50, `Uncontended save barrier must acquire immediately (took ${elapsedMs.toFixed(2)}ms)`)

    // 3. Timeout & abort signal cancellation
    const held = await documentBridge.acquireSaveBarrier({ filePath: wordPath })
    try {
      await assert.rejects(
        () => documentBridge.acquireSaveBarrier({ filePath: wordPath, timeoutMs: 20 }),
        (err: unknown) => err instanceof SaveBarrierError && err.code === 'SAVE_BARRIER_TIMEOUT',
      )
      const ac = new AbortController()
      const abortedWait = documentBridge.acquireSaveBarrier({ filePath: wordPath, signal: ac.signal })
      ac.abort()
      await assert.rejects(
        () => abortedWait,
        (err: unknown) => err instanceof SaveBarrierError && err.code === 'SAVE_BARRIER_CANCELLED',
      )
    } finally {
      held.release()
    }

    console.log('PASS  NEW-06: Word save barrier mutually excludes AI mutations and supports timeout/abort')
    passed += 1
  } finally {
    documentBridge.clear()
  }
}

runAsyncBarrierTests().then(() => {
  if (process.exitCode) {
    console.error(`\n${passed} passed before failure`)
    process.exit(1)
  }
  console.log(`\n${passed} passed`)
}).catch((err) => {
  console.error(err)
  process.exit(1)
})
