import assert from 'node:assert/strict'
import { configureTauriBindings, DESKTOP_COMMANDS, desktopApi } from '../src/platform'
import {
  clearAllRegisteredCaches,
  evictIdleCaches,
  getRegisteredCacheParticipantIds,
} from '../src/lib/cache-lifecycle'
import {
  evictIdleProviderCatalogCache,
  getCachedProvider,
  getCachedProviderCatalog,
  invalidateProviderCatalog,
  loadProviderById,
  loadProviderCatalog,
  subscribeProviderCatalogCleared,
  type ProviderCatalogClearedReason,
} from '../src/lib/provider-catalog-cache'
import type { CustomProviderConfig, ProviderDefinition } from '../src/types/provider'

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

async function testNoNegativeCachingForMissingProvider() {
  invalidateProviderCatalog()

  const builtin = makeProvider('openai', 'OpenAI')
  const customNew = makeProvider('custom-new', 'Custom New', true)
  let getCalls = 0
  let customExists = false

  desktopApi.providers.list = async () => [builtin]
  desktopApi.providers.get = async (id) => {
    getCalls += 1
    if (id === 'custom-new' && customExists) return customNew
    return null
  }

  await loadProviderCatalog()
  assert.equal(getCachedProvider('custom-new'), null)

  // First loadProviderById returns null (provider not created yet) — must not poison cache.
  assert.equal(await loadProviderById('custom-new'), null)
  assert.equal(getCalls, 1)

  // Once the custom provider is created, getCachedProvider + loadProviderById must fetch it immediately.
  customExists = true
  assert.equal(getCachedProvider('custom-new'), null)
  const fetched = await loadProviderById('custom-new')
  assert.equal(getCalls, 2)
  assert.equal(fetched?.id, 'custom-new')
  assert.equal(fetched?.name, 'Custom New')
  assert.equal(getCachedProvider('custom-new')?.name, 'Custom New')
}

async function testConcurrentReadersDuringForceRefreshAvoidStaleCatalog() {
  invalidateProviderCatalog()

  const staleCatalog = [makeProvider('openai', 'Stale V1')]
  const freshCatalog = [makeProvider('openai', 'Fresh V2'), makeProvider('custom-new', 'Custom New', true)]
  const refreshDeferred = createDeferred<ProviderDefinition[]>()
  let listCalls = 0

  desktopApi.providers.list = () => {
    listCalls += 1
    return listCalls === 1 ? Promise.resolve(staleCatalog) : refreshDeferred.promise
  }

  // Warm the cache first.
  assert.deepEqual(await loadProviderCatalog(), staleCatalog)
  assert.equal(getCachedProviderCatalog()?.[0]?.name, 'Stale V1')

  // Start forced refresh and issue 3 concurrent non-forced readers while in-flight.
  const forcedPromise = loadProviderCatalog({ force: true })
  assert.equal(getCachedProviderCatalog(), null, 'force refresh must clear stale cachedCatalog immediately')

  const readerPromises = [
    loadProviderCatalog(),
    loadProviderCatalog(),
    loadProviderCatalog(),
  ]
  assert.equal(listCalls, 2, 'concurrent readers must share the active forced inFlightCatalog')

  refreshDeferred.resolve(freshCatalog)
  const [forcedResult, ...readerResults] = await Promise.all([forcedPromise, ...readerPromises])
  assert.deepEqual(forcedResult, freshCatalog)

  let staleReads = 0
  for (const result of readerResults) {
    if (result[0]?.name !== 'Fresh V2') staleReads += 1
    assert.deepEqual(result, freshCatalog)
  }
  assert.equal(staleReads, 0, 'concurrent non-forced readers must record 0/3 stale reads')
}

