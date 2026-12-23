import { createHash } from 'node:crypto'
import { get as httpGet } from 'node:http'
import { createConnection, createServer } from 'node:net'

export const IDENTITY_PATH = '/__office_agentic_dev_server'
export const IDENTITY_APP = 'office-agentic'
export const PROBE_TIMEOUT_MS = 1_500
export const STARTUP_GRACE_MS = 3_000
export const STARTUP_RETRY_MS = 200

export function normalizeProjectRoot(value) {
  const normalized = value.replaceAll('\\', '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function computeRootHash(projectRoot) {
  return createHash('sha256')
    .update(normalizeProjectRoot(projectRoot))
    .digest('hex')
}

export function formatUrlHost(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

export function toProbeHost(host) {
  return ['0.0.0.0', '::', '[::]'].includes(host) ? '127.0.0.1' : host
}

export function parsePort(value) {
  if (value === undefined || value === null || value === '') return null
  const port = Number(value)
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : null
}

export function rewriteDevCspPorts(devCsp, fromPort, toPort) {
  if (typeof devCsp !== 'string' || fromPort === toPort) return devCsp
  const fromHmrPort = fromPort + 1
  const toHmrPort = toPort + 1
  const pattern = new RegExp(
    `(https?|wss?):\\/\\/([^\\s;/'"]+):(${fromPort}|${fromHmrPort})(?=[\\s;/'"]|$)`,
    'g',
  )
  return devCsp.replace(pattern, (_match, scheme, host, matchedPort) => {
    const nextPort = Number(matchedPort) === fromHmrPort ? toHmrPort : toPort
    return `${scheme}://${host}:${nextPort}`
  })
}

export function isExpectedServer(identity, expectedRootHash) {
  return identity?.app === IDENTITY_APP && identity?.rootHash === expectedRootHash
}

export function readIdentity(host, port) {
  return new Promise((resolveIdentity) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolveIdentity(value)
    }

    const request = httpGet(
      {
        host,
        port,
        path: IDENTITY_PATH,
        headers: { 'cache-control': 'no-store' },
        timeout: PROBE_TIMEOUT_MS,
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume()
          finish(null)
          return
        }
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => { body += chunk })
        response.once('end', () => {
          try {
            finish(JSON.parse(body))
          } catch {
            finish(null)
          }
        })
        response.once('error', () => finish(null))
      },
    )

    request.once('timeout', () => {
      request.destroy()
      finish(null)
    })
    request.once('error', () => finish(null))
  })
}

function delay(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds))
}

export function canConnect(host, port) {
  return new Promise((resolveConnection) => {
    const socket = createConnection({ host, port })
    let settled = false

    const finish = (isOpen) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolveConnection(isOpen)
    }

    socket.setTimeout(PROBE_TIMEOUT_MS)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

export function probeBind(host, port) {
  return new Promise((resolveProbe) => {
    const server = createServer()
    server.unref()
    let settled = false

    const finish = (result) => {
      if (settled) return
      settled = true
      resolveProbe(result)
    }

    server.once('error', (error) => {
      finish({
        ok: false,
        port,
        code: error?.code ?? 'UNKNOWN',
        message: error?.message ?? String(error),
      })
    })

    server.listen({ host, port }, () => {
      const address = server.address()
      const boundPort = typeof address === 'object' && address ? address.port : port
      server.close(() => finish({ ok: true, port: boundPort, code: null, message: null }))
    })
  })
}

export async function inspectPort({
  host,
  probeHost = toProbeHost(host),
  port,
  expectedRootHash,
  graceMs = STARTUP_GRACE_MS,
}) {
  if (expectedRootHash && isExpectedServer(await readIdentity(probeHost, port), expectedRootHash)) {
    return { status: 'same-project', code: null, message: null }
  }

  const bind = await probeBind(host, port)
  if (bind.ok) {
    if (!(await canConnect(probeHost, port))) {
      return { status: 'free', code: null, message: null }
    }
  } else if (bind.code === 'EACCES') {
    return { status: 'blocked', code: bind.code, message: bind.message }
  } else if (bind.code !== 'EADDRINUSE') {
    return { status: 'error', code: bind.code, message: bind.message }
  }

  if (expectedRootHash && graceMs > 0) {
    const deadline = Date.now() + graceMs
    while (Date.now() < deadline) {
      await delay(STARTUP_RETRY_MS)
      if (isExpectedServer(await readIdentity(probeHost, port), expectedRootHash)) {
        return { status: 'same-project', code: null, message: null }
      }
    }
  }

  return { status: 'occupied', code: bind.code ?? 'EADDRINUSE', message: bind.message }
}

async function isBindableAndFree(host, probeHost, port) {
  if (port < 1 || port > 65_535) return false
  const bind = await probeBind(host, port)
  if (!bind.ok) return false
  return !(await canConnect(probeHost, port))
}

export async function selectDevPort({
  host,
  preferredPort,
  expectedRootHash,
  requireHmrPort = false,
  maxAttempts = 200,
  graceMs = STARTUP_GRACE_MS,
}) {
  const probeHost = toProbeHost(host)
  const initial = await inspectPort({ host, probeHost, port: preferredPort, expectedRootHash, graceMs })

  if (initial.status === 'same-project') {
    return { port: preferredPort, status: 'same-project', fellBack: false, reason: null }
  }
  if (initial.status === 'error') {
    throw new Error(`Unable to bind dev server on ${host}:${preferredPort} (${initial.code}: ${initial.message})`)
  }

  let reason = initial.status === 'free'
    ? null
    : `${initial.code || initial.status} (${initial.status})`

  if (initial.status === 'free') {
    if (!requireHmrPort || (await isBindableAndFree(host, probeHost, preferredPort + 1))) {
      return { port: preferredPort, status: 'free', fellBack: false, reason: null }
    }
    reason = `HMR port ${preferredPort + 1} unavailable`
  }

  const upperBound = Math.min(requireHmrPort ? 65_534 : 65_535, preferredPort + maxAttempts)
  for (let candidate = preferredPort + 1; candidate <= upperBound; candidate += 1) {
    if (!(await isBindableAndFree(host, probeHost, candidate))) continue
    if (requireHmrPort && !(await isBindableAndFree(host, probeHost, candidate + 1))) continue
    return { port: candidate, status: 'free', fellBack: true, reason }
  }

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const ephemeral = await probeBind(host, 0)
    if (!ephemeral.ok || !ephemeral.port) continue
    if (requireHmrPort && !(await isBindableAndFree(host, probeHost, ephemeral.port + 1))) continue
    return { port: ephemeral.port, status: 'free', fellBack: true, reason }
  }

  throw new Error(`No available dev server port found on ${host} starting from ${preferredPort} (${reason}).`)
}

export function buildTauriDevConfigOverride(tauriConfig, defaultPort, selectedPort) {
  const nextDevUrl = new URL(tauriConfig.build.devUrl)
  nextDevUrl.port = String(selectedPort)
  const override = {
    build: {
      devUrl: nextDevUrl.origin,
      beforeDevCommand: `npm run dev:web -- --port ${selectedPort}`,
    },
  }
  if (typeof tauriConfig.app?.security?.devCsp === 'string') {
    override.app = {
      security: {
        devCsp: rewriteDevCspPorts(tauriConfig.app.security.devCsp, defaultPort, selectedPort),
      },
    }
  }
  return override
}
