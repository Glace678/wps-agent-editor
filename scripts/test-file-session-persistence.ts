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

console.log('PASS  file session hydration, directory history, tab order, and active file, deferred navigation, and draft-probe identity')
