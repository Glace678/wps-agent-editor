import { languages } from './monaco-core'

export interface MonacoLanguageGrammarModule {
  conf: languages.LanguageConfiguration
  language: languages.IMonarchLanguage
}

export type MonacoLanguageLoader = () => Promise<MonacoLanguageGrammarModule>

export interface MonacoLanguagesRegistrar {
  register: (language: { id: string }) => void
  setMonarchTokensProvider: (
    languageId: string,
    languageDef: languages.IMonarchLanguage,
  ) => unknown
  setLanguageConfiguration: (
    languageId: string,
    configuration: languages.LanguageConfiguration,
  ) => unknown
}

export const FALLBACK_MONACO_LANGUAGE = 'plaintext'

// Languages whose tokenizer/registration is already provided by monaco-core
// (`plaintext` is built-in; `json` is registered by `languages/features/json/register`).
const BUILTIN_REGISTERED_LANGUAGES = new Set<string>([
  FALLBACK_MONACO_LANGUAGE,
  'json',
])

// Direct dynamic imports to Monarch grammar definitions avoid double-hop
// `register.js` -> `loader()` waterfalls so opening a file adds at most 1
// language grammar chunk request.
const MONACO_LANGUAGE_LOADERS: Readonly<Record<string, MonacoLanguageLoader>> = {
  bat: () => import('monaco-editor/languages/definitions/bat/bat'),
  clojure: () => import('monaco-editor/languages/definitions/clojure/clojure'),
  coffee: () => import('monaco-editor/languages/definitions/coffee/coffee'),
  cpp: () => import('monaco-editor/languages/definitions/cpp/cpp'),
  csharp: () => import('monaco-editor/languages/definitions/csharp/csharp'),
  css: () => import('monaco-editor/languages/definitions/css/css'),
  dart: () => import('monaco-editor/languages/definitions/dart/dart'),
  dockerfile: () => import('monaco-editor/languages/definitions/dockerfile/dockerfile'),
  elixir: () => import('monaco-editor/languages/definitions/elixir/elixir'),
  fsharp: () => import('monaco-editor/languages/definitions/fsharp/fsharp'),
  go: () => import('monaco-editor/languages/definitions/go/go'),
  graphql: () => import('monaco-editor/languages/definitions/graphql/graphql'),
  hcl: () => import('monaco-editor/languages/definitions/hcl/hcl'),
  html: () => import('monaco-editor/languages/definitions/html/html'),
  ini: () => import('monaco-editor/languages/definitions/ini/ini'),
  java: () => import('monaco-editor/languages/definitions/java/java'),
  javascript: () => import('monaco-editor/languages/definitions/javascript/javascript'),
  julia: () => import('monaco-editor/languages/definitions/julia/julia'),
  kotlin: () => import('monaco-editor/languages/definitions/kotlin/kotlin'),
  less: () => import('monaco-editor/languages/definitions/less/less'),
  lua: () => import('monaco-editor/languages/definitions/lua/lua'),
  mips: () => import('monaco-editor/languages/definitions/mips/mips'),
  mysql: () => import('monaco-editor/languages/definitions/mysql/mysql'),
  'objective-c': () => import('monaco-editor/languages/definitions/objective-c/objective-c'),
  pascal: () => import('monaco-editor/languages/definitions/pascal/pascal'),
  perl: () => import('monaco-editor/languages/definitions/perl/perl'),
  pgsql: () => import('monaco-editor/languages/definitions/pgsql/pgsql'),
  php: () => import('monaco-editor/languages/definitions/php/php'),
  powershell: () => import('monaco-editor/languages/definitions/powershell/powershell'),
  protobuf: () => import('monaco-editor/languages/definitions/protobuf/protobuf'),
  python: () => import('monaco-editor/languages/definitions/python/python'),
  r: () => import('monaco-editor/languages/definitions/r/r'),
  ruby: () => import('monaco-editor/languages/definitions/ruby/ruby'),
  rust: () => import('monaco-editor/languages/definitions/rust/rust'),
  scala: () => import('monaco-editor/languages/definitions/scala/scala'),
  scss: () => import('monaco-editor/languages/definitions/scss/scss'),
  shell: () => import('monaco-editor/languages/definitions/shell/shell'),
  sol: () => import('monaco-editor/languages/definitions/solidity/solidity'),
  sql: () => import('monaco-editor/languages/definitions/sql/sql'),
  swift: () => import('monaco-editor/languages/definitions/swift/swift'),
  systemverilog: () => import('monaco-editor/languages/definitions/systemverilog/systemverilog'),
  tcl: () => import('monaco-editor/languages/definitions/tcl/tcl'),
  typescript: () => import('monaco-editor/languages/definitions/typescript/typescript'),
  vb: () => import('monaco-editor/languages/definitions/vb/vb'),
  wgsl: () => import('monaco-editor/languages/definitions/wgsl/wgsl'),
  xml: () => import('monaco-editor/languages/definitions/xml/xml'),
  yaml: () => import('monaco-editor/languages/definitions/yaml/yaml'),
}

