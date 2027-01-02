import assert from 'node:assert/strict'
import catalog from '../src-tauri/resources/provider-catalog.json'
import {
  createProviderSearchIndex,
  normalizeProviderSearchQuery,
  searchProviderIndex,
  searchProviders,
} from '../src/lib/provider-search'
import { PROVIDER_SEARCH_LOCALES, type ProviderSearchLocale } from '../src/lib/provider-search-aliases'
import type { ProviderDefinition } from '../src/types/provider'

const BUNDLED_PROVIDER_CATALOG = catalog as ProviderDefinition[]

const ALIBABA_PROVIDER_IDS = [
  'alibaba',
  'alibaba-cn',
  'alibaba-coding-plan-cn',
  'alibaba-coding-plan',
  'alibaba-token-plan',
  'alibaba-token-plan-cn',
]

const XIAOMI_PROVIDER_IDS = [
  'xiaomi',
  'xiaomi-token-plan-cn',
  'xiaomi-token-plan-ams',
  'xiaomi-token-plan-sgp',
]

const CATALOG_INDEX = createProviderSearchIndex(BUNDLED_PROVIDER_CATALOG)

function resultIds(
  query: string,
  providers = BUNDLED_PROVIDER_CATALOG,
  language: ProviderSearchLocale = 'zh-CN',
): string[] {
  return searchProviders(providers, query, language).map(({ provider }) => provider.id)
}

assert.equal(BUNDLED_PROVIDER_CATALOG.length, 179, 'all bundled providers must be indexed')
const bundledModelCount = BUNDLED_PROVIDER_CATALOG.reduce((count, provider) => count + provider.models.length, 0)
assert.equal(
  bundledModelCount,
  5_485,
  'all bundled model metadata must remain searchable',
)

// Every bundled provider must be reachable through its stable ID and display
// name, and every model ID/name must be discoverable inside its provider.
// Model lookups intentionally use the model-inclusive scope: provider-name
// search (the default) must never surface a provider just because it hosts a
// matching model.
for (const provider of BUNDLED_PROVIDER_CATALOG) {
  for (const term of [provider.id, provider.name]) {
    assert.ok(
      searchProviderIndex(CATALOG_INDEX, term).some(({ provider: match }) => match.id === provider.id),
      `${provider.id} must be searchable by ${term}`,
    )
  }
  const providerIndex = createProviderSearchIndex([provider])
  for (const model of provider.models) {
    for (const term of [model.id, model.name]) {
      assert.ok(
        searchProviderIndex(providerIndex, term, { scope: 'provider-names-and-models' }).some(({ provider: match }) => match.id === provider.id),
        `${provider.id}/${model.id} must be searchable by ${term}`,
      )
    }
  }
}

const qwenResults = searchProviders(BUNDLED_PROVIDER_CATALOG, 'qwen')
assert.ok(qwenResults.length >= ALIBABA_PROVIDER_IDS.length, 'qwen must return associated providers')
assert.deepEqual(
  qwenResults.slice(0, ALIBABA_PROVIDER_IDS.length).map(({ provider }) => provider.id),
  ALIBABA_PROVIDER_IDS,
  'Alibaba/Qwen services must be ranked before third-party Qwen hosts',
)
for (const providerId of ALIBABA_PROVIDER_IDS) {
  assert.ok(qwenResults.some(({ provider }) => provider.id === providerId), `${providerId} must be suggested for qwen`)
}
// Provider-name search matches identity only: gateways that merely host Qwen
// models (ModelScope, OpenRouter) are no longer suggested by the model name.
assert.equal(qwenResults.some(({ provider }) => provider.id === 'modelscope'), false, 'model hosts without a Qwen name must not be suggested')
assert.equal(qwenResults.some(({ provider }) => provider.id === 'openrouter'), false, 'model hosts without a Qwen name must not be suggested')
assert.equal(qwenResults.some(({ provider }) => provider.id === 'zhipuai'), false, 'providers without Qwen models must not be suggested')

