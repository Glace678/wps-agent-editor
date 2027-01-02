import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import type { OutputChunk } from 'rollup'
import react from '@vitejs/plugin-react'
import tauriConfig from './src-tauri/tauri.conf.json'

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

const lucideIconModulePattern = /\/node_modules\/lucide-react\/dist\/esm\/icons\/([^/]+)\.js$/

function chunkLucideIcons(chunk: OutputChunk): string[] {
  const icons = new Set<string>()
  for (const moduleId of Object.keys(chunk.modules)) {
    const normalized = moduleId.replaceAll('\\', '/')
    const match = lucideIconModulePattern.exec(normalized)
    if (match) {
      icons.add(match[1])
    }
  }
  return [...icons].sort()
}

function bundleContractPlugin(circularChunkWarnings: string[]): Plugin {
  return {
    name: 'office-agentic-bundle-contract',
    apply: 'build',
    buildStart() {
      circularChunkWarnings.length = 0
    },
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle)
        .filter((output): output is OutputChunk => output.type === 'chunk')
      const entry = chunks.find((chunk) => chunk.isEntry
        && chunk.facadeModuleId?.replaceAll('\\', '/').endsWith('/src/renderer/index.html'))
      if (!entry) {
        return
      }

      const chunkContract = Object.fromEntries(chunks.map((chunk) => [
        chunk.fileName,
        {
          isEntry: chunk.isEntry,
          isDynamicEntry: chunk.isDynamicEntry,
          imports: chunk.imports,
          dynamicImports: chunk.dynamicImports,
          engines: chunkEngines(chunk),
          lucideIcons: chunkLucideIcons(chunk),
        },
      ]))
      this.emitFile({
        type: 'asset',
        fileName: '.vite/bundle-contract.json',
        source: `${JSON.stringify({
          schemaVersion: 1,
          entry: entry.fileName,
          circularChunkWarnings: [...circularChunkWarnings],
          chunks: chunkContract,
        }, null, 2)}\n`,
      })
    },
  }
}

const circularChunkWarnings: string[] = []

export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  plugins: [react(), devServerIdentityPlugin(), bundleContractPlugin(circularChunkWarnings)],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
      '@hocuspocus/provider': resolve(__dirname, 'src/lightweight-office/stubs/hocuspocus-provider-stub.ts'),
      yjs: resolve(__dirname, 'src/lightweight-office/stubs/yjs-stub.ts'),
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
      onwarn(warning, defaultHandler) {
        if (warning.code === 'CIRCULAR_CHUNK') {
          circularChunkWarnings.push(warning.message)
        }
        defaultHandler(warning)
      },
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
          if (!normalized.includes('/node_modules/')) {
            return undefined
          }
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
          return undefined
        },
      },
    },
  },
})
