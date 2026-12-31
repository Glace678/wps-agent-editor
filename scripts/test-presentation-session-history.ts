import assert from 'node:assert/strict'
import {
  DEFAULT_PRESENTATION_HISTORY_MAX_BYTES,
  DEFAULT_PRESENTATION_HISTORY_MAX_ENTRIES,
  PresentationFileSession,
} from '../src/lightweight-office/utils/presentation-file-session'
import { registerSaveConflictDialogHandler } from '../src/lightweight-office/utils/save-conflict'
import { AppError } from '../src/platform/app-error'
import type { PresentationEditOperation, PresentationEditResult } from '../src/types/presentation'

function makeBuffer(tag: number, size = 16): ArrayBuffer {
  const bytes = new Uint8Array(size)
  bytes.fill(tag)
  return bytes.buffer
}

function readTag(buffer: ArrayBuffer | null): number {
  assert.ok(buffer, 'expected non-null session bytes')
  return new Uint8Array(buffer)[0]!
}

async function testMultiStepUndoRedoAndDirtyState(): Promise<void> {
  const session = new PresentationFileSession('/workspace/deck.pptx')
  session.open()
  session.bytes = makeBuffer(10)
  session.setSlideState(1, 3)

  assert.equal(session.canUndo, false)
  assert.equal(session.canRedo, false)
  assert.equal(session.isDirty, false)

  // Non-mutating inspect must not push history or mark dirty.
  const inspectOp: PresentationEditOperation = { type: 'inspect', slideIndex: 1 }
  await session.edit(
    inspectOp,
    async () => ({
      slideCount: 3,
      currentSlideIndex: 1,
      slide: { title: 'T', body: 'B', notes: '' },
      converter: 'powerpoint',
      normalizedWmfCount: 0,
    }),
    () => {},
    () => {},
  )
  assert.equal(session.canUndo, false)
  assert.equal(session.canRedo, false)
  assert.equal(session.isDirty, false)

  // Edit 1: delete slide 1 -> 2 slides remaining, active slide 0
  const edit1 = await session.edit(
    { type: 'delete', slideIndex: 1 },
    async (): Promise<PresentationEditResult> => ({
      data: new Uint8Array(makeBuffer(20)),
      slideCount: 2,
      currentSlideIndex: 0,
      converter: 'powerpoint',
      normalizedWmfCount: 0,
    }),
    () => {},
    () => {},
  )
  assert.ok(edit1)
  assert.equal(readTag(session.bytes), 20)
  assert.equal(session.canUndo, true)
  assert.equal(session.canRedo, false)
  assert.equal(session.isDirty, true)

  // Edit 2: add slide -> 3 slides, active slide 1
  await session.edit(
    { type: 'add', afterSlideIndex: 0 },
    async (): Promise<PresentationEditResult> => ({
      data: new Uint8Array(makeBuffer(30)),
      slideCount: 3,
      currentSlideIndex: 1,
      converter: 'powerpoint',
      normalizedWmfCount: 0,
    }),
    () => {},
    () => {},
  )
  assert.equal(readTag(session.bytes), 30)
  assert.equal(session.canUndo, true)
  assert.equal(session.canRedo, false)
  assert.equal(session.isDirty, true)

  // Undo step 1 -> back to edit 1 (tag 20, slide 0, count 2), still dirty
  const undo1 = await session.undo()
  assert.ok(undo1)
  assert.equal(readTag(undo1.bytes), 20)
  assert.equal(readTag(session.bytes), 20)
  assert.equal(undo1.slideIndex, 0)
  assert.equal(undo1.slideCount, 2)
  assert.equal(session.canUndo, true)
  assert.equal(session.canRedo, true)
  assert.equal(session.isDirty, true)

  // Undo step 2 -> back to base (tag 10, slide 1, count 3), dirty clears!
  const undo2 = await session.undo()
  assert.ok(undo2)
  assert.equal(readTag(undo2.bytes), 10)
  assert.equal(readTag(session.bytes), 10)
  assert.equal(undo2.slideIndex, 1)
  assert.equal(undo2.slideCount, 3)
  assert.equal(session.canUndo, false)
  assert.equal(session.canRedo, true)
  assert.equal(session.isDirty, false)

  // Extra undo is a no-op
  assert.equal(await session.undo(), null)

  // Redo step 1 -> back to edit 1 (dirty again)
  const redo1 = await session.redo()
  assert.ok(redo1)
  assert.equal(readTag(redo1.bytes), 20)
  assert.equal(redo1.slideIndex, 0)
  assert.equal(redo1.slideCount, 2)
  assert.equal(session.canUndo, true)
  assert.equal(session.canRedo, true)
  assert.equal(session.isDirty, true)

  // Save at edit 1 -> savedCursor moves to cursor 1, isDirty becomes false
  const savedPath = await session.save(
    async (suggested) => suggested,
    async () => {},
    () => {},
  )
  assert.equal(savedPath, '/workspace/deck.pptx')
  assert.equal(session.isDirty, false)

  // Undo back to base (cursor 0) -> differs from savedCursor (1), so isDirty is true
  const undoPastSave = await session.undo()
  assert.ok(undoPastSave)
  assert.equal(readTag(session.bytes), 10)
  assert.equal(session.isDirty, true)

  // Redo back to saved state (cursor 1) -> isDirty returns to false
  const redoToSave = await session.redo()
  assert.ok(redoToSave)
  assert.equal(readTag(session.bytes), 20)
  assert.equal(session.isDirty, false)

  // Undo to base, then perform a new edit -> truncates redo tail (including saved state!)
  await session.undo()
  assert.equal(session.canRedo, true)
  await session.edit(
    { type: 'updateText', slideIndex: 1, title: 'New', body: 'Branch' },
    async (): Promise<PresentationEditResult> => ({
      data: new Uint8Array(makeBuffer(40)),
      slideCount: 3,
      currentSlideIndex: 1,
      converter: 'powerpoint',
      normalizedWmfCount: 0,
    }),
    () => {},
    () => {},
  )
  assert.equal(readTag(session.bytes), 40)
  assert.equal(session.canRedo, false, 'new edit after undo must truncate redo branch')
  assert.equal(session.canUndo, true)
  assert.equal(session.isDirty, true)

  // Undoing to base now must STILL be dirty because the saved snapshot was in the truncated redo branch.
  await session.undo()
  assert.equal(readTag(session.bytes), 10)
  assert.equal(session.isDirty, true)

  session.close()
  assert.equal(session.canUndo, false)
  assert.equal(session.canRedo, false)
  assert.equal(session.isDirty, false)
}

