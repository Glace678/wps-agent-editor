import { isSamePath } from '@/lib/path'
import type { DocumentExternalChangePayload } from '@/types/desktop-api'

export interface ExternalChangeNotice {
  path: string
  sourceWindow: string
  source: string
  action?: string
  receivedAt: number
}

export type ExternalChangeBannerMode = 'clean' | 'dirty'

export function matchExternalChangeTab<T extends { id: string; path: string }>(
  tabs: readonly T[],
  payload: DocumentExternalChangePayload,
): T | null {
  for (const tab of tabs) {
    if (isSamePath(tab.path, payload.path)) {
      return tab
    }
  }
  return null
}

export function recordExternalChangeNotice(
  current: ReadonlyMap<string, ExternalChangeNotice>,
  tabId: string,
  payload: DocumentExternalChangePayload,
  now = Date.now(),
): Map<string, ExternalChangeNotice> {
  const next = new Map(current)
  next.set(tabId, {
    path: payload.path,
    sourceWindow: payload.sourceWindow,
    source: payload.source,
    action: payload.action,
    receivedAt: now,
  })
  return next
}

export function clearExternalChangeNotice(
  current: ReadonlyMap<string, ExternalChangeNotice>,
  tabId: string,
): Map<string, ExternalChangeNotice> {
  if (!current.has(tabId)) {
    return new Map(current)
  }
  const next = new Map(current)
  next.delete(tabId)
  return next
}

export function getExternalChangeBannerMode(
  tab: { id: string; dirty: boolean } | null | undefined,
  notices: ReadonlyMap<string, ExternalChangeNotice>,
): ExternalChangeBannerMode | null {
  if (!tab || !notices.has(tab.id)) {
    return null
  }
  return tab.dirty ? 'dirty' : 'clean'
}
