import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import type { OutputChunk } from 'rollup'
import react from '@vitejs/plugin-react'
import tauriConfig from './src-tauri/tauri.conf.json'

const monacoWorkersShimPath = resolve(__dirname, 'src/lightweight-office/utils/monaco-workers-shim.ts')
const monacoInternalWorkersSuffix = '/node_modules/monaco-editor/esm/vs/internal/common/workers.js'

const excludedMonacoModuleMarkers = [
  '/node_modules/monaco-editor/esm/vs/internal/common/workers.js',
  '/node_modules/monaco-editor/esm/vs/editor/browser/widget/diffeditor/diffeditor.contribution.js',
  '/node_modules/monaco-editor/esm/vs/editor/contrib/inlinecompletions/browser/inlinecompletions.contribution.js',
  '/node_modules/monaco-editor/esm/vs/editor/contrib/gpu/browser/gpuactions.js',
  '/node_modules/monaco-editor/esm/vs/editor/standalone/browser/quickaccess/standalonehelpquickaccess.js',
  '/node_modules/monaco-editor/esm/vs/editor/standalone/browser/quickaccess/standalonegotolinequickaccess.js',
  '/node_modules/monaco-editor/esm/vs/editor/standalone/browser/quickaccess/standalonegotosymbolquickaccess.js',
  '/node_modules/monaco-editor/esm/vs/editor/standalone/browser/quickaccess/standalonecommandsquickaccess.js',
] as const

function stripModuleQuery(id: string): string {
  const queryIndex = id.indexOf('?')
  return queryIndex >= 0 ? id.slice(0, queryIndex) : id
}

function monacoWorkersShimPlugin(): Plugin {
  return {
    name: 'office-agentic-monaco-workers-shim',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer) {
        return null
      }
      const cleanImporter = stripModuleQuery(importer).replaceAll('\\', '/')
      if (!cleanImporter.includes('/node_modules/monaco-editor/')) {
        return null
      }
      const cleanSource = stripModuleQuery(source)
      if (!cleanSource.startsWith('.')) {
        return null
      }
      const resolvedTarget = resolve(dirname(cleanImporter), cleanSource).replaceAll('\\', '/')
      if (resolvedTarget.endsWith(monacoInternalWorkersSuffix)) {
        return monacoWorkersShimPath
      }
      return null
    },
  }
}

const host = process.env.TAURI_DEV_HOST
const devServerUrl = new URL(tauriConfig.build.devUrl)
const overridePort = Number(process.env.OFFICE_AGENTIC_DEV_PORT)
const devServerPort =
  Number.isInteger(overridePort) && overridePort >= 1 && overridePort <= 65_535
    ? overridePort
    : Number(devServerUrl.port)
const devServerIdentityPath = '/__office_agentic_dev_server'

function normalizeProjectRoot(projectRoot: string): string {
  const normalized = projectRoot.replaceAll('\\', '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function devServerIdentityPlugin(): Plugin {
  const canonicalRoot = realpathSync.native(__dirname)
  const rootHash = createHash('sha256')
    .update(normalizeProjectRoot(canonicalRoot))
    .digest('hex')

  return {
    name: 'office-agentic-dev-server-identity',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(devServerIdentityPath, (request, response, next) => {
        if (request.method !== 'GET') {
          next()
          return
        }

        response.statusCode = 200
        response.setHeader('Content-Type', 'application/json; charset=utf-8')
        response.setHeader('Cache-Control', 'no-store')
        response.setHeader('X-Content-Type-Options', 'nosniff')
        response.end(JSON.stringify({ app: 'office-agentic', rootHash }))
      })
    },
  }
}

const engineModuleMarkers = [
  ['mupdf', '/node_modules/mupdf/'],
  ['xterm', '/node_modules/@xterm/'],
  ['superdoc', '/node_modules/superdoc/'],
  ['superdoc', '/node_modules/@superdoc-dev/'],
  ['fortune-sheet', '/node_modules/@fortune-sheet/'],
  ['pptx-renderer', '/node_modules/@aiden0z/pptx-renderer/'],
  ['pdfjs', '/node_modules/pdfjs-dist/'],
] as const

function chunkEngines(chunk: OutputChunk): string[] {
  const engines = new Set<string>()
  for (const moduleId of Object.keys(chunk.modules)) {
    const normalized = moduleId.replaceAll('\\', '/').toLowerCase()
    for (const [engine, marker] of engineModuleMarkers) {
      if (normalized.includes(marker)) engines.add(engine)
    }
  }
  return [...engines].sort()
}