assert.equal(normalizeProviderSearchQuery('通义千问模型服务'), 'qwen', 'Chinese Qwen aliases should canonicalize')
assert.equal(normalizeProviderSearchQuery('模型'), '模型', 'a one-word Chinese context term should remain searchable')
assert.equal(normalizeProviderSearchQuery('小米模型服务商'), 'xiaomi', 'Chinese context words should be removable')
assert.equal(normalizeProviderSearchQuery('model provider ModelScope'), 'modelscope', 'Latin context words must not corrupt ModelScope')
assert.deepEqual(
  resultIds('通义千问').slice(0, ALIBABA_PROVIDER_IDS.length),
  ALIBABA_PROVIDER_IDS,
  '通义千问 must find the same Alibaba services as qwen',
)
assert.deepEqual(
  resultIds('千問').slice(0, ALIBABA_PROVIDER_IDS.length),
  ALIBABA_PROVIDER_IDS,
  'traditional Chinese Qwen aliases should work',
)

for (const query of ['百炼', 'Bailian', 'DashScope', '灵积', 'Model Studio']) {
  const ids = resultIds(query)
  for (const providerId of ALIBABA_PROVIDER_IDS) {
    assert.ok(ids.includes(providerId), `${query} must suggest ${providerId}`)
  }
}

assert.deepEqual(
  resultIds('Qwen Code').slice(0, 4),
  ['alibaba-coding-plan-cn', 'alibaba-coding-plan', 'alibaba-token-plan', 'alibaba-token-plan-cn'],
  'Qwen Code should suggest both official subscription services in plan order',
)
assert.deepEqual(
  resultIds('通义灵码').slice(0, 4),
  ['alibaba-coding-plan-cn', 'alibaba-coding-plan', 'alibaba-token-plan', 'alibaba-token-plan-cn'],
  'the Tongyi Lingma product name should prioritize coding subscriptions',
)

assert.deepEqual(
  resultIds('qwen coding').slice(0, 2),
  ['alibaba-coding-plan-cn', 'alibaba-coding-plan'],
  'Coding Plan should lead a combined Qwen/coding search',
)
assert.ok(resultIds('qwen coding').includes('alibaba-token-plan'), 'token coding terminology should include Token Plan')
assert.deepEqual(
  resultIds('qwen token').slice(0, 2),
  ['alibaba-token-plan', 'alibaba-token-plan-cn'],
  'Token Plan should lead a Qwen/token search',
)

const localeXiaomiQueries: Readonly<Record<ProviderSearchLocale, string>> = {
  'zh-CN': '小米',
  en: 'Xiaomi MiMo',
  ja: 'シャオミ',
  es: 'IA de Xiaomi',
  pt: 'IA da Xiaomi',
  de: 'Xiaomi-KI',
  fr: 'modèle Xiaomi',
  ru: 'Сяоми',
  ar: 'شاومي',
}
assert.deepEqual(
  [...PROVIDER_SEARCH_LOCALES].sort(),
  Object.keys(localeXiaomiQueries).sort(),
  'all nine renderer languages must have a search probe',
)
for (const language of PROVIDER_SEARCH_LOCALES) {
  const results = searchProviders(BUNDLED_PROVIDER_CATALOG, localeXiaomiQueries[language], language)
  const ids = results.map(({ provider }) => provider.id)
  assert.deepEqual(
    ids,
    XIAOMI_PROVIDER_IDS,
    `${language} Xiaomi aliases must return exactly the official endpoints under provider-name search`,
  )
}

// Family aliases.
// - mode 'exact': the query must return EXACTLY these providers, in this order.
// - mode 'leading': the canonical brand must rank first and be present; hosted
//   gateways may follow, but cross-brand noise listed in `deny` must not leak in.
// A bare "contains the expected ids" check previously let unrelated providers slip
// into results (or be ranked above the expected ones) undetected.
const familyChecks: ReadonlyArray<
  | { query: string; mode: 'exact'; expected: readonly string[] }
  | { query: string; mode: 'leading'; expected: readonly string[]; deny: readonly string[] }