async function testEntryAndMemoryCaps(): Promise<void> {
  assert.equal(DEFAULT_PRESENTATION_HISTORY_MAX_ENTRIES, 20)
  assert.equal(DEFAULT_PRESENTATION_HISTORY_MAX_BYTES, 64 * 1024 * 1024)

  // 1. Entry cap (maxEntries = 3 -> retains base + 2 latest, or latest 3 snapshots)
  {
    const session = new PresentationFileSession('/workspace/cap-entries.pptx', {
      maxEntries: 3,
      maxBytes: 1024,
    })
    session.open()
    session.bytes = makeBuffer(1, 10)

    for (let step = 2; step <= 5; step += 1) {
      await session.edit(
        { type: 'add', afterSlideIndex: 0 },
        async () => ({
          data: new Uint8Array(makeBuffer(step, 10)),
          slideCount: step,
          currentSlideIndex: step - 1,
          converter: 'powerpoint',
          normalizedWmfCount: 0,
        }),
        () => {},
        () => {},
      )
    }
    assert.equal(readTag(session.bytes), 5)

    // With maxEntries=3, snapshots [3, 4, 5] remain -> 2 undos possible
    const u1 = await session.undo()
    assert.equal(readTag(u1?.bytes ?? null), 4)
    const u2 = await session.undo()
    assert.equal(readTag(u2?.bytes ?? null), 3)
    assert.equal(session.canUndo, false, 'oldest entries beyond maxEntries must be evicted')
    assert.equal(session.isDirty, true, 'evicting saved base entry must keep isDirty true')
  }

  // 2. Memory cap (maxBytes = 250 with 100-byte snapshots -> keeps at most 2 snapshots)
  {
    const session = new PresentationFileSession('/workspace/cap-bytes.pptx', {
      maxEntries: 20,
      maxBytes: 250,
    })
    session.open()
    session.bytes = makeBuffer(1, 100)

    for (let step = 2; step <= 4; step += 1) {
      await session.edit(
        { type: 'add', afterSlideIndex: 0 },
        async () => ({
          data: new Uint8Array(makeBuffer(step, 100)),
          slideCount: step,
          currentSlideIndex: 0,
          converter: 'powerpoint',
          normalizedWmfCount: 0,
        }),
        () => {},
        () => {},
      )
    }
    assert.equal(readTag(session.bytes), 4)
    const u1 = await session.undo()
    assert.equal(readTag(u1?.bytes ?? null), 3)
    assert.equal(session.canUndo, false, 'snapshots exceeding maxBytes must be evicted')
  }

  // 3. Oversized single presentation (> maxBytes): keeps current snapshot, disables multi-step history gracefully
  {
    const session = new PresentationFileSession('/workspace/huge.pptx', {
      maxEntries: 20,
      maxBytes: 64,
    })
    session.open()
    session.bytes = makeBuffer(1, 128)

    await session.edit(
      { type: 'add', afterSlideIndex: 0 },
      async () => ({
        data: new Uint8Array(makeBuffer(2, 128)),
        slideCount: 2,
        currentSlideIndex: 1,
        converter: 'powerpoint',
        normalizedWmfCount: 0,
      }),
      () => {},
      () => {},
    )
    assert.equal(readTag(session.bytes), 2, 'current active snapshot must never be evicted')
    assert.equal(session.canUndo, false, 'oversized deck must disable multi-step undo gracefully')
    assert.equal(session.canRedo, false)
    assert.equal(session.isDirty, true)

    await session.save(async (p) => p, async () => {}, () => {})
    assert.equal(session.isDirty, false)
  }
}

