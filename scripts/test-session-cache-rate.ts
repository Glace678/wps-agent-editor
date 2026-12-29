/**
 * Unit coverage for SessionCachePill hit-rate aggregation and denominator consistency.
 * Run: npx tsx scripts/test-session-cache-rate.ts
 */
import assert from 'node:assert/strict'
import {
  computeSessionCacheMetrics,
  parseSessionCacheSummary,
  SESSION_CACHE_UNMEASURED_KEY,
  summarizeSessionCacheKey,
} from '../src/lib/agent-session-cache'
import type { AgentCacheUsage, ChatMessage } from '../src/types/agent'

function makeUsage(overrides: Partial<AgentCacheUsage>): AgentCacheUsage {
  return {
    measured: true,
    requests: 1,
    promptTokens: 0,
    cacheReadTokens: 0,
    cacheMissTokens: 0,
    cacheWriteTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    hitRate: 0,
    ...overrides,
  }
}

// 1. Anthropic warm-and-read: read=1000, write=1000, miss=0 -> total=2000, hitRate=50.0%
const warmAndRead = computeSessionCacheMetrics(1000, 1000, 0, 2)
assert.equal(warmAndRead.total, 2000)
assert.equal(warmAndRead.hitRate, 0.5)
assert.equal(warmAndRead.rateText, '50%')
assert.equal(warmAndRead.tooltipRateText, '50.0%')
assert.equal(warmAndRead.isWarmedOnly, false)
assert.equal(warmAndRead.tone, 'high')

// 2. Write-only warming: read=0, write=1000, miss=0 -> total=1000, hitRate=0%, keeps warmed badge
const writeOnly = computeSessionCacheMetrics(0, 1000, 0, 1)
assert.equal(writeOnly.total, 1000)
assert.equal(writeOnly.hitRate, 0)
assert.equal(writeOnly.rateText, '0%')
assert.equal(writeOnly.tooltipRateText, '0.0%')
assert.equal(writeOnly.isWarmedOnly, true)
assert.equal(writeOnly.tone, 'warmed')

// 3. Zero-token input: total=0 -> hitRate=0% (no NaN)
const zeroTokens = computeSessionCacheMetrics(0, 0, 0, 1)
assert.equal(zeroTokens.total, 0)
assert.equal(zeroTokens.hitRate, 0)
assert.equal(Number.isNaN(zeroTokens.hitRate), false)
assert.equal(zeroTokens.rateText, '0%')
assert.equal(zeroTokens.tooltipRateText, '0.0%')
assert.equal(zeroTokens.isWarmedOnly, false)
assert.equal(zeroTokens.tone, 'neutral')

// 4. OpenAI-style reporting with write=0 stays unchanged
const openAiStyle = computeSessionCacheMetrics(750, 0, 250, 1)
assert.equal(openAiStyle.total, 1000)
assert.equal(openAiStyle.hitRate, 0.75)
assert.equal(openAiStyle.tooltipRateText, '75.0%')
assert.equal(openAiStyle.isWarmedOnly, false)
assert.equal(openAiStyle.tone, 'high')

// 5. Partial hit rate (< 50%) uses partial tone
const partialHit = computeSessionCacheMetrics(500, 1000, 500, 2)
assert.equal(partialHit.total, 2000)
assert.equal(partialHit.hitRate, 0.25)
assert.equal(partialHit.tooltipRateText, '25.0%')
assert.equal(partialHit.tone, 'partial')

// 6. End-to-end message list aggregation via summarizeSessionCacheKey + parseSessionCacheSummary
assert.equal(summarizeSessionCacheKey(undefined), '')
assert.equal(summarizeSessionCacheKey([]), '')
assert.equal(parseSessionCacheSummary(''), null)

const messages: ChatMessage[] = [
  { role: 'user', content: 'hello', cacheUsage: makeUsage({ cacheReadTokens: 9999 }) },
  { role: 'assistant', content: 'unmeasured', cacheUsage: makeUsage({ measured: false, cacheReadTokens: 500 }) },
  { role: 'assistant', content: 'turn 1', cacheUsage: makeUsage({ cacheReadTokens: 0, cacheWriteTokens: 1000, cacheMissTokens: 0, requests: 0 }) },
  { role: 'assistant', content: 'turn 2', cacheUsage: makeUsage({ cacheReadTokens: 1000, cacheWriteTokens: 0, cacheMissTokens: 0, requests: 1 }) },
]
const key = summarizeSessionCacheKey(messages)
assert.equal(key, '1000|1000|0|2')
const aggregated = parseSessionCacheSummary(key)
assert.ok(aggregated)
assert.equal(aggregated.read, 1000)
assert.equal(aggregated.write, 1000)
assert.equal(aggregated.miss, 0)
assert.equal(aggregated.total, 2000)
assert.equal(aggregated.requests, 2)
assert.equal(aggregated.hitRate, 0.5)
assert.equal(aggregated.tooltipRateText, '50.0%')
assert.equal(aggregated.isWarmedOnly, false)

