import * as monaco from './monaco-core'
import {
  normalizeMonacoWorkerLanguage,
  registerMonacoIdleTeardownHook,
  registerMonacoLanguageTeardownHook,
  type MonacoWorkerLanguage,
} from './code-monaco-environment'

let themesRegistered = false
let languageDefaultsConfigured = false
let idleTeardownRegistered = false

const ALL_MONACO_WORKER_LANGUAGES: readonly MonacoWorkerLanguage[] = [
  'typescript',
  'javascript',
  'json',
  'css',
  'html',
]

function safeResetLanguageDefaults(fn: () => void): void {
  try {
    fn()
  } catch {
    // Ignore if a language service is not registered in the current environment.
  }
}

export function resetMonacoLanguageWorker(languageId: string): void {
  const normalized = normalizeMonacoWorkerLanguage(languageId)
  if (normalized === null) {
    return
  }

  // Re-applying current options triggers Monaco's WorkerManager.onDidChange
  // listener, which calls _stopWorker() cleanly so workers recreate on next open.
  switch (normalized) {
    case 'typescript':
      safeResetLanguageDefaults(() => {
        monaco.typescript.typescriptDefaults.setCompilerOptions(
          monaco.typescript.typescriptDefaults.getCompilerOptions(),
        )
      })
      break
    case 'javascript':
      safeResetLanguageDefaults(() => {
        monaco.typescript.javascriptDefaults.setCompilerOptions(
          monaco.typescript.javascriptDefaults.getCompilerOptions(),
        )
      })
      break
    case 'json':
      safeResetLanguageDefaults(() => {
        monaco.json.jsonDefaults.setDiagnosticsOptions(
          monaco.json.jsonDefaults.diagnosticsOptions,
        )
      })
      break
    case 'css':
      safeResetLanguageDefaults(() => {
        monaco.css.cssDefaults.setOptions(monaco.css.cssDefaults.options)
      })
      safeResetLanguageDefaults(() => {
        monaco.css.scssDefaults.setOptions(monaco.css.scssDefaults.options)
      })
      safeResetLanguageDefaults(() => {
        monaco.css.lessDefaults.setOptions(monaco.css.lessDefaults.options)
      })
      break
    case 'html':
      safeResetLanguageDefaults(() => {
        monaco.html.htmlDefaults.setOptions(monaco.html.htmlDefaults.options)
      })
      break
  }
}

export function resetMonacoLanguageWorkers(): void {
  for (const languageId of ALL_MONACO_WORKER_LANGUAGES) {
    resetMonacoLanguageWorker(languageId)
  }
}

export function configureMonaco(): void {
  if (!idleTeardownRegistered) {
    registerMonacoIdleTeardownHook(resetMonacoLanguageWorkers)
    registerMonacoLanguageTeardownHook(resetMonacoLanguageWorker)
    idleTeardownRegistered = true
  }

  if (!themesRegistered) {
    monaco.editor.defineTheme('officeagentic-code-light', {
      base: 'vs',
      inherit: true,
      rules: [
        { token: 'keyword', foreground: '075DB7', fontStyle: 'bold' },
        { token: 'type', foreground: '087E8B' },
        { token: 'type.identifier', foreground: '087E8B' },
        { token: 'string', foreground: '187A2F' },
        { token: 'number', foreground: 'B24A00' },
        { token: 'comment', foreground: '6A737D', fontStyle: 'italic' },
        { token: 'regexp', foreground: 'A31575' },
      ],
      colors: {
        'editor.background': '#FFFFFF',
        'editor.foreground': '#202124',
        'editor.lineHighlightBackground': '#F3F6F8',
        'editor.selectionBackground': '#ADD6FF',
        'editor.inactiveSelectionBackground': '#DCEBFA',
        'editorGutter.background': '#F8F9FA',
        'editorLineNumber.foreground': '#7A818A',
        'editorLineNumber.activeForeground': '#202124',
        'editorIndentGuide.background1': '#D9DEE3',
      },
    })
    monaco.editor.defineTheme('officeagentic-code-dark', {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'keyword', foreground: '65A9FF', fontStyle: 'bold' },
        { token: 'type', foreground: '4EC9B0' },
        { token: 'type.identifier', foreground: '4EC9B0' },
        { token: 'string', foreground: '9CDC8C' },
        { token: 'number', foreground: 'F2A65A' },
        { token: 'comment', foreground: '8B949E', fontStyle: 'italic' },
        { token: 'regexp', foreground: 'D16D9E' },
      ],
      colors: {
        'editor.background': '#181A1F',
        'editor.foreground': '#DDE1E6',
        'editor.lineHighlightBackground': '#22252B',
        'editor.selectionBackground': '#264F78',
        'editor.inactiveSelectionBackground': '#303A46',
        'editorGutter.background': '#15171B',
        'editorLineNumber.foreground': '#7D8590',
        'editorLineNumber.activeForeground': '#E6EDF3',
        'editorIndentGuide.background1': '#30343B',
      },
    })
    themesRegistered = true
  }

  if (!languageDefaultsConfigured) {
    const options: monaco.typescript.CompilerOptions = {
      allowNonTsExtensions: true,
      allowJs: true,
      checkJs: false,
      target: monaco.typescript.ScriptTarget.ESNext,
      module: monaco.typescript.ModuleKind.ESNext,
      moduleResolution: monaco.typescript.ModuleResolutionKind.NodeJs,
      jsx: monaco.typescript.JsxEmit.ReactJSX,
      noEmit: true,
    }
    monaco.typescript.typescriptDefaults.setCompilerOptions(options)
    monaco.typescript.javascriptDefaults.setCompilerOptions(options)
    monaco.typescript.typescriptDefaults.setEagerModelSync(false)
    monaco.typescript.javascriptDefaults.setEagerModelSync(false)
    monaco.typescript.typescriptDefaults.setDiagnosticsOptions({
      ...monaco.typescript.typescriptDefaults.getDiagnosticsOptions(),
      onlyVisible: true,
    })
    monaco.typescript.javascriptDefaults.setDiagnosticsOptions({
      ...monaco.typescript.javascriptDefaults.getDiagnosticsOptions(),
      onlyVisible: true,
    })
    languageDefaultsConfigured = true
  }
}
