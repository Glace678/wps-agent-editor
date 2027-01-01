import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createDocumentNavigationGuardHandler,
  createPendingNavigationQueue,
  type GuardedNavigationTab,
} from '../src/lightweight-office/utils/navigation-guard-queue'
import { isSamePath } from '../src/lib/path'
import {
  registerDocumentNavigationGuard,
  useEditorStore,
} from '../src/stores/editor.store'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

function withPlatform<T>(platform: string, fn: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    value: { platform },
    configurable: true,
  })
  return fn().finally(() => {
    if (previous) {
      Object.defineProperty(globalThis, 'navigator', previous)
    } else {
      delete (globalThis as Record<string, unknown>).navigator
    }
  })
}

interface Harness {
  tabs: GuardedNavigationTab[]
  openedOrder: Array<string | null>
  prompts: Array<{ tab: GuardedNavigationTab; open: () => void }>
  queue: ReturnType<typeof createPendingNavigationQueue>
  confirmSave: () => void
  confirmDiscard: () => void
  cancelPrompt: () => void
  dispose: () => void
}

function createEditorGuardHarness(initialFile: string, initialDirty: boolean): Harness {
  useEditorStore.getState().setCurrentFile(null)
  const tabs: GuardedNavigationTab[] = [
    { id: 'tab-a', path: initialFile, dirty: initialDirty },
  ]
  const openedOrder: Array<string | null> = []
  const prompts: Array<{ tab: GuardedNavigationTab; open: () => void }> = []
  let activePrompt: { tab: GuardedNavigationTab; open: () => void } | null = null
  let disposed = false
  const queue = createPendingNavigationQueue()

  const ensureTab = (destination: string) => {
    if (!tabs.some((tab) => isSamePath(tab.path, destination))) {
      tabs.push({
        id: `tab-${tabs.length + 1}`,
        path: destination,
        dirty: false,
      })
    }
  }

  const openQueuedDestinations = () => {
    const entries = queue.drain()
    if (entries.length === 0) {
      return
    }
    for (const entry of entries) {
      if (entry.destination) {
        ensureTab(entry.destination)
      }
    }
    for (const entry of entries) {
      openedOrder.push(entry.destination)
      entry.open()
    }
  }

  useEditorStore.getState().setCurrentFile(initialFile)
  const unregister = registerDocumentNavigationGuard(
    createDocumentNavigationGuardHandler({
      queue,
      getCurrentFile: () => useEditorStore.getState().currentFile,
      syncActiveDirty: () => {},
      findTabByPath: (filePath) => tabs.find((tab) => isSamePath(tab.path, filePath)),
      findTabById: (id) => tabs.find((tab) => tab.id === id),
      isOtherPromptOpen: () => false,
      hasNavigationPrompt: () => activePrompt !== null,
      openNavigationPrompt: (tab, open) => {
        activePrompt = { tab, open }
        prompts.push(activePrompt)
      },
      openQueuedDestinations,
      isDisposed: () => disposed,
    }),
  )

  return {
    tabs,
    openedOrder,
    prompts,
    queue,
    confirmSave: () => {
      assert.ok(activePrompt, 'expected an active navigation prompt to confirm save')
      const prompt = activePrompt
      prompt.tab.dirty = false
      activePrompt = null
      prompt.open()
    },
    confirmDiscard: () => {
      assert.ok(activePrompt, 'expected an active navigation prompt to confirm discard')
      const prompt = activePrompt
      prompt.tab.dirty = false
      activePrompt = null
      prompt.open()
    },
    cancelPrompt: () => {
      assert.ok(activePrompt, 'expected an active navigation prompt to cancel')
      queue.clear()
      activePrompt = null
    },
    dispose: () => {
      disposed = true
      unregister()
      useEditorStore.getState().setCurrentFile(null)
    },
  }
}

