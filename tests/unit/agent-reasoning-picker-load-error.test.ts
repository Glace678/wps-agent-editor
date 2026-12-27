import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { AgentReasoningSelection } from '../../src/types/agent'
import type { ProviderDefinition } from '../../src/types/provider'

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1/',
})
const { window: jsdomWindow } = dom

Object.defineProperty(globalThis, 'window', { value: jsdomWindow, configurable: true, writable: true })
Object.defineProperty(globalThis, 'document', { value: jsdomWindow.document, configurable: true, writable: true })
Object.defineProperty(globalThis, 'navigator', { value: jsdomWindow.navigator, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: jsdomWindow.HTMLElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Element', { value: jsdomWindow.Element, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Node', { value: jsdomWindow.Node, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Event', { value: jsdomWindow.Event, configurable: true, writable: true })
Object.defineProperty(globalThis, 'KeyboardEvent', { value: jsdomWindow.KeyboardEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'MouseEvent', { value: jsdomWindow.MouseEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'CustomEvent', { value: jsdomWindow.CustomEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'getComputedStyle', {
  value: jsdomWindow.getComputedStyle.bind(jsdomWindow),
  configurable: true,
  writable: true,
})
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true })

const mockRaf = (cb: FrameRequestCallback): number => setTimeout(() => cb(16), 0) as unknown as number
const mockCancelRaf = (id: number): void => clearTimeout(id as unknown as ReturnType<typeof setTimeout>)
Object.defineProperty(globalThis, 'requestAnimationFrame', { value: mockRaf, configurable: true, writable: true })
Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: mockCancelRaf, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'requestAnimationFrame', { value: mockRaf, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'cancelAnimationFrame', { value: mockCancelRaf, configurable: true, writable: true })

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, 'ResizeObserver', { value: MockResizeObserver, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'ResizeObserver', { value: MockResizeObserver, configurable: true, writable: true })

const openAiProvider: ProviderDefinition = {
  id: 'openai',
  name: 'OpenAI',
  api: 'https://api.openai.com/v1',
  env: ['OPENAI_API_KEY'],
  npm: '@ai-sdk/openai',
  protocol: 'openai',
  models: [
    { id: 'gpt-5.2', name: 'GPT-5.2', reasoning: true },
    { id: 'gpt-4o', name: 'GPT-4o', reasoning: false },
  ],
}

async function runTests() {
  const React = await import('react')
  const { act } = React
  const { createRoot } = await import('react-dom/client')

  const { TooltipProvider } = await import('../../src/components/ui/tooltip')
  const { AgentReasoningPicker } = await import('../../src/components/agent/AgentReasoningPicker')
  const { desktopApi } = await import('../../src/platform')
  const { invalidateProviderCatalog } = await import('../../src/lib/provider-catalog-cache')
  const { t } = await import('../../src/lib/i18n/translate')

  const providersApi = desktopApi.providers as unknown as {
    get: (id: string) => Promise<ProviderDefinition | null>
  }
  const origProvidersGet = providersApi.get
  const origConsoleError = console.error

  const container = document.getElementById('root')!

  try {
    // -------------------------------------------------------------------------
    // Test 1: Rejected loadProviderById preserves saved selection & disables trigger
    // -------------------------------------------------------------------------
    {
      invalidateProviderCatalog()
      const loadFailure = new Error('transient provider catalog IPC failure')
      providersApi.get = async () => {
        throw loadFailure
      }

      const loggedErrors: unknown[][] = []
      console.error = (...args: unknown[]) => {
        loggedErrors.push(args)
      }

      const selectedValues: AgentReasoningSelection[] = []
      const onSelect = async (selection: AgentReasoningSelection) => {
        selectedValues.push(selection)
      }

      const root = createRoot(container)
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentReasoningPicker, {
              providerId: 'openai',
              model: 'gpt-5.2',
              value: { kind: 'effort', value: 'high' },
              disabled: false,
              onSelect,
            }),
          ),
        )
      })
      // Flush any trailing promise rejections/microtasks
      await act(async () => {
        await Promise.resolve()
      })

      assert.equal(
        selectedValues.length,
        0,
        'Rejected loadProviderById must not call onSelect to overwrite saved reasoning selection',
      )

      const trigger = container.querySelector('[data-testid="agent-reasoning-trigger"]') as HTMLButtonElement | null
      assert.ok(trigger, 'Reasoning trigger button should render')
      assert.equal(trigger.disabled, true, 'Trigger must remain disabled when provider load fails')

      const expectedHighLabel = t('agentUi.reasoningHigh')
      assert.equal(
        trigger.textContent?.trim(),
        expectedHighLabel,
        `Trigger label must preserve saved high effort ("${expectedHighLabel}"), got "${trigger.textContent?.trim()}"`,
      )

      assert.ok(
        loggedErrors.some((args) => args.includes(loadFailure)),
        'Provider load failure should be logged via console.error',
      )

      await act(async () => {
        root.unmount()
      })
      console.error = origConsoleError
      console.log('PASS  Rejected loadProviderById preserves saved reasoning selection and keeps trigger disabled')
    }

    // -------------------------------------------------------------------------
    // Test 2: Parent re-renders with new equal selection object do not re-trigger
    //         onSelect, while genuinely loaded unsupported model (gpt-4o) still
    //         normalizes to { kind: 'auto' }
    // -------------------------------------------------------------------------
    {
      invalidateProviderCatalog()
      providersApi.get = async (id: string) => (id === 'openai' ? openAiProvider : null)

      const selectedValues: AgentReasoningSelection[] = []
      const onSelect = async (selection: AgentReasoningSelection) => {
        selectedValues.push(selection)
      }

      const root = createRoot(container)
      // Mount with genuinely loaded unsupported model (gpt-4o) and stale high effort
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentReasoningPicker, {
              providerId: 'openai',
              model: 'gpt-4o',
              value: { kind: 'effort', value: 'high' },
              disabled: false,
              onSelect,
            }),
          ),
        )
      })
      await act(async () => {
        await Promise.resolve()
      })

      assert.equal(
        selectedValues.length,
        1,
        'Genuinely loaded unsupported model (gpt-4o) must normalize stale selection once',
      )
      assert.deepEqual(
        selectedValues[0],
        { kind: 'auto' },
        'Genuinely loaded unsupported model (gpt-4o) must normalize to { kind: "auto" }',
      )

      const trigger = container.querySelector('[data-testid="agent-reasoning-trigger"]') as HTMLButtonElement | null
      assert.ok(trigger, 'Reasoning trigger button should render for gpt-4o')
      assert.equal(trigger.disabled, true, 'Trigger must remain disabled for unsupported gpt-4o')

      // Re-render parent with a fresh object reference for the same { kind: 'effort', value: 'high' }
      // value and the same stable onSelect callback; memoized configuredSelection must prevent
      // re-running the normalization effect.
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentReasoningPicker, {
              providerId: 'openai',
              model: 'gpt-4o',
              value: { kind: 'effort', value: 'high' },
              disabled: false,
              onSelect,
            }),
          ),
        )
      })
      await act(async () => {
        await Promise.resolve()
      })

      assert.equal(
        selectedValues.length,
        1,
        'Parent re-render with new { kind: "effort", value: "high" } object reference must not re-trigger onSelect',
      )

      // Also verify supported model (gpt-5.2) with fresh object references never calls onSelect
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentReasoningPicker, {
              providerId: 'openai',
              model: 'gpt-5.2',
              value: { kind: 'effort', value: 'high' },
              disabled: false,
              onSelect,
            }),
          ),
        )
      })
      await act(async () => {
        root.render(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(AgentReasoningPicker, {
              providerId: 'openai',
              model: 'gpt-5.2',
              value: { kind: 'effort', value: 'high' },
              disabled: false,
              onSelect,
            }),
          ),
        )
      })
      assert.equal(
        selectedValues.length,
        1,
        'Supported model re-renders with new { kind: "effort", value: "high" } object reference must not call onSelect',
      )

      await act(async () => {
        root.unmount()
      })
      console.log('PASS  Memoized configuredSelection prevents duplicate onSelect while gpt-4o normalizes to auto')
    }
  } finally {
    providersApi.get = origProvidersGet
    console.error = origConsoleError
  }
}

runTests().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