> = [
  { query: '腾讯', mode: 'exact', expected: ['tencent-tokenhub', 'tencent-coding-plan', 'tencent-token-plan'] },
  { query: '腾讯元宝', mode: 'exact', expected: ['tencent-tokenhub', 'tencent-coding-plan', 'tencent-token-plan'] },
  { query: '深度求索', mode: 'exact', expected: ['deepseek'] },
  { query: '月之暗面', mode: 'exact', expected: ['moonshotai-cn', 'moonshotai', 'kimi-for-coding'] },
  { query: '智谱', mode: 'exact', expected: ['zhipuai', 'zai', 'zhipuai-coding-plan', 'zai-coding-plan'] },
  { query: '阶跃星辰', mode: 'exact', expected: ['stepfun', 'stepfun-ai', 'stepfun-step-plan', 'stepfun-ai-step-plan'] },
  { query: '跃问', mode: 'exact', expected: ['stepfun', 'stepfun-ai', 'stepfun-step-plan', 'stepfun-ai-step-plan'] },
  { query: '硅基流动', mode: 'exact', expected: ['siliconflow', 'siliconflow-cn'] },
  { query: 'SiliconCloud', mode: 'exact', expected: ['siliconflow', 'siliconflow-cn'] },
  { query: '魔搭', mode: 'exact', expected: ['modelscope'] },
  { query: '小爱同学', mode: 'exact', expected: XIAOMI_PROVIDER_IDS },
  { query: 'OpenAI', mode: 'leading', expected: ['openai'], deny: ['anthropic', 'google', 'deepseek', 'zhipuai'] },
  { query: 'Claude', mode: 'leading', expected: ['anthropic'], deny: ['openai', 'google', 'deepseek'] },
  { query: 'Gemini', mode: 'leading', expected: ['google'], deny: ['openai', 'anthropic', 'deepseek'] },
]
for (const check of familyChecks) {
  const ids = resultIds(check.query)
  if (check.mode === 'exact') {
    assert.deepEqual(
      ids,
      check.expected,
      `family query ${check.query} must return exactly the expected providers in order`,
    )
  } else {
    assert.equal(ids[0], check.expected[0], `family query ${check.query} must rank ${check.expected[0]} first`)
    for (const providerId of check.expected) {
      assert.ok(ids.includes(providerId), `${check.query} must suggest ${providerId}`)
    }
    for (const providerId of check.deny) {
      assert.ok(!ids.includes(providerId), `${check.query} must not leak unrelated provider ${providerId}`)
    }
  }
}
// Dedicated brand entries (e.g. Volcengine Doubao) now surface under their
// own brand name; brands that only exist as hosted models are still reachable
// through the model-inclusive scope.
for (const [query, modelPattern] of [
  ['百度', /(?:ernie|qianfan|wenxin)/i],
] as const) {
  assert.deepEqual(
    resultIds(query),
    [],
    `${query} must not surface unrelated providers under provider-name search`,
  )
  const results = searchProviders(BUNDLED_PROVIDER_CATALOG, query, 'zh-CN', { scope: 'provider-names-and-models' })
  assert.ok(results.length > 0, `${query} must return model-host providers in the model-inclusive scope`)
  assert.ok(
    results.some(({ matchedModels }) => matchedModels.some((model) => modelPattern.test(`${model.id} ${model.name}`))),
    `${query} must expose matching model hints`,
  )
}
// 豆包 / 火山方舟 now have a dedicated Volcengine entry and must surface it.
for (const query of ['豆包', '火山方舟', '糖包']) {
  assert.ok(resultIds(query).includes('volcengine'), `${query} must surface the volcengine provider`)
}
assert.equal(resultIds('MiMo').some((id) => id === 'gmicloud'), false, 'MiMo must not match across unrelated word boundaries')

// Any fragment of a provider display name must surface that provider —
// including mid-name fragments ("seek" inside "DeepSeek") and fragments
// spanning separator characters ("irouter" inside "AI-ROUTER").
const nameFragmentChecks: ReadonlyArray<{ query: string; providerId: string }> = [
  { query: 'deep', providerId: 'deepseek' },
  { query: 'seek', providerId: 'deepseek' },
  { query: 'DeepSeek', providerId: 'deepseek' },
  { query: 'epsee', providerId: 'deepseek' },
  { query: 'irouter', providerId: 'ai-router' },
  { query: 'airouter', providerId: 'ai-router' },
]
for (const { query, providerId } of nameFragmentChecks) {
  const ids = resultIds(query)
  assert.ok(ids.includes(providerId), `${query} must surface ${providerId} through its display name`)
}
assert.equal(resultIds('deep')[0], 'deepseek', 'a name prefix must rank the matching provider first')
assert.equal(resultIds('seek')[0], 'deepseek', 'a mid-name fragment must rank the matching provider first')
assert.deepEqual(resultIds('xyzq'), [], 'queries that hit no provider name or model must stay empty')

