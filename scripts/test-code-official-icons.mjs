/**
 * Unit coverage for getCodeOfficialIcon equivalence after delegating language
 * resolution to getCodeLanguage and basename normalization to baseName.
 * Run: TSX_TSCONFIG_PATH=tsconfig.web.json node --import tsx scripts/test-code-official-icons.mjs
 */
import assert from 'node:assert/strict'
import {
  CIcon,
  ClojureIcon,
  ConfigIcon,
  CppIcon,
  CSharpIcon,
  CssIcon,
  DartIcon,
  DockerIcon,
  ElixirIcon,
  GenericCodeIcon,
  getCodeOfficialIcon,
  GoIcon,
  GraphQlIcon,
  HtmlIcon,
  JavaIcon,
  JavaScriptIcon,
  JsonIcon,
  JsxIcon,
  JuliaIcon,
  KotlinIcon,
  LuaIcon,
  MarkdownIcon,
  PhpIcon,
  PowerShellIcon,
  PythonIcon,
  RIcon,
  RubyIcon,
  RustIcon,
  ScalaIcon,
  ScssIcon,
  ShellIcon,
  SolidityIcon,
  SqlIcon,
  SvelteIcon,
  SwiftIcon,
  TerraformIcon,
  TsxIcon,
  TypeScriptIcon,
  VueIcon,
  XmlIcon,
  YamlIcon,
} from '../src/lib/code-official-icons.tsx'

const EXPECTED_EXTENSION_ICONS = [
  ['ts', TypeScriptIcon],
  ['mts', TypeScriptIcon],
  ['cts', TypeScriptIcon],
  ['tsx', TsxIcon],
  ['js', JavaScriptIcon],
  ['mjs', JavaScriptIcon],
  ['cjs', JavaScriptIcon],
  ['jsx', JsxIcon],
  ['py', PythonIcon],
  ['pyw', PythonIcon],
  ['pyi', PythonIcon],
  ['cpp', CppIcon],
  ['cc', CppIcon],
  ['cxx', CppIcon],
  ['hpp', CppIcon],
  ['hxx', CppIcon],
  ['hh', CppIcon],
  ['ipp', CppIcon],
  ['tpp', CppIcon],
  ['inl', CppIcon],
  ['cu', CppIcon],
  ['cuh', CppIcon],
  ['c', CIcon],
  ['h', CIcon],
  ['cs', CSharpIcon],
  ['java', JavaIcon],
  ['groovy', JavaIcon],
  ['kt', KotlinIcon],
  ['kts', KotlinIcon],
  ['go', GoIcon],
  ['rs', RustIcon],
  ['swift', SwiftIcon],
  ['dart', DartIcon],
  ['rb', RubyIcon],
  ['php', PhpIcon],
  ['html', HtmlIcon],
  ['htm', HtmlIcon],
  ['xhtml', HtmlIcon],
  ['css', CssIcon],
  ['scss', ScssIcon],
  ['sass', ScssIcon],
  ['less', ScssIcon],
  ['vue', VueIcon],
  ['svelte', SvelteIcon],
  ['json', JsonIcon],
  ['jsonc', JsonIcon],
  ['yaml', YamlIcon],
  ['yml', YamlIcon],
  ['md', MarkdownIcon],
  ['markdown', MarkdownIcon],
  ['sql', SqlIcon],
  ['mysql', SqlIcon],
  ['pgsql', SqlIcon],
  ['graphql', GraphQlIcon],
  ['gql', GraphQlIcon],
  ['sh', ShellIcon],
  ['bash', ShellIcon],
  ['zsh', ShellIcon],
  ['fish', ShellIcon],
  ['ps1', PowerShellIcon],
  ['bat', ShellIcon],
  ['cmd', ShellIcon],
  ['dockerfile', DockerIcon],
  ['lua', LuaIcon],
  ['r', RIcon],
  ['jl', JuliaIcon],
  ['ex', ElixirIcon],
  ['exs', ElixirIcon],
  ['clj', ClojureIcon],
  ['cljs', ClojureIcon],
  ['scala', ScalaIcon],
  ['sol', SolidityIcon],
  ['tf', TerraformIcon],
  ['hcl', TerraformIcon],
  ['xml', XmlIcon],
  ['svg', XmlIcon],
  ['toml', ConfigIcon],
  ['ini', ConfigIcon],
  ['cfg', ConfigIcon],
  ['conf', ConfigIcon],
  ['properties', ConfigIcon],
  ['proto', ConfigIcon],
  ['wgsl', GenericCodeIcon],
]

