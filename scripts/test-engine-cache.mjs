import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureViteCacheFresh } from './clear-vite-cache.mjs'
const refreshEngineCache = (root, force = false) => ensureViteCacheFresh({ root, force, silent: true })

const root = mkdtempSync(join(tmpdir(), 'wae-engine-cache-'))
try {
  mkdirSync(join(root, 'patches'))
  mkdirSync(join(root, 'src-tauri'))
  mkdirSync(join(root, 'node_modules', '@formulajs', 'formulajs', 'lib'), { recursive: true })
  const lock = join(root, 'package-lock.json')
  const patch = join(root, 'patches', 'engine.patch')
  const formulaText = join(root, 'node_modules', '@formulajs', 'formulajs', 'lib', 'text.js')
  const tauriConf = join(root, 'src-tauri', 'tauri.conf.json')
  const tsconfigWeb = join(root, 'tsconfig.web.json')
  const cache = join(root, 'node_modules', '.vite')
  const prime = () => mkdirSync(cache, { recursive: true })
  writeFileSync(lock, '{}')
  writeFileSync(patch, 'a')
  writeFileSync(formulaText, 'exports.TEXT = () => "v1"')
  writeFileSync(tauriConf, '{"app":{"security":{"csp":"default-src \'self\'"}}}')
  writeFileSync(tsconfigWeb, '{"compilerOptions":{}}')
  prime()
  assert.equal(refreshEngineCache(root), true)
  assert.equal(existsSync(cache), false)
  prime()
  assert.equal(refreshEngineCache(root), false)
  assert.equal(existsSync(cache), true)

  // Refreshing mtimeMs (as `npm ci` does in CI) without changing file contents
  // must preserve a restored node_modules/.vite cache.
  const future = new Date(Date.now() + 60_000)
  utimesSync(formulaText, future, future)
  utimesSync(tauriConf, future, future)
  assert.equal(refreshEngineCache(root), false)
  assert.equal(existsSync(cache), true)

  // Changing @formulajs/formulajs patched target content must invalidate.
  writeFileSync(formulaText, 'exports.TEXT = () => "v2"')
  assert.equal(refreshEngineCache(root), true)
  assert.equal(existsSync(cache), false)
  prime()

  // Changing tauri.conf.json (e.g. CSP) or tsconfig.web.json must invalidate.
  writeFileSync(tauriConf, '{"app":{"security":{"csp":"default-src \'none\'"}}}')
  assert.equal(refreshEngineCache(root), true)
  assert.equal(existsSync(cache), false)
  prime()
  writeFileSync(tsconfigWeb, '{"compilerOptions":{"strict":true}}')
  assert.equal(refreshEngineCache(root), true)
  assert.equal(existsSync(cache), false)
  prime()

  // Removing a previously tracked patched file must invalidate.
  rmSync(formulaText)
  assert.equal(refreshEngineCache(root), true)
  assert.equal(existsSync(cache), false)
  prime()

  writeFileSync(patch, 'b')
  assert.equal(refreshEngineCache(root), true)
  assert.equal(existsSync(cache), false)
  prime()
  writeFileSync(lock, '{"version":2}')
  assert.equal(refreshEngineCache(root), true)
  prime()
  assert.equal(refreshEngineCache(root, true), true)
  assert.equal(existsSync(cache), false)
} finally {
  rmSync(root, { recursive: true, force: true })
}
