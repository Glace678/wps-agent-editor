import assert from 'node:assert/strict'
import Module from 'node:module'
import { JSDOM } from 'jsdom'

// Stub Vite static asset imports (.svg, .png, .css) and Vite-only import.meta.glob modules in Node/JSDOM.
const moduleInternals = Module as unknown as {
  _extensions: Record<string, (mod: { exports: unknown }, filename: string) => void>
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
for (const ext of ['.svg', '.png', '.jpg', '.jpeg', '.webp', '.css']) {
  moduleInternals._extensions[ext] = (mod, filename) => {
    mod.exports = filename
  }
}
const origModuleLoad = moduleInternals._load
moduleInternals._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request.endsWith('/lib/provider-logos') || request === '@/lib/provider-logos') {
    return {
      getProviderLogo: () => null,
      resolveProviderLogo: () => null,
      resolveProviderLogoAsset: () => null,
      loadProviderLogoAsset: async () => null,
    }
  }
  return origModuleLoad.call(this, request, parent, isMain)
}

// 1. Set up JSDOM and React DevTools hook BEFORE importing React / ReactDOM.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1/',
})

const { window: jsdomWindow } = dom

Object.defineProperty(globalThis, 'window', { value: jsdomWindow, configurable: true, writable: true })
Object.defineProperty(globalThis, 'document', { value: jsdomWindow.document, configurable: true, writable: true })
Object.defineProperty(globalThis, 'navigator', { value: jsdomWindow.navigator, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: jsdomWindow.HTMLElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLTextAreaElement', { value: jsdomWindow.HTMLTextAreaElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Element', { value: jsdomWindow.Element, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Node', { value: jsdomWindow.Node, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Event', { value: jsdomWindow.Event, configurable: true, writable: true })
Object.defineProperty(globalThis, 'KeyboardEvent', { value: jsdomWindow.KeyboardEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'MouseEvent', { value: jsdomWindow.MouseEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'CustomEvent', { value: jsdomWindow.CustomEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'getComputedStyle', { value: jsdomWindow.getComputedStyle.bind(jsdomWindow), configurable: true, writable: true })
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true })

// Stub ResizeObserver & matchMedia for Radix ScrollArea / Tooltip
class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, 'ResizeObserver', { value: MockResizeObserver, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'ResizeObserver', { value: MockResizeObserver, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'matchMedia', {
  value: () => ({
    matches: false,
    media: '',
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  }),
  configurable: true,
  writable: true,
})

// Controlled requestAnimationFrame queue to verify rAF scheduling and cancellation
let nextRafId = 1
const pendingRafs = new Map<number, FrameRequestCallback>()
let rafScheduledCount = 0
let rafCanceledCount = 0

const mockRaf = (cb: FrameRequestCallback): number => {
  const id = nextRafId++
  rafScheduledCount += 1
  pendingRafs.set(id, cb)
  return id
}
const mockCancelRaf = (id: number): void => {
  if (pendingRafs.delete(id)) {
    rafCanceledCount += 1
  }
}
Object.defineProperty(globalThis, 'requestAnimationFrame', { value: mockRaf, configurable: true, writable: true })
Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: mockCancelRaf, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'requestAnimationFrame', { value: mockRaf, configurable: true, writable: true })
Object.defineProperty(jsdomWindow, 'cancelAnimationFrame', { value: mockCancelRaf, configurable: true, writable: true })

function flushAnimationFrames() {
  const callbacks = [...pendingRafs.values()]
  pendingRafs.clear()
  for (const cb of callbacks) cb(16)
}

// Instrument textarea.scrollHeight to detect synchronous layout reads vs rAF reads
let mockScrollHeight = 84
let scrollHeightReads = 0
Object.defineProperty(jsdomWindow.HTMLTextAreaElement.prototype, 'scrollHeight', {
  configurable: true,
  get() {
    scrollHeightReads += 1
    return mockScrollHeight
  },
})

// Install React DevTools fiber commit hook to count component renders accurately
interface FiberNode {
  type: unknown
  flags: number
  actualStartTime?: number
  alternate: FiberNode | null
  child: FiberNode | null
  sibling: FiberNode | null
}

let trackingRenders = false
const renderCounts: Record<string, number> = {}
const lastRenderedStartTime = new WeakMap<FiberNode, number>()

function getFiberName(fiber: FiberNode): string | null {
  const t = fiber.type as Record<string, unknown> | ((...args: unknown[]) => unknown) | string | null
  if (!t || typeof t === 'string') return null
  if (typeof t === 'function') return (t as { displayName?: string; name?: string }).displayName || t.name || null
  if (typeof t === 'object') {
    if (typeof t.displayName === 'string') return t.displayName
    const inner = (t.type ?? t.render) as { displayName?: string; name?: string } | undefined
    if (inner) return inner.displayName || inner.name || null
  }
  return null
}

function walkFiber(fiber: FiberNode | null, countThisCommit: boolean) {
  if (!fiber) return
  const startTime = typeof fiber.actualStartTime === 'number' ? fiber.actualStartTime : -1
  // React 18 PerformedWork flag is 1 (0b1). Compare actualStartTime against the
  // last recorded value for this fiber so untouched descendants carrying a stale
  // PerformedWork flag from an earlier mount/commit are not miscounted.
  const renderedNow = (fiber.flags & 1) !== 0 && startTime >= 0 && lastRenderedStartTime.get(fiber) !== startTime
  if (renderedNow) {
    lastRenderedStartTime.set(fiber, startTime)
    if (countThisCommit) {
      const name = getFiberName(fiber)
      if (name) {
        renderCounts[name] = (renderCounts[name] ?? 0) + 1
      }
    }
  }
  walkFiber(fiber.child, countThisCommit)
  walkFiber(fiber.sibling, countThisCommit)
}

function resetRenderCounts() {
  for (const key of Object.keys(renderCounts)) delete renderCounts[key]
}

Object.defineProperty(globalThis, '__REACT_DEVTOOLS_GLOBAL_HOOK__', {
  value: {
    supportsFiber: true,
    renderers: new Map(),
    inject(renderer: unknown) {
      const id = this.renderers.size + 1
      this.renderers.set(id, renderer)
      return id
    },
    onCommitFiberRoot(_id: number, root: { current: FiberNode }) {
      walkFiber(root.current, trackingRenders)
    },
    onCommitFiberUnmount() {},
  },
  configurable: true,
  writable: true,
})

// 2. Dynamically import React, ReactDOM, store, and AgentChat AFTER globals & hook are installed.
async function main() {
const React = await import('react')
const { act } = React
const { createRoot } = await import('react-dom/client')
const tooltipPath = '../src/components/ui/tooltip'
const storePath = '../src/stores/agent.store'
const agentChatPath = '../src/components/agent/AgentChat'
const { TooltipProvider } = await import(tooltipPath)
const { useAgentStore } = await import(storePath)
const { AgentChat } = await import(agentChatPath)

// Seed store with two agents and a populated conversation for agent-1
const agents = [
  {
    id: 'agent-1',
    name: 'Writer',
    role: 'Assistant',
    systemPrompt: '',
    providerId: 'openai',
    model: 'gpt-5',
    reasoning: { kind: 'effort' as const, value: 'medium' as const },
    color: '#2563eb',
    enabled: true,
  },
  {
    id: 'agent-2',
    name: 'Reviewer',
    role: 'Reviewer',
    systemPrompt: '',
    providerId: 'openai',
    model: 'gpt-5',
    reasoning: { kind: 'effort' as const, value: 'high' as const },
    color: '#10b981',
    enabled: true,
  },
]

useAgentStore.setState({
  agents,
  activeAgentId: 'agent-1',
  messages: {
    'agent-1': Array.from({ length: 20 }, (_, i) => ({
      id: `msg-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Message #${i + 1} content`,
      timestamp: 1700000000000 + i * 1000,
    })),
    'agent-2': [],
  },
  drafts: {},
  attachmentDrafts: {},
})

const sentMessages: Array<{ content: string; attachments: unknown[] }> = []
const noopAsync = async () => {}
const noop = () => {}

function makeProps(
  agentId: string,
  overrides: Partial<{
    isRunning: boolean
    onSend: (content: string, attachments: unknown[]) => void | boolean | Promise<void | boolean>
  }> = {},
) {
  const agent = agents.find((a) => a.id === agentId)!
  return {
    agentId,
    agentName: agent.name,
    providerId: agent.providerId,
    model: agent.model,
    reasoning: agent.reasoning,
    conversations: [],
    activeConversationId: `conv-${agentId}`,
    isImportingCodex: false,
    codexImportResult: null,
    isRunning: overrides.isRunning ?? false,
    onStop: noop,
    onSend: overrides.onSend ?? ((content: string, attachments: unknown[]) => {
      sentMessages.push({ content, attachments })
    }),
    onSelectModel: noopAsync,
    onSelectReasoning: noopAsync,
    onConfigureProviders: noop,
    onEditAgent: noop,
    onClearHistory: noop,
    onNewConversation: noop,
    onImportCodex: noop,
    onLoadConversation: noopAsync,
  }
}

const container = jsdomWindow.document.getElementById('root')!
const root = createRoot(container)

function renderChat(
  agentId: string,
  overrides: Partial<{
    isRunning: boolean
    onSend: (content: string, attachments: unknown[]) => void | boolean | Promise<void | boolean>
  }> = {},
) {
  act(() => {
    root.render(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(AgentChat, makeProps(agentId, overrides)),
      ),
    )
  })
}

function setNativeTextareaValue(textarea: { value: string; dispatchEvent: (event: Event) => boolean }, value: string) {
  const setter = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(textarea, value)
  textarea.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
}

// Initial mount
renderChat('agent-1')
flushAnimationFrames()

const textarea = container.querySelector('[data-testid="agent-message-input"]') as (Element & { value: string; style: CSSStyleDeclaration; dispatchEvent: (event: Event) => boolean }) | null
assert.ok(textarea, 'agent-message-input textarea must be rendered')

// --- Test 1: Keystroke isolation & rAF-scheduled resize ---
resetRenderCounts()
scrollHeightReads = 0
rafScheduledCount = 0
rafCanceledCount = 0
trackingRenders = true

const typed = 'hello12345'
let currentValue = ''
for (const ch of typed) {
  currentValue += ch
  act(() => {
    setNativeTextareaValue(textarea, currentValue)
  })
}

trackingRenders = false

assert.equal(useAgentStore.getState().drafts['agent-1'], typed, 'drafts[agent-1] must reflect typed characters')
assert.equal(textarea.value, typed, 'textarea value must match typed characters')
assert.equal(
  renderCounts.AgentChatTranscript ?? 0,
  0,
  `AgentChatTranscript should not re-render on keystrokes (got ${renderCounts.AgentChatTranscript ?? 0})`,
)
assert.equal(
  renderCounts.AgentMessageList ?? 0,
  0,
  `AgentMessageList should not re-render on keystrokes (got ${renderCounts.AgentMessageList ?? 0})`,
)
assert.equal(
  renderCounts.AgentReasoningPicker ?? 0,
  0,
  `AgentReasoningPicker should not re-render on keystrokes (got ${renderCounts.AgentReasoningPicker ?? 0})`,
)
assert.equal(
  renderCounts.AgentChat ?? 0,
  0,
  `AgentChat root should not re-render on keystrokes (got ${renderCounts.AgentChat ?? 0})`,
)

// Synchronous scrollHeight must NOT have been read during the 10 keystrokes before rAF flushes
assert.equal(
  scrollHeightReads,
  0,
  `scrollHeight must not be read synchronously in commit-time useEffect (got ${scrollHeightReads} reads before rAF)`,
)
assert.ok(rafScheduledCount >= typed.length, 'textarea resize must be scheduled via requestAnimationFrame')
assert.ok(rafCanceledCount >= typed.length - 1, 'rapid typing must cancel superseded animation frames')

// Flush the single remaining rAF and confirm height is applied
mockScrollHeight = 96
flushAnimationFrames()
assert.equal(scrollHeightReads, 1, 'only the latest rAF should measure scrollHeight')
assert.equal(textarea.style.height, '96px', 'textarea height should update on rAF flush')

// --- Test 2: IME composition guard & Enter-to-send ---
act(() => {
  const composingEvent = new jsdomWindow.KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  })
  Object.defineProperty(composingEvent, 'isComposing', { value: true })
  textarea.dispatchEvent(composingEvent)
})
assert.equal(sentMessages.length, 0, 'Enter during IME composition must not send')
assert.equal(useAgentStore.getState().drafts['agent-1'], typed, 'draft must remain intact during IME composition')

act(() => {
  const shiftEnterEvent = new jsdomWindow.KeyboardEvent('keydown', {
    key: 'Enter',
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  })
  textarea.dispatchEvent(shiftEnterEvent)
})
assert.equal(sentMessages.length, 0, 'Shift+Enter must not send')

act(() => {
  const enterEvent = new jsdomWindow.KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  })
  textarea.dispatchEvent(enterEvent)
})
assert.equal(sentMessages.length, 1, 'Enter must trigger onSend')
assert.equal(sentMessages[0].content, typed, 'onSend must receive trimmed draft text')
assert.equal(useAgentStore.getState().drafts['agent-1'], '', 'draft must be cleared after send')