async function testSlowListDoesNotOverwriteNewerProviderById() {
  invalidateProviderCatalog()

  const slowList = createDeferred<ProviderDefinition[]>()
  const fastById = createDeferred<ProviderDefinition | null>()
  const deletedById = createDeferred<ProviderDefinition | null>()

  desktopApi.providers.list = () => slowList.promise
  desktopApi.providers.get = (id) => {
    if (id === 'p1') return fastById.promise
    if (id === 'p-deleted') return deletedById.promise
    return Promise.resolve(null)
  }

  const listPromise = loadProviderCatalog()
  const byIdPromise = loadProviderById('p1', { force: true })
  const deletedPromise = loadProviderById('p-deleted', { force: true })

  fastById.resolve(makeProvider('p1', 'Fresh ById V2'))
  deletedById.resolve(null)
  assert.equal((await byIdPromise)?.name, 'Fresh ById V2')
  assert.equal(await deletedPromise, null)

  slowList.resolve([
    makeProvider('p1', 'Stale List V1'),
    makeProvider('p-deleted', 'Stale Deleted V1'),
    makeProvider('p2', 'List P2'),
  ])
  await listPromise

  assert.equal(
    getCachedProvider('p1')?.name,
    'Fresh ById V2',
    'slow list() must never overwrite newer loadProviderById entry',
  )
  assert.equal(
    getCachedProvider('p2')?.name,
    'List P2',
    'unrelated provider from list() should still be cached',
  )
  // Note: getCachedProvider falls back to cachedCatalog if not in providerByIdCache;
  // verify p1 specifically retained Fresh ById V2 via providerByIdCache.
  assert.equal((await loadProviderById('p1'))?.name, 'Fresh ById V2')
}

async function testDesktopProviderMutationsInvalidateCache() {
  invalidateProviderCatalog()

  const sampleCatalog = [makeProvider('openai', 'OpenAI')]
  let listCalls = 0
  desktopApi.providers.list = async () => {
    listCalls += 1
    return sampleCatalog
  }

  const customConfig: CustomProviderConfig = {
    id: 'custom-hook-test',
    name: 'Hook Test',
    baseURL: 'https://hook.example.com/v1',
    defaultModel: 'hook-model',
    protocol: 'openai-compatible',
    createdAt: 1_788_000_000_000,
  }

  let mutateSucceeds = true
  configureTauriBindings({
    invoke: async <T>(command: string): Promise<T> => {
      if (command === DESKTOP_COMMANDS.providers.setBaseURL) {
        return { success: mutateSucceeds } as T
      }
      if (
        command === DESKTOP_COMMANDS.providers.authSet
        || command === DESKTOP_COMMANDS.providers.authRemove
      ) {
        return mutateSucceeds as T
      }
      if (command === DESKTOP_COMMANDS.providers.customSave) {
        return {
          id: customConfig.id,
          name: customConfig.name,
          baseUrl: customConfig.baseURL,
          defaultModel: customConfig.defaultModel,
          protocol: customConfig.protocol,
          createdAt: customConfig.createdAt,
        } as T
      }
      if (command === DESKTOP_COMMANDS.providers.customDelete) {
        return true as T
      }
      if (command === DESKTOP_COMMANDS.providers.customList) {
        return [] as T
      }
      throw new Error(`Unexpected command in test: ${command}`)
    },
  })

  try {
    const warmAndVerify = async (label: string, mutate: () => Promise<unknown>) => {
      await loadProviderCatalog()
      assert.ok(getCachedProviderCatalog(), `catalog should be warm before ${label}`)
      await mutate()
      assert.equal(getCachedProviderCatalog(), null, `${label} must invalidate cachedCatalog`)
      assert.equal(getCachedProvider('openai'), null, `${label} must invalidate providerByIdCache`)
    }

    await warmAndVerify('setBaseURL', () => desktopApi.providers.setBaseURL('openai', 'https://proxy.example.com/v1'))
    await warmAndVerify('auth.set', () => desktopApi.providers.auth.set('openai', 'test-api-key'))
    await warmAndVerify('auth.remove', () => desktopApi.providers.auth.remove('openai'))
    await warmAndVerify('custom.save', () => desktopApi.providers.custom.save(customConfig))
    await warmAndVerify('custom.delete', () => desktopApi.providers.custom.delete(customConfig.id))
    assert.equal(listCalls, 5)

    // Failed setBaseURL/auth mutations (success: false) must not spuriously invalidate cache.
    mutateSucceeds = false
    await loadProviderCatalog()
    assert.ok(getCachedProviderCatalog())
    const failedRes = await desktopApi.providers.setBaseURL('openai', 'https://invalid.example.com')
    assert.equal(failedRes.success, false)
    assert.ok(getCachedProviderCatalog(), 'failed setBaseURL must not invalidate warm catalog')
  } finally {
    configureTauriBindings(undefined)
  }
}

