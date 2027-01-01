import { desktopApi } from '@/platform'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, Key } from 'lucide-react'
import type {
  AuthStatus,
  CustomProviderConfig,
  ProviderDefinition,
  ProviderModel,
  ProviderReasoningOption,
} from '@/types/provider'
import { orderProvidersForSettings } from '@/lib/provider-order'
import { createProviderSearchIndex, searchProviderIndex } from '@/lib/provider-search'
import { Button } from '@/components/ui/button'
import { LiveFeedback } from '@/components/ui/live-feedback'
import { useTranslation } from '@/lib/i18n/runtime'
import { useModalDialog } from '@/lib/use-modal-dialog'
import {
  DEFAULT_LIST_WIDTH,
  MAX_LIST_WIDTH,
  MIN_LIST_WIDTH,
} from './provider-settings/resize-constants'
import {
  readEnabledProviderId,
  persistEnabledProviderId,
} from './provider-settings/enabled-provider'
import { createCustomProviderForm } from './provider-settings/custom-provider-form'
import { ProviderListPanel } from './provider-settings/ProviderListPanel'
import { CustomProviderWizard } from './provider-settings/CustomProviderWizard'
import {
  ProviderDetailPanel,
  type BaseURLResetResult,
  type BaseURLSaveResult,
} from './provider-settings/ProviderDetailPanel'

function areReasoningOptionsEqual(
  left: readonly ProviderReasoningOption[] | undefined,
  right: readonly ProviderReasoningOption[] | undefined,
): boolean {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (a.type !== b.type) return false
    if (a.type === 'effort' && b.type === 'effort') {
      if (a.values.length !== b.values.length) return false
      for (let j = 0; j < a.values.length; j += 1) {
        if (a.values[j] !== b.values[j]) return false
      }
    } else if (a.type === 'budget_tokens' && b.type === 'budget_tokens') {
      if (a.min !== b.min || a.max !== b.max) return false
    }
  }
  return true
}

function areProviderModelsEqual(
  left: readonly ProviderModel[],
  right: readonly ProviderModel[],
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (a === b) continue
    if (
      a.id !== b.id
      || a.name !== b.name
      || a.family !== b.family
      || a.reasoning !== b.reasoning
      || !areReasoningOptionsEqual(a.reasoningOptions, b.reasoningOptions)
    ) {
      return false
    }
  }
  return true
}

function areProviderListsEqual(
  left: readonly ProviderDefinition[],
  right: readonly ProviderDefinition[],
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (a === b) continue
    if (
      a.id !== b.id
      || a.name !== b.name
      || a.sortName !== b.sortName
      || a.api !== b.api
      || a.npm !== b.npm
      || a.protocol !== b.protocol
      || a.doc !== b.doc
      || a.defaultModel !== b.defaultModel
      || a.defaultApi !== b.defaultApi
      || a.isApiOverridden !== b.isApiOverridden
      || a.isCustom !== b.isCustom
      || a.isLocal !== b.isLocal
      || a.env.length !== b.env.length
    ) {
      return false
    }
    for (let j = 0; j < a.env.length; j += 1) {
      if (a.env[j] !== b.env[j]) return false
    }
    if (!areProviderModelsEqual(a.models, b.models)) return false
  }
  return true
}

interface ProviderSettingsProps {
  onClose: () => void
}

