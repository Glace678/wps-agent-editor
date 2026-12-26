// Verifies that the vendored engine patches (patch-package, postinstall) are
// present in both the repository (committed patch artifacts) and the installed
// node_modules. Running this explicitly in CI closes the --ignore-scripts hole:
// `npm ci --ignore-scripts` skips postinstall, leaving node_modules on pristine
// engines while all source-level tests still pass (wps_07 A1/A3).
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const failures = []
function check(condition, message) {
  if (!condition) failures.push(message)
}

function readText(target) {
  return readFileSync(target, 'utf8')
}
function installedVersion(packageDir) {
  const manifest = JSON.parse(readText(path.join(root, 'node_modules', packageDir, 'package.json')))
  return manifest.version
}

// 1. Committed patch artifacts exist.
const committedPatches = [
  'patches/@aiden0z+pptx-renderer+1.2.4.patch',
  'patches/@fortune-sheet+formula-parser+0.2.13.patch',
  'patches/@fortune-sheet+react+1.0.4.patch',
  'patches/superdoc+1.44.0.patch',
]
for (const patchFile of committedPatches) {
  check(existsSync(path.join(root, patchFile)), `missing committed engine patch: ${patchFile}`)
}

// 2. Installed versions match the versions the patches were generated against.
check(
  installedVersion(path.join('@aiden0z', 'pptx-renderer')) === '1.2.4',
  '@aiden0z/pptx-renderer version drifted from 1.2.4; regenerate its patch with patch-package',
)
check(
  installedVersion('superdoc') === '1.44.0',
  'superdoc version drifted from 1.44.0; regenerate its patch with patch-package',
)
check(
  installedVersion(path.join('@fortune-sheet', 'react')) === '1.0.4',
  '@fortune-sheet/react version drifted from 1.0.4; regenerate its patch with patch-package',
)
check(
  installedVersion(path.join('@fortune-sheet', 'formula-parser')) === '0.2.13',
  '@fortune-sheet/formula-parser version drifted from 0.2.13; regenerate its patch with patch-package',
)

// 3. Patched markers are present in installed artifacts. If node_modules is
//    pristine here, postinstall was skipped or patch application failed.
const pptxDist = path.join(root, 'node_modules', '@aiden0z', 'pptx-renderer', 'dist')
for (const file of [
  'aiden0z-pptx-renderer.es.js',
  'aiden0z-pptx-renderer.browser.es.js',
  'aiden0z-pptx-renderer.cjs',
]) {
  const target = path.join(pptxDist, file)
  check(
    existsSync(target) && readText(target).includes('masterPhLevel'),
    `pptx-renderer patch marker 'masterPhLevel' missing from dist/${file}`
      + " — was postinstall skipped (e.g. 'npm ci --ignore-scripts')?",
  )
}

const chunksDir = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')
const layoutChunks = existsSync(chunksDir)
  ? readdirSync(chunksDir).filter((name) => /^src-.*\.(?:es\.js|cjs)$/.test(name)).sort()
  : []
check(
  layoutChunks.length === 2,
  `expected one ESM and one CJS superdoc layout chunk, found ${layoutChunks.length}`,
)
for (const chunk of layoutChunks) {
  const source = readText(path.join(chunksDir, chunk))
  check(
    source.includes('#isSemanticFlowMode')
      && source.includes('assignInitialBlockNodeMetadata')
      && source.includes('isActiveDragSelection')
      && source.includes('this.#painter?.dispose();')
      && source.includes('registerSetValueDelegate(listsSetValueWrapper);')
      && source.includes('let leftBoundary = columnOrigin;')
      && source.includes('this.keysByNodeId')
      && source.includes('tableBlock.colWidths')
      && source.includes('const partialRowsByIndex = /* @__PURE__ */ new Map();')
      && source.includes('fragment.partialRows?.get(')
      && source.includes('const effectiveZoom = typeof zoom === "number" && Number.isFinite(zoom) && zoom > 0 ? zoom : 1;')
      && source.includes('scheduleVirtualWindowUpdate()')
      && source.includes('logicalViewportHeight')
      && source.includes('#syncHiddenHostToCaret')
      && source.includes('.revokeMediaUrls('),
    `superdoc patch markers missing from ${chunk}`
      + " — was postinstall skipped (e.g. 'npm ci --ignore-scripts')?",
  )
}

const docxZipperChunks = existsSync(chunksDir)
  ? readdirSync(chunksDir).filter((name) => /^DocxZipper-.*\.(?:es\.js|cjs)$/.test(name)).sort()
  : []
check(
  docxZipperChunks.length === 2,
  `expected one ESM and one CJS superdoc DocxZipper chunk, found ${docxZipperChunks.length}`,
)
for (const chunk of docxZipperChunks) {
  const source = readText(path.join(chunksDir, chunk))
  check(
    source.includes('static revokeMediaUrls(media)')
      && source.includes('this._objectUrls = new Set();')
      && source.includes('u8 = null;'),
    `superdoc DocxZipper media-URL cleanup markers missing from ${chunk}`,
  )
}