assert.equal(EXPECTED_EXTENSION_ICONS.length, 83)
for (const [ext, expectedIcon] of EXPECTED_EXTENSION_ICONS) {
  assert.equal(getCodeOfficialIcon(`src/sample.${ext}`), expectedIcon, `extension .${ext}`)
  assert.equal(
    getCodeOfficialIcon(`C:\\workspace\\SAMPLE.${ext.toUpperCase()}`),
    expectedIcon,
    `uppercase extension .${ext}`,
  )
}

const EXPECTED_FILENAME_ICONS = [
  ['Dockerfile', DockerIcon],
  ['Makefile', ShellIcon],
  ['CMakeLists.txt', ConfigIcon],
  ['Jenkinsfile', JavaIcon],
  ['Rakefile', RubyIcon],
  ['Gemfile', RubyIcon],
  ['Podfile', RubyIcon],
]

assert.equal(EXPECTED_FILENAME_ICONS.length, 7)
for (const [filename, expectedIcon] of EXPECTED_FILENAME_ICONS) {
  assert.equal(getCodeOfficialIcon(filename), expectedIcon, `filename ${filename}`)
  assert.equal(
    getCodeOfficialIcon(`project/sub/${filename.toLowerCase()}`),
    expectedIcon,
    `nested lowercase filename ${filename}`,
  )
}

// .env and .env.* precedence (including suffixes that match extension overrides)
assert.equal(getCodeOfficialIcon('.env'), ConfigIcon)
assert.equal(getCodeOfficialIcon('.env.local'), ConfigIcon)
assert.equal(getCodeOfficialIcon('config/.ENV.production'), ConfigIcon)
assert.equal(getCodeOfficialIcon('.env.c'), ConfigIcon)
assert.equal(getCodeOfficialIcon('.env.md'), ConfigIcon)

// Trailing path separators stripped via baseName
assert.equal(getCodeOfficialIcon('src/index.ts/'), TypeScriptIcon)
assert.equal(getCodeOfficialIcon('src\\App.tsx\\'), TsxIcon)
assert.equal(getCodeOfficialIcon('deploy/Dockerfile///'), DockerIcon)
assert.equal(getCodeOfficialIcon('build\\CMakeLists.txt\\'), ConfigIcon)

// Unknown extensions, unmapped languages, prototype keys, and empty paths
assert.equal(getCodeOfficialIcon('README.unknown'), GenericCodeIcon)
assert.equal(getCodeOfficialIcon('no_extension'), GenericCodeIcon)
assert.equal(getCodeOfficialIcon('file.constructor'), GenericCodeIcon)
assert.equal(getCodeOfficialIcon('toString'), GenericCodeIcon)
assert.equal(getCodeOfficialIcon('src/shader.wgsl'), GenericCodeIcon)
assert.equal(getCodeOfficialIcon('src/app.m'), GenericCodeIcon)
assert.equal(getCodeOfficialIcon(''), GenericCodeIcon)
assert.equal(getCodeOfficialIcon('/'), GenericCodeIcon)
assert.equal(getCodeOfficialIcon('\\\\'), GenericCodeIcon)

console.log('PASS  code official icons cover all 83 extensions, 7 special filenames, and edge cases')