function collectExcludedMonacoModules(chunks: readonly OutputChunk[]): string[] {
  const matched = new Set<string>()
  for (const chunk of chunks) {
    for (const moduleId of Object.keys(chunk.modules)) {
      const normalized = stripModuleQuery(moduleId).replaceAll('\\', '/').toLowerCase()
      for (const marker of excludedMonacoModuleMarkers) {
        if (normalized.endsWith(marker)) {
          matched.add(`${chunk.fileName}:${marker}`)
        }
      }
    }
  }
  return [...matched].sort()
}

function bundleContractPlugin(): Plugin {
  return {
    name: 'office-agentic-bundle-contract',
    apply: 'build',
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle)
        .filter((output): output is OutputChunk => output.type === 'chunk')
      const entry = chunks.find((chunk) => chunk.isEntry
        && chunk.facadeModuleId?.replaceAll('\\', '/').endsWith('/src/renderer/index.html'))
      if (!entry) return

      const chunkContract = Object.fromEntries(chunks.map((chunk) => [
        chunk.fileName,
        {
          isEntry: chunk.isEntry,
          isDynamicEntry: chunk.isDynamicEntry,
          imports: chunk.imports,
          dynamicImports: chunk.dynamicImports,
          engines: chunkEngines(chunk),
        },
      ]))
      const excludedMonacoModules = collectExcludedMonacoModules(chunks)
      this.emitFile({
        type: 'asset',
        fileName: '.vite/bundle-contract.json',
        source: `${JSON.stringify({
          schemaVersion: 1,
          entry: entry.fileName,
          chunks: chunkContract,
          excludedMonacoModules,
        }, null, 2)}\n`,
      })
    },
  }
}

export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  plugins: [monacoWorkersShimPlugin(), react(), devServerIdentityPlugin(), bundleContractPlugin()],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
      '@hocuspocus/provider': resolve(__dirname, 'src/lightweight-office/stubs/hocuspocus-provider-stub.ts'),
      yjs: resolve(__dirname, 'src/lightweight-office/stubs/yjs-stub.ts'),
      'monaco-editor/esm/vs/internal/common/workers.js': monacoWorkersShimPath,
      'monaco-editor/internal/common/workers.js': monacoWorkersShimPath,
      'monaco-editor/internal/common/workers': monacoWorkersShimPath,
    },
  },
  // Stamp-verified cache invalidation in scripts/clear-vite-cache.mjs automatically
  // clears node_modules/.vite whenever patches/ or patched engine chunks change,
  // so SuperDoc can be safely pre-bundled in dev instead of serving 70+ raw ESM chunks.
  // Keep only MuPDF excluded because it initializes WASM with top-level await.
  optimizeDeps: {
    exclude: ['mupdf'],
    include: [
      'react',
      'react-dom/client',
      'lucide-react',
      'zustand',
      '@tauri-apps/api/core',
      '@tauri-apps/api/event',
      '@fortune-sheet/react',
      'exceljs',
      'jszip',
      'superdoc',
      '@superdoc-dev/react',
    ],
    esbuildOptions: {
      target: 'esnext',
    },
  },
  worker: {
    format: 'es',
  },
  clearScreen: false,
  server: {
    host: host || devServerUrl.hostname,
    port: devServerPort,
    strictPort: true,
    warmup: {
      clientFiles: ['./main.tsx', '../App.tsx', '../index.css'],
    },
    hmr: host
      ? {
          protocol: 'ws',
          host,
          port: devServerPort + 1,
        }
      : undefined,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
  build: {
    // MuPDF.js 1.28.1 is ESM-only and initializes its WASM runtime with
    // top-level await. Tauri ships a modern system WebView, so preserve that
    // syntax instead of advertising the former Safari 13 browser target.
    target: 'esnext',
    outDir: resolve(__dirname, 'out/renderer'),
    emptyOutDir: true,
    manifest: true,
    sourcemap: false,
    rollupOptions: {
      input: resolve(__dirname, 'src/renderer/index.html'),
      output: {
        chunkFileNames(chunkInfo) {
          const isSuperdocMainChunk = chunkInfo.moduleIds.some((moduleId) => {
            const normalized = moduleId.replaceAll('\\', '/')
            return normalized.endsWith('/node_modules/superdoc/dist/superdoc.es.js')
          })
          if (isSuperdocMainChunk) {
            return 'assets/superdoc-[hash].js'
          }
          return 'assets/[name]-[hash].js'
        },
        manualChunks(id) {
          const normalized = id.replaceAll('\\', '/')
          if (!normalized.includes('/node_modules/')) return undefined
          if (
            normalized.includes('/node_modules/react/')
            || normalized.includes('/node_modules/react-dom/')
            || normalized.includes('/node_modules/scheduler/')
          ) {
            return 'vendor-react'
          }
          if (normalized.includes('/node_modules/@radix-ui/')) {
            return 'vendor-radix'
          }
          if (normalized.includes('/node_modules/lucide-react/')) {
            return 'vendor-lucide'
          }
          return undefined
        },
      },
    },
  },
})