// --- Test 3: Per-agent draft switching ---
act(() => {
  setNativeTextareaValue(textarea, 'Draft for agent 1')
})
assert.equal(useAgentStore.getState().drafts['agent-1'], 'Draft for agent 1')

renderChat('agent-2')
flushAnimationFrames()
const textareaAgent2 = container.querySelector('[data-testid="agent-message-input"]') as (Element & { value: string; dispatchEvent: (event: Event) => boolean })
assert.equal(textareaAgent2.value, '', 'agent-2 should start with empty draft')

act(() => {
  setNativeTextareaValue(textareaAgent2, 'Draft for agent 2')
})
assert.equal(useAgentStore.getState().drafts['agent-2'], 'Draft for agent 2')

renderChat('agent-1')
flushAnimationFrames()
assert.equal(
  (container.querySelector('[data-testid="agent-message-input"]') as (Element & { value: string })).value,
  'Draft for agent 1',
  'switching back to agent-1 must restore agent-1 draft',
)

// --- Test 4: Starter prompt populates draft and focuses textarea ---
renderChat('agent-2')
flushAnimationFrames()
act(() => {
  useAgentStore.getState().setDraft('agent-2', '')
})
const starterButtons = ([...container.querySelectorAll('button')] as Array<Element & { click: () => void }>).filter(
  (btn) => !btn.getAttribute('data-testid') && btn.textContent?.trim(),
)
assert.ok(starterButtons.length > 0, 'agent-2 with empty history should render starter prompt buttons')