async function testQueueSerializationAndConflictReloadReset(): Promise<void> {
  const session = new PresentationFileSession('/workspace/queued.pptx')
  session.open()
  session.bytes = makeBuffer(1)
  session.setBaselineStat({ size: 16, modifiedAt: 100 })

  let releaseEdit!: () => void
  const editStarted = new Promise<void>((resolve) => {
    void session.edit(
      { type: 'add', afterSlideIndex: 0 },
      async () => {
        resolve()
        await new Promise<void>((done) => { releaseEdit = done })
        return {
          data: new Uint8Array(makeBuffer(2)),
          slideCount: 2,
          currentSlideIndex: 1,
          converter: 'powerpoint',
          normalizedWmfCount: 0,
        }
      },
      () => {},
      () => {},
    )
  })

  await editStarted
  // Queue undo immediately while edit is still in-flight; undo must wait for edit and then revert it.
  const pendingUndo = session.undo()
  releaseEdit()
  const undone = await pendingUndo
  assert.ok(undone, 'queued undo must serialize after in-flight edit')
  assert.equal(readTag(session.bytes), 1)
  assert.equal(session.isDirty, false)

  // Redo, then trigger conflict reload -> history and savedCursor must reset
  await session.redo()
  assert.equal(readTag(session.bytes), 2)
  assert.equal(session.canUndo, true)
  assert.equal(session.isDirty, true)

  let reloadedCalled = false
  await session.save(
    async (p) => p,
    async () => { assert.fail('reload conflict path must not write') },
    () => { assert.fail('reload conflict path must not call saved') },
    {
      stat: async () => ({ exists: true, size: 32, modifiedAt: 200, createdAt: 100, extension: 'pptx' }),
      confirm: () => true,
      conflictMessage: 'External change',
      reload: async () => ({ bytes: makeBuffer(99), baselineStat: { size: 32, modifiedAt: 200 } }),
      onReloaded: () => { reloadedCalled = true },
    },
  )
  assert.equal(reloadedCalled, true)
  assert.equal(readTag(session.bytes), 99)
  assert.equal(session.canUndo, false, 'conflict reload must reset history')
  assert.equal(session.canRedo, false)
  assert.equal(session.isDirty, false)
}

