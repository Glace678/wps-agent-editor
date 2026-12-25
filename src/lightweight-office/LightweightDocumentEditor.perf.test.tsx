import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

interface JsdomInstance {
  window: Window & typeof globalThis & {
    DOMRect?: typeof DOMRect
    matchMedia?: (query: string) => MediaQueryList
  }
}

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string, options: { url: string }) => JsdomInstance
}

// Bootstrap JSDOM before importing React / store modules that inspect window or document.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
})

const globalRecord = globalThis as unknown as Record<string, unknown>
globalRecord.IS_REACT_ACT_ENVIRONMENT = true
globalRecord.window = dom.window
globalRecord.document = dom.window.document
Object.defineProperty(globalThis, 'navigator', {
  value: dom.window.navigator,
  configurable: true,
})
globalRecord.HTMLElement = dom.window.HTMLElement
globalRecord.Element = dom.window.Element
globalRecord.Node = dom.window.Node
globalRecord.Event = dom.window.Event
globalRecord.MouseEvent = dom.window.MouseEvent
globalRecord.KeyboardEvent = dom.window.KeyboardEvent
globalRecord.CustomEvent = dom.window.CustomEvent
globalRecord.MutationObserver = dom.window.MutationObserver
globalRecord.DOMRect = dom.window.DOMRect ?? class DOMRect {
  x = 0
  y = 0
  width = 0
  height = 0
  top = 0
  left = 0
  right = 0
  bottom = 0
  toJSON() {
    return {}
  }
}
globalRecord.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (!dom.window.matchMedia) {
  dom.window.matchMedia = () => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })
}
globalRecord.matchMedia = dom.window.matchMedia
globalRecord.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0)
globalRecord.cancelAnimationFrame = (id: number) => clearTimeout(id)

import React, { Component, Profiler, act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { TooltipProvider } from '@/components/ui/tooltip'
import { registerDocumentDirtyProbe, useEditorStore } from '@/stores/editor.store'
import { useFileSessionStore } from '@/stores/file-session.store'
import { LightweightDocumentEditor } from './LightweightDocumentEditor'

interface FiberNode {
  type: unknown
  flags: number
  stateNode?: { current?: FiberNode } | null
  child: FiberNode | null
  sibling: FiberNode | null
  memoizedState: HookNode | null
}

interface HookNode {
  memoizedState: unknown
  next: HookNode | null
}

class QuietErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  state = { hasError: false }
  static getDerivedStateFromError() {
    return { hasError: true }
  }
  componentDidCatch() {
    // Ignore lazy editor chunk load failures inside headless JSDOM.
  }
  render() {
    return this.state.hasError ? null : this.props.children
  }
}

function findEditorFiber(container: HTMLElement): FiberNode {
  const containerKey = Object.keys(container).find((key) => key.startsWith('__reactContainer$'))
  assert.ok(containerKey, 'Expected React root container fiber key')
  const initialRoot = (container as unknown as Record<string, FiberNode>)[containerKey]
  const rootFiber = initialRoot.stateNode?.current ?? initialRoot
  const stack: FiberNode[] = [rootFiber]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === LightweightDocumentEditor) return node
    if (node.sibling) stack.push(node.sibling)
    if (node.child) stack.push(node.child)
  }
  throw new Error('Could not find LightweightDocumentEditor fiber')
}

interface EditorMemoSnapshot {
  switchTabByOffset: unknown
  closeActiveTab: unknown
  tabNav: { nextTab: unknown; previousTab: unknown; closeActiveTab: unknown }
  codeHandlers: { save: unknown; nextTab: unknown; previousTab: unknown; close: unknown }
}

function readEditorMemoSnapshot(container: HTMLElement): EditorMemoSnapshot {
  const fiber = findEditorFiber(container)
  let switchTabByOffset: unknown = null
  let tabNav: EditorMemoSnapshot['tabNav'] | null = null
  let codeHandlers: EditorMemoSnapshot['codeHandlers'] | null = null

  let hook = fiber.memoizedState
  while (hook) {
    const state = hook.memoizedState
    if (Array.isArray(state) && state.length === 2) {
      const value = state[0]
      if (typeof value === 'function' && value.toString().includes('tabIndexByOffset')) {
        switchTabByOffset = value
      } else if (
        value
        && typeof value === 'object'
        && 'nextTab' in value
        && 'previousTab' in value
        && 'closeActiveTab' in value
      ) {
        tabNav = value as EditorMemoSnapshot['tabNav']
      } else if (
        value
        && typeof value === 'object'
        && 'save' in value
        && 'nextTab' in value
        && 'previousTab' in value
        && 'close' in value
        && 'selectAll' in value
      ) {
        codeHandlers = value as EditorMemoSnapshot['codeHandlers']
      }
    }
    hook = hook.next
  }

  assert.ok(switchTabByOffset, 'Expected switchTabByOffset useCallback hook')
  assert.ok(tabNav, 'Expected tabNav useMemo hook')
  assert.ok(codeHandlers, 'Expected codeHandlers useMemo hook')

  return {
    switchTabByOffset,
    closeActiveTab: tabNav.closeActiveTab,
    tabNav,
    codeHandlers,
  }
}

function getRenderedTabs(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'))
}