act(() => {
  starterButtons[0].click()
})
const promptDraft = useAgentStore.getState().drafts['agent-2']
assert.ok(promptDraft && promptDraft.length > 0, 'clicking a starter prompt must populate drafts[agent-2]')
const activeTextarea = container.querySelector('[data-testid="agent-message-input"]') as (Element & { value: string })
assert.equal(activeTextarea.value, promptDraft, 'textarea must display starter prompt text')
assert.equal(jsdomWindow.document.activeElement, activeTextarea, 'clicking a starter prompt must focus the textarea')

// --- Test 5: Store isRunning guard preserves draft text & attachments even when prop isRunning is stale (false) ---
const sampleAttachment = {
  path: '/tmp/sample-report.docx',
  name: 'sample-report.docx',
  source: 'picker' as const,
}

renderChat('agent-1', { isRunning: false })
flushAnimationFrames()

const sentBeforeRunningGuard = sentMessages.length
act(() => {
  useAgentStore.setState({
    isRunning: true,
    drafts: { ...useAgentStore.getState().drafts, 'agent-1': 'Rapid follow-up draft' },
    attachmentDrafts: { ...useAgentStore.getState().attachmentDrafts, 'agent-1': [sampleAttachment] },
  })
})

const runningGuardTextarea = container.querySelector('[data-testid="agent-message-input"]') as (Element & { value: string; dispatchEvent: (event: Event) => boolean })
act(() => {
  runningGuardTextarea.dispatchEvent(new jsdomWindow.KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  }))
})

