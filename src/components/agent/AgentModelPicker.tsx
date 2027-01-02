import { desktopApi } from '@/platform'
import { onProviderCatalogMutated } from '@/platform/desktop'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useLayoutEffect,
  type KeyboardEvent as ReactKeyboardEvent,
  type UIEvent,
} from 'react'
import { createPortal } from 'react-dom'
import {
  Check,
  ChevronDown,
  Loader2,
  Plus,
  Search,
  SlidersHorizontal,
} from 'lucide-react'
import { ProviderLogo } from '@/components/agent/ProviderLogo'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  computePopoverPosition,
  isTriggerVisibleInViewport,
  type PopoverPosition,
} from '@/hooks/use-popover'
import { modelDisplayName, stripCustomPrefix } from '@/lib/agent-model'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { isImeComposing } from '@/lib/ime'
import { loadProviderCatalog } from '@/lib/provider-catalog-cache'
import { useTranslation } from '@/lib/i18n/runtime'
import type { AuthStatus, ProviderDefinition, ProviderModel } from '@/types/provider'

type ProviderSearchModule = typeof import('@/lib/provider-search')

let cachedProviderSearchModule: ProviderSearchModule | null = null
let providerSearchModulePromise: Promise<ProviderSearchModule> | null = null
let providerSearchLoader: () => Promise<ProviderSearchModule> = () => import('@/lib/provider-search')

function loadProviderSearchModule(): Promise<ProviderSearchModule> {
  if (cachedProviderSearchModule) {
    return Promise.resolve(cachedProviderSearchModule)
  }
  if (!providerSearchModulePromise) {
    providerSearchModulePromise = providerSearchLoader()
      .then((mod) => {
        cachedProviderSearchModule = mod
        return mod
      })
      .catch((error: unknown) => {
        providerSearchModulePromise = null
        throw error
      })
  }
  return providerSearchModulePromise
}

export function __setProviderSearchLoaderForTests(
  loader: (() => Promise<ProviderSearchModule>) | null,
): void {
  providerSearchLoader = loader ?? (() => import('@/lib/provider-search'))
  cachedProviderSearchModule = null
  providerSearchModulePromise = null
}

export const HEADER_ROW_HEIGHT_PX = 28
export const OPTION_ROW_HEIGHT_PX = 28
export const OVERSCAN_ROWS = 6
export const DEFAULT_LISTBOX_VIEWPORT_HEIGHT_PX = 320
const POPUP_MIN_WIDTH_PX = 280
const POPUP_MAX_HEIGHT_PX = 400
const POPUP_GAP_PX = 8
export const OLLAMA_DETECT_CACHE_TTL_MS = 30_000
export const OLLAMA_DETECT_NEGATIVE_CACHE_TTL_MS = 2_000
export const OLLAMA_DETECT_CACHE_MAX_ENTRIES = 32

export interface OllamaDetectResult {
  available: boolean
  models: string[]
}

interface OllamaDetectCacheEntry {
  value: OllamaDetectResult
  expiresAt: number
  lastAccessedAt: number
}

const ollamaDetectCache = new Map<string, OllamaDetectCacheEntry>()
const ollamaDetectInFlight = new Map<string, Promise<OllamaDetectResult>>()
let ollamaDetectGeneration = 0

function getOllamaCacheKey(api: string | undefined): string {
  return api ?? ''
}

function setCachedOllamaDetection(key: string, value: OllamaDetectResult, now: number): void {
  const ttlMs = value.available
    ? OLLAMA_DETECT_CACHE_TTL_MS
    : OLLAMA_DETECT_NEGATIVE_CACHE_TTL_MS
  ollamaDetectCache.delete(key)
  ollamaDetectCache.set(key, {
    value,
    expiresAt: now + ttlMs,
    lastAccessedAt: now,
  })
  while (ollamaDetectCache.size > OLLAMA_DETECT_CACHE_MAX_ENTRIES) {
    const oldestKey = ollamaDetectCache.keys().next().value
    if (oldestKey === undefined) break
    ollamaDetectCache.delete(oldestKey)
  }
}