export function ProviderSettings({ onClose }: ProviderSettingsProps) {
  const { language, t } = useTranslation()
  const [providers, setProviders] = useState<ProviderDefinition[]>([])
  const [authStatus, setAuthStatus] = useState<Record<string, AuthStatus>>({})
  const [enabledProviderId, setEnabledProviderId] = useState<string | null>(readEnabledProviderId)
  const [selectedId, setSelectedId] = useState<string>('deepseek')
  const [search, setSearch] = useState('')
  const [showCustomForm, setShowCustomForm] = useState(false)
  const [customForm, setCustomForm] = useState<Partial<CustomProviderConfig>>(createCustomProviderForm)
  const [customApiKey, setCustomApiKey] = useState('')
  const [detectedModels, setDetectedModels] = useState<ProviderModel[]>([])
  const [customTestError, setCustomTestError] = useState('')
  const [isTestingCustomConnection, setIsTestingCustomConnection] = useState(false)
  const [isCustomModelMenuOpen, setIsCustomModelMenuOpen] = useState(false)
  const [isSavingKey, setIsSavingKey] = useState(false)
  const [apiKeyError, setApiKeyError] = useState('')
  const [authLoadFailed, setAuthLoadFailed] = useState(false)
  const [isRetryingAuth, setIsRetryingAuth] = useState(false)
  const [isResettingBaseURL, setIsResettingBaseURL] = useState(false)
  const [isCreatingCustom, setIsCreatingCustom] = useState(false)
  const listPanelRef = useRef<HTMLDivElement>(null)
  const listContentRef = useRef<HTMLDivElement>(null)
  const listWidthRef = useRef(DEFAULT_LIST_WIDTH)
  const customConnectionTestRef = useRef(0)
  const loadRequestIdRef = useRef(0)
  const isMountedRef = useRef(true)
  const activeResizeCleanupRef = useRef<(() => void) | null>(null)
  const [listWidth, setListWidth] = useState(DEFAULT_LIST_WIDTH)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      activeResizeCleanupRef.current?.()
    }
  }, [])

  const startListResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    activeResizeCleanupRef.current?.()
    const startX = event.clientX
    const startWidth = listWidthRef.current
    const pointerId = event.pointerId
    const resizeHandle = event.currentTarget
    const previousCursor = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    let latestWidth = startWidth
    let animationFrame: number | null = null
    let finished = false

    const flushWidth = () => {
      animationFrame = null
      const width = `${latestWidth}px`
      if (listPanelRef.current) listPanelRef.current.style.width = width
      if (listContentRef.current) {
        listContentRef.current.style.width = width
        listContentRef.current.style.maxWidth = width
      }
    }

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      latestWidth = Math.max(
        MIN_LIST_WIDTH,
        Math.min(MAX_LIST_WIDTH, startWidth + moveEvent.clientX - startX),
      )
      listWidthRef.current = latestWidth

      // Keep the large provider list out of React's pointer-move render path.
      if (animationFrame === null) animationFrame = requestAnimationFrame(flushWidth)
    }

    const finishResize = () => {
      if (finished) return
      finished = true
      if (activeResizeCleanupRef.current === finishResize) {
        activeResizeCleanupRef.current = null
      }
      document.removeEventListener('pointermove', onPointerMove, true)
      document.removeEventListener('pointerup', onPointerEnd, true)
      document.removeEventListener('pointercancel', onPointerEnd, true)
      window.removeEventListener('blur', finishResize)

      if (animationFrame !== null) {
        cancelAnimationFrame(animationFrame)
        animationFrame = null
      }
      if (isMountedRef.current) {
        flushWidth()
        setListWidth(latestWidth)
      }
      resizeHandle.removeAttribute('data-resizing')
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousUserSelect
    }

    const onPointerEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) return
      finishResize()
    }

    activeResizeCleanupRef.current = finishResize
    resizeHandle.setAttribute('data-resizing', 'true')
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    document.addEventListener('pointermove', onPointerMove, true)
    document.addEventListener('pointerup', onPointerEnd, true)
    document.addEventListener('pointercancel', onPointerEnd, true)
    window.addEventListener('blur', finishResize)
  }, [])

  const load = useCallback(async (forceRefresh = false): Promise<ProviderDefinition[]> => {
    const requestId = loadRequestIdRef.current + 1
    loadRequestIdRef.current = requestId

    const [listResult, authResult] = await Promise.allSettled([
      desktopApi.providers.list(forceRefresh),
      desktopApi.providers.auth.getAll(),
    ])

    if (!isMountedRef.current || requestId !== loadRequestIdRef.current) {
      return listResult.status === 'fulfilled' ? listResult.value : []
    }

    if (listResult.status === 'fulfilled') {
      setProviders(listResult.value)
    }

    if (authResult.status === 'fulfilled') {
      const statuses = authResult.value
      setAuthLoadFailed(false)
      setAuthStatus(statuses)
      setEnabledProviderId((current) => {
        if (!current) return null
        const status = statuses[current]
        if (status?.configured && status.type === 'api') return current
        persistEnabledProviderId(null)
        return null
      })
    } else {
      setAuthLoadFailed(true)
    }

    if (listResult.status === 'rejected') {
      throw listResult.reason
    }

    return listResult.value
  }, [])

  const handleRetryAuthLoad = useCallback(async () => {
    if (isRetryingAuth) return
    setIsRetryingAuth(true)
    try {
      await load()
    } catch {
      // Provider list failure does not clear the auth error banner; authLoadFailed tracks auth state.
    } finally {
      if (isMountedRef.current) setIsRetryingAuth(false)
    }
  }, [isRetryingAuth, load])

  useEffect(() => {
    let cancelled = false
    void load()
      .then(async (initialList) => {
        if (cancelled) return
        const refreshedList = await desktopApi.providers.list(true)
        if (!cancelled && isMountedRef.current && !areProviderListsEqual(initialList, refreshedList)) {
          setProviders((current) => (areProviderListsEqual(current, refreshedList) ? current : refreshedList))
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [load])

  const orderedProviders = useMemo(
    () => orderProvidersForSettings(providers, authStatus),
    [authStatus, providers],
  )

  const providerSearchIndex = useMemo(
    () => (orderedProviders.length > 0 ? createProviderSearchIndex(orderedProviders, language) : []),
    [language, orderedProviders],
  )
  const filtered = useMemo(
    () => searchProviderIndex(providerSearchIndex, search),
    [providerSearchIndex, search],
  )
  const hasSearchQuery = search.trim().length > 0
  const matchedModelCount = useMemo(
    () => filtered.reduce((total, result) => total + result.matchedModels.length, 0),
    [filtered],
  )

  const selected = providers.find((p) => p.id === selectedId)
  const providerLink = selected
    ? selected.doc?.trim() || selected.api.trim() || 'https://models.dev'
    : ''
  const defaultBaseURL = selected?.defaultApi ?? selected?.api ?? ''

  const handleSaveBaseURL = useCallback(async (draftBaseURL: string): Promise<BaseURLSaveResult> => {
    const value = draftBaseURL.trim()
    try {
      const parsed = new URL(value)
      if (!value || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        throw new Error('INVALID_PROVIDER_BASE_URL')
      }
      await desktopApi.providers.setBaseURL(selectedId, value)
      const list = await load()
      const savedBaseURL = list.find((provider) => provider.id === selectedId)?.api || value
      return { ok: true, savedBaseURL }
    } catch {
      return { ok: false, error: t('providerSettings.invalidBaseUrl') }
    }
  }, [load, selectedId, t])

  const handleResetBaseURL = useCallback(async (): Promise<BaseURLResetResult> => {
    if (isResettingBaseURL) return { ok: false, error: '' }
    const providerId = selectedId
    const restoredBaseURL = defaultBaseURL

    setIsResettingBaseURL(true)
    try {
      // 先持久化成功，再更新本地 UI；失败时恢复旧值。
      await desktopApi.providers.setBaseURL(providerId, '')
      setProviders((current) => current.map((provider) => (
        provider.id === providerId
          ? { ...provider, api: restoredBaseURL, isApiOverridden: false }
          : provider
      )))
      return { ok: true, restoredBaseURL }
    } catch {
      return { ok: false, error: t('recentFiles.errorOperationFailed') }
    } finally {
      setIsResettingBaseURL(false)
    }
  }, [defaultBaseURL, isResettingBaseURL, selectedId, t])

  const handleSaveKey = useCallback(async (draftApiKey: string): Promise<boolean> => {
    if (!draftApiKey.trim() || isSavingKey) return false
    setIsSavingKey(true)
    setApiKeyError('')
    try {
      await desktopApi.providers.auth.set(selectedId, draftApiKey.trim())
      await load()
      return true
    } catch {
      setApiKeyError(t('providerSettings.testConnectionFailed'))
      return false
    } finally {
      setIsSavingKey(false)
    }
  }, [isSavingKey, load, selectedId, t])

  const handleDeleteKey = useCallback(async () => {
    try {
      await desktopApi.providers.auth.remove(selectedId)
    } catch (removeError) {
      console.error('[ProviderSettings] Failed to remove API key:', removeError)
    } finally {
      await load()
    }
  }, [load, selectedId])

  const handleOpenLink = useCallback((url: string) => {
    void desktopApi.app.openUrl(url)
  }, [])

  const handleSelectProvider = useCallback((id: string) => {
    setSelectedId(id)
    setApiKeyError('')
  }, [])

  const handleToggleProvider = useCallback((providerId: string) => {
    setSelectedId(providerId)
    setApiKeyError('')
    setEnabledProviderId((current) => {
      const next = current === providerId ? null : providerId
      persistEnabledProviderId(next)
      return next
    })
  }, [])

  const resetCustomConnectionTest = useCallback(() => {
    customConnectionTestRef.current += 1
    setDetectedModels([])
    setCustomTestError('')
    setIsTestingCustomConnection(false)
    setIsCustomModelMenuOpen(false)
  }, [])

  const closeCustomForm = useCallback(() => {
    setShowCustomForm(false)
    setCustomForm(createCustomProviderForm())
    setCustomApiKey('')
    resetCustomConnectionTest()
  }, [resetCustomConnectionTest])

  const handleTestCustomConnection = useCallback(async () => {
    const testBaseURL = customForm.baseURL?.trim() || ''
    const testApiKey = customApiKey.trim()
    const requestId = customConnectionTestRef.current + 1
    customConnectionTestRef.current = requestId

    setIsTestingCustomConnection(true)
    setCustomTestError('')
    setDetectedModels([])
    setIsCustomModelMenuOpen(false)

    try {
      const result = await desktopApi.providers.custom.testConnection(testBaseURL, testApiKey)
      // Ignore a late response after the user has edited the URL or API key.
      if (requestId !== customConnectionTestRef.current) return
      if (!result.success) {
        const errorKey = result.error === 'invalid-base-url'
          ? 'invalidBaseUrl'
          : result.error === 'missing-api-key'
            ? 'customApiKeyRequired'
            : result.error === 'unauthorized'
              ? 'testConnectionUnauthorized'
              : result.error === 'no-models'
                ? 'testConnectionNoModels'
                : 'testConnectionFailed'
        setCustomTestError(t(`providerSettings.${errorKey}`))
        return
      }

      setDetectedModels(result.models)
      setCustomForm((current) => ({
        ...current,
        defaultModel: result.models.some((model) => model.id === current.defaultModel)
          ? current.defaultModel
          : result.models[0].id,
      }))
      // Once /models succeeds, open the picker immediately so users can select from every detected model.
      setIsCustomModelMenuOpen(true)
    } catch {
      if (requestId !== customConnectionTestRef.current) return
      setCustomTestError(t('providerSettings.testConnectionFailed'))
    } finally {
      if (requestId === customConnectionTestRef.current) setIsTestingCustomConnection(false)
    }
  }, [customForm.baseURL, customApiKey, t])

  const handleSaveCustom = useCallback(async () => {
    if (isCreatingCustom) return
    const provider: CustomProviderConfig = {
      id: `custom-${crypto.randomUUID()}`,
      name: customForm.name || t('providerSettings.customProvider'),
      baseURL: customForm.baseURL || '',
      defaultModel: customForm.defaultModel || 'gpt-4o-mini',
      models: detectedModels.length > 0 ? detectedModels : undefined,
      protocol: customForm.protocol || 'openai-compatible',
      createdAt: Date.now(),
    }
    setIsCreatingCustom(true)
    setCustomTestError('')
    try {
      await desktopApi.providers.custom.save(provider)
      if (customApiKey.trim()) {
        await desktopApi.providers.auth.set(provider.id, customApiKey.trim())
      }
      await load()
      // 全部成功后才关闭弹窗并切到新 provider。
      closeCustomForm()
      setSelectedId(provider.id)
    } catch {
      // 失败时保留弹窗与已填内容，仅展示错误。
      setCustomTestError(t('providerSettings.testConnectionFailed'))
    } finally {
      setIsCreatingCustom(false)
    }
  }, [closeCustomForm, customApiKey, customForm.baseURL, customForm.defaultModel, customForm.name, customForm.protocol, detectedModels, isCreatingCustom, load, t])

  const patchCustomForm = useCallback(
    (next: Partial<CustomProviderConfig>) =>
      setCustomForm((current) => ({ ...current, ...next })),
    [],
  )

  const handleCustomFormChange = useCallback(
    (next: Partial<CustomProviderConfig>) => {
      const baseURLChanged = 'baseURL' in next && next.baseURL !== customForm.baseURL
      const protocolChanged = 'protocol' in next && next.protocol !== customForm.protocol
      if (baseURLChanged || protocolChanged) {
        resetCustomConnectionTest()
      }
      patchCustomForm(next)
    },
    [customForm.baseURL, customForm.protocol, patchCustomForm, resetCustomConnectionTest],
  )

  const handleAddCustom = useCallback(() => {
    closeCustomForm()
    setShowCustomForm(true)
  }, [closeCustomForm])

  const listLabels = useMemo(() => ({
    search: t('providerSettings.search'),
    searchSummary: t('providerSettings.searchSummary'),
    noSearchResults: t('providerSettings.noSearchResults'),
    addCustom: t('providerSettings.addCustom'),
  }), [t])

  const searchSummaryText = useMemo(
    () => t('providerSettings.searchSummary', {
      providers: filtered.length,
      models: matchedModelCount,
    }),
    [filtered.length, matchedModelCount, t],
  )

  const selectedEnvVariables = selected?.env.join(', ') ?? ''
  const detailLabels = useMemo(() => ({
    apiBaseUrl: t('providerSettings.apiBaseUrl'),
    apiBaseUrlPlaceholder: t('providerSettings.apiBaseUrlPlaceholder'),
    saveBaseUrl: t('providerSettings.saveBaseUrl'),
    resetBaseUrl: t('providerSettings.resetBaseUrl'),
    baseUrlSaved: t('providerSettings.baseUrlSaved'),
    apiKeyStorage: t('providerSettings.apiKeyStorage'),
    configuredKeyPlaceholder: t('providerSettings.configuredKeyPlaceholder'),
    enterApiKey: t('providerSettings.enterApiKey'),
    saveKey: t('providerSettings.saveKey'),
    delete: t('providerSettings.delete'),
    environmentVariables: t('providerSettings.environmentVariables', {
      variables: selectedEnvVariables,
    }),
    localNoApiKey: t('providerSettings.localNoApiKey'),
    apiDocumentation: t('providerSettings.apiDocumentation'),
  }), [selectedEnvVariables, t])

  const dialogRef = useModalDialog<HTMLDivElement>({ onClose })

  const renderDetailContent = () => {
    if (showCustomForm) {
      return (
        <CustomProviderWizard
          title={t('providerSettings.newCompatibleProvider')}
          labels={{
            name: t('providerSettings.name'),
            baseUrl: t('agentConfig.baseUrl'),
            apiKey: t('providerSettings.customApiKey'),
            testConnection: t('providerSettings.testConnection'),
            testingConnection: t('providerSettings.testingConnection'),
            modelsDetected: t('providerSettings.modelsDetected', { count: detectedModels.length }),
            defaultModel: t('providerSettings.defaultModel'),
            create: t('providerSettings.create'),
            cancel: t('providerSettings.cancel'),
          }}
          form={customForm}
          apiKey={customApiKey}
          detectedModels={detectedModels}
          testError={customTestError}
          isTesting={isTestingCustomConnection}
          isModelMenuOpen={isCustomModelMenuOpen}
          isCreating={isCreatingCustom}
          onFormChange={handleCustomFormChange}
          onApiKeyChange={(value) => {
            setCustomApiKey(value)
            resetCustomConnectionTest()
          }}
          onTest={() => void handleTestCustomConnection()}
          onModelMenuOpenChange={setIsCustomModelMenuOpen}
          onDefaultModelChange={(id) => patchCustomForm({ defaultModel: id })}
          onCreate={() => void handleSaveCustom()}
          onCancel={closeCustomForm}
        />
      )
    }

    if (selected) {
      return (
        <ProviderDetailPanel
          selected={selected}
          authStatus={authStatus}
          selectedId={selectedId}
          providerLink={providerLink}
          apiKeyError={apiKeyError}
          isSavingKey={isSavingKey}
          isResettingBaseURL={isResettingBaseURL}
          labels={detailLabels}
          onSaveBaseURL={handleSaveBaseURL}
          onResetBaseURL={handleResetBaseURL}
          onSaveKey={handleSaveKey}
          onDeleteKey={handleDeleteKey}
          onOpenLink={handleOpenLink}
        />
      )
    }

    return null
  }

  const modal = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="flex h-[82vh] w-full max-w-3xl flex-col rounded-2xl border border-border bg-card shadow-2xl outline-none"
        role="dialog"
        aria-modal="true"
        aria-label={t('providerSettings.title')}
      >
        <div className="flex items-center justify-between border-b p-3.5">
          <div className="flex items-center gap-2">
            <Key className="h-4 w-4" />
            <h2 className="font-semibold text-sm">{t('providerSettings.title')}</h2>
          </div>
          <Button variant="outline" size="sm" onClick={onClose}>{t('providerSettings.close')}</Button>
        </div>

        {authLoadFailed && (
          <LiveFeedback
            variant="error"
            data-testid="provider-auth-load-error"
            className="flex items-center justify-between gap-3 border-b border-destructive/20 bg-destructive/10 px-4 py-2 text-xs text-destructive"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t('providerSettings.authLoadFailed')}</span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="provider-auth-retry"
              className="h-7 shrink-0 border-destructive/30 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={isRetryingAuth}
              onClick={() => void handleRetryAuthLoad()}
            >
              {t('providerSettings.retry')}
            </Button>
          </LiveFeedback>
        )}

        <div className="flex flex-1 overflow-hidden">
          <ProviderListPanel
            listRef={listPanelRef}
            contentRef={listContentRef}
            width={listWidth}
            searchSummaryText={searchSummaryText}
            labels={listLabels}
            search={search}
            filtered={filtered}
            hasSearchQuery={hasSearchQuery}
            selectedId={selectedId}
            authStatus={authStatus}
            enabledProviderId={enabledProviderId}
            onSearchChange={setSearch}
            onSelect={handleSelectProvider}
            onToggleProvider={handleToggleProvider}
            onAddCustom={handleAddCustom}
          />

          <div
            role="separator"
            aria-orientation="vertical"
            tabIndex={0}
            data-testid="provider-list-resizer"
            onPointerDown={startListResize}
            className="group flex w-1.5 shrink-0 cursor-col-resize touch-none items-stretch justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <div className="w-0.5 bg-border transition-colors group-hover:bg-primary/40 group-active:bg-primary/60 group-data-[resizing=true]:bg-primary/60" />
          </div>

          <div className="min-w-0 flex-1 overflow-y-auto p-5">
            {renderDetailContent()}
          </div>
        </div>
      </div>
    </div>
  )

  return typeof document !== 'undefined' && document.body
    ? createPortal(modal, document.body)
    : modal
}
