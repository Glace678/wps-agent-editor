import assert from 'node:assert/strict'
import {
  commitDocumentNavigation,
  registerDocumentNavigationGuard,
  useEditorStore,
} from '../src/stores/editor.store'

function resetStore(): void {
  useEditorStore.setState({
    currentFile: null,
    fileName: null,
    editorReady: false,
    isDirty: false,
    saveWarning: null,
  })
}

function countNotifications(fn: () => void): number {
  let count = 0
  const unsubscribe = useEditorStore.subscribe(() => {
    count += 1
  })
  try {
    fn()
  } finally {
    unsubscribe()
  }
  return count
}

function testNoopWritesTriggerZeroNotifications(): void {
  resetStore()

  // Seed non-default state first.
  useEditorStore.getState().setCurrentFile('/workspace/doc.md')
  useEditorStore.getState().setEditorReady(true)
  useEditorStore.getState().setIsDirty(true)
  useEditorStore.getState().setSaveWarning('autosave-warning')

  const dirtyNotifies = countNotifications(() => {
    for (let i = 0; i < 1000; i += 1) {
      useEditorStore.getState().setIsDirty(true)
    }
  })
  assert.equal(dirtyNotifies, 0, '1000 identical setIsDirty calls must trigger 0 notifications')

  const sameFileNotifies = countNotifications(() => {
    for (let i = 0; i < 1000; i += 1) {
      useEditorStore.getState().setCurrentFile('/workspace/doc.md')
    }
  })
  assert.equal(sameFileNotifies, 0, '1000 identical setCurrentFile calls must trigger 0 notifications')

  const readyNotifies = countNotifications(() => {
    for (let i = 0; i < 1000; i += 1) {
      useEditorStore.getState().setEditorReady(true)
    }
  })
  assert.equal(readyNotifies, 0, '1000 identical setEditorReady calls must trigger 0 notifications')

  const warningNotifies = countNotifications(() => {
    for (let i = 0; i < 1000; i += 1) {
      useEditorStore.getState().setSaveWarning('autosave-warning')
    }
  })
  assert.equal(warningNotifies, 0, '1000 identical setSaveWarning calls must trigger 0 notifications')

  const commitNotifies = countNotifications(() => {
    for (let i = 0; i < 1000; i += 1) {
      commitDocumentNavigation('/workspace/doc.md')
    }
  })
  assert.equal(commitNotifies, 0, '1000 identical commitDocumentNavigation calls must trigger 0 notifications')

  // Null/default state should also skip redundant notifications.
  resetStore()
  const nullNotifies = countNotifications(() => {
    for (let i = 0; i < 1000; i += 1) {
      useEditorStore.getState().setCurrentFile(null)
      commitDocumentNavigation(null)
      useEditorStore.getState().setEditorReady(false)
      useEditorStore.getState().setIsDirty(false)
      useEditorStore.getState().setSaveWarning(null)
    }
  })
  assert.equal(nullNotifies, 0, 'Repeated default/null writes must trigger 0 notifications')
}

