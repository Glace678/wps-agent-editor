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

interface BlobPair {
  readonly normalized: string
  readonly compact: string
}

const EMPTY_BLOB_PAIR: BlobPair = {
  normalized: '',
  compact: '',
}

interface PreparedVariant {
  readonly text: IndexedText
  readonly normExact: string
  readonly normPrefix: string
  readonly normContains: string
  readonly compExact: string
  readonly compPrefix: string
}

interface QueryPart {
  readonly primary: IndexedText
  readonly variants: readonly IndexedText[]
  readonly preparedVariants: readonly PreparedVariant[]
}

export interface ProviderSearchIndexOptions {
  /**
   * When `false`, skips normalizing model metadata and family aliases so
   * provider-name-only pickers avoid unnecessary index construction work.
   * Passing an index built with `includeModels: false` to
   * `searchProviderIndex(..., { scope: 'provider-names-and-models' })` is safe
   * and predictable: `familyBlob` and `modelsBlob` are empty, and
   * `matchedModels` is always `[]`.
   *
   * @default true
   */
  readonly includeModels?: boolean
}

export interface ProviderSearchIndexEntry {
  readonly provider: ProviderDefinition
  readonly position: number
  readonly providerText: readonly IndexedText[]
  readonly aliasText: readonly IndexedText[]
  readonly localizedAliasText: readonly IndexedText[]
  readonly familyText: readonly IndexedText[]
  readonly localizedFamilyText: readonly IndexedText[]
  readonly aliasBlob: BlobPair
  readonly localizedAliasBlob: BlobPair
  readonly familyBlob: BlobPair
  readonly localizedFamilyBlob: BlobPair
  readonly modelsBlob: BlobPair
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

function memoizedIndexText(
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
    const indexed = cache ? memoizedIndexText(value, cache) : indexText(value)
    if (!indexed || seen.has(indexed.normalized)) {
      continue
    }
    seen.add(indexed.normalized)
    result.push(indexed)
  }
  return result
}

function uniqueAliasTexts(
  terms: readonly ProviderSearchAliasTerm[],
  language?: ProviderSearchLocale,
  cache?: Map<string, IndexedText | null>,
): readonly IndexedText[] {
  const seen = new Set<string>()
  const result: IndexedText[] = []
  for (const term of terms) {
    if (language !== undefined && term.locale !== undefined && term.locale !== language) {
      continue
    }
    const indexed = cache ? memoizedIndexText(term.value, cache) : indexText(term.value)
    if (!indexed || seen.has(indexed.normalized)) {
      continue
    }
    seen.add(indexed.normalized)
    result.push(indexed)
  }
  return result
}

function sanitizeBlobSegment(segment: string): string {
  return segment.includes('\0') ? segment.replace(/\0+/g, ' ') : segment
}

function buildBlobPair(fields: readonly IndexedText[]): BlobPair {
  if (fields.length === 0) {
    return EMPTY_BLOB_PAIR
  }
  const normalizedParts = new Array<string>(fields.length)
  const compactParts = new Array<string>(fields.length)
  for (let index = 0; index < fields.length; index += 1) {
    normalizedParts[index] = sanitizeBlobSegment(fields[index].normalized)
    compactParts[index] = sanitizeBlobSegment(fields[index].compact)
  }
  return {
    normalized: `\0${normalizedParts.join('\0')}\0`,
    compact: `\0${compactParts.join('\0')}\0`,
  }
}