async function testCacheLifecycleRegistrationAndEviction() {
  invalidateProviderCatalog()

  assert.ok(
    getRegisteredCacheParticipantIds().includes('providerCatalogCache'),
    'providerCatalogCache must be registered with cache-lifecycle',
  )

  desktopApi.providers.list = async () => [
    makeProvider('openai', 'OpenAI'),
    makeProvider('anthropic', 'Anthropic'),
  ]

  await loadProviderCatalog()
  assert.ok(getCachedProviderCatalog())
  assert.equal(getCachedProvider('openai')?.id, 'openai')

  // clearAllRegisteredCaches() must clear both cachedCatalog and providerByIdCache.
  clearAllRegisteredCaches()
  assert.equal(getCachedProviderCatalog(), null)
  assert.equal(getCachedProvider('openai'), null)

  // evictIdleCaches() must respect lastAccessedAt and evict idle catalog + provider entries.
  await loadProviderCatalog()
  const now = Date.now()
  assert.equal(
    evictIdleProviderCatalogCache(60_000, now + 10_000),
    0,
    'freshly accessed catalog must not be evicted before maxAgeMs',
  )
  assert.ok(getCachedProviderCatalog())

  const evicted = evictIdleCaches(60_000, now + 120_000)
  assert.ok(evicted >= 3, 'idle sweep must evict cachedCatalog and providerByIdCache entries')
  assert.equal(getCachedProviderCatalog(), null)
  assert.equal(getCachedProvider('openai'), null)
  assert.equal(getCachedProvider('anthropic'), null)
}

async function testForceRefreshForwardsFlagToDesktopBridge(
  originalList: typeof desktopApi.providers.list,
) {
  invalidateProviderCatalog()
  const prevList = desktopApi.providers.list
  desktopApi.providers.list = originalList

  const invocations: Array<{ command: string; args: unknown }> = []
  configureTauriBindings({
    invoke: async <T>(command: string, args?: unknown): Promise<T> => {
      invocations.push({ command, args })
      if (command === DESKTOP_COMMANDS.providers.list) {
        return [
          {
            id: 'openai',
            name: 'OpenAI',
            api: 'https://api.openai.com/v1',
            env: ['OPENAI_API_KEY'],
            npm: '@ai-sdk/openai',
            protocol: 'openai',
            models: [],
            isCustom: false,
            isLocal: false,
          },
        ] as T
      }
      throw new Error(`Unexpected command in test: ${command}`)
    },
  })

  try {
    await loadProviderCatalog()
    assert.equal(invocations.length, 1)
    assert.equal(invocations[0].command, DESKTOP_COMMANDS.providers.list)
    assert.equal(
      invocations[0].args,
      undefined,
      'non-forced loadProviderCatalog() must not send forceRefresh',
    )

    // Warm TTL hit must not issue a second IPC call.
    await loadProviderCatalog()
    assert.equal(invocations.length, 1, 'warm non-empty catalog must reuse 60s TTL cache')

    // Forced refresh must forward { forceRefresh: true } to providers_list.
    await loadProviderCatalog({ force: true })
    assert.equal(invocations.length, 2)
    assert.equal(invocations[1].command, DESKTOP_COMMANDS.providers.list)
    assert.deepEqual(
      invocations[1].args,
      { forceRefresh: true },
      'forced loadProviderCatalog({ force: true }) must forward { forceRefresh: true }',
    )
  } finally {
    configureTauriBindings(undefined)
    desktopApi.providers.list = prevList
  }
}

