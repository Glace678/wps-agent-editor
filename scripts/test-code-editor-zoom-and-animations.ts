import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CODE_FONT_LINE_HEIGHT_RATIO, CODE_FONT_SIZE_DEFAULT } from '../src/lightweight-office/utils/code-editor-constants'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const codeEditorSrc = fs.readFileSync(
  path.join(root, 'src', 'lightweight-office', 'editors', 'CodeEditor.tsx'),
  'utf8',
)
const monacoDocSrc = fs.readFileSync(
  path.join(root, 'src', 'lightweight-office', 'editors', 'use-monaco-document.tsx'),
  'utf8',
)

// ---------------------------------------------------------------------------
// 1. Source guards: native fontSize zoom without CSS transform scaling
// ---------------------------------------------------------------------------
assert.ok(
  !codeEditorSrc.includes('transform: `scale(') && !codeEditorSrc.includes('editorHostStyle'),
  'CodeEditor.tsx must not scale monaco-editor-host with CSS transform: scale()',
)
assert.ok(
  !/width:\s*`\$\{100\s*\/\s*editorZoom\}%`/.test(codeEditorSrc)
  && !/height:\s*`\$\{100\s*\/\s*editorZoom\}%`/.test(codeEditorSrc),
  'CodeEditor.tsx must not inflate monaco-editor-host with inverse width/height percentages',
)
assert.match(
  codeEditorSrc,
  /className="absolute inset-0"[\s\S]{0,120}data-testid="monaco-editor-host"[\s\S]{0,120}data-code-zoom=\{editorZoom\}/,
  'monaco-editor-host must use absolute inset-0 and preserve data-code-zoom={editorZoom}',
)
assert.ok(
  !/agentCursor\.x\s*\*\s*editorZoom/.test(codeEditorSrc)
  && !/agentCursor\.y\s*\*\s*editorZoom/.test(codeEditorSrc),
  'agent-live-cursor must not multiply Monaco coordinates by editorZoom',
)
assert.match(
  codeEditorSrc,
  /style=\{\{\s*left:\s*agentCursor\.x,\s*top:\s*agentCursor\.y\s*\}\}[\s\S]{0,80}data-testid="agent-live-cursor"/,
  'agent-live-cursor must align directly to Monaco native coordinates',
)
assert.match(
  monacoDocSrc,
  /editor\.updateOptions\(\{\s*fontSize,\s*lineHeight:\s*computeCodeLineHeight\(fontSize\),\s*\}\)/,
  'use-monaco-document.tsx must sync fontSize and lineHeight via editor.updateOptions',
)
assert.match(
  monacoDocSrc,
  /minimap:\s*\{\s*enabled:\s*true,\s*maxColumn:\s*100,\s*renderCharacters:\s*false\s*\}/,
  'minimap rendering must remain enabled during active editing',
)