const coderNext = searchProviders(BUNDLED_PROVIDER_CATALOG, 'Qwen3-Coder-Next', 'zh-CN', { scope: 'provider-names-and-models' })
const codingPlanMatch = coderNext.find(({ provider }) => provider.id === 'alibaba-coding-plan')
assert.deepEqual(
  codingPlanMatch?.matchedModels.map((model) => model.id),
  ['qwen3-coder-next'],
  'model ID punctuation and exact model hints should be preserved',
)

const customProvider: ProviderDefinition = {
  id: 'custom-qwen-gateway',
  name: 'Example Gateway',
  api: 'https://example.com/v1',
  env: [],
  npm: '@ai-sdk/openai-compatible',
  protocol: 'openai-compatible',
  models: [{ id: 'QWEN-LOCAL-7B', name: 'Qwen Local 7B' }],
}
assert.ok(
  resultIds('ample gate', [...BUNDLED_PROVIDER_CATALOG, customProvider]).includes('custom-qwen-gateway'),
  'custom providers should be searchable through their display name fragments',
)
assert.equal(
  resultIds('qwen local', [...BUNDLED_PROVIDER_CATALOG, customProvider]).includes('custom-qwen-gateway'),
  false,
  'a matching model must not surface a custom provider under provider-name search',
)
assert.ok(
  searchProviders([...BUNDLED_PROVIDER_CATALOG, customProvider], 'qwen local', 'zh-CN', { scope: 'provider-names-and-models' })
    .some(({ provider }) => provider.id === 'custom-qwen-gateway'),
  'model pickers should still discover custom providers through detected model metadata',
)
assert.deepEqual(resultIds('provider-that-does-not-exist'), [], 'unknown searches should not leak unrelated providers')

const emptyResults = searchProviderIndex(CATALOG_INDEX, '')
assert.equal(emptyResults.length, BUNDLED_PROVIDER_CATALOG.length, 'empty search should retain the complete provider list')
assert.deepEqual(
  emptyResults.slice(0, 3).map(({ provider }) => provider.id),
  BUNDLED_PROVIDER_CATALOG.slice(0, 3).map((provider) => provider.id),
  'empty search should preserve catalog order',
)

// Regression checks for precompiled Chinese/English aliases, Latin word
// boundaries, and stateless global RegExp reuse across repeated queries.
const aliasCanonicalizationCases: ReadonlyArray<readonly [string, string, string]> = [
  ['通义千问模型服务', 'qwen', 'Chinese query and context aliases should canonicalize'],
  ['小米模型服务商', 'xiaomi', 'Chinese provider context words should be stripped'],
  ['ChatGPT model service provider', 'openai', 'English brand and context aliases should canonicalize'],
  ['Claude AI provider', 'anthropic', 'English Claude alias should canonicalize'],
  ['models modelscope', 'modelscope', 'Latin context word models must not corrupt modelscope'],
  ['modelscope models', 'modelscope', 'trailing Latin context word models must not corrupt modelscope'],
  ['providers modelscope models', 'modelscope', 'surrounding Latin context words must preserve modelscope'],
  ['models', 'models', 'standalone Latin context word must fall back to original query'],
  ['Silicon Cloud', 'siliconflow', 'multi-word English alias should canonicalize'],
  ['tongyi lingma', 'qwen coding', 'multi-word Latin alias should expand to canonical tokens'],
]
for (const [input, expected, message] of aliasCanonicalizationCases) {
  // Run twice to ensure precompiled global RegExp instances remain stateless.
  assert.equal(normalizeProviderSearchQuery(input), expected, `${message} (pass 1)`)
  assert.equal(normalizeProviderSearchQuery(input), expected, `${message} (pass 2)`)
}

// provider-names scope must skip model ranking and return empty matchedModels
// while preserving provider ranking and matchKind.
for (const query of ['qwen', 'deepseek', 'modelscope', 'Qwen Code', 'Claude']) {
  const nameOnlyResults = searchProviderIndex(CATALOG_INDEX, query, { scope: 'provider-names' })
  assert.ok(nameOnlyResults.length > 0, `${query} must match providers in provider-names scope`)
  for (const result of nameOnlyResults) {
    assert.deepEqual(
      result.matchedModels,
      [],
      `provider-names scope must not populate matchedModels for ${query} (${result.provider.id})`,
    )
  }
}

