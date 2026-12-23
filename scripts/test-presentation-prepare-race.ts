import assert from 'node:assert/strict'
import { prepareCurrentPresentation } from '../src/lightweight-office/utils/file-io'

function deferredBytes() {
  let fulfill: (value: { buffer: ArrayBuffer }) => void = () => {
    throw new Error('Presentation fixture was not initialized')
  }
  const pending = new Promise<{ buffer: ArrayBuffer }>((resolve) => { fulfill = resolve })
  return { pending, finish: (buffer: ArrayBuffer) => fulfill({ buffer }) }
}

async function verifyReverseCompletion(nextPath: string) {
  const oldPath = '/workspace/one.pptx'
  const oldBytes = Uint8Array.of(1).buffer
  const newBytes = Uint8Array.of(2).buffer
  const older = deferredBytes()
  const newer = deferredBytes()
  const oldGeneration = new AbortController()
  const newGeneration = new AbortController()
  const published: Array<{ buffer: ArrayBuffer; path: string }> = []
  const publish = (buffer: ArrayBuffer, path: string) => { published.push({ buffer, path }) }

  const openOld = prepareCurrentPresentation(oldPath, oldGeneration.signal, publish, (path) => {
    assert.equal(path, oldPath)
    return older.pending
  })
  oldGeneration.abort()
  const openNew = prepareCurrentPresentation(nextPath, newGeneration.signal, publish, (path) => {
    assert.equal(path, nextPath)
    return newer.pending
  })

  newer.finish(newBytes)
  assert.equal(await openNew, newBytes)
  older.finish(oldBytes)
  assert.equal(await openOld, null)
  assert.deepEqual(published, [{ buffer: newBytes, path: nextPath }])
}

async function main() {
  await verifyReverseCompletion('/workspace/two.pptx')
  await verifyReverseCompletion('/workspace/one.pptx')
  console.log('Presentation prepare race: switched tab and same-path reopen passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
