// Stamp-verified Vite dependency cache invalidator.
// Only clears node_modules/.vite when engine patches, patched node_modules
// artifacts, or vite.config.ts actually changed (or when --force is passed),
// preventing cold esbuild re-optimization on every `npm run dev` while still
// guaranteeing patched engines never serve stale pre-bundled code.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function computeEnginePatchStamp(root) {
  const hash = createHash('sha256')
  const lock = path.join(root, 'package-lock.json')
  if (existsSync(lock)) hash.update(readFileSync(lock))
  const patchesDir = path.join(root, 'patches')
  if (existsSync(patchesDir)) {
    const files = readdirSync(patchesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.patch'))
      .map((entry) => entry.name).sort()
    for (const name of files) {
      hash.update('patch:' + name + ':')
      hash.update(readFileSync(path.join(patchesDir, name)))
    }
  }
  const trackedPaths = [
    path.join(root, 'vite.config.ts'),
    path.join(root, 'tsconfig.web.json'),
    path.join(root, 'src-tauri', 'tauri.conf.json'),
    path.join(root, 'node_modules', '@formulajs', 'formulajs', 'lib', 'lookup-reference.js'),
    path.join(root, 'node_modules', '@formulajs', 'formulajs', 'lib', 'math-trig.js'),
    path.join(root, 'node_modules', '@formulajs', 'formulajs', 'lib', 'statistical.js'),
    path.join(root, 'node_modules', '@formulajs', 'formulajs', 'lib', 'text.js'),
    path.join(root, 'node_modules', '@formulajs', 'formulajs', 'lib', 'utils', 'common.js'),
    path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', 'index.esm.js'),
    path.join(root, 'node_modules', '@fortune-sheet', 'formula-parser', 'es', 'error.js'),
    path.join(root, 'node_modules', '@fortune-sheet', 'formula-parser', 'es', 'parser.js'),
    path.join(root, 'node_modules', '@fortune-sheet', 'formula-parser', 'es', 'grammar-parser', 'grammar-parser.js'),
    path.join(root, 'node_modules', '@fortune-sheet', 'formula-parser', 'es', 'helper', 'cell.js'),
    path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist', 'index.esm.js'),
    path.join(root, 'node_modules', '@aiden0z', 'pptx-renderer', 'dist', 'aiden0z-pptx-renderer.es.js'),
  ]
  const superdocChunks = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')
  if (existsSync(superdocChunks)) {
    for (const name of readdirSync(superdocChunks).sort()) {
      if (/^(?:src|SuperConverter|DocxZipper|create-theme|jszip|superdoc-markdown-loader|superdoc-markdown-runtime)-?.*\.es\.js$/.test(name)) {
        trackedPaths.push(path.join(superdocChunks, name))
      }
    }
  }
  for (const file of trackedPaths) {
    const key = path.relative(root, file).replaceAll('\\', '/')
    try {
      const digest = createHash('sha256').update(readFileSync(file)).digest('hex')
      hash.update(`${key}:${digest}\n`)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        hash.update(`${key}:missing\n`)
      } else {
        throw error
      }
    }
  }
  return hash.digest('hex')
}

export function ensureViteCacheFresh({ root = projectRoot, force = false, silent = false } = {}) {
  const stamp = computeEnginePatchStamp(root)
  const stampPath = path.join(root, 'node_modules', '.office-agentic-vite-stamp')
  const existingStamp = existsSync(stampPath) ? readFileSync(stampPath, 'utf8').trim() : ''
  const cacheDirs = [
    path.join(root, 'node_modules', '.vite'),
    path.join(root, 'node_modules', '.vite-temp'),
  ]
  const hasCache = cacheDirs.some((dir) => existsSync(dir))
  if (!force && existingStamp === stamp) {
    return false
  }
  let cleared = false
  if (hasCache) {
    for (const cacheDir of cacheDirs) {
      if (existsSync(cacheDir)) {
        rmSync(cacheDir, { recursive: true, force: true })
        cleared = true
        if (!silent) console.log(`cleared stale Vite dependency cache: ${path.relative(root, cacheDir)}`)
      }
    }
  }
  if (existsSync(path.dirname(stampPath))) {
    const temporary = stampPath + '.' + process.pid
    try {
      writeFileSync(temporary, stamp + '\n', 'utf8')
      renameSync(temporary, stampPath)
    } catch (error) {
      if (error.code !== 'EACCES' && error.code !== 'EPERM' && error.code !== 'EROFS') throw error
      console.warn('Could not persist the Vite dependency cache stamp:', error.message)
    } finally {
      if (existsSync(temporary)) rmSync(temporary)
    }
  }
  return cleared
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const force = process.argv.includes('--force')
  ensureViteCacheFresh({ force })
}
