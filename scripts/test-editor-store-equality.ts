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
  const unsubscribe = useEditorStore.subscribe(() => { count += 1 })
  try { fn() } finally { unsubscribe() }
  return count
}

function testNoopWritesTriggerZeroNotifications(): void {
  resetStore()
  useEditorStore.getState().setCurrentFile('/workspace/doc.md')
  useEditorStore.getState().setEditorReady(true)
  useEditorStore.getState().setIsDirty(true)
  useEditorStore.getState().setSaveWarning('autosave-warning')

  assert.equal(countNotifications(() => {
    for (let i = 0; i < 1000; i += 1) useEditorStore.getState().setIsDirty(true)
  }), 0)
  assert.equal(countNotifications(() => {
    for (let i = 0; i < 1000; i += 1) useEditorStore.getState().setCurrentFile('/workspace/doc.md')
  }), 0)
  assert.equal(countNotifications(() => {
    for (let i = 0; i < 1000; i += 1) useEditorStore.getState().setEditorReady(true)
  }), 0)
  assert.equal(countNotifications(() => {
    for (let i = 0; i < 1000; i += 1) useEditorStore.getState().setSaveWarning('autosave-warning')
  }), 0)
  assert.equal(countNotifications(() => {
    for (let i = 0; i < 1000; i += 1) commitDocumentNavigation('/workspace/doc.md')
  }), 0)

  resetStore()
  assert.equal(countNotifications(() => {
    for (let i = 0; i < 1000; i += 1) {
      useEditorStore.getState().setCurrentFile(null)
      commitDocumentNavigation(null)
      useEditorStore.getState().setEditorReady(false)
      useEditorStore.getState().setIsDirty(false)
      useEditorStore.getState().setSaveWarning(null)
    }
  }), 0)
}

function testRealTransitionsStillNotifyOnce(): void {
  resetStore()
  assert.equal(countNotifications(() => useEditorStore.getState().setEditorReady(true)), 1)
  assert.equal(countNotifications(() => useEditorStore.getState().setEditorReady(false)), 1)
  assert.equal(countNotifications(() => useEditorStore.getState().setIsDirty(true)), 1)
  assert.equal(countNotifications(() => useEditorStore.getState().setIsDirty(false)), 1)
  assert.equal(countNotifications(() => useEditorStore.getState().setSaveWarning('disk full')), 1)
  assert.equal(countNotifications(() => useEditorStore.getState().setSaveWarning(null)), 1)

  assert.equal(countNotifications(() => useEditorStore.getState().setCurrentFile('/workspace/a.txt')), 1)
  assert.equal(useEditorStore.getState().fileName, 'a.txt')
  assert.equal(countNotifications(() => useEditorStore.getState().setCurrentFile('/workspace/a.txt', 'Custom Title')), 1)
  assert.equal(useEditorStore.getState().fileName, 'Custom Title')
  assert.equal(countNotifications(() => useEditorStore.getState().setCurrentFile('/workspace/a.txt', 'Custom Title')), 0)
  assert.equal(countNotifications(() => useEditorStore.getState().setCurrentFile('/workspace/a.txt')), 1)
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

    let guardCalls = 0
    const deferred: Array<() => void> = []
    const unguard = registerDocumentNavigationGuard((_path, open) => {
      guardCalls += 1
      deferred.push(open)
      return true
    })
    try {
      const slashNotifies = countNotifications(() => useEditorStore.getState().setCurrentFile(slashPath))
      assert.equal(guardCalls, 0)
      assert.equal(slashNotifies, 1)
      assert.equal(countNotifications(() => useEditorStore.getState().setCurrentFile(slashPath)), 0)

      const blockedNotifies = countNotifications(() => useEditorStore.getState().setCurrentFile(otherPath, 'Other Notes'))
      assert.equal(guardCalls, 1)
      assert.equal(blockedNotifies, 0)
      assert.equal(countNotifications(() => { deferred[0]() }), 1)
      assert.equal(useEditorStore.getState().currentFile, otherPath)
      assert.equal(useEditorStore.getState().fileName, 'Other Notes')
    } finally { unguard() }
  } finally {
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator)
    else delete (globalThis as Record<string, unknown>).navigator
  }
}

testNoopWritesTriggerZeroNotifications()
testRealTransitionsStillNotifyOnce()
testSamePathDifferentSlashAndNavigationGuard()
console.log('Editor store equality guard tests passed')
