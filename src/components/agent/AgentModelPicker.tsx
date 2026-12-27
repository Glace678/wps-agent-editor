import { desktopApi } from '@/platform'
import { onProviderCatalogMutated } from '@/platform/desktop'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type UIEvent,
} from 'react'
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
import { modelDisplayName, stripCustomPrefix } from '@/lib/agent-model'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { loadProviderCatalog } from '@/lib/provider-catalog-cache'
import { createProviderSearchIndex, searchProviderIndex } from '@/lib/provider-search'
import { useTranslation } from '@/lib/i18n/runtime'
import type { AuthStatus, ProviderDefinition, ProviderModel } from '@/types/provider'

const INITIAL_VISIBLE_MODELS = 80
const VISIBLE_MODELS_STEP = 80
const LOAD_MORE_THRESHOLD_PX = 120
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

interface ModelPickerGroup {
  provider: ProviderDefinition
  models: readonly ProviderModel[]
}

function sliceVisibleModelGroups(
  groups: readonly ModelPickerGroup[],
  limit: number,
): { visibleGroups: ModelPickerGroup[]; totalModels: number; renderedModels: number } {
  let totalModels = 0
  let renderedModels = 0
  const visibleGroups: ModelPickerGroup[] = []

  for (const group of groups) {
    totalModels += group.models.length
    const remaining = limit - renderedModels
    if (remaining <= 0) continue
    const models = group.models.length <= remaining
      ? group.models
      : group.models.slice(0, remaining)
    if (models.length > 0) {
      visibleGroups.push({ provider: group.provider, models })
      renderedModels += models.length
    }
  }

  return { visibleGroups, totalModels, renderedModels }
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
  const searchRef = useRef<HTMLInputElement>(null)
  const listboxRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [visibleModelLimit, setVisibleModelLimit] = useState(INITIAL_VISIBLE_MODELS)
  const [providers, setProviders] = useState<ProviderDefinition[]>([])
  const [loading, setLoading] = useState(false)
  const [savingModel, setSavingModel] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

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
    if (!open) return
    const handlePointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
        requestAnimationFrame(() => triggerRef.current?.focus())
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    requestAnimationFrame(() => searchRef.current?.focus())
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  useEffect(() => {
    setVisibleModelLimit(INITIAL_VISIBLE_MODELS)
    if (listboxRef.current) {
      listboxRef.current.scrollTop = 0
    }
  }, [open, query])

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
    () => (open && searchableProviders.length > 0
      ? createProviderSearchIndex(searchableProviders, language)
      : null),
    [language, open, searchableProviders],
  )

  const groups = useMemo<ModelPickerGroup[]>(() => {
    if (!open || !providerSearchIndex) return []
    return searchProviderIndex(providerSearchIndex, query, { scope: 'provider-names-and-models' })
      .map((result) => ({
        provider: result.provider,
        models: result.matchedModels.length > 0
          ? result.matchedModels
          : result.provider.models,
      }))
      .filter((group) => group.models.length > 0)
  }, [open, providerSearchIndex, query])

  const { visibleGroups, totalModels, renderedModels } = useMemo(
    () => sliceVisibleModelGroups(groups, visibleModelLimit),
    [groups, visibleModelLimit],
  )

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
    const options = [
      ...(listboxRef.current?.querySelectorAll<HTMLElement>('[role="option"]:not(:disabled)') ?? []),
    ]
    if (options.length === 0) return
    const target = options[(index + options.length) % options.length]
    target?.focus()
    target?.scrollIntoView({ block: 'nearest' })
  }, [])

  const handleListboxKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const options = [
      ...(listboxRef.current?.querySelectorAll<HTMLElement>('[role="option"]:not(:disabled)') ?? []),
    ]
    if (options.length === 0) return
    const currentIndex = options.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusOption(currentIndex + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (currentIndex <= 0) searchRef.current?.focus()
      else focusOption(currentIndex - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      focusOption(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      focusOption(options.length - 1)
    }
  }, [focusOption])

  const handleListboxScroll = (event: UIEvent<HTMLDivElement>) => {
    if (renderedModels >= totalModels) return
    const target = event.currentTarget
    if (target.scrollHeight - target.scrollTop - target.clientHeight <= LOAD_MORE_THRESHOLD_PX) {
      setVisibleModelLimit((current) => Math.min(totalModels, current + VISIBLE_MODELS_STEP))
    }
  }

  const handleSelect = async (nextProviderId: string, nextModel: string) => {
    if (savingModel || disabled) return
    if (nextProviderId === providerId && stripCustomPrefix(nextModel) === normalizedModel) {
      setOpen(false)
      return
    }
    const selectionKey = `${nextProviderId}/${nextModel}`
    setSavingModel(selectionKey)
    setError(null)
    try {
      await onSelect(nextProviderId, nextModel)
      setOpen(false)
      setQuery('')
    } catch (selectionError) {
      console.error('[AgentModelPicker] Failed to switch model:', selectionError)
      setError(t('agentUi.modelSwitchFailed'))
    } finally {
      setSavingModel(null)
    }
  }

  return (
    <div ref={rootRef} className="min-w-0 flex-1">
      <button
        ref={triggerRef}
        type="button"
        className="flex h-6 w-full max-w-full items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
        onClick={() => {
          setOpen((current) => !current)
          setQuery('')
          setError(null)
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

      {open && (
        <div
          className="absolute bottom-[calc(100%+0.5rem)] left-2 right-2 z-50 flex max-h-[min(25rem,70vh)] flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl"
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
                  if (event.key === 'ArrowDown') {
                    event.preventDefault()
                    focusOption(0)
                  }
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
                  onClick={() => { setOpen(false); onConfigureProviders() }}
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
                  onClick={() => { setOpen(false); onEditAgent() }}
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
            {loading ? (
              <div className="flex h-20 items-center justify-center text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
              </div>
            ) : groups.length === 0 ? (
              <div className="flex h-20 items-center justify-center px-4 text-center text-xs text-muted-foreground">
                {t('agentUi.noModelsAvailable')}
              </div>
            ) : visibleGroups.map((group) => (
              <div key={group.provider.id} className="pb-1.5 last:pb-0">
                <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <ProviderLogo
                    providerId={group.provider.id}
                    providerName={group.provider.name}
                    className="h-4 w-4 rounded-[3px]"
                    decorative
                  />
                  <span className="min-w-0 truncate">{group.provider.name}</span>
                </div>
                {group.models.map((item) => {
                  const selected = Boolean(normalizedModel)
                    && group.provider.id === providerId
                    && stripCustomPrefix(item.id) === normalizedModel
                  const selectionKey = `${group.provider.id}/${item.id}`
                  const optionLabel = stripCustomPrefix(item.name || item.id)
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className="flex min-h-7 w-full items-center gap-2 rounded-[3px] px-2 py-1 text-left text-xs outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
                      onClick={() => void handleSelect(group.provider.id, item.id)}
                      disabled={Boolean(savingModel)}
                      title={item.id}
                      data-testid={`agent-model-option-${group.provider.id}-${item.id}`}
                    >
                      <span className="min-w-0 flex-1 truncate">{optionLabel}</span>
                      {savingModel === selectionKey
                        ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
                        : selected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
          {error && <p className="border-t px-2.5 py-1.5 text-xs text-destructive" role="alert">{error}</p>}
        </div>
      )}
    </div>
  )
}