// 7. Scoped aggregation isolates turns by active providerId + model and skips untagged legacy turns
const crossProviderMessages: ChatMessage[] = [
  { role: 'user', content: 'start' },
  // Legacy untagged turn (must be skipped whenever a scope is active)
  {
    role: 'assistant',
    content: 'legacy untagged',
    cacheUsage: makeUsage({ cacheReadTokens: 8000, cacheWriteTokens: 0, cacheMissTokens: 2000, requests: 1 }),
  },
  // Anthropic 90% hit turn
  {
    role: 'assistant',
    content: 'anthropic reply',
    providerId: 'anthropic',
    model: 'claude-sonnet-4-6',
    cacheUsage: makeUsage({ cacheReadTokens: 9000, cacheWriteTokens: 0, cacheMissTokens: 1000, requests: 1 }),
  },
  // Same provider, different model turn
  {
    role: 'assistant',
    content: 'anthropic haiku reply',
    providerId: 'anthropic',
    model: 'claude-haiku-4-5',
    cacheUsage: makeUsage({ cacheReadTokens: 2000, cacheWriteTokens: 0, cacheMissTokens: 2000, requests: 1 }),
  },
]

// Active Anthropic Sonnet sees only its 90% turn (9000 / 10000)
const anthropicKey = summarizeSessionCacheKey(crossProviderMessages, {
  providerId: 'anthropic',
  model: 'claude-sonnet-4-6',
})
assert.equal(anthropicKey, '9000|0|1000|1')
assert.equal(parseSessionCacheSummary(anthropicKey)?.rateText, '90%')

// Switching to unmeasured Ollama hides the pill (returns '')
const ollamaKey = summarizeSessionCacheKey(crossProviderMessages, {
  providerId: 'ollama',
  model: 'llama3.2',
})
assert.equal(ollamaKey, '')
assert.equal(parseSessionCacheSummary(ollamaKey), null)

// Switching to OpenAI and recording an uncached turn shows 0% (0|0|5000|1), NOT blended 60% (9000|0|6000|2)
const withOpenAiTurn: ChatMessage[] = [
  ...crossProviderMessages,
  {
    role: 'assistant',
    content: 'openai reply',
    providerId: 'openai',
    model: 'gpt-4o',
    cacheUsage: makeUsage({ cacheReadTokens: 0, cacheWriteTokens: 0, cacheMissTokens: 5000, requests: 1 }),
  },
]
const openAiKey = summarizeSessionCacheKey(withOpenAiTurn, {
  providerId: 'openai',
  model: 'gpt-4o',
})
assert.equal(openAiKey, '0|0|5000|1')
const openAiMetrics = parseSessionCacheSummary(openAiKey)
assert.ok(openAiMetrics)
assert.equal(openAiMetrics.hitRate, 0)
assert.equal(openAiMetrics.rateText, '0%')

// 8. Distinguish empty sessions ('') from unmeasured assistant turns ('unmeasured')
assert.equal(summarizeSessionCacheKey([{ role: 'user', content: 'only user' }]), '')
assert.equal(
  summarizeSessionCacheKey([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'streaming...', streamingRunId: 'run-1' },
  ]),
  '',
)
const unmeasuredOnly: ChatMessage[] = [
  { role: 'user', content: 'hello local' },
  {
    role: 'assistant',
    content: 'local reply',
    providerId: 'ollama',
    model: 'llama3.2',
    cacheUsage: makeUsage({ measured: false, promptTokens: 500, requests: 1 }),
  },
]
assert.equal(summarizeSessionCacheKey(unmeasuredOnly), SESSION_CACHE_UNMEASURED_KEY)
assert.equal(
  summarizeSessionCacheKey(unmeasuredOnly, { providerId: 'ollama', model: 'llama3.2' }),
  SESSION_CACHE_UNMEASURED_KEY,
)
assert.equal(
  summarizeSessionCacheKey(unmeasuredOnly, { providerId: 'google', model: 'gemini-2.5-pro' }),
  '',
)
assert.equal(parseSessionCacheSummary(SESSION_CACHE_UNMEASURED_KEY), null)

// 9. Two-turn Gemini sequence (10,000 uncached + 12,000 with 9,500 cached -> 43.18%)
const geminiTwoTurns: ChatMessage[] = [
  { role: 'user', content: 'turn 1' },
  {
    role: 'assistant',
    content: 'reply 1',
    providerId: 'google',
    model: 'gemini-2.5-pro',
    cacheUsage: makeUsage({
      measured: true,
      promptTokens: 10_000,
      cacheReadTokens: 0,
      cacheMissTokens: 10_000,
      cacheWriteTokens: 0,
      requests: 1,
    }),
  },
  { role: 'user', content: 'turn 2' },
  {
    role: 'assistant',
    content: 'reply 2',
    providerId: 'google',
    model: 'gemini-2.5-pro',
    cacheUsage: makeUsage({
      measured: true,
      promptTokens: 12_000,
      cacheReadTokens: 9_500,
      cacheMissTokens: 2_500,
      cacheWriteTokens: 0,
      requests: 1,
    }),
  },
]
const geminiKey = summarizeSessionCacheKey(geminiTwoTurns, {
  providerId: 'google',
  model: 'gemini-2.5-pro',
})
assert.equal(geminiKey, '9500|0|12500|2')
const geminiMetrics = parseSessionCacheSummary(geminiKey)
assert.ok(geminiMetrics)
assert.equal(geminiMetrics.read, 9_500)
assert.equal(geminiMetrics.miss, 12_500)
assert.equal((geminiMetrics.hitRate * 100).toFixed(2), '43.18')
assert.equal(geminiMetrics.tone, 'partial')

console.log('PASS  session cache hit-rate includes cache write tokens in denominator and scopes by provider/model')
