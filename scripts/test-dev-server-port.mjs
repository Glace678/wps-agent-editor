/**
 * Verifies dev server port safety (outside Windows dynamic port exclusion ranges),
 * single-pass devCsp port rewriting, and automatic fallback when a port is busy.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import {
  buildTauriDevConfigOverride,
  inspectPort,
  rewriteDevCspPorts,
  selectDevPort,
} from './lib/dev-server-port.mjs'

const tauriConfig = JSON.parse(
  readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'),
)

const devUrl = new URL(tauriConfig.build.devUrl)
const devPort = Number(devUrl.port)
assert.ok(devPort >= 16_384 && devPort <= 49_151, `devUrl port ${devPort} must sit outside Windows dynamic ranges`)
assert.match(tauriConfig.app.security.devCsp, new RegExp(`http://127\\.0\\.0\\.1:${devPort}\\b`))
assert.match(tauriConfig.app.security.devCsp, new RegExp(`ws://127\\.0\\.0\\.1:${devPort}\\b`))
assert.match(tauriConfig.app.security.devCsp, new RegExp(`ws://127\\.0\\.0\\.1:${devPort + 1}\\b`))

// Adjacent port shift (+1) must not double-rewrite devPort -> devPort+1 -> devPort+2.
const shiftedCsp = rewriteDevCspPorts(tauriConfig.app.security.devCsp, devPort, devPort + 1)
assert.match(shiftedCsp, new RegExp(`http://127\\.0\\.0\\.1:${devPort + 1}\\b`))
assert.match(shiftedCsp, new RegExp(`ws://127\\.0\\.0\\.1:${devPort + 1}\\b`))
assert.match(shiftedCsp, new RegExp(`ws://127\\.0\\.0\\.1:${devPort + 2}\\b`))
assert.doesNotMatch(shiftedCsp, new RegExp(`:${devPort}\\b`))

const override = buildTauriDevConfigOverride(tauriConfig, devPort, devPort + 5)
assert.equal(override.build.devUrl, `http://127.0.0.1:${devPort + 5}`)
assert.equal(override.build.beforeDevCommand, `npm run dev:web -- --port ${devPort + 5}`)
assert.match(override.app.security.devCsp, new RegExp(`ws://127\\.0\\.0\\.1:${devPort + 6}\\b`))

// Live fallback check: hold an ephemeral port and verify selectDevPort picks another free port.
const blocker = createServer()
await new Promise((resolve) => blocker.listen({ host: '127.0.0.1', port: 0 }, resolve))
try {
  const occupiedPort = blocker.address().port
  const check = await inspectPort({ host: '127.0.0.1', port: occupiedPort, graceMs: 0 })
  assert.equal(check.status, 'occupied')

  const selected = await selectDevPort({
    host: '127.0.0.1',
    preferredPort: occupiedPort,
    graceMs: 0,
  })
  assert.equal(selected.fellBack, true)
  assert.equal(selected.status, 'free')
  assert.notEqual(selected.port, occupiedPort)
} finally {
  await new Promise((resolve) => blocker.close(resolve))
}

console.log('PASS dev-server-port regression checks')
