import type { ChatMessage } from '@/types/agent'

export type SessionCacheTone = 'high' | 'partial' | 'warmed' | 'neutral'

export interface SessionCacheMetrics {
  read: number
  write: number
  miss: number
  requests: number
  total: number
  hitRate: number
  rateText: string
  tooltipRateText: string
  isWarmedOnly: boolean
  tone: SessionCacheTone
}

export interface SessionCacheScope {
  providerId?: string
  model?: string
}

export function summarizeSessionCacheKey(
  messages: readonly ChatMessage[] | undefined,
  scope?: SessionCacheScope,
): string {
  if (!messages || messages.length === 0) return ''
  const scopeProviderId = scope?.providerId
  const scopeModel = scope?.model
  const hasScope = Boolean(scopeProviderId || scopeModel)
  let read = 0
  let write = 0
  let miss = 0
  let requests = 0
  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.cacheUsage?.measured) continue
    if (hasScope) {
      if (scopeProviderId && msg.providerId !== scopeProviderId) continue
      if (scopeModel && msg.model !== scopeModel) continue
    }
    read += msg.cacheUsage.cacheReadTokens
    write += msg.cacheUsage.cacheWriteTokens
    miss += msg.cacheUsage.cacheMissTokens
    requests += Math.max(1, msg.cacheUsage.requests)
  }
  if (requests === 0) return ''
  return `${read}|${write}|${miss}|${requests}`
}

export function computeSessionCacheMetrics(
  read: number,
  write: number,
  miss: number,
  requests: number,
): SessionCacheMetrics {
  const total = read + write + miss
  const hitRate = total > 0 ? read / total : 0
  const isWarmedOnly = hitRate === 0 && write > 0
  const tone: SessionCacheTone = hitRate >= 0.5
    ? 'high'
    : hitRate > 0
      ? 'partial'
      : write > 0
        ? 'warmed'
        : 'neutral'
  return {
    read,
    write,
    miss,
    requests,
    total,
    hitRate,
    rateText: `${(hitRate * 100).toFixed(0)}%`,
    tooltipRateText: `${(hitRate * 100).toFixed(1)}%`,
    isWarmedOnly,
    tone,
  }
}

export function parseSessionCacheSummary(summaryKey: string): SessionCacheMetrics | null {
  if (!summaryKey) return null
  const [read, write, miss, requests] = summaryKey.split('|').map(Number)
  return computeSessionCacheMetrics(read, write, miss, requests)
}
