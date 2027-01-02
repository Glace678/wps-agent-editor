/**
 * Regression test for AgentModelPicker:
 * 1. Unconditional local Ollama discovery regardless of the active provider,
 *    with try/catch isolation so an offline Ollama daemon never blocks cloud providers.
 * 2. Custom provider `custom-<uuid>/` model prefix normalization for matching,
 *    deduplication, selection checks, and display labels.
 * 3. Fixed-height virtualized listbox (bounded DOM node count on 500-model list)
 *    and rAF-throttled scroll handling with cleanup.
 * 4. Full-list keyboard navigation (ArrowDown, ArrowUp, Home, End past index 80).
 * 5. Portal mounting into document.body outside overflow-hidden ancestors,
 *    computePopoverPosition fixed coordinates, and outside pointer dismissal.
 * 6. Focus restoration to triggerRef on selection, re-selection, and Escape,
 *    error preservation when onSelect rejects, and cancelled rAF handles on close/unmount.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import * as realAgentModel from '../src/lib/agent-model'
import * as realProviderSearch from '../src/lib/provider-search'
import * as realUsePopover from '../src/hooks/use-popover'
import type { AuthStatus, ProviderDefinition } from '../src/types/provider'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pickerSource = fs.readFileSync(
  path.join(root, 'src/components/agent/AgentModelPicker.tsx'),
  'utf8',
)

let passed = 0
async function runTest(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

interface RafController {
  requestAnimationFrame: (cb: (ts: number) => void) => number
  cancelAnimationFrame: (id: number) => void
  flush: (limit?: number) => number
  flushOnce: () => number
  resetCounts: () => void
  readonly pendingCount: number
  readonly scheduledCount: number
  readonly cancelledCount: number
}

function createRafController(): RafController {
  let nextId = 1
  const pending = new Map<number, (ts: number) => void>()
  let scheduledCount = 0
  let cancelledCount = 0

  return {
    requestAnimationFrame(cb) {
      const id = nextId++
      scheduledCount += 1
      pending.set(id, cb)
      return id
    },
    cancelAnimationFrame(id) {
      if (pending.delete(id)) {
        cancelledCount += 1
      }
    },
    flush(limit = 10) {
      let executed = 0
      for (let pass = 0; pass < limit && pending.size > 0; pass += 1) {
        const batch = [...pending.entries()]
        pending.clear()
        for (const [, cb] of batch) {
          executed += 1
          cb(16 * (pass + 1))
        }
      }
      return executed
    },
    flushOnce() {
      const batch = [...pending.entries()]
      pending.clear()
      for (const [, cb] of batch) {
        cb(16)
      }
      return batch.length
    },
    resetCounts() {
      scheduledCount = 0
      cancelledCount = 0
    },
    get pendingCount() {
      return pending.size
    },
    get scheduledCount() {
      return scheduledCount
    },
    get cancelledCount() {
      return cancelledCount
    },
  }
}

function buildLargeProviderList(providerCount = 10, modelsPerProvider = 50): ProviderDefinition[] {
  const providers: ProviderDefinition[] = []
  for (let p = 0; p < providerCount; p += 1) {
    const providerId = `provider-${String(p).padStart(2, '0')}`
    const models = []
    for (let m = 0; m < modelsPerProvider; m += 1) {
      const modelId = `model-${String(p * modelsPerProvider + m).padStart(3, '0')}`
      models.push({ id: modelId, name: `Model ${p * modelsPerProvider + m}` })
    }
    providers.push({
      id: providerId,
      name: `Provider ${p}`,
      api: `https://${providerId}.example.com/v1`,
      npm: '@ai-sdk/openai-compatible',
      env: [],
      protocol: 'openai-compatible',
      models,
    })
  }
  return providers
}

interface CompiledPickerModule {
  AgentModelPicker: React.ComponentType<{
    providerId: string
    model: string
    disabled: boolean
    initialOpen?: boolean
    onSelect: (providerId: string, model: string) => Promise<void>
    onConfigureProviders: () => void
    onEditAgent: () => void
  }>
  flattenModelGroups: (groups: ReadonlyArray<{ provider: ProviderDefinition; models: ProviderDefinition['models'] }>) => {
    rows: Array<{ kind: 'header' | 'option'; top: number; height: number; optionIndex?: number }>
    optionRows: Array<{ kind: 'option'; optionIndex: number; top: number; height: number }>
    totalHeight: number
  }
  computeVirtualRange: (
    rows: ReadonlyArray<{ top: number; height: number }>,
    totalHeight: number,
    scrollTop: number,
    viewportHeight: number,
    overscan?: number,
  ) => {
    startIndex: number
    endIndex: number
    topSpacerHeight: number
    bottomSpacerHeight: number
  }
}

interface PickerHarnessEnv {
  providers: ProviderDefinition[]
  authStatus: Record<string, AuthStatus>
}

let cachedPickerBundleCode: string | null = null
const GLOBAL_HARNESS_KEY = '__AGENT_MODEL_PICKER_DOM_TEST_ENV__'

async function compilePickerModule(): Promise<CompiledPickerModule> {
  if (!cachedPickerBundleCode) {
    const mockPlugin: esbuild.Plugin = {
      name: 'agent-model-picker-dom-test-mocks',
      setup(build) {
        const shims: Record<string, string> = {
          react: `const m = globalThis.${GLOBAL_HARNESS_KEY}.react; export const { useState, useMemo, useCallback, useRef, useEffect, useLayoutEffect, createElement, Fragment } = m; export default m;`,
          'react/jsx-runtime': `const m = globalThis.${GLOBAL_HARNESS_KEY}.jsxRuntime; export const { jsx, jsxs, Fragment } = m;`,
          'react-dom': `const m = globalThis.${GLOBAL_HARNESS_KEY}.reactDom; export const { createPortal } = m; export default m;`,
          'lucide-react': `
            const React = globalThis.${GLOBAL_HARNESS_KEY}.react;
            const Icon = (props) => React.createElement('svg', props);
            export const Check = Icon;
            export const ChevronDown = Icon;
            export const Loader2 = Icon;
            export const Plus = Icon;
            export const Search = Icon;
            export const SlidersHorizontal = Icon;
          `,
          '@/platform': `export const desktopApi = globalThis.${GLOBAL_HARNESS_KEY}.desktopApi;`,
          '@/hooks/use-popover': `export const { computePopoverPosition, isTriggerVisibleInViewport } = globalThis.${GLOBAL_HARNESS_KEY}.usePopover;`,
          '@/platform/desktop': `export const onProviderCatalogMutated = () => () => {};`,
          '@/lib/cache-lifecycle': `export const registerCacheEvictionParticipant = () => () => {};`,
          '@/lib/ime': `export const isImeComposing = () => false; export const ensureImeCompositionTracking = () => null;`,
          '@/lib/agent-model': `export const { modelDisplayName, stripCustomPrefix } = globalThis.${GLOBAL_HARNESS_KEY}.agentModel;`,
          '@/lib/provider-catalog-cache': `export const loadProviderCatalog = () => globalThis.${GLOBAL_HARNESS_KEY}.loadProviderCatalog();`,
          '@/lib/provider-search': `export const { createProviderSearchIndex, searchProviderIndex, searchProviders } = globalThis.${GLOBAL_HARNESS_KEY}.providerSearch;`,
          '@/lib/i18n/runtime': `export const useTranslation = () => ({ language: 'en', t: (key) => key });`,
          '@/components/agent/ProviderLogo': `
            const React = globalThis.${GLOBAL_HARNESS_KEY}.react;
            export const ProviderLogo = (props) => React.createElement('span', { className: props.className });
          `,
          '@/components/ui/tooltip': `
            export const Tooltip = ({ children }) => children ?? null;
            export const TooltipTrigger = ({ children }) => children ?? null;
            export const TooltipContent = () => null;
          `,
        }

        for (const specifier of Object.keys(shims)) {
          const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          build.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({
            path: specifier,
            namespace: 'picker-dom-mock',
          }))
        }
        build.onLoad({ filter: /.*/, namespace: 'picker-dom-mock' }, (args) => ({
          contents: shims[args.path],
          loader: 'js',
        }))
      },
    }

    const result = await esbuild.build({
      entryPoints: [path.join(root, 'src/components/agent/AgentModelPicker.tsx')],
      bundle: true,
      write: false,
      format: 'esm',
      jsx: 'automatic',
      platform: 'node',
      plugins: [mockPlugin],
    })
    cachedPickerBundleCode = result.outputFiles[0].text
  }

  const moduleUrl = `data:text/javascript;base64,${Buffer.from(cachedPickerBundleCode, 'utf8').toString('base64')}`
  return await import(moduleUrl) as CompiledPickerModule
}

