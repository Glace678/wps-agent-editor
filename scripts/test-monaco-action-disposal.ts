import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DebugCommand } from '../src/types/code'

const MONACO_DOC_PATH = '../src/lightweight-office/editors/use-monaco-document'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const mockMonacoModule = {
  Uri: { file: (p: string) => ({ toString: () => `file://${p}` }) },
  KeyMod: { CtrlCmd: 2048, Shift: 1024, Alt: 512 },
  KeyCode: {
    KeyS: 49,
    Tab: 2,
    KeyW: 53,
    KeyN: 44,
    F12: 70,
    KeyH: 38,
    KeyI: 39,
    F2: 60,
    KeyR: 48,
    F5: 63,
    F10: 68,
    F11: 69,
  },
  editor: {
    defineTheme: () => {},
    getModel: () => null,
    getModels: () => [],
    createModel: () => { throw new Error('unexpected createModel') },
    setModelLanguage: () => {},
    MouseTargetType: { GUTTER_GLYPH_MARGIN: 2, GUTTER_LINE_NUMBERS: 3 },
  },
  typescript: {
    ScriptTarget: { ESNext: 99 },
    ModuleKind: { ESNext: 99 },
    ModuleResolutionKind: { NodeJs: 2 },
    JsxEmit: { ReactJSX: 4 },
    typescriptDefaults: {
      getCompilerOptions: () => ({}),
      setCompilerOptions: () => {},
      getDiagnosticsOptions: () => ({ noSemanticValidation: false, noSyntaxValidation: false }),
      setDiagnosticsOptions: () => {},
      setEagerModelSync: () => {},
    },
    javascriptDefaults: {
      getCompilerOptions: () => ({}),
      setCompilerOptions: () => {},
      getDiagnosticsOptions: () => ({ noSemanticValidation: true, noSyntaxValidation: false }),
      setDiagnosticsOptions: () => {},
      setEagerModelSync: () => {},
    },
  },
  json: { jsonDefaults: { diagnosticsOptions: {}, setDiagnosticsOptions: () => {} } },
  css: {
    cssDefaults: { options: {}, setOptions: () => {} },
    scssDefaults: { options: {}, setOptions: () => {} },
    lessDefaults: { options: {}, setOptions: () => {} },
  },
  html: {
    htmlDefaults: { options: {}, setOptions: () => {} },
    handlebarDefaults: { options: {}, setOptions: () => {} },
    razorDefaults: { options: {}, setOptions: () => {} },
  },
}

const moduleWithLoad = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
const originalLoad = moduleWithLoad._load
moduleWithLoad._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request.endsWith('?worker')) {
    return { __esModule: true, default: class MockWorker { terminate() {} } }
  }
  if (request === 'monaco-editor' || request === 'monaco-editor/editor/editor.api') {
    return mockMonacoModule
  }
  if (request === 'monaco-editor/languages/features/typescript/register') {
    return mockMonacoModule.typescript
  }
  if (request === 'monaco-editor/languages/features/json/register') {
    return mockMonacoModule.json
  }
  if (request === 'monaco-editor/languages/features/css/register') {
    return mockMonacoModule.css
  }
  if (request === 'monaco-editor/languages/features/html/register') {
    return mockMonacoModule.html
  }
  if (
    request.startsWith('monaco-editor/features/')
    || request.startsWith('monaco-editor/editor/contrib/')
    || request.startsWith('monaco-editor/editor/common/services/')
  ) {
    return {}
  }
  if (request.startsWith('monaco-editor/languages/definitions/')) {
    return { conf: {}, language: { tokenizer: {} } }
  }
  return originalLoad.call(this, request, parent, isMain)
}

interface ActionDescriptor {
  id: string
  label: string
  keybindings?: number[]
  contextMenuGroupId?: string
  precondition?: string
  keybindingContext?: string
  run: (...args: unknown[]) => void | Promise<void>
}

interface DynamicKeybindingEntry {
  command: string
  keybinding: number
  editorId: string
  handler: (...args: unknown[]) => void | Promise<void>
}

// Mirrors Monaco 0.56.0 StandaloneCodeEditor.addAction + StandaloneKeybindingService.addDynamicKeybinding
// semantics verified in node_modules/monaco-editor/esm/vs/editor/standalone/browser/standaloneCodeEditor.js.
class MockStandaloneRegistry {
  commands = new Map<string, (...args: unknown[]) => void | Promise<void>>()
  dynamicKeybindings: DynamicKeybindingEntry[] = []