// provider-names-and-models scope must preserve exact provider and model
// ordering for both single-token and multi-token queries (including tie-breakers).
const orderingProviders: readonly ProviderDefinition[] = [
  {
    id: 'alpha-gateway',
    name: 'Alpha Gateway',
    api: 'https://alpha.example.com/v1',
    env: [],
    npm: '@ai-sdk/openai-compatible',
    protocol: 'openai-compatible',
    models: [
      { id: 'qwen-3-pro', name: 'Qwen 3 Pro' },
      { id: 'fast-qwen-coder', name: 'Fast Qwen Coder' },
      { id: 'qwen-coder-alpha', name: 'Qwen Coder Alpha' },
      { id: 'qwen-coder-beta', name: 'Qwen Coder Beta' },
    ],
  },
  {
    id: 'qwen-official',
    name: 'Qwen Official',
    api: 'https://qwen.example.com/v1',
    env: [],
    npm: '@ai-sdk/openai-compatible',
    protocol: 'openai-compatible',
    models: [
      { id: 'qwen-max', name: 'Qwen Max' },
      { id: 'qwen-coder-plus', name: 'Qwen Coder Plus' },
    ],
  },
]
const orderingIndex = createProviderSearchIndex(orderingProviders, 'zh-CN')

const orderingNamesOnly = searchProviderIndex(orderingIndex, 'qwen', { scope: 'provider-names' })
assert.deepEqual(
  orderingNamesOnly.map(({ provider, matchKind, matchedModels }) => ({
    id: provider.id,
    matchKind,
    matchedModels,
  })),
  [{ id: 'qwen-official', matchKind: 'alias', matchedModels: [] }],
  'provider-names scope should match only provider identity with empty matchedModels',
)

const orderingSingleToken = searchProviderIndex(orderingIndex, 'qwen', { scope: 'provider-names-and-models' })
assert.deepEqual(
  orderingSingleToken.map(({ provider, matchKind }) => ({ id: provider.id, matchKind })),
  [
    { id: 'qwen-official', matchKind: 'alias' },
    { id: 'alpha-gateway', matchKind: 'alias' },
  ],
  'single-token provider-names-and-models search should preserve provider ranking and matchKind',
)
assert.deepEqual(
  orderingSingleToken[0].matchedModels.map((model) => model.id),
  ['qwen-max', 'qwen-coder-plus'],
  'single-token matchedModels should preserve catalog tie-breaker order',
)

const orderingMultiToken = searchProviderIndex(orderingIndex, 'qwen coder', { scope: 'provider-names-and-models' })
assert.deepEqual(
  orderingMultiToken.map(({ provider }) => provider.id),
  ['qwen-official', 'alpha-gateway'],
  'multi-token provider-names-and-models search should preserve provider ranking',
)
assert.deepEqual(
  orderingMultiToken[1].matchedModels.map((model) => model.id),
  ['qwen-coder-alpha', 'qwen-coder-beta', 'fast-qwen-coder'],
  'multi-token matchedModels should rank prefix full matches ahead of contains matches and preserve tie-breaker order',
)

// includeModels: false must skip family/model index data, produce bit-identical
// results in provider-names scope, and degrade safely in provider-names-and-models scope.
const NAME_ONLY_CATALOG_INDEX = createProviderSearchIndex(BUNDLED_PROVIDER_CATALOG, 'zh-CN', {
  includeModels: false,
})
assert.equal(
  NAME_ONLY_CATALOG_INDEX.length,
  BUNDLED_PROVIDER_CATALOG.length,
  'includeModels: false must still index every provider entry',
)
for (const entry of NAME_ONLY_CATALOG_INDEX) {
  assert.equal(entry.models.length, 0, `${entry.provider.id} must skip model entries when includeModels is false`)
  assert.equal(entry.modelsBlob.norm, '', `${entry.provider.id} must leave modelsBlob.norm empty when includeModels is false`)
  assert.equal(entry.modelsBlob.comp, '', `${entry.provider.id} must leave modelsBlob.comp empty when includeModels is false`)
  assert.equal(entry.familyBlob.norm, '', `${entry.provider.id} must leave familyBlob.norm empty when includeModels is false`)
  assert.equal(entry.localizedFamilyBlob.norm, '', `${entry.provider.id} must leave localizedFamilyBlob.norm empty when includeModels is false`)
}

