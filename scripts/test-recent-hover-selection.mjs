import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'src/components/file-manager/RecentFiles.tsx'), 'utf8')
let passed = 0

function test(name, check) {
  try {
    check()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    console.error(`FAIL  ${name}`)
    throw error
  }
}

test('selection square is always visible and selectable', () => {
  assert.doesNotMatch(source, /opacity-0/)
  assert.doesNotMatch(source, /group-hover:opacity-100/)
  assert.match(source, /isSelected=\{selectedPaths\.has\(file\.path\)\}/)
  assert.match(source, /isSelected\s*\n?\s*\? 'border-primary bg-primary text-primary-foreground'/)
  assert.match(source, /data-recent-file-select/)
})

test('selection square has explicit light and dark theme colors', () => {
  assert.match(source, /border-border\/90[^']*bg-background/)
  assert.match(source, /dark:border-white\/50[^']*dark:bg-\[#202020\]/)
  assert.match(source, /border-primary bg-primary text-primary-foreground/)
})

test('checkbox clicks toggle paths without bubbling into row open behavior', () => {
  assert.match(source, /data-recent-file-select/)
  assert.match(source, /<button\s+type="button"[\s\S]*role="checkbox"/)
  assert.match(source, /className="flex h-5 w-5 shrink-0 items-center justify-center/)
  assert.doesNotMatch(source, /pointer-events-none/)
  assert.match(source, /onPointerDown=\{\(event\) => event\.stopPropagation\(\)\}/)
  assert.match(source, /onMouseDown=\{\(event\) => event\.stopPropagation\(\)\}/)
  assert.match(source, /event\.stopPropagation\(\)\s*\n?\s*onToggleSelect\(file\.path\)/)
  assert.match(source, /if \(next\.has\(path\)\) next\.delete\(path\)[\s\S]*else next\.add\(path\)/)
})

test('clicking a row opens the file', () => {
  assert.match(source, /data-recent-file-index=\{index\}[\s\S]*role="row"/)
  assert.doesNotMatch(source, /<button\s+type="button"\s+data-recent-file-index/)
  assert.match(source, /data-recent-file-open[\s\S]*onClick=\{\(\) => onOpen\(file\.path\)\}/)
})

test('drag-selection listeners were removed', () => {
  assert.doesNotMatch(source, /dragRef|handlePointerMove|addEventListener\('pointermove'/)
})

test('right-clicking any row selects it and opens the menu', () => {
  assert.match(source, /event\.preventDefault\(\)[\s\S]*if \(!selectedPathsRef\.current\.has\(file\.path\)\) setSelectedPaths\(new Set\(\[file\.path\]\)\)[\s\S]*setMenu/)
  assert.match(source, /<RecentFileContextMenu/)
})

console.log(`\n${passed} tests passed`)
