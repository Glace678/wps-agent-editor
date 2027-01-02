import type { ProviderDefinition, ProviderModel } from '../types/provider'
import {
  getProviderSearchAliasBundle,
  getProviderSearchContextReplacements,
  getProviderSearchQueryReplacements,
  type ProviderSearchAliasTerm,
  type ProviderSearchLocale,
} from './provider-search-aliases'

const TEXT_WEIGHTS = {
  exact: 100,
  prefix: 76,
  contains: 52,
} as const

const ALIAS_WEIGHTS = {
  exact: 92,
  prefix: 70,
  contains: 48,
} as const

// Family aliases are deliberately weaker than a direct provider alias. This
// keeps first-party entries at the top while still collecting every gateway
// that exposes the same model family.
const FAMILY_WEIGHTS = {
  exact: 58,
  prefix: 44,
  contains: 30,
} as const

const MODEL_WEIGHTS = {
  exact: 64,
  prefix: 50,
  contains: 34,
} as const

const LOCALIZED_ALIAS_BONUS = 7

const QUERY_VARIANTS: Record<string, readonly string[]> = {
  qwen: ['qwen', 'tongyi', 'qianwen'],
  xiaomi: ['xiaomi', 'mimo'],
  tencent: ['tencent', 'hunyuan'],
  baidu: ['baidu', 'qianfan', 'ernie', 'wenxin'],
  doubao: ['doubao', 'seed'],
  deepseek: ['deepseek'],
  kimi: ['kimi', 'moonshot'],
  zhipu: ['zhipu', 'zai', 'glm', 'chatglm'],
  minimax: ['minimax'],
  stepfun: ['stepfun', 'step'],
  siliconflow: ['siliconflow'],
  modelscope: ['modelscope'],
  google: ['google', 'gemini', 'gemma', 'vertex'],
  azure: ['azure', 'microsoft'],
  amazon: ['amazon', 'aws', 'bedrock', 'nova'],
  meta: ['meta', 'llama'],
  openai: ['openai', 'gpt', 'codex'],
  anthropic: ['anthropic', 'claude'],
  mistral: ['mistral', 'mixtral', 'codestral', 'magistral'],
  cohere: ['cohere', 'command'],
  nvidia: ['nvidia', 'nemotron'],
  xai: ['xai', 'grok'],
  huggingface: ['huggingface'],
  perplexity: ['perplexity', 'sonar'],
}

interface IndexedText {
  readonly raw: string
  readonly normalized: string
  readonly compact: string
}

interface SearchWeights {
  readonly exact: number
  readonly prefix: number
  readonly contains: number
}

interface IndexedModel {
  readonly model: ProviderModel
  readonly text: IndexedText
}

export interface ProviderSearchBlobPair {
  readonly norm: string
  readonly comp: string
}

const EMPTY_BLOB: ProviderSearchBlobPair = { norm: '', comp: '' }

interface PreparedVariant {
  readonly text: IndexedText
  readonly norm: string
  readonly normPrefix: string
  readonly normExact: string
  readonly compPrefix: string
  readonly compExact: string
}

interface QueryPart {
  readonly primary: IndexedText
  readonly variants: readonly IndexedText[]
  readonly preparedVariants: readonly PreparedVariant[]
}

export interface ProviderSearchIndexOptions {
  /**
   * When `false`, skips normalizing model names and family aliases so
   * provider-name-only callers avoid unnecessary NFKD normalization and heap
   * allocations.
   *
   * If an index created with `includeModels: false` is later passed to
   * `searchProviderIndex` with `scope: 'provider-names-and-models'`,
   * `familyBlob`, `localizedFamilyBlob`, `modelsBlob`, and `models` are empty,
   * so search degrades predictably without throwing and returns empty
   * `matchedModels`.
   *
   * Defaults to `true`.
   */
  readonly includeModels?: boolean
}