  createEditor(editorId: string) {
    const actions = new Map<string, ActionDescriptor>()
    return {
      id: editorId,
      actions,
      addAction: (descriptor: ActionDescriptor) => {
        assert.equal(typeof descriptor.id, 'string')
        assert.equal(typeof descriptor.label, 'string')
        assert.equal(typeof descriptor.run, 'function')
        const uniqueId = `${editorId}:${descriptor.id}`
        this.commands.set(uniqueId, descriptor.run)
        const addedEntries: DynamicKeybindingEntry[] = []
        for (const kb of descriptor.keybindings ?? []) {
          const entry: DynamicKeybindingEntry = {
            command: uniqueId,
            keybinding: kb,
            editorId,
            handler: descriptor.run,
          }
          addedEntries.push(entry)
          this.dynamicKeybindings.push(entry)
        }
        actions.set(descriptor.id, descriptor)
        let disposed = false
        return {
          dispose: () => {
            if (disposed) return
            disposed = true
            this.commands.delete(uniqueId)
            for (const entry of addedEntries) {
              const idx = this.dynamicKeybindings.indexOf(entry)
              if (idx !== -1) this.dynamicKeybindings.splice(idx, 1)
            }
            actions.delete(descriptor.id)
          },
        }
      },
    }
  }
}