function getActiveTabElement(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function runTests(): Promise<void> {
  const container = document.getElementById('root')!
  const root = createRoot(container)
  let commitCount = 0

  const onRender: React.ProfilerOnRenderCallback = () => {
    try {
      const editorFiber = findEditorFiber(container)
      // React 18 FiberFlags.PerformedWork === 1 on the committed current tree:
      // only set when LightweightDocumentEditor itself rendered (not bailed out).
      if ((editorFiber.flags & 1) !== 0) {
        commitCount += 1
      }
    } catch {
      // Ignore before initial mount completes.
    }
  }

  // Hydrate 3 clean tabs before mounting the editor shell.
  const fileA = '/workspace/alpha.txt'
  const fileB = '/workspace/beta.txt'
  const fileC = '/workspace/gamma.txt'

  useEditorStore.setState({
    currentFile: null,
    fileName: null,
    editorReady: false,
    isDirty: false,
  })
  useFileSessionStore.getState().hydrate({
    mainDirectory: '/workspace',
    currentDirectory: '/workspace',
    recentDirectories: ['/workspace'],
    openFiles: [fileA, fileB, fileC],
    activeFile: fileA,
  })

  await act(async () => {
    root.render(
      <QuietErrorBoundary>
        <TooltipProvider>
          <Profiler id="LightweightDocumentEditor" onRender={onRender}>
            <LightweightDocumentEditor />
          </Profiler>
        </TooltipProvider>
      </QuietErrorBoundary>,
    )
  })
  await flushMicrotasks()

  const tabs = getRenderedTabs(container)
  assert.equal(tabs.length, 3, 'Expected 3 hydrated document tabs')
  assert.equal(
    getActiveTabElement(container)?.getAttribute('data-agent-attachment-path'),
    fileA,
    'Expected initial active tab to be alpha.docx',
  )

  // 1. Clean tab click must commit LightweightDocumentEditor once (not 3 times)
  //    and preserve shortcut callback & memo identities.
  const beforeSwitch = readEditorMemoSnapshot(container)
  commitCount = 0

  await act(async () => {
    tabs[1].click()
  })
  await flushMicrotasks()

  assert.equal(
    useEditorStore.getState().currentFile,
    fileB,
    'Expected currentFile to update to beta.docx',
  )
  assert.equal(
    getActiveTabElement(container)?.getAttribute('data-agent-attachment-path'),
    fileB,
    'Expected active tab to update to beta.docx',
  )
  assert.equal(
    commitCount,
    1,
    `Expected clean tab click to commit LightweightDocumentEditor once, got ${commitCount}`,
  )

  const afterSwitch = readEditorMemoSnapshot(container)
  assert.equal(
    afterSwitch.switchTabByOffset,
    beforeSwitch.switchTabByOffset,
    'Expected switchTabByOffset reference identity to stay stable across tab switch',
  )
  assert.equal(
    afterSwitch.closeActiveTab,
    beforeSwitch.closeActiveTab,
    'Expected closeActiveTab reference identity to stay stable across tab switch',
  )
  assert.equal(
    afterSwitch.tabNav,
    beforeSwitch.tabNav,
    'Expected tabNav memo reference identity to stay stable across tab switch',
  )
  assert.equal(
    afterSwitch.codeHandlers,
    beforeSwitch.codeHandlers,
    'Expected codeHandlers memo reference identity to stay stable across tab switch',
  )

  // 2. Writing back to useFileSessionStore via setDocuments must NOT trigger
  //    an extra render of LightweightDocumentEditor.
  commitCount = 0
  await act(async () => {
    useFileSessionStore.getState().setDocuments([fileA, fileB, fileC], fileC)
  })
  assert.equal(
    commitCount,
    0,
    `Expected setDocuments persistence write not to re-render LightweightDocumentEditor, got ${commitCount}`,
  )

  // 3. Clicking another tab while the current tab is dirty must keep activeTabId
  //    on the dirty tab until the SaveConfirmDialog resolves.
  const unregisterDirtyProbe = registerDocumentDirtyProbe(fileB, () => true)
  try {
    await act(async () => {
      tabs[2].click()
    })
    await flushMicrotasks()

    assert.equal(
      useEditorStore.getState().currentFile,
      fileB,
      'Expected navigation guard to keep currentFile on dirty tab beta.docx',
    )
    assert.equal(
      getActiveTabElement(container)?.getAttribute('data-agent-attachment-path'),
      fileB,
      'Expected activeTabId to remain on dirty tab beta.docx while dialog is open',
    )
    const dialog = container.querySelector('[role="dialog"]')
    assert.ok(dialog, 'Expected SaveConfirmDialog to appear for dirty tab switch')

    // Click "Don't Save" button (second action button inside dialog) to discard and proceed.
    const buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
    const dontSaveButton = buttons.find((button) =>
      /don't save|不保存/i.test(button.textContent ?? ''),
    )
    assert.ok(dontSaveButton, 'Expected Don\'t Save button in SaveConfirmDialog')

    await act(async () => {
      dontSaveButton.click()
    })
    await flushMicrotasks()

    assert.equal(
      useEditorStore.getState().currentFile,
      fileC,
      'Expected currentFile to advance to gamma.docx after discarding dirty changes',
    )
    assert.equal(
      getActiveTabElement(container)?.getAttribute('data-agent-attachment-path'),
      fileC,
      'Expected activeTabId to advance to gamma.docx after SaveConfirmDialog resolves',
    )
  } finally {
    unregisterDirtyProbe()
  }

  await act(async () => {
    root.unmount()
  })

  console.log('PASS  LightweightDocumentEditor single-commit tab switch, session non-subscription, stable shortcut memos, and dirty navigation guard')
}

runTests().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
