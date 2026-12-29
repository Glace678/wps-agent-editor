import type { ChatMessage } from '@/types/agent'

export type SessionCacheTone = 'high' | 'partial' | 'warmed' | 'neutral'

export const SESSION_CACHE_TONE_CLASS: Record<SessionCacheTone, string> = {
  high: 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
  partial: 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-400',
  warmed: 'border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-400',
  neutral: 'border-border/70 bg-muted/50 text-muted-foreground',
}

export const SESSION_CACHE_UNMEASURED_KEY = 'unmeasured'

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
  let hasUnmeasuredAssistant = false
  for (const msg of messages) {
    if (msg.role !== 'assistant' || msg.streamingRunId) continue
    if (hasScope) {
      if (scopeProviderId && msg.providerId !== scopeProviderId) continue
      if (scopeModel && msg.model !== scopeModel) continue
    }
    if (!msg.cacheUsage?.measured) {
      if (msg.cacheUsage?.measured === false) {
        hasUnmeasuredAssistant = true
      }
      continue
    }
    read += msg.cacheUsage.cacheReadTokens
    write += msg.cacheUsage.cacheWriteTokens
    miss += msg.cacheUsage.cacheMissTokens
    requests += Math.max(1, msg.cacheUsage.requests)
  }
  if (requests === 0) {
    return hasUnmeasuredAssistant ? SESSION_CACHE_UNMEASURED_KEY : ''
  }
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
  if (!summaryKey || summaryKey === SESSION_CACHE_UNMEASURED_KEY) return null
  const [read, write, miss, requests] = summaryKey.split('|').map(Number)
  return computeSessionCacheMetrics(read, write, miss, requests)
}