export interface ProviderSearchIndexEntry {
  readonly provider: ProviderDefinition
  readonly position: number
  readonly providerText: readonly IndexedText[]
  readonly aliasBlob: ProviderSearchBlobPair
  readonly localizedAliasBlob: ProviderSearchBlobPair
  readonly familyBlob: ProviderSearchBlobPair
  readonly localizedFamilyBlob: ProviderSearchBlobPair
  readonly modelsBlob: ProviderSearchBlobPair
  readonly models: readonly IndexedModel[]
  readonly relevanceBoost: number
  readonly language: ProviderSearchLocale
}

export type ProviderSearchIndex = readonly ProviderSearchIndexEntry[]

export type ProviderSearchMatchKind = 'provider' | 'alias' | 'model'

export interface ProviderSearchResult {
  readonly provider: ProviderDefinition
  readonly score: number
  readonly matchKind: ProviderSearchMatchKind | null
  readonly matchedModels: readonly ProviderModel[]
}

export function normalizeProviderSearchText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function indexText(value: string | undefined): IndexedText | null {
  if (!value?.trim()) {
    return null
  }
  const normalized = normalizeProviderSearchText(value)
  if (!normalized) {
    return null
  }
  return { raw: value, normalized, compact: normalized.replace(/\s+/g, '') }
}

function indexTextCached(
  value: string | undefined,
  cache: Map<string, IndexedText | null>,
): IndexedText | null {
  if (!value) {
    return null
  }
  const cached = cache.get(value)
  if (cached !== undefined) {
    return cached
  }
  const indexed = indexText(value)
  cache.set(value, indexed)
  return indexed
}

function uniqueTexts(
  values: readonly (string | undefined)[],
  cache?: Map<string, IndexedText | null>,
): readonly IndexedText[] {
  const seen = new Set<string>()
  const result: IndexedText[] = []
  for (const value of values) {
    const indexed = cache ? indexTextCached(value, cache) : indexText(value)
    if (!indexed || seen.has(indexed.normalized)) {
      continue
    }
    seen.add(indexed.normalized)
    result.push(indexed)
  }
  return result
}

function buildAliasBlobs(
  terms: readonly ProviderSearchAliasTerm[],
  language: ProviderSearchLocale,
  cache: Map<string, IndexedText | null>,
): { all: ProviderSearchBlobPair; localized: ProviderSearchBlobPair } {
  if (terms.length === 0) {
    return { all: EMPTY_BLOB, localized: EMPTY_BLOB }
  }
  const seenAll = new Set<string>()
  const seenLocalized = new Set<string>()
  const allNorm: string[] = []
  const allComp: string[] = []
  const locNorm: string[] = []
  const locComp: string[] = []

  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i]
    const indexed = indexTextCached(term.value, cache)
    if (!indexed) {
      continue
    }
    if (!seenAll.has(indexed.normalized)) {
      seenAll.add(indexed.normalized)
      allNorm.push(indexed.normalized)
      allComp.push(indexed.compact)
    }
    if ((term.locale === undefined || term.locale === language) && !seenLocalized.has(indexed.normalized)) {
      seenLocalized.add(indexed.normalized)
      locNorm.push(indexed.normalized)
      locComp.push(indexed.compact)
    }
  }

  return {
    all: allNorm.length > 0
      ? { norm: `\0${allNorm.join('\0')}\0`, comp: `\0${allComp.join('\0')}\0` }
      : EMPTY_BLOB,
    localized: locNorm.length > 0
      ? { norm: `\0${locNorm.join('\0')}\0`, comp: `\0${locComp.join('\0')}\0` }
      : EMPTY_BLOB,
  }
}

interface CompiledAliasReplacement {
  readonly alias: string
  readonly canonical: string
  readonly pattern: RegExp | null
}

function compileAliasReplacements(
  replacements: readonly { aliases: readonly string[]; canonical: string }[],
): readonly CompiledAliasReplacement[] {
  return replacements
    .flatMap(({ aliases, canonical }) => aliases.map((alias) => ({ alias: normalizeProviderSearchText(alias), canonical })))
    .filter(({ alias }) => alias.length > 0)
    .sort((left, right) => right.alias.length - left.alias.length)
    .map(({ alias, canonical }) => {
      // Latin aliases must match complete normalized tokens. Without the
      // boundary check, the context word "models" corrupts "modelscope" and
      // short aliases can match inside unrelated brand names.
      if (/^[a-z\d ]+$/i.test(alias)) {
        const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        return {
          alias,
          canonical,
          pattern: new RegExp(`(^|\\s)${escaped}(?=\\s|$)`, 'g'),
        }
      }
      return {
        alias,
        canonical,
        pattern: null,
      }
    })
}

