/**
 * Unit coverage for SessionCachePill hit-rate aggregation and denominator consistency.
 * Run: npx tsx scripts/test-session-cache-rate.ts
 */
import assert from 'node:assert/strict'
import {
  computeSessionCacheMetrics,
  parseSessionCacheSummary,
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

console.log('PASS  session cache hit-rate includes cache write tokens in denominator')
