import { createReadStream, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tauriConfPath = path.join(repoRoot, 'src-tauri', 'tauri.conf.json')
const tauriConf = JSON.parse(readFileSync(tauriConfPath, 'utf8'))
const csp = tauriConf?.app?.security?.csp

if (typeof csp !== 'string' || csp.trim().length === 0) {
  throw new Error(`Missing app.security.csp in ${tauriConfPath}`)
}

const MIME_TYPES = {
  '.avif': 'image/avif',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

function parseArgs(argv) {
  let host = '127.0.0.1'
  let port = Number(process.env.WAE_E2E_PORT ?? 24323)
  let root = process.env.WAE_PROD_RENDERER_DIR
    ? path.resolve(process.env.WAE_PROD_RENDERER_DIR)
    : path.join(repoRoot, 'out', 'renderer')

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--host' && i + 1 < argv.length) {
      host = argv[i + 1]
      i += 1
    } else if (arg === '--port' && i + 1 < argv.length) {
      port = Number(argv[i + 1])
      i += 1
    } else if (arg === '--root' && i + 1 < argv.length) {
      root = path.resolve(argv[i + 1])
      i += 1
    }
  }

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid port: ${port}`)
  }
  return { host, port, root }
}

const { host, port, root } = parseArgs(process.argv.slice(2))
const indexPath = path.join(root, 'index.html')
if (!statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
  throw new Error(`Production renderer entry not found: ${indexPath} (run npm run build:web first)`)
}

function sendStatus(res, statusCode, body) {
  res.writeHead(statusCode, {
    'Content-Security-Policy': csp,
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

const server = createServer((req, res) => {
  const method = req.method ?? 'GET'
  if (method !== 'GET' && method !== 'HEAD') {
    sendStatus(res, 405, 'Method Not Allowed')
    return
  }

  let pathname
  try {
    const parsed = new URL(req.url ?? '/', `http://${host}:${port}`)
    pathname = decodeURIComponent(parsed.pathname)
  } catch {
    sendStatus(res, 400, 'Bad Request')
    return
  }

  const relativeUrlPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const filePath = path.resolve(root, relativeUrlPath)
  const relativeToRoot = path.relative(root, filePath)
  if (relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
    sendStatus(res, 403, 'Forbidden')
    return
  }

  const stats = statSync(filePath, { throwIfNoEntry: false })
  if (!stats || !stats.isFile()) {
    sendStatus(res, 404, 'Not Found')
    return
  }

  const ext = path.extname(filePath).toLowerCase()
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'
  res.writeHead(200, {
    'Content-Security-Policy': csp,
    'Content-Type': contentType,
    'Content-Length': String(stats.size),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })

  if (method === 'HEAD') {
    res.end()
    return
  }

  const stream = createReadStream(filePath)
  stream.on('error', () => {
    if (!res.headersSent) {
      sendStatus(res, 500, 'Internal Server Error')
    } else {
      res.destroy()
    }
  })
  stream.pipe(res)
})

function shutdown() {
  server.close(() => {
    process.exit(0)
  })
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

server.listen(port, host, () => {
  console.log(`Serving production renderer from ${root} at http://${host}:${port}`)
})
