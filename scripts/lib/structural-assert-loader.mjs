// Module loader that replaces node:assert / node:assert/strict with counting
// wrappers. On process exit each structural script prints
// `STRUCTURAL_OK: N assertions`; the runner fails any script whose N is 0 or
// missing, closing the "exit 0 without a single executed assertion" hole
// (wps_07 B5).
const VIRTUAL_ASSERT = 'structural-virtual:assert'
const VIRTUAL_ASSERT_STRICT = 'structural-virtual:assert/strict'

// Repo root relative to this loader (scripts/lib/ -> repo root). Injected into
// the virtual module so it doesn't depend on the caller's cwd.
const rootUrl = new URL('../../', import.meta.url)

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
  // require() bypasses ESM loader hooks, so the builtin is reachable without
  // re-entering this loader. Base createRequire on the repo root package.json
  // (anchored to this loader's location, not the caller's cwd).
  return `
import { createRequire } from 'node:module'
const require = createRequire(${JSON.stringify(new URL('package.json', rootUrl).href)})
const STATE_SYM = Symbol.for('wae.structuralAssertState')
let assertState = globalThis[STATE_SYM]
if (!assertState) {
  assertState = { count: 0, pooled: false, exitHookRegistered: false }
  Object.defineProperty(globalThis, STATE_SYM, {
    value: assertState,
    configurable: true,
    writable: false,
    enumerable: false,
  })
}
const realDefault = ${strict ? "assertState.realStrict ?? require('node:assert/strict')" : "assertState.realAssert ?? require('node:assert')"}
const realStrict = assertState.realStrict ?? require('node:assert/strict')
function wrapMethod(fn) {
  return function wrappedMethod(...args) {
    assertState.count += 1
    return Reflect.apply(fn, this, args)
  }
}
function wrapAssert(real) {
  function wrapped(value, message) {
    assertState.count += 1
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

if (!assertState.exitHookRegistered) {
  assertState.exitHookRegistered = true
  process.on('exit', () => {
    if (!assertState.pooled && assertState.count > 0) {
      console.log('STRUCTURAL_OK: ' + assertState.count + ' assertions')
    }
  })
}

${strict ? 'export default countStrict' : 'export default count'}
`
}
