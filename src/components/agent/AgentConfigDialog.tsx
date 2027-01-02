import { desktopApi } from '@/platform'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AgentConfig } from '@/types/agent'
import type { AuthStatus, ProviderDefinition } from '@/types/provider'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { AgentProviderPicker } from './AgentProviderPicker'
import {
  normalizeReasoningForProfile,
  resolveAgentReasoningProfile,
} from '@/lib/agent-reasoning'
import {
  detectOllamaWithCache,
  getCachedOllamaDetection,
  type OllamaDetectResult,
} from '@/lib/ollama-detect-cache'
import { loadProviderCatalog } from '@/lib/provider-catalog-cache'
import { localizeAgentDefaults } from '@/lib/i18n/agent-defaults'
import { useTranslation } from '@/lib/i18n/runtime'
import { useModalDialog } from '@/lib/use-modal-dialog'

function normalizeDialogReasoning(
  provider: ProviderDefinition | null | undefined,
  model: string,
  reasoning: AgentConfig['reasoning'],
) {
  return normalizeReasoningForProfile(
    resolveAgentReasoningProfile(provider ?? null, model),
    reasoning,
  )
}

interface AgentConfigDialogProps {
  agent: AgentConfig | null
  onSave: (agent: AgentConfig) => Promise<void> | void
  onClose: () => void
  onConfigureProviders: () => void
}

const THEMED_SELECT_CLASS =
  'flex h-8 w-full rounded-[4px] border border-input bg-card px-2.5 text-xs text-card-foreground outline-none transition-colors focus:ring-1 focus:ring-ring'

const THEMED_OPTION_CLASS = 'bg-card text-card-foreground'
const EMPTY_MODELS: ProviderDefinition['models'] = []

