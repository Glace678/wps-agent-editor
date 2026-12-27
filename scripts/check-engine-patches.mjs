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
  'patches/@formulajs+formulajs+2.9.3.patch',
  'patches/@fortune-sheet+core+1.0.4.patch',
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
  installedVersion(path.join('@fortune-sheet', 'core')) === '1.0.4',
  '@fortune-sheet/core version drifted from 1.0.4; regenerate its patch with patch-package',
)
check(
  installedVersion(path.join('@fortune-sheet', 'formula-parser')) === '0.2.13',
  '@fortune-sheet/formula-parser version drifted from 0.2.13; regenerate its patch with patch-package',
)
check(
  installedVersion(path.join('@formulajs', 'formulajs')) === '2.9.3',
  '@formulajs/formulajs version drifted from 2.9.3; regenerate its patch with patch-package',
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
      && source.includes('.revokeMediaUrls(')
      && source.includes('ariaLabel: rest.ariaLabel || "Link dropdown"')
      && source.includes('const shouldUseSegmentPositioning = (hasExplicitPositioning, hasSegments, _isRtl) => hasExplicitPositioning && hasSegments;')
      && source.includes('const clampRtlRight = (rawRight, width) => {')
      && source.includes('const resolveRtlLineIndentOffset = () => {')
      && source.includes('buildCodePointOffsets')
      && source.includes('KINSOKU_NO_START')
      && source.includes('KINSOKU_NO_END')
      && source.includes('const tokenHasCjk = hasCjkChar(word$1);')
      && source.includes('resolveFootnoteWidthForPage')
      && source.includes('remapFootnoteRangesToWidth')
      && source.includes('MAX_FOOTNOTE_CONTINUATION_PAGES')
      && source.includes('isFootnoteContinuationPage: true')
      && source.includes('suppressPendingSectionForBlankParityPage')
      && source.includes('const requiredParity = sectionType === "evenPage" ? "even" : sectionType === "oddPage" ? "odd" : void 0;')
      && source.includes('function measureResolvedPageRefWidth(')
      && source.includes('tocInstruction: { default: null }')
      && !source.includes('&& !isTocEntry')
      && !source.includes('.superdoc-toc-entry {\n  white-space: nowrap !important;'),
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
    source.includes('if (view.composing || event?.isComposing || event?.keyCode === 229) return true;')
      && source.includes('case "left":\n\t\tcase "right": return value;')
      && source.includes('kinsoku: resolvedParagraphProperties.kinsoku,')
      && source.includes('type: nextSection.type')
      && source.includes('typeIsExplicit: nextSection.typeIsExplicit')
      && !source.includes('type: currentSection.type')
      && source.includes('\\u3000-\\u303F')
      && source.includes('function resolveThemeFontFamily(')
      && source.includes('function resolveDocxFontSlots(')
      && source.includes('function buildOrderedCssFontFamilyStack(')
      && source.includes('function resolveDocxFontFamilyStack(')
      && source.includes('function decodeFontFamilyFromTextStyleAttrs(')
      && source.includes('function extractTocInstructionFromSdtContent(')
      && source.includes('function injectTocFieldInstructionIntoContent('),
    `superdoc SuperConverter patch markers missing from ${chunk}`,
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
  check(
    source.includes('!e.metaKey && !e.ctrlKey && e.altKey && e.shiftKey && (e.code === "Digit8" || e.key === "8" || e.key === "*")'),
    'SuperDoc formatting marks shortcut rebind (Alt+Shift+8) missing from ' + name,
  )
}
const standaloneWord = readText(path.join(chunksDir, '..', 'superdoc.min.js'))
check(
  standaloneWord.includes('getWpsPiniaDescriptor') && standaloneWord.includes('reset(){this.#e?.dispose(),')
    && standaloneWord.includes('rDn(UQ)') && standaloneWord.includes('disposeWpsOwnedPinia(n)'),
  'SuperDoc standalone distribution lacks closed-app or painter cleanup',
)
check(
  standaloneWord.includes('!Me.metaKey&&!Me.ctrlKey&&Me.altKey&&Me.shiftKey&&(Me.code==="Digit8"||Me.key==="8"||Me.key==="*")'),
  'SuperDoc standalone distribution lacks formatting marks shortcut rebind (Alt+Shift+8)',
)