const converterChunks = existsSync(chunksDir)
  ? readdirSync(chunksDir).filter((name) => /^SuperConverter-.*\.(?:es\.js|cjs)$/.test(name)).sort()
  : []
check(
  converterChunks.length === 2,
  `expected one ESM and one CJS superdoc SuperConverter chunk, found ${converterChunks.length}`,
)
for (const chunk of converterChunks) {
  const source = readText(path.join(chunksDir, chunk))
  check(
    source.includes('if (view.composing || event?.isComposing || event?.keyCode === 229) return true;'),
    `superdoc IME composition guard missing from ${chunk}`,
  )
}

const wordAppChunks = readdirSync(chunksDir).filter((name) => /^create-theme-.*\.(?:es\.js|cjs)$/.test(name))
check(wordAppChunks.length === 2, 'expected both ESM and CommonJS Word lifecycle chunks')
for (const name of wordAppChunks) {
  const source = readText(path.join(chunksDir, name))
  check(
    source.includes('getWpsPiniaDescriptor(queue[i])') && source.includes('Do not retain a closed editor')
      && source.includes('if (activePinia === pinia) setActivePinia(undefined);')
      && source.includes('disposeWpsOwnedPinia(pinia);') && source.includes('pinia._a = null;'),
    'SuperDoc closed-app devtools queue cleanup missing from ' + name,
  )
}
const standaloneWord = readText(path.join(chunksDir, '..', 'superdoc.min.js'))
check(
  standaloneWord.includes('getWpsPiniaDescriptor') && standaloneWord.includes('reset(){this.#e?.dispose(),')
    && standaloneWord.includes('rDn(UQ)') && standaloneWord.includes('disposeWpsOwnedPinia(n)'),
  'SuperDoc standalone distribution lacks closed-app or painter cleanup',
)

const fortuneDist = path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist')
for (const file of ['index.esm.js', 'index.js']) {
  const target = path.join(fortuneDist, file)
  const content = existsSync(target) ? readText(target) : ''
  check(
    content.includes('syncViewportSize') && content.includes('fortune-toolbar-more-button')
      && content.includes('api.setSelection(draftCtx, initialRange, {})'),
    `@fortune-sheet/react patch markers missing from dist/${file}`
      + " — was postinstall skipped (e.g. 'npm ci --ignore-scripts')?",
  )
}

const formulaParserRoot = path.join(root, 'node_modules', '@fortune-sheet', 'formula-parser')
for (const flavor of ['es', 'lib']) {
  const errorFile = path.join(formulaParserRoot, flavor, 'error.js')
  const errorSrc = existsSync(errorFile) ? readText(errorFile) : ''
  check(
    errorSrc.includes('function firstError(') && errorSrc.includes('function createError(')
      && errorSrc.includes('function toFormulaError('),
    `@fortune-sheet/formula-parser error helper markers missing from ${flavor}/error.js`
      + " — was postinstall skipped (e.g. 'npm ci --ignore-scripts')?",
  )

  const divideFile = path.join(formulaParserRoot, flavor, 'evaluate-by-operator', 'operator', 'divide.js')
  const divideSrc = existsSync(divideFile) ? readText(divideFile) : ''
  check(
    divideSrc.includes('firstError') && divideSrc.includes('divisor === 0')
      && divideSrc.includes('ERROR_DIV_ZERO') && !divideSrc.includes('return ERROR_DIV_ZERO')
      && !divideSrc.includes('return _error.ERROR_DIV_ZERO'),
    `@fortune-sheet/formula-parser divide patch markers missing from ${flavor}/evaluate-by-operator/operator/divide.js`,
  )

  for (const op of [
    'add.js',
    'minus.js',
    'multiply.js',
    'power.js',
    'ampersand.js',
    'equal.js',
    'not-equal.js',
    'greater-than.js',
    'greater-than-or-equal.js',
    'less-than.js',
    'less-than-or-equal.js',
  ]) {
    const opFile = path.join(formulaParserRoot, flavor, 'evaluate-by-operator', 'operator', op)
    const opSrc = existsSync(opFile) ? readText(opFile) : ''
    check(
      opSrc.includes('firstError'),
      `@fortune-sheet/formula-parser error propagation marker 'firstError' missing from ${flavor}/evaluate-by-operator/operator/${op}`,
    )
  }

  const grammarFile = path.join(formulaParserRoot, flavor, 'grammar-parser', 'grammar-parser.js')
  const grammarSrc = existsSync(grammarFile) ? readText(grammarFile) : ''
  check(
    grammarSrc.includes('yy.toFormulaError'),
    `@fortune-sheet/formula-parser unary error propagation marker missing from ${flavor}/grammar-parser/grammar-parser.js`,
  )
}

if (failures.length > 0) {
  console.error('Engine patch verification failed:')
  for (const failure of failures) console.error(`  ✗ ${failure}`)
  process.exit(1)
}

console.log('engine patches verified: committed artifacts, versions, and installed markers all match')