async function main(): Promise<void> {
  // 1. Source audit: 0 editor.addCommand calls, addAction used with disposables, no contextMenuGroupId.
  const sourcePath = path.join(root, 'src/lightweight-office/editors/use-monaco-document.tsx')
  const source = fs.readFileSync(sourcePath, 'utf8')
  const addCommandMatches = source.match(/\.addCommand\s*\(/g) ?? []
  assert.equal(addCommandMatches.length, 0, 'use-monaco-document.tsx must contain 0 addCommand calls')
  assert.match(source, /editor\.addAction\s*\(/, 'use-monaco-document.tsx must register shortcuts via editor.addAction')
  assert.match(source, /disposables\.push\s*\(\s*\.\.\.registerMonacoDocumentActions\(/, 'action disposables must be pushed into mount disposables')
  assert.match(source, /disposables\.forEach\(\(disposable\) => disposable\.dispose\(\)\)/, 'unmount must dispose tracked disposables')
  assert.doesNotMatch(source, /contextMenuGroupId/, 'custom CodeEditor context menu must not be polluted with contextMenuGroupId')

  // 2. Runtime behavior & multi-instance mount/unmount disposal tests.
  const mod = (await import(MONACO_DOC_PATH)) as {
    registerMonacoDocumentActions: (
      editor: { addAction: (descriptor: ActionDescriptor) => { dispose: () => void } },
      handlers: {
        saveCurrentRef: { current: () => Promise<void> }
        onShellNextTabRef: { current: (() => void) | undefined }
        onShellPreviousTabRef: { current: (() => void) | undefined }
        onShellCloseTabRef: { current: (() => void) | undefined }
        executeCommandRef: { current: (command: string) => Promise<void> }
        toggleDebugRef: { current: () => void }
        stopDebugRef: { current: () => Promise<void> }
        restartDebugRef: { current: () => Promise<void> }
        debugCommandRef: { current: (command: DebugCommand) => void }
      },
    ) => { dispose: () => void }[]
  }

  const registry = new MockStandaloneRegistry()
  const events: string[] = []
  const makeHandlers = (tag: string) => ({
    saveCurrentRef: { current: async () => { events.push(`${tag}:save`) } },
    onShellNextTabRef: { current: () => { events.push(`${tag}:next-tab`) } },
    onShellPreviousTabRef: { current: () => { events.push(`${tag}:previous-tab`) } },
    onShellCloseTabRef: { current: () => { events.push(`${tag}:close-tab`) } },
    executeCommandRef: { current: async (command: string) => { events.push(`${tag}:cmd:${command}`) } },
    toggleDebugRef: { current: () => { events.push(`${tag}:debug-toggle`) } },
    stopDebugRef: { current: async () => { events.push(`${tag}:debug-stop`) } },
    restartDebugRef: { current: async () => { events.push(`${tag}:debug-restart`) } },
    debugCommandRef: { current: (command: DebugCommand) => { events.push(`${tag}:debug:${command}`) } },
  })

  // Mount two concurrent editors.
  const editor1 = registry.createEditor('editor:1')
  const editor2 = registry.createEditor('editor:2')
  const disposables1 = mod.registerMonacoDocumentActions(editor1, makeHandlers('e1'))
  const disposables2 = mod.registerMonacoDocumentActions(editor2, makeHandlers('e2'))

  assert.equal(disposables1.length, 20)
  assert.equal(disposables2.length, 20)
  assert.equal(registry.dynamicKeybindings.length, 40)
  assert.equal(registry.commands.size, 40)
  assert.equal(editor1.actions.size, 20)
  assert.equal(editor2.actions.size, 20)

  // Verify every action descriptor has unique id, concise label, no contextMenuGroupId, and expected keybinding.
  const { KeyMod, KeyCode } = mockMonacoModule
  const expectedBindings: Array<[number, string]> = [
    [KeyMod.CtrlCmd | KeyCode.KeyS, 'e1:save'],
    [KeyMod.CtrlCmd | KeyCode.Tab, 'e1:next-tab'],
    [KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.Tab, 'e1:previous-tab'],
    [KeyMod.CtrlCmd | KeyCode.KeyW, 'e1:close-tab'],
    [KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyN, 'e1:cmd:run'],
    [KeyCode.F12, 'e1:cmd:definition'],
    [KeyMod.CtrlCmd | KeyCode.F12, 'e1:cmd:implementation'],
    [KeyMod.Shift | KeyCode.F12, 'e1:cmd:references'],
    [KeyMod.Shift | KeyMod.Alt | KeyCode.F12, 'e1:cmd:all-references'],
    [KeyMod.Shift | KeyMod.Alt | KeyCode.KeyH, 'e1:cmd:call-hierarchy'],
    [KeyMod.CtrlCmd | KeyCode.KeyI, 'e1:cmd:inline-chat'],
    [KeyCode.F2, 'e1:cmd:rename'],
    [KeyMod.CtrlCmd | KeyCode.F2, 'e1:cmd:change-all'],
    [KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyR, 'e1:cmd:refactor'],
    [KeyCode.F5, 'e1:debug-toggle'],
    [KeyMod.Shift | KeyCode.F5, 'e1:debug-stop'],
    [KeyCode.F10, 'e1:debug:step-over'],
    [KeyCode.F11, 'e1:debug:step-into'],
    [KeyMod.Shift | KeyCode.F11, 'e1:debug:step-out'],
    [KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.F5, 'e1:debug-restart'],
  ]

  const seenIds = new Set<string>()
  for (const descriptor of editor1.actions.values()) {
    assert.ok(descriptor.id.length > 0)
    assert.ok(descriptor.label.length > 0)
    assert.equal(descriptor.contextMenuGroupId, undefined)
    assert.ok(!seenIds.has(descriptor.id), `duplicate action id: ${descriptor.id}`)
    seenIds.add(descriptor.id)
  }

  for (const [kb, expectedEvent] of expectedBindings) {
    const match = registry.dynamicKeybindings.find((entry) => entry.editorId === 'editor:1' && entry.keybinding === kb)
    assert.ok(match, `missing keybinding ${kb} for ${expectedEvent}`)
    events.length = 0
    await match.handler()
    assert.deepEqual(events, [expectedEvent])
  }

  // Unmount editor1: editor1's 20 bindings are disposed; editor2's 20 remain active.
  disposables1.forEach((d) => d.dispose())
  assert.equal(registry.dynamicKeybindings.length, 20)
  assert.equal(registry.commands.size, 20)
  assert.equal(editor1.actions.size, 0)
  assert.equal(editor2.actions.size, 20)
  assert.ok(registry.dynamicKeybindings.every((entry) => entry.editorId === 'editor:2'))

  // Unmount editor2: zero dynamic keybindings and zero commands remain.
  disposables2.forEach((d) => d.dispose())
  assert.equal(registry.dynamicKeybindings.length, 0)
  assert.equal(registry.commands.size, 0)
  assert.equal(editor2.actions.size, 0)

  // Repeated mount/unmount cycles (25 mounts) retain zero dynamic keybindings.
  for (let i = 0; i < 25; i += 1) {
    const ed = registry.createEditor(`editor:cycle-${i}`)
    const ds = mod.registerMonacoDocumentActions(ed, makeHandlers(`cycle-${i}`))
    assert.equal(registry.dynamicKeybindings.length, 20)
    ds.forEach((d) => d.dispose())
    assert.equal(registry.dynamicKeybindings.length, 0)
    assert.equal(registry.commands.size, 0)
  }

  console.log('Monaco action registration and disposal tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