async function run(): Promise<void> {
  // 1. Dirty tab A + synchronous batch [B, C, D]: single prompt for A, confirm Save opens B, C, D in FIFO order.
  await withPlatform('Linux x86_64', async () => {
    const fileA = '/tmp/wae-nav-queue/A.docx'
    const fileB = '/tmp/wae-nav-queue/B.docx'
    const fileC = '/tmp/wae-nav-queue/C.docx'
    const fileD = '/tmp/wae-nav-queue/D.docx'
    const harness = createEditorGuardHarness(fileA, true)
    try {
      useEditorStore.getState().setCurrentFile(fileB)
      useEditorStore.getState().setCurrentFile(fileC)
      useEditorStore.getState().setCurrentFile(fileD)

      await flushMicrotasks()

      assert.equal(harness.prompts.length, 1, 'must show exactly one save prompt for dirty tab A')
      assert.equal(harness.prompts[0].tab.path, fileA)
      assert.equal(useEditorStore.getState().currentFile, fileA, 'must stay on A before user confirms')

      harness.confirmSave()
      await flushMicrotasks()

      assert.equal(harness.prompts.length, 1, 'confirming batch must not trigger any extra prompt')
      assert.deepEqual(harness.openedOrder, [fileB, fileC, fileD], 'must open B, C, D in FIFO order')
      assert.deepEqual(
        harness.tabs.map((tab) => tab.path),
        [fileA, fileB, fileC, fileD],
        'all batch files must be opened as tabs in order',
      )
      assert.equal(useEditorStore.getState().currentFile, fileD, 'final active file must be D')
      assert.equal(harness.queue.size(), 0, 'queue must be empty after draining')
    } finally {
      harness.dispose()
    }
  })

  // 2. Dirty tab A + async drainStartupFiles-style batch [B, C, D] (microtask opens dialog after B while C, D arrive later).
  await withPlatform('Linux x86_64', async () => {
    const fileA = '/tmp/wae-nav-queue/A.docx'
    const fileB = '/tmp/wae-nav-queue/B.docx'
    const fileC = '/tmp/wae-nav-queue/C.docx'
    const fileD = '/tmp/wae-nav-queue/D.docx'
    const harness = createEditorGuardHarness(fileA, true)
    try {
      for (const nextFile of [fileB, fileC, fileD]) {
        // Simulate async desktopApi.files.open() awaiting IPC before setCurrentFile().
        await flushMicrotasks()
        useEditorStore.getState().setCurrentFile(nextFile)
      }
      await flushMicrotasks()

      assert.equal(harness.prompts.length, 1, 'async batch arrivals while prompt is open must still prompt once')
      assert.equal(harness.queue.size(), 3, 'all three files must be queued while waiting for user decision')

      harness.confirmDiscard()
      await flushMicrotasks()

      assert.equal(harness.prompts.length, 1, 'discarding A and opening B, C, D must not re-prompt')
      assert.deepEqual(harness.openedOrder, [fileB, fileC, fileD])
      assert.deepEqual(
        harness.tabs.map((tab) => tab.path),
        [fileA, fileB, fileC, fileD],
      )
      assert.equal(useEditorStore.getState().currentFile, fileD)
    } finally {
      harness.dispose()
    }
  })

  // 3. Cancel on dirty tab A: stays on A, clears queue, later navigation does not replay stale files.
  await withPlatform('Linux x86_64', async () => {
    const fileA = '/tmp/wae-nav-queue/A.docx'
    const fileB = '/tmp/wae-nav-queue/B.docx'
    const fileC = '/tmp/wae-nav-queue/C.docx'
    const fileD = '/tmp/wae-nav-queue/D.docx'
    const fileE = '/tmp/wae-nav-queue/E.docx'
    const harness = createEditorGuardHarness(fileA, true)
    try {
      useEditorStore.getState().setCurrentFile(fileB)
      useEditorStore.getState().setCurrentFile(fileC)
      useEditorStore.getState().setCurrentFile(fileD)
      await flushMicrotasks()

      assert.equal(harness.prompts.length, 1)
      harness.cancelPrompt()
      await flushMicrotasks()

      assert.equal(useEditorStore.getState().currentFile, fileA, 'cancel must keep active file on A')
      assert.equal(harness.tabs[0].dirty, true, 'cancel must keep A dirty')
      assert.deepEqual(harness.tabs.map((tab) => tab.path), [fileA], 'cancel must not open B, C, D')
      assert.equal(harness.queue.size(), 0, 'cancel must clear pending queue')

      useEditorStore.getState().setCurrentFile(fileE)
      await flushMicrotasks()
      assert.equal(harness.prompts.length, 2)
      harness.confirmSave()

      assert.deepEqual(harness.openedOrder, [fileE], 'subsequent confirm must only open E, not cancelled B/C/D')
      assert.equal(useEditorStore.getState().currentFile, fileE)
    } finally {
      harness.dispose()
    }
  })

  // 4. Save As synchronous callback debounce: marking tab clean before microtask opens target without prompting.
  await withPlatform('Linux x86_64', async () => {
    const source = '/tmp/wae-nav-queue/Source.xlsx'
    const savedCopy = '/tmp/wae-nav-queue/Source-copy.xlsx'
    const harness = createEditorGuardHarness(source, true)
    try {
      useEditorStore.getState().setCurrentFile(savedCopy)
      useEditorStore.getState().setCurrentFile('/tmp/wae-nav-queue//Source-copy.xlsx')
      // Simulate synchronous handleSaveSuccess updating the tab before microtask runs.
      harness.tabs[0].path = savedCopy
      harness.tabs[0].dirty = false

      await flushMicrotasks()

      assert.equal(harness.prompts.length, 0, 'synchronous Save As completion must not show save prompt')
      assert.equal(harness.openedOrder.length, 1, 'duplicate normalized Save As paths must collapse to a single open')
      assert.equal(harness.tabs.length, 1, 'Save As transition must not duplicate the renamed tab')
      assert.equal(harness.queue.size(), 0)
    } finally {
      harness.dispose()
    }
  })

  // 5. Deduplication edge cases: duplicate paths & active dirty tab path folded via pathKey (including Windows case/slashes).
  await withPlatform('Win32', async () => {
    const fileA = 'C:\\Work\\A.docx'
    const fileAVariant = 'c:/work/a.docx'
    const fileB = 'C:\\Work\\B.docx'
    const fileBVariant = 'c:/work/b.docx'
    const fileC = 'C:\\Work\\C.docx'
    const harness = createEditorGuardHarness(fileA, true)
    try {
      useEditorStore.getState().setCurrentFile(fileAVariant)
      useEditorStore.getState().setCurrentFile(fileB)
      useEditorStore.getState().setCurrentFile(fileC)
      useEditorStore.getState().setCurrentFile(fileBVariant)
      await flushMicrotasks()

      assert.equal(harness.prompts.length, 1)
      assert.equal(harness.queue.size(), 2, 'active tab A and duplicate Windows variant of B must be folded')

      harness.confirmSave()

      assert.equal(harness.openedOrder.length, 2)
      assert.ok(isSamePath(harness.openedOrder[0]!, fileB), 'first opened file must preserve B FIFO slot')
      assert.ok(isSamePath(harness.openedOrder[1]!, fileC), 'second opened file must be C')
      assert.equal(harness.tabs.length, 3, 'tabs must contain only A, B, C without duplicates')
      assert.equal(useEditorStore.getState().currentFile, fileC)
    } finally {
      harness.dispose()
    }
  })

  // 6. Source wiring guard: LightweightDocumentEditor must use the FIFO navigation guard queue and clear it on cancel.
  const editorSource = fs.readFileSync(
    path.join(root, 'src', 'lightweight-office', 'LightweightDocumentEditor.tsx'),
    'utf8',
  )
  assert.match(editorSource, /createPendingNavigationQueue/)
  assert.match(editorSource, /createDocumentNavigationGuardHandler/)
  assert.match(editorSource, /openQueuedDestinations/)
  assert.match(editorSource, /onCancel=\{cancelNavigationPrompt\}/)

  console.log('test-navigation-guard-queue: all assertions passed')
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