interface DomHarness {
  dom: InstanceType<typeof JSDOM>
  raf: RafController
  mod: CompiledPickerModule
  openPicker: () => Promise<void>
  flushMicrotasks: (rounds?: number) => Promise<void>
  unmount: () => Promise<void>
  getTrigger: () => any
  getDialog: () => any
  getListbox: () => any
  getSearchInput: () => any
  getOptions: () => any[]
}

async function withDomHarness(
  options: {
    providers: ProviderDefinition[]
    providerId?: string
    model?: string
    initialOpen?: boolean
    onSelect?: (providerId: string, model: string) => Promise<void>
  },
  fn: (h: DomHarness) => Promise<void>,
) {
  const dom = new JSDOM(
    '<div id="clip-ancestor" class="overflow-hidden" style="overflow:hidden;height:40px;"><div id="host"></div></div><button id="outside-button" type="button">Outside</button>',
    { url: 'http://localhost/' },
  )
  const raf = createRafController()
  dom.window.requestAnimationFrame = raf.requestAnimationFrame as unknown as typeof dom.window.requestAnimationFrame
  dom.window.cancelAnimationFrame = raf.cancelAnimationFrame as unknown as typeof dom.window.cancelAnimationFrame
  Object.defineProperty(dom.window, 'innerWidth', { value: 1280, configurable: true })
  Object.defineProperty(dom.window, 'innerHeight', { value: 800, configurable: true })

  const envState: PickerHarnessEnv = {
    providers: options.providers,
    authStatus: Object.fromEntries(
      options.providers.map((p) => [p.id, { configured: true, type: 'api' } as AuthStatus]),
    ),
  }

  const globalEnv: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    requestAnimationFrame: raf.requestAnimationFrame,
    cancelAnimationFrame: raf.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }

  const saved = Object.entries(globalEnv).map(([key, value]) => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, desc] as const
  })

  const ReactDom = await import('react-dom')
  const jsxRuntime = await import('react/jsx-runtime')
  const { createRoot } = await import('react-dom/client')
  const prevHarnessDesc = Object.getOwnPropertyDescriptor(globalThis, GLOBAL_HARNESS_KEY)
  Object.defineProperty(globalThis, GLOBAL_HARNESS_KEY, {
    configurable: true,
    writable: true,
    value: {
      react: React,
      reactDom: ReactDom,
      jsxRuntime,
      usePopover: realUsePopover,
      agentModel: realAgentModel,
      providerSearch: realProviderSearch,
      loadProviderCatalog: async () => envState.providers,
      desktopApi: {
        providers: {
          auth: { getAll: async () => envState.authStatus },
          detectOllama: async () => ({ available: false, models: [] as string[] }),
        },
      },
    },
  })

  const mod = await compilePickerModule()
  const host = dom.window.document.getElementById('host')!
  const root = createRoot(host)
  let unmounted = false

  const unmount = async () => {
    if (!unmounted) {
      unmounted = true
      await React.act(async () => {
        root.unmount()
      })
    }
  }

  const flushMicrotasks = async (rounds = 4) => {
    for (let i = 0; i < rounds; i += 1) {
      await React.act(async () => {
        await new Promise((resolve) => setImmediate(resolve))
      })
    }
  }

  const getTrigger = () => dom.window.document.querySelector('[data-testid="agent-model-picker-trigger"]') as any
  const getDialog = () => dom.window.document.querySelector('[data-testid="agent-model-picker"]') as any
  const getListbox = () => dom.window.document.querySelector('[role="listbox"]') as any
  const getSearchInput = () => dom.window.document.querySelector('[data-testid="agent-model-search"]') as any
  const getOptions = () => [...dom.window.document.querySelectorAll('[role="option"]')] as any[]

  const patchTriggerRect = () => {
    const trigger = getTrigger()
    if (trigger) {
      trigger.getBoundingClientRect = () => ({
        left: 24,
        top: 720,
        right: 224,
        bottom: 744,
        width: 200,
        height: 24,
      })
    }
  }

  try {
    await React.act(async () => {
      root.render(
        React.createElement(mod.AgentModelPicker, {
          providerId: options.providerId ?? options.providers[0].id,
          model: options.model ?? options.providers[0].models[0].id,
          disabled: false,
          initialOpen: options.initialOpen,
          onSelect: options.onSelect ?? (async () => {}),
          onConfigureProviders: () => {},
          onEditAgent: () => {},
        }),
      )
    })
    patchTriggerRect()

    const openPicker = async () => {
      await React.act(async () => {
        getTrigger().click()
      })
      await flushMicrotasks()
      await React.act(async () => {
        raf.flush()
      })
      const listbox = getListbox()
      if (listbox) {
        Object.defineProperty(listbox, 'clientHeight', { value: 320, configurable: true })
      }
    }

    await fn({
      dom,
      raf,
      mod,
      openPicker,
      flushMicrotasks,
      unmount,
      getTrigger,
      getDialog,
      getListbox,
      getSearchInput,
      getOptions,
    })
  } finally {
    await unmount()
    if (prevHarnessDesc) Object.defineProperty(globalThis, GLOBAL_HARNESS_KEY, prevHarnessDesc)
    else delete (globalThis as Record<string, unknown>)[GLOBAL_HARNESS_KEY]
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
}

