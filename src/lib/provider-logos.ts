export type ProviderLogoAsset = { kind: 'image'; url: string }

import { baseName } from '@/lib/path'

// Lazy glob: avoids 182 eager HTTP module requests on Vite dev boot and keeps
// ~1.3 MB of unused provider logos out of the initial production entry graph.
const svgLoaders = import.meta.glob('../assets/provider-logos/*.svg', {
  import: 'default',
  query: '?url',
}) as Record<string, () => Promise<string>>

const imageLoaders = import.meta.glob('../assets/provider-logos/*.{png,ico,webp,avif}', {
  import: 'default',
  query: '?url',
}) as Record<string, () => Promise<string>>

function providerIdFromPath(path: string): string {
  return baseName(path).replace(/\.[^.]+$/, '')
}

// Build the lookup table on a null-prototype object so lookups by ids like
// "constructor" / "toString" never resolve to inherited Object.prototype props.
const providerLogoLoaders: Readonly<Record<string, () => Promise<string>>> = (() => {
  const map: Record<string, () => Promise<string>> = Object.create(null)
  for (const [path, loader] of Object.entries(svgLoaders)) {
    map[providerIdFromPath(path)] = loader
  }
  for (const [path, loader] of Object.entries(imageLoaders)) {
    map[providerIdFromPath(path)] = loader
  }
  return Object.freeze(map)
})()

const resolvedLogoAssets = new Map<string, ProviderLogoAsset>()
const inflightLogoLoads = new Map<string, Promise<ProviderLogoAsset | undefined>>()

/**
 * Canonical asset aliases for provider variants (regional endpoints, coding
 * plans, token plans) that share the exact same brand mark file on disk.
 * Keep in sync with shared `assetFile` entries in `src/assets/provider-logos/sources.json`
 * (enforced by `scripts/check-provider-logos.mjs`).
 */
export const PROVIDER_ASSET_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'alibaba-cn': 'alibaba',
  'alibaba-coding-plan': 'alibaba',
  'alibaba-coding-plan-cn': 'alibaba',
  'alibaba-token-plan': 'alibaba',
  'alibaba-token-plan-cn': 'alibaba',
  'azure-cognitive-services': 'azure',
  'cloudflare-workers-ai': 'cloudflare-ai-gateway',
  'google-vertex-anthropic': 'google-vertex',
  'kimi-for-coding': 'moonshotai',
  'llama': 'meta',
  'minimax-cn': 'minimax',
  'minimax-cn-coding-plan': 'minimax',
  'minimax-coding-plan': 'minimax',
  'moonshotai-cn': 'moonshotai',
  'ollama-cloud': 'ollama',
  'opencode-go': 'opencode',
  'perplexity-agent': 'perplexity',
  'siliconflow-cn': 'siliconflow',
  'stepfun-ai': 'stepfun',
  'stepfun-ai-step-plan': 'stepfun',
  'stepfun-step-plan': 'stepfun',
  'tencent-coding-plan': 'tencent-tokenhub',
  'tencent-token-plan': 'tencent-tokenhub',
  'umans-ai-coding-plan': 'umans-ai',
  'xiaomi-token-plan-ams': 'xiaomi',
  'xiaomi-token-plan-cn': 'xiaomi',
  'xiaomi-token-plan-sgp': 'xiaomi',
  'zai-coding-plan': 'zai',
  'zhipuai-coding-plan': 'zhipuai',
})

export const BUILTIN_PROVIDER_LOGO_IDS = Object.freeze(
  Array.from(
    new Set([
      ...Object.keys(providerLogoLoaders),
      ...Object.keys(PROVIDER_ASSET_ALIASES).filter((id) =>
        Object.prototype.hasOwnProperty.call(providerLogoLoaders, PROVIDER_ASSET_ALIASES[id]),
      ),
    ]),
  ).sort(),
)

/**
 * Name-based fallbacks for custom providers whose id is `custom-<uuid>` but
 * whose display name identifies a known brand (e.g. a self-configured 豆包/
 * Volcengine Ark endpoint).
 */
const PROVIDER_NAME_ALIASES: ReadonlyArray<{ pattern: RegExp; assetId: string }> = [
  { pattern: /doubao|豆包|volc|火山|方舟|bytedance|字节跳动|字节|(^|[^a-z])ark([^a-z]|$)/i, assetId: 'volcengine' },
  { pattern: /(^|[^a-z])amd([^a-z]|$)/i, assetId: 'amd' },
]

function resolveAssetId(providerId: string, providerName?: string): string | undefined {
  if (typeof providerId === 'string' && providerId.length > 0) {
    if (Object.prototype.hasOwnProperty.call(providerLogoLoaders, providerId)) {
      return providerId
    }
    if (Object.prototype.hasOwnProperty.call(PROVIDER_ASSET_ALIASES, providerId)) {
      const canonicalId = PROVIDER_ASSET_ALIASES[providerId]
      if (Object.prototype.hasOwnProperty.call(providerLogoLoaders, canonicalId)) {
        return canonicalId
      }
    }
  }
  if (!providerName) {
    return undefined
  }
  const haystack = `${providerId} ${providerName}`
  const alias = PROVIDER_NAME_ALIASES.find((entry) => entry.pattern.test(haystack))
  if (alias && Object.prototype.hasOwnProperty.call(providerLogoLoaders, alias.assetId)) {
    return alias.assetId
  }
  return undefined
}

export function getProviderLogoAsset(providerId: string): ProviderLogoAsset | undefined {
  const assetId = resolveAssetId(providerId)
  return assetId ? resolvedLogoAssets.get(assetId) : undefined
}

/** Synchronous cache lookup for already-loaded logos (direct id or alias). */
export function resolveProviderLogoAsset(
  providerId: string,
  providerName?: string,
): ProviderLogoAsset | undefined {
  const assetId = resolveAssetId(providerId, providerName)
  return assetId ? resolvedLogoAssets.get(assetId) : undefined
}

/** Lazily loads only the single requested provider logo and caches its URL. */
export function loadProviderLogoAsset(
  providerId: string,
  providerName?: string,
): Promise<ProviderLogoAsset | undefined> {
  const assetId = resolveAssetId(providerId, providerName)
  if (!assetId) return Promise.resolve(undefined)
  const cached = resolvedLogoAssets.get(assetId)
  if (cached) return Promise.resolve(cached)
  const existing = inflightLogoLoads.get(assetId)
  if (existing) return existing
  const loader = providerLogoLoaders[assetId]
  const request = loader()
    .then((url) => {
      if (typeof url !== 'string' || url.length === 0) return undefined
      const asset: ProviderLogoAsset = { kind: 'image', url }
      resolvedLogoAssets.set(assetId, asset)
      return asset
    })
    .catch(() => undefined)
    .finally(() => {
      inflightLogoLoads.delete(assetId)
    })
  inflightLogoLoads.set(assetId, request)
  return request
}

export function hasProviderLogo(providerId: string): boolean {
  return resolveAssetId(providerId) !== undefined
}
