import { useState, useRef, useEffect, useCallback, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Bot, ChevronDown, Plus, Settings } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { modelDisplayName } from '@/lib/agent-model'
import { isImeComposing } from '@/lib/ime'
import { useTranslation } from '@/lib/i18n/runtime'
import type { AgentConfig } from '@/types/agent'
import type { ProviderDefinition } from '@/types/provider'

interface AgentListProps {
  agents: AgentConfig[]
  activeId: string | null
  disabled?: boolean
  onSelect: (id: string) => void
  onNew: () => void
  onEdit: (agent: AgentConfig) => void
  onOpenChange?: (open: boolean) => void
  providers?: ProviderDefinition[]
}

export function AgentList({
  agents,
  activeId,
  disabled = false,
  onSelect,
  onNew,
  onEdit,
  onOpenChange,
  providers = [],
}: AgentListProps) {
  const { t } = useTranslation()
  const [isOpen, setIsOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listboxRef = useRef<HTMLDivElement>(null)
  const restoreFocusRafRef = useRef<number | null>(null)
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  const wasOpenRef = useRef(false)

  useEffect(() => {
    if (disabled) setIsOpen(false)
  }, [disabled])

  useEffect(() => {
    const effectiveOpen = isOpen && !disabled
    if (effectiveOpen === wasOpenRef.current) return
    wasOpenRef.current = effectiveOpen
    onOpenChangeRef.current?.(effectiveOpen)
  }, [isOpen, disabled])

  useEffect(() => () => {
    if (restoreFocusRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(restoreFocusRafRef.current)
      restoreFocusRafRef.current = null
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false
      onOpenChangeRef.current?.(false)
    }
  }, [])

  const getOptionButtons = useCallback((): HTMLButtonElement[] => [
    ...(listboxRef.current?.querySelectorAll<HTMLButtonElement>('button[data-testid^="agent-option-"]:not(:disabled)') ?? []),
  ], [])

  const focusOption = useCallback((index: number) => {
    const options = getOptionButtons()
    if (options.length === 0) return
    const target = options[(index + options.length) % options.length]
    target?.focus()
    target?.scrollIntoView?.({ block: 'nearest' })
  }, [getOptionButtons])

  const cancelRestoreTriggerFocus = useCallback(() => {
    if (restoreFocusRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(restoreFocusRafRef.current)
      restoreFocusRafRef.current = null
    }
  }, [])

  const restoreTriggerFocus = useCallback(() => {
    cancelRestoreTriggerFocus()
    restoreFocusRafRef.current = requestAnimationFrame(() => {
      restoreFocusRafRef.current = null
      triggerRef.current?.focus()
    })
  }, [cancelRestoreTriggerFocus])

  const handleListboxKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) return
    const options = getOptionButtons()
    if (options.length === 0) return
    const activeEl = document.activeElement as HTMLElement | null
    let currentIndex = activeEl ? options.indexOf(activeEl as HTMLButtonElement) : -1
    if (currentIndex === -1 && activeEl) {
      const rowOptionButton = activeEl
        .closest('[role="option"]')
        ?.querySelector<HTMLButtonElement>('button[data-testid^="agent-option-"]:not(:disabled)')
      if (rowOptionButton) {
        currentIndex = options.indexOf(rowOptionButton)
      }
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusOption(currentIndex + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      focusOption(currentIndex <= 0 ? options.length - 1 : currentIndex - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      focusOption(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      focusOption(options.length - 1)
    }
  }, [focusOption, getOptionButtons])

  const modelLabel = (agent: AgentConfig) =>
    modelDisplayName(agent.providerId, agent.model, providers) || 'Default'

  const providerLabel = (agent: AgentConfig) => {
    const p = providers.find((item) => item.id === agent.providerId)
    return p?.name || agent.providerId
  }

  const activeAgent = agents.find((a) => a.id === activeId)

  // Close dropdown when clicking outside or pressing Escape; transfer focus into listbox on open
  useEffect(() => {
    if (!isOpen || disabled) return
    cancelRestoreTriggerFocus()
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      // Narrow at runtime: event.target is EventTarget|null, and only a Node
      // can be contained by the dropdown root.
      if (target instanceof Node && !rootRef.current?.contains(target)) setIsOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        setIsOpen(false)
        restoreTriggerFocus()
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    const rafId = requestAnimationFrame(() => {
      const activeOption = listboxRef.current?.querySelector<HTMLButtonElement>(
        '[role="option"][aria-selected="true"] button[data-testid^="agent-option-"]:not(:disabled)',
      )
      const target = activeOption ?? getOptionButtons()[0]
      target?.focus()
      target?.scrollIntoView?.({ block: 'nearest' })
    })
    return () => {
      cancelAnimationFrame(rafId)
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [cancelRestoreTriggerFocus, disabled, getOptionButtons, isOpen, restoreTriggerFocus])

  return (
    <TooltipProvider delayDuration={350}>
      <div ref={rootRef} className="relative border-b border-border/50 bg-background/60 backdrop-blur-xs">
        {/* Compact Trigger Row */}
        <div className="flex items-center gap-1 px-2 py-1.5">
          {/* Agent Selector Button */}
          <button
            ref={triggerRef}
            type="button"
            className={cn(
              'flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border px-2 py-1 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60',
              isOpen && !disabled
                ? 'border-primary/40 bg-accent/60 shadow-xs'
                : 'border-border/60 bg-card/80 hover:border-border hover:bg-accent/40',
            )}
            onClick={() => {
              if (disabled) return
              setIsOpen((prev) => !prev)
            }}
            onKeyDown={(event) => {
              if (disabled || isOpen || isImeComposing(event)) return
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                setIsOpen(true)
              }
            }}
            disabled={disabled}
            aria-haspopup="listbox"
            aria-expanded={!disabled && isOpen}
            aria-label={t('agentUi.agents')}
            data-testid="agent-selector-trigger"
          >
            {activeAgent ? (
              <>
                <span
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md"
                  style={{ backgroundColor: `${activeAgent.color}22`, color: activeAgent.color }}
                >
                  <Bot className="h-3 w-3" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-semibold text-foreground">{activeAgent.name}</div>
                  <div className="truncate text-[10px] text-muted-foreground">
                    {activeAgent.role || t('agents.customAssistant')}
                  </div>
                </div>
              </>
            ) : (
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {t('agentUi.selectAgent')}
              </span>
            )}
            <ChevronDown className={cn('h-3 w-3 shrink-0 text-muted-foreground transition-transform', isOpen && 'rotate-180')} />
          </button>

          {/* Action Buttons */}
          <div className="flex shrink-0 items-center gap-0.5">
            {activeAgent && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                    onClick={(e) => {
                      e.stopPropagation()
                      onEdit(activeAgent)
                    }}
                    aria-label={t('agentUi.editAgent', { agent: activeAgent.name })}
                  >
                    <Settings className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="whitespace-nowrap rounded-xl border bg-popover px-3 py-1 text-center text-[11px] font-medium text-popover-foreground shadow-md">
                  {t('agentUi.editAgent', { agent: activeAgent.name })}
                </TooltipContent>
              </Tooltip>
            )}

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={onNew}
                  aria-label={t('agents.newAgent')}
                  data-testid="agent-new"
                >
                  <Plus className="h-3.5 w-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="whitespace-nowrap rounded-xl border bg-popover px-3 py-1 text-center text-[11px] font-medium text-popover-foreground shadow-md">
                {t('agents.newAgent')}
              </TooltipContent>
            </Tooltip>
          </div>
        </div>

        {/* Dropdown Agent List Panel */}
        {isOpen && !disabled && (
          <div
            ref={listboxRef}
            onKeyDown={handleListboxKeyDown}
            className="absolute left-1.5 right-1.5 top-full z-50 mt-0.5 flex max-h-[min(20rem,60vh)] flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-2xl"
            role="listbox"
            aria-label={t('agentUi.agents')}
            data-testid="agent-selector-list"
          >
            <div className="min-h-0 flex-1 overflow-y-auto p-1">
              {agents.map((agent) => {
                const isActive = activeId === agent.id
                const readableModel = modelLabel(agent)
                const readableProvider = providerLabel(agent)

                return (
                  <div
                    key={agent.id}
                    role="option"
                    aria-selected={isActive}
                    className={cn(
                      'group flex w-full items-start gap-1 rounded-lg p-1 transition-all',
                      isActive
                        ? 'bg-accent/80 text-foreground'
                        : 'text-muted-foreground hover:bg-accent/40 hover:text-foreground',
                    )}
                  >
                    <button
                      type="button"
                      disabled={disabled}
                      className={cn(
                        'flex min-w-0 flex-1 items-start gap-2 rounded-md p-1 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                        !agent.enabled && 'opacity-50',
                      )}
                      onClick={() => {
                        if (disabled) return
                        onSelect(agent.id)
                        setIsOpen(false)
                        restoreTriggerFocus()
                      }}
                      title={`${agent.name} · ${readableModel} · ${readableProvider}`}
                      data-testid={`agent-option-${agent.id}`}
                    >
                      <span
                        className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-border/40 shadow-2xs"
                        style={{ backgroundColor: `${agent.color}22` }}
                      >
                        <Bot className="h-3.5 w-3.5" style={{ color: agent.color }} />
                      </span>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-semibold tracking-tight">
                            {agent.name}
                          </span>
                          {isActive && (
                            <span className="inline-flex h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
                          {agent.role || t('agents.customAssistant')}
                        </div>
                        <div className="mt-0.5 truncate text-[10px] text-muted-foreground/60">
                          {readableModel} · {readableProvider}
                        </div>
                      </div>
                    </button>

                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          className="mt-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => {
                            setIsOpen(false)
                            onEdit(agent)
                          }}
                          aria-label={t('agentUi.editAgent', { agent: agent.name })}
                          data-testid={`agent-edit-${agent.id}`}
                        >
                          <Settings className="h-3 w-3" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="left" className="text-[11px]">
                        {t('agentUi.editAgent', { agent: agent.name })}
                      </TooltipContent>
                    </Tooltip>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </TooltipProvider>
  )
}
