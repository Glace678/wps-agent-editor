import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, stat } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { join, relative, resolve } from 'node:path'

function argument(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await walk(path))
    else files.push(path)
  }
  return files
}

const root = resolve(import.meta.dirname, '../..')
const renderer = resolve(root, 'out/renderer')
const hardRawLimit = 60 * 1024 * 1024
const hardGzipLimit = 15 * 1024 * 1024
const hardMonacoWorkerRawLimit = Math.round(10.5 * 1024 * 1024)
const hardMonacoWorkerGzipLimit = Math.round(2.5 * 1024 * 1024)
const configuredRawLimit = Number(process.env.MAX_RENDERER_BYTES)
const configuredGzipLimit = Number(process.env.MAX_RENDERER_GZIP_BYTES)
const configuredMonacoWorkerRawLimit = Number(process.env.MAX_MONACO_WORKERS_BYTES)
const configuredMonacoWorkerGzipLimit = Number(process.env.MAX_MONACO_WORKERS_GZIP_BYTES)
// Local checks may be stricter, but environment overrides must not weaken the
// release acceptance budgets or disable them with a non-numeric value.
const rawLimit = Number.isFinite(configuredRawLimit) && configuredRawLimit > 0
  ? Math.min(configuredRawLimit, hardRawLimit)
  : hardRawLimit
const gzipLimit = Number.isFinite(configuredGzipLimit) && configuredGzipLimit > 0
  ? Math.min(configuredGzipLimit, hardGzipLimit)
  : hardGzipLimit
const monacoWorkerRawLimit = Number.isFinite(configuredMonacoWorkerRawLimit) && configuredMonacoWorkerRawLimit > 0
  ? Math.min(configuredMonacoWorkerRawLimit, hardMonacoWorkerRawLimit)
  : hardMonacoWorkerRawLimit
const monacoWorkerGzipLimit = Number.isFinite(configuredMonacoWorkerGzipLimit) && configuredMonacoWorkerGzipLimit > 0
  ? Math.min(configuredMonacoWorkerGzipLimit, hardMonacoWorkerGzipLimit)
  : hardMonacoWorkerGzipLimit
