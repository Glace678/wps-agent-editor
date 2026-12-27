import assert from 'node:assert/strict'
import Module from 'node:module'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import type { Root } from 'react-dom/client'
import type {
  AuthStatus,
  CustomProviderConfig,
  CustomProviderConnectionTestResult,
  ProviderDefinition,
} from '../../src/types/provider'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true

interface WizardPropsSnapshot {
  onFormChange: (next: Partial<CustomProviderConfig>) => void
  isTesting: boolean
  isModelMenuOpen: boolean
  detectedModels: Array<{ id: string; name: string }>
  testError: string
  form: Partial<CustomProviderConfig>
}

let latestWizardProps: WizardPropsSnapshot | null = null

const moduleInternals = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
const origLoad = moduleInternals._load
const wrappedExportsCache = new WeakMap<object, object>()

moduleInternals._load = function instrumentedLoad(request: string, parent: unknown, isMain: boolean) {
  if (
    request === '@/lib/provider-logos'
    || request.endsWith('/lib/provider-logos')
    || request.endsWith('/lib/provider-logos.ts')
  ) {
    return {
      resolveProviderLogoAsset: () => null,
      loadProviderLogoAsset: async () => null,
    }
  }

  if (request === '@radix-ui/react-dropdown-menu') {
    const OpenContext = React.createContext(false)
    return {
      Root: ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
        React.createElement(OpenContext.Provider, { value: Boolean(open) }, children),
      Trigger: ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children),
      Portal: ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children),
      Content: ({
        children,
        align: _align,
        sideOffset: _sideOffset,
        ...rest
      }: {
        children?: React.ReactNode
        align?: unknown
        sideOffset?: unknown
        [key: string]: unknown
      }) => {
        const open = React.useContext(OpenContext)
        return open ? React.createElement('div', rest, children) : null
      },
      Item: ({ children, onSelect, ...rest }: { children?: React.ReactNode; onSelect?: () => void; [key: string]: unknown }) =>
        React.createElement('div', { ...rest, onClick: () => onSelect?.() }, children),
    }
  }

  const loaded = origLoad.call(this, request, parent, isMain)
  if (!loaded || typeof loaded !== 'object') return loaded

  if (
    request.endsWith('/CustomProviderWizard')
    || request.endsWith('/CustomProviderWizard.tsx')
    || request === './provider-settings/CustomProviderWizard'
  ) {
    const cached = wrappedExportsCache.get(loaded)
    if (cached) return cached
    const origWizard = (loaded as { CustomProviderWizard?: (props: WizardPropsSnapshot) => unknown }).CustomProviderWizard
    if (typeof origWizard === 'function') {
      const wrapped = {
        ...loaded,
        CustomProviderWizard(props: WizardPropsSnapshot) {
          latestWizardProps = props
          return origWizard(props)
        },
      }
      wrappedExportsCache.set(loaded, wrapped)
      return wrapped
    }
  }

  return loaded
}

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const { window } = dom
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Node: window.Node,
    Element: window.Element,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MouseEvent: window.MouseEvent,
    KeyboardEvent: window.KeyboardEvent,
    PointerEvent: window.MouseEvent,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    localStorage: window.localStorage,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    ResizeObserver: class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  })
  Object.defineProperty(globalThis, 'navigator', {
    value: window.navigator,
    configurable: true,
  })
  return dom
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')
  descriptor?.set?.call(input, value)
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
  input.dispatchEvent(new window.Event('change', { bubbles: true }))
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function main() {
  const dom = setupDom()
  const { createRoot } = await import('react-dom/client')
  const { desktopApi } = await import('../../src/platform')
  const { ProviderSettings } = await import('../../src/components/agent/ProviderSettings')

  const baseProviders: ProviderDefinition[] = [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      api: 'https://api.deepseek.com/v1',
      env: ['DEEPSEEK_API_KEY'],
      npm: '@ai-sdk/openai-compatible',
      protocol: 'openai-compatible',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
    },
  ]

  let testConnectionHandler: (
    baseURL: string,
    apiKey: string,
  ) => Promise<CustomProviderConnectionTestResult> = async () => ({
    success: true,
    models: [],
  })

  desktopApi.providers.list = async () => baseProviders.map((p) => ({ ...p }))
  desktopApi.providers.auth.getAll = async () => ({} as Record<string, AuthStatus>)
  desktopApi.providers.custom.testConnection = async (baseURL: string, apiKey: string) =>
    testConnectionHandler(baseURL, apiKey)

  const mountWizard = async (): Promise<{ container: HTMLDivElement; root: Root }> => {
    latestWizardProps = null
    const container = dom.window.document.createElement('div')
    dom.window.document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(React.createElement(ProviderSettings, { onClose: () => {} }))
      await flushMicrotasks(12)
    })

    const addCustomBtn = dom.window.document.querySelector<HTMLButtonElement>('[data-testid="add-custom-provider"]')
    assert.ok(addCustomBtn, 'add-custom-provider button should render')
    await act(async () => {
      addCustomBtn.click()
      await flushMicrotasks(4)
    })

    assert.ok(latestWizardProps, 'CustomProviderWizard should be mounted')
    return { container, root }
  }

  const unmountWizard = async (container: HTMLDivElement, root: Root): Promise<void> => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }

  const getBaseUrlInput = () =>
    dom.window.document.querySelector<HTMLInputElement>('[data-testid="custom-provider-base-url"]')!
  const getApiKeyInput = () =>
    dom.window.document.querySelector<HTMLInputElement>('[data-testid="custom-provider-api-key"]')!
  const getTestButton = () =>
    dom.window.document.querySelector<HTMLButtonElement>('[data-testid="custom-provider-test-connection"]')!
  const getDefaultModelInput = () =>
    dom.window.document.querySelector<HTMLInputElement>('[data-testid="custom-provider-default-model"]')
  const getDetectedBadge = () =>
    dom.window.document.querySelector('[data-testid="custom-provider-models-detected"]')
  const getModelPicker = () =>
    dom.window.document.querySelector('[data-testid="custom-provider-model-picker"]')
  const getTestError = () =>
    dom.window.document.querySelector('[data-testid="custom-provider-test-error"]')
  const getNameInput = () => {
    const baseUrlInput = getBaseUrlInput()
    const inputs = Array.from(baseUrlInput.parentElement?.querySelectorAll('input') ?? [])
    assert.ok(inputs.length >= 1, 'name input should exist before baseURL input')
    return inputs[0] as HTMLInputElement
  }

  // Case 1: Editing baseURL after a successful test clears detectedModels, restores manual default model input,
  // and preserves a user-typed defaultModel.
  {
    const { container, root } = await mountWizard()
    testConnectionHandler = async () => ({
      success: true,
      models: [{ id: 'endpoint-a-model', name: 'Endpoint A Model' }],
    })

    await act(async () => {
      setNativeInputValue(getBaseUrlInput(), 'https://endpoint-a.example.com/v1')
      setNativeInputValue(getApiKeyInput(), 'sk-test-a')
    })

    await act(async () => {
      getTestButton().click()
      await flushMicrotasks(8)
    })

    assert.ok(getDetectedBadge(), 'detected models badge should show after successful test')
    assert.ok(getModelPicker(), 'model picker should show when detectedModels is non-empty')
    assert.equal(Boolean(getDefaultModelInput()), false, 'manual default model input should be hidden when detectedModels is non-empty')
    assert.equal(latestWizardProps?.isModelMenuOpen, true, 'model menu should open after successful test')

    await act(async () => {
      setNativeInputValue(getBaseUrlInput(), 'https://endpoint-b.example.com/v1')
    })

    assert.equal(Boolean(getDetectedBadge()), false, 'editing baseURL must clear detectedModels badge')
    assert.equal(Boolean(getModelPicker()), false, 'editing baseURL must hide stale model picker')
    assert.equal(latestWizardProps?.detectedModels.length, 0, 'editing baseURL must clear detectedModels')
    assert.equal(latestWizardProps?.isModelMenuOpen, false, 'editing baseURL must close model menu')
    const restoredInput = getDefaultModelInput()
    assert.ok(restoredInput, 'editing baseURL must restore custom-provider-default-model manual input')

    // User types a custom model name and edits baseURL again: custom defaultModel must not be cleared.
    await act(async () => {
      setNativeInputValue(restoredInput, 'my-custom-model')
    })
    await act(async () => {
      setNativeInputValue(getBaseUrlInput(), 'https://endpoint-c.example.com/v1')
    })
    assert.equal(
      getDefaultModelInput()?.value,
      'my-custom-model',
      'editing baseURL must preserve user-typed defaultModel',
    )

    await unmountWizard(container, root)
  }

  // Case 2: Editing baseURL while a connection test is in-flight cancels loading and discards late success.
  {
    const { container, root } = await mountWizard()
    const deferred = createDeferred<CustomProviderConnectionTestResult>()
    testConnectionHandler = () => deferred.promise

    await act(async () => {
      setNativeInputValue(getBaseUrlInput(), 'https://endpoint-a.example.com/v1')
      setNativeInputValue(getApiKeyInput(), 'sk-test-a')
      setNativeInputValue(getDefaultModelInput()!, 'my-manual-model')
    })

    await act(async () => {
      getTestButton().click()
      await flushMicrotasks(4)
    })
    assert.equal(latestWizardProps?.isTesting, true, 'connection test should be in-flight')

    await act(async () => {
      setNativeInputValue(getBaseUrlInput(), 'https://endpoint-b.example.com/v1')
    })
    assert.equal(latestWizardProps?.isTesting, false, 'editing baseURL must clear isTestingCustomConnection')

    // Late response from Endpoint A arrives after switching to Endpoint B.
    await act(async () => {
      deferred.resolve({
        success: true,
        models: [{ id: 'endpoint-a-model', name: 'Endpoint A Model' }],
      })
      await flushMicrotasks(8)
    })

    assert.equal(latestWizardProps?.detectedModels.length, 0, 'late response from previous baseURL must be discarded')
    assert.equal(Boolean(getDetectedBadge()), false, 'late response must not show detected models badge')
    assert.ok(getDefaultModelInput(), 'manual default model input must stay visible after late response')
    assert.equal(
      getDefaultModelInput()?.value,
      'my-manual-model',
      'late response from previous baseURL must not overwrite defaultModel',
    )

    await unmountWizard(container, root)
  }

  // Case 3: Editing baseURL while a connection test is in-flight discards late error/rejection.
  {
    const { container, root } = await mountWizard()
    const deferred = createDeferred<CustomProviderConnectionTestResult>()
    testConnectionHandler = () => deferred.promise

    await act(async () => {
      setNativeInputValue(getBaseUrlInput(), 'https://endpoint-a.example.com/v1')
      setNativeInputValue(getApiKeyInput(), 'sk-test-a')
    })

    await act(async () => {
      getTestButton().click()
      await flushMicrotasks(4)
    })

    await act(async () => {
      setNativeInputValue(getBaseUrlInput(), 'https://endpoint-b.example.com/v1')
    })

    await act(async () => {
      deferred.reject(new Error('network timeout'))
      await flushMicrotasks(8)
    })

    assert.equal(Boolean(getTestError()), false, 'late rejection from previous baseURL must not set customTestError')
    assert.equal(latestWizardProps?.testError, '', 'testError must remain empty after stale rejection')

    await unmountWizard(container, root)
  }

  // Case 4: Editing protocol clears detectedModels, restores manual input, and discards late responses.
  {
    const { container, root } = await mountWizard()
    testConnectionHandler = async () => ({
      success: true,
      models: [{ id: 'openai-compat-model', name: 'OpenAI Compat Model' }],
    })

    await act(async () => {
      setNativeInputValue(getBaseUrlInput(), 'https://endpoint-a.example.com/v1')
      setNativeInputValue(getApiKeyInput(), 'sk-test-a')
    })

    await act(async () => {
      getTestButton().click()
      await flushMicrotasks(8)
    })
    assert.equal(latestWizardProps?.detectedModels.length, 1)
    assert.equal(Boolean(getDefaultModelInput()), false)

    await act(async () => {
      latestWizardProps?.onFormChange({ protocol: 'anthropic' })
    })
    assert.equal(latestWizardProps?.detectedModels.length, 0, 'editing protocol must clear detectedModels')
    assert.equal(latestWizardProps?.isModelMenuOpen, false, 'editing protocol must close model menu')
    assert.ok(getDefaultModelInput(), 'editing protocol must restore custom-provider-default-model')

    // In-flight test discarded on protocol change.
    const deferred = createDeferred<CustomProviderConnectionTestResult>()
    testConnectionHandler = () => deferred.promise

    await act(async () => {
      setNativeInputValue(getDefaultModelInput()!, 'claude-manual')
      getTestButton().click()
      await flushMicrotasks(4)
    })
    assert.equal(latestWizardProps?.isTesting, true)

    await act(async () => {
      latestWizardProps?.onFormChange({ protocol: 'openai' })
    })
    assert.equal(latestWizardProps?.isTesting, false, 'editing protocol must cancel active test loading state')

    await act(async () => {
      deferred.resolve({
        success: true,
        models: [{ id: 'stale-protocol-model', name: 'Stale Protocol Model' }],
      })
      await flushMicrotasks(8)
    })
    assert.equal(latestWizardProps?.detectedModels.length, 0, 'late response from previous protocol must be discarded')
    assert.equal(getDefaultModelInput()?.value, 'claude-manual', 'late response must not overwrite defaultModel')

    await unmountWizard(container, root)
  }

  // Case 5 (Guard): Editing name or defaultModel does NOT clear detectedModels or cancel an active connection test.
  {
    const { container, root } = await mountWizard()
    testConnectionHandler = async () => ({
      success: true,
      models: [
        { id: 'model-1', name: 'Model 1' },
        { id: 'model-2', name: 'Model 2' },
      ],
    })

    await act(async () => {
      setNativeInputValue(getBaseUrlInput(), 'https://endpoint-a.example.com/v1')
      setNativeInputValue(getApiKeyInput(), 'sk-test-a')
    })

    await act(async () => {
      getTestButton().click()
      await flushMicrotasks(8)
    })
    assert.equal(latestWizardProps?.detectedModels.length, 2)

    await act(async () => {
      setNativeInputValue(getNameInput(), 'My Custom Provider')
    })
    assert.equal(latestWizardProps?.detectedModels.length, 2, 'editing name must not clear detectedModels')
    assert.ok(getDetectedBadge(), 'editing name must keep detected models badge visible')

    await act(async () => {
      latestWizardProps?.onFormChange({ defaultModel: 'model-2' })
    })
    assert.equal(latestWizardProps?.detectedModels.length, 2, 'editing defaultModel must not clear detectedModels')
    assert.equal(latestWizardProps?.form.defaultModel, 'model-2')

    // Start a new active connection test, then edit name and defaultModel while in-flight.
    const deferred = createDeferred<CustomProviderConnectionTestResult>()
    testConnectionHandler = () => deferred.promise

    await act(async () => {
      getTestButton().click()
      await flushMicrotasks(4)
    })
    assert.equal(latestWizardProps?.isTesting, true)

    await act(async () => {
      setNativeInputValue(getNameInput(), 'Renamed While Testing')
      latestWizardProps?.onFormChange({ defaultModel: 'custom-in-flight-model' })
    })
    assert.equal(latestWizardProps?.isTesting, true, 'editing name or defaultModel must not cancel active connection test')

    await act(async () => {
      deferred.resolve({
        success: true,
        models: [{ id: 'fresh-model', name: 'Fresh Model' }],
      })
      await flushMicrotasks(8)
    })
    assert.equal(latestWizardProps?.isTesting, false)
    assert.equal(latestWizardProps?.detectedModels.length, 1, 'active connection test should still complete after name/defaultModel edits')
    assert.equal(latestWizardProps?.detectedModels[0]?.id, 'fresh-model')

    await unmountWizard(container, root)
  }

  dom.window.close()
  console.log('provider-settings-baseurl-reset tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