assert.equal(sentMessages.length, sentBeforeRunningGuard, 'handleSend must not call onSend when store.isRunning is true despite stale prop isRunning=false')
assert.equal(useAgentStore.getState().drafts['agent-1'], 'Rapid follow-up draft', 'text draft must be preserved when store.isRunning is true')
assert.equal(useAgentStore.getState().attachmentDrafts['agent-1']?.length, 1, 'draft attachments must be preserved when store.isRunning is true')

// Attachment-only draft must also be preserved when store.isRunning is true (click send button path)
act(() => {
  useAgentStore.setState({
    isRunning: true,
    drafts: { ...useAgentStore.getState().drafts, 'agent-1': '' },
    attachmentDrafts: { ...useAgentStore.getState().attachmentDrafts, 'agent-1': [sampleAttachment] },
  })
})
const sendBtnWhileStoreRunning = container.querySelector('[data-testid="agent-send"]') as (Element & { click: () => void }) | null
assert.ok(sendBtnWhileStoreRunning, 'send button should still be rendered while prop isRunning is stale false')
act(() => {
  sendBtnWhileStoreRunning.click()
})
assert.equal(sentMessages.length, sentBeforeRunningGuard, 'send button click must not call onSend when store.isRunning is true')
assert.equal(useAgentStore.getState().attachmentDrafts['agent-1']?.length, 1, 'attachment-only draft must be preserved when store.isRunning is true')