export function getOllamaDetectCacheSize(): number {
  return ollamaDetectCache.size
}

export function getCachedOllamaDetection(api: string | undefined): OllamaDetectResult | null {
  const key = getOllamaCacheKey(api)
  const entry = ollamaDetectCache.get(key)
  if (!entry) return null
  const now = Date.now()
  if (entry.expiresAt <= now) {
    ollamaDetectCache.delete(key)
    return null
  }
  entry.lastAccessedAt = now
  ollamaDetectCache.delete(key)
  ollamaDetectCache.set(key, entry)
  return entry.value
}

export function detectOllamaWithCache(
  api: string | undefined,
  probe: () => Promise<OllamaDetectResult>,
): Promise<OllamaDetectResult> {
  const cached = getCachedOllamaDetection(api)
  if (cached) return Promise.resolve(cached)

  const key = getOllamaCacheKey(api)
  const existing = ollamaDetectInFlight.get(key)
  if (existing) return existing

  const generation = ollamaDetectGeneration
  const promise = probe()
    .then((result) => {
      const normalized: OllamaDetectResult = {
        available: Boolean(result?.available),
        models: Array.isArray(result?.models) ? result.models : [],
      }
      if (generation === ollamaDetectGeneration) {
        setCachedOllamaDetection(key, normalized, Date.now())
      }
      return normalized
    })
    .finally(() => {
      if (ollamaDetectInFlight.get(key) === promise) {
        ollamaDetectInFlight.delete(key)
      }
    })

  ollamaDetectInFlight.set(key, promise)
  return promise
}

export function evictIdleOllamaDetectCache(
  maxAgeMs: number,
  now: number = Date.now(),
): number {
  let evicted = 0
  for (const [key, entry] of [...ollamaDetectCache.entries()]) {
    if (entry.expiresAt <= now || now - entry.lastAccessedAt >= maxAgeMs) {
      ollamaDetectCache.delete(key)
      evicted += 1
    }
  }
  return evicted
}

export function invalidateOllamaDetectCache(): void {
  ollamaDetectGeneration += 1
  ollamaDetectCache.clear()
  ollamaDetectInFlight.clear()
}

onProviderCatalogMutated(invalidateOllamaDetectCache)

registerCacheEvictionParticipant({
  id: 'ollamaDetectCache',
  evictIdle: evictIdleOllamaDetectCache,
  clear: invalidateOllamaDetectCache,
})

export interface ModelPickerGroup {
  provider: ProviderDefinition
  models: readonly ProviderModel[]
}

export interface VirtualHeaderRow {
  kind: 'header'
  key: string
  provider: ProviderDefinition
  top: number
  height: number
}

export interface VirtualOptionRow {
  kind: 'option'
  key: string
  provider: ProviderDefinition
  model: ProviderModel
  optionIndex: number
  top: number
  height: number
}

export type VirtualModelRow = VirtualHeaderRow | VirtualOptionRow

export interface FlattenedModelList {
  rows: VirtualModelRow[]
  optionRows: VirtualOptionRow[]
  totalHeight: number
}

export function flattenModelGroups(groups: readonly ModelPickerGroup[]): FlattenedModelList {
  const rows: VirtualModelRow[] = []
  const optionRows: VirtualOptionRow[] = []
  let offset = 0
  for (const group of groups) {
    if (group.models.length === 0) continue
    rows.push({ kind: 'header', key: `header:${group.provider.id}`, provider: group.provider, top: offset, height: HEADER_ROW_HEIGHT_PX })
    offset += HEADER_ROW_HEIGHT_PX
    for (const item of group.models) {
      const optionRow: VirtualOptionRow = {
        kind: 'option',
        key: `option:${group.provider.id}:${item.id}`,
        provider: group.provider,
        model: item,
        optionIndex: optionRows.length,
        top: offset,
        height: OPTION_ROW_HEIGHT_PX,
      }
      rows.push(optionRow)
      optionRows.push(optionRow)
      offset += OPTION_ROW_HEIGHT_PX
    }
  }
  return { rows, optionRows, totalHeight: offset }
}