const fortuneDist = path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist')
for (const file of ['index.esm.js', 'index.js']) {
  const target = path.join(fortuneDist, file)
  const content = existsSync(target) ? readText(target) : ''
  check(
    content.includes('syncViewportSize')
      && content.includes('fortune-toolbar-more-button')
      && content.includes('api.setSelection(draftCtx, initialRange, {})')
      && content.includes('Math.min(rawDpr || 1, 2)')
      && content.includes('target.width = 0;')
      && content.includes('var hydratedSheets = [];')
      && content.includes('setFormulaCellInfoMap(draftCtx, sheet.calcChain, entry.cellMatrixData || undefined)')
      && content.includes('hasSheetData, dataRowCount, dataColCount, sheet.id')
      && content.includes('var colToBeAdded = pasteCols + range[0].column[0] - curCols;')
      && content.includes('runToolbarCommand: function runToolbarCommand'),
    `@fortune-sheet/react patch markers missing from dist/${file}`
      + " — was postinstall skipped (e.g. 'npm ci --ignore-scripts')?",
  )
}

const fortuneCoreDist = path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist')
for (const file of ['index.esm.js', 'index.js']) {
  const target = path.join(fortuneCoreDist, file)
  const content = existsSync(target) ? readText(target) : ''
  check(
    content.includes('function isSortHeaderRow(')
      && content.includes('rowOffsets[i] = i - entries[i].origIndex;')
      && content.includes('var formulaCells = [];')
      && !content.includes('str == null && /[\\u4e00-\\u9fa5]+/g.test')
      && content.includes('expandSingleCellFilterRange')
      && content.includes('valuesUncheckSet = new Set()')
      && content.includes('datesUncheckSet = new Set()')
      && content.includes('var step = Math.max(3, Math.round(Math.max(3, rawRows) / zoomRatio));')
      && !content.includes('cache.visibleRowsUnique')
      && content.includes('function parseTsvData(text)')
      && content.includes('function shiftFormulaColumns(formula, colOffset)')
      && content.includes('var br = td.style.borderRight;')
      && content.includes('function handlePaste(ctx, e, preParsedEle)')
      && content.includes('getArrayMatchBoundingBoxIndex')
      && content.includes('ARRAY_MATCH_CELL_KEY_RE')
      && content.includes('var minR = Math.min(range.row[0], range.row[1]);')
      && content.includes('var simpleSheetName = "[\\\\p{L}_][\\\\p{L}\\\\p{N}_.]*";')
      && content.includes('var targetLower = name.toLowerCase();')
      && content.includes('var sheettxtLower = sheettxt.toLowerCase();')
      && content.includes('function excelDateToSerial(v)')
      && content.includes('function evalExcelEDate(params)')
      && content.includes('_dateResultSerials')
      && content.includes('cycleFormulaReferenceAnchorInEditor')
      && content.includes('kstr === "F2" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey')
      && /if \(handled\) \{\r?\n\s*e\.preventDefault\(\);/.test(content),
    `@fortune-sheet/core patch markers missing from dist/${file}`
      + " — was postinstall skipped (e.g. 'npm ci --ignore-scripts')?",
  )
}

const formulaParserRoot = path.join(root, 'node_modules', '@fortune-sheet', 'formula-parser')
const formulaParserOperators = [
  'add',
  'minus',
  'multiply',
  'power',
  'ampersand',
  'equal',
  'not-equal',
  'greater-than',
  'greater-than-or-equal',
  'less-than',
  'less-than-or-equal',
]
for (const dir of ['es', 'lib']) {
  const errFile = path.join(formulaParserRoot, dir, 'error.js')
  const errSrc = existsSync(errFile) ? readText(errFile) : ''
  check(
    errSrc.includes('function firstError(')
      && errSrc.includes('function createError(')
      && errSrc.includes('function toFormulaError('),
    `@fortune-sheet/formula-parser patch markers missing from ${dir}/error.js`,
  )
  const divFile = path.join(formulaParserRoot, dir, 'evaluate-by-operator', 'operator', 'divide.js')
  const divSrc = existsSync(divFile) ? readText(divFile) : ''
  check(
    divSrc.includes('firstError')
      && divSrc.includes('divisor === 0')
      && divSrc.includes('ERROR_DIV_ZERO')
      && !divSrc.includes('return ERROR_DIV_ZERO')
      && !divSrc.includes('return _error.ERROR_DIV_ZERO'),
    `@fortune-sheet/formula-parser patch markers missing from ${dir}/evaluate-by-operator/operator/divide.js`,
  )
  for (const op of formulaParserOperators) {
    const opFile = path.join(formulaParserRoot, dir, 'evaluate-by-operator', 'operator', `${op}.js`)
    const opSrc = existsSync(opFile) ? readText(opFile) : ''
    check(
      opSrc.includes('firstError'),
      `@fortune-sheet/formula-parser patch marker 'firstError' missing from ${dir}/evaluate-by-operator/operator/${op}.js`,
    )
  }
  const gpFile = path.join(formulaParserRoot, dir, 'grammar-parser', 'grammar-parser.js')
  const gpSrc = existsSync(gpFile) ? readText(gpFile) : ''
  check(
    gpSrc.includes('yy.toFormulaError')
      && gpSrc.includes('var simpleSheetName = "[\\\\p{L}_][\\\\p{L}\\\\p{N}_.]*";')
      && gpSrc.includes('rules[i] === 8 && /^(?:TRUE|FALSE)$/i.test(match[0])'),
    `@fortune-sheet/formula-parser patch markers missing from ${dir}/grammar-parser/grammar-parser.js`,
  )
  const parserFile = path.join(formulaParserRoot, dir, 'parser.js')
  const parserSrc = existsSync(parserFile) ? readText(parserFile) : ''
  check(
    parserSrc.includes('upperName === "TRUE" || upperName === "FALSE"'),
    `@fortune-sheet/formula-parser patch markers missing from ${dir}/parser.js`,
  )
  const cellFile = path.join(formulaParserRoot, dir, 'helper', 'cell.js')
  const cellSrc = existsSync(cellFile) ? readText(cellFile) : ''
  check(
    cellSrc.includes('var simpleSheetName = "[\\\\p{L}_][\\\\p{L}\\\\p{N}_.]*";'),
    `@fortune-sheet/formula-parser patch markers missing from ${dir}/helper/cell.js`,
  )
}

const formulajsLib = path.join(root, 'node_modules', '@formulajs', 'formulajs', 'lib')
const formulajsCommonSrc = existsSync(path.join(formulajsLib, 'utils', 'common.js'))
  ? readText(path.join(formulajsLib, 'utils', 'common.js'))
  : ''
check(
  formulajsCommonSrc.includes('exports.roundHalfAwayFromZero = function(')
    && formulajsCommonSrc.includes('exports.excelWildcardToRegExp = function(')
    && formulajsCommonSrc.includes('exports.compileExcelCriteria = function('),
  '@formulajs/formulajs patch markers missing from lib/utils/common.js',
)
const formulajsTextSrc = existsSync(path.join(formulajsLib, 'text.js'))
  ? readText(path.join(formulajsLib, 'text.js'))
  : ''
check(
  formulajsTextSrc.includes('function formatExcelDateSection(')
    && formulajsTextSrc.includes('function formatExcelNumberSection(')
    && !formulajsTextSrc.includes("throw new Error('TEXT is not implemented')"),
  '@formulajs/formulajs patch markers missing from lib/text.js',
)
const formulajsMathSrc = existsSync(path.join(formulajsLib, 'math-trig.js'))
  ? readText(path.join(formulajsLib, 'math-trig.js'))
  : ''
check(
  formulajsMathSrc.includes('return utils.roundHalfAwayFromZero(number, digits);')
    && formulajsMathSrc.includes('var matcher = utils.compileExcelCriteria(criteria);'),
  '@formulajs/formulajs patch markers missing from lib/math-trig.js',
)
const formulajsLookupSrc = existsSync(path.join(formulajsLib, 'lookup-reference.js'))
  ? readText(path.join(formulajsLib, 'lookup-reference.js'))
  : ''
check(
  formulajsLookupSrc.includes('utils.excelWildcardToRegExp(lookupValue)')
    && formulajsLookupSrc.includes('utils.excelWildcardToRegExp(needle)'),
  '@formulajs/formulajs patch markers missing from lib/lookup-reference.js',
)
const formulajsStatSrc = existsSync(path.join(formulajsLib, 'statistical.js'))
  ? readText(path.join(formulajsLib, 'statistical.js'))
  : ''
check(
  formulajsStatSrc.includes('var matcher = utils.compileExcelCriteria(criteria);'),
  '@formulajs/formulajs patch markers missing from lib/statistical.js',
)

if (failures.length > 0) {
  console.error('Engine patch verification failed:')
  for (const failure of failures) console.error(`  ✗ ${failure}`)
  process.exit(1)
}

console.log('engine patches verified: committed artifacts, versions, and installed markers all match')
