import { readFeatureSource } from './lib/feature-contract-source.mjs'
/**
 * Structural: Excel font/size picker search is pinned above the scroll list
 * (not sticky inside it), so options cannot paint through the search chrome.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (relativePath) =>
  readFeatureSource(path.join(root, relativePath), 'utf8')
const src = read('src/lightweight-office/editors/ExcelEditor.tsx')
const kindSource = read('src/lightweight-office/utils/excel-picker-kind.ts')
const copySource = read('src/lightweight-office/utils/excel-picker-copy.ts')
const widthSource = read('src/lightweight-office/utils/excel-picker-width.ts')
const labelSource = read('src/lightweight-office/utils/excel-picker-labels.ts')
const allSources = `${src}\n${kindSource}\n${copySource}\n${widthSource}\n${labelSource}`
const css = read('src/lightweight-office/fortune-sheet-theme.css')

let passed = 0
function test(name, fn) {
  try {
    fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

test('decoratePicker pins search before the scrolling select', () => {
  assert.match(src, /popup\.insertBefore\(searchHeader,\s*select\)/)
  assert.doesNotMatch(src, /select\.prepend\(searchHeader\)/)
  assert.match(src, /excel-toolbar-picker-search/)
  assert.match(src, /excel-font-search/)
})

test('Excel visually reuses the Word Chinese-first system-font order', () => {
  assert.match(widthSource, /export function orderExcelFontPickerOptions/)
  assert.match(widthSource, /getOrderedFontFamilyEntries\(fontFaces\)/)
  assert.match(src, /if \(kind === 'font'\) orderExcelFontPickerOptions\(select, fontFaces\)/)
  assert.match(widthSource, /excel-font-picker-symbol-label/)
  assert.match(css, /\.excel-font-picker-symbol-label[\s\S]*?font-family:/)
})

test('font/format/size picker kind detection covers Fortune locales + heuristics', () => {
  // Spanish / Russian labels that previously missed the search field.
  assert.match(labelSource, /\\bfuente\\b/)
  // JS \b is ASCII-only: \bшрифт\b can never match, so the token must be bare.
  assert.match(allSources, /шрифт/)
  assert.doesNotMatch(allSources, /\\bшрифт\\b/)
  assert.doesNotMatch(allSources, /\\bформат\\b/)
  assert.match(labelSource, /tama\[nñ\]o/)
  assert.match(labelSource, /размер/)
  assert.match(labelSource, /шрифта/)
  // Format (格式) picker
  assert.match(kindSource, /'format'/)
  assert.match(kindSource, /EXCEL_FORMAT_LABEL_RE/)
  assert.match(kindSource, /looksLikeFormatList/)
  assert.match(src, /excel-format-search/)
  // Fallback when labels are missing or unexpected.
  assert.match(kindSource, /looksLikeFontList/)
  // Per kind + language width strategies (not one global max algorithm).
  assert.match(widthSource, /fitExcelToolbarPickerWidth/)
  assert.match(widthSource, /resolveExcelPickerWidthStrategy/)
  assert.match(widthSource, /isCjkUiLanguage/)
  assert.match(widthSource, /isLongHintLanguage/)
  assert.match(widthSource, /collectSystemFontDisplayNames/)
  assert.match(widthSource, /measureExcelPickerTextWidth/)
  assert.match(widthSource, /widthForPlaceholder/)
  assert.match(widthSource, /widthForLongestLabel/)
  // Font-size stays compact; sizing uses text metrics only (no live scrollWidth).
  assert.match(widthSource, /'font-size':\s*\{\s*min:\s*56/)
  assert.match(widthSource, /Pure text metrics only/)
  assert.doesNotMatch(widthSource, /considerName\(name,\s*Math\.ceil\(option\.scrollWidth/)
  // Avoid native search clear gutter (black trailing edge).
  assert.match(src, /input\.type = 'text'/)
})

test('font-size uses short localized placeholders', () => {
  const en = readFeatureSource(path.join(root, 'src/lib/i18n/locales/en.ts'), 'utf8')
  const zh = readFeatureSource(path.join(root, 'src/lib/i18n/locales/zh-CN.ts'), 'utf8')
  const pt = readFeatureSource(path.join(root, 'src/lib/i18n/locales/pt.ts'), 'utf8')
  assert.match(en, /fontSizeSearchPlaceholder:\s*'Size'/)
  assert.match(zh, /fontSizeSearchPlaceholder:\s*'\\u5b57\\u53f7'/)
  // Must not use long phrases that force a wide size popup.
  assert.doesNotMatch(pt, /fontSizeSearchPlaceholder:\s*'Inserir/)
})

test('i18n exposes format and font-size search placeholders', () => {
  const en = readFeatureSource(path.join(root, 'src/lib/i18n/locales/en.ts'), 'utf8')
  const zh = readFeatureSource(path.join(root, 'src/lib/i18n/locales/zh-CN.ts'), 'utf8')
  assert.match(en, /fontSizeSearchPlaceholder/)
  assert.match(en, /formatSearchPlaceholder/)
  assert.match(zh, /fontSizeSearchPlaceholder/)
  assert.match(zh, /formatSearchPlaceholder/)
})

test('CSS: popup is a column shell; only the option list scrolls', () => {
  assert.match(
    css,
    /\.fortune-toolbar-combo-popup\[data-excel-picker-kind\]\s*\{[\s\S]*?flex-direction:\s*column[\s\S]*?overflow:\s*hidden/,
  )
  assert.match(
    css,
    /data-excel-picker-kind\] \.fortune-toolbar-select\s*\{[\s\S]*?overflow-y:\s*auto/,
  )
})

test('CSS: search chrome is fixed header (relative + opaque), not sticky in list', () => {
  const block = css.match(/\.excel-editor-shell \.excel-toolbar-picker-search \{[\s\S]*?\n\}/)
  assert.ok(block, 'search CSS block')
  assert.match(block[0], /position:\s*relative/)
  assert.doesNotMatch(block[0], /position:\s*sticky/)
  assert.match(block[0], /z-index:\s*5/)
  assert.match(block[0], /background:\s*#fff/)
  assert.match(block[0], /flex:\s*0\s+0\s+auto/)
})

test('CSS: placeholder field does not use a horizontal scrollbar gutter', () => {
  assert.match(
    css,
    /\.excel-toolbar-picker-search-input \{[\s\S]*?overflow-x:\s*hidden/,
  )
  assert.doesNotMatch(
    css,
    /\.excel-toolbar-picker-search-input\[type='search'\]\s*\{[\s\S]*?padding-inline-end:\s*28px/,
  )
})

test('CSS: dark search input is not pure black (no trailing black strip)', () => {
  assert.doesNotMatch(css, /\.excel-toolbar-picker-search-input \{\s*[\s\S]*?background:\s*#050505/)
  assert.match(
    css,
    /\.dark[\s\S]*?\.excel-toolbar-picker-search-input \{[\s\S]*?background:\s*var\(--fortune-dark-bg/,
  )
  // Font / size / format all use content-driven width (no forced wide min-width).
  assert.match(css, /data-excel-picker-kind='font'/)
  assert.match(css, /data-excel-picker-kind='font-size'/)
  assert.match(css, /data-excel-picker-kind='format'/)
  assert.match(
    css,
    /data-excel-picker-kind='font'[\s\S]*?data-excel-picker-kind='format'[\s\S]*?min-width:\s*0/,
  )
})

test('Excel font-size inline edit restores worksheet overlay focus on Enter, Escape, and Tab', () => {
  const fontPickersSrc = read('src/lightweight-office/editors/use-excel-font-pickers.tsx')
  assert.match(
    fontPickersSrc,
    /const focusWorksheetOverlay = \(\) => \{\s*shell\.querySelector<HTMLElement>\('\.fortune-sheet-overlay'\)\?\.focus\(\{ preventScroll: true \}\)\s*\}/,
  )
  assert.match(
    fontPickersSrc,
    /else if \(e\.key === 'Tab'\) \{\s*e\.preventDefault\(\)\s*commit\(\)\s*focusWorksheetOverlay\(\)\s*\}/,
  )
})

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
