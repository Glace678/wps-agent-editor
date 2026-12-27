import assert from 'node:assert/strict'
import {
  getAgentReasoningRequestOptions,
  reasoningSelectionKey,
  resolveAgentReasoningProfile,
} from '../../src/lib/agent-reasoning'
import type { ProviderDefinition, ProviderModel, ProviderProtocol } from '../../src/types/provider'

function makeProvider(
  id: string,
  protocol: ProviderProtocol,
  models: ProviderModel[],
  overrides: Partial<Pick<ProviderDefinition, 'name' | 'api'>> = {},
): ProviderDefinition {
  return {
    id,
    name: overrides.name ?? id,
    api: overrides.api ?? 'https://example.test/v1',
    env: [],
    npm: protocol === 'anthropic' ? '@ai-sdk/anthropic' : '@ai-sdk/openai-compatible',
    protocol,
    models,
  }
}

function optionKeys(profile: ReturnType<typeof resolveAgentReasoningProfile>): string[] {
  return profile.selections.map(reasoningSelectionKey)
}

// 1. OpenRouter precedence over vendor dialects (DeepSeek, Qwen, MiniMax, Kimi)
const openRouter = makeProvider(
  'openrouter',
  'openai-compatible',
  [{ id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro' }],
  { name: 'OpenRouter', api: 'https://openrouter.ai/api/v1' },
)
const openRouterDeepSeek = resolveAgentReasoningProfile(openRouter, 'deepseek/deepseek-v4-pro')
assert.equal(openRouterDeepSeek.mode, 'effort')
assert.equal(openRouterDeepSeek.transport, 'openrouter')
assert.deepEqual(optionKeys(openRouterDeepSeek), [
  'auto', 'disabled', 'effort:low', 'effort:high', 'effort:max',
])
assert.deepEqual(
  getAgentReasoningRequestOptions(openRouterDeepSeek, { kind: 'effort', value: 'high' }),
  { modelKwargs: { reasoning: { effort: 'high' } } },
)
assert.deepEqual(
  getAgentReasoningRequestOptions(openRouterDeepSeek, { kind: 'disabled' }),
  { modelKwargs: { reasoning: { enabled: false } } },
)

// OpenRouter detected via provider.api even with a custom provider id/name
const openRouterByApi = makeProvider(
  'custom-gateway',
  'openai-compatible',
  [{ id: 'qwen/qwen3.8-max', name: 'Qwen 3.8 Max' }],
  { name: 'Gateway', api: 'https://openrouter.ai/api/v1' },
)
const openRouterQwen = resolveAgentReasoningProfile(openRouterByApi, 'qwen/qwen3.8-max')
assert.equal(openRouterQwen.transport, 'openrouter')
assert.deepEqual(
  getAgentReasoningRequestOptions(openRouterQwen, { kind: 'effort', value: 'xhigh' }),
  { modelKwargs: { reasoning: { effort: 'xhigh' } } },
)

// Slash prefix that does NOT match `${provider.id}/` must not be stripped
const openRouterCatalogOnlyUnprefixed = makeProvider(
  'openrouter',
  'openai-compatible',
  [{
    id: 'my-vendor-model',
    name: 'My Vendor Model',
    reasoning: true,
    reasoningOptions: [{ type: 'effort', values: ['low', 'high'] }],
  }],
  { name: 'OpenRouter', api: 'https://openrouter.ai/api/v1' },
)
assert.equal(
  resolveAgentReasoningProfile(openRouterCatalogOnlyUnprefixed, 'deepseek/my-vendor-model').mode,
  'unsupported',
)

// 2. Custom provider `${provider.id}/` prefix stripping during catalog lookup
const customProvider = makeProvider('custom-1234', 'openai-compatible', [
  {
    id: 'my-internal-reasoning-model',
    name: 'Internal Reasoning Model',
    reasoning: true,
    reasoningOptions: [{ type: 'effort', values: ['low', 'high'] }],
  },
  {
    id: 'custom-1234/exact-prefixed-model',
    name: 'Exact Prefixed Model',
    reasoning: true,
    reasoningOptions: [{ type: 'toggle' }],
  },
])
const customPrefixed = resolveAgentReasoningProfile(
  customProvider,
  'custom-1234/my-internal-reasoning-model',
)
assert.equal(customPrefixed.mode, 'effort')
assert.equal(customPrefixed.transport, 'openai')
assert.deepEqual(optionKeys(customPrefixed), ['auto', 'effort:low', 'effort:high'])

// Exact match takes precedence before stripped lookup
const customExact = resolveAgentReasoningProfile(
  customProvider,
  'custom-1234/exact-prefixed-model',
)
assert.equal(customExact.mode, 'toggle')
assert.deepEqual(optionKeys(customExact), ['auto', 'enabled', 'disabled'])

// Missing catalog entry falls back to stripped model ID
const customFallback = resolveAgentReasoningProfile(customProvider, 'custom-1234/hy3')
assert.equal(customFallback.mode, 'effort')
assert.deepEqual(optionKeys(customFallback), ['auto', 'effort:none', 'effort:low', 'effort:high'])

// 3. Deduplicate budget:0 when disable is available (gemini-2.5-flash)
const google = makeProvider('google', 'google', [
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
  { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
])
const geminiFlash = resolveAgentReasoningProfile(google, 'gemini-2.5-flash')
assert.equal(geminiFlash.mode, 'budget')
assert.equal(geminiFlash.transport, 'google-budget')
assert.deepEqual(geminiFlash.budget, { min: 0, max: 24_576 })
assert.equal(optionKeys(geminiFlash).includes('disabled'), true)
assert.equal(optionKeys(geminiFlash).includes('budget:0'), false)
assert.deepEqual(optionKeys(geminiFlash), [
  'auto',
  'disabled',
  'budget:1024',
  'budget:2048',
  'budget:4096',
  'budget:8192',
  'budget:16384',
  'budget:24576',
])
assert.deepEqual(
  getAgentReasoningRequestOptions(geminiFlash, { kind: 'disabled' }),
  { googleThinkingConfig: { thinkingBudget: 0 } },
)

// When canDisable is false and min > 0, keep all budget candidates unchanged
const geminiPro = resolveAgentReasoningProfile(google, 'gemini-2.5-pro')
assert.equal(geminiPro.mode, 'budget')
assert.equal(geminiPro.transport, 'google-budget')
assert.deepEqual(geminiPro.budget, { min: 128, max: 32_768 })
assert.deepEqual(optionKeys(geminiPro), [
  'auto',
  'budget:128',
  'budget:1024',
  'budget:2048',
  'budget:4096',
  'budget:8192',
  'budget:16384',
  'budget:32768',
])

// 4. Direct non-OpenRouter providers preserve existing transports and request options
const deepSeek = makeProvider(
  'deepseek',
  'openai-compatible',
  [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }],
  { api: 'https://api.deepseek.com/v1' },
)
const directDeepSeek = resolveAgentReasoningProfile(deepSeek, 'deepseek-v4-pro')
assert.equal(directDeepSeek.transport, 'deepseek')
assert.deepEqual(
  getAgentReasoningRequestOptions(directDeepSeek, { kind: 'effort', value: 'max' }),
  {
    openAIReasoningEffort: 'max',
    modelKwargs: { thinking: { type: 'enabled' } },
  },
)

const alibaba = makeProvider(
  'alibaba',
  'openai-compatible',
  [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }],
  { api: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
)
const directAlibaba = resolveAgentReasoningProfile(alibaba, 'deepseek-v4-pro')
assert.equal(directAlibaba.transport, 'qwen')
assert.deepEqual(
  getAgentReasoningRequestOptions(directAlibaba, { kind: 'effort', value: 'high' }),
  {
    openAIReasoningEffort: 'high',
    modelKwargs: { enable_thinking: true },
  },
)

const openai = makeProvider(
  'openai',
  'openai',
  [{ id: 'gpt-5.6', name: 'GPT-5.6' }],
  { api: 'https://api.openai.com/v1' },
)
const directOpenAI = resolveAgentReasoningProfile(openai, 'gpt-5.6')
assert.equal(directOpenAI.transport, 'openai')
assert.deepEqual(
  getAgentReasoningRequestOptions(directOpenAI, { kind: 'effort', value: 'high' }),
  { openAIReasoningEffort: 'high' },
)

console.log('Agent reasoning precedence, prefix lookup, and budget deduplication tests passed.')
