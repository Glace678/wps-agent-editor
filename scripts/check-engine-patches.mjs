// Verifies that the vendored engine patches (patch-package, postinstall) are
// present in both the repository (committed patch artifacts) and the installed
// node_modules. Running this explicitly in CI closes the --ignore-scripts hole:
// `npm ci --ignore-scripts` skips postinstall, leaving node_modules on pristine
// engines while all source-level tests still pass (wps_07 A1/A3).
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { runFortuneCoreParityCheck } from './sync-fortune-core-cjs.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const COMMITTED_PATCHES = [
  'patches/@aiden0z+pptx-renderer+1.2.4.patch',
  'patches/@formulajs+formulajs+2.9.3.patch',
  'patches/@fortune-sheet+core+1.0.4.patch',
  'patches/@fortune-sheet+formula-parser+0.2.13.patch',
  'patches/@fortune-sheet+react+1.0.4.patch',
  'patches/superdoc+1.44.0.patch',
]

function readText(target) {
  return readFileSync(target, 'utf8').replace(/\r\n/g, '\n')
}

export function normalizeRelPath(relPath) {
  const posix = String(relPath).replace(/\\/g, '/')
  if (posix.startsWith('./')) {
    return posix.slice(2)
  }
  return posix
}

export function parseDiffGitTargets(patchText) {
  const targets = new Set()
  const lines = patchText.replace(/\r\n/g, '\n').split('\n')
  for (const line of lines) {
    if (!line.startsWith('diff --git ')) {
      continue
    }
    const quotedMatch = /^diff --git "a\/([^"]+)" "b\/([^"]+)"$/.exec(line)
    if (quotedMatch) {
      targets.add(normalizeRelPath(quotedMatch[2]))
      continue
    }
    const unquotedMatch = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line)
    if (unquotedMatch) {
      targets.add(normalizeRelPath(unquotedMatch[2]))
      continue
    }
    const rest = line.slice('diff --git '.length)
    const splitIdx = rest.indexOf(' b/')
    if (rest.startsWith('a/') && splitIdx > 2) {
      targets.add(normalizeRelPath(rest.slice(splitIdx + 3)))
    }
  }
  return [...targets].sort()
}

export function collectPatchedTargets(baseDir, patchFiles) {
  const targets = new Set()
  for (const patchFile of patchFiles) {
    const fullPath = path.join(baseDir, patchFile)
    if (!existsSync(fullPath)) {
      continue
    }
    for (const target of parseDiffGitTargets(readText(fullPath))) {
      targets.add(target)
    }
  }
  return [...targets].sort()
}

export function findUncoveredPatchedTargets(patchedTargets, checkedTargets) {
  const checkedSet = new Set()
  for (const checked of checkedTargets) {
    checkedSet.add(normalizeRelPath(checked))
  }
  const uncovered = []
  for (const target of patchedTargets) {
    const normalized = normalizeRelPath(target)
    if (!checkedSet.has(normalized)) {
      uncovered.push(normalized)
    }
  }
  return uncovered.sort()
}

