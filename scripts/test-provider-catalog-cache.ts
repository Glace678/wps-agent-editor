import assert from 'node:assert/strict'
import { desktopApi } from '../src/platform'
import {
  getCachedProvider,
  getCachedProviderCatalog,
  invalidateProviderCatalog,
  loadProviderById,
  loadProviderCatalog,
} from '../src/lib/provider-catalog-cache'
import type { ProviderDefinition } from '../src/types/provider'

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

function makeProvider(id: string, name = id, isCustom = false): ProviderDefinition {
  return {
    id,
    name,
    api: `https://${id}.example.com/v1`,
    env: [],
    npm: '@ai-sdk/openai-compatible',
    protocol: 'openai-compatible',
    models: [],
    isCustom,
  }
}

async function testForcedCatalogSupersedesOlderInFlight() {
  invalidateProviderCatalog()

  const staleRequest = createDeferred<ProviderDefinition[]>()
  const freshRequest = createDeferred<ProviderDefinition[]>()
  let listCalls = 0

  desktopApi.providers.list = () => {
    listCalls += 1
    return listCalls === 1 ? staleRequest.promise : freshRequest.promise
  }

  const stalePromise = loadProviderCatalog()
  const freshPromise = loadProviderCatalog({ force: true })

  const freshCatalog = [makeProvider('fresh-provider', 'Fresh Provider')]
  const staleCatalog = [makeProvider('stale-provider', 'Stale Provider')]

  freshRequest.resolve(freshCatalog)
  assert.deepEqual(await freshPromise, freshCatalog)
  assert.deepEqual(
    getCachedProviderCatalog()?.map((provider) => provider.id),
    ['fresh-provider'],
  )

  staleRequest.resolve(staleCatalog)
  assert.deepEqual(await stalePromise, staleCatalog)
  assert.deepEqual(
    getCachedProviderCatalog()?.map((provider) => provider.id),
    ['fresh-provider'],
    'older in-flight catalog load must not overwrite forced refresh cache',
  )
  assert.equal(getCachedProvider('stale-provider'), null)
  assert.equal(getCachedProvider('fresh-provider')?.name, 'Fresh Provider')
}

async function testForcedCatalogSupersedesOlderInFlightProviderById() {
  invalidateProviderCatalog()

  const staleById = createDeferred<ProviderDefinition | null>()
  desktopApi.providers.get = () => staleById.promise
  desktopApi.providers.list = async () => [makeProvider('openai', 'OpenAI')]

  const staleByIdPromise = loadProviderById('custom-deleted')
  await loadProviderCatalog({ force: true })

  staleById.resolve(makeProvider('custom-deleted', 'Deleted Custom', true))
  await staleByIdPromise

  assert.equal(
    getCachedProvider('custom-deleted'),
    null,
    'older in-flight loadProviderById must not repopulate after forced catalog refresh',
  )
  assert.equal(getCachedProvider('openai')?.id, 'openai')
}

async function testFullCatalogRefreshPrunesDeletedProviders() {
  invalidateProviderCatalog()

  const builtin = makeProvider('openai', 'OpenAI')
  const custom = makeProvider('custom-1', 'Custom One', true)

  desktopApi.providers.list = async () => [builtin, custom]
  desktopApi.providers.get = async (id) => (id === 'custom-extra' ? makeProvider('custom-extra', 'Extra', true) : null)

  await loadProviderCatalog()
  await loadProviderById('custom-extra')
  assert.equal(getCachedProvider('custom-1')?.id, 'custom-1')
  assert.equal(getCachedProvider('custom-extra')?.id, 'custom-extra')

  desktopApi.providers.list = async () => [builtin]
  await loadProviderCatalog({ force: true })

  assert.equal(getCachedProvider('openai')?.id, 'openai')
  assert.equal(
    getCachedProvider('custom-1'),
    null,
    'deleted provider from previous catalog must be pruned from providerByIdCache',
  )
  assert.equal(
    getCachedProvider('custom-extra'),
    null,
    'deleted provider cached via loadProviderById must be pruned on full catalog refresh',
  )
}

