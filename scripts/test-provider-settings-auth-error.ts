import assert from 'node:assert/strict'
import Module from 'node:module'
import { performance } from 'node:perf_hooks'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import type { Root } from 'react-dom/client'
import type { AuthStatus, ProviderDefinition } from '../src/types/provider'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const ENABLED_PROVIDER_STORAGE_KEY = 'provider-settings-enabled-provider'

const moduleInternals = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
const origLoad = moduleInternals._load

moduleInternals._load = function stubbedLoad(request: string, parent: unknown, isMain: boolean) {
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
  return origLoad.call(this, request, parent, isMain)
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
    MutationObserver: window.MutationObserver,
    localStorage: window.localStorage,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0),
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

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

const sampleProviders: ProviderDefinition[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    sortName: 'deepseek',
    api: 'https://api.deepseek.com/v1',
    defaultApi: 'https://api.deepseek.com/v1',
    isApiOverridden: false,
    npm: '@ai-sdk/openai',
    env: ['DEEPSEEK_API_KEY'],
    protocol: 'openai',
    models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
    isCustom: false,
    isLocal: false,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    sortName: 'openai',
    api: 'https://api.openai.com/v1',
    defaultApi: 'https://api.openai.com/v1',
    isApiOverridden: false,
    npm: '@ai-sdk/openai',
    env: ['OPENAI_API_KEY'],
    protocol: 'openai',
    models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
    isCustom: false,
    isLocal: false,
  },
]