const COMPILED_QUERY_REPLACEMENTS = compileAliasReplacements(getProviderSearchQueryReplacements())
const COMPILED_CONTEXT_REPLACEMENTS = compileAliasReplacements(getProviderSearchContextReplacements())

function replaceAliases(query: string, replacements: readonly CompiledAliasReplacement[]): string {
  let result = query
  for (const { alias, canonical, pattern } of replacements) {
    if (!result.includes(alias)) continue
    if (pattern) {
      result = result.replace(pattern, `$1${canonical}`)
    } else {
      result = result.split(alias).join(` ${canonical} `)
    }
  }
  return result
}

function canonicalizeQuery(value: string): string {
  let query = normalizeProviderSearchText(value)
  if (!query) return ''
  const originalQuery = query

  query = replaceAliases(query, COMPILED_QUERY_REPLACEMENTS)
  query = replaceAliases(query, COMPILED_CONTEXT_REPLACEMENTS)
  return query.replace(/\s+/g, ' ').trim() || originalQuery
}

function queryVariants(value: string): readonly IndexedText[] {
  const normalized = normalizeProviderSearchText(value)
  const values = QUERY_VARIANTS[normalized] ?? [normalized]
  return uniqueTexts(values)
}

function prepareVariants(variants: readonly IndexedText[]): readonly PreparedVariant[] {
  return variants.map((text) => ({
    text,
    norm: text.normalized,
    normPrefix: `\0${text.normalized}`,
    normExact: `\0${text.normalized}\0`,
    compPrefix: `\0${text.compact}`,
    compExact: `\0${text.compact}\0`,
  }))
}

function createQueryParts(queryValue: string): { full: QueryPart; parts: readonly QueryPart[] } {
  const fullPrimary = indexText(queryValue) as IndexedText
  const fullVariants = queryVariants(queryValue)
  const full: QueryPart = {
    primary: fullPrimary,
    variants: fullVariants,
    preparedVariants: prepareVariants(fullVariants),
  }
  const tokens = queryValue.split(' ').filter(Boolean)
  if (tokens.length === 1 && tokens[0] === fullPrimary.normalized) {
    return { full, parts: [full] }
  }
  const parts = tokens.map((part) => {
    const primary = indexText(part) as IndexedText
    const variants = queryVariants(part)
    return {
      primary,
      variants,
      preparedVariants: prepareVariants(variants),
    }
  })
  return { full, parts }
}

interface ScoreOptions {
  /**
   * Provider names such as "AI-ROUTER" or "302.AI" lose their separators
   * during normalization, so a fragment that spans the separator ("irouter",
   * "kuio") would never match. Provider identity text additionally allows
   * compact substring matching so any part of a display name stays reachable.
   */
  readonly allowCompactSubstring?: boolean
}

function scoreText(text: IndexedText, query: IndexedText, weights: SearchWeights, options?: ScoreOptions): number {
  if (text.normalized === query.normalized || text.compact === query.compact) {
    return weights.exact
  }
  if (text.normalized.startsWith(query.normalized) || text.compact.startsWith(query.compact)) {
    return weights.prefix
  }
  // Do not use compact substring matching here: joining word boundaries made
  // "MiMo" match "Kimi Modell" and produced many unrelated suggestions.
  if (text.normalized.includes(query.normalized)) {
    return weights.contains
  }
  if (options?.allowCompactSubstring && text.compact.includes(query.compact)) {
    return weights.contains
  }
  return 0
}

function bestTextScore(
  fields: readonly IndexedText[],
  queries: readonly IndexedText[],
  weights: SearchWeights,
  options?: ScoreOptions,
): number {
  let score = 0
  for (let i = 0; i < fields.length; i += 1) {
    const candidate = fields[i]
    for (let j = 0; j < queries.length; j += 1) {
      const candidateScore = scoreText(candidate, queries[j], weights, options)
      if (candidateScore > score) {
        score = candidateScore
        if (score === weights.exact) {
          return score
        }
      }
    }
  }
  return score
}

