import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { documentBridge } from '../../src/lightweight-office/agent/document-bridge'
import { resolveSavePathForWord } from '../../src/lightweight-office/utils/doc-compat'

// WordEditor.tsx imports CSS assets at module top level; stub .css for Node tsx execution.
const require = createRequire(import.meta.url)
require.extensions['.css'] = () => {}

type ResolveWordBridgePath = (filePath: string) => string

function createMockWordSuperdoc(initialText: string) {
  const insertedContent: string[] = []
  const activeEditor = {
    state: {
      doc: {
        content: { size: Math.max(1, initialText.length) },
        textContent: initialText,
        descendants(visitor: (node: { isText: boolean; text: string }, position: number) => void) {
          visitor({ isText: true, text: initialText }, 1)
        },
      },
      tr: {
        insertText() {
          return this
        },
      },
    },
    view: {
      dispatch() {},
    },
    commands: {
      insertContent(html: string) {
        insertedContent.push(html)
      },
      insertContentAt(_position: number, html: string) {
        insertedContent.push(html)
      },
    },
  }
  return {
    superdoc: { activeEditor } as never,
    insertedContent,
  }
}

async function verifyLegacyFormatBridgePath(
  resolveWordBridgePath: ResolveWordBridgePath,
  openPath: string,
  expectedSaveAsPath: string,
): Promise<void> {
  assert.equal(resolveSavePathForWord(openPath), expectedSaveAsPath)
  assert.equal(resolveWordBridgePath(openPath), openPath)

  const { superdoc, insertedContent } = createMockWordSuperdoc(`Draft content for ${openPath}`)

  // Old-red baseline: registering resolveSavePathForWord (.docx) while AgentSidebar
  // starts the run with the original openPath (.doc / .odt) fails with STALE_DOCUMENT_TARGET.
  documentBridge.clear()
  documentBridge.setWord(superdoc, resolveSavePathForWord(openPath))
  const mismatchedRunId = `mismatched-${openPath}`
  documentBridge.beginRun(mismatchedRunId, openPath)

  const staleRead = await documentBridge.execute({
    action: 'readDocument',
    runId: mismatchedRunId,
    operationId: `stale-read-${openPath}`,
  }) as { success: boolean; stale?: boolean; error?: string }
  assert.equal(staleRead.success, false)
  assert.equal(staleRead.stale, true)
  assert.equal(staleRead.error, 'STALE_DOCUMENT_TARGET')

  const staleWrite = await documentBridge.execute({
    action: 'insertText',
    text: 'Should be rejected',
    runId: mismatchedRunId,
    operationId: `stale-write-${openPath}`,
  }) as { success: boolean; stale?: boolean; error?: string }
  assert.equal(staleWrite.success, false)
  assert.equal(staleWrite.stale, true)
  assert.equal(staleWrite.error, 'STALE_DOCUMENT_TARGET')
  assert.equal(insertedContent.length, 0)
  documentBridge.endRun(mismatchedRunId)

  // New-green behavior: registering resolveWordBridgePath(openPath) matches AgentSidebar's beginRun.
  documentBridge.clear()
  documentBridge.setWord(superdoc, resolveWordBridgePath(openPath))
  const matchedRunId = `matched-${openPath}`
  documentBridge.beginRun(matchedRunId, openPath)

  const liveRead = await documentBridge.execute({
    action: 'readDocument',
    runId: matchedRunId,
    operationId: `live-read-${openPath}`,
  }) as { success: boolean; content?: string; error?: string }
  assert.equal(liveRead.success, true)
  assert.equal(liveRead.content, `Draft content for ${openPath}`)
  assert.notEqual(liveRead.error, 'STALE_DOCUMENT_TARGET')

  const liveWrite = await documentBridge.execute({
    action: 'insertText',
    text: 'Agent edit on legacy doc',
    runId: matchedRunId,
    operationId: `live-write-${openPath}`,
    baseRevision: 0,
  }) as { success: boolean; error?: string }
  assert.equal(liveWrite.success, true)
  assert.notEqual(liveWrite.error, 'STALE_DOCUMENT_TARGET')
  assert.deepEqual(insertedContent, ['<p>Agent edit on legacy doc</p>'])

  documentBridge.endRun(matchedRunId)
  documentBridge.clear()
}

async function verifyNativeDocxUnchanged(resolveWordBridgePath: ResolveWordBridgePath): Promise<void> {
  const docxPath = '/tmp/docs/native.docx'
  assert.equal(resolveSavePathForWord(docxPath), docxPath)
  assert.equal(resolveWordBridgePath(docxPath), docxPath)

  const { superdoc } = createMockWordSuperdoc('Native DOCX content')
  documentBridge.clear()
  documentBridge.setWord(superdoc, resolveWordBridgePath(docxPath))
  documentBridge.beginRun('native-docx-run', docxPath)

  const readResult = await documentBridge.execute({
    action: 'readDocument',
    runId: 'native-docx-run',
    operationId: 'native-docx-read',
  }) as { success: boolean; content?: string }
  assert.equal(readResult.success, true)
  assert.equal(readResult.content, 'Native DOCX content')

  documentBridge.endRun('native-docx-run')
  documentBridge.clear()
}