async function main() {
  await runTest('detectOllama is not gated on active providerId === "ollama"', () => {
    assert.doesNotMatch(
      pickerSource,
      /providerId\s*===\s*['"]ollama['"]/,
      'Ollama discovery must run even when the active agent uses a cloud provider',
    )
    assert.match(
      pickerSource,
      /configured\.find\(\s*\(provider\)\s*=>\s*provider\.id\s*===\s*['"]ollama['"]\s*&&\s*provider\.models\.length\s*===\s*0,?\s*\)/,
      'Should find any configured Ollama provider with an empty model list',
    )
    assert.match(
      pickerSource,
      /try\s*\{[\s\S]*?desktopApi\.providers\.detectOllama\(ollama\.api\)[\s\S]*?\}\s*catch\s*\{/,
      'detectOllama must stay wrapped in try/catch so offline Ollama never blocks cloud providers',
    )
  })

  await runTest('imports and uses stripCustomPrefix and modelDisplayName for matching and labels', () => {
    assert.match(
      pickerSource,
      /import\s*\{[^}]*\bmodelDisplayName\b[^}]*\bstripCustomPrefix\b[^}]*\}\s*from\s*['"]@\/lib\/agent-model['"]|import\s*\{[^}]*\bstripCustomPrefix\b[^}]*\bmodelDisplayName\b[^}]*\}\s*from\s*['"]@\/lib\/agent-model['"]/,
      'Must import stripCustomPrefix and modelDisplayName from @/lib/agent-model',
    )
    assert.match(
      pickerSource,
      /const normalizedModel = stripCustomPrefix\(model\)/,
      'Must normalize the active model prop with stripCustomPrefix',
    )
    assert.match(
      pickerSource,
      /provider\.models\.some\(\(item\) => stripCustomPrefix\(item\.id\) === normalizedModel\)/,
      'searchableProviders must deduplicate using normalized model IDs',
    )
    assert.match(
      pickerSource,
      /selectedProvider\?\.models\.find\(\(item\) => stripCustomPrefix\(item\.id\) === normalizedModel\)/,
      'selectedModel must match using normalized model IDs',
    )
    assert.match(
      pickerSource,
      /nextProviderId === providerId && stripCustomPrefix\(nextModel\) === normalizedModel/,
      'handleSelect must compare normalized model IDs for the no-op check',
    )
    assert.match(
      pickerSource,
      /(?:group|row)\.provider\.id === providerId[\s\S]{0,80}stripCustomPrefix\(item\.id\) === normalizedModel/,
      'Option row selected state must compare normalized model IDs',
    )
    assert.match(
      pickerSource,
      /modelDisplayName\(providerId, model, searchableProviders\)[\s\S]{0,80}t\('providerSettings\.defaultModel'\)/,
      'modelLabel must format via modelDisplayName and fall back to defaultModel when empty',
    )
  })

  await runTest('Ollama models discovered from a cloud active provider appear alongside cloud providers', () => {
    const cloudProvider: ProviderDefinition = {
      id: 'deepseek',
      name: 'DeepSeek',
      api: 'https://api.deepseek.com/v1',
      npm: '@ai-sdk/openai-compatible',
      env: ['DEEPSEEK_API_KEY'],
      protocol: 'openai-compatible',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
    }
    const ollamaProvider: ProviderDefinition = {
      id: 'ollama',
      name: 'Ollama',
      api: 'http://127.0.0.1:11434/v1',
      npm: '@ai-sdk/openai-compatible',
      env: [],
      protocol: 'openai-compatible',
      isLocal: true,
      models: [],
    }

    const configured = [cloudProvider, ollamaProvider]
    const ollama = configured.find((p) => p.id === 'ollama' && p.models.length === 0)
    assert.ok(ollama, 'Ollama with empty models should be found regardless of active provider')

    const discovered = configured.map((p) => (
      p.id === 'ollama'
        ? { ...p, models: ['llama3.2:latest', 'qwen2.5:7b'].map((id) => ({ id, name: id })) }
        : p
    ))

    const groups = realProviderSearch.searchProviders(discovered, '', 'en', { scope: 'provider-names-and-models' })
      .map((result) => ({
        provider: result.provider,
        models: result.matchedModels.length > 0 ? result.matchedModels : result.provider.models,
      }))
      .filter((group) => group.models.length > 0)

    assert.deepEqual(
      groups.map((g) => g.provider.id),
      ['deepseek', 'ollama'],
      'Both cloud provider and discovered Ollama provider should render in picker groups',
    )
    assert.deepEqual(
      groups[1].models.map((m) => m.id),
      ['llama3.2:latest', 'qwen2.5:7b'],
    )

    const offlineGroups = realProviderSearch.searchProviders(configured, '', 'en', { scope: 'provider-names-and-models' })
      .map((result) => ({
        provider: result.provider,
        models: result.matchedModels.length > 0 ? result.matchedModels : result.provider.models,
      }))
      .filter((group) => group.models.length > 0)
    assert.deepEqual(offlineGroups.map((g) => g.provider.id), ['deepseek'])
  })

  await runTest('custom-<uuid>/ model IDs deduplicate, match selection, and hide raw UUID prefixes', () => {
    const customProviderId = 'custom-01234567-89ab-cdef-0123-456789abcdef'
    const prefixedModel = `${customProviderId}/doubao-pro`
    const customProvider: ProviderDefinition = {
      id: customProviderId,
      name: 'My Gateway',
      api: 'https://gateway.example.com/v1',
      npm: '@ai-sdk/openai-compatible',
      env: [],
      protocol: 'openai-compatible',
      isCustom: true,
      models: [{ id: 'doubao-pro', name: 'Doubao Pro' }],
    }

    const normalizedModel = realAgentModel.stripCustomPrefix(prefixedModel)
    assert.equal(normalizedModel, 'doubao-pro')

    const alreadyPresent = customProvider.models.some(
      (item) => realAgentModel.stripCustomPrefix(item.id) === normalizedModel,
    )
    assert.equal(alreadyPresent, true)

    const missingPrefixed = `${customProviderId}/custom-new-model`
    const normalizedMissing = realAgentModel.stripCustomPrefix(missingPrefixed)
    const fallbackLabel = realAgentModel.modelDisplayName(customProviderId, normalizedMissing, [customProvider])
    assert.equal(normalizedMissing, 'custom-new-model')
    assert.equal(fallbackLabel, 'Custom New Model')
    assert.equal(fallbackLabel.includes(customProviderId), false)

    const closedTriggerLabel = realAgentModel.modelDisplayName(customProviderId, prefixedModel, [])
    assert.equal(closedTriggerLabel, 'Doubao Pro')
    assert.equal(closedTriggerLabel.includes(customProviderId), false)

    assert.equal(realAgentModel.stripCustomPrefix(''), '')
    assert.equal(realAgentModel.modelDisplayName(customProviderId, '', [customProvider]), '')
  })

  await runTest('500-model virtualized list keeps DOM option count bounded during initial render and scrolling with rAF throttling', async () => {
    const providers = buildLargeProviderList(10, 50)
    await withDomHarness({ providers }, async (h) => {
      // Pure helper check
      const groups = providers.map((provider) => ({ provider, models: provider.models }))
      const flat = h.mod.flattenModelGroups(groups)
      assert.equal(flat.optionRows.length, 500, 'flattened optionRows must contain all 500 models')
      assert.equal(flat.rows.length, 510, 'flattened rows must contain 10 headers + 500 options')

      const midRange = h.mod.computeVirtualRange(flat.rows, flat.totalHeight, 7000, 320, 6)
      const renderedRowsHeight = flat.rows
        .slice(midRange.startIndex, midRange.endIndex)
        .reduce((sum, r) => sum + r.height, 0)
      assert.equal(
        midRange.topSpacerHeight + renderedRowsHeight + midRange.bottomSpacerHeight,
        flat.totalHeight,
        'virtual spacers + rendered rows must preserve exact totalHeight',
      )

      await h.openPicker()
      const initialOptions = h.getOptions()
      assert.ok(initialOptions.length > 0 && initialOptions.length <= 35, `initial rendered options must be bounded (got ${initialOptions.length})`)
      assert.equal(initialOptions[0].getAttribute('data-option-index'), '0')

      // Burst 20 scroll events in one frame -> coalesced into 1 rAF
      const listbox = h.getListbox()
      h.raf.resetCounts()
      await React.act(async () => {
        for (let i = 1; i <= 20; i += 1) {
          listbox.scrollTop = i * 350
          listbox.dispatchEvent(new h.dom.window.Event('scroll'))
        }
      })
      assert.equal(h.raf.scheduledCount, 1, '20 scroll events in one frame must coalesce to 1 rAF')

      await React.act(async () => {
        h.raf.flushOnce()
      })
      const midOptions = h.getOptions()
      assert.ok(midOptions.length > 0 && midOptions.length <= 35, `mid-scroll rendered options must remain bounded (got ${midOptions.length})`)
      const firstMidIndex = Number(midOptions[0].getAttribute('data-option-index'))
      assert.ok(firstMidIndex > 200, `scrolling to 7000px must shift virtual window past index 200 (got ${firstMidIndex})`)
      assert.ok(
        h.dom.window.document.querySelector('[data-testid="agent-model-top-spacer"]'),
        'top spacer must be rendered when scrolled down',
      )

      // Scroll to bottom
      h.raf.resetCounts()
      await React.act(async () => {
        listbox.scrollTop = flat.totalHeight
        listbox.dispatchEvent(new h.dom.window.Event('scroll'))
      })
      await React.act(async () => {
        h.raf.flushOnce()
      })
      const bottomOptions = h.getOptions()
      assert.ok(bottomOptions.length > 0 && bottomOptions.length <= 35, `bottom-scroll rendered options must remain bounded (got ${bottomOptions.length})`)
      const lastBottomIndex = Number(bottomOptions[bottomOptions.length - 1].getAttribute('data-option-index'))
      assert.equal(lastBottomIndex, 499, 'scrolling to bottom must reach model index 499')
    })
  })

  await runTest('keyboard navigation reaches offscreen options past index 80 via End, ArrowUp, ArrowDown, and Home', async () => {
    const providers = buildLargeProviderList(10, 50)
    await withDomHarness({ providers }, async (h) => {
      await h.openPicker()
      const searchInput = h.getSearchInput()
      assert.equal(h.dom.window.document.activeElement, searchInput, 'search input should be focused on open')

      // ArrowDown from search focuses option 0
      await React.act(async () => {
        searchInput.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      assert.equal((h.dom.window.document.activeElement as any)?.getAttribute('data-option-index'), '0')

      // ArrowDown moves to option 1
      await React.act(async () => {
        h.dom.window.document.activeElement?.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      assert.equal((h.dom.window.document.activeElement as any)?.getAttribute('data-option-index'), '1')

      // End jumps across the full 500-model list past index 80 to index 499
      await React.act(async () => {
        h.dom.window.document.activeElement?.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true }))
      })
      assert.equal(
        (h.dom.window.document.activeElement as any)?.getAttribute('data-option-index'),
        '499',
        'End must scroll to and focus the last model (index 499, past index 80)',
      )
      assert.equal(
        (h.dom.window.document.activeElement as any)?.getAttribute('data-testid'),
        'agent-model-option-provider-09-model-499',
      )

      // ArrowUp moves to index 498
      await React.act(async () => {
        h.dom.window.document.activeElement?.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
      })
      assert.equal((h.dom.window.document.activeElement as any)?.getAttribute('data-option-index'), '498')

      // Home jumps back to index 0
      await React.act(async () => {
        h.dom.window.document.activeElement?.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
      })
      assert.equal((h.dom.window.document.activeElement as any)?.getAttribute('data-option-index'), '0')

      // ArrowUp from index 0 returns focus to search input
      await React.act(async () => {
        h.dom.window.document.activeElement?.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
      })
      assert.equal(h.dom.window.document.activeElement, searchInput)
    })
  })

  await runTest('popup renders via createPortal into document.body outside overflow-hidden ancestor and handles outside pointerdown', async () => {
    const providers = buildLargeProviderList(2, 10)
    await withDomHarness({ providers }, async (h) => {
      await h.openPicker()
      const dialog = h.getDialog()
      const clipAncestor = h.dom.window.document.getElementById('clip-ancestor')!
      assert.ok(dialog, 'picker dialog must be mounted')
      assert.equal(dialog.parentElement, h.dom.window.document.body, 'dialog must be portalled directly into document.body')
      assert.equal(clipAncestor.contains(dialog), false, 'dialog must not be clipped inside overflow-hidden ancestor')
      assert.ok(dialog.className.includes('fixed'), 'portalled dialog must use fixed positioning')
      assert.ok(Number.parseFloat(dialog.style.top) >= 0, `dialog top must be computed inside viewport (got ${dialog.style.top})`)
      assert.ok(Number.parseFloat(dialog.style.left) >= 0, `dialog left must be computed inside viewport (got ${dialog.style.left})`)

      // Pointerdown inside portalled dialog must NOT close it
      await React.act(async () => {
        dialog.dispatchEvent(new h.dom.window.Event('pointerdown', { bubbles: true }))
      })
      assert.ok(h.getDialog(), 'pointerdown inside portalled dialog must keep it open')

      // Pointerdown outside both rootRef and popupRef must close it
      const outsideBtn = h.dom.window.document.getElementById('outside-button')!
      await React.act(async () => {
        outsideBtn.dispatchEvent(new h.dom.window.Event('pointerdown', { bubbles: true }))
      })
      assert.equal(h.getDialog(), null, 'pointerdown outside rootRef and popupRef must close dialog')
    })
  })

  await runTest('pending requestAnimationFrame handles are cancelled on close and unmount', async () => {
    const providers = buildLargeProviderList(2, 20)
    await withDomHarness({ providers }, async (h) => {
      // 1. Open schedules open-focus rAF; immediate close cancels it
      h.raf.resetCounts()
      await React.act(async () => {
        h.getTrigger().click()
      })
      assert.ok(h.raf.pendingCount >= 1, 'opening picker must schedule open-focus rAF')
      await React.act(async () => {
        h.getTrigger().click()
      })
      assert.equal(h.raf.pendingCount, 0, 'closing picker must cancel pending open-focus rAF')
      assert.ok(h.raf.cancelledCount >= 1, 'cancelAnimationFrame must be called on close')

      // 2. Pending scroll rAF is cancelled on close
      await h.openPicker()
      h.raf.resetCounts()
      const listbox = h.getListbox()
      await React.act(async () => {
        listbox.scrollTop = 200
        listbox.dispatchEvent(new h.dom.window.Event('scroll'))
      })
      assert.equal(h.raf.pendingCount, 1, 'scroll must schedule 1 rAF')
      await React.act(async () => {
        h.getTrigger().click()
      })
      assert.equal(h.raf.pendingCount, 0, 'closing picker must cancel pending scroll rAF')

      // 3. Escape schedules restore-focus rAF; unmount cancels it
      await h.openPicker()
      h.raf.resetCounts()
      await React.act(async () => {
        h.dom.window.document.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      assert.equal(h.raf.pendingCount, 1, 'Escape must schedule restore-focus rAF')
      await h.unmount()
      assert.equal(h.raf.pendingCount, 0, 'unmounting must cancel pending restore-focus rAF')
      assert.ok(h.raf.cancelledCount >= 1, 'cancelAnimationFrame must be called on unmount')
    })
  })

  await runTest('handleSelect restores focus to triggerRef on selection and re-selection, and stays open on error', async () => {
    const providers = buildLargeProviderList(2, 5)
    let selectCalls: Array<[string, string]> = []
    let shouldReject = false

    await withDomHarness(
      {
        providers,
        providerId: 'provider-00',
        model: 'model-000',
        onSelect: async (p, m) => {
          selectCalls.push([p, m])
          if (shouldReject) throw new Error('switch failed')
        },
      },
      async (h) => {
        // 1. Selecting a new model closes popup and restores focus to triggerRef
        await h.openPicker()
        const secondOption = h.dom.window.document.querySelector('[data-testid="agent-model-option-provider-00-model-001"]') as any
        assert.ok(secondOption)
        await React.act(async () => {
          secondOption.click()
        })
        await h.flushMicrotasks()
        await React.act(async () => {
          h.raf.flush()
        })
        assert.equal(selectCalls.length, 1)
        assert.equal(h.getDialog(), null, 'selecting a new model must close dialog')
        assert.equal(
          h.dom.window.document.activeElement,
          h.getTrigger(),
          'selecting a new model must restore focus to triggerRef',
        )

        // 2. Re-selecting the currently active model closes popup and restores focus to triggerRef
        selectCalls = []
        await h.openPicker()
        const currentOption = h.dom.window.document.querySelector('[data-testid="agent-model-option-provider-00-model-000"]') as any
        assert.ok(currentOption)
        await React.act(async () => {
          currentOption.click()
        })
        await React.act(async () => {
          h.raf.flush()
        })
        assert.equal(selectCalls.length, 0, 're-selecting active model must not call onSelect')
        assert.equal(h.getDialog(), null, 're-selecting active model must close dialog')
        assert.equal(
          h.dom.window.document.activeElement,
          h.getTrigger(),
          're-selecting active model must restore focus to triggerRef',
        )

        // 3. Rejecting onSelect keeps dialog open with error alert and does not steal focus to trigger
        shouldReject = true
        await h.openPicker()
        const thirdOption = h.dom.window.document.querySelector('[data-testid="agent-model-option-provider-00-model-002"]') as any
        assert.ok(thirdOption)
        const prevConsoleError = console.error
        console.error = () => {}
        try {
          await React.act(async () => {
            thirdOption.click()
          })
          await h.flushMicrotasks()
          await React.act(async () => {
            h.raf.flush()
          })
        } finally {
          console.error = prevConsoleError
        }
        assert.ok(h.getDialog(), 'failed onSelect must keep dialog open')
        assert.ok(h.dom.window.document.querySelector('[role="alert"]'), 'failed onSelect must show error alert')
        assert.notEqual(h.dom.window.document.activeElement, h.getTrigger(), 'failed onSelect must not move focus to trigger')
      },
    )
  })

  await runTest('query change resets scrollTop to 0', async () => {
    const providers = buildLargeProviderList(10, 50)
    await withDomHarness({ providers }, async (h) => {
      await h.openPicker()
      const listbox = h.getListbox()
      await React.act(async () => {
        listbox.scrollTop = 2800
        listbox.dispatchEvent(new h.dom.window.Event('scroll'))
      })
      await React.act(async () => {
        h.raf.flushOnce()
      })
      assert.equal(listbox.scrollTop, 2800)

      const searchInput = h.getSearchInput()
      const nativeValueSetter = Object.getOwnPropertyDescriptor(h.dom.window.HTMLInputElement.prototype, 'value')?.set
      await React.act(async () => {
        nativeValueSetter?.call(searchInput, 'model-00')
        searchInput.dispatchEvent(new h.dom.window.Event('input', { bubbles: true }))
      })
      assert.equal(listbox.scrollTop, 0, 'changing query must reset listbox scrollTop to 0')
      assert.equal(h.getOptions()[0]?.getAttribute('data-option-index'), '0')
    })
  })

  await runTest('AgentModelPicker initialOpen opens dialog immediately and focuses search input', async () => {
    const providers = buildLargeProviderList(2, 5)
    await withDomHarness({ providers, initialOpen: true }, async (h) => {
      await h.flushMicrotasks()
      await React.act(async () => {
        h.raf.flush()
      })
      assert.ok(h.getDialog(), 'initialOpen=true must mount dialog without requiring a click')
      assert.ok(h.getOptions().length > 0, 'initialOpen=true must load and render model options')
      assert.equal(
        h.dom.window.document.activeElement,
        h.getSearchInput(),
        'initialOpen=true must focus the search input after open rAF',
      )
    })
  })

  await runTest('AgentModelPickerTrigger lazy-loads AgentModelPicker on first click and recovers from load failure', async () => {
    const triggerSource = fs.readFileSync(
      path.join(root, 'src/components/agent/AgentModelPickerTrigger.tsx'),
      'utf8',
    )
    assert.doesNotMatch(
      triggerSource,
      /^import\s+(?!type\b)[^\n]*from\s+['"]\.\/AgentModelPicker['"]/m,
      'AgentModelPickerTrigger must not statically value-import AgentModelPicker',
    )
    for (const forbidden of ['@/hooks/use-popover', '@/lib/provider-catalog-cache', '@/lib/cache-lifecycle']) {
      assert.equal(
        triggerSource.includes(forbidden),
        false,
        `AgentModelPickerTrigger must not import ${forbidden}`,
      )
    }

    const providers = buildLargeProviderList(2, 5)
    await withDomHarness({ providers }, async (h) => {
      const triggerMockPlugin: esbuild.Plugin = {
        name: 'agent-model-picker-trigger-dom-test-mocks',
        setup(build) {
          const shims: Record<string, string> = {
            react: `const m = globalThis.${GLOBAL_HARNESS_KEY}.react; export const { Component, lazy, Suspense, useCallback, useState, createElement, Fragment } = m; export default m;`,
            'react/jsx-runtime': `const m = globalThis.${GLOBAL_HARNESS_KEY}.jsxRuntime; export const { jsx, jsxs, Fragment } = m;`,
            'lucide-react': `const React = globalThis.${GLOBAL_HARNESS_KEY}.react; export const ChevronDown = (props) => React.createElement('svg', props);`,
            '@/lib/agent-model': `export const { modelDisplayName } = globalThis.${GLOBAL_HARNESS_KEY}.agentModel;`,
            '@/lib/i18n/runtime': `export const useTranslation = () => ({ language: 'en', t: (key) => key });`,
            '@/components/agent/ProviderLogo': `const React = globalThis.${GLOBAL_HARNESS_KEY}.react; export const ProviderLogo = (props) => React.createElement('span', { className: props.className });`,
          }
          for (const specifier of Object.keys(shims)) {
            const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            build.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({
              path: specifier,
              namespace: 'trigger-dom-mock',
            }))
          }
          build.onLoad({ filter: /.*/, namespace: 'trigger-dom-mock' }, (args) => ({
            contents: shims[args.path],
            loader: 'js',
          }))
        },
      }

      const built = await esbuild.build({
        entryPoints: [path.join(root, 'src/components/agent/AgentModelPickerTrigger.tsx')],
        bundle: true,
        write: false,
        format: 'esm',
        jsx: 'automatic',
        platform: 'node',
        external: ['./AgentModelPicker'],
        plugins: [triggerMockPlugin],
      })
      const triggerUrl = `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`
      const triggerMod = await import(triggerUrl) as {
        AgentModelPickerTrigger: React.ComponentType<{
          providerId: string
          model: string
          disabled: boolean
          onSelect: (providerId: string, model: string) => Promise<void>
          onConfigureProviders: () => void
          onEditAgent: () => void
        }>
        __setAgentModelPickerLoaderForTests: (
          loader: (() => Promise<{ AgentModelPicker: CompiledPickerModule['AgentModelPicker'] }>) | null,
        ) => void
      }

      await h.unmount()
      const { createRoot } = await import('react-dom/client')
      const triggerHost = h.dom.window.document.createElement('div')
      h.dom.window.document.body.appendChild(triggerHost)
      const triggerRoot = createRoot(triggerHost)

      let loadAttempts = 0
      let shouldFail = true
      triggerMod.__setAgentModelPickerLoaderForTests(async () => {
        loadAttempts += 1
        if (shouldFail) {
          throw new Error('simulated chunk load failure')
        }
        return { AgentModelPicker: h.mod.AgentModelPicker }
      })

      const prevConsoleError = console.error
      try {
        await React.act(async () => {
          triggerRoot.render(
            React.createElement(triggerMod.AgentModelPickerTrigger, {
              providerId: 'provider-00',
              model: 'model-000',
              disabled: false,
              onSelect: async () => {},
              onConfigureProviders: () => {},
              onEditAgent: () => {},
            }),
          )
        })

        // Cold start: trigger renders without invoking lazy loader
        const coldTrigger = triggerHost.querySelector('[data-testid="agent-model-picker-trigger"]') as HTMLButtonElement | null
        assert.ok(coldTrigger, 'cold-start trigger button must render')
        assert.equal(coldTrigger.getAttribute('aria-haspopup'), 'dialog')
        assert.equal(coldTrigger.getAttribute('aria-expanded'), 'false')
        assert.equal(loadAttempts, 0, 'cold start must not load AgentModelPicker chunk')
        assert.equal(h.getDialog(), null, 'cold start must not mount picker dialog')

        // First click fails -> resets activated state and displays accessible alert
        console.error = () => {}
        await React.act(async () => {
          coldTrigger.click()
        })
        await h.flushMicrotasks()
        console.error = prevConsoleError

        assert.equal(loadAttempts, 1, 'first click must attempt lazy load once')
        assert.equal(h.getDialog(), null, 'failed lazy load must not mount dialog')
        const loadError = triggerHost.querySelector('[data-testid="agent-model-picker-load-error"]')
        assert.ok(loadError, 'failed lazy load must render error feedback')
        assert.equal(loadError.getAttribute('role'), 'alert')

        // Second click succeeds -> clears error, loads chunk, and opens dialog in a single click
        shouldFail = false
        const retryTrigger = triggerHost.querySelector('[data-testid="agent-model-picker-trigger"]') as HTMLButtonElement | null
        assert.ok(retryTrigger, 'trigger button must remain clickable after load failure')
        await React.act(async () => {
          retryTrigger.click()
        })
        await h.flushMicrotasks()
        await React.act(async () => {
          h.raf.flush()
        })

        assert.equal(loadAttempts, 2, 'retry click must invoke lazy loader again')
        assert.equal(
          triggerHost.querySelector('[data-testid="agent-model-picker-load-error"]'),
          null,
          'successful retry must clear error feedback',
        )
        assert.ok(h.getDialog(), 'first successful click must open picker dialog immediately')
        assert.ok(h.getOptions().length > 0, 'opened lazy picker must render model options')
        assert.equal(
          h.dom.window.document.activeElement,
          h.getSearchInput(),
          'opened lazy picker must focus search input',
        )
      } finally {
        console.error = prevConsoleError
        triggerMod.__setAgentModelPickerLoaderForTests(null)
        await React.act(async () => {
          triggerRoot.unmount()
        })
        triggerHost.remove()
      }
    })
  })

  if (process.exitCode) {
    console.error(`\n${passed} passed before failure`)
    process.exit(1)
  }
  console.log(`\n${passed} passed`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