async function testForcedRefreshClearsPerProviderCacheWhileInFlight() {
  invalidateProviderCatalog()

  const staleOpenAi = makeProvider('openai', 'OpenAI Stale V1')
  const staleExtra = makeProvider('custom-extra', 'Extra Stale V1', true)
  const freshOpenAi = makeProvider('openai', 'OpenAI Fresh V2')
  const refreshDeferred = createDeferred<ProviderDefinition[]>()
  const recordedForceArgs: Array<boolean | undefined> = []
  let listCalls = 0

  desktopApi.providers.list = (forceRefresh?: boolean) => {
    recordedForceArgs.push(forceRefresh)
    listCalls += 1
    return listCalls === 1 ? Promise.resolve([staleOpenAi]) : refreshDeferred.promise
  }
  desktopApi.providers.get = async (id: string) => (id === 'custom-extra' ? staleExtra : null)

  // Warm both cachedCatalog and providerByIdCache (including an extra by-id entry).
  await loadProviderCatalog()
  await loadProviderById('custom-extra')
  assert.equal(getCachedProvider('openai')?.name, 'OpenAI Stale V1')
  assert.equal(getCachedProvider('custom-extra')?.name, 'Extra Stale V1')

  // Trigger forced refresh; while in flight, per-provider reads must return null.
  const forcedPromise = loadProviderCatalog({ force: true })
  assert.deepEqual(recordedForceArgs, [undefined, true])
  assert.equal(
    getCachedProviderCatalog(),
    null,
    'forced refresh must clear cachedCatalog before IPC resolves',
  )
  assert.equal(
    getCachedProvider('openai'),
    null,
    'concurrent getCachedProvider must not return stale pre-refresh catalog provider',
  )
  assert.equal(
    getCachedProvider('custom-extra'),
    null,
    'concurrent getCachedProvider must not return stale pre-refresh by-id provider',
  )

  // A newer loadProviderById started during the forced refresh must remain fenced and win.
  const newerById = makeProvider('custom-during', 'Custom During Force', true)
  desktopApi.providers.get = async (id: string) => (id === 'custom-during' ? newerById : null)
  assert.equal((await loadProviderById('custom-during'))?.name, 'Custom During Force')

  refreshDeferred.resolve([freshOpenAi])
  await forcedPromise

  assert.equal(getCachedProvider('openai')?.name, 'OpenAI Fresh V2')
  assert.equal(getCachedProvider('custom-extra'), null)
  assert.equal(
    getCachedProvider('custom-during')?.name,
    'Custom During Force',
    'loadProviderById resolved after forced refresh started must not be pruned by slower list()',
  )
}

async function testEmptyCatalogIsNotCached() {
  invalidateProviderCatalog()

  const recoveredCatalog = [makeProvider('openai', 'OpenAI Recovered')]
  let listCalls = 0
  desktopApi.providers.list = async () => {
    listCalls += 1
    if (listCalls <= 2) return []
    return recoveredCatalog
  }

  // First non-forced load returns [] — must not populate TTL cache.
  assert.deepEqual(await loadProviderCatalog(), [])
  assert.equal(listCalls, 1)
  assert.equal(
    getCachedProviderCatalog(),
    null,
    'empty catalog response must not populate cachedCatalog',
  )

  // Follow-up non-forced load must issue a fresh IPC call instead of reusing [].
  assert.deepEqual(await loadProviderCatalog(), [])
  assert.equal(listCalls, 2)
  assert.equal(getCachedProviderCatalog(), null)

  // Third load recovers with non-empty catalog and populates TTL cache.
  assert.deepEqual(await loadProviderCatalog(), recoveredCatalog)
  assert.equal(listCalls, 3)
  assert.deepEqual(getCachedProviderCatalog(), recoveredCatalog)

  // Subsequent non-forced call reuses cached non-empty catalog.
  assert.deepEqual(await loadProviderCatalog(), recoveredCatalog)
  assert.equal(listCalls, 3)

  // Forced refresh returning [] must also leave cache empty for immediate retry.
  desktopApi.providers.list = async () => {
    listCalls += 1
    return listCalls === 4 ? [] : recoveredCatalog
  }
  assert.deepEqual(await loadProviderCatalog({ force: true }), [])
  assert.equal(listCalls, 4)
  assert.equal(getCachedProviderCatalog(), null)
  assert.equal(getCachedProvider('openai'), null)

  assert.deepEqual(await loadProviderCatalog(), recoveredCatalog)
  assert.equal(listCalls, 5)
  assert.deepEqual(getCachedProviderCatalog(), recoveredCatalog)
}