export interface MonacoLanguageRegistryOptions {
  loaders?: Readonly<Record<string, MonacoLanguageLoader>>
  registrar?: MonacoLanguagesRegistrar
  builtinLanguages?: ReadonlySet<string>
  onLoadError?: (languageId: string, error: unknown) => void
}

export interface MonacoLanguageRegistry {
  ensureLanguage: (languageId: string) => Promise<string>
  isSupported: (languageId: string) => boolean
  isRegistered: (languageId: string) => boolean
}

export function createMonacoLanguageRegistry(
  options: MonacoLanguageRegistryOptions = {},
): MonacoLanguageRegistry {
  const loaders = options.loaders ?? MONACO_LANGUAGE_LOADERS
  const registrar = options.registrar ?? languages
  const builtinLanguages = options.builtinLanguages ?? BUILTIN_REGISTERED_LANGUAGES
  const onLoadError = options.onLoadError ?? ((languageId: string, error: unknown) => {
    console.warn(`[MonacoLanguages] Failed to load grammar for "${languageId}", falling back to plaintext:`, error)
  })

  const registered = new Set<string>(builtinLanguages)
  const inFlight = new Map<string, Promise<string>>()

  const isSupported = (languageId: string): boolean => {
    const normalized = languageId.trim()
    if (!normalized) {
      return false
    }
    return builtinLanguages.has(normalized) || Object.prototype.hasOwnProperty.call(loaders, normalized)
  }

  const isRegistered = (languageId: string): boolean => {
    return registered.has(languageId.trim())
  }

  const ensureLanguage = (languageId: string): Promise<string> => {
    const normalized = languageId.trim()
    if (!normalized) {
      return Promise.resolve(FALLBACK_MONACO_LANGUAGE)
    }
    if (registered.has(normalized)) {
      return Promise.resolve(normalized)
    }
    if (!Object.prototype.hasOwnProperty.call(loaders, normalized)) {
      return Promise.resolve(FALLBACK_MONACO_LANGUAGE)
    }

    const existing = inFlight.get(normalized)
    if (existing) {
      return existing
    }

    const loader = loaders[normalized]
    const task = loader()
      .then((grammar) => {
        registrar.register({ id: normalized })
        registrar.setMonarchTokensProvider(normalized, grammar.language)
        registrar.setLanguageConfiguration(normalized, grammar.conf)
        registered.add(normalized)
        return normalized
      })
      .catch((error: unknown) => {
        onLoadError(normalized, error)
        return FALLBACK_MONACO_LANGUAGE
      })
      .finally(() => {
        inFlight.delete(normalized)
      })

    inFlight.set(normalized, task)
    return task
  }

  return {
    ensureLanguage,
    isSupported,
    isRegistered,
  }
}

const defaultMonacoLanguageRegistry = createMonacoLanguageRegistry()

export function ensureMonacoLanguage(languageId: string): Promise<string> {
  return defaultMonacoLanguageRegistry.ensureLanguage(languageId)
}

export function isSupportedMonacoLanguage(languageId: string): boolean {
  return defaultMonacoLanguageRegistry.isSupported(languageId)
}