// ---------------------------------------------------------------------------
// 2. Unit tests: computeCodeLineHeight, resolveMonacoAnimationOptions,
//    and installMonacoAnimationGuards
// ---------------------------------------------------------------------------
const mockMonacoModule = {
  Uri: { file: (p: string) => ({ toString: () => `file://${p}` }) },
  KeyMod: { CtrlCmd: 1, Shift: 2, Alt: 4 },
  KeyCode: { KeyS: 1, Tab: 2, KeyW: 3, KeyN: 4, F12: 5, KeyH: 6, KeyI: 7, F2: 8, KeyR: 9, F5: 10, F10: 11, F11: 12 },
  editor: {
    defineTheme: () => {},
    getModel: () => null,
    getModels: () => [],
    createModel: () => ({ uri: { toString: () => '' }, isDisposed: () => false, dispose: () => {} }),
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

type MonacoDocExports = {
  computeCodeLineHeight: (fontSize: number) => number
  resolveMonacoAnimationOptions: (state: {
    reducedMotion: boolean
    documentHidden: boolean
    editorBlurred: boolean
  }) => {
    smoothScrolling: boolean
    cursorSmoothCaretAnimation: 'on' | 'off'
    cursorBlinking: 'smooth' | 'solid'
  }
  installMonacoAnimationGuards: (
    editor: {
      updateOptions: (options: Record<string, unknown>) => void
      onDidBlurEditorWidget?: (listener: () => void) => { dispose: () => void }
      onDidFocusEditorWidget?: (listener: () => void) => { dispose: () => void }
    },
    initialOptions?: {
      smoothScrolling: boolean
      cursorSmoothCaretAnimation: 'on' | 'off'
      cursorBlinking: 'smooth' | 'solid'
    },
    env?: {
      win?: { matchMedia?: (query: string) => unknown } | null
      doc?: {
        visibilityState: DocumentVisibilityState
        addEventListener: (type: string, listener: () => void) => void
        removeEventListener: (type: string, listener: () => void) => void
      } | null
    },
  ) => { dispose: () => void }
}

const MONACO_DOC_PATH = '../src/lightweight-office/editors/use-monaco-document'

async function main(): Promise<void> {
  const mod = (await import(MONACO_DOC_PATH)) as MonacoDocExports

  // Line height computation matches Math.round(fontSize * CODE_FONT_LINE_HEIGHT_RATIO)
  for (const size of [8, 10, CODE_FONT_SIZE_DEFAULT, 18, 24, 32]) {
    assert.equal(mod.computeCodeLineHeight(size), Math.round(size * CODE_FONT_LINE_HEIGHT_RATIO))
  }

  // Active normal state keeps smooth animations enabled
  assert.deepEqual(
    mod.resolveMonacoAnimationOptions({ reducedMotion: false, documentHidden: false, editorBlurred: false }),
    { smoothScrolling: true, cursorSmoothCaretAnimation: 'on', cursorBlinking: 'smooth' },
  )

  // Reduced motion disables smooth scrolling, smooth caret, and blinking
  assert.deepEqual(
    mod.resolveMonacoAnimationOptions({ reducedMotion: true, documentHidden: false, editorBlurred: false }),
    { smoothScrolling: false, cursorSmoothCaretAnimation: 'off', cursorBlinking: 'solid' },
  )

  // Hidden document or blurred editor pauses cursor blinking without disabling smooth scrolling
  assert.deepEqual(
    mod.resolveMonacoAnimationOptions({ reducedMotion: false, documentHidden: true, editorBlurred: false }),
    { smoothScrolling: true, cursorSmoothCaretAnimation: 'on', cursorBlinking: 'solid' },
  )
  assert.deepEqual(
    mod.resolveMonacoAnimationOptions({ reducedMotion: false, documentHidden: false, editorBlurred: true }),
    { smoothScrolling: true, cursorSmoothCaretAnimation: 'on', cursorBlinking: 'solid' },
  )

  // Dynamic guard lifecycle: matchMedia, visibilitychange, blur/focus, and disposal
  const updates: Record<string, unknown>[] = []
  const listeners: {
    motion: ((event?: { matches: boolean }) => void) | null
    visibility: (() => void) | null
    blur: (() => void) | null
    focus: (() => void) | null
  } = {
    motion: null,
    visibility: null,
    blur: null,
    focus: null,
  }
  let blurDisposed = false
  let focusDisposed = false

  const mediaQuery = {
    matches: false,
    addEventListener(type: string, listener: (event?: { matches: boolean }) => void) {
      if (type === 'change') listeners.motion = listener
    },
    removeEventListener(type: string, listener: (event?: { matches: boolean }) => void) {
      if (type === 'change' && listeners.motion === listener) listeners.motion = null
    },
  }
  const fakeDoc = {
    visibilityState: 'visible' as DocumentVisibilityState,
    addEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange') listeners.visibility = listener
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange' && listeners.visibility === listener) listeners.visibility = null
    },
  }
  const fakeEditor = {
    updateOptions(options: Record<string, unknown>) {
      updates.push(options)
    },
    onDidBlurEditorWidget(listener: () => void) {
      listeners.blur = listener
      return { dispose: () => { blurDisposed = true; listeners.blur = null } }
    },
    onDidFocusEditorWidget(listener: () => void) {
      listeners.focus = listener
      return { dispose: () => { focusDisposed = true; listeners.focus = null } }
    },
  }

  const guard = mod.installMonacoAnimationGuards(
    fakeEditor,
    { smoothScrolling: true, cursorSmoothCaretAnimation: 'on', cursorBlinking: 'smooth' },
    {
      win: { matchMedia: () => mediaQuery },
      doc: fakeDoc,
    },
  )

  // 1) Tab becomes hidden -> cursorBlinking switches to 'solid'
  fakeDoc.visibilityState = 'hidden'
  listeners.visibility?.()
  assert.deepEqual(updates.at(-1), {
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    cursorBlinking: 'solid',
  })

  // 2) Duplicate hidden event does not emit redundant updateOptions
  const countAfterHidden = updates.length
  listeners.visibility?.()
  assert.equal(updates.length, countAfterHidden)

  // 3) Tab returns visible -> cursorBlinking restores to 'smooth'
  fakeDoc.visibilityState = 'visible'
  listeners.visibility?.()
  assert.deepEqual(updates.at(-1), {
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    cursorBlinking: 'smooth',
  })

  // 4) Editor blur -> 'solid'; editor focus -> 'smooth'
  listeners.blur?.()
  assert.deepEqual(updates.at(-1), {
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    cursorBlinking: 'solid',
  })
  listeners.focus?.()
  assert.deepEqual(updates.at(-1), {
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    cursorBlinking: 'smooth',
  })

  // 5) Reduced motion turns on -> all animations off; focus does not re-enable blinking
  mediaQuery.matches = true
  listeners.motion?.({ matches: true })
  assert.deepEqual(updates.at(-1), {
    smoothScrolling: false,
    cursorSmoothCaretAnimation: 'off',
    cursorBlinking: 'solid',
  })
  const countDuringReduced = updates.length
  listeners.blur?.()
  listeners.focus?.()
  assert.equal(updates.length, countDuringReduced)

  // 6) Reduced motion turns off while visible & focused -> smooth animations restore
  mediaQuery.matches = false
  listeners.motion?.({ matches: false })
  assert.deepEqual(updates.at(-1), {
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    cursorBlinking: 'smooth',
  })

  // 7) Disposal cleans up all listeners
  guard.dispose()
  assert.equal(listeners.motion, null)
  assert.equal(listeners.visibility, null)
  assert.equal(blurDisposed, true)
  assert.equal(focusDisposed, true)

  // 8) Undefined window.matchMedia falls back cleanly to standard motion defaults
  const fallbackUpdates: Record<string, unknown>[] = []
  let fallbackVisibility: (() => void) | null = null
  const fallbackDoc = {
    visibilityState: 'visible' as DocumentVisibilityState,
    addEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange') fallbackVisibility = listener
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange' && fallbackVisibility === listener) fallbackVisibility = null
    },
  }
  const fallbackGuard = mod.installMonacoAnimationGuards(
    { updateOptions: (opts) => fallbackUpdates.push(opts) },
    undefined,
    { win: {}, doc: fallbackDoc },
  )
  fallbackDoc.visibilityState = 'hidden'
  ;(fallbackVisibility as (() => void) | null)?.()
  assert.deepEqual(fallbackUpdates.at(-1), {
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    cursorBlinking: 'solid',
  })
  fallbackGuard.dispose()
  assert.equal(fallbackVisibility, null)

  console.log('code editor native zoom and animation guards: ok')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
