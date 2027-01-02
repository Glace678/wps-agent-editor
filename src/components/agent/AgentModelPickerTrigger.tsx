import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useState,
  type ComponentType,
  type LazyExoticComponent,
  type ReactNode,
} from 'react'
import { ChevronDown } from 'lucide-react'
import { ProviderLogo } from '@/components/agent/ProviderLogo'
import { modelDisplayName } from '@/lib/agent-model'
import { useTranslation } from '@/lib/i18n/runtime'
import type { AgentModelPickerProps } from './AgentModelPicker'

type AgentModelPickerModule = Pick<typeof import('./AgentModelPicker'), 'AgentModelPicker'>
type AgentModelPickerLoader = () => Promise<AgentModelPickerModule>

let pickerLoader: AgentModelPickerLoader = () => import('./AgentModelPicker')
let cachedLazyPicker: LazyExoticComponent<ComponentType<AgentModelPickerProps>> | null = null

function getLazyAgentModelPicker(): LazyExoticComponent<ComponentType<AgentModelPickerProps>> {
  if (!cachedLazyPicker) {
    cachedLazyPicker = lazy(() =>
      pickerLoader()
        .then((mod) => ({ default: mod.AgentModelPicker }))
        .catch((error: unknown) => {
          cachedLazyPicker = null
          throw error
        }),
    )
  }
  return cachedLazyPicker
}

export function __setAgentModelPickerLoaderForTests(
  loader: AgentModelPickerLoader | null,
): void {
  pickerLoader = loader ?? (() => import('./AgentModelPicker'))
  cachedLazyPicker = null
}

interface ModelPickerErrorBoundaryProps {
  fallback: ReactNode
  onLoadError: (error: unknown) => void
  children: ReactNode
}

interface ModelPickerErrorBoundaryState {
  hasError: boolean
}

class ModelPickerErrorBoundary extends Component<
  ModelPickerErrorBoundaryProps,
  ModelPickerErrorBoundaryState
> {
  state: ModelPickerErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): ModelPickerErrorBoundaryState {
    return { hasError: true }
  }

  componentDidCatch(error: unknown): void {
    console.error('[AgentModelPickerTrigger] Failed to load AgentModelPicker:', error)
    this.props.onLoadError(error)
  }

  render(): ReactNode {
    if (this.state.hasError) {
      return this.props.fallback
    }
    return this.props.children
  }
}

export function AgentModelPickerTrigger(props: AgentModelPickerProps) {
  const { providerId, model, disabled, initialOpen = false } = props
  const { t } = useTranslation()
  const [activated, setActivated] = useState(initialOpen && !disabled)
  const [loadFailed, setLoadFailed] = useState(false)

  const modelLabel = modelDisplayName(providerId, model, []) || t('providerSettings.defaultModel')

  const handleActivate = useCallback(() => {
    if (disabled) {
      return
    }
    setLoadFailed(false)
    setActivated(true)
  }, [disabled])

  const handleLoadError = useCallback(() => {
    setActivated(false)
    setLoadFailed(true)
  }, [])

  const renderTriggerShell = (isLoading: boolean): ReactNode => (
    <div className="min-w-0 flex-1">
      <button
        type="button"
        className="flex h-6 w-full max-w-full items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
        onClick={isLoading ? undefined : handleActivate}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={false}
        aria-busy={isLoading || undefined}
        aria-label={t('agentUi.switchModel')}
        title={`${providerId} / ${modelLabel}`}
        data-testid="agent-model-picker-trigger"
      >
        <ProviderLogo
          providerId={providerId}
          providerName={providerId}
          className="h-4 w-4 rounded-[3px]"
          decorative
        />
        <span className="min-w-0 truncate">{modelLabel}</span>
        <ChevronDown className="h-3 w-3 shrink-0" />
      </button>
      {loadFailed && !isLoading && (
        <p
          className="mt-1 text-[11px] text-destructive"
          role="alert"
          data-testid="agent-model-picker-load-error"
        >
          {t('agentUi.modelSwitchFailed')}
        </p>
      )}
    </div>
  )

  if (!activated) {
    return renderTriggerShell(false)
  }

  const LazyAgentModelPicker = getLazyAgentModelPicker()
  const loadingFallback = renderTriggerShell(true)

  return (
    <ModelPickerErrorBoundary fallback={loadingFallback} onLoadError={handleLoadError}>
      <Suspense fallback={loadingFallback}>
        <LazyAgentModelPicker {...props} initialOpen />
      </Suspense>
    </ModelPickerErrorBoundary>
  )
}
