export type { ProviderProtocol } from './generated/ProviderProtocol'
import type { ProviderProtocol } from './generated/ProviderProtocol'

export type ProviderReasoningEffort =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'

export type ProviderReasoningOption =
  | { type: 'toggle' }
  | { type: 'effort'; values: ProviderReasoningEffort[] }
  | { type: 'budget_tokens'; min?: number; max?: number }

/**
 * UI provider model projection extending `src/types/generated/ProviderModel.ts`
 * with frontend-only `reasoningOptions`.
 */
export interface ProviderModel {
  id: string
  name: string
  family?: string
  reasoning?: boolean
  /** Frontend-only reasoning capability metadata (not present on wire DTO). */
  reasoningOptions?: ProviderReasoningOption[]
}

/**
 * UI provider definition projection over `src/types/generated/ProviderDefinition.ts`.
 * Adds frontend-only `sortName` and uses UI {@link ProviderModel}.
 */
export interface ProviderDefinition {
  id: string
  name: string
  /** Canonical English name used for locale-independent provider ordering (UI-only). */
  sortName?: string
  api: string
  env: string[]
  npm: string
  protocol: ProviderProtocol
  doc?: string
  models: ProviderModel[]
  defaultModel?: string
  defaultApi?: string
  isApiOverridden?: boolean
  isCustom?: boolean
  isLocal?: boolean
}

/**
 * UI custom provider projection over `src/types/generated/CustomProviderConfig.ts`.
 * Preserves legacy renderer `baseURL` property name (mapped to wire `baseUrl` in `src/platform/provider-contract.ts`).
 */
export interface CustomProviderConfig {
  id: string
  name: string
  /** UI-facing camel-acronym alias for wire `baseUrl`. */
  baseURL: string
  defaultModel: string
  /** Models returned by the provider's OpenAI-compatible /models endpoint. */
  models?: ProviderModel[]
  protocol: ProviderProtocol
  createdAt: number
}

export type CustomProviderConnectionTestError =
  | 'invalid-base-url'
  | 'missing-api-key'
  | 'unsupported-protocol'
  | 'unauthorized'
  | 'no-models'
  | 'connection-failed'

export interface CustomProviderConnectionTestResult {
  success: boolean
  models: ProviderModel[]
  error?: CustomProviderConnectionTestError
}

export type { AuthType } from './generated/AuthType'
import type { AuthType } from './generated/AuthType'

export interface AuthStatus {
  configured: boolean
  type: AuthType
}