async function testProviderCatalogClearedSubscription() {
  invalidateProviderCatalog()

  desktopApi.providers.list = async () => [
    makeProvider('openai', 'OpenAI'),
    makeProvider('anthropic', 'Anthropic'),
  ]
  desktopApi.providers.get = async (id) => makeProvider(id, `Provider ${id}`)

  const events: ProviderCatalogClearedReason[] = []
  const secondEvents: ProviderCatalogClearedReason[] = []
  const unsubscribe = subscribeProviderCatalogCleared((reason) => {
    events.push(reason)
  })

  try {
    // No notification when cachedCatalog is empty and idle sweep evicts nothing.
    assert.equal(evictIdleProviderCatalogCache(60_000, Date.now() + 120_000), 0)
    assert.deepEqual(events, [], 'idle sweep without cachedCatalog must not notify listeners')

    // Load catalog and verify non-expired idle sweep does not notify.
    await loadProviderCatalog()
    const loadedAt = Date.now()
    assert.equal(evictIdleProviderCatalogCache(60_000, loadedAt + 10_000), 0)
    assert.deepEqual(events, [], 'idle sweep before maxAgeMs must not notify listeners')

    // Expired idle sweep evicts cachedCatalog and notifies with 'evict'.
    const evictedCount = evictIdleProviderCatalogCache(60_000, loadedAt + 120_000)
    assert.ok(evictedCount >= 1)
    assert.deepEqual(events, ['evict'], 'evictIdleProviderCatalogCache must notify when cachedCatalog is evicted')

    // Evicting only providerByIdCache when cachedCatalog is already null must not spuriously notify.
    await loadProviderById('solo-provider')
    const byIdLoadedAt = Date.now()
    assert.equal(evictIdleProviderCatalogCache(60_000, byIdLoadedAt + 120_000), 1)
    assert.deepEqual(events, ['evict'], 'evicting only providerByIdCache must not fire catalog cleared listener')

    // invalidateProviderCatalog notifies with 'invalidate' and isolates listener errors.
    const originalConsoleError = console.error
    console.error = () => {}
    const unsubscribeThrowing = subscribeProviderCatalogCleared(() => {
      throw new Error('synthetic listener failure')
    })
    const unsubscribeSecond = subscribeProviderCatalogCleared((reason) => {
      secondEvents.push(reason)
    })
    try {
      invalidateProviderCatalog()
      assert.deepEqual(events, ['evict', 'invalidate'])
      assert.deepEqual(secondEvents, ['invalidate'], 'subsequent listeners must still run if an earlier listener throws')
    } finally {
      unsubscribeThrowing()
      unsubscribeSecond()
      console.error = originalConsoleError
    }

    // Unsubscribed listener receives no further events.
    unsubscribe()
    await loadProviderCatalog()
    evictIdleProviderCatalogCache(0, Date.now() + 1_000)
    invalidateProviderCatalog()
    assert.deepEqual(events, ['evict', 'invalidate'], 'unsubscribed listener must not be notified')
  } finally {
    unsubscribe()
  }
}

async function testSlowListDoesNotResurrectDeletedProvider() {
  invalidateProviderCatalog()

  const slowList = createDeferred<ProviderDefinition[]>()
  const deletedById = createDeferred<ProviderDefinition | null>()
  let getCalls = 0
  let deletedExists = false

  desktopApi.providers.list = () => slowList.promise
  desktopApi.providers.get = (id) => {
    if (id === 'custom-deleted') {
      getCalls += 1
      if (getCalls === 1) {
        return deletedById.promise
      }
      return Promise.resolve(deletedExists ? makeProvider('custom-deleted', 'Recreated Custom', true) : null)
    }
    return Promise.resolve(null)
  }

  // Older list() starts first (seq=1), then loadProviderById('custom-deleted') starts (seq=2) and resolves null.
  const listPromise = loadProviderCatalog()
  const deletedPromise = loadProviderById('custom-deleted', { force: true })

  deletedById.resolve(null)
  assert.equal(await deletedPromise, null)

  // Older list() resolves afterwards containing the already-deleted provider.
  slowList.resolve([
    makeProvider('custom-deleted', 'Deleted Custom', true),
    makeProvider('openai', 'OpenAI'),
  ])
  await listPromise

  // Fallback to cachedCatalog must respect providerLatestResolvedSeq and must not resurrect custom-deleted.
  assert.equal(
    getCachedProvider('custom-deleted'),
    null,
    'getCachedProvider must not resurrect deleted provider from older cachedCatalog',
  )
  assert.equal(
    getCachedProvider('openai')?.name,
    'OpenAI',
    'unrelated providers from cachedCatalog must still hit cache normally',
  )

  // Subsequent non-forced loadProviderById must not return stale cachedCatalog entry either.
  assert.equal(await loadProviderById('custom-deleted'), null)
  assert.equal(getCalls, 2)
  assert.equal(getCachedProvider('custom-deleted'), null)

  // Once recreated, forced catalog refresh or subsequent lookup sees the new provider normally.
  deletedExists = true
  desktopApi.providers.list = async () => [
    makeProvider('openai', 'OpenAI'),
    makeProvider('custom-deleted', 'Recreated Custom', true),
  ]
  await loadProviderCatalog({ force: true })
  assert.equal(getCachedProvider('custom-deleted')?.name, 'Recreated Custom')
}