async function verifyPostSaveAsTransitionToDocx(resolveWordBridgePath: ResolveWordBridgePath): Promise<void> {
  const originalPath = '/tmp/docs/report.doc'
  const savedDocxPath = '/tmp/docs/report.docx'

  const initialDoc = createMockWordSuperdoc('Before Save As')
  documentBridge.clear()
  documentBridge.setWord(initialDoc.superdoc, resolveWordBridgePath(originalPath))
  documentBridge.beginRun('pre-save-as-run', originalPath)

  const preSaveRead = await documentBridge.execute({
    action: 'readDocument',
    runId: 'pre-save-as-run',
    operationId: 'pre-save-as-read',
  }) as { success: boolean; content?: string }
  assert.equal(preSaveRead.success, true)
  assert.equal(preSaveRead.content, 'Before Save As')

  // Simulate enqueueWordSave -> setCurrentFile(savedDocxPath) -> WordEditor reload & onReady.
  const reloadedDoc = createMockWordSuperdoc('After Save As')
  documentBridge.clear()
  documentBridge.setWord(reloadedDoc.superdoc, resolveWordBridgePath(savedDocxPath))
  assert.equal(documentBridge.getState().filePath, savedDocxPath)

  // Stale run bound to the old .doc path must now be rejected.
  const staleAfterSaveAs = await documentBridge.execute({
    action: 'insertText',
    text: 'Stale write after Save As',
    runId: 'pre-save-as-run',
    operationId: 'stale-after-save-as',
  }) as { success: boolean; stale?: boolean; error?: string }
  assert.equal(staleAfterSaveAs.success, false)
  assert.equal(staleAfterSaveAs.stale, true)
  assert.equal(staleAfterSaveAs.error, 'STALE_DOCUMENT_TARGET')
  assert.equal(reloadedDoc.insertedContent.length, 0)

  // New run bound to the saved .docx path succeeds.
  documentBridge.beginRun('post-save-as-run', savedDocxPath)
  const postSaveRead = await documentBridge.execute({
    action: 'readDocument',
    runId: 'post-save-as-run',
    operationId: 'post-save-as-read',
  }) as { success: boolean; content?: string }
  assert.equal(postSaveRead.success, true)
  assert.equal(postSaveRead.content, 'After Save As')

  const postSaveWrite = await documentBridge.execute({
    action: 'insertText',
    text: 'Post Save As edit',
    runId: 'post-save-as-run',
    operationId: 'post-save-as-write',
    baseRevision: 0,
  }) as { success: boolean }
  assert.equal(postSaveWrite.success, true)
  assert.deepEqual(reloadedDoc.insertedContent, ['<p>Post Save As edit</p>'])

  documentBridge.endRun('pre-save-as-run')
  documentBridge.endRun('post-save-as-run')
  documentBridge.clear()
}

function verifyWordEditorSourceWiring(): void {
  const sourcePath = resolve(process.cwd(), 'src/lightweight-office/editors/WordEditor.tsx')
  const source = readFileSync(sourcePath, 'utf8')

  assert.match(
    source,
    /export function resolveWordBridgePath\(filePath: string\): string\s*\{\s*return filePath\s*\}/,
    'WordEditor.tsx must export resolveWordBridgePath returning filePath',
  )
  assert.match(
    source,
    /documentBridge\.setWord\(event\.superdoc,\s*resolveWordBridgePath\(filePath\)\)/,
    'WordEditor.tsx must register resolveWordBridgePath(filePath) in documentBridge.setWord',
  )
  assert.doesNotMatch(
    source,
    /documentBridge\.setWord\([^)]*savePathRef\.current/,
    'WordEditor.tsx must not pass savePathRef.current to documentBridge.setWord',
  )
  assert.match(
    source,
    /savePathRef\.current\s*=\s*resolveSavePathForWord\(filePath\)/,
    'WordEditor.tsx must keep savePathRef.current assigned via resolveSavePathForWord(filePath) for Save As',
  )
}

async function main(): Promise<void> {
  const { resolveWordBridgePath } = await import('../../src/lightweight-office/editors/WordEditor.tsx')
  await verifyLegacyFormatBridgePath(resolveWordBridgePath, '/tmp/docs/report.doc', '/tmp/docs/report.docx')
  await verifyLegacyFormatBridgePath(resolveWordBridgePath, '/tmp/docs/notes.odt', '/tmp/docs/notes.docx')
  await verifyNativeDocxUnchanged(resolveWordBridgePath)
  await verifyPostSaveAsTransitionToDocx(resolveWordBridgePath)
  verifyWordEditorSourceWiring()
  console.log('word-legacy-format-bridge-path-mismatch: PASS')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
