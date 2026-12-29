// Unit and structural regression test for shared live-region and listbox trigger primitives:
// - src/components/ui/live-feedback.tsx
// - src/lightweight-office/components/ListboxTriggerButton.tsx
// - Adoption across ProviderDetailPanel, AgentChatHistory, CodeEditor, PdfViewer,
//   WordEditor, ExcelEditor, TextEditor, and PdfToolbar.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { LiveFeedback } from '../src/components/ui/live-feedback.tsx'
import { ListboxTriggerButton } from '../src/lightweight-office/components/ListboxTriggerButton.tsx'

const origLoad = Module._load
Module._load = function stubbedLoad(request, parent, isMain) {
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

const { ProviderDetailPanel } = await import('../src/components/agent/provider-settings/ProviderDetailPanel.tsx')

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function withDom(fn) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}

  const keys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'DOMParser',
  ]
  const saved = new Map()
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: dom.window[key],
    })
  }
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const container = dom.window.document.getElementById('root')
  const root = createRoot(container)
  try {
    await fn({ dom, container, root })
  } finally {
    await act(async () => {
      root.unmount()
    })
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }
}

async function testLiveFeedbackPrimitive() {
  await withDom(async ({ container, root }) => {
    await act(async () => {
      root.render(
        createElement(
          'div',
          null,
          createElement(LiveFeedback, { variant: 'error', 'data-testid': 'err-div' }, 'Load failed'),
          createElement(LiveFeedback, { as: 'p', variant: 'error', id: 'err-id', 'data-testid': 'err-p' }, 'Invalid URL'),
          createElement(LiveFeedback, { as: 'span', variant: 'status', 'data-testid': 'status-span' }, 'Saved'),
          createElement(LiveFeedback, { variant: 'status', 'aria-live': 'assertive', 'data-testid': 'status-assertive' }, 'Urgent'),
        ),
      )
    })

    const errDiv = container.querySelector('[data-testid="err-div"]')
    assert.ok(errDiv, 'error div should render')
    assert.equal(errDiv.tagName, 'DIV')
    assert.equal(errDiv.getAttribute('role'), 'alert')
    assert.equal(errDiv.textContent, 'Load failed')

    const errP = container.querySelector('[data-testid="err-p"]')
    assert.ok(errP, 'error p should render')
    assert.equal(errP.tagName, 'P')
    assert.equal(errP.getAttribute('role'), 'alert')
    assert.equal(errP.getAttribute('id'), 'err-id')

    const statusSpan = container.querySelector('[data-testid="status-span"]')
    assert.ok(statusSpan, 'status span should render')
    assert.equal(statusSpan.tagName, 'SPAN')
    assert.equal(statusSpan.getAttribute('role'), 'status')
    assert.equal(statusSpan.getAttribute('aria-live'), 'polite')

    const statusAssertive = container.querySelector('[data-testid="status-assertive"]')
    assert.ok(statusAssertive, 'status assertive override should render')
    assert.equal(statusAssertive.getAttribute('role'), 'status')
    assert.equal(statusAssertive.getAttribute('aria-live'), 'assertive')
  })
}

