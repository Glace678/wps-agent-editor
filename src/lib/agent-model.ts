import type { AgentConfig } from '@/types/agent'
import type { ProviderDefinition } from '@/types/provider'

const CUSTOM_PROVIDER_PREFIX =
  /^custom-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//i

/** Custom providers sometimes prefix model ids with `custom-<uuid>/`. */
export function stripCustomPrefix(model: string): string {
  return model.trim().replace(CUSTOM_PROVIDER_PREFIX, '')
}

const MODEL_TOKEN_NAMES: Record<string, string> = {
  api: 'API',
  coder: 'Coder',
  code: 'Code',
  gemini: 'Gemini',
  glm: 'GLM',
  gpt: 'GPT',
  kimi: 'Kimi',
  llama: 'Llama',
  minimax: 'MiniMax',
  mimo: 'MiMo',
  qwen: 'Qwen',
}

function humanizeModelToken(token: string): string {
  const knownName = MODEL_TOKEN_NAMES[token.toLowerCase()]
  if (knownName) return knownName
  if (/^\d+o$/i.test(token)) return token.toLowerCase()
  if (/\d/.test(token)) return token.replace(/[a-z]/gi, (letter) => letter.toUpperCase())
  return token.charAt(0).toUpperCase() + token.slice(1)
}

/** Fallback prettifier for model ids missing from the provider catalog: uses the last path segment. */
export function humanizeModelId(modelId: string): string {
  const leaf = modelId.trim().split('/').filter(Boolean).at(-1) ?? ''
  return leaf
    .replace(/[_-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map(humanizeModelToken)
    .join(' ')
}

type ProviderModels = Pick<ProviderDefinition, 'id' | 'models'>

/** Catalog name when it adds information beyond the id itself. */
function readableCatalogName(model: { id: string; name: string }): string {
  const name = model.name?.trim() ?? ''
  return name && name.toLowerCase() !== model.id.trim().toLowerCase() ? name : ''
}

function stripProviderPrefix(modelId: string, providerId: string | undefined): string {
  const normalizedProvider = providerId?.trim()
  if (!normalizedProvider) {
    return modelId
  }
  const prefix = `${normalizedProvider}/`
  if (modelId.startsWith(prefix) && modelId.length > prefix.length) {
    return modelId.slice(prefix.length)
  }
  return modelId
}

/**
 * Resolves the human-friendly model name. Order: exact provider catalog hit,
 * then a cross-provider hit only when every provider agrees on the name,
 * then a humanized id. Returns '' for an empty model so callers keep their
 * own "default" wording.
 */
export function modelDisplayName(
  providerId: string | undefined,
  modelId: string | undefined,
  providers: ProviderModels[],
): string {
  const raw = modelId?.trim()
  if (!raw) {
    return ''
  }
  const withoutPrefix = stripCustomPrefix(raw)
  const withoutProviderPrefix = stripProviderPrefix(withoutPrefix, providerId)
  const candidates = new Set<string>([raw])
  if (withoutPrefix) {
    candidates.add(withoutPrefix)
  }
  if (withoutProviderPrefix) {
    candidates.add(withoutProviderPrefix)
  }

  const matches = (id: string, catalogProviderId: string | undefined): boolean => {
    const trimmedId = id.trim()
    if (!trimmedId) {
      return false
    }
    if (candidates.has(trimmedId)) {
      return true
    }
    const idWithoutCustom = stripCustomPrefix(trimmedId)
    if (idWithoutCustom && candidates.has(idWithoutCustom)) {
      return true
    }
    const idWithoutProvider = stripProviderPrefix(idWithoutCustom || trimmedId, catalogProviderId)
    return Boolean(idWithoutProvider) && candidates.has(idWithoutProvider)
  }

  const provider = providers.find((item) => item.id === providerId)
  const exact = provider?.models?.find((model) => matches(model.id, provider.id))
  const exactName = exact ? readableCatalogName(exact) : ''
  if (exactName) {
    return exactName
  }

  const crossNames = new Set<string>()
  for (const item of providers) {
    for (const model of item.models ?? []) {
      if (matches(model.id, item.id)) {
        const name = readableCatalogName(model)
        if (name) {
          crossNames.add(name)
        }
      }
    }
  }
  if (!exact && crossNames.size === 1) {
    return [...crossNames][0]
  }

  return humanizeModelId(withoutPrefix) || withoutPrefix
}

/** Minimal identity carried by collaboration transcript rows. */
export interface AgentIdentity {
  agentId?: string
  agentName?: string
  providerId?: string
  model?: string
  color?: string
}

interface IdentityRef {
  agentId?: string
  agentName?: string
  providerId?: string
  model?: string
}

/**
 * Merges runtime event fields with the saved Agent config so the UI always
 * has logo/model/color even on events that only carry agent id + name.
 * Recorded event provider/model take precedence over saved config so editing
 * an agent does not retroactively overwrite historical attribution.
 * When only one of providerId/model is recorded on an event, the missing field
 * only falls back to saved config if the recorded field still matches config.
 */
export function resolveAgentIdentity(ref: IdentityRef, agents: AgentConfig[]): AgentIdentity {
  const configured = ref.agentId ? agents.find((agent) => agent.id === ref.agentId) : undefined
  const recordedProvider = ref.providerId?.trim() || undefined
  const recordedModel = ref.model?.trim() || undefined
  const configuredProvider = configured?.providerId?.trim() || undefined
  const configuredModel = configured?.model?.trim() || undefined

  const canFallbackProvider = !recordedModel || recordedModel === configuredModel
  const canFallbackModel = !recordedProvider || recordedProvider === configuredProvider

  return {
    agentId: ref.agentId,
    agentName: configured?.name ?? ref.agentName,
    providerId: recordedProvider ?? (canFallbackProvider ? configuredProvider : undefined),
    model: recordedModel ?? (canFallbackModel ? configuredModel : undefined),
    color: configured?.color,
  }
}
