import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const indexCss = fs.readFileSync(path.join(root, 'src/index.css'), 'utf8')
const notepadCss = fs.readFileSync(
  path.join(root, 'src/lightweight-office/editors/notepad-editor.css'),
  'utf8',
)
const presentationCss = fs.readFileSync(
  path.join(root, 'src/lightweight-office/editors/presentation-viewer.css'),
  'utf8',
)

function parseHsl(value) {
  const match = /^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%$/.exec(value.trim())
  assert.ok(match, `Expected HSL triple, got: ${value}`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function hslToRgb(h, s, l) {
  const sNorm = s / 100
  const lNorm = l / 100
  const k = (n) => (n + h / 30) % 12
  const a = sNorm * Math.min(lNorm, 1 - lNorm)
  const f = (n) => lNorm - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)]
}

function relativeLuminance([r, g, b]) {
  const toLinear = (v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b)
}

function contrastRatio(hslA, hslB) {
  const l1 = relativeLuminance(hslToRgb(...hslA))
  const l2 = relativeLuminance(hslToRgb(...hslB))
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function extractCssBlock(css, selectorRegex) {
  const match = selectorRegex.exec(css)
  assert.ok(match, `Could not find CSS block matching ${selectorRegex}`)
  const start = match.index + match[0].length
  let depth = 1
  let i = start
  while (i < css.length && depth > 0) {
    if (css[i] === '{') depth++
    else if (css[i] === '}') depth--
    i++
  }
  return css.slice(start, i - 1)
}

function extractTokens(block) {
  const tokens = new Map()
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens.set(match[1], match[2].trim())
  }
  return tokens
}

// 1. Dark-mode destructive contrast >= 4.5:1 across surfaces and buttons
const rootBlock = extractCssBlock(indexCss, /:root\s*\{/)
const rootTokens = extractTokens(rootBlock)
assert.equal(rootTokens.get('--destructive'), '0 72% 51%', 'light-mode --destructive must remain unchanged')
assert.equal(rootTokens.get('--destructive-foreground'), '0 0% 100%', 'light-mode --destructive-foreground must remain unchanged')

const darkBlock = extractCssBlock(indexCss, /\.dark\s*\{/)
const darkTokens = extractTokens(darkBlock)
const darkDestructive = parseHsl(darkTokens.get('--destructive'))
const darkDestructiveFg = parseHsl(darkTokens.get('--destructive-foreground'))
const darkBg = parseHsl(darkTokens.get('--background'))
const darkCard = parseHsl(darkTokens.get('--card'))
const darkMuted = parseHsl(darkTokens.get('--muted'))

assert.ok(
  contrastRatio(darkDestructive, darkBg) >= 4.5,
  `Expected .dark --destructive on --background >= 4.5:1, got ${contrastRatio(darkDestructive, darkBg).toFixed(2)}:1`,
)
assert.ok(
  contrastRatio(darkDestructive, darkCard) >= 4.5,
  `Expected .dark --destructive on --card >= 4.5:1, got ${contrastRatio(darkDestructive, darkCard).toFixed(2)}:1`,
)
assert.ok(
  contrastRatio(darkDestructive, darkMuted) >= 4.5,
  `Expected .dark --destructive on --muted >= 4.5:1, got ${contrastRatio(darkDestructive, darkMuted).toFixed(2)}:1`,
)
assert.ok(
  contrastRatio(darkDestructiveFg, darkDestructive) >= 4.5,
  `Expected .dark --destructive-foreground on --destructive >= 4.5:1, got ${contrastRatio(darkDestructiveFg, darkDestructive).toFixed(2)}:1`,
)

// 2. Forced-colors rules scope [data-state='open'] to triggers and style menu/listbox surfaces & highlighted items
const forcedColorsBlock = extractCssBlock(indexCss, /@media\s*\(forced-colors:\s*active\)\s*\{/)
assert.doesNotMatch(
  forcedColorsBlock,
  /(^|[,\s])\[data-state=['"]open['"]\]/m,
  'forced-colors must not contain an unscoped [data-state="open"] selector',
)
assert.match(forcedColorsBlock, /button\[data-state=['"]open['"]\]/)
assert.match(forcedColorsBlock, /\[role=['"]button['"]\]\[data-state=['"]open['"]\]/)
assert.match(forcedColorsBlock, /\[aria-haspopup\]\[data-state=['"]open['"]\]/)
assert.match(forcedColorsBlock, /\[aria-haspopup\]\[aria-expanded=['"]true['"]\]/)
assert.match(forcedColorsBlock, /\[role=['"]menu['"]\][\s\S]*?\[role=['"]listbox['"]\]\s*\{[^}]*background-color:\s*Canvas;[^}]*color:\s*CanvasText;/s)
assert.match(forcedColorsBlock, /\[role=['"]menuitem['"]\]\[data-highlighted\]/)
assert.match(forcedColorsBlock, /\[role=['"]menuitemradio['"]\]\[data-highlighted\]/)
assert.match(forcedColorsBlock, /\[role=['"]menuitemcheckbox['"]\]\[data-highlighted\]/)

// 3. prefers-reduced-motion coverage in src/index.css, notepad-editor.css, and presentation-viewer.css
const reducedMotionBlocks = [...indexCss.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/g)]
  .map((m) => extractCssBlock(indexCss.slice(m.index), /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/))
  .join('\n')

assert.match(reducedMotionBlocks, /\.animate-ping/)
assert.match(reducedMotionBlocks, /\.animate-pulse/)
assert.match(reducedMotionBlocks, /\.animate-spin/)

const notepadReducedMotion = [...notepadCss.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/g)]
  .map((m) => extractCssBlock(notepadCss.slice(m.index), /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/))
  .join('\n')

assert.match(
  notepadReducedMotion,
  /\.notepad-markdown-preview\s+tr\[data-notepad-row-insert-after="true"\]\s*>\s*:last-child::after[\s\S]*?animation:\s*none;[\s\S]*?opacity:\s*1;/,
  'notepad-editor.css reduced-motion must stop notepad-caret-blink while keeping opacity: 1',
)

const notepadForcedColors = extractCssBlock(notepadCss, /@media\s*\(forced-colors:\s*active\)\s*\{/)
assert.match(notepadForcedColors, /\.notepad-markdown-preview\s+a/)
assert.match(notepadForcedColors, /\.notepad-settings-page/)
assert.match(notepadForcedColors, /\.notepad-settings-card/)
assert.match(notepadForcedColors, /\.notepad-settings-toggle\.is-checked/)
assert.match(notepadForcedColors, /\.notepad-settings-radio:checked/)
assert.match(notepadForcedColors, /\.notepad-table-size-cell-selected/)

const presentationReducedMotion = extractCssBlock(
  presentationCss,
  /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/,
)
assert.match(
  presentationReducedMotion,
  /\.presentation-animation-target--exit\s*\{[^}]*animation:\s*none;[^}]*visibility:\s*hidden(?:\s*!important)?;[^}]*opacity:\s*0(?:\s*!important)?;/s,
  'presentation-viewer.css reduced-motion must stop exit animation and preserve hidden state',
)

console.log('a11y CSS tokens, forced-colors, and reduced-motion checks passed')
