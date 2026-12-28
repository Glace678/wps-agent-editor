import assert from 'node:assert/strict'
import {
  clearPreparedFileCache,
  invalidatePreparedFileCache,
  prepareCurrentPresentation,
  readPresentationBuffer,
} from '../src/lightweight-office/utils/file-io'
import { desktopApi } from '../src/platform'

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

async function verifyInvalidateForcesFreshPrepare() {
  const prevStat = desktopApi.files.stat
  const prevPrepare = desktopApi.documents.preparePresentation
  const targetPath = '/workspace/retry-target.ppt'
  const otherPath = '/workspace/other-open-tab.pptx'

  try {
    clearPreparedFileCache()
    const prepareCounts = new Map<string, number>()

    desktopApi.files.stat = async (path: string) => ({
      exists: true,
      size: 64,
      modifiedAt: 1700000000000,
      createdAt: 1700000000000,
      extension: path.endsWith('.ppt') ? 'ppt' : 'pptx',
    })
    desktopApi.documents.preparePresentation = async (path: string) => {
      const count = (prepareCounts.get(path) ?? 0) + 1
      prepareCounts.set(path, count)
      return {
        data: Uint8Array.of(count, 2, 3, 4),
        encoding: 'binary',
        convertedFromLegacy: path.endsWith('.ppt'),
        converter: path.endsWith('.ppt') ? 'libreoffice' : null,
        normalizedWmfCount: 0,
      }
    }

    const firstTarget = await readPresentationBuffer(targetPath)
    const firstOther = await readPresentationBuffer(otherPath)
    assert.equal(new Uint8Array(firstTarget.buffer)[0], 1)
    assert.equal(new Uint8Array(firstOther.buffer)[0], 1)
    assert.equal(prepareCounts.get(targetPath), 1)
    assert.equal(prepareCounts.get(otherPath), 1)

    // Without invalidation and with unchanged stat, cached buffer is reused.
    const cachedTarget = await readPresentationBuffer(targetPath)
    assert.equal(new Uint8Array(cachedTarget.buffer)[0], 1)
    assert.equal(prepareCounts.get(targetPath), 1)

    // Invalidate only targetPath: forces a fresh preparePresentation for targetPath while keeping otherPath cached.
    invalidatePreparedFileCache(targetPath)

    const retriedTarget = await readPresentationBuffer(targetPath)
    const stillCachedOther = await readPresentationBuffer(otherPath)
    assert.equal(new Uint8Array(retriedTarget.buffer)[0], 2, 'invalidated target must invoke preparePresentation again')
    assert.equal(prepareCounts.get(targetPath), 2)
    assert.equal(new Uint8Array(stillCachedOther.buffer)[0], 1, 'other open tabs must keep their cached buffer')
    assert.equal(prepareCounts.get(otherPath), 1)
  } finally {
    clearPreparedFileCache()
    desktopApi.files.stat = prevStat
    desktopApi.documents.preparePresentation = prevPrepare
  }
}

async function main() {
  await verifyReverseCompletion('/workspace/two.pptx')
  await verifyReverseCompletion('/workspace/one.pptx')
  await verifyInvalidateForcesFreshPrepare()
  console.log('Presentation prepare race and retry cache invalidation passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