function blobScore(
  blob: ProviderSearchBlobPair,
  variants: readonly PreparedVariant[],
  weights: SearchWeights,
): number {
  if (!blob.norm) {
    return 0
  }
  let best = 0
  for (let i = 0; i < variants.length; i += 1) {
    const variant = variants[i]
    if (blob.norm.includes(variant.norm)) {
      if (blob.norm.includes(variant.normPrefix)) {
        if (blob.norm.includes(variant.normExact)) {
          return weights.exact
        }
        if (weights.prefix > best) {
          best = weights.prefix
        }
      } else if (weights.contains > best) {
        best = weights.contains
      }
    }
    if (best < weights.prefix) {
      if (blob.comp.includes(variant.compPrefix)) {
        if (blob.comp.includes(variant.compExact)) {
          return weights.exact
        }
        best = weights.prefix
      }
    } else if (blob.comp.includes(variant.compExact)) {
      return weights.exact
    }
  }
  return best
}

function localizedBlobScore(
  allBlob: ProviderSearchBlobPair,
  localizedBlob: ProviderSearchBlobPair,
  variants: readonly PreparedVariant[],
  weights: SearchWeights,
): number {
  const all = blobScore(allBlob, variants, weights)
  if (all === 0) {
    return 0
  }
  const localized = blobScore(localizedBlob, variants, weights)
  if (localized > 0 && localized + LOCALIZED_ALIAS_BONUS > all) {
    return localized + LOCALIZED_ALIAS_BONUS
  }
  return all
}

interface ScoredModelMatch {
  readonly model: ProviderModel
  readonly position: number
  readonly fullScore: number
  readonly matchingParts: number
  readonly score: number
}

function bestModelTextScore(text: IndexedText, queries: readonly IndexedText[]): number {
  let best = 0
  for (let i = 0; i < queries.length; i += 1) {
    const score = scoreText(text, queries[i], MODEL_WEIGHTS)
    if (score > best) {
      best = score
      if (best === MODEL_WEIGHTS.exact) {
        break
      }
    }
  }
  return best
}

function rankProviderModels(
  entry: ProviderSearchIndexEntry,
  full: QueryPart,
  queryParts: readonly QueryPart[],
  singlePartMatchesFull: boolean,
): readonly ProviderModel[] {
  const partCount = queryParts.length
  const matches: ScoredModelMatch[] = []
  let hasFullMatch = false
  let maxMatchingParts = 0

  for (let position = 0; position < entry.models.length; position += 1) {
    const { model, text } = entry.models[position]
    const fullScore = bestModelTextScore(text, full.variants)

    let matchingParts = 0
    let partScoreSum = 0

    if (singlePartMatchesFull) {
      if (fullScore > 0) {
        matchingParts = 1
        partScoreSum = fullScore
      }
    } else {
      for (let partIndex = 0; partIndex < partCount; partIndex += 1) {
        const partScore = bestModelTextScore(text, queryParts[partIndex].variants)
        if (partScore > 0) {
          matchingParts += 1
          partScoreSum += partScore
        }
      }
    }

    if (fullScore > 0 || matchingParts > 0) {
      if (fullScore > 0) {
        hasFullMatch = true
      }
      if (matchingParts > maxMatchingParts) {
        maxMatchingParts = matchingParts
      }
      matches.push({
        model,
        position,
        fullScore,
        matchingParts,
        score: fullScore * 4 + partScoreSum,
      })
    }
  }

  if (matches.length === 0) {
    return []
  }
  const relevantMatches = hasFullMatch
    ? matches.filter(({ fullScore }) => fullScore > 0)
    : matches.filter(({ matchingParts }) => matchingParts === maxMatchingParts)

  return relevantMatches
    .sort((left, right) => right.score - left.score || left.position - right.position)
    .map(({ model }) => model)
}