export interface VirtualRange {
  startIndex: number
  endIndex: number
  topSpacerHeight: number
  bottomSpacerHeight: number
}

function findFirstVisibleRowIndex(rows: readonly VirtualModelRow[], scrollTop: number): number {
  let low = 0
  let high = rows.length - 1
  let result = rows.length
  while (low <= high) {
    const mid = (low + high) >> 1
    const row = rows[mid]
    if (row.top + row.height > scrollTop) {
      result = mid
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  return result
}

export function computeVirtualRange(
  rows: readonly VirtualModelRow[],
  totalHeight: number,
  scrollTop: number,
  viewportHeight: number,
  overscan = OVERSCAN_ROWS,
): VirtualRange {
  if (rows.length === 0) return { startIndex: 0, endIndex: 0, topSpacerHeight: 0, bottomSpacerHeight: 0 }
  const safeViewportHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_LISTBOX_VIEWPORT_HEIGHT_PX
  const clampedScrollTop = Math.max(0, Math.min(scrollTop, Math.max(0, totalHeight - safeViewportHeight)))
  const firstVisible = findFirstVisibleRowIndex(rows, clampedScrollTop)
  const startIndex = Math.max(0, Math.min(rows.length - 1, firstVisible) - overscan)
  const viewportBottom = clampedScrollTop + safeViewportHeight
  let lastVisible = firstVisible
  while (lastVisible < rows.length && rows[lastVisible].top < viewportBottom) lastVisible += 1
  const endIndex = Math.min(rows.length, lastVisible + overscan)
  const topSpacerHeight = rows[startIndex].top
  const lastRendered = rows[endIndex - 1]
  return { startIndex, endIndex, topSpacerHeight, bottomSpacerHeight: Math.max(0, totalHeight - (lastRendered.top + lastRendered.height)) }
}

interface AgentModelPickerProps {
  providerId: string
  model: string
  disabled: boolean
  onSelect: (providerId: string, model: string) => Promise<void>
  onConfigureProviders: () => void
  onEditAgent: () => void
}

export function AgentModelPicker({
  providerId,
  model,
  disabled,
  onSelect,
  onConfigureProviders,
  onEditAgent,
}: AgentModelPickerProps) {
  const { language, t } = useTranslation()
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listboxRef = useRef<HTMLDivElement>(null)
  const optionButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const activeOptionIndexRef = useRef<number>(-1)
  const pendingFocusOptionIndexRef = useRef<number | null>(null)
  const openFocusFrameRef = useRef<number | null>(null)
  const restoreFocusFrameRef = useRef<number | null>(null)
  const scrollFrameRef = useRef<number | null>(null)
  const repositionFrameRef = useRef<number | null>(null)
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<PopoverPosition | null>(null)
  const [query, setQuery] = useState('')
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_LISTBOX_VIEWPORT_HEIGHT_PX)
  const [providers, setProviders] = useState<ProviderDefinition[]>([])
  const [loading, setLoading] = useState(false)
  const [providerSearchModule, setProviderSearchModule] = useState<ProviderSearchModule | null>(
    () => cachedProviderSearchModule,
  )
  const [searchModuleFailed, setSearchModuleFailed] = useState(false)
  const [savingModel, setSavingModel] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const cancelFrame = useCallback((frameRef: { current: number | null }) => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [])

  const closePicker = useCallback((restoreFocus = false) => {
    cancelFrame(openFocusFrameRef)
    cancelFrame(scrollFrameRef)
    cancelFrame(repositionFrameRef)
    cancelFrame(restoreFocusFrameRef)
    pendingFocusOptionIndexRef.current = null
    activeOptionIndexRef.current = -1
    setOpen(false)
    setPosition(null)
    if (restoreFocus) {
      restoreFocusFrameRef.current = requestAnimationFrame(() => {
        restoreFocusFrameRef.current = null
        triggerRef.current?.focus({ preventScroll: true })
      })
    }
  }, [cancelFrame])

  useEffect(() => () => {
    cancelFrame(openFocusFrameRef)
    cancelFrame(restoreFocusFrameRef)
    cancelFrame(scrollFrameRef)
    cancelFrame(repositionFrameRef)
  }, [cancelFrame])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError(null)

    void Promise.all([
      loadProviderCatalog(),
      desktopApi.providers.auth.getAll().catch(() => ({} as Record<string, AuthStatus>)),
    ]).then(([list, authStatus]) => {
      if (cancelled) return
      const configured = list.filter(
        (provider) => provider.isLocal === true
          || (authStatus[provider.id]?.configured === true
            && authStatus[provider.id]?.type === 'api'),
      )

      const ollama = configured.find(
        (provider) => provider.id === 'ollama' && provider.models.length === 0,
      )
      const cachedOllama = ollama ? getCachedOllamaDetection(ollama.api) : null
      const initialProviders = cachedOllama?.available
        ? configured.map((provider) => (
            provider.id === 'ollama'
              ? { ...provider, models: cachedOllama.models.map((id) => ({ id, name: id })) }
              : provider
          ))
        : configured

      setProviders(initialProviders)
      setLoading(false)

      if (ollama && !cachedOllama) {
        void detectOllamaWithCache(ollama.api, async () => {
          try {
            return await desktopApi.providers.detectOllama(ollama.api)
          } catch {
            // Keep the configured provider visible even if local discovery is unavailable.
            return { available: false, models: [] }
          }
        }).then((detected) => {
          if (!cancelled && detected.available) {
            setProviders((current) => current.map((provider) => (
              provider.id === 'ollama' && provider.api === ollama.api
                ? { ...provider, models: detected.models.map((id) => ({ id, name: id })) }
                : provider
            )))
          }
        })
      }
    }).catch(() => {
      if (!cancelled) setProviders([])
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })

  return () => { cancelled = true }
  }, [open])

  useEffect(() => {
    if (!open || providerSearchModule !== null) {
      return
    }
    let cancelled = false
    setSearchModuleFailed(false)
    void loadProviderSearchModule()
      .then((mod) => {
        if (!cancelled) {
          setProviderSearchModule(mod)
        }
      })
      .catch((loadError: unknown) => {
        console.error('[AgentModelPicker] Failed to load provider search module:', loadError)
        if (!cancelled) {
          setSearchModuleFailed(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [open, providerSearchModule])

  const normalizedModel = stripCustomPrefix(model)

  const searchableProviders = useMemo(() => {
    if (!open) return []
    return providers.map((provider) => {
      if (
        provider.id !== providerId
        || !normalizedModel
        || provider.models.some((item) => stripCustomPrefix(item.id) === normalizedModel)
      ) {
        return provider
      }
      const fallbackName = modelDisplayName(provider.id, normalizedModel, providers) || normalizedModel
      return { ...provider, models: [{ id: normalizedModel, name: fallbackName }, ...provider.models] }
    })
  }, [normalizedModel, open, providerId, providers])

  const providerSearchIndex = useMemo(
    () => (open && providerSearchModule && searchableProviders.length > 0
      ? providerSearchModule.createProviderSearchIndex(searchableProviders, language)
      : null),
    [language, open, providerSearchModule, searchableProviders],
  )

  const groups = useMemo<ModelPickerGroup[]>(() => {
    if (!open) {
      return []
    }
    if (providerSearchModule && providerSearchIndex) {
      return providerSearchModule.searchProviderIndex(providerSearchIndex, query, { scope: 'provider-names-and-models' })
        .map((result) => ({
          provider: result.provider,
          models: result.matchedModels.length > 0
            ? result.matchedModels
            : result.provider.models,
        }))
        .filter((group) => group.models.length > 0)
    }
    if (!searchModuleFailed) {
      return []
    }
    const normalizedQuery = query.trim().toLowerCase()
    if (!normalizedQuery) {
      return searchableProviders
        .filter((provider) => provider.models.length > 0)
        .map((provider) => ({ provider, models: provider.models }))
    }
    return searchableProviders
      .map((provider) => {
        const providerMatches = provider.name.toLowerCase().includes(normalizedQuery)
          || provider.id.toLowerCase().includes(normalizedQuery)
        const matchedModels = providerMatches
          ? provider.models
          : provider.models.filter((item) => (
            item.name.toLowerCase().includes(normalizedQuery)
            || item.id.toLowerCase().includes(normalizedQuery)
          ))
        return { provider, models: matchedModels }
      })
      .filter((group) => group.models.length > 0)
  }, [open, providerSearchIndex, providerSearchModule, query, searchModuleFailed, searchableProviders])

  const searchModuleLoading = open
    && searchableProviders.length > 0
    && providerSearchModule === null
    && !searchModuleFailed

  const { rows, optionRows, totalHeight } = useMemo(
    () => flattenModelGroups(groups),
    [groups],
  )
  const virtualRange = useMemo(
    () => computeVirtualRange(rows, totalHeight, scrollTop, viewportHeight),
    [rows, totalHeight, scrollTop, viewportHeight],
  )
  const visibleRows = useMemo(
    () => rows.slice(virtualRange.startIndex, virtualRange.endIndex),
    [rows, virtualRange.startIndex, virtualRange.endIndex],
  )

  const updatePopupPosition = useCallback((closeIfHidden = false) => {
    const trigger = triggerRef.current
    if (!trigger || typeof window === 'undefined') return
    const triggerRect = trigger.getBoundingClientRect()
    const viewportW = window.innerWidth || 1280
    const viewportH = window.innerHeight || 800
    if (
      closeIfHidden
      && (triggerRect.width > 0 || triggerRect.height > 0)
      && !isTriggerVisibleInViewport(triggerRect, viewportW, viewportH)
    ) {
      closePicker(false)
      return
    }
    const maxPopupHeight = Math.min(POPUP_MAX_HEIGHT_PX, Math.floor(viewportH * 0.7))
    const popupEl = popupRef.current
    const measuredPopupHeight = popupEl ? popupEl.getBoundingClientRect().height : 0
    const listboxEl = listboxRef.current
    const innerOverflow = listboxEl ? Math.max(0, listboxEl.scrollHeight - listboxEl.clientHeight) : 0
    const desiredHeight = measuredPopupHeight > 0
      ? Math.min(maxPopupHeight, Math.max(measuredPopupHeight, popupEl?.scrollHeight ?? 0, measuredPopupHeight + innerOverflow))
      : Math.min(maxPopupHeight, Math.max(120, totalHeight + 64))
    const next = computePopoverPosition({
      triggerRect,
      popoverHeight: desiredHeight,
      viewportWidth: viewportW,
      viewportHeight: viewportH,
      minWidth: POPUP_MIN_WIDTH_PX,
      matchTriggerWidth: true,
      gap: POPUP_GAP_PX,
    })
    setPosition((prev) => (
      prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.maxHeight === next.maxHeight
        ? prev
        : next
    ))
    if (listboxEl && listboxEl.clientHeight > 0) {
      const nextViewportHeight = listboxEl.clientHeight
      setViewportHeight((prev) => (prev === nextViewportHeight ? prev : nextViewportHeight))
    }
  }, [closePicker, totalHeight])

  const scheduleReposition = useCallback((closeIfHidden = false) => {
    if (repositionFrameRef.current !== null) return
    repositionFrameRef.current = requestAnimationFrame(() => {
      repositionFrameRef.current = null
      updatePopupPosition(closeIfHidden)
    })
  }, [updatePopupPosition])

  useLayoutEffect(() => {
    if (!open) return
    updatePopupPosition(false)
  }, [open, updatePopupPosition, loading, searchModuleLoading, rows.length, error])

  useEffect(() => {
    if (!open) return
    cancelFrame(restoreFocusFrameRef)
    openFocusFrameRef.current = requestAnimationFrame(() => {
      openFocusFrameRef.current = null
      searchRef.current?.focus()
    })
    return () => {
      cancelFrame(openFocusFrameRef)
    }
  }, [cancelFrame, open])

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (!rootRef.current?.contains(target) && !popupRef.current?.contains(target)) {
        closePicker(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        closePicker(true)
      }
    }
    const handleExternalScroll = (event: Event) => {
      if (typeof Node !== 'undefined' && event.target instanceof Node && popupRef.current?.contains(event.target)) {
        return
      }
      scheduleReposition(true)
    }
    const handleResize = () => scheduleReposition(true)
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', handleResize)
      window.addEventListener('scroll', handleExternalScroll, true)
    }
    return () => {
      cancelFrame(scrollFrameRef)
      cancelFrame(repositionFrameRef)
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', handleResize)
        window.removeEventListener('scroll', handleExternalScroll, true)
      }
    }
  }, [cancelFrame, closePicker, open, scheduleReposition])

  useEffect(() => {
    activeOptionIndexRef.current = -1
    pendingFocusOptionIndexRef.current = null
    setScrollTop(0)
    if (listboxRef.current) listboxRef.current.scrollTop = 0
  }, [open, query])

  useLayoutEffect(() => {
    const pendingIndex = pendingFocusOptionIndexRef.current
    if (!open || pendingIndex === null) return
    const targetButton = optionButtonRefs.current.get(pendingIndex)
    if (targetButton && !targetButton.disabled) {
      pendingFocusOptionIndexRef.current = null
      targetButton.focus({ preventScroll: true })
    } else if (!loading && !searchModuleLoading && optionRows.length === 0) {
      pendingFocusOptionIndexRef.current = null
    }
  }, [open, visibleRows, scrollTop, loading, searchModuleLoading, optionRows.length])

  const selectedProvider = useMemo(
    () => providers.find((provider) => provider.id === providerId),
    [providerId, providers],
  )
  const selectedModel = useMemo(
    () => (normalizedModel
      ? selectedProvider?.models.find((item) => stripCustomPrefix(item.id) === normalizedModel)
      : undefined),
    [normalizedModel, selectedProvider],
  )
  const selectedModelName = selectedModel?.name ? stripCustomPrefix(selectedModel.name) : ''
  const modelLabel = selectedModelName
    || modelDisplayName(providerId, model, searchableProviders)
    || t('providerSettings.defaultModel')

  const focusOption = useCallback((index: number) => {
    if (savingModel) return
    if (optionRows.length === 0) {
      if (loading || searchModuleLoading) {
        cancelFrame(openFocusFrameRef)
        pendingFocusOptionIndexRef.current = Math.max(0, index)
      }
      return
    }
    cancelFrame(openFocusFrameRef)
    const wrappedIndex = ((index % optionRows.length) + optionRows.length) % optionRows.length
    const targetRow = optionRows[wrappedIndex]
    activeOptionIndexRef.current = wrappedIndex
    const listboxEl = listboxRef.current
    const effectiveHeight = listboxEl && listboxEl.clientHeight > 0 ? listboxEl.clientHeight : viewportHeight
    const currentScrollTop = listboxEl ? listboxEl.scrollTop : scrollTop
    let nextScrollTop = currentScrollTop
    if (wrappedIndex === 0) nextScrollTop = 0
    else if (targetRow.top < currentScrollTop) nextScrollTop = targetRow.top
    else if (targetRow.top + targetRow.height > currentScrollTop + effectiveHeight) {
      nextScrollTop = Math.max(0, targetRow.top + targetRow.height - effectiveHeight)
    }
    if (nextScrollTop !== currentScrollTop) {
      if (listboxEl) listboxEl.scrollTop = nextScrollTop
      setScrollTop(nextScrollTop)
    }
    const mountedButton = optionButtonRefs.current.get(wrappedIndex)
    if (mountedButton && !mountedButton.disabled) {
      pendingFocusOptionIndexRef.current = null
      mountedButton.focus({ preventScroll: true })
    } else {
      pendingFocusOptionIndexRef.current = wrappedIndex
    }
  }, [cancelFrame, loading, optionRows, savingModel, scrollTop, searchModuleLoading, viewportHeight])

  const handleListboxKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (optionRows.length === 0) return
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null
    const attrIndex = activeEl instanceof HTMLElement ? activeEl.getAttribute('data-option-index') : null
    const parsedIndex = attrIndex !== null ? Number(attrIndex) : Number.NaN
    const currentIndex = Number.isInteger(parsedIndex) ? parsedIndex : activeOptionIndexRef.current
    if (event.key === 'ArrowDown') { event.preventDefault(); focusOption(currentIndex + 1) }
    else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (currentIndex <= 0) { activeOptionIndexRef.current = -1; pendingFocusOptionIndexRef.current = null; searchRef.current?.focus() }
      else focusOption(currentIndex - 1)
    } else if (event.key === 'Home') { event.preventDefault(); focusOption(0) }
    else if (event.key === 'End') { event.preventDefault(); focusOption(optionRows.length - 1) }
  }, [focusOption, optionRows.length])

  const handleListboxScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    if (scrollFrameRef.current !== null) return
    const target = listboxRef.current ?? event.currentTarget
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null
      const el = listboxRef.current ?? target
      if (!el) return
      const nextTop = el.scrollTop
      const nextHeight = el.clientHeight > 0 ? el.clientHeight : DEFAULT_LISTBOX_VIEWPORT_HEIGHT_PX
      setScrollTop((prev) => (prev === nextTop ? prev : nextTop))
      setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight))
    })
  }, [])

  const handleSelect = async (nextProviderId: string, nextModel: string) => {
    if (savingModel || disabled) return
    if (nextProviderId === providerId && stripCustomPrefix(nextModel) === normalizedModel) {
      closePicker(true)
      return
    }
    const selectionKey = `${nextProviderId}/${nextModel}`
    setSavingModel(selectionKey)
    setError(null)
    try {
      await onSelect(nextProviderId, nextModel)
      setQuery('')
      closePicker(true)
    } catch (selectionError) {
      console.error('[AgentModelPicker] Failed to switch model:', selectionError)
      setError(t('agentUi.modelSwitchFailed'))
    } finally {
      setSavingModel(null)
    }
  }

  const renderModelListContent = () => {
    if (loading || searchModuleLoading) {
      return (
        <div className="flex h-20 items-center justify-center text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
        </div>
      )
    }
    if (rows.length === 0) {
      return (
        <div className="flex h-20 items-center justify-center px-4 text-center text-xs text-muted-foreground">
          {t('agentUi.noModelsAvailable')}
        </div>
      )
    }
    return (
      <div>
        {virtualRange.topSpacerHeight > 0 && (
          <div aria-hidden="true" data-testid="agent-model-top-spacer" style={{ height: virtualRange.topSpacerHeight }} />
        )}
        {visibleRows.map((row) => {
          if (row.kind === 'header') {
            return (
              <div
                key={row.key}
                className="flex h-7 items-center gap-1.5 px-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
                style={{ height: row.height }}
              >
                <ProviderLogo providerId={row.provider.id} providerName={row.provider.name} className="h-4 w-4 rounded-[3px]" decorative />
                <span className="min-w-0 truncate">{row.provider.name}</span>
              </div>
            )
          }
          const item = row.model
          const selected = Boolean(normalizedModel) && row.provider.id === providerId && stripCustomPrefix(item.id) === normalizedModel
          const selectionKey = `${row.provider.id}/${item.id}`
          const optionLabel = stripCustomPrefix(item.name || item.id)
          return (
            <button
              key={row.key}
              ref={(node) => {
                if (node) optionButtonRefs.current.set(row.optionIndex, node)
                else optionButtonRefs.current.delete(row.optionIndex)
              }}
              type="button"
              role="option"
              aria-selected={selected}
              data-option-index={row.optionIndex}
              className="flex h-7 w-full items-center gap-2 rounded-[3px] px-2 text-left text-xs outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
              style={{ height: row.height }}
              onFocus={() => { activeOptionIndexRef.current = row.optionIndex }}
              onClick={() => void handleSelect(row.provider.id, item.id)}
              disabled={Boolean(savingModel)}
              title={item.id}
              data-testid={`agent-model-option-${row.provider.id}-${item.id}`}
            >
              <span className="min-w-0 flex-1 truncate">{optionLabel}</span>
              {savingModel === selectionKey
                ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
                : selected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
            </button>
          )
        })}
        {virtualRange.bottomSpacerHeight > 0 && (
          <div aria-hidden="true" data-testid="agent-model-bottom-spacer" style={{ height: virtualRange.bottomSpacerHeight }} />
        )}
      </div>
    )
  }

  const popup = open && createPortal(
    <div
      ref={popupRef}
      className="fixed z-50 flex max-h-[min(25rem,70vh)] flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl"
      style={{
        left: position?.left ?? -9999,
        top: position?.top ?? -9999,
        width: position?.width ?? POPUP_MIN_WIDTH_PX,
        maxHeight: position?.maxHeight,
      }}
      role="dialog"
      aria-label={t('agentUi.switchModel')}
      data-testid="agent-model-picker"
      dir={language === 'ar' ? 'rtl' : 'ltr'}
    >
      <div className="flex items-center gap-1.5 border-b p-2">
        <div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg bg-muted/60 px-2.5">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return
              if (event.key === 'ArrowDown') { event.preventDefault(); focusOption(0) }
            }}
            className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
            placeholder={t('agentUi.searchModels')}
            aria-label={t('agentUi.searchModels')}
            data-testid="agent-model-search"
          />
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => { closePicker(false); onConfigureProviders() }}
              aria-label={t('providerSettings.title')}
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" className="whitespace-nowrap rounded-xl border bg-popover px-3.5 py-1.5 text-center text-[12px] font-medium text-popover-foreground shadow-md">{t('providerSettings.title')}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => { closePicker(false); onEditAgent() }}
              aria-label={t('agentConfig.configAgent')}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" className="whitespace-nowrap rounded-xl border bg-popover px-3.5 py-1.5 text-center text-[12px] font-medium text-popover-foreground shadow-md">{t('agentConfig.configAgent')}</TooltipContent>
        </Tooltip>
      </div>
      <div
        ref={listboxRef}
        className="min-h-0 flex-1 overflow-y-auto p-1.5"
        role="listbox"
        aria-label={t('agentUi.switchModel')}
        onScroll={handleListboxScroll}
        onKeyDown={handleListboxKeyDown}
      >
        {renderModelListContent()}
      </div>
      {error && <p className="border-t px-2.5 py-1.5 text-xs text-destructive" role="alert">{error}</p>}
    </div>,
    document.body,
  )
  return (
    <div ref={rootRef} className="min-w-0 flex-1">
      <button
        ref={triggerRef}
        type="button"
        className="flex h-6 w-full max-w-full items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
        onClick={() => {
          if (open) {
            closePicker(false)
          } else {
            cancelFrame(restoreFocusFrameRef)
            setQuery('')
            setError(null)
            setOpen(true)
          }
        }}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('agentUi.switchModel')}
        title={`${selectedProvider?.name || providerId} / ${modelLabel}`}
        data-testid="agent-model-picker-trigger"
      >
        <ProviderLogo
          providerId={providerId}
          providerName={selectedProvider?.name || providerId}
          className="h-4 w-4 rounded-[3px]"
          decorative
        />
        <span className="min-w-0 truncate">{modelLabel}</span>
        <ChevronDown className="h-3 w-3 shrink-0" />
      </button>

      {popup}
    </div>
  )
}