export function AgentConfigDialog({
  agent,
  onSave,
  onClose,
  onConfigureProviders,
}: AgentConfigDialogProps) {
  const { language, t } = useTranslation()
  const [form, setForm] = useState<AgentConfig | null>(null)
  const [providers, setProviders] = useState<ProviderDefinition[]>([])
  const [loadingProviders, setLoadingProviders] = useState(true)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const probedOllamaApiRef = useRef<string | null>(null)
  const dialogRef = useModalDialog<HTMLDivElement>({
    open: Boolean(agent && form),
    onClose,
    closeOnEsc: !saving,
  })

  useEffect(() => {
    probedOllamaApiRef.current = null
    if (!agent) return
    setForm({ ...localizeAgentDefaults(agent, language), model: agent.model ?? '' })
  }, [agent])

  useEffect(() => {
    setForm((current) => current ? localizeAgentDefaults(current, language) : current)
  }, [language])

  useEffect(() => {
    probedOllamaApiRef.current = null
    if (!agent) return
    let cancelled = false
    setLoadingProviders(true)

    void Promise.all([
      loadProviderCatalog(),
      desktopApi.providers.auth.getAll().catch(() => ({} as Record<string, AuthStatus>)),
    ]).then(([list, authStatus]) => {
      if (cancelled) return
      const configuredProviders = list.filter(
        (provider) => provider.isLocal === true
          || (authStatus[provider.id]?.configured === true
            && authStatus[provider.id]?.type === 'api'),
      )
      const ollama = configuredProviders.find(
        (provider) => provider.id === 'ollama' && provider.models.length === 0,
      )
      const cachedOllama = ollama ? getCachedOllamaDetection(ollama.api) : null
      const initialProviders = cachedOllama?.available && cachedOllama.models.length > 0
        ? configuredProviders.map((provider) => (
            provider.id === 'ollama'
              ? { ...provider, models: cachedOllama.models.map((id) => ({ id, name: id })) }
              : provider
          ))
        : configuredProviders
      setProviders(initialProviders)
      setForm((current) => {
        if (!current) {
          return current
        }
        const isCurrentConfigured = initialProviders.some((provider) => provider.id === current.providerId)
        if (isCurrentConfigured) {
          const selected = initialProviders.find((provider) => provider.id === current.providerId)
          const nextModel = current.model || selected?.defaultModel || selected?.models[0]?.id || 'default'
          return {
            ...current,
            model: nextModel,
            reasoning: normalizeDialogReasoning(selected, nextModel, current.reasoning),
          }
        }
        const fallback = initialProviders[0]
        if (fallback) {
          const nextModel = fallback.defaultModel || fallback.models[0]?.id || 'default'
          return {
            ...current,
            providerId: fallback.id,
            model: nextModel,
            reasoning: normalizeDialogReasoning(fallback, nextModel, current.reasoning),
          }
        }
        return current
      })
    }).catch(() => {
      if (!cancelled) setProviders([])
    }).finally(() => {
      if (!cancelled) setLoadingProviders(false)
    })

    return () => {
      cancelled = true
    }
  }, [agent])

  const ollamaProvider = useMemo(
    () => providers.find((provider) => provider.id === 'ollama'),
    [providers],
  )
  const hasOllamaProvider = Boolean(ollamaProvider)
  const ollamaApi = ollamaProvider?.api
  const ollamaModelCount = ollamaProvider?.models.length ?? 0

  useEffect(() => {
    if (!agent || form?.providerId !== 'ollama') {
      probedOllamaApiRef.current = null
      return
    }
    if (!hasOllamaProvider || ollamaModelCount > 0) {
      return
    }
    const probeKey = ollamaApi ?? ''
    if (probedOllamaApiRef.current === probeKey) {
      return
    }
    probedOllamaApiRef.current = probeKey

    const applyDetectedOllama = (detected: OllamaDetectResult) => {
      if (!detected.available || detected.models.length === 0) {
        return
      }
      const models = detected.models.map((id) => ({ id, name: id }))
      setProviders((current) => current.map((provider) => (
        provider.id === 'ollama' && provider.api === ollamaApi
          ? { ...provider, models }
          : provider
      )))
      setForm((current) => {
        if (!current || current.providerId !== 'ollama' || current.model) {
          return current
        }
        const nextModel = models[0]?.id || ''
        return {
          ...current,
          model: nextModel,
          reasoning: normalizeDialogReasoning(
            ollamaProvider ? { ...ollamaProvider, models } : null,
            nextModel,
            current.reasoning,
          ),
        }
      })
    }

    const cached = getCachedOllamaDetection(ollamaApi)
    if (cached) {
      applyDetectedOllama(cached)
      return
    }

    let cancelled = false
    void detectOllamaWithCache(ollamaApi, async () => {
      try {
        return await desktopApi.providers.detectOllama(ollamaApi)
      } catch {
        // 离线或异常探测落入短负向缓存，避免短时间重复打满 IPC。
        return { available: false, models: [] }
      }
    }).then((detected) => {
      if (cancelled) {
        return
      }
      applyDetectedOllama(detected)
    })
    return () => {
      cancelled = true
    }
  }, [agent, form?.providerId, hasOllamaProvider, ollamaApi, ollamaModelCount])

  const selectedProvider = useMemo(
    () => (form ? providers.find((provider) => provider.id === form.providerId) : undefined),
    [form?.providerId, providers],
  )
  const modelOptions = selectedProvider?.models ?? EMPTY_MODELS
  const modelOptionElements = useMemo(
    () => modelOptions.map((model) => (
      <option className={THEMED_OPTION_CLASS} key={model.id} value={model.id}>
        {model.name || model.id}
      </option>
    )),
    [modelOptions],
  )

  const handleProviderChange = useCallback((providerId: string) => {
    const provider = providers.find((item) => item.id === providerId)
    const nextModel = provider?.defaultModel || provider?.models[0]?.id || 'default'
    setForm((current) => current ? {
      ...current,
      providerId,
      model: nextModel,
      reasoning: normalizeDialogReasoning(provider, nextModel, current.reasoning),
    } : current)
  }, [providers])

  const handleModelChange = useCallback((nextModel: string) => {
    setForm((current) => current ? {
      ...current,
      model: nextModel,
      reasoning: normalizeDialogReasoning(selectedProvider, nextModel, current.reasoning),
    } : current)
  }, [selectedProvider])

  if (!agent || !form) return null

  const hasConfiguredProvider = Boolean(selectedProvider)
  const hasModelOptions = modelOptions.length > 0

  const handleSave = async () => {
    if (saving) return
    const finalModel = form.model.trim() || selectedProvider?.defaultModel || selectedProvider?.models[0]?.id || 'default'
    const normalizedReasoning = normalizeDialogReasoning(selectedProvider, finalModel, form.reasoning)
    setSaving(true)
    setSaveError('')
    try {
      await onSave({ ...form, model: finalModel, reasoning: normalizedReasoning })
      onClose()
    } catch {
      // 保存失败：保留弹窗与已填内容，提示用户可重试。
      setSaveError(t('recentFiles.errorOperationFailed'))
    } finally {
      setSaving(false)
    }
  }

  const dialog = (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="flex max-h-[90vh] w-full max-w-lg flex-col rounded-2xl border border-border bg-card shadow-2xl outline-none"
        role="dialog"
        aria-modal="true"
        aria-label={t('agentConfig.configAgent')}
      >
        <div className="p-5 pb-0">
          <h2 className="text-base font-semibold">{t('agentConfig.configAgent')}</h2>
          <Separator className="my-3" />
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5" data-testid="agent-config-dialog-body">
          <div className="space-y-3 pb-4">
            <div>
              <label htmlFor="agent-config-name" className="text-xs font-medium text-muted-foreground">{t('agentConfig.name')}</label>
              <Input id="agent-config-name" value={form.name} onChange={(e) => setForm((current) => current ? { ...current, name: e.target.value } : current)} />
            </div>
            <div>
              <label htmlFor="agent-config-role" className="text-xs font-medium text-muted-foreground">{t('agentConfig.role')}</label>
              <Input id="agent-config-role" value={form.role} onChange={(e) => setForm((current) => current ? { ...current, role: e.target.value } : current)} />
            </div>
            <div>
              <label htmlFor="agent-config-system-prompt" className="text-xs font-medium text-muted-foreground">{t('agentConfig.systemPrompt')}</label>
              <textarea
                id="agent-config-system-prompt"
                className="flex min-h-[80px] w-full rounded-lg border border-input bg-transparent px-3 py-2 text-xs outline-none transition-colors placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
                value={form.systemPrompt}
                onChange={(e) => setForm((current) => current ? { ...current, systemPrompt: e.target.value } : current)}
              />
            </div>

            <div>
              <label
                id="agent-config-provider-label"
                htmlFor="agent-config-provider"
                className="text-xs font-medium text-muted-foreground"
                data-testid="agent-provider-label"
              >
                LLM Provider
              </label>
              <AgentProviderPicker
                id="agent-config-provider"
                ariaLabelledBy="agent-config-provider-label"
                providers={providers}
                value={hasConfiguredProvider ? form.providerId : ''}
                loading={loadingProviders}
                disabled={loadingProviders || providers.length === 0}
                onChange={handleProviderChange}
              />
              {!loadingProviders && providers.length === 0 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  onClick={onConfigureProviders}
                >
                  {t('providerSettings.title')}
                </Button>
              )}
            </div>

            <div>
              <label htmlFor="agent-config-model" className="text-xs font-medium text-muted-foreground" data-testid="agent-model-label">
                {t('providerSettings.defaultModel')}
              </label>
              {hasModelOptions ? (
                <select
                  id="agent-config-model"
                  className={THEMED_SELECT_CLASS}
                  data-testid="agent-model-select"
                  value={form.model}
                  disabled={!hasConfiguredProvider}
                  onChange={(e) => handleModelChange(e.target.value)}
                >
                  {!form.model && <option className={THEMED_OPTION_CLASS} value="">{t('providerSettings.defaultModel')}</option>}
                  {form.model && !modelOptions.some((model) => model.id === form.model) && (
                    <option className={THEMED_OPTION_CLASS} value={form.model}>{form.model}</option>
                  )}
                  {modelOptionElements}
                </select>
              ) : (
                <Input
                  id="agent-config-model"
                  data-testid="agent-model-input"
                  placeholder={t('providerSettings.defaultModel')}
                  value={form.model}
                  disabled={!hasConfiguredProvider}
                  onChange={(e) => handleModelChange(e.target.value)}
                />
              )}
              <p className="mt-1 text-xs text-muted-foreground">
                {selectedProvider?.name || t('providerSettings.defaultModel')}
                {form.model ? ` / ${form.model}` : ''}
              </p>
            </div>
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t p-6">
          {saveError && (
            <span role="alert" className="mr-auto self-center text-xs text-destructive">{saveError}</span>
          )}
          <Button variant="outline" onClick={onClose}>{t('agentConfig.cancel')}</Button>
          <Button
            disabled={!hasConfiguredProvider || saving}
            onClick={() => void handleSave()}
          >
            {t('agentConfig.save')}
          </Button>
        </div>
      </div>
    </div>
  )

  return typeof document !== 'undefined' && document.body
    ? createPortal(dialog, document.body)
    : dialog
}