export function runEnginePatchVerification(baseDir = root) {
const failures = []
function check(condition, message) {
  if (!condition) {
    failures.push(message)
  }
}

const checkedTargets = new Set()
function recordCheckedTarget(relPath) {
  checkedTargets.add(normalizeRelPath(relPath))
}
function readCheckedTarget(absPath) {
  recordCheckedTarget(path.relative(baseDir, absPath))
  return existsSync(absPath) ? readText(absPath) : ''
}

function installedVersion(packageDir) {
  const manifest = JSON.parse(readText(path.join(baseDir, 'node_modules', packageDir, 'package.json')))
  return manifest.version
}

// 1. Committed patch artifacts exist.
const committedPatches = COMMITTED_PATCHES
for (const patchFile of committedPatches) {
  check(existsSync(path.join(baseDir, patchFile)), `missing committed engine patch: ${patchFile}`)
}
const patchesDir = path.join(baseDir, 'patches')
const committedPatchSet = new Set(committedPatches)
const discoveredPatches = existsSync(patchesDir)
  ? readdirSync(patchesDir)
      .filter((name) => name.endsWith('.patch'))
      .sort()
      .map((name) => `patches/${name}`)
  : []
for (const patchFile of discoveredPatches) {
  check(
    committedPatchSet.has(patchFile),
    `unregistered engine patch in patches/: ${patchFile} — register it in scripts/check-engine-patches.mjs`,
  )
}
check(
  discoveredPatches.length === committedPatches.length,
  `patches/ count (${discoveredPatches.length}) does not match committedPatches (${committedPatches.length})`,
)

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
const pptxDist = path.join(baseDir, 'node_modules', '@aiden0z', 'pptx-renderer', 'dist')
for (const file of [
  'aiden0z-pptx-renderer.es.js',
  'aiden0z-pptx-renderer.browser.es.js',
  'aiden0z-pptx-renderer.cjs',
]) {
  const target = path.join(pptxDist, file)
  const source = readCheckedTarget(target)
  check(
    source.includes('masterPhLevel')
      && source.includes('class PptxMediaLruManager')
      && source.includes('function isRenderContextAborted(')
      && source.includes('maxMediaCacheBytes')
      && source.includes('evictIfNeeded()')
      && source.includes('snapshotMediaCache')
      && source.includes('evictMediaCache')
      && /if\s*\(ownDefTabSz\s*!==\s*void 0\s*&&\s*ownDefTabSz\s*>\s*0\)\s*tabSizeEmu\s*=\s*ownDefTabSz;/.test(source)
      && /Math\.min\([CA]\.marginLeft,\s*Math\.abs\([CA]\.textIndent\)\)/.test(source)
      && source.includes('namedFamilies')
      && source.includes('genericFamilies')
      && source.includes('fontSlots')
      && /\["\+mn-lt",\s*"\+mn-ea",\s*"\+mn-cs"\]/.test(source)
      && source.includes('function mergeThemeOverride(')
      && source.includes('localColorMapOverride')
      && /\.slide\.colorMapOverride\.has\(/.test(source)
      && source.includes('layoutThemes')
      && source.includes('slideThemes'),
    `pptx-renderer patch markers missing from dist/${file}`
      + " — was postinstall skipped (e.g. 'npm ci --ignore-scripts')?",
  )
}
const pptxEsmSource = readCheckedTarget(path.join(pptxDist, 'aiden0z-pptx-renderer.es.js'))
const pptxCjsSource = readCheckedTarget(path.join(pptxDist, 'aiden0z-pptx-renderer.cjs'))
const pptxEchartsLoaderSource = readCheckedTarget(path.join(pptxDist, 'echarts-loader.es.js'))
const pptxEchartsRuntimeSource = readCheckedTarget(path.join(pptxDist, 'echarts-runtime.es.js'))
check(
  pptxEsmSource.includes('import { loadEchartsRuntime } from "./echarts-loader.es.js";')
    && !pptxEsmSource.includes('from "echarts/core"')
    && pptxEsmSource.includes('const wo = await loadEchartsRuntime();'),
  'pptx-renderer ESM ECharts lazy-load markers missing from dist/aiden0z-pptx-renderer.es.js',
)
check(
  !pptxCjsSource.includes('aa=require("echarts/core")')
    && pptxCjsSource.includes('const Ro=await loadEchartsRuntime();'),
  'pptx-renderer CJS ECharts lazy-load markers missing from dist/aiden0z-pptx-renderer.cjs',
)
check(
  pptxEchartsLoaderSource.includes('export function createEchartsRuntimeLoader(')
    && pptxEchartsLoaderSource.includes('import("./echarts-runtime.es.js")'),
  'pptx-renderer ECharts loader missing from dist/echarts-loader.es.js',
)
check(
  pptxEchartsRuntimeSource.includes('export function getEchartsRuntime()')
    && pptxEchartsRuntimeSource.includes('BarChart')
    && pptxEchartsRuntimeSource.includes('CandlestickChart')
    && pptxEchartsRuntimeSource.includes('CustomChart')
    && pptxEchartsRuntimeSource.includes('LineChart')
    && pptxEchartsRuntimeSource.includes('PieChart')
    && pptxEchartsRuntimeSource.includes('RadarChart')
    && pptxEchartsRuntimeSource.includes('ScatterChart')
    && pptxEchartsRuntimeSource.includes('AxisPointerComponent')
    && pptxEchartsRuntimeSource.includes('GraphicComponent')
    && pptxEchartsRuntimeSource.includes('GridComponent')
    && pptxEchartsRuntimeSource.includes('LegendComponent')
    && pptxEchartsRuntimeSource.includes('RadarComponent')
    && pptxEchartsRuntimeSource.includes('TitleComponent')
    && pptxEchartsRuntimeSource.includes('TooltipComponent')
    && pptxEchartsRuntimeSource.includes('LabelLayout')
    && pptxEchartsRuntimeSource.includes('CanvasRenderer'),
  'pptx-renderer ECharts runtime registration missing from dist/echarts-runtime.es.js',
)
const pptxViewerTypesTarget = path.join(pptxDist, 'types', 'core', 'Viewer.d.ts')
const pptxViewerTypesSource = readCheckedTarget(pptxViewerTypesTarget)
check(
  pptxViewerTypesSource.includes('maxMediaCacheBytes?: number;')
    && pptxViewerTypesSource.includes('export interface MediaCacheSnapshot')
    && pptxViewerTypesSource.includes('export interface EvictMediaCacheOptions')
    && pptxViewerTypesSource.includes('export interface MediaCacheEvictionResult')
    && pptxViewerTypesSource.includes('snapshotMediaCache(): MediaCacheSnapshot;')
    && pptxViewerTypesSource.includes('evictMediaCache(snapshot: MediaCacheSnapshot, options?: EvictMediaCacheOptions): MediaCacheEvictionResult;'),
  'pptx-renderer patch markers missing from dist/types/core/Viewer.d.ts',
)
for (const typeFile of ['index.d.ts', 'index.d.cts']) {
  const typeTarget = path.join(pptxDist, 'types', typeFile)
  const typeSource = readCheckedTarget(typeTarget)
  check(
    typeSource.includes('MediaCacheSnapshot')
      && typeSource.includes('EvictMediaCacheOptions')
      && typeSource.includes('MediaCacheEvictionResult'),
    `pptx-renderer patch markers missing from dist/types/${typeFile}`,
  )
}
const pptxPresentationTypesTarget = path.join(pptxDist, 'types', 'model', 'Presentation.d.ts')
const pptxPresentationTypesSource = readCheckedTarget(pptxPresentationTypesTarget)
check(
  pptxPresentationTypesSource.includes('layoutThemes?: Map<string, ThemeData>;')
    && pptxPresentationTypesSource.includes('slideThemes?: Map<string, ThemeData>;'),
  'pptx-renderer patch markers missing from dist/types/model/Presentation.d.ts',
)
const pptxSlideTypesTarget = path.join(pptxDist, 'types', 'model', 'Slide.d.ts')
const pptxSlideTypesSource = readCheckedTarget(pptxSlideTypesTarget)
check(
  pptxSlideTypesSource.includes('colorMapOverride?: Map<string, string>;'),
  'pptx-renderer patch markers missing from dist/types/model/Slide.d.ts',
)

const chunksDir = path.join(baseDir, 'node_modules', 'superdoc', 'dist', 'chunks')
const layoutChunks = existsSync(chunksDir)
  ? readdirSync(chunksDir).filter((name) => /^src-.*\.(?:es\.js|cjs)$/.test(name)).sort()
  : []
check(
  layoutChunks.length === 2,
  `expected one ESM and one CJS superdoc layout chunk, found ${layoutChunks.length}`,
)
for (const chunk of layoutChunks) {
  const source = readCheckedTarget(path.join(chunksDir, chunk))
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
      && source.includes('buildFootnoteRefPageById')
      && source.includes('remapFootnoteRangesToWidth')
      && source.includes('MAX_FOOTNOTE_CONTINUATION_PAGES')
      && source.includes('isFootnoteContinuationPage: true')
      && source.includes('function updateFootnoteMarkerRunsInBlocks(')
      && source.includes('function updateFootnoteBodyMarkers(')
      && source.includes('function createEndnoteSeparatorBlock(')
      && source.includes('function assembleBlocksWithEndnotes(')
      && !source.includes('this.#warnUnsupportedNumberingRestart("footnote")')
      && source.includes('suppressPendingSectionForBlankParityPage')
      && source.includes('const requiredParity = sectionType === "evenPage" ? "even" : sectionType === "oddPage" ? "odd" : void 0;')
      && source.includes('function measureResolvedPageRefWidth(')
      && source.includes('#virtualizationSuspendedByLayoutMode = false;')
      && source.includes('#syncVirtualizationForMode(mode, options)')
      && source.includes('this.#syncVirtualizationForMode(mode, arguments[1]);')
      && source.includes('tocInstruction: { default: null }')
      && source.includes('const RubyInline = Node$1.create({')
      && source.includes('const SymbolInline = Node$1.create({')
      && source.includes('const renderRubyRun = (run, context) => {')
      && source.includes('var getRubyRunSize = (run, measureText$1) => {')
      && source.includes('const isRubyRun = (run) => run.kind === "ruby";')
      && source.includes('function resolveEffectivePageMargins(')
      && source.includes('#resolveMirrorMarginsFlag()')
      && source.includes('#resolveGutterAtTopFlag()')
      && source.includes('activeSectionGutter')
      && source.includes('var countJustifyCodePoints = (text) => {')
      && source.includes('var splitRunLastCodePoint = (run) => {')
      && source.includes('var stripTrailingLetterSpacing = (elem, baseLetterSpacing, doc$1) => {')
      && source.includes('tailSpan.dataset.superdocJustifyTail = "true";')
      && source.includes('if (spacingPerChar !== 0) el.style.letterSpacing = `${spacingPerChar}px`;')
      && source.includes('const skipJustify = block.attrs?.alignment !== "distribute" && index === lines.length - 1 && !fragment.continuesOnNext && !paragraphEndsWithLineBreak;')
      && source.includes('const shouldSkipJustify = block.attrs?.alignment !== "distribute" && isLastLine && !paragraphEndsWithLineBreak;')
      && source.includes('const isJustifyExpanded = (alignment$1 === "justify" || alignment$1 === "distribute") && (justify.extraPerSpace !== 0 || justify.extraPerChar !== 0);')
      && source.includes('function resolveVerticalCssStyles(')
      && source.includes('function applyVerticalWritingModeStyles(')
      && source.includes('function getCellVerticalDirectionInfo(')
      && source.includes('function getParagraphVerticalDirectionInfo(')
      && source.includes('const verticalInlineBudget = isExactSingleRow')
      && source.includes('function applyVerticalPageLayout(')
      && source.includes('dataset.verticalRotated180')
      && !source.includes('&& !isTocEntry')
      && !source.includes('.superdoc-toc-entry {\n  white-space: nowrap !important;')
      && source.includes('const fullPageForLines = fullPageHeight != null ? Math.max(0, fullPageHeight - (cellPadding.top + cellPadding.bottom)) : null;')
      && source.includes('fullPageForLines != null && cursor.minSegmentCost(i) > fullPageForLines')
      && source.includes('const MAX_ZERO_PROGRESS_ADVANCES = 2;')
      && source.includes('if (listNumberingType === "none") markerText = "";')
      && source.includes('if (nodeBefore?.type.name === "image") return null;')
      && source.includes('var isDeletableInlineNodeBefore =')
      && source.includes('var deletableInlineDeleteRangeInRun =')
      && source.includes('widowControlEnabled')
      && source.includes('if (forceAdvanceAfterSlice && fromLine < lines.length) state = advanceColumn(state);')
      && source.includes('if (attrs.widowControl === false) parts.push("nwc");')
      && source.includes('a.widowControl !== b$1.widowControl')
      && source.includes('const findNextNonEmptyRunAcrossHiddenMarkers =')
      && source.includes('PROGRESSIVE_SLICE_BUDGET_MS')
      && source.includes('yieldProgressiveSlice')
      && source.includes('#revealHiddenHost')
      && source.includes('#startProgressiveLayoutContinuation')
      && source.includes('ensureLayoutComplete')
      && source.includes('wrapper.style.setProperty("contain", "strict");')
      && source.includes('host.style.setProperty("content-visibility", "hidden");')
      && source.includes('view.dom.__sdRevealFocusWrapped = true;')
      && source.includes('const reserveTablePropertyChangeIds = (attrs, path) => {')
      && source.includes('inlineClipboardContainerBlobImages(container, editor);')
      && source.includes('inlineClipboardContainerBlobImages(div$1, editor);')
      && source.includes('this.storage.image.mediaFiles = this.options.mediaFiles;')
      && source.includes('this.detachedPageCache = /* @__PURE__ */ new Map();')
      && source.includes('this.maxDetachedPageCacheSize = 16;')
      && source.includes('this.detachedPageCache.clear();')
      && source.includes('img.decoding = "async";')
      && source.includes('const isAllowedBlobImageUrl = (src) => {')
      && source.includes('.revokeMediaUrls(this.options?.mediaFiles);')
      && source.includes('const useOffloadPackager =')
      && source.includes('this.__wpsDocxPackager')
      && source.includes('this.converter._transientExportMedia = null;'),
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
  const source = readCheckedTarget(path.join(chunksDir, chunk))
  check(
    source.includes('static revokeMediaUrls(media)')
      && source.includes('this._objectUrls = new Set();')
      && source.includes('u8 = null;')
      && source.includes('DOCX_UNZIP_CONCURRENCY = 4')
      && source.includes('runWithConcurrency(')
      && source.includes('readZipEntryBytesSync(')
      && source.includes('static resolveMediaDataUri(media, keyOrUrl)')
      && source.includes('var blobUrlToZipper = new Map();')
      && source.includes('this.zip = new import_jszip_min.default();')
      && source.includes('__superdoc_hydrated_blob_registry__')
      && source.includes('__sdUntouchedMediaKeys')
      && source.includes('function isPrecompressedMediaPath('),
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
  const source = readCheckedTarget(path.join(chunksDir, chunk))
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
      && source.includes('function injectTocFieldInstructionIntoContent(')
      && source.includes('const rubyNodeHandlerEntity = {')
      && source.includes('const symbolNodeHandlerEntity = {')
      && source.includes('function mapSymbolFontChar(')
      && source.includes('function rubyInlineNodeToRun(')
      && source.includes('function symbolInlineNodeToRun(')
      && source.includes('resolveMirrorMarginsFromSettingsPart')
      && source.includes('resolveGutterAtTopFromSettingsPart')
      && source.includes('gutterPx: a["w:gutter"]')
      && source.includes('const isDistribute = alignment === "distribute" || alignment === "thaiDistribute";')
      && source.includes('case "thaiDistribute": return "distribute";')
      && source.includes('const totalSlots = charGaps + spaceCount;')
      && source.includes('converterContext.sectionDirectionContext = sectionDirectionContext;')
      && source.includes('const cellDirectionContext = cellWritingMode ? {')
      && source.includes('resolveParagraphDirection(resolvedParagraphProperties, sectionContext, converterContext?.cellDirectionContext)')
      && source.includes('var EAST_ASIAN_AND_CIRCLED_PAGE_NUMBER_FORMATS = [')
      && source.includes('function formatEastAsianOrCircledNumber(')
      && source.includes('function formatChineseCounting(')
      && source.includes('function formatDecimalEnclosedCircle(')
      && source.includes('function formatChicagoFootnote(')
      && source.includes('chineseLegalSimplified: handleChineseLegalSimplified')
      && source.includes('["CHINESENUM1", "chineseCounting"]')
      && source.includes('widowControl: resolvedParagraphProperties.widowControl,')
      && source.includes('const styleEl = tempDiv.querySelector("style");')
      && source.includes('const css = styleEl ? styleEl.innerHTML : "";')
      && source.includes('function handleClipboardImagePaste(')
      && source.includes('const ALLOWED_CLIPBOARD_IMAGE_MIME_TYPES = new Set([')
      && source.includes('const MAX_CLIPBOARD_IMAGE_BYTES = 25 * 1024 * 1024;')
      && source.includes('function createRawXmlPassthroughTranslator(xmlName, sdName)')
      && source.includes('"w:tblPrChange", "tblPrChangeXml"')
      && source.includes('"tblGridChangeXml"')
      && source.includes('"w:trPrChange", "trPrChangeXml"')
      && source.includes('"w:tcPrChange", "tcPrChangeXml"')
      && source.includes('fromImport: true,')
      && source.includes('function isImportedRowTrackChange(')
      && source.includes('function allocateDerivedTrackChangeAttributes(')
      && source.includes('if (isImportedRowTrackChange(trackChange))')
      && source.includes('const MAX_CLIPBOARD_MEDIA_BYTES = 25 * 1024 * 1024;')
      && source.includes('function resolvePersistentClipboardImageDataUri(')
      && source.includes('function inlineClipboardContainerBlobImages(')
      && source.includes('inlineClipboardContainerBlobImages(div, editor);')
      && !source.includes('"xmlns:custom": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"')
      && source.includes('const buildCommentsNormalizedSignature = (comments = []) => {')
      && source.includes('const hydrateExportCommentsWithImportedMetadata = (comments = [], metadataByKey = null) => {')
      && source.includes('const assignStableExportWordCommentIds = (comments = []) => {')
      && source.includes('const canPassthroughOriginalCommentParts = Boolean(')
      && source.includes('if (contentElements.length > 0 && contentElements.every((el) => el?.name === "w:commentReference")) {')
      && source.includes('function resolveHydratedImageBlobUrl(')
      && source.includes('__superdoc_hydrated_blob_registry__')
      && source.includes('#appendXml(node, out, insideDeletion = false, isRoot = false)')
      && source.includes('this._transientExportMedia = transientMedia;')
      && source.includes('const deferXmlSerialization = Boolean(exportOptions?.deferXmlSerialization);'),
    `superdoc SuperConverter patch markers missing from ${chunk}`,
  )
}

const wordAppChunks = existsSync(chunksDir)
  ? readdirSync(chunksDir).filter((name) => /^create-theme-.*\.(?:es\.js|cjs)$/.test(name)).sort()
  : []
check(wordAppChunks.length === 2, 'expected both ESM and CommonJS Word lifecycle chunks')
for (const name of wordAppChunks) {
  const source = readCheckedTarget(path.join(chunksDir, name))
  check(
    source.includes('getWpsPiniaDescriptor(queue[i])') && source.includes('Do not retain a closed editor')
      && source.includes('if (activePinia === pinia) setActivePinia(undefined);')
      && source.includes('disposeWpsOwnedPinia(pinia);') && source.includes('pinia._a = null;'),
    'SuperDoc closed-app devtools queue cleanup missing from ' + name,
  )
  check(
    source.includes('!e.metaKey && !e.ctrlKey && e.altKey && e.shiftKey && (e.code === "Digit8" || e.key === "8" || e.key === "*")')
      && source.includes('docxPackager: this.__wpsDocxPackager'),
    'SuperDoc formatting marks shortcut rebind (Alt+Shift+8) or docxPackager delegation missing from ' + name,
  )
  check(
    source.includes('isProgressive: Boolean(isProgressive)'),
    'SuperDoc progressive pagination forwarding missing from ' + name,
  )
}
const headlessToolbarChunks = existsSync(chunksDir)
  ? readdirSync(chunksDir)
      .filter((name) => /^create-headless-toolbar-.*\.(?:es\.js|cjs)$/.test(name))
      .sort()
  : []
const hasHeadlessToolbarEsm = headlessToolbarChunks.some((name) => name.endsWith('.es.js'))
const hasHeadlessToolbarCjs = headlessToolbarChunks.some((name) => name.endsWith('.cjs'))
check(
  headlessToolbarChunks.length === 2 && hasHeadlessToolbarEsm && hasHeadlessToolbarCjs,
  `expected one ESM and one CJS superdoc create-headless-toolbar chunk, found ${headlessToolbarChunks.length}`,
)
for (const name of headlessToolbarChunks) {
  const source = readCheckedTarget(path.join(chunksDir, name))
  check(
    source.includes('revokeObjectUrl')
      && source.includes('URL.revokeObjectURL(objectUrl)')
      && source.includes('URL.createObjectURL(fileData)')
      && source.includes('img.src = objectUrl ?? fileData;'),
    `superdoc create-headless-toolbar ObjectURL cleanup markers missing from ${name}`,
  )
}
const superdocPatchPath = path.join(baseDir, 'patches', 'superdoc+1.44.0.patch')
if (existsSync(superdocPatchPath)) {
  const superdocPatchSource = readText(superdocPatchPath)
  check(
    !superdocPatchSource.includes('superdoc/dist/superdoc.min.js'),
    'patches/superdoc+1.44.0.patch must not contain superdoc/dist/superdoc.min.js diff section',
  )
}
function findFilesReferencing(dir, needle, results = []) {
  if (!existsSync(dir)) {
    return results
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      findFilesReferencing(fullPath, needle, results)
    } else if (entry.isFile() && readText(fullPath).includes(needle)) {
      results.push(path.relative(baseDir, fullPath))
    }
  }
  return results
}
const srcSuperdocMinRefs = findFilesReferencing(path.join(baseDir, 'src'), 'superdoc.min.js')
check(
  srcSuperdocMinRefs.length === 0,
  `src/ must not reference superdoc.min.js (found in: ${srcSuperdocMinRefs.join(', ')})`,
)

const fortuneDist = path.join(baseDir, 'node_modules', '@fortune-sheet', 'react', 'dist')
for (const file of ['index.esm.js', 'index.js']) {
  const target = path.join(fortuneDist, file)
  const content = readCheckedTarget(target)
  check(
    content.includes('syncViewportSize')
      && content.includes('fortune-toolbar-more-button')
      && content.includes('api.setSelection(draftCtx, initialRange, {})')
      && content.includes('Math.min(rawDpr || 1, 2)')
      && content.includes('Math.abs((contextRef.current.devicePixelRatio || 0) - nextDpr) > 0.001')
      && content.includes('target.width = 0;')
      && content.includes('var hydratedSheets = [];')
      && content.includes('setFormulaCellInfoMap(draftCtx, sheet.calcChain, entry.cellMatrixData || undefined)')
      && content.includes('hasSheetData, dataRowCount, dataColCount, sheet.id')
      && content.includes('var colToBeAdded = pasteCols + range[0].column[0] - curCols;')
      && content.includes('var canExpandForPaste =')
      && content.includes('runToolbarCommand: function runToolbarCommand')
      && content.includes('sortSelection(draftCtx, ascOrDesc, parseInt(selectedValue, 10), isTitleChange)')
      && content.includes('function resolveFilterFrozenAxes(frozenState)')
      && content.includes('frozenState.range && frozenState.range.row_focus != null ? frozenState.range.row_focus : 0 : -1')
      && content.includes('frozenState.range && frozenState.range.column_focus != null ? frozenState.range.column_focus : 0 : -1')
      && content.includes('getHistoryDepth: function getHistoryDepth()')
      && content.includes('clearRedoHistory: function clearRedoHistory()')
      && content.includes('shouldEmitOp = _ref.shouldEmitOp')
      && content.includes('if (onOp && (!shouldEmitOp || shouldEmitOp()))')
      && content.includes('var MAX_UNDO_STEPS = 100;')
      && content.includes('var MAX_UNDO_PATCHES = 200000;')
      && content.includes('function trimBoundedUndoList(undoList)')
      && content.includes('shouldProcessMouseMoveInContext')
      && content.includes('pendingMouseMoveRef')
      && content.includes('canvas.width > 0 && canvas.height > 0')
      && content.includes('function resolveUndoHistoryBudget()')
      && content.includes('function pushUndoHistoryEntry(undoList, entry)')
      && content.includes('tableCanvasRef.current = tableCanvas;')
      && content.includes('tableCanvas.sheetCtx = context;'),
    `@fortune-sheet/react patch markers missing from dist/${file}`
      + " — was postinstall skipped (e.g. 'npm ci --ignore-scripts')?",
  )
}
const fortuneWorkbookTypesTarget = path.join(fortuneDist, 'components', 'Workbook', 'index.d.ts')
const fortuneWorkbookTypesSource = readCheckedTarget(fortuneWorkbookTypesTarget)
check(
  fortuneWorkbookTypesSource.includes('shouldEmitOp?: () => boolean;'),
  '@fortune-sheet/react patch markers missing from dist/components/Workbook/index.d.ts',
)

const fortuneCoreDist = path.join(baseDir, 'node_modules', '@fortune-sheet', 'core', 'dist')
for (const file of ['index.esm.js', 'index.js']) {
  const target = path.join(fortuneCoreDist, file)
  const content = readCheckedTarget(target)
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
      && content.includes('function shiftFormulaRows(formula, rowOffset)')
      && content.includes('function shiftFormulaColumns(formula, colOffset)')
      && content.includes('value = value === undefined ? $input === null || $input === void 0 ? void 0 : $input.innerText : value;')
      && content.includes('(curv.f ? value === curv.f : value === curv.v || value === curv.m)')
      && content.includes('function formatDropCellFormulaValue(cell)')
      && content.includes('j - (copy_str_r + (j - apply_str_r) % csLen)')
      && content.includes('var br = td.style.borderRight;')
      && content.includes('function handlePaste(ctx, e, preParsedEle)')
      && content.includes('var canPasteToSheet = selectionCache.isPasteAction || !isEditingCell && hasSelection && ctx.luckysheet_select_save.length === 1;')
      && content.includes('tr.querySelectorAll("td, th")')
      && content.includes('getArrayMatchBoundingBoxIndex')
      && content.includes('ARRAY_MATCH_CELL_KEY_RE')
      && content.includes('var minR = Math.min(range.row[0], range.row[1]);')
      && content.includes('var simpleSheetName = "[\\\\p{L}_][\\\\p{L}\\\\p{N}_.]*";')
      && content.includes('var targetLower = name.toLowerCase();')
      && content.includes('var sheettxtLower = sheettxt.toLowerCase();')
      && content.includes('function excelDateToSerial(v)')
      && content.includes('function evalExcelEDate(params)')
      && content.includes('var subtotalRangeMeta =')
      && content.includes('function isSubtotalFormula(formula)')
      && content.includes('function evalExcelSubtotal(')
      && content.includes('function recalcSubtotalFormulas(ctx)')
      && content.includes('var priorFilterHiddenRows =')
      && content.includes('function evalExcelAggregate(upperName, params)')
      && content.includes('setExecFunctionGlobalDataCell')
      && content.includes('getOverlaySheetMap')
      && content.includes('_dateResultSerials')
      && content.includes('cycleFormulaReferenceAnchorInEditor')
      && content.includes('kstr === "F2" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey')
      && /if \(handled\) \{\r?\n\s*e\.preventDefault\(\);/.test(content)
      && content.includes('function hasActiveWorkbookFormulas(ctx)')
      && content.includes('if (!hasActiveWorkbookFormulas(ctx))')
      && content.includes('function getZhCollator()')
      && content.includes('new Intl.Collator("zh")')
      && content.includes('zhCollator ? zhCollator.compare(ex.key, ey.key) : ex.key.localeCompare(ey.key, "zh")')
      && content.includes('function rewriteFormulaForCutPaste(')
      && content.includes('if (row[0] < 1 || row[1] < 1 || col[0] < 0 || col[1] < 0)')
      && content.includes('var hasHeader = arguments.length > 3 ? arguments[3] : undefined;')
      && content.includes('function unquoteSheetNameForFormula(rawName)')
      && content.includes('function functionStrChange(txt, type, rc, orient, stindex, step, editedSheetName, isSameSheet, luckysheetfile)')
      && content.includes('function recalcAffectedFormulasAfterRowCol(ctx, affectedFormulas)')
      && content.includes('var MAX_INSERT_ROWS = 1048576;')
      && content.includes('var MAX_INSERT_COLS = 16384;')
      && content.includes('ctx.luckysheet_filter_save = newFilterObj.filter_select;')
      && content.includes('ctx.filter = newFilterObj.filter || {};')
      && content.includes('function isVolatileFormula(formulaStr)')
      && content.includes('isVolatile: isVolatileFormula(calc_funcStr)')
      && content.includes('if (formulaCell.isCircular) {')
      && content.includes('var circularErrorKeySet = Object.create(null);')
      && content.includes('var stateMap = Object.create(null);')
      && content.includes('function hasErrorHandlingFormula(formulaStr)')
      && content.includes('var REVERSE_DEP_ROW_BUCKET_SIZE = 64;')
      && content.includes('function ensureReverseDepIndex(ctx)')
      && content.includes('function collectDirectDependentsFromReverseDepIndex(')
      && content.includes('function getOrBuildDefinedNameCache(ctx, definedNames)')
      && content.includes('function normalizeCellRangeCacheKey(txt)')
      && content.includes('if (index && index.volatileKeys.size > 0) {')
      && content.includes('function formatSheetNameForFormula(name)')
      && content.includes('function rewriteFormulaSheetName(formula, oldName, newName)')
      && content.includes('function renameSheetReferences(ctx, oldName, newName)')
      && content.includes('function syncCseArrayFormula(cell, rewriteFn)')
      && content.includes('function rewriteSheetConditionalFormatReferences(ctx, rewriteFn)')
      && content.includes('skipRecalcForCseArray: true')
      && content.includes('var ARRAY_MATCH_EMPTY = [];')
      && content.includes('bySheet.forEach(function (list)')
      && content.includes('var syncSortCalcChain = function syncSortCalcChain')
      && content.includes('if (originCell && originCell.ct && originCell.ct.t === "inlineStr")')
      && content.includes('if (v > DEC_31_9999 || v < 0) return null;')
      && content.includes('var frozenRowFocus = frozen.range && frozen.range.row_focus != null ? frozen.range.row_focus : 0;')
      && content.includes('var nextRowFocus = frozenRowFocus - (Math.min(end, frozenRowFocus) - start + 1);')
      && content.includes('var nextColFocus = frozenColFocus - (Math.min(end, frozenColFocus) - start + 1);')
      && /file\.frozen = \{\r?\n\s*type: "rangeBoth",/.test(content)
      && /m = value\.toString\(\)\.substring\(1\);\r?\n\s*v = m;/.test(content)
      && content.includes('var isLeadingQuote = rawValue.substring(0, 1) === "\'";')
      && content.includes('var keepCustomFormat = hasCustomFormat && (originCell.ct.t === "n" && parsedCt.t === "n" || originCell.ct.t === "d" && parsedCt.t === "d");')
      && content.includes('calc: "#CALC!"')
      && content.includes('gd: "#GETTING_DATA"')
      && content.includes('fld: "#FIELD!"')
      && content.includes('conn: "#CONNECT!"')
      && content.includes('blk: "#BLOCKED!"')
      && content.includes('unk: "#UNKNOWN!"')
      && content.includes('if (vupdate === "" && cell.f != null && cell.f !== "") {')
      && content.includes('var isUnsafeIntStr = /^\\s*[+-]?\\d+\\s*$/.test(vupdate) && !Number.isSafeInteger(parsedNum);')
      && content.includes('if (Number.isFinite(parsedNum) && !isUnsafeIntStr) {')
      && content.includes('function decodePasteHtmlText(raw)')
      && content.includes('function isPasteCellValueEqual(rawHtmlCell, expectedValue)')
      && content.includes('function resolveThreeDRange(ctx, txt)')
      && content.includes('function extractGetCellDataRefs(expr, cellRangeFunction)')
      && !content.includes('if (THREE_D_SHEET_REF_REGEXP.test(txt))')
      && !content.includes('catch (_unused) {}')
      && content.includes('function runFormulaBatch(')
      && content.includes('function batchRemoveFromCalcChain(')
      && !content.includes('new Function(')
      && content.includes('function cloneTemplateRow(templateRow)')
      && content.includes('function cloneCellForPaste(cell)')
      && content.includes('var MEASURE_TEXT_CACHE_LIMIT = 4096;')
      && content.includes('var MEASURE_TEXT_CELL_INFO_CACHE_LIMIT = 4096;')
      && content.includes('var supportBoundingBoxCache = typeof WeakMap === "function" ? new WeakMap() : null;')
      && content.includes('function storeMeasureTextCellInfoCache(key, info)')
      && content.includes('var effectiveFont = fontset || renderCtx.font;')
      && content.includes('var textBaseline = renderCtx.textBaseline || "";')
      && content.includes('var alphabeticDescentCache = Object.create(null);')
      && !/this\.measureTextCacheTimeOut = setTimeout\(function \(\) \{\r?\n\s*clearMeasureTextCache\(\);/.test(content)
      && content.includes('if (styleList.length >= 2 && typeof styleList[1] === "string")')
      && content.includes('var tdVtMatch =')
      && content.includes('var effectiveRowspan = Math.max(1, Math.min(rowspan, data.length - _r2));')
      && content.includes('var cfComputeCache = new WeakMap();')
      && content.includes('var cSet = cArr != null ? new Set(cArr) : null;')
      && content.includes('var borderSpatialIndexCache = new WeakMap();')
      && content.includes('function getBorderSpatialIndex(borderInfo)')
      && content.includes('function getMergeSpatialIndex(mergeMap)')
      && content.includes('function clearMergedBorderEdge(')
      && content.includes('this._overflowCacheFlowdata = null;')
      && content.includes('var flushGridSegments = function flushGridSegments(segments)')
      && content.includes('if (Boolean(fillStyle) || isMerge || hasBeforeRenderCell)')
      && content.includes('var rowMap = map != null ? map[r] : undefined;'),
    `@fortune-sheet/core patch markers missing from dist/${file}`
      + " — was postinstall skipped (e.g. 'npm ci --ignore-scripts')?",
  )
}
const fortuneCoreFormulaTypesTarget = path.join(fortuneCoreDist, 'modules', 'formula.d.ts')
const fortuneCoreFormulaTypesSource = readCheckedTarget(fortuneCoreFormulaTypesTarget)
check(
  fortuneCoreFormulaTypesSource.includes('editedSheetName?: string, isSameSheet?: boolean')
    && fortuneCoreFormulaTypesSource.includes('export declare function rewriteFormulaSheetNames('),
  '@fortune-sheet/core patch markers missing from dist/modules/formula.d.ts',
)
const fortuneCoreSortTypesTarget = path.join(fortuneCoreDist, 'modules', 'sort.d.ts')
const fortuneCoreSortTypesSource = readCheckedTarget(fortuneCoreSortTypesTarget)
check(
  fortuneCoreSortTypesSource.includes(
    'export declare function sortSelection(ctx: Context, isAsc: boolean, colIndex?: number, hasHeader?: boolean): void;',
  ),
  '@fortune-sheet/core patch markers missing from dist/modules/sort.d.ts',
)

const fortuneCoreParity = runFortuneCoreParityCheck(baseDir)
if (!fortuneCoreParity.ok) {
  for (const parityFailure of fortuneCoreParity.failures) {
    check(false, `@fortune-sheet/core ESM/CJS parity check failed: ${parityFailure}`)
  }
}

const formulaParserRoot = path.join(baseDir, 'node_modules', '@fortune-sheet', 'formula-parser')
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
  const errSrc = readCheckedTarget(errFile)
  check(
    errSrc.includes('function firstError(')
      && errSrc.includes('function createError(')
      && errSrc.includes('function toFormulaError(')
      && errSrc.trimEnd().endsWith('return null;\n}'),
    `@fortune-sheet/formula-parser patch markers missing or truncated in ${dir}/error.js`,
  )
  const divFile = path.join(formulaParserRoot, dir, 'evaluate-by-operator', 'operator', 'divide.js')
  const divSrc = readCheckedTarget(divFile)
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
    const opSrc = readCheckedTarget(opFile)
    check(
      opSrc.includes('firstError'),
      `@fortune-sheet/formula-parser patch marker 'firstError' missing from ${dir}/evaluate-by-operator/operator/${op}.js`,
    )
  }
  const gpFile = path.join(formulaParserRoot, dir, 'grammar-parser', 'grammar-parser.js')
  const gpSrc = readCheckedTarget(gpFile)
  check(
    gpSrc.includes('yy.toFormulaError')
      && gpSrc.includes('var simpleSheetName = "[\\\\p{L}_][\\\\p{L}\\\\p{N}_.]*";')
      && gpSrc.includes('var threeDSheetName =')
      && gpSrc.includes('var BUILTIN_LITERAL = /^(?:TRUE|FALSE|NULL)$/i;')
      && gpSrc.includes('if (BUILTIN_LITERAL.test(yy_.yytext))'),
    `@fortune-sheet/formula-parser patch markers missing from ${dir}/grammar-parser/grammar-parser.js`,
  )
  const parserFile = path.join(formulaParserRoot, dir, 'parser.js')
  const parserSrc = readCheckedTarget(parserFile)
  check(
    parserSrc.includes('upperName === "TRUE" || upperName === "FALSE" || upperName === "NULL"')
      && parserSrc.includes('upperLabel === "TRUE" || upperLabel === "FALSE" || upperLabel === "NULL"')
      && parserSrc.includes('endCell.sheetName = resolvedEndSheetName;')
      && !parserSrc.includes('if (endSheetName != null && startSheetName != endSheetName)'),
    `@fortune-sheet/formula-parser patch markers missing from ${dir}/parser.js`,
  )
  const cellFile = path.join(formulaParserRoot, dir, 'helper', 'cell.js')
  const cellSrc = readCheckedTarget(cellFile)
  check(
    cellSrc.includes('var simpleSheetName = "[\\\\p{L}_][\\\\p{L}\\\\p{N}_.]*";')
      && cellSrc.includes('function splitSheetRangeName(sheetNameStr)'),
    `@fortune-sheet/formula-parser patch markers missing from ${dir}/helper/cell.js`,
  )
  const fnFile = path.join(formulaParserRoot, dir, 'evaluate-by-operator', 'operator', 'formula-function.js')
  const fnSrc = readCheckedTarget(fnFile)
  const fnBaseMarkers = fnSrc.includes('var ERROR_INSPECTING_FORMULAS =')
    && fnSrc.includes('if (ERROR_INSPECTING_FORMULAS[symbol] && arguments.length > 0)')
    && fnSrc.includes('callArgs[0] = normalizedError;')
  if (dir === 'es') {
    check(
      fnBaseMarkers
        && fnSrc.includes('var formulajsLib = formulajs.IFERROR ? formulajs : formulajs["default"] || formulajs;')
        && fnSrc.includes('toFormulaError(callArgs[0])')
        && fnSrc.includes('formulajsLib[symbolParts[0]].apply(formulajsLib, callArgs)'),
      `@fortune-sheet/formula-parser patch markers missing from ${dir}/evaluate-by-operator/operator/formula-function.js`,
    )
  } else {
    check(
      fnBaseMarkers
        && fnSrc.includes('(0, _error.toFormulaError)(callArgs[0])')
        && fnSrc.includes('formulajs[symbolParts[0]].apply(formulajs, callArgs)'),
      `@fortune-sheet/formula-parser patch markers missing from ${dir}/evaluate-by-operator/operator/formula-function.js`,
    )
  }
}
const supportedFormulasFile = path.join(formulaParserRoot, 'es', 'supported-formulas.js')
const supportedFormulasSrc = readCheckedTarget(supportedFormulasFile)
check(
  supportedFormulasSrc.includes('var formulajsLib = formulajs.IFERROR ? formulajs : formulajs["default"] || formulajs;')
    && supportedFormulasSrc.includes('Object.keys(formulajsLib)'),
  '@fortune-sheet/formula-parser patch markers missing from es/supported-formulas.js',
)

const formulajsLib = path.join(baseDir, 'node_modules', '@formulajs', 'formulajs', 'lib')
const formulajsCommonSrc = readCheckedTarget(path.join(formulajsLib, 'utils', 'common.js'))
check(
  formulajsCommonSrc.includes('exports.roundHalfAwayFromZero = function(')
    && formulajsCommonSrc.includes('exports.excelWildcardToRegExp = function(')
    && formulajsCommonSrc.includes('exports.compileExcelCriteria = function('),
  '@formulajs/formulajs patch markers missing from lib/utils/common.js',
)
const formulajsTextSrc = readCheckedTarget(path.join(formulajsLib, 'text.js'))
check(
  formulajsTextSrc.includes('function formatExcelDateSection(')
    && formulajsTextSrc.includes('function formatExcelNumberSection(')
    && !formulajsTextSrc.includes("throw new Error('TEXT is not implemented')"),
  '@formulajs/formulajs patch markers missing from lib/text.js',
)
const formulajsMathSrc = readCheckedTarget(path.join(formulajsLib, 'math-trig.js'))
check(
  formulajsMathSrc.includes('return utils.roundHalfAwayFromZero(number, digits);')
    && formulajsMathSrc.includes('var matcher = utils.compileExcelCriteria(criteria);'),
  '@formulajs/formulajs patch markers missing from lib/math-trig.js',
)
const formulajsLookupSrc = readCheckedTarget(path.join(formulajsLib, 'lookup-reference.js'))
check(
  formulajsLookupSrc.includes('utils.excelWildcardToRegExp(lookupValue)')
    && formulajsLookupSrc.includes('utils.excelWildcardToRegExp(needle)'),
  '@formulajs/formulajs patch markers missing from lib/lookup-reference.js',
)
const formulajsStatSrc = readCheckedTarget(path.join(formulajsLib, 'statistical.js'))
check(
  formulajsStatSrc.includes('var matcher = utils.compileExcelCriteria(criteria);'),
  '@formulajs/formulajs patch markers missing from lib/statistical.js',
)

// 4. Reverse-scan every diff --git target in committed patches to guarantee
//    no patched node_modules file silently bypasses marker verification.
const patchedTargets = collectPatchedTargets(baseDir, committedPatches)
const uncoveredTargets = findUncoveredPatchedTargets(patchedTargets, checkedTargets)
for (const target of uncoveredTargets) {
  check(
    false,
    `patched file is missing marker verification in scripts/check-engine-patches.mjs: ${target}`,
  )
}

return {
  ok: failures.length === 0,
  failures,
  patchedTargets,
  checkedTargets: [...checkedTargets].sort(),
  uncoveredTargets,
}
}

function isMainModule() {
  return process.argv[1] != null && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
}

if (isMainModule()) {
  const result = runEnginePatchVerification(root)
  if (!result.ok) {
    console.error('Engine patch verification failed:')
    for (const failure of result.failures) {
      console.error(`  ✗ ${failure}`)
    }
    process.exit(1)
  }

  console.log(
    `engine patches verified: committed artifacts, versions, installed markers, and diff target coverage (${result.patchedTargets.length}/${result.patchedTargets.length}) all match`,
  )
}
