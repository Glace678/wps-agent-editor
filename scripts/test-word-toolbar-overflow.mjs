/**
 * Structural: Word toolbar collapses overflow into SuperDoc 「⋯」 menu
 * (Excel-like), instead of forcing all buttons visible via horizontal scroll.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const toolbar = fs.readFileSync(path.join(root, 'src/lightweight-office/word-toolbar.ts'), 'utf8')
const overflowPolicy = fs.readFileSync(
  path.join(root, 'src/lightweight-office/word-toolbar-overflow.ts'),
  'utf8',
)
const css = fs.readFileSync(path.join(root, 'src/lightweight-office/word-editor.css'), 'utf8')
const wordEditor = fs.readFileSync(
  path.join(root, 'src/lightweight-office/editors/WordEditor.tsx'),
  'utf8',
)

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

test('SuperDoc overflow mode enabled (hideButtons + responsiveToContainer)', () => {
  assert.match(toolbar, /hideButtons:\s*true/)
  assert.match(toolbar, /responsiveToContainer:\s*true/)
  assert.doesNotMatch(toolbar, /hideButtons:\s*false/)
  assert.doesNotMatch(toolbar, /responsiveToContainer:\s*false/)
})

test('custom groups include SuperDoc overflow (three-dots) control', () => {
  // Without 'overflow' in groups, SuperDoc filters out the ⋯ button entirely.
  assert.match(toolbar, /'overflow'/)
  assert.match(toolbar, /SuperDoc overflow/)
})

test('full toolbar groups still declared (not emptied)', () => {
  for (const id of ['bold', 'fontFamily', 'table', 'zoom', 'undo', 'overflow']) {
    assert.match(toolbar, new RegExp(`'${id}'`))
  }
  assert.match(toolbar, /createFullWordEditorModules/)
})

test('WordEditor forces toolbar resize on container size changes', () => {
  assert.match(wordEditor, /onToolbarResize/)
  assert.match(wordEditor, /ResizeObserver/)
})

test('CSS no longer forces max-content / horizontal scroll for all buttons', () => {
  // Old pattern that prevented overflow measurement
  assert.doesNotMatch(
    css,
    /\.superdoc-toolbar\s*\{[^}]*width:\s*max-content\s*!important/,
  )
  assert.match(css, /\.superdoc-toolbar\s*\{[\s\S]*?width:\s*100%/)
  // Container is width-bounded; overflow visible so ⋯ dropdown can paint below
  assert.match(
    css,
    /\.superdoc-toolbar-container[\s\S]{0,400}(?:overflow:\s*visible|max-width:\s*100%)/,
  )
  assert.match(css, /\.superdoc-toolbar\s*\{[\s\S]*?min-width:\s*0/)
})

test('overflow / three-dots chrome is styled and not zero-width', () => {
  assert.match(css, /superdoc-toolbar-overflow/)
  assert.match(css, /overflow-menu/)
  assert.match(css, /padding-right:\s*37px/)
  assert.match(css, /\.sd-toolbar-button\s*\{[\s\S]*?min-width:\s*28px/)
  assert.match(css, /position:\s*absolute/)
})

test('document mode selector and add-comment control are wired while the editor starts in editing mode', () => {
  assert.match(toolbar, /'documentMode'/)
  assert.match(toolbar, /'addComment'/)
  assert.match(overflowPolicy, /'documentMode'/)
  assert.match(overflowPolicy, /'addComment'/)
  assert.match(wordEditor, /useState<DocumentMode>\('editing'\)/)
  assert.match(wordEditor, /documentMode=\{documentMode\}/)
})

test('the current font name is centered in the toolbar combobox', () => {
  assert.match(
    css,
    /\.superdoc-toolbar\s+\.sd-font-combobox__input\s*\{[^}]*text-align:\s*center/,
  )
})

test('the Word zoom combobox uses a compact width and font-family has room', () => {
  assert.match(css, /:has\(\[data-item='btn-zoom'\]\)[\s\S]*?width:\s*56px\s*!important/)
  assert.match(css, /:has\(\.toolbar-dropdown-option\[data-item='btn-zoom-option'\]\)[\s\S]*?width:\s*70px\s*!important/)
  assert.match(css, /\.superdoc-toolbar\s+\.sd-font-combobox[\s\S]*?width:\s*160px\s*!important/)
  assert.match(overflowPolicy, /zoom:\s*56/)
  assert.match(overflowPolicy, /fontFamily:\s*160/)
})

test('the Word font-size combobox uses a compact width without changing the font-family combobox', () => {
  assert.match(css, /:has\(\.button-text-input--font-size\)[\s\S]*?\.sd-toolbar-split-field\s*\{[\s\S]*?width:\s*50px\s*!important/)
  assert.match(css, /:has\(\.button-text-input--font-size\)[\s\S]*?\.button-text-input--font-size\s*\{[\s\S]*?width:\s*28px\s*!important/)
  assert.match(css, /:has\(\.button-text-input--font-size\)[\s\S]*?\.sd-toolbar-split-field__caret\s*\{[\s\S]*?width:\s*16px\s*!important/)
  assert.match(overflowPolicy, /fontSize:\s*50/)
})

test('the Word line-height dropdown uses a compact width and centers option numbers', () => {
  assert.match(css, /:has\(\.toolbar-dropdown-option\[data-item='btn-lineHeight-option'\]\)[\s\S]*?width:\s*58px\s*!important/)
  assert.match(css, /:has\(\.toolbar-dropdown-option\[data-item='btn-lineHeight-option'\]\)[\s\S]*?justify-content:\s*center\s*!important/)
  assert.match(css, /:has\(\.toolbar-dropdown-option\[data-item='btn-lineHeight-option'\]\)[\s\S]*?\.toolbar-dropdown-option__icon[\s\S]*?display:\s*none\s*!important/)
  assert.match(css, /:has\(\.toolbar-dropdown-option\[data-item='btn-lineHeight-option'\]\)[\s\S]*?\.toolbar-dropdown-option__label[\s\S]*?text-align:\s*center\s*!important/)
})

test('overflow policy measures rendered controls and avoids the old fixed 96px reserve', () => {
  assert.match(overflowPolicy, /getBoundingClientRect\(\)\.width/)
  assert.match(overflowPolicy, /data-item\^='btn-'/)
  assert.match(overflowPolicy, /measuredItemWidths/)
  assert.doesNotMatch(overflowPolicy, /RESERVED_WIDTH\s*=\s*96/)
})

test('resize reuses the complete item set and explicitly refreshes the Vue toolbar', () => {
  assert.match(overflowPolicy, /orderedItems\.length === 0/)
  assert.match(overflowPolicy, /toolbar\.emit\('toolbar-items-changed'\)/)
})

test('WordEditor still mounts full modules from createFullWordEditorModules', () => {
  assert.match(wordEditor, /createFullWordEditorModules/)
  assert.match(wordEditor, /modules=\{wordEditorModules\}/)
})

test('overflow VISUAL_ORDER includes search so Find & Replace stays in visual order', () => {
  assert.match(overflowPolicy, /'redo',\s*'search',/)
})

test('WordEditor syncs toolbar language in place without remounting and passes table columnWidths', () => {
  assert.match(wordEditor, /syncWordToolbarLanguage/)
  assert.match(wordEditor, /cleanupWordInstanceHooks/)
  assert.match(wordEditor, /activeLoadKeyRef/)
  assert.match(wordEditor, /columnWidths/)
})

test('btn-zoom fits 100% without ellipsis truncation and table picker closes on an Element target', () => {
  assert.match(css, /\[data-item='btn-zoom'\]\s+\.sd-button-label\s*\{[\s\S]*?font-size:\s*12px\s*!important/)
  assert.match(css, /\[data-item='btn-zoom'\]\s+\.sd-dropdown-caret\s*\{[\s\S]*?width:\s*10px\s*!important/)
  const tablePicker = fs.readFileSync(
    path.join(root, 'src/lightweight-office/word-table-picker.tsx'),
    'utf8',
  )
  assert.match(tablePicker, /const target = document\.body \?\? document\.documentElement/)
  assert.match(tablePicker, /target\?\.dispatchEvent\(new MouseEvent\('pointerdown'/)
  assert.match(tablePicker, /queueMicrotask\(/, 'table picker root unmount must defer off React render stack')
  const colorPicker = fs.readFileSync(
    path.join(root, 'src/lightweight-office/word-color-picker.tsx'),
    'utf8',
  )
  assert.match(colorPicker, /queueMicrotask\(/, 'color picker root unmount must defer off React render stack')
  const tableDialog = fs.readFileSync(
    path.join(root, 'src/lightweight-office/components/WordInsertTableDialog.tsx'),
    'utf8',
  )
  assert.match(tableDialog, /useModalDialog<HTMLDivElement>\(\{\s*open,\s*onClose\s*\}\)/)
  assert.match(css, /\.overflow-menu_items\s*\{[\s\S]*?left:\s*auto\s*!important[\s\S]*?right:\s*0\s*!important[\s\S]*?transform:\s*none\s*!important/)
  assert.match(overflowPolicy, /--word-toolbar-width/)
})

test('SuperDoc history mustPreserveItems uses WeakMap cache (no closed-editor retention) and zoom clears stale resize overlays', () => {
  const superdocPatch = fs.readFileSync(path.join(root, 'patches/superdoc+1.44.0.patch'), 'utf8')
  assert.match(superdocPatch, /var cachedPreserveItems = new WeakMap\(\);/)
  assert.match(superdocPatch, /var _G=new WeakMap;function Q1\(e\)/)
  const chunksDir = path.join(root, 'node_modules/superdoc/dist/chunks')
  const converterChunks = fs.readdirSync(chunksDir).filter((n) => /^SuperConverter-.*\.(?:es\.js|cjs)$/.test(n))
  assert.equal(converterChunks.length, 2, 'expected ESM and CJS SuperConverter chunks')
  for (const name of converterChunks) {
    const content = fs.readFileSync(path.join(chunksDir, name), 'utf8')
    assert.ok(content.includes('var cachedPreserveItems = new WeakMap();'), `${name} missing WeakMap history cache fix`)
    assert.ok(!content.includes('cachedPreserveItemsPlugins'), `${name} still retains strong cachedPreserveItemsPlugins ref`)
  }
  const standalone = fs.readFileSync(path.join(root, 'node_modules/superdoc/dist/superdoc.min.js'), 'utf8')
  assert.ok(standalone.includes('var _G=new WeakMap;function Q1(e)'), 'superdoc.min.js missing WeakMap history cache fix')
  assert.match(wordEditor, /superdoc-image-resize-overlay[\s\S]*?new MouseEvent\('mouseleave'/)
})

test('WordEditor unblocks cold mount from async font IPC, hot-patches toolbar fonts, and filters waeAgentEdit transactions', () => {
  assert.match(toolbar, /export function syncWordToolbarFonts\(/)
  assert.match(wordEditor, /syncWordToolbarFonts\(inst\.toolbar,\s*wordFontFaces\)/)
  assert.match(wordEditor, /createFallbackSystemFontFaces\(language\)/)
  assert.doesNotMatch(wordEditor, /if\s*\(!document\s*\|\|\s*!wordEditorModules\)/)
  assert.match(wordEditor, /onTransaction=/)
  assert.match(wordEditor, /AGENT_EDIT_META_KEY/)
  assert.match(wordEditor, /coordsAtPos/)
})

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