async function testForcedProviderByIdOutOfOrderWithoutInvalidatingOthers() {
  invalidateProviderCatalog()

  const staleP1 = createDeferred<ProviderDefinition | null>()
  const freshP1 = createDeferred<ProviderDefinition | null>()
  const unrelatedP2 = createDeferred<ProviderDefinition | null>()
  let p1Calls = 0

  desktopApi.providers.get = (id: string) => {
    if (id === 'p1') {
      p1Calls += 1
      return p1Calls === 1 ? staleP1.promise : freshP1.promise
    }
    if (id === 'p2') {
      return unrelatedP2.promise
    }
    return Promise.resolve(null)
  }

  const staleP1Promise = loadProviderById('p1')
  const p2Promise = loadProviderById('p2')
  const freshP1Promise = loadProviderById('p1', { force: true })

  const freshP1Def = makeProvider('p1', 'P1 Fresh')
  const staleP1Def = makeProvider('p1', 'P1 Stale')
  const p2Def = makeProvider('p2', 'P2 Unrelated')

  freshP1.resolve(freshP1Def)
  assert.deepEqual(await freshP1Promise, freshP1Def)

  staleP1.resolve(staleP1Def)
  assert.deepEqual(await staleP1Promise, staleP1Def)
  assert.equal(
    getCachedProvider('p1')?.name,
    'P1 Fresh',
    'older in-flight loadProviderById must not overwrite newer forced lookup for same providerId',
  )

  unrelatedP2.resolve(p2Def)
  assert.deepEqual(await p2Promise, p2Def)
  assert.equal(
    getCachedProvider('p2')?.name,
    'P2 Unrelated',
    'forced lookup for p1 must not invalidate concurrent lookup for unrelated provider p2',
  )
}

async function testNonForcedInFlightDeduplication() {
  invalidateProviderCatalog()

  const catalogDeferred = createDeferred<ProviderDefinition[]>()
  const byIdDeferred = createDeferred<ProviderDefinition | null>()
  let listCalls = 0
  let getCalls = 0

  desktopApi.providers.list = () => {
    listCalls += 1
    return catalogDeferred.promise
  }
  desktopApi.providers.get = () => {
    getCalls += 1
    return byIdDeferred.promise
  }

  const c1 = loadProviderCatalog()
  const c2 = loadProviderCatalog()
  assert.equal(c1, c2)
  assert.equal(listCalls, 1)

  const p1 = loadProviderById('p1')
  const p2 = loadProviderById('p1')
  assert.equal(p1, p2)
  assert.equal(getCalls, 1)

  const list = [makeProvider('p1', 'P1')]
  catalogDeferred.resolve(list)
  byIdDeferred.resolve(list[0])
  assert.deepEqual(await c1, list)
  assert.deepEqual(await p1, list[0])
}

async function testRejectedForcedRefreshesClearInFlightState() {
  invalidateProviderCatalog()

  let listCalls = 0
  desktopApi.providers.list = async () => {
    listCalls += 1
    if (listCalls === 1) throw new Error('transient list failure')
    return [makeProvider('recovered', 'Recovered')]
  }

  await assert.rejects(() => loadProviderCatalog({ force: true }), /transient list failure/)
  const recoveredCatalog = await loadProviderCatalog()
  assert.equal(listCalls, 2)
  assert.deepEqual(
    recoveredCatalog.map((provider) => provider.id),
    ['recovered'],
  )

  let getCalls = 0
  desktopApi.providers.get = async (id) => {
    getCalls += 1
    if (getCalls === 1) throw new Error('transient get failure')
    return makeProvider(id, 'Recovered Provider')
  }

  await assert.rejects(() => loadProviderById('p-err', { force: true }), /transient get failure/)
  const recoveredProvider = await loadProviderById('p-err')
  assert.equal(getCalls, 2)
  assert.equal(recoveredProvider?.name, 'Recovered Provider')
}

async function main() {
  const originalList = desktopApi.providers.list
  const originalGet = desktopApi.providers.get

  try {
    await testForcedCatalogSupersedesOlderInFlight()
    await testForcedCatalogSupersedesOlderInFlightProviderById()
    await testFullCatalogRefreshPrunesDeletedProviders()
    await testForcedProviderByIdOutOfOrderWithoutInvalidatingOthers()
    await testNonForcedInFlightDeduplication()
    await testRejectedForcedRefreshesClearInFlightState()
    console.log('Provider catalog cache regression checks passed')
  } finally {
    desktopApi.providers.list = originalList
    desktopApi.providers.get = originalGet
    invalidateProviderCatalog()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
