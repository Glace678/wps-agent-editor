import assert from 'node:assert/strict'
import catalog from '../../src-tauri/resources/provider-catalog.json'
import {
  normalizeProviderSearchQuery,
  searchProviders,
} from '../../src/lib/provider-search'
import type { ProviderDefinition } from '../../src/types/provider'

const BUNDLED_PROVIDER_CATALOG = catalog as ProviderDefinition[]

// Unspaced CJK + Latin queries must insert space boundaries around non-Latin alias replacements.
assert.equal(
  normalizeProviderSearchQuery('智谱glm'),
  'zhipu glm',
  '智谱glm should normalize to "zhipu glm"',
)
assert.equal(
  normalizeProviderSearchQuery('克劳德sonnet'),
  'anthropic sonnet',
  '克劳德sonnet should normalize to "anthropic sonnet"',
)

const zhipuGlmResults = searchProviders(
  BUNDLED_PROVIDER_CATALOG,
  '智谱glm',
  'zh-CN',
  { scope: 'provider-names-and-models' },
)
assert.ok(zhipuGlmResults.length > 0, '智谱glm must return matching providers')
assert.equal(
  zhipuGlmResults[0]?.provider.id,
  'zhipuai',
  '智谱glm must rank zhipuai first in provider-names-and-models scope',
)

const claudeSonnetResults = searchProviders(
  BUNDLED_PROVIDER_CATALOG,
  '克劳德sonnet',
  'zh-CN',
  { scope: 'provider-names-and-models' },
)
assert.ok(claudeSonnetResults.length > 0, '克劳德sonnet must return matching providers')
assert.equal(
  claudeSonnetResults[0]?.provider.id,
  'anthropic',
  '克劳德sonnet must rank anthropic first in provider-names-and-models scope',
)

// Reverse-order mixed query: Latin token followed directly by CJK alias.
assert.equal(
  normalizeProviderSearchQuery('glm智谱'),
  'glm zhipu',
  'glm智谱 should normalize to "glm zhipu"',
)
const glmZhipuResults = searchProviders(
  BUNDLED_PROVIDER_CATALOG,
  'glm智谱',
  'zh-CN',
  { scope: 'provider-names-and-models' },
)
assert.equal(
  glmZhipuResults[0]?.provider.id,
  'zhipuai',
  'glm智谱 must rank zhipuai first in provider-names-and-models scope',
)

// Multi-word / longer CJK alias followed directly by Latin/numeric model token.
assert.equal(
  normalizeProviderSearchQuery('通义千问qwen3'),
  'qwen qwen3',
  '通义千问qwen3 should normalize to "qwen qwen3"',
)
const qwen3Results = searchProviders(
  BUNDLED_PROVIDER_CATALOG,
  '通义千问qwen3',
  'zh-CN',
  { scope: 'provider-names-and-models' },
)
const spacedQwen3Results = searchProviders(
  BUNDLED_PROVIDER_CATALOG,
  'qwen qwen3',
  'zh-CN',
  { scope: 'provider-names-and-models' },
)
assert.ok(qwen3Results.length > 0, '通义千问qwen3 must return matching providers')
assert.deepEqual(
  qwen3Results.map(({ provider }) => provider.id),
  spacedQwen3Results.map(({ provider }) => provider.id),
  '通义千问qwen3 must match the same providers in the same order as "qwen qwen3"',
)
assert.ok(
  qwen3Results.some(({ provider }) => provider.id === 'alibaba'),
  '通义千问qwen3 must include alibaba in provider-names-and-models scope',
)

// Standalone context word should fall back to originalQuery cleanly.
assert.equal(
  normalizeProviderSearchQuery('模型'),
  '模型',
  'standalone context word 模型 should remain searchable via originalQuery fallback',
)

// Latin whole-token boundary protection must remain intact.
assert.equal(
  normalizeProviderSearchQuery('model provider ModelScope'),
  'modelscope',
  'Latin context words must not corrupt ModelScope',
)

console.log('PASS provider-search CJK alias space boundary regression tests')
