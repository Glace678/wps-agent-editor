// Module loader that replaces node:assert / node:assert/strict with counting
// wrappers. On process exit each structural script prints
// `STRUCTURAL_OK[<nonce>]: N assertions` (or `STRUCTURAL_OK: N assertions`
// when run standalone without a runner nonce); the runner fails any script
// whose authenticated count is 0 or missing, closing the "exit 0 without a
// single executed assertion" hole (wps_07 B5).
const VIRTUAL_ASSERT = 'structural-virtual:assert'
const VIRTUAL_ASSERT_STRICT = 'structural-virtual:assert/strict'

// Repo root relative to this loader (scripts/lib/ -> repo root). Injected into
// the virtual module so it doesn't depend on the caller's cwd.
const rootUrl = new URL('../../', import.meta.url)

let activeNonce = ''
let nonceLocked = false

export function setAssertionNonce(nonce) {
  if (nonceLocked) return
  nonceLocked = true
  activeNonce = typeof nonce === 'string' ? nonce : ''
}

export function initialize(data) {
  if (data && typeof data.nonce === 'string') {
    setAssertionNonce(data.nonce)
  }
}

export function formatAssertionMarker(count, nonce = activeNonce) {
  return nonce
    ? `STRUCTURAL_OK[${nonce}]: ${count} assertions`
    : `STRUCTURAL_OK: ${count} assertions`
}

export function resolve(specifier, context, nextResolve) {
  if (
    context.parentURL?.startsWith('structural-virtual:')
    || context.conditions?.includes('require')
  ) {
    return nextResolve(specifier, context)
  }
  if (specifier === 'node:assert' || specifier === 'assert') {
    return { url: VIRTUAL_ASSERT, shortCircuit: true }
  }
  if (specifier === 'node:assert/strict' || specifier === 'assert/strict') {
    return { url: VIRTUAL_ASSERT_STRICT, shortCircuit: true }
  }
  return nextResolve(specifier, context)
}

export function load(url, context, nextLoad) {
  if (url === VIRTUAL_ASSERT || url === VIRTUAL_ASSERT_STRICT) {
    return { format: 'module', shortCircuit: true, source: buildSource(url) }
  }
  return nextLoad(url, context)
}

function buildSource(url) {
  const strict = url === VIRTUAL_ASSERT_STRICT
  const markerPrefix = activeNonce
    ? `STRUCTURAL_OK[${activeNonce}]: `
    : 'STRUCTURAL_OK: '
  // require() bypasses ESM loader hooks, so the builtin is reachable without
  // re-entering this loader. Base createRequire on the repo root package.json
  // (anchored to this loader's location, not the caller's cwd).
  return `
import { createRequire } from 'node:module'
const require = createRequire(${JSON.stringify(new URL('package.json', rootUrl).href)})
const realDefault = require(${strict ? "'node:assert/strict'" : "'node:assert'"})
const realStrict = require('node:assert/strict')
const markerPrefix = ${JSON.stringify(markerPrefix)}

let assertionCount = 0
function wrapMethod(fn) {
  return function wrappedMethod(...args) {
    assertionCount += 1
    return Reflect.apply(fn, this, args)
  }
}
function wrapAssert(real) {
  function wrapped(value, message) {
    assertionCount += 1
    return real(value, message)
  }
  for (const key of Reflect.ownKeys(real)) {
    if (key === 'length' || key === 'name' || key === 'prototype') continue
    const descriptor = Reflect.getOwnPropertyDescriptor(real, key)
    if (descriptor && typeof descriptor.value === 'function') {
      Reflect.defineProperty(wrapped, key, { ...descriptor, value: wrapMethod(descriptor.value) })
    } else if (descriptor) {
      Reflect.defineProperty(wrapped, key, descriptor)
    }
  }
  return wrapped
}

const count = wrapAssert(realDefault)
const countStrict = wrapAssert(realStrict)
// node:assert exposes the strict API at assert.strict.
count.strict = countStrict
count.ok = count
countStrict.strict = countStrict
countStrict.ok = countStrict

process.on('exit', () => {
  if (assertionCount > 0) {
    console.log(markerPrefix + assertionCount + ' assertions')
  }
})

${strict ? 'export default countStrict' : 'export default count'}
`
}