function testRealTransitionsStillNotifyOnce(): void {
  resetStore()

  assert.equal(
    countNotifications(() => useEditorStore.getState().setEditorReady(true)),
    1,
  )
  assert.equal(useEditorStore.getState().editorReady, true)
  assert.equal(
    countNotifications(() => useEditorStore.getState().setEditorReady(false)),
    1,
  )
  assert.equal(useEditorStore.getState().editorReady, false)

  assert.equal(
    countNotifications(() => useEditorStore.getState().setIsDirty(true)),
    1,
  )
  assert.equal(useEditorStore.getState().isDirty, true)
  assert.equal(
    countNotifications(() => useEditorStore.getState().setIsDirty(false)),
    1,
  )
  assert.equal(useEditorStore.getState().isDirty, false)

  assert.equal(
    countNotifications(() => useEditorStore.getState().setSaveWarning('disk full')),
    1,
  )
  assert.equal(useEditorStore.getState().saveWarning, 'disk full')
  assert.equal(
    countNotifications(() => useEditorStore.getState().setSaveWarning(null)),
    1,
  )
  assert.equal(useEditorStore.getState().saveWarning, null)

  assert.equal(
    countNotifications(() => useEditorStore.getState().setCurrentFile('/workspace/a.txt')),
    1,
  )
  assert.equal(useEditorStore.getState().currentFile, '/workspace/a.txt')
  assert.equal(useEditorStore.getState().fileName, 'a.txt')

  // Explicit fileName override on the same path must notify and update fileName.
  assert.equal(
    countNotifications(() => useEditorStore.getState().setCurrentFile('/workspace/a.txt', 'Custom Title')),
    1,
  )
  assert.equal(useEditorStore.getState().fileName, 'Custom Title')

  // Repeating the same path + explicit fileName override must be a no-op.
  assert.equal(
    countNotifications(() => useEditorStore.getState().setCurrentFile('/workspace/a.txt', 'Custom Title')),
    0,
  )

  // Dropping the explicit override restores baseName(path) and notifies once.
  assert.equal(
    countNotifications(() => useEditorStore.getState().setCurrentFile('/workspace/a.txt')),
    1,
  )
  assert.equal(useEditorStore.getState().fileName, 'a.txt')
}

function testSamePathDifferentSlashAndNavigationGuard(): void {
  resetStore()

  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  try {
    Object.defineProperty(globalThis, 'navigator', { value: { platform: 'Win32' }, configurable: true })

    const backslashPath = 'C:\\workspace\\notes.txt'
    const slashPath = 'C:/workspace/notes.txt'
    const otherPath = 'C:/workspace/other.txt'

    useEditorStore.getState().setCurrentFile(backslashPath)
    assert.equal(useEditorStore.getState().currentFile, backslashPath)
    assert.equal(useEditorStore.getState().fileName, 'notes.txt')

    let guardCalls = 0
    const deferred: Array<() => void> = []
    const unguard = registerDocumentNavigationGuard((_path, open) => {
      guardCalls += 1
      deferred.push(open)
      return true
    })

    try {
      // Same path via isSamePath with different slash style bypasses navigationGuard
      // while still updating currentFile because the raw path string changed.
      const slashNotifies = countNotifications(() => {
        useEditorStore.getState().setCurrentFile(slashPath)
      })
      assert.equal(guardCalls, 0, 'Same path with different slashes must not trigger navigationGuard')
      assert.equal(slashNotifies, 1, 'Different slash format must update currentFile')
      assert.equal(useEditorStore.getState().currentFile, slashPath)

      // Repeating slashPath now triggers 0 notifications.
      assert.equal(
        countNotifications(() => useEditorStore.getState().setCurrentFile(slashPath)),
        0,
      )

      // Different path must be intercepted by navigationGuard with 0 notifications until approved.
      const blockedNotifies = countNotifications(() => {
        useEditorStore.getState().setCurrentFile(otherPath, 'Other Notes')
      })
      assert.equal(guardCalls, 1, 'Different path must invoke navigationGuard')
      assert.equal(blockedNotifies, 0, 'Blocked navigation must not notify subscribers')
      assert.equal(useEditorStore.getState().currentFile, slashPath)
      assert.equal(deferred.length, 1)

      // Approving deferred navigation updates state and notifies once.
      const approvedNotifies = countNotifications(() => {
        deferred[0]()
      })
      assert.equal(approvedNotifies, 1)
      assert.equal(useEditorStore.getState().currentFile, otherPath)
      assert.equal(useEditorStore.getState().fileName, 'Other Notes')
    } finally {
      unguard()
    }
  } finally {
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator)
    else delete (globalThis as Record<string, unknown>).navigator
  }
}

testNoopWritesTriggerZeroNotifications()
testRealTransitionsStillNotifyOnce()
testSamePathDifferentSlashAndNavigationGuard()
console.log('Editor store equality guard tests passed')