async function main() {
  const dom = setupDom()
  const { createRoot } = await import('react-dom/client')
  const { desktopApi } = await import('../src/platform')
  const { ProviderSettings } = await import('../src/components/agent/ProviderSettings')

  const origList = desktopApi.providers.list
  const origAuthGetAll = desktopApi.providers.auth.getAll

  const mount = async (): Promise<Root> => {
    const container = document.getElementById('root')!
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(ProviderSettings, { onClose: () => {} }))
      await flushMicrotasks()
    })
    return root
  }

  const unmount = async (root: Root): Promise<void> => {
    await act(async () => {
      root.unmount()
      await flushMicrotasks()
    })
  }

  try {
    desktopApi.providers.list = async () => sampleProviders.map((p) => ({
      ...p,
      env: [...p.env],
      models: p.models.map((m) => ({ ...m })),
    }))

    // Scenario 1: auth.getAll() rejects -> preserve enabledProviderId and show non-blocking error + retry.
    localStorage.setItem(ENABLED_PROVIDER_STORAGE_KEY, 'openai')
    desktopApi.providers.auth.getAll = async () => {
      throw new Error('IPC timeout: keyring unavailable')
    }

    let root = await mount()
    assert.equal(
      localStorage.getItem(ENABLED_PROVIDER_STORAGE_KEY),
      'openai',
      'transient auth.getAll() rejection must preserve provider-settings-enabled-provider',
    )
    const errorBanner = document.querySelector('[data-testid="provider-auth-load-error"]')
    assert.ok(errorBanner, 'auth load error banner must be rendered when auth.getAll() fails')
    assert.equal(errorBanner.getAttribute('role'), 'alert')
    assert.ok((errorBanner.textContent ?? '').trim().length > 0, 'error banner must render readable text')
    const retryBtn = document.querySelector('[data-testid="provider-auth-retry"]') as HTMLButtonElement | null
    assert.ok(retryBtn, 'retry button must be rendered inside the auth load error banner')
    assert.equal(retryBtn.disabled, false, 'retry button should be enabled after initial failure settles')
    assert.ok(
      document.querySelector('[data-testid="provider-option-openai"]'),
      'provider list must still render non-blockingly when auth.getAll() fails',
    )
    await unmount(root)

    // Scenario 2: auth.getAll() succeeds returning {} -> clear stale enabledProviderId and show no error.
    localStorage.setItem(ENABLED_PROVIDER_STORAGE_KEY, 'openai')
    desktopApi.providers.auth.getAll = async () => ({} as Record<string, AuthStatus>)

    root = await mount()
    assert.equal(
      localStorage.getItem(ENABLED_PROVIDER_STORAGE_KEY),
      null,
      'authoritative empty auth map {} must clear unconfigured provider-settings-enabled-provider',
    )
    assert.equal(
      document.querySelector('[data-testid="provider-auth-load-error"]'),
      null,
      'error banner must not render when auth.getAll() succeeds with {}',
    )
    await unmount(root)

    // Scenario 3a: Retry succeeds with configured credential -> error clears and enabled provider stays active.
    localStorage.setItem(ENABLED_PROVIDER_STORAGE_KEY, 'openai')
    let attempt = 0
    desktopApi.providers.auth.getAll = async () => {
      attempt += 1
      if (attempt === 1) {
        throw new Error('transient keyring lock')
      }
      return { openai: { configured: true, type: 'api' } }
    }

    root = await mount()
    assert.equal(localStorage.getItem(ENABLED_PROVIDER_STORAGE_KEY), 'openai')
    assert.ok(document.querySelector('[data-testid="provider-auth-load-error"]'))

    const retryButtonA = document.querySelector('[data-testid="provider-auth-retry"]') as HTMLButtonElement | null
    assert.ok(retryButtonA)
    await act(async () => {
      retryButtonA.click()
      await flushMicrotasks()
    })

    assert.equal(
      document.querySelector('[data-testid="provider-auth-load-error"]'),
      null,
      'error banner must clear after retry succeeds',
    )
    assert.equal(
      localStorage.getItem(ENABLED_PROVIDER_STORAGE_KEY),
      'openai',
      'enabled provider must remain persisted after retry confirms valid credentials',
    )
    const enableSwitch = document.querySelector('[data-testid="provider-enable-openai"]')
    assert.ok(enableSwitch, 'enable switch must appear for configured provider after retry succeeds')
    assert.equal(enableSwitch.getAttribute('aria-checked'), 'true')
    await unmount(root)

    // Scenario 3b: Retry succeeds with {} -> error clears and normal validation prunes stale enabledProviderId.
    localStorage.setItem(ENABLED_PROVIDER_STORAGE_KEY, 'openai')
    attempt = 0
    desktopApi.providers.auth.getAll = async () => {
      attempt += 1
      if (attempt === 1) {
        throw new Error('transient keyring lock')
      }
      return {} as Record<string, AuthStatus>
    }

    root = await mount()
    assert.equal(localStorage.getItem(ENABLED_PROVIDER_STORAGE_KEY), 'openai')
    assert.ok(document.querySelector('[data-testid="provider-auth-load-error"]'))

    const retryButtonB = document.querySelector('[data-testid="provider-auth-retry"]') as HTMLButtonElement | null
    assert.ok(retryButtonB)
    await act(async () => {
      retryButtonB.click()
      await flushMicrotasks()
    })

    assert.equal(
      document.querySelector('[data-testid="provider-auth-load-error"]'),
      null,
      'error banner must clear after retry succeeds with empty auth map',
    )
    assert.equal(
      localStorage.getItem(ENABLED_PROVIDER_STORAGE_KEY),
      null,
      'normal validation must resume and prune stale enabled provider once retry returns authoritative {}',
    )
    await unmount(root)

    // Scenario 4: Unmount before auth.getAll() settles -> no post-unmount storage mutation.
    localStorage.setItem(ENABLED_PROVIDER_STORAGE_KEY, 'openai')
    let resolveDeferredAuth: ((value: Record<string, AuthStatus>) => void) | null = null
    desktopApi.providers.auth.getAll = () => new Promise<Record<string, AuthStatus>>((resolve) => {
      resolveDeferredAuth = resolve
    })

    root = await mount()
    assert.ok(resolveDeferredAuth, 'deferred auth.getAll() should be in flight')
    await unmount(root)

    await act(async () => {
      resolveDeferredAuth?.({})
      await flushMicrotasks()
    })
    assert.equal(
      localStorage.getItem(ENABLED_PROVIDER_STORAGE_KEY),
      'openai',
      'unmounted ProviderSettings must ignore late auth.getAll() resolution',
    )

    console.log('PASS ProviderSettings auth error preservation and retry recovery')
  } finally {
    desktopApi.providers.list = origList
    desktopApi.providers.auth.getAll = origAuthGetAll
    dom.window.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
