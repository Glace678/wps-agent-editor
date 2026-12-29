import { Plus } from 'lucide-react'
import { memo, useDeferredValue, useEffect, useRef, useState, type LegacyRef } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import type { AuthStatus } from '@/types/provider'
import type { ProviderSearchResult } from '@/lib/provider-search'
import { ProviderLogo } from '../ProviderLogo'
import { ProviderEnableSwitch } from './ProviderEnableSwitch'

const PROVIDER_ROW_HEIGHT = 40
const OVERSCAN_ROWS = 6

const ProviderListRow = memo(function ProviderListRow({
  providerId,
  providerName,
  isSelected,
  isEnabled,
  hasConfiguredApiKey,
  onSelect,
  onToggleProvider,
}: {
  providerId: string
  providerName: string
  isSelected: boolean
  isEnabled: boolean
  hasConfiguredApiKey: boolean
  onSelect: (id: string) => void
  onToggleProvider: (id: string) => void
}) {
  return (
    <div
      data-testid={`provider-option-${providerId}`}
      className={`flex h-10 w-full max-w-full items-center overflow-hidden rounded-lg text-xs transition-colors hover:bg-accent ${
        isSelected ? 'bg-accent' : ''
      }`}
      onClick={() => onSelect(providerId)}
    >
      <button
        type="button"
        className="flex h-full min-w-0 flex-1 items-center gap-2 overflow-hidden px-3 py-2 text-left"
        aria-pressed={isSelected}
      >
        <ProviderLogo
          providerId={providerId}
          providerName={providerName}
          className="h-6 w-6 rounded-[4px]"
          decorative
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{providerName}</span>
        </span>
      </button>
      {hasConfiguredApiKey && (
        <div className="ml-auto shrink-0 pr-3">
          <ProviderEnableSwitch
            checked={isEnabled}
            label={providerName}
            onChange={onToggleProvider}
            providerId={providerId}
          />
        </div>
      )}
    </div>
  )
})