export function createProviderSearchIndex(
  providers: readonly ProviderDefinition[],
  language: ProviderSearchLocale = 'zh-CN',
  options?: ProviderSearchIndexOptions,
): ProviderSearchIndex {
  const includeModels = options?.includeModels !== false
  const textCache = new Map<string, IndexedText | null>()

  return providers.map((provider, position) => {
    const bundle = getProviderSearchAliasBundle(provider)
    const aliasBlobs = buildAliasBlobs(bundle.provider, language, textCache)
    const familyBlobs = includeModels
      ? buildAliasBlobs(bundle.family, language, textCache)
      : { all: EMPTY_BLOB, localized: EMPTY_BLOB }

    const models: IndexedModel[] = []
    let modelsBlob: ProviderSearchBlobPair = EMPTY_BLOB
    if (includeModels && provider.models && provider.models.length > 0) {
      const modelNorm: string[] = []
      const modelComp: string[] = []
      for (let i = 0; i < provider.models.length; i += 1) {
        const model = provider.models[i]
        const text = indexTextCached(`${model.id} ${model.name}`, textCache)
        if (!text) {
          continue
        }
        models.push({ model, text })
        modelNorm.push(text.normalized)
        modelComp.push(text.compact)
      }
      if (modelNorm.length > 0) {
        modelsBlob = {
          norm: `\0${modelNorm.join('\0')}\0`,
          comp: `\0${modelComp.join('\0')}\0`,
        }
      }
    }

    return {
      provider,
      position,
      providerText: uniqueTexts([provider.name, provider.id], textCache),
      aliasBlob: aliasBlobs.all,
      localizedAliasBlob: aliasBlobs.localized,
      familyBlob: familyBlobs.all,
      localizedFamilyBlob: familyBlobs.localized,
      modelsBlob,
      models,
      relevanceBoost: bundle.relevanceBoost,
      language,
    }
  })
}

/**
 * "provider-names" (default) decides inclusion purely through provider
 * identity — display name, id, and curated provider aliases. Hosting a
 * matching model no longer surfaces unrelated gateways. Model pickers that
 * must find entries by model name opt into "provider-names-and-models".
 */
export type ProviderSearchScope = 'provider-names' | 'provider-names-and-models'

export interface ProviderSearchOptions {
  readonly scope?: ProviderSearchScope
}

const PROVIDER_SCORE_OPTIONS: ScoreOptions = { allowCompactSubstring: true }

