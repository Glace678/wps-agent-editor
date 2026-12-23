import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureViteCacheFresh } from './clear-vite-cache.mjs'
const refreshEngineCache = (root, force = false) => ensureViteCacheFresh({ root, force, silent: true })

const root = mkdtempSync(join(tmpdir(), 'wae-engine-cache-'))
try {
  mkdirSync(join(root, 'patches'))
  const lock = join(root, 'package-lock.json')
  const patch = join(root, 'patches', 'engine.patch')
  const cache = join(root, 'node_modules', '.vite')
  const prime = () => mkdirSync(cache, { recursive: true })
  writeFileSync(lock, '{}')
  writeFileSync(patch, 'a')
  prime()
  assert.equal(refreshEngineCache(root), true)
  assert.equal(existsSync(cache), false)
  prime()
  assert.equal(refreshEngineCache(root), false)
  assert.equal(existsSync(cache), true)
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