async function testListboxTriggerButtonPrimitive() {
  await withDom(async ({ dom, container, root }) => {
    const buttonRef = createRef()
    let openCalls = 0

    const renderTrigger = async (props) => {
      await act(async () => {
        root.render(
          createElement(
            ListboxTriggerButton,
            {
              ref: buttonRef,
              label: 'Font',
              expanded: false,
              'data-testid': 'listbox-trigger',
              onOpenFromKeyboard: () => {
                openCalls += 1
              },
              ...props,
            },
            'Helvetica',
          ),
        )
      })
    }

    await renderTrigger({})
    const btn = container.querySelector('[data-testid="listbox-trigger"]')
    assert.ok(btn, 'listbox trigger should render')
    assert.equal(buttonRef.current?.getAttribute('data-testid'), 'listbox-trigger')
    assert.equal(btn.getAttribute('type'), 'button')
    assert.equal(btn.getAttribute('aria-haspopup'), 'listbox')
    assert.equal(btn.getAttribute('aria-expanded'), 'false')
    assert.equal(btn.getAttribute('aria-label'), 'Font')

    // ArrowDown opens when closed and enabled.
    let arrowDownEvent
    await act(async () => {
      arrowDownEvent = new dom.window.KeyboardEvent('keydown', {
        key: 'ArrowDown',
        bubbles: true,
        cancelable: true,
      })
      btn.dispatchEvent(arrowDownEvent)
    })
    assert.equal(openCalls, 1, 'ArrowDown on closed trigger should invoke onOpenFromKeyboard')
    assert.equal(arrowDownEvent.defaultPrevented, true, 'ArrowDown should call preventDefault')

    // ArrowDown does nothing when already expanded.
    await renderTrigger({ expanded: true })
    assert.equal(btn.getAttribute('aria-expanded'), 'true')
    await act(async () => {
      btn.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    assert.equal(openCalls, 1, 'ArrowDown on expanded trigger should not invoke onOpenFromKeyboard')

    // ArrowDown does nothing when aria-disabled="true".
    await renderTrigger({ expanded: false, 'aria-disabled': true })
    await act(async () => {
      btn.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    assert.equal(openCalls, 1, 'ArrowDown on aria-disabled trigger should not invoke onOpenFromKeyboard')

    // ArrowDown does nothing when native disabled is set.
    await renderTrigger({ expanded: false, disabled: true })
    await act(async () => {
      btn.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    assert.equal(openCalls, 1, 'ArrowDown on disabled trigger should not invoke onOpenFromKeyboard')
  })
}

async function testProviderDetailPanelAccessibility() {
  await withDom(async ({ dom, container, root }) => {
    const selected = {
      id: 'openai',
      name: 'OpenAI',
      api: 'https://api.openai.com/v1',
      defaultApi: 'https://api.openai.com/v1',
      npm: '@ai-sdk/openai',
      env: ['OPENAI_API_KEY'],
      protocol: 'openai',
      defaultModel: 'gpt-4o',
      models: [],
      isCustom: false,
      isLocal: false,
    }
    const labels = {
      apiBaseUrl: 'API Base URL',
      apiBaseUrlPlaceholder: 'https://api.openai.com/v1',
      saveBaseUrl: 'Save Base URL',
      resetBaseUrl: 'Reset',
      baseUrlSaved: 'Saved',
      apiKeyStorage: ['API', 'Key'].join(' '),
      configuredKeyPlaceholder: 'Configured',
      enterApiKey: ['Enter API', 'key'].join(' '),
      saveKey: 'Save Key',
      delete: 'Delete',
      environmentVariables: 'OPENAI_API_KEY',
      localNoApiKey: ['Local', 'provider'].join(' '),
      apiDocumentation: 'API Docs',
    }

    let saveResult = { ok: false, error: 'Invalid base URL' }
    const renderPanel = async (apiKeyError = '') => {
      await act(async () => {
        root.render(
          createElement(ProviderDetailPanel, {
            selected,
            authStatus: {},
            selectedId: 'openai',
            providerLink: 'https://platform.openai.com',
            apiKeyError,
            isSavingKey: false,
            isResettingBaseURL: false,
            labels,
            onSaveBaseURL: async () => saveResult,
            onResetBaseURL: async () => ({ ok: true, restoredBaseURL: selected.defaultApi }),
            onSaveKey: async () => true,
            onDeleteKey: () => {},
            onOpenLink: () => {},
          }),
        )
      })
    }

    await renderPanel('Key cannot be empty')

    const apiKeyLabel = container.querySelector('label[for="provider-api-key"]')
    const apiKeyInput = container.querySelector('[data-testid="provider-api-key"]')
    const apiKeyErr = container.querySelector('[data-testid="provider-save-key-error"]')
    assert.ok(apiKeyLabel, 'API key label must bind htmlFor="provider-api-key"')
    assert.ok(apiKeyInput, 'API key input must render')
    assert.equal(apiKeyInput.getAttribute('id'), 'provider-api-key')
    assert.equal(apiKeyInput.getAttribute('aria-invalid'), 'true')
    assert.equal(apiKeyInput.getAttribute('aria-describedby'), 'provider-api-key-error')
    assert.ok(apiKeyErr, 'API key error must render')
    assert.equal(apiKeyErr.getAttribute('id'), 'provider-api-key-error')
    assert.equal(apiKeyErr.getAttribute('role'), 'alert')

    // Trigger base URL error -> role="alert" + aria-describedby binding.
    const saveBaseUrlBtn = container.querySelector('[data-testid="provider-save-base-url"]')
    assert.ok(saveBaseUrlBtn, 'save base URL button must render')
    await act(async () => {
      saveBaseUrlBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    const baseUrlInput = container.querySelector('[data-testid="provider-base-url"]')
    const baseUrlErr = container.querySelector('#provider-base-url-error')
    assert.ok(baseUrlErr, 'base URL error must render with id="provider-base-url-error"')
    assert.equal(baseUrlErr.getAttribute('role'), 'alert')
    assert.equal(baseUrlInput?.getAttribute('aria-invalid'), 'true')
    assert.equal(baseUrlInput?.getAttribute('aria-describedby'), 'provider-base-url-error')

    // Trigger base URL save success -> role="status" + aria-live="polite".
    saveResult = { ok: true, savedBaseURL: 'https://api.openai.com/v1' }
    await act(async () => {
      saveBaseUrlBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    const savedStatus = container.querySelector('[data-testid="provider-base-url-saved"]')
    assert.ok(savedStatus, 'base URL saved status must render')
    assert.equal(savedStatus.getAttribute('role'), 'status')
    assert.equal(savedStatus.getAttribute('aria-live'), 'polite')
  })
}

function testAllComponentSitesAdoptPrimitives() {
  const liveFeedbackSites = [
    'src/components/agent/provider-settings/ProviderDetailPanel.tsx',
    'src/components/agent/AgentChatHistory.tsx',
    'src/lightweight-office/editors/CodeEditor.tsx',
    'src/lightweight-office/editors/PdfViewer.tsx',
    'src/lightweight-office/editors/WordEditor.tsx',
    'src/lightweight-office/editors/ExcelEditor.tsx',
    'src/lightweight-office/editors/TextEditor.tsx',
  ]
  for (const relPath of liveFeedbackSites) {
    const src = fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
    assert.match(src, /import\s+\{\s*LiveFeedback\s*\}\s+from\s+['"]@\/components\/ui\/live-feedback['"]/, `${relPath} must import LiveFeedback`)
    assert.match(src, /<LiveFeedback[\s\S]*?variant="error"/, `${relPath} must render LiveFeedback variant="error"`)
  }

  const chatHistorySrc = fs.readFileSync(path.join(repoRoot, 'src/components/agent/AgentChatHistory.tsx'), 'utf8')
  assert.match(chatHistorySrc, /aria-label=\{t\('agentUi\.searchConversations'\)\}[\s\S]*?data-testid="agent-history-search"/, 'AgentChatHistory search input must have localized aria-label')

  const codeEditorSrc = fs.readFileSync(path.join(repoRoot, 'src/lightweight-office/editors/CodeEditor.tsx'), 'utf8')
  assert.match(codeEditorSrc, /data-testid="code-inline-chat"[\s\S]*?<textarea[\s\S]*?aria-label=\{t\('codeEditor\.inlinePlaceholder'\)\}/, 'CodeEditor inline chat textarea must have localized aria-label')

  const pdfToolbarSrc = fs.readFileSync(path.join(repoRoot, 'src/lightweight-office/components/PdfToolbar.tsx'), 'utf8')
  assert.match(pdfToolbarSrc, /import\s+\{\s*ListboxTriggerButton\s*\}\s+from\s+['"]\.\/ListboxTriggerButton['"]/, 'PdfToolbar must import ListboxTriggerButton')
  for (const testId of ['pdf-font-family', 'pdf-font-size', 'pdf-font-color', 'pdf-export']) {
    assert.match(
      pdfToolbarSrc,
      new RegExp(`<ListboxTriggerButton[\\s\\S]*?data-testid="${testId}"`),
      `PdfToolbar ${testId} must adopt ListboxTriggerButton`,
    )
  }
}

async function main() {
  await testLiveFeedbackPrimitive()
  await testListboxTriggerButtonPrimitive()
  await testProviderDetailPanelAccessibility()
  testAllComponentSitesAdoptPrimitives()
  console.log('All live-region and popup trigger primitive checks passed.')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