export const ProviderListPanel = memo(function ProviderListPanel({
  listRef,
  contentRef,
  width,
  searchSummaryText,
  labels,
  search,
  filtered,
  hasSearchQuery,
  selectedId,
  authStatus,
  enabledProviderId,
  onSearchChange,
  onSelect,
  onToggleProvider,
  onAddCustom,
}: {
  listRef: LegacyRef<HTMLDivElement>
  contentRef: LegacyRef<HTMLDivElement>
  width: number
  searchSummaryText: string
  labels: {
    search: string
    searchSummary: string
    noSearchResults: string
    addCustom: string
  }
  search: string
  filtered: ProviderSearchResult[]
  hasSearchQuery: boolean
  selectedId: string
  authStatus: Record<string, AuthStatus>
  enabledProviderId: string | null
  onSearchChange: (value: string) => void
  onSelect: (id: string) => void
  onToggleProvider: (id: string) => void
  onAddCustom: () => void
}) {
  const deferredFiltered = useDeferredValue(filtered)
  const scrollAreaRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLElement | null>(null)
  const lastScrolledSelectionRef = useRef<string | null>(null)
  const [viewportHeight, setViewportHeight] = useState(0)
  const [scrollTop, setScrollTop] = useState(0)

  useEffect(() => {
    const viewport = scrollAreaRef.current?.querySelector<HTMLElement>('[data-radix-scroll-area-viewport]') ?? null
    viewportRef.current = viewport
    if (!viewport) return

    const updateViewportHeight = () => {
      const measured = viewport.clientHeight
      if (measured > 0) {
        setViewportHeight((prev) => (prev === measured ? prev : measured))
      }
    }

    const handleScroll = () => {
      const nextTop = viewport.scrollTop
      setScrollTop((prev) => (prev === nextTop ? prev : nextTop))
    }

    updateViewportHeight()
    handleScroll()
    viewport.addEventListener('scroll', handleScroll, { passive: true })

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(updateViewportHeight)
      resizeObserver.observe(viewport)
    }

    return () => {
      viewport.removeEventListener('scroll', handleScroll)
      resizeObserver?.disconnect()
      if (viewportRef.current === viewport) {
        viewportRef.current = null
      }
    }
  }, [])

  const isVirtualized = viewportHeight > 0
  const totalHeight = deferredFiltered.length * PROVIDER_ROW_HEIGHT
  const maxScrollTop = isVirtualized ? Math.max(0, totalHeight - viewportHeight) : 0
  const clampedScrollTop = Math.min(scrollTop, maxScrollTop)

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport || !isVirtualized) return
    if (viewport.scrollTop > maxScrollTop) {
      viewport.scrollTop = maxScrollTop
      setScrollTop((prev) => (prev === maxScrollTop ? prev : maxScrollTop))
    }
  }, [isVirtualized, maxScrollTop])

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport || !isVirtualized || deferredFiltered.length === 0) return
    if (lastScrolledSelectionRef.current === selectedId) return

    const selectedIndex = deferredFiltered.findIndex(({ provider }) => provider.id === selectedId)
    if (selectedIndex < 0) return

    lastScrolledSelectionRef.current = selectedId
    const rowTop = selectedIndex * PROVIDER_ROW_HEIGHT
    const rowBottom = rowTop + PROVIDER_ROW_HEIGHT
    const currentHeight = viewport.clientHeight > 0 ? viewport.clientHeight : viewportHeight
    const viewTop = viewport.scrollTop
    const viewBottom = viewTop + currentHeight

    if (rowTop < viewTop) {
      viewport.scrollTop = rowTop
      setScrollTop((prev) => (prev === rowTop ? prev : rowTop))
    } else if (rowBottom > viewBottom) {
      const nextTop = Math.max(0, rowBottom - currentHeight)
      viewport.scrollTop = nextTop
      setScrollTop((prev) => (prev === nextTop ? prev : nextTop))
    }
  }, [deferredFiltered, isVirtualized, selectedId, viewportHeight])

  const visibleCount = isVirtualized ? Math.ceil(viewportHeight / PROVIDER_ROW_HEIGHT) : deferredFiltered.length
  const startIndex = isVirtualized
    ? Math.max(0, Math.floor(clampedScrollTop / PROVIDER_ROW_HEIGHT) - OVERSCAN_ROWS)
    : 0
  const endIndex = isVirtualized
    ? Math.min(deferredFiltered.length, startIndex + visibleCount + OVERSCAN_ROWS * 2)
    : deferredFiltered.length
  const visibleRows = isVirtualized ? deferredFiltered.slice(startIndex, endIndex) : deferredFiltered
  const topSpacerHeight = isVirtualized ? startIndex * PROVIDER_ROW_HEIGHT : 0
  const bottomSpacerHeight = isVirtualized
    ? Math.max(0, (deferredFiltered.length - endIndex) * PROVIDER_ROW_HEIGHT)
    : 0

  return (
    <div
      ref={listRef}
      data-testid="provider-list"
      className="flex min-w-0 shrink-0 flex-col overflow-hidden"
      style={{ width }}
    >
      <div className="p-2">
        <Input
          data-testid="provider-search"
          placeholder={labels.search}
          aria-label={labels.search}
          value={search}
          onChange={(event) => onSearchChange(event.target.value)}
          className="h-8 text-xs"
        />
        {hasSearchQuery && filtered.length > 0 && (
          <p
            aria-live="polite"
            data-testid="provider-search-summary"
            className="mt-1 px-1 text-[10px] leading-4 text-muted-foreground"
          >
            {searchSummaryText}
          </p>
        )}
      </div>
      <ScrollArea ref={scrollAreaRef} className="min-w-0 flex-1">
        <div
          ref={contentRef}
          className="min-w-0 overflow-hidden"
          style={{ width, maxWidth: width }}
        >
          {hasSearchQuery && deferredFiltered.length === 0 && (
            <p
              aria-live="polite"
              data-testid="provider-search-empty"
              className="px-3 py-6 text-center text-xs leading-5 text-muted-foreground"
            >
              {labels.noSearchResults}
            </p>
          )}
          {topSpacerHeight > 0 && (
            <div aria-hidden="true" style={{ height: topSpacerHeight }} />
          )}
          {visibleRows.map(({ provider: p }) => {
            const hasConfiguredApiKey = Boolean(
              authStatus[p.id]?.configured && authStatus[p.id]?.type === 'api',
            )
            return (
              <ProviderListRow
                key={p.id}
                providerId={p.id}
                providerName={p.name}
                isSelected={selectedId === p.id}
                isEnabled={enabledProviderId === p.id}
                hasConfiguredApiKey={hasConfiguredApiKey}
                onSelect={onSelect}
                onToggleProvider={onToggleProvider}
              />
            )
          })}
          {bottomSpacerHeight > 0 && (
            <div aria-hidden="true" style={{ height: bottomSpacerHeight }} />
          )}
        </div>
      </ScrollArea>
      <div className="border-t p-2">
        <Button
          data-testid="add-custom-provider"
          variant="outline"
          size="sm"
          className="w-full gap-1 text-xs"
          onClick={onAddCustom}
        >
          <Plus className="h-3 w-3" /> {labels.addCustom}
        </Button>
      </div>
    </div>
  )
})