export function searchProviderIndex(
  index: ProviderSearchIndex,
  rawQuery: string,
  options?: ProviderSearchOptions,
): ProviderSearchResult[] {
  const includeModelMatches = options?.scope === 'provider-names-and-models'
  const queryValue = canonicalizeQuery(rawQuery)
  if (!queryValue) {
    return index.map(({ provider }) => ({
      provider,
      score: 0,
      matchKind: null,
      matchedModels: [],
    }))
  }

  const { full, parts } = createQueryParts(queryValue)
  const partCount = parts.length
  const singlePartMatchesFull = partCount === 1 && parts[0].primary.normalized === full.primary.normalized
  const results: Array<ProviderSearchResult & { position: number }> = []

  for (let entryIndex = 0; entryIndex < index.length; entryIndex += 1) {
    const entry = index[entryIndex]
    let tokenScore = 0
    let bestKind: ProviderSearchMatchKind | null = null
    let bestKindScore = 0
    let allPartsMatch = true
    let providerMatchedParts = 0
    let hasAnyModelPartMatch = false

    let singleDirectScore = 0
    let singleAliasScore = 0
    let singleFamilyScore = 0
    let singleModelScore = 0

    for (let partIndex = 0; partIndex < partCount; partIndex += 1) {
      const part = parts[partIndex]
      const directScore = bestTextScore(entry.providerText, part.variants, TEXT_WEIGHTS, PROVIDER_SCORE_OPTIONS)
      const aliasScore = localizedBlobScore(entry.aliasBlob, entry.localizedAliasBlob, part.preparedVariants, ALIAS_WEIGHTS)
      const familyScore = includeModelMatches
        ? localizedBlobScore(entry.familyBlob, entry.localizedFamilyBlob, part.preparedVariants, FAMILY_WEIGHTS)
        : 0
      const modelPartScore = includeModelMatches
        ? blobScore(entry.modelsBlob, part.preparedVariants, MODEL_WEIGHTS)
        : 0
      const partScore = Math.max(directScore, aliasScore, familyScore, modelPartScore)
      if (!partScore) {
        allPartsMatch = false
        break
      }
      if (singlePartMatchesFull) {
        singleDirectScore = directScore
        singleAliasScore = aliasScore
        singleFamilyScore = familyScore
        singleModelScore = modelPartScore
      }
      if (modelPartScore > 0) {
        hasAnyModelPartMatch = true
      }
      tokenScore += partScore
      if (directScore > 0 || aliasScore > 0) {
        providerMatchedParts += 1
      }
      if (directScore >= bestKindScore) {
        bestKind = 'provider'
        bestKindScore = directScore
      }
      if (aliasScore > bestKindScore) {
        bestKind = 'alias'
        bestKindScore = aliasScore
      }
      if (familyScore > bestKindScore) {
        bestKind = 'alias'
        bestKindScore = familyScore
      }
      if (modelPartScore > bestKindScore) {
        bestKind = 'model'
        bestKindScore = modelPartScore
      }
    }
    if (!allPartsMatch) {
      continue
    }

    const directFullScore = singlePartMatchesFull
      ? singleDirectScore
      : bestTextScore(entry.providerText, full.variants, TEXT_WEIGHTS, PROVIDER_SCORE_OPTIONS)
    const aliasFullScore = singlePartMatchesFull
      ? singleAliasScore
      : localizedBlobScore(entry.aliasBlob, entry.localizedAliasBlob, full.preparedVariants, ALIAS_WEIGHTS)
    let familyFullScore = 0
    if (includeModelMatches) {
      familyFullScore = singlePartMatchesFull
        ? singleFamilyScore
        : localizedBlobScore(entry.familyBlob, entry.localizedFamilyBlob, full.preparedVariants, FAMILY_WEIGHTS)
    }
    let modelFullScore = 0
    if (includeModelMatches) {
      modelFullScore = singlePartMatchesFull
        ? singleModelScore
        : blobScore(entry.modelsBlob, full.preparedVariants, MODEL_WEIGHTS)
    }

    const strongestFull = Math.max(directFullScore, aliasFullScore, familyFullScore, modelFullScore)
    if (!strongestFull && !tokenScore) {
      continue
    }
    if (directFullScore >= aliasFullScore && directFullScore >= familyFullScore && directFullScore >= modelFullScore && directFullScore > 0) {
      bestKind = 'provider'
    } else if (aliasFullScore >= familyFullScore && aliasFullScore >= modelFullScore && aliasFullScore > 0) {
      bestKind = 'alias'
    } else if (familyFullScore >= modelFullScore && familyFullScore > 0) {
      bestKind = 'alias'
    } else if (modelFullScore > 0) {
      bestKind = 'model'
    }

    const hasDirectProviderMatch = directFullScore > 0 || aliasFullScore > 0 || providerMatchedParts > 0
    const providerCoverageBonus = providerMatchedParts === partCount
      ? providerMatchedParts * 45
      : 0

    const matchedModels = includeModelMatches && entry.models.length > 0 && (modelFullScore > 0 || hasAnyModelPartMatch)
      ? rankProviderModels(entry, full, parts, singlePartMatchesFull)
      : []

    results.push({
      provider: entry.provider,
      score: strongestFull * 4
        + tokenScore
        + providerCoverageBonus
        + (hasDirectProviderMatch ? entry.relevanceBoost : 0),
      matchKind: bestKind,
      matchedModels,
      position: entry.position,
    })
  }

  return results
    .sort((left, right) => right.score - left.score || left.position - right.position)
    .map(({ position: _position, ...result }) => result)
}

export function searchProviders(
  providers: readonly ProviderDefinition[],
  query: string,
  language: ProviderSearchLocale = 'zh-CN',
  options?: ProviderSearchOptions,
): ProviderSearchResult[] {
  const includeModels = options?.scope === 'provider-names-and-models'
  return searchProviderIndex(createProviderSearchIndex(providers, language, { includeModels }), query, options)
}

export function normalizeProviderSearchQuery(query: string): string {
  return canonicalizeQuery(query)
}
