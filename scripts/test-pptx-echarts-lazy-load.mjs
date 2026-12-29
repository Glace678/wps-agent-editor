import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = path.join(root, 'node_modules', '@aiden0z', 'pptx-renderer', 'dist')
const require = createRequire(import.meta.url)

// 1. Verify no top-level static ECharts imports remain in ESM or CJS bundles.
const esmSource = readFileSync(path.join(distDir, 'aiden0z-pptx-renderer.es.js'), 'utf8')
assert.equal(
  /from\s+["']echarts\//.test(esmSource),
  false,
  'aiden0z-pptx-renderer.es.js must not statically import echarts/*',
)
assert.equal(
  esmSource.includes('import { loadEchartsRuntime } from "./echarts-loader.es.js";'),
  true,
  'aiden0z-pptx-renderer.es.js must import loadEchartsRuntime from ./echarts-loader.es.js',
)

const cjsSource = readFileSync(path.join(distDir, 'aiden0z-pptx-renderer.cjs'), 'utf8')
assert.equal(
  cjsSource.slice(0, 400).includes('require("echarts/'),
  false,
  'aiden0z-pptx-renderer.cjs must not eagerly require echarts/* at module top level',
)

// 2. Verify standalone runtime registers all 7 charts, 7 components, LabelLayout, and CanvasRenderer.
const runtimeSource = readFileSync(path.join(distDir, 'echarts-runtime.es.js'), 'utf8')
const expectedRegistrations = [
  'BarChart',
  'CandlestickChart',
  'CustomChart',
  'LineChart',
  'PieChart',
  'RadarChart',
  'ScatterChart',
  'AxisPointerComponent',
  'GraphicComponent',
  'GridComponent',
  'LegendComponent',
  'RadarComponent',
  'TitleComponent',
  'TooltipComponent',
  'LabelLayout',
  'CanvasRenderer',
]
for (const symbol of expectedRegistrations) {
  assert.equal(
    runtimeSource.includes(symbol),
    true,
    `echarts-runtime.es.js must register ${symbol}`,
  )
}

// 3. Verify loader idempotency: concurrent and repeated calls invoke importer once.
const { createEchartsRuntimeLoader, loadEchartsRuntime } = await import(
  pathToFileURL(path.join(distDir, 'echarts-loader.es.js')).href
)

let resolveFirstLoad = null
let callCount = 0
const fakeRuntime = { init() { return { setOption() {}, resize() {}, dispose() {}, isDisposed() { return false } } } }

const idempotentLoader = createEchartsRuntimeLoader(() => {
  callCount += 1
  return new Promise((resolve) => {
    resolveFirstLoad = () => resolve({ getEchartsRuntime: () => fakeRuntime })
  })
})

const p1 = idempotentLoader()
const p2 = idempotentLoader()
assert.equal(p1, p2, 'concurrent loader calls must share the same in-flight promise')
await Promise.resolve()
assert.equal(callCount, 1, 'concurrent loader calls must invoke importer exactly once')

resolveFirstLoad()
const [r1, r2] = await Promise.all([p1, p2])
assert.equal(r1, fakeRuntime)
assert.equal(r2, fakeRuntime)

const r3 = await idempotentLoader()
assert.equal(r3, fakeRuntime)
assert.equal(callCount, 1, 'cached loader calls must not re-invoke importer')

// 4. Verify error propagation and cache reset on rejection, followed by successful retry.
let flakyAttempts = 0
const expectedBoom = new Error('Simulated dynamic chunk load failure')
const flakyLoader = createEchartsRuntimeLoader(async () => {
  flakyAttempts += 1
  if (flakyAttempts === 1) {
    throw expectedBoom
  }
  return { getEchartsRuntime: () => fakeRuntime }
})

await assert.rejects(
  () => flakyLoader(),
  (error) => error === expectedBoom,
  'loader must propagate dynamic import errors without swallowing them',
)
assert.equal(flakyAttempts, 1)

const recovered = await flakyLoader()
assert.equal(recovered, fakeRuntime, 'loader must clear failed promise so a subsequent retry can succeed')
assert.equal(flakyAttempts, 2)

// 5. Verify invalid module shape throws a clear error and clears cache.
let invalidAttempts = 0
const invalidLoader = createEchartsRuntimeLoader(async () => {
  invalidAttempts += 1
  return {}
})
await assert.rejects(
  () => invalidLoader(),
  /missing getEchartsRuntime/,
  'loader must reject with explicit error when runtime module lacks getEchartsRuntime()',
)
assert.equal(invalidAttempts, 1)

// 6. Verify real loadEchartsRuntime() loads and caches the real ECharts runtime.
const [realA, realB] = await Promise.all([loadEchartsRuntime(), loadEchartsRuntime()])
assert.equal(realA, realB, 'real loadEchartsRuntime() must return the same cached echarts instance')
assert.equal(typeof realA.init, 'function', 'loaded echarts runtime must expose init()')
assert.equal(typeof realA.use, 'function', 'loaded echarts runtime must expose use()')

// 7. Verify CJS entry loads cleanly without eagerly requiring echarts.
const cjsMod = require(path.join(distDir, 'aiden0z-pptx-renderer.cjs'))
assert.equal(typeof cjsMod.PptxViewer, 'function', 'CJS PptxViewer export must remain intact')

console.log('pptx-renderer ECharts lazy-load regression tests passed')