async function testWriteConflictReloadAndMissingHandlerGuard(): Promise<void> {
  const deckPath = '/workspace/save-as-conflict.pptx'
  const session = new PresentationFileSession(deckPath)
  session.open()
  session.bytes = makeBuffer(10)
  session.setBaselineStat({ size: 16, modifiedAt: 100 })

  await session.edit(
    { type: 'add', afterSlideIndex: 0 },
    async () => ({
      data: new Uint8Array(makeBuffer(25)),
      slideCount: 2,
      currentSlideIndex: 1,
      converter: 'powerpoint',
      normalizedWmfCount: 0,
    }),
    () => {},
    () => {},
  )
  assert.equal(session.isDirty, true)
  assert.equal(readTag(session.bytes), 25)

  const unregister = registerSaveConflictDialogHandler(async () => 'reload')
  try {
    // 1. Entering 'reload' without options.reload must reject explicitly instead of returning null.
    await assert.rejects(
      async () => {
        await session.save(
          async () => deckPath,
          async (_path, _buffer, saveOptions) => {
            assert.ok(saveOptions?.expectedBaseline, 'saving back to original path must pass expectedBaseline')
            throw new AppError({ code: 'file-conflict', message: 'External modification detected' })
          },
          () => { assert.fail('missing reload handler must not invoke saved callback') },
          {
            stat: async () => ({ exists: true, size: 32, modifiedAt: 200, createdAt: 100, extension: 'pptx' }),
          },
        )
      },
      (error: unknown) => AppError.from(error).code === 'unsupported',
      'missing options.reload on conflict reload choice must throw unsupported AppError',
    )
    assert.equal(readTag(session.bytes), 25, 'failed reload guard must preserve in-memory bytes')
    assert.equal(session.isDirty, true, 'failed reload guard must preserve dirty state')

    // 2. With options.reload and options.onReloaded, selecting 'reload' reloads external bytes and clears dirty.
    let reloadedPath: string | null = null
    const resultPath = await session.save(
      async () => deckPath,
      async (_path, _buffer, saveOptions) => {
        assert.ok(saveOptions?.expectedBaseline)
        throw new AppError({ code: 'file-conflict', message: 'External modification detected' })
      },
      () => { assert.fail('conflict reload must not invoke saved callback') },
      {
        stat: async () => ({ exists: true, size: 32, modifiedAt: 200, createdAt: 100, extension: 'pptx' }),
        reload: async () => ({ bytes: makeBuffer(88), baselineStat: { size: 32, modifiedAt: 200 } }),
        onReloaded: (p) => { reloadedPath = p },
      },
    )
    assert.equal(resultPath, deckPath)
    assert.equal(reloadedPath, deckPath)
    assert.equal(readTag(session.bytes), 88)
    assert.deepEqual(session.baselineStat, { size: 32, modifiedAt: 200 })
    assert.equal(session.isDirty, false)
    assert.equal(session.canUndo, false)
  } finally {
    unregister()
    session.close()
  }
}

async function main(): Promise<void> {
  await testMultiStepUndoRedoAndDirtyState()
  await testEntryAndMemoryCaps()
  await testQueueSerializationAndConflictReloadReset()
  await testWriteConflictReloadAndMissingHandlerGuard()
  console.log('PASS  presentation file session bounded undo/redo history, caps, dirty state, and reload reset')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