const monacoWorkerSpecs = [
  { key: 'ts.worker', pattern: /^assets\/ts\.worker-[^/]+\.js$/ },
  { key: 'css.worker', pattern: /^assets\/css\.worker-[^/]+\.js$/ },
  { key: 'html.worker', pattern: /^assets\/html\.worker-[^/]+\.js$/ },
  { key: 'json.worker', pattern: /^assets\/json\.worker-[^/]+\.js$/ },
  { key: 'editor.worker', pattern: /^assets\/editor\.worker-[^/]+\.js$/ },
]
const forbiddenPath = /(^|[\\/])(?:electron|chromium|node_modules|onlyoffice|documentserver|document-server|app\.asar|node(?:\.exe)?|libnode(?:\.so|\.dylib|\.dll)|[^\\/]+\.dSYM)(?=[\\/]|$|[-_.])|(^|[\\/])(?:icudtl\.dat|v8_context_snapshot\.bin|snapshot_blob\.bin|resources\.pak|chrome_[^\\/]*\.pak)$|\.(?:map|pdb|ilk|debug)$/i
const trailingSourceMapDirective = /(?:\/\/[#@]\s*sourceMappingURL\s*=\s*[^\r\n]*|\/\*[#@]\s*sourceMappingURL\s*=\s*[\s\S]*?\*\/)\s*$/

const files = await walk(renderer)
for (const path of files) {
  if ((await lstat(path)).isSymbolicLink()) {
    throw new Error(`Symbolic links are not allowed in renderer artifacts: ${relative(renderer, path).replaceAll('\\', '/')}`)
  }
}
let rawBytes = 0
let gzipBytes = 0
const monacoWorkers = new Map()
const digests = []
for (const path of files) {
  const name = relative(renderer, path).replaceAll('\\', '/')
  if (forbiddenPath.test(name)) throw new Error(`Forbidden renderer artifact: ${name}`)
  const data = await readFile(path)
  const fileRawBytes = data.byteLength
  const fileGzipBytes = gzipSync(data, { level: 9 }).byteLength
  rawBytes += fileRawBytes
  gzipBytes += fileGzipBytes
  for (const spec of monacoWorkerSpecs) {
    if (spec.pattern.test(name)) {
      if (monacoWorkers.has(spec.key)) {
        const existing = monacoWorkers.get(spec.key)
        throw new Error(`Duplicate Monaco worker artifact for ${spec.key}: ${existing.name} and ${name}`)
      }
      monacoWorkers.set(spec.key, { name, rawBytes: fileRawBytes, gzipBytes: fileGzipBytes })
    }
  }
  if (/\.(?:css|js|mjs|cjs)$/i.test(name) && trailingSourceMapDirective.test(data.toString('utf8'))) {
    throw new Error(`Source map directive found in renderer artifact: ${name}`)
  }
  digests.push(`${createHash('sha256').update(data).digest('hex')}  ${name}`)
}

const missingMonacoWorkers = monacoWorkerSpecs
  .filter((spec) => !monacoWorkers.has(spec.key))
  .map((spec) => spec.key)
if (missingMonacoWorkers.length > 0) {
  throw new Error(`Missing required Monaco worker artifact(s): ${missingMonacoWorkers.join(', ')}`)
}

let monacoWorkerRawBytes = 0
let monacoWorkerGzipBytes = 0
for (const spec of monacoWorkerSpecs) {
  const entry = monacoWorkers.get(spec.key)
  monacoWorkerRawBytes += entry.rawBytes
  monacoWorkerGzipBytes += entry.gzipBytes
  console.log(`Monaco worker ${spec.key} (${entry.name}): raw=${entry.rawBytes} gzip=${entry.gzipBytes}`)
}
console.log(
  `Monaco workers total raw=${monacoWorkerRawBytes} (limit=${monacoWorkerRawLimit}) `
  + `gzip=${monacoWorkerGzipBytes} (limit=${monacoWorkerGzipLimit})`,
)

if (monacoWorkerRawBytes > monacoWorkerRawLimit) {
  throw new Error(`Monaco workers raw sum is ${monacoWorkerRawBytes} bytes; limit is ${monacoWorkerRawLimit}`)
}
if (monacoWorkerGzipBytes > monacoWorkerGzipLimit) {
  throw new Error(`Monaco workers gzip sum is ${monacoWorkerGzipBytes} bytes; limit is ${monacoWorkerGzipLimit}`)
}

if (rawBytes > rawLimit) throw new Error(`Renderer is ${rawBytes} bytes; limit is ${rawLimit}`)
if (gzipBytes > gzipLimit) throw new Error(`Renderer gzip sum is ${gzipBytes} bytes; limit is ${gzipLimit}`)

// Defense in depth: when the release public key is present in the environment
// (tag builds), it must be the same key as the repository copy. The preflight
// job runs the dedicated check; this keeps the guard beside the bundle inputs.
if (process.env.TAURI_UPDATER_PUBLIC_KEY?.trim()) {
  const { assertUpdaterKeyConsistency } = await import('./check-updater-key-consistency.mjs')
  await assertUpdaterKeyConsistency(process.env.TAURI_UPDATER_PUBLIC_KEY)
}

const tauriConfig = JSON.parse(await readFile(resolve(root, 'src-tauri/tauri.conf.json'), 'utf8'))
const externalBin = tauriConfig.bundle?.externalBin
if (JSON.stringify(externalBin) !== JSON.stringify(['binaries/esbuild'])) {
  throw new Error('Tauri externalBin must contain only the versioned esbuild sidecar')
}
if (tauriConfig.bundle?.resources && Object.keys(tauriConfig.bundle.resources).length > 0) {
  throw new Error('Tauri bundle resources must remain empty; document runtimes are system dependencies')
}
const updater = tauriConfig.plugins?.updater
if (!updater || !Array.isArray(updater.endpoints) || updater.endpoints.length !== 0) {
  throw new Error('Base updater configuration must remain offline; release config supplies the HTTPS endpoint')
}
let updaterPublicText = ''
try {
  updaterPublicText = Buffer.from(updater.pubkey, 'base64').toString('utf8')
} catch {
  throw new Error('Base updater configuration must contain a valid test public key')
}
if (!/^untrusted comment: minisign public key [0-9A-F]+\r?\nRWQ[^\r\n]+\r?\n?$/i.test(updaterPublicText)) {
  throw new Error('Base updater public key is malformed; the application would fail during updater initialization')
}

const target = argument('--target') || process.env.WAE_BUILD_TARGET
if (target) {
  const extension = target.includes('windows') ? '.exe' : ''
  const sidecar = resolve(root, 'src-tauri/binaries', `esbuild-${target}${extension}`)
  const sidecarMetadata = await lstat(sidecar)
  if (sidecarMetadata.isSymbolicLink() || !sidecarMetadata.isFile()) {
    throw new Error(`Esbuild sidecar must be a regular file for ${target}`)
  }
  const sidecarSize = sidecarMetadata.size
  if (sidecarSize <= 0 || sidecarSize > 20 * 1024 * 1024) {
    throw new Error(`Unexpected esbuild sidecar size for ${target}: ${sidecarSize} bytes`)
  }
}

console.log(`Renderer raw=${rawBytes} gzip-sum=${gzipBytes} files=${files.length}`)
console.log(`Renderer digest entries=${digests.length}${target ? ` sidecar=${target}` : ''}`)
