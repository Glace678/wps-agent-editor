// Registers the structural-test assertion counter loader. Invoked through
// `node --import` by scripts/run-structural-tests.mjs (wps_07 B5).
import * as nodeModule from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { load as syncLoad, resolve as syncResolve } from './structural-assert-loader.mjs'

const { createRequire, register, registerHooks: maybeRegisterHooks } = nodeModule

if (typeof maybeRegisterHooks === 'function') {
  maybeRegisterHooks({ resolve: syncResolve, load: syncLoad })
} else {
  register(new URL('./structural-assert-loader.mjs', import.meta.url))
}

// tsx loads .ts files as CommonJS when the nearest package.json has no
// `"type": "module"`. CJS `require('node:assert/strict')` bypasses ESM loader
// hooks entirely, so the ESM wrapper above never sees those assertions.
// Install a CJS-side patch that wraps Module._load for assert specifiers so
// .ts structural tests are counted the same way .mjs tests are.
// Anchor createRequire to the repo root (this file lives in scripts/lib/).
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const require = createRequire(pathToFileURL(path.join(root, 'package.json')).href)
const Module = require('node:module')

const origLoad = Module._load
const realAssert = origLoad.call(Module, 'node:assert', null, false)
const realStrict = origLoad.call(Module, 'node:assert/strict', null, false)

const ASSERT_STATE_SYMBOL = Symbol.for('wae.structuralAssertState')

export function getStructuralAssertState() {
  let state = globalThis[ASSERT_STATE_SYMBOL]
  if (!state) {
    state = { count: 0, pooled: false, exitHookRegistered: false }
    Object.defineProperty(globalThis, ASSERT_STATE_SYMBOL, {
      value: state,
      configurable: true,
      writable: false,
      enumerable: false,
    })
  }
  return state
}

const assertState = getStructuralAssertState()
assertState.realAssert = realAssert
assertState.realStrict = realStrict

function wrapAssertionCall(fn) {
  return function wrapped(...args) {
    assertState.count += 1
    return fn.apply(this, args)
  }
}

function wrapNamespace(real) {
  const wrapped = function assertFn(value, message) {
    assertState.count += 1
    return real(value, message)
  }
  for (const key of Object.keys(real)) {
    const value = real[key]
    if (typeof value === 'function') {
      wrapped[key] = wrapAssertionCall(value)
    }
  }
  return wrapped
}

const wrappedDefault = wrapNamespace(realAssert)
const wrappedStrict = wrapNamespace(realStrict)
// node:assert's default export exposes a `.strict` view; mirror it.
wrappedDefault.strict = wrappedStrict
wrappedStrict.strict = wrappedStrict

Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'node:assert' || request === 'assert' || request === 'assert/') {
    return wrappedDefault
  }
  if (request === 'node:assert/strict' || request === 'assert/strict') {
    return wrappedStrict
  }
  return origLoad.call(this, request, parent, isMain)
}

if (!assertState.exitHookRegistered) {
  assertState.exitHookRegistered = true
  process.on('exit', () => {
    if (!assertState.pooled && assertState.count > 0) {
      console.log(`STRUCTURAL_OK: ${assertState.count} assertions`)
    }
  })
}
