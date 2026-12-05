// Vite already hashes the lockfile, but patch-package can change installed
// engine files without changing that lockfile. Invalidate on an actual input
// change, not on every dev-server start (or every browser-canary subprocess).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function refreshEngineCache(root, force = false) {
  const digest = createHash('sha256').update('wae-vite-engine-patches-v1\\0')
  digest.update(readFileSync(path.join(root, 'package-lock.json')))
  for (const name of readdirSync(path.join(root, 'patches')).filter((n) => n.endsWith('.patch')).sort()) {
    digest.update('\\0').update(name).update('\\0').update(readFileSync(path.join(root, 'patches', name)))
  }
  const key = digest.digest('hex')
  const marker = path.join(root, 'node_modules', '.cache', 'office-agentic', 'vite-engine-patches')
  let previous
  try {
    previous = readFileSync(marker, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (!force && previous === key) return false
  for (const name of ['.vite', '.vite-temp']) {
    const directory = path.join(root, 'node_modules', name)
    if (existsSync(directory)) rmSync(directory, { recursive: true, force: true })
  }
  mkdirSync(path.dirname(marker), { recursive: true })
  const temp = marker + '.' + process.pid
  writeFileSync(temp, key)
  renameSync(temp, marker)
  return true
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (refreshEngineCache(path.resolve(import.meta.dirname, '..'), process.argv.includes('--force'))) {
    console.log('cleared stale Vite engine dependency cache')
  }
}