// --- Test 6: Returning false from onSend preserves draft text & attachments; undefined/true still clears them ---
let rejectedCalls = 0
act(() => {
  useAgentStore.setState({
    isRunning: false,
    drafts: { ...useAgentStore.getState().drafts, 'agent-1': 'Rejected draft text' },
    attachmentDrafts: { ...useAgentStore.getState().attachmentDrafts, 'agent-1': [sampleAttachment] },
  })
})
renderChat('agent-1', {
  isRunning: false,
  onSend: () => {
    rejectedCalls += 1
    return false
  },
})
flushAnimationFrames()

const rejectTextarea = container.querySelector('[data-testid="agent-message-input"]') as (Element & { value: string; dispatchEvent: (event: Event) => boolean })
act(() => {
  rejectTextarea.dispatchEvent(new jsdomWindow.KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  }))
})
assert.equal(rejectedCalls, 1, 'onSend should be invoked when store.isRunning is false')
assert.equal(useAgentStore.getState().drafts['agent-1'], 'Rejected draft text', 'text draft must be preserved when onSend returns false')
assert.equal(useAgentStore.getState().attachmentDrafts['agent-1']?.length, 1, 'draft attachments must be preserved when onSend returns false')

// Normal idle send returning undefined (void) must clear both text draft and attachments
let acceptedCalls = 0
renderChat('agent-1', {
  isRunning: false,
  onSend: () => {
    acceptedCalls += 1
  },
})
flushAnimationFrames()

const acceptSendBtn = container.querySelector('[data-testid="agent-send"]') as (Element & { click: () => void }) | null
assert.ok(acceptSendBtn, 'send button must be rendered in idle state')
act(() => {
  acceptSendBtn.click()
})
assert.equal(acceptedCalls, 1, 'onSend should be invoked on normal idle send')
assert.equal(useAgentStore.getState().drafts['agent-1'], '', 'text draft must be cleared after accepted send')
assert.equal(useAgentStore.getState().attachmentDrafts['agent-1']?.length ?? 0, 0, 'draft attachments must be cleared after accepted send')

act(() => {
  root.unmount()
})

console.log('PASS agent chat keystroke isolation (0 transcript/message-list/reasoning-picker renders, rAF resize, IME guard, per-agent drafts, starter prompt focus, send guard preserves drafts)')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
