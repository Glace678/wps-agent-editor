import assert from 'node:assert/strict'
import { desktopApi } from '../src/platform'
import {
  getCachedSystemFontFaces,
  loadSystemFontFaces,
  type SystemFontFace,
} from '../src/lightweight-office/utils/system-fonts'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeFontFace(overrides: Partial<SystemFontFace> & Pick<SystemFontFace, 'fontId' | 'familyName'>): SystemFontFace {
  return {
    displayName: overrides.familyName,
    faceName: 'Regular',
    faceIndex: 0,
    weight: 400,
    style: 'normal',
    stretch: 5,
    embedding: 'installable',
    subsetAllowed: true,
    outlineEmbeddingAllowed: true,
    ...overrides,
  }
}

async function testRetryAfterTransientIpcRejection(): Promise<void> {
  let calls = 0
  const recoveredFaces = [
    makeFontFace({ fontId: 'font-simsun', familyName: 'SimSun', displayName: 'SimSun' }),
  ]

  desktopApi.documents.listFonts = async () => {
    calls += 1
    if (calls === 1) {
      throw new Error('transient IPC error')
    }
    return recoveredFaces
  }

  const fallbackResult = await loadSystemFontFaces('en')
  assert.equal(calls, 1)
  assert.ok(fallbackResult.length > 0, 'failed IPC call should still return fallback faces')
  assert.equal(fallbackResult[0]?.fontId, '', 'fallback faces should have empty fontId')
  assert.equal(
    getCachedSystemFontFaces('en'),
    null,
    'failed IPC call must not populate resolvedSystemFontFaces cache',
  )

  const recoveredResult = await loadSystemFontFaces('en')
  assert.equal(calls, 2, 'subsequent call after rejection should retry IPC')
  assert.deepEqual(recoveredResult, recoveredFaces)
  assert.deepEqual(
    getCachedSystemFontFaces('en'),
    recoveredFaces,
    'successful non-empty IPC response should populate cache',
  )

  const cachedResult = await loadSystemFontFaces('en')
  assert.equal(calls, 2, 'cached non-empty response should not trigger another IPC call')
  assert.deepEqual(cachedResult, recoveredFaces)
}

async function testRetryAfterEmptyIpcResponse(): Promise<void> {
  let calls = 0
  const recoveredFaces = [
    makeFontFace({ fontId: 'font-yahei', familyName: 'Microsoft YaHei', displayName: '微软雅黑' }),
  ]

  desktopApi.documents.listFonts = async () => {
    calls += 1
    if (calls === 1) {
      return []
    }
    return recoveredFaces
  }

  const fallbackResult = await loadSystemFontFaces('zh-CN')
  assert.equal(calls, 1)
  assert.ok(fallbackResult.length > 0, 'empty IPC response should return fallback faces')
  assert.equal(
    getCachedSystemFontFaces('zh-CN'),
    null,
    'empty IPC response must not populate resolvedSystemFontFaces cache',
  )

  const recoveredResult = await loadSystemFontFaces('zh-CN')
  assert.equal(calls, 2, 'subsequent call after empty response should retry IPC')
  assert.deepEqual(recoveredResult, recoveredFaces)
  assert.deepEqual(getCachedSystemFontFaces('zh-CN'), recoveredFaces)
}

async function testInFlightDeduplicationAndRecovery(): Promise<void> {
  const firstAttempt = createDeferred<SystemFontFace[]>()
  const recoveredFaces = [
    makeFontFace({ fontId: 'font-meiryo', familyName: 'Meiryo', displayName: 'メイリオ' }),
  ]
  let calls = 0

  desktopApi.documents.listFonts = () => {
    calls += 1
    if (calls === 1) {
      return firstAttempt.promise
    }
    return Promise.resolve(recoveredFaces)
  }

  const p1 = loadSystemFontFaces('ja')
  const p2 = loadSystemFontFaces('ja')
  assert.equal(p1, p2, 'concurrent calls should share the in-flight IPC promise')
  assert.equal(calls, 1)

  firstAttempt.reject(new Error('IPC timeout'))
  const [r1, r2] = await Promise.all([p1, p2])
  assert.ok(r1.length > 0 && r2.length > 0)
  assert.equal(getCachedSystemFontFaces('ja'), null)

  const r3 = await loadSystemFontFaces('ja')
  assert.equal(calls, 2, 'call after in-flight failure should retry IPC')
  assert.deepEqual(r3, recoveredFaces)
  assert.deepEqual(getCachedSystemFontFaces('ja'), recoveredFaces)
}

async function main(): Promise<void> {
  const originalListFonts = desktopApi.documents.listFonts
  try {
    await testRetryAfterTransientIpcRejection()
    await testRetryAfterEmptyIpcResponse()
    await testInFlightDeduplicationAndRecovery()
    console.log('System fonts IPC cache retry tests passed')
  } finally {
    desktopApi.documents.listFonts = originalListFonts
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