function buildModelBlobPair(models: readonly IndexedModel[]): BlobPair {
  if (models.length === 0) {
    return EMPTY_BLOB_PAIR
  }
  const normalizedParts = new Array<string>(models.length)
  const compactParts = new Array<string>(models.length)
  for (let index = 0; index < models.length; index += 1) {
    normalizedParts[index] = sanitizeBlobSegment(models[index].text.normalized)
    compactParts[index] = sanitizeBlobSegment(models[index].text.compact)
  }
  return {
    normalized: `\0${normalizedParts.join('\0')}\0`,
    compact: `\0${compactParts.join('\0')}\0`,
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

function prepareVariant(text: IndexedText): PreparedVariant {
  const normalized = sanitizeBlobSegment(text.normalized)
  const compact = sanitizeBlobSegment(text.compact)
  return {
    text,
    normExact: `\0${normalized}\0`,
    normPrefix: `\0${normalized}`,
    normContains: normalized,
    compExact: `\0${compact}\0`,
    compPrefix: `\0${compact}`,
  }
}

function createQueryParts(queryValue: string): { full: QueryPart; parts: readonly QueryPart[] } {
  const fullPrimary = indexText(queryValue) as IndexedText
  const fullVariants = queryVariants(queryValue)
  const parts = queryValue
    .split(' ')
    .filter(Boolean)
    .map((part) => {
      const primary = indexText(part) as IndexedText
      const variants = queryVariants(part)
      return {
        primary,
        variants,
        preparedVariants: variants.map(prepareVariant),
      }
    })
  return {
    full: {
      primary: fullPrimary,
      variants: fullVariants,
      preparedVariants: fullVariants.map(prepareVariant),
    },
    parts,
  }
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
  for (const candidate of fields) {
    for (const query of queries) {
      const candidateScore = scoreText(candidate, query, weights, options)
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
  blob: BlobPair,
  variants: readonly PreparedVariant[],
  weights: SearchWeights,
): number {
  if (!blob.normalized) {
    return 0
  }
  let best = 0
  for (let index = 0; index < variants.length; index += 1) {
    const variant = variants[index]
    if (best === weights.prefix) {
      if (blob.normalized.includes(variant.normExact) || blob.compact.includes(variant.compExact)) {
        return weights.exact
      }
      continue
    }
    if (blob.normalized.includes(variant.normContains)) {
      if (best === 0) {
        best = weights.contains
      }
      if (blob.normalized.includes(variant.normPrefix)) {
        best = weights.prefix
        if (blob.normalized.includes(variant.normExact)) {
          return weights.exact
        }
      }
    }
    if (best < weights.prefix) {
      if (blob.compact.includes(variant.compPrefix)) {
        best = weights.prefix
        if (blob.compact.includes(variant.compExact)) {
          return weights.exact
        }
      }
    } else if (blob.compact.includes(variant.compExact)) {
      return weights.exact
    }
  }
  return best
}

function localizedBlobScore(
  allBlob: BlobPair,
  localizedBlob: BlobPair,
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

interface ProviderModelEvaluation {
  readonly matches: readonly ScoredModelMatch[]
  readonly hasFullMatch: boolean
  readonly maxMatchingParts: number
}

function bestModelTextScore(text: IndexedText, queries: readonly IndexedText[]): number {
  let best = 0
  for (const query of queries) {
    const score = scoreText(text, query, MODEL_WEIGHTS)
    if (score > best) {
      best = score
      if (best === MODEL_WEIGHTS.exact) {
        break
      }
    }
  }
  return best
}

function evaluateProviderModels(
  entry: ProviderSearchIndexEntry,
  full: QueryPart,
  queryParts: readonly QueryPart[],
  hasFullModelHit: boolean,
  modelPartHits: readonly boolean[],
): ProviderModelEvaluation {
  const partCount = queryParts.length
  const singlePartMatchesFull = partCount === 1 && queryParts[0].primary.normalized === full.primary.normalized
  const matches: ScoredModelMatch[] = []
  let hasFullMatch = false
  let maxMatchingParts = 0

  for (let position = 0; position < entry.models.length; position += 1) {
    const { model, text } = entry.models[position]
    const fullScore = hasFullModelHit ? bestModelTextScore(text, full.variants) : 0

    let matchingParts = 0
    let partScoreSum = 0

    if (singlePartMatchesFull) {
      if (fullScore > 0) {
        matchingParts = 1
        partScoreSum = fullScore
      }
    } else {
      for (let partIndex = 0; partIndex < partCount; partIndex += 1) {
        if (!modelPartHits[partIndex]) {
          continue
        }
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

  return {
    matches,
    hasFullMatch,
    maxMatchingParts,
  }
}

function rankScoredModels(evaluation: ProviderModelEvaluation): readonly ProviderModel[] {
  if (evaluation.matches.length === 0) {
    return []
  }
  const relevantMatches = evaluation.hasFullMatch
    ? evaluation.matches.filter(({ fullScore }) => fullScore > 0)
    : evaluation.matches.filter(({ matchingParts }) => matchingParts === evaluation.maxMatchingParts)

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
    const providerText = uniqueTexts([provider.name, provider.id], textCache)
    const aliasText = uniqueAliasTexts(bundle.provider, undefined, textCache)
    const localizedAliasText = uniqueAliasTexts(bundle.provider, language, textCache)
    const aliasBlob = buildBlobPair(aliasText)
    const localizedAliasBlob = buildBlobPair(localizedAliasText)

    let familyText: readonly IndexedText[] = []
    let localizedFamilyText: readonly IndexedText[] = []
    let familyBlob = EMPTY_BLOB_PAIR
    let localizedFamilyBlob = EMPTY_BLOB_PAIR
    let models: IndexedModel[] = []
    let modelsBlob = EMPTY_BLOB_PAIR

    if (includeModels) {
      familyText = uniqueAliasTexts(bundle.family, undefined, textCache)
      localizedFamilyText = uniqueAliasTexts(bundle.family, language, textCache)
      familyBlob = buildBlobPair(familyText)
      localizedFamilyBlob = buildBlobPair(localizedFamilyText)

      const rawModels = provider.models ?? []
      models = []
      for (let index = 0; index < rawModels.length; index += 1) {
        const model = rawModels[index]
        const text = memoizedIndexText(`${model.id} ${model.name}`, textCache)
        if (text) {
          models.push({ model, text })
        }
      }
      modelsBlob = buildModelBlobPair(models)
    }

    return {
      provider,
      position,
      providerText,
      aliasText,
      localizedAliasText,
      familyText,
      localizedFamilyText,
      aliasBlob,
      localizedAliasBlob,
      familyBlob,
      localizedFamilyBlob,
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
  const singlePartMatchesFull = parts.length === 1 && parts[0].primary.normalized === full.primary.normalized
  const modelPartHits = new Array<boolean>(parts.length)
  const results: Array<ProviderSearchResult & { position: number }> = []

  for (const entry of index) {
    let tokenScore = 0
    let bestKind: ProviderSearchMatchKind | null = null
    let bestKindScore = 0
    let allPartsMatch = true
    let providerMatchedParts = 0
    let anyModelPartMatched = false
    let firstPartDirect = 0
    let firstPartAlias = 0
    let firstPartFamily = 0
    let firstPartModel = 0

    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      const part = parts[partIndex]
      const direct = bestTextScore(entry.providerText, part.variants, TEXT_WEIGHTS, { allowCompactSubstring: true })
      const alias = localizedBlobScore(entry.aliasBlob, entry.localizedAliasBlob, part.preparedVariants, ALIAS_WEIGHTS)
      const family = includeModelMatches
        ? localizedBlobScore(entry.familyBlob, entry.localizedFamilyBlob, part.preparedVariants, FAMILY_WEIGHTS)
        : 0
      const modelPartScore = includeModelMatches
        ? blobScore(entry.modelsBlob, part.preparedVariants, MODEL_WEIGHTS)
        : 0
      const partScore = Math.max(direct, alias, family, modelPartScore)
      if (!partScore) {
        allPartsMatch = false
        break
      }
      if (partIndex === 0) {
        firstPartDirect = direct
        firstPartAlias = alias
        firstPartFamily = family
        firstPartModel = modelPartScore
      }
      if (modelPartScore > 0) {
        modelPartHits[partIndex] = true
        anyModelPartMatched = true
      } else {
        modelPartHits[partIndex] = false
      }
      tokenScore += partScore
      if (direct > 0 || alias > 0) {
        providerMatchedParts += 1
      }
      if (direct >= bestKindScore) {
        bestKind = 'provider'
        bestKindScore = direct
      }
      if (alias > bestKindScore) {
        bestKind = 'alias'
        bestKindScore = alias
      }
      if (family > bestKindScore) {
        bestKind = 'alias'
        bestKindScore = family
      }
      if (modelPartScore > bestKindScore) {
        bestKind = 'model'
        bestKindScore = modelPartScore
      }
    }
    if (!allPartsMatch) {
      continue
    }

    const directFull = singlePartMatchesFull
      ? firstPartDirect
      : bestTextScore(entry.providerText, full.variants, TEXT_WEIGHTS, { allowCompactSubstring: true })
    const aliasFull = singlePartMatchesFull
      ? firstPartAlias
      : localizedBlobScore(entry.aliasBlob, entry.localizedAliasBlob, full.preparedVariants, ALIAS_WEIGHTS)
    let familyFull = 0
    let modelFullScore = 0
    if (includeModelMatches) {
      familyFull = singlePartMatchesFull
        ? firstPartFamily
        : localizedBlobScore(entry.familyBlob, entry.localizedFamilyBlob, full.preparedVariants, FAMILY_WEIGHTS)
      modelFullScore = singlePartMatchesFull
        ? firstPartModel
        : blobScore(entry.modelsBlob, full.preparedVariants, MODEL_WEIGHTS)
    }

    const strongestFull = Math.max(directFull, aliasFull, familyFull, modelFullScore)
    if (!strongestFull && !tokenScore) {
      continue
    }
    if (directFull >= aliasFull && directFull >= familyFull && directFull >= modelFullScore && directFull > 0) {
      bestKind = 'provider'
    } else if (aliasFull >= familyFull && aliasFull >= modelFullScore && aliasFull > 0) {
      bestKind = 'alias'
    } else if (familyFull >= modelFullScore && familyFull > 0) {
      bestKind = 'alias'
    } else if (modelFullScore > 0) {
      bestKind = 'model'
    }

    const hasDirectProviderMatch = directFull > 0 || aliasFull > 0 || providerMatchedParts > 0
    const providerCoverageBonus = providerMatchedParts === parts.length
      ? providerMatchedParts * 45
      : 0

    let matchedModels: readonly ProviderModel[] = []
    if (includeModelMatches && entry.models.length > 0 && (modelFullScore > 0 || anyModelPartMatched)) {
      const modelEvaluation = evaluateProviderModels(
        entry,
        full,
        parts,
        modelFullScore > 0,
        modelPartHits,
      )
      matchedModels = rankScoredModels(modelEvaluation)
    }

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
