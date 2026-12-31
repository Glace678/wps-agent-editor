export type ProviderLogoContrastTone = 'light-surface' | 'dark-surface' | 'neutral-surface'

export type ProviderLogoAsset = {
  kind: 'image'
  url: string
  contrastTone?: ProviderLogoContrastTone
}

import { baseName } from '@/lib/path'

// Logos with low contrast against theme card/popover surfaces receive an adaptive
// backing plate in ProviderLogo.tsx without modifying the original brand assets.
const LIGHT_SURFACE_LOGO_IDS: ReadonlyArray<string> = [
  'openai',
  'github-copilot',
  'vercel',
  'v0',
  'zenmux',
  'ambient',
  'berget',
  'sarvam',
  'stackit',
  'lynkr',
  'moark',
  'jiekou',
  'thinkingmachines',
  'inception',
  'novita-ai',
  'routing-run',
  'tinfoil',
  'aiand',
]

// llmtr.svg embeds `@media (prefers-color-scheme: dark)` that flips its ring
// from #0F172A to #F8FAFC; a neutral mid-slate plate in dark mode guarantees
// >= 3.0:1 contrast under both light and dark OS color schemes.
const NEUTRAL_SURFACE_LOGO_IDS: ReadonlyArray<string> = [
  'llmtr',
]

const DARK_SURFACE_LOGO_IDS: ReadonlyArray<string> = [
  'llmgateway',
]

export const PROVIDER_LOGO_CONTRAST_TONES: Readonly<Record<string, ProviderLogoContrastTone>> = (() => {
  const map: Record<string, ProviderLogoContrastTone> = Object.create(null)
  for (const id of LIGHT_SURFACE_LOGO_IDS) {
    map[id] = 'light-surface'
  }
  for (const id of NEUTRAL_SURFACE_LOGO_IDS) {
    map[id] = 'neutral-surface'
  }
  for (const id of DARK_SURFACE_LOGO_IDS) {
    map[id] = 'dark-surface'
  }
  return Object.freeze(map)
})()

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

export const BUILTIN_PROVIDER_LOGO_IDS = Object.freeze(Object.keys(providerLogoLoaders).sort())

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
  if (typeof providerId === 'string' && providerId.length > 0
    && Object.prototype.hasOwnProperty.call(providerLogoLoaders, providerId)) {
    return providerId
  }
  if (!providerName) return undefined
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

export function getProviderLogoContrastTone(
  providerId: string,
  providerName?: string,
): ProviderLogoContrastTone | undefined {
  const assetId = resolveAssetId(providerId, providerName)
  return assetId ? PROVIDER_LOGO_CONTRAST_TONES[assetId] : undefined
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
  const contrastTone = PROVIDER_LOGO_CONTRAST_TONES[assetId]
  const request = loader()
    .then((url) => {
      if (typeof url !== 'string' || url.length === 0) return undefined
      const asset: ProviderLogoAsset = contrastTone
        ? { kind: 'image', url, contrastTone }
        : { kind: 'image', url }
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