async function testNullProviderByIdPrunesWarmCachedCatalog() {
  invalidateProviderCatalog()

  const openai = makeProvider('openai', 'OpenAI')
  const deletedCustom = makeProvider('custom-deleted', 'Deleted Custom', true)
  let getCalls = 0

  desktopApi.providers.list = async () => [openai, deletedCustom]
  desktopApi.providers.get = async (id) => {
    getCalls += 1
    if (id === 'custom-deleted') {
      return null
    }
    return null
  }

  // Warm cachedCatalog with both providers.
  await loadProviderCatalog()
  assert.equal(getCachedProvider('custom-deleted')?.name, 'Deleted Custom')
  assert.equal(getCachedProvider('openai')?.name, 'OpenAI')

  // Single forced lookup confirms custom-deleted no longer exists.
  assert.equal(await loadProviderById('custom-deleted', { force: true }), null)
  assert.equal(getCalls, 1)

  // Both providerByIdCache and cachedCatalog must no longer contain custom-deleted.
  assert.equal(
    getCachedProvider('custom-deleted'),
    null,
    'getCachedProvider must not resurrect provider pruned by null loadProviderById',
  )
  assert.deepEqual(
    getCachedProviderCatalog()?.map((provider) => provider.id),
    ['openai'],
    'cachedCatalog must synchronously remove provider confirmed null by newer loadProviderById',
  )
  assert.equal(
    await loadProviderById('custom-deleted'),
    null,
    'non-forced loadProviderById must not resurrect pruned provider from cachedCatalog',
  )
  assert.equal(getCalls, 2)
  assert.equal(getCachedProvider('openai')?.name, 'OpenAI')

  // If the pruned provider was the sole entry in cachedCatalog, cachedCatalog must reset to null (not []).
  invalidateProviderCatalog()
  desktopApi.providers.list = async () => [deletedCustom]
  await loadProviderCatalog()
  assert.deepEqual(
    getCachedProviderCatalog()?.map((provider) => provider.id),
    ['custom-deleted'],
  )
  assert.equal(await loadProviderById('custom-deleted', { force: true }), null)
  assert.equal(
    getCachedProviderCatalog(),
    null,
    'pruning the last provider from cachedCatalog must clear cachedCatalog instead of caching []',
  )
  assert.equal(getCachedProvider('custom-deleted'), null)
}

async function main() {
  const originalList = desktopApi.providers.list
  const originalGet = desktopApi.providers.get

  try {
    await testForceRefreshForwardsFlagToDesktopBridge(originalList)
    await testForcedRefreshClearsPerProviderCacheWhileInFlight()
    await testEmptyCatalogIsNotCached()
    await testForcedCatalogSupersedesOlderInFlight()
    await testForcedCatalogSupersedesOlderInFlightProviderById()
    await testFullCatalogRefreshPrunesDeletedProviders()
    await testForcedProviderByIdOutOfOrderWithoutInvalidatingOthers()
    await testNonForcedInFlightDeduplication()
    await testRejectedForcedRefreshesClearInFlightState()
    await testNoNegativeCachingForMissingProvider()
    await testConcurrentReadersDuringForceRefreshAvoidStaleCatalog()
    await testSlowListDoesNotOverwriteNewerProviderById()
    await testDesktopProviderMutationsInvalidateCache()
    await testCacheLifecycleRegistrationAndEviction()
    await testProviderCatalogClearedSubscription()
    await testSlowListDoesNotResurrectDeletedProvider()
    await testNullProviderByIdPrunesWarmCachedCatalog()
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