const representativeQueries: readonly string[] = [
  'qwen',
  '通义千问',
  '千問',
  '百炼',
  'Bailian',
  'DashScope',
  'Qwen Code',
  '通义灵码',
  'qwen coding',
  'qwen token',
  'claude',
  'claude-3-5-sonnet',
  'claude-3-5-sonnet-20',
  'gpt-4o-mini',
  'gpt 4o',
  'gemini 2.5 pro',
  'deepseek',
  'deepseek-r1',
  '深度求索',
  'kimi',
  '月之暗面',
  '智谱',
  'glm-4',
  '豆包',
  '火山方舟',
  '百度',
  'ollama',
  'siliconflow',
  'openrouter',
  'airouter',
  '小米',
  'シャオミ',
  'Сяоми',
]
for (const query of representativeQueries) {
  const fullNameOnly = searchProviderIndex(CATALOG_INDEX, query, { scope: 'provider-names' })
  const lightNameOnly = searchProviderIndex(NAME_ONLY_CATALOG_INDEX, query, { scope: 'provider-names' })
  assert.deepEqual(
    lightNameOnly.map(({ provider, score, matchKind, matchedModels }) => ({
      id: provider.id,
      score,
      matchKind,
      matchedModels,
    })),
    fullNameOnly.map(({ provider, score, matchKind, matchedModels }) => ({
      id: provider.id,
      score,
      matchKind,
      matchedModels,
    })),
    `includeModels: false must produce bit-identical provider-names results for "${query}"`,
  )

  // Safe degradation when a name-only index is passed to provider-names-and-models scope.
  const degradedModelScope = searchProviderIndex(NAME_ONLY_CATALOG_INDEX, query, {
    scope: 'provider-names-and-models',
  })
  for (const result of degradedModelScope) {
    assert.deepEqual(
      result.matchedModels,
      [],
      `includeModels: false index must return empty matchedModels under provider-names-and-models for "${query}" (${result.provider.id})`,
    )
  }
}

// Null bytes and control characters must never leak into normalized text or
// cause cross-entry false matches across \0-delimited blobs.
const controlCharProviders: readonly ProviderDefinition[] = [
  {
    id: 'boundary-test-provider',
    name: 'Boundary Test Provider',
    api: 'https://boundary.example.com/v1',
    env: [],
    npm: '@ai-sdk/openai-compatible',
    protocol: 'openai-compatible',
    models: [
      { id: 'alpha-end', name: 'Alpha End' },
      { id: 'beta-start', name: 'Beta Start' },
      { id: 'ctrl\u0000model\u0007v1', name: 'Ctrl\u0000Model\u001fv1' },
    ],
  },
]
const controlCharIndex = createProviderSearchIndex(controlCharProviders, 'zh-CN')
assert.equal(
  controlCharIndex[0].models.some(({ text }) => text.normalized.includes('\0') || text.compact.includes('\0')),
  false,
  'normalized and compact model texts must never contain NUL characters',
)
assert.equal(
  controlCharIndex[0].modelsBlob.norm.includes('end beta'),
  false,
  'adjacent model entries must be separated by NUL rather than space so cross-entry phrase cannot match',
)
assert.deepEqual(
  searchProviderIndex(controlCharIndex, 'end\u0000beta', { scope: 'provider-names-and-models' }),
  searchProviderIndex(controlCharIndex, 'end beta', { scope: 'provider-names-and-models' }),
  'NUL character in query must normalize like punctuation and match identically to space-separated tokens',
)
assert.equal(
  searchProviderIndex(controlCharIndex, 'endbeta', { scope: 'provider-names-and-models' }).length,
  0,
  'concatenated boundary tokens must not match across adjacent model entries',
)
assert.deepEqual(
  searchProviderIndex(controlCharIndex, 'ctrl model v1', { scope: 'provider-names-and-models' })
    .flatMap(({ matchedModels }) => matchedModels.map((model) => model.id)),
  ['ctrl\u0000model\u0007v1'],
  'model containing control characters must still be searchable after normalization',
)

console.log(
  `PASS provider search covers ${BUNDLED_PROVIDER_CATALOG.length} providers, ${bundledModelCount} models, `
    + `${PROVIDER_SEARCH_LOCALES.length} locales, and ${qwenResults.length} Qwen hosts`,
)
