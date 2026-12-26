import assert from 'node:assert/strict'
import {
  hasUnreportedDraft,
  registerDocumentDirtyProbe,
  registerDocumentNavigationGuard,
  useEditorStore,
} from '../src/stores/editor.store'
import {
  selectFileSession,
  useFileSessionStore,
} from '../src/stores/file-session.store'

useFileSessionStore.getState().hydrate({
  mainDirectory: 'C:\\workspace',
  currentDirectory: 'C:\\workspace\\docs',
  recentDirectories: [
    'C:\\workspace\\docs',
    'c:/workspace/docs',
    'C:\\workspace',
  ],
  openFiles: [
    'C:\\workspace\\one.txt',
    'c:/workspace/one.txt',
    'C:\\workspace\\two.docx',
  ],
  activeFile: 'C:\\workspace\\two.docx',
})

let session = selectFileSession(useFileSessionStore.getState())
assert.deepEqual(session.recentDirectories, [
  'C:\\workspace\\docs',
  'C:\\workspace',
])
assert.deepEqual(session.openFiles, [
  'C:\\workspace\\one.txt',
  'C:\\workspace\\two.docx',
])
assert.equal(session.activeFile, 'C:\\workspace\\two.docx')

useFileSessionStore.getState().visitDirectory('C:\\workspace\\src')
session = selectFileSession(useFileSessionStore.getState())
assert.equal(session.currentDirectory, 'C:\\workspace\\src')
assert.deepEqual(session.recentDirectories.slice(0, 3), [
  'C:\\workspace\\src',
  'C:\\workspace\\docs',
  'C:\\workspace',
])

useFileSessionStore.getState().setDocuments([
  'C:\\workspace\\two.docx',
  'C:\\workspace\\one.txt',
], 'C:\\workspace\\one.txt')
session = selectFileSession(useFileSessionStore.getState())
assert.deepEqual(session.openFiles, [
  'C:\\workspace\\two.docx',
  'C:\\workspace\\one.txt',
])
assert.equal(session.activeFile, 'C:\\workspace\\one.txt')

useFileSessionStore.getState().setDocuments(session.openFiles, 'C:\\missing.txt')
assert.equal(useFileSessionStore.getState().activeFile, null)

const first = '/workspace/first.txt'
const second = '/workspace/second.txt'
useEditorStore.getState().setCurrentFile(first)
const deferred: Array<() => void> = []
const unregisterNavigation = registerDocumentNavigationGuard((path, open) => {
  assert.equal(path, second)
  deferred.push(open)
  return true
})
useEditorStore.getState().setCurrentFile(second, 'Second file')
assert.equal(useEditorStore.getState().currentFile, first)
assert.equal(deferred.length, 1)
deferred[0]()
assert.equal(useEditorStore.getState().currentFile, second)
assert.equal(useEditorStore.getState().fileName, 'Second file')
unregisterNavigation()

const cleanupOldProbe = registerDocumentDirtyProbe(second, () => false)
const cleanupNewProbe = registerDocumentDirtyProbe(second, () => true)
cleanupOldProbe() // A delayed release may not remove the currently mounted editor.
assert.equal(hasUnreportedDraft(second), true)
assert.equal(hasUnreportedDraft(first), false)
cleanupNewProbe()
assert.equal(hasUnreportedDraft(second), false)

// Windows-style mixed slashes and case must resolve to the same dirty probe and current file.
const winSlash = 'C:/Workspace/Notes.txt'
const winBackslash = 'c:\\workspace\\notes.txt'
const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
try {
  Object.defineProperty(globalThis, 'navigator', { value: { platform: 'Win32' }, configurable: true })
  const cleanupWinProbe = registerDocumentDirtyProbe(winBackslash, () => true)
  assert.equal(hasUnreportedDraft(winSlash), true)
  cleanupWinProbe()
  assert.equal(hasUnreportedDraft(winSlash), false)

  useEditorStore.getState().setCurrentFile(winBackslash)
  let guardCalls = 0
  const unguard = registerDocumentNavigationGuard(() => {
    guardCalls += 1
    return true
  })
  useEditorStore.getState().setCurrentFile(winSlash)
  assert.equal(guardCalls, 0, 'Same Windows path with different case/slashes must not trigger navigation guard')
  unguard()
} finally {
  if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator)
  else delete (globalThis as Record<string, unknown>).navigator
}

// UNC paths must preserve their leading // identity so they never collide with
// POSIX paths, while still deduplicating mixed-case / mixed-slash UNC variants.
useFileSessionStore.getState().hydrate({
  mainDirectory: '\\\\fileserver\\shared',
  currentDirectory: '\\\\fileserver\\shared\\docs',
  recentDirectories: [
    '\\\\FILESERVER\\Shared\\docs',
    '//fileserver/shared//docs',
    '/fileserver/shared/docs',
  ],
  openFiles: [
    '\\\\fileserver\\shared\\budget.xlsx',
    '\\\\FILESERVER\\Shared\\Budget.xlsx',
    '//fileserver/shared//budget.xlsx',
    '/fileserver/shared/budget.xlsx',
  ],
  activeFile: '//FILESERVER/Shared/Budget.xlsx',
})
session = selectFileSession(useFileSessionStore.getState())
assert.deepEqual(session.recentDirectories, [
  '\\\\FILESERVER\\Shared\\docs',
  '/fileserver/shared/docs',
])
assert.deepEqual(session.openFiles, [
  '\\\\fileserver\\shared\\budget.xlsx',
  '/fileserver/shared/budget.xlsx',
])
assert.equal(session.activeFile, '\\\\fileserver\\shared\\budget.xlsx')

console.log('PASS  file session hydration, directory history, tab order, and active file, deferred navigation, and draft-probe identity')
