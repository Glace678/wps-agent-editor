import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_MAX_OLD_SPACE_SIZE_MB = 4096
const MAX_OLD_SPACE_SIZE_PATTERN = /(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s|$)/

export function resolveBuildNodeOptions(existingNodeOptions = '') {
  const trimmed = existingNodeOptions.trim()
  if (MAX_OLD_SPACE_SIZE_PATTERN.test(trimmed)) {
    return trimmed
  }
  const defaultFlag = `--max-old-space-size=${DEFAULT_MAX_OLD_SPACE_SIZE_MB}`
  if (!trimmed) {
    return defaultFlag
  }
  return `${trimmed} ${defaultFlag}`
}

function main() {
  const scriptDirectory = dirname(fileURLToPath(import.meta.url))
  const projectRoot = resolve(scriptDirectory, '..')
  const require = createRequire(import.meta.url)
  const vitePackage = require.resolve('vite/package.json')
  const viteExecutable = resolve(dirname(vitePackage), 'bin/vite.js')

  const env = {
    ...process.env,
    NODE_OPTIONS: resolveBuildNodeOptions(process.env.NODE_OPTIONS ?? ''),
  }

  const result = spawnSync(
    process.execPath,
    [viteExecutable, 'build', ...process.argv.slice(2)],
    {
      cwd: projectRoot,
      env,
      stdio: 'inherit',
      windowsHide: true,
    },
  )

  if (result.error) {
    console.error(`[build:web] Failed to start Vite: ${result.error.message}`)
    process.exit(1)
  }
  if (result.signal) {
    console.error(`[build:web] Vite exited after signal ${result.signal}.`)
    process.exit(1)
  }
  process.exit(result.status ?? 1)
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (entryPath === fileURLToPath(import.meta.url)) {
  main()
}
