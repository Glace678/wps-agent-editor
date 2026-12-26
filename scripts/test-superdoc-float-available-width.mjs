import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = path.join(root, 'node_modules', 'superdoc', 'dist')
const chunksDir = path.join(distDir, 'chunks')

const layoutChunks = readdirSync(chunksDir)
  .filter((name) => /^src-.*\.(?:es\.js|cjs)$/.test(name))
  .sort()
assert.equal(layoutChunks.length, 2, `Expected one ESM and one CJS layout chunk, found ${layoutChunks.length}`)

function extractComputeAvailableWidth(source) {
  const start = source.indexOf('computeAvailableWidth(lineY, lineHeight, baseWidth, columnIndex, pageNumber) {')
  assert.ok(start !== -1, 'computeAvailableWidth method signature not found in layout chunk')
  const end = source.indexOf('\n\t\tgetAllFloatsForPage(', start)
  assert.ok(end !== -1, 'computeAvailableWidth method end not found in layout chunk')
  const methodSource = source.slice(start, end).trim().replace(/,$/, '')
  return { methodSource }
}

function createHarness(methodSource, { columnOrigins, zones }) {
  const normalized = methodSource
    .replaceAll('require_SuperConverter.getColumnGeometry', 'getColumnGeometry')
    .replaceAll('require_SuperConverter.getColumnX', 'getColumnX')
  const factory = new Function(
    'getColumnGeometry',
    'getColumnX',
    'currentColumns',
    'marginLeft',
    'zones',
    `return {
      getExclusionsForLine(lineY, lineHeight, columnIndex, pageNumber) {
        return zones.filter((zone) => {
          if (zone.pageNumber !== pageNumber || zone.columnIndex !== columnIndex) return false;
          const lineTop = lineY;
          const lineBottom = lineY + lineHeight;
          const zoneTop = zone.bounds.y - zone.distances.top;
          const zoneBottom = zone.bounds.y + zone.bounds.height + zone.distances.bottom;
          return lineBottom > zoneTop && lineTop < zoneBottom;
        });
      },
      ${normalized}
    };`,
  )
  return factory(
    (cols) => cols,
    (_geom, columnIndex, marginLeft) => columnOrigins[columnIndex] ?? marginLeft,
    columnOrigins,
    columnOrigins[0] ?? 0,
    zones,
  )
}

for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  const { methodSource } = extractComputeAvailableWidth(source)

  assert.match(methodSource, /let leftBoundary = columnOrigin;/, `${chunkName}: leftBoundary must initialize to columnOrigin`)
  assert.doesNotMatch(methodSource, /let leftBoundary = 0;/, `${chunkName}: leftBoundary must not initialize to 0`)
  assert.match(methodSource, /Math\.max\(0, rightBoundary - leftBoundary\)/, `${chunkName}: availableWidth must clamp at 0`)

  // 1. Single-column right float
  {
    const manager = createHarness(methodSource, {
      columnOrigins: [96],
      zones: [{ pageNumber: 0, columnIndex: 0, bounds: { x: 520, y: 100, width: 200, height: 150 }, distances: { top: 0, bottom: 0, left: 0, right: 0 }, wrapMode: 'right' }],
    })
    assert.deepEqual(manager.computeAvailableWidth(120, 20, 624, 0, 0), { width: 424, offsetX: 0 })
  }

  // 2. Single-column left float
  {
    const manager = createHarness(methodSource, {
      columnOrigins: [96],
      zones: [{ pageNumber: 0, columnIndex: 0, bounds: { x: 96, y: 100, width: 200, height: 150 }, distances: { top: 0, bottom: 0, left: 0, right: 12 }, wrapMode: 'left' }],
    })
    assert.deepEqual(manager.computeAvailableWidth(120, 20, 624, 0, 0), { width: 412, offsetX: 212 })
  }

  // 3. Dual left + right floats
  {
    const manager = createHarness(methodSource, {
      columnOrigins: [96],
      zones: [
        { pageNumber: 0, columnIndex: 0, bounds: { x: 96, y: 100, width: 120, height: 150 }, distances: { top: 0, bottom: 0, left: 0, right: 10 }, wrapMode: 'left' },
        { pageNumber: 0, columnIndex: 0, bounds: { x: 540, y: 100, width: 180, height: 150 }, distances: { top: 0, bottom: 0, left: 10, right: 0 }, wrapMode: 'right' },
      ],
    })
    assert.deepEqual(manager.computeAvailableWidth(120, 20, 624, 0, 0), { width: 304, offsetX: 130 })
  }

  // 4. Multi-column right float in column 2
  {
    const manager = createHarness(methodSource, {
      columnOrigins: [96, 426],
      zones: [{ pageNumber: 0, columnIndex: 1, bounds: { x: 620, y: 100, width: 100, height: 120 }, distances: { top: 0, bottom: 0, left: 0, right: 0 }, wrapMode: 'right' }],
    })
    assert.deepEqual(manager.computeAvailableWidth(120, 20, 294, 1, 0), { width: 194, offsetX: 0 })
  }

  // 5. Left float completely inside left margin
  {
    const manager = createHarness(methodSource, {
      columnOrigins: [96],
      zones: [{ pageNumber: 0, columnIndex: 0, bounds: { x: 10, y: 100, width: 50, height: 120 }, distances: { top: 0, bottom: 0, left: 0, right: 0 }, wrapMode: 'left' }],
    })
    assert.deepEqual(manager.computeAvailableWidth(120, 20, 624, 0, 0), { width: 624, offsetX: 0 })
  }

  // 6. Float consuming entire column width clamps to { width: 1, offsetX: 0 }
  {
    const manager = createHarness(methodSource, {
      columnOrigins: [96],
      zones: [{ pageNumber: 0, columnIndex: 0, bounds: { x: 96, y: 100, width: 624, height: 120 }, distances: { top: 0, bottom: 0, left: 10, right: 0 }, wrapMode: 'right' }],
    })
    assert.deepEqual(manager.computeAvailableWidth(120, 20, 624, 0, 0), { width: 1, offsetX: 0 })
  }

  // 7. Zero-margin page
  {
    const manager = createHarness(methodSource, {
      columnOrigins: [0],
      zones: [{ pageNumber: 0, columnIndex: 0, bounds: { x: 424, y: 100, width: 200, height: 120 }, distances: { top: 0, bottom: 0, left: 0, right: 0 }, wrapMode: 'right' }],
    })
    assert.deepEqual(manager.computeAvailableWidth(120, 20, 624, 0, 0), { width: 424, offsetX: 0 })
  }
}

const minified = readFileSync(path.join(distDir, 'superdoc.min.js'), 'utf8')
assert.match(
  minified,
  /computeAvailableWidth\(l,c,u,d,f\)\{[\s\S]{0,400}let b=y;[\s\S]{0,200}const S=Math\.max\(0,A-b\),/,
  'superdoc.min.js must initialize leftBoundary to columnOrigin (y) and clamp availableWidth',
)

console.log('SuperDoc float computeAvailableWidth regression checks passed')
