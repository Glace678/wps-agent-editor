import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { validateAuditResult } from './check-npm-audit.mjs'

const root = resolve(import.meta.dirname, '..')
const scriptPath = resolve(import.meta.dirname, 'check-npm-audit.mjs')
const bundledNpmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
const canStubNpmViaPath = process.platform !== 'win32' && !existsSync(bundledNpmCli)

function runAuditCliWithStub({ stdout = '', stderr = '', exitCode = 0, signal = null, mode = 'production' }) {
  const dir = mkdtempSync(join(tmpdir(), 'check-npm-audit-test-'))
  try {
    const payloadPath = join(dir, 'stdout.txt')
    const stderrPath = join(dir, 'stderr.txt')
    writeFileSync(payloadPath, stdout, 'utf8')
    writeFileSync(stderrPath, stderr, 'utf8')
    const npmStub = join(dir, 'npm')
    const lines = [
      '#!/bin/sh',
      `cat "${payloadPath}"`,
      `cat "${stderrPath}" >&2`,
      signal ? `kill -${signal} $$` : `exit ${exitCode}`,
    ]
    writeFileSync(npmStub, `${lines.join('\n')}\n`, 'utf8')
    chmodSync(npmStub, 0o755)
    return spawnSync(process.execPath, [scriptPath, '--mode', mode], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('validateAuditResult rejects E503 registry error payload with code, summary, and stderr', () => {
  assert.throws(
    () => validateAuditResult({
      status: 1,
      signal: null,
      stdout: JSON.stringify({ error: { code: 'E503', summary: 'Service Unavailable' } }),
      stderr: 'npm error code E503\nnpm error 503 Service Unavailable',
    }),
    (err) => {
      assert.match(err.message, /E503/)
      assert.match(err.message, /Service Unavailable/)
      assert.match(err.message, /npm error code E503/)
      return true
    },
  )
})

test('validateAuditResult rejects E429 rate-limit error payload with code, summary, and stderr', () => {
  assert.throws(
    () => validateAuditResult({
      status: 1,
      signal: null,
      stdout: JSON.stringify({ error: { code: 'E429', summary: 'Too Many Requests' } }),
      stderr: 'npm error code E429',
    }),
    (err) => {
      assert.match(err.message, /E429/)
      assert.match(err.message, /Too Many Requests/)
      assert.match(err.message, /npm error code E429/)
      return true
    },
  )
})

test('validateAuditResult rejects missing, null, or non-object vulnerabilities', () => {
  for (const payload of [{}, { vulnerabilities: null }, { vulnerabilities: [] }, { vulnerabilities: 'none' }]) {
    assert.throws(
      () => validateAuditResult({
        status: 0,
        signal: null,
        stdout: JSON.stringify(payload),
        stderr: 'unexpected payload',
      }),
      /vulnerabilities/i,
    )
  }
})

test('validateAuditResult rejects non-object JSON payloads and invalid JSON', () => {
  for (const stdout of ['null', '[]', '"ok"', '42']) {
    assert.throws(
      () => validateAuditResult({ status: 0, signal: null, stdout, stderr: '' }),
      /non-object JSON payload/i,
    )
  }
  assert.throws(
    () => validateAuditResult({ status: 1, signal: null, stdout: 'not-json', stderr: 'registry html' }),
    /did not return JSON[\s\S]*registry html/i,
  )
})

test('validateAuditResult rejects unexpected exit status and null status', () => {
  assert.throws(
    () => validateAuditResult({
      status: 2,
      signal: null,
      stdout: JSON.stringify({ vulnerabilities: {} }),
      stderr: 'fatal npm failure',
    }),
    /unexpected status 2[\s\S]*fatal npm failure/i,
  )
  assert.throws(
    () => validateAuditResult({
      status: null,
      signal: null,
      stdout: JSON.stringify({ vulnerabilities: {} }),
      stderr: 'unknown exit',
    }),
    /unexpected status null[\s\S]*unknown exit/i,
  )
})

test('validateAuditResult rejects signal termination and re-throws spawn errors', () => {
  assert.throws(
    () => validateAuditResult({
      status: null,
      signal: 'SIGTERM',
      stdout: '',
      stderr: 'terminated',
    }),
    /signal SIGTERM[\s\S]*terminated/i,
  )
  const spawnErr = new Error('ENOENT')
  assert.throws(
    () => validateAuditResult({ error: spawnErr, status: null, signal: null, stdout: '', stderr: '' }),
    (err) => err === spawnErr,
  )
})

test('validateAuditResult accepts valid status 0 and status 1 vulnerability maps', () => {
  assert.deepEqual(
    validateAuditResult({
      status: 0,
      signal: null,
      stdout: JSON.stringify({ vulnerabilities: {} }),
      stderr: '',
    }),
    {},
  )
  const vulns = {
    'example-pkg': { severity: 'moderate', via: [] },
  }
  assert.deepEqual(
    validateAuditResult({
      status: 1,
      signal: null,
      stdout: JSON.stringify({ vulnerabilities: vulns }),
      stderr: '',
    }),
    vulns,
  )
})

test('CLI fails closed on E503, E429, missing vulnerabilities, status 2, and signal termination', { skip: !canStubNpmViaPath }, () => {
  const e503 = runAuditCliWithStub({
    exitCode: 1,
    stdout: JSON.stringify({ error: { code: 'E503', summary: 'Service Unavailable' } }),
    stderr: 'npm error code E503',
  })
  assert.notEqual(e503.status, 0)
  assert.match(e503.stderr, /E503/)
  assert.match(e503.stderr, /Service Unavailable/)

  const e429 = runAuditCliWithStub({
    exitCode: 1,
    stdout: JSON.stringify({ error: { code: 'E429', summary: 'Too Many Requests' } }),
    stderr: 'npm error code E429',
  })
  assert.notEqual(e429.status, 0)
  assert.match(e429.stderr, /E429/)

  const missingVulns = runAuditCliWithStub({
    exitCode: 0,
    stdout: JSON.stringify({}),
  })
  assert.notEqual(missingVulns.status, 0)
  assert.match(missingVulns.stderr, /vulnerabilities/i)

  const statusTwo = runAuditCliWithStub({
    exitCode: 2,
    stdout: JSON.stringify({ vulnerabilities: {} }),
    stderr: 'unexpected exit 2',
  })
  assert.notEqual(statusTwo.status, 0)
  assert.match(statusTwo.stderr, /unexpected status 2/)

  const signaled = runAuditCliWithStub({
    signal: 'TERM',
  })
  assert.notEqual(signaled.status, 0)
  assert.match(signaled.stderr, /signal SIGTERM/)
})

test('CLI compatibility: exits 0 on clean report, low/moderate advisories, and excepted high advisories; exits 1 on unexcepted high/critical', { skip: !canStubNpmViaPath }, () => {
  const clean = runAuditCliWithStub({
    exitCode: 0,
    stdout: JSON.stringify({ vulnerabilities: {} }),
  })
  assert.equal(clean.status, 0, clean.stderr)

  const lowAndModerate = runAuditCliWithStub({
    exitCode: 1,
    stdout: JSON.stringify({
      vulnerabilities: {
        'low-pkg': { severity: 'low', via: [{ url: 'https://github.com/advisories/GHSA-1111-2222-3333' }] },
        'mod-pkg': { severity: 'moderate', via: [{ url: 'https://github.com/advisories/GHSA-4444-5555-6666' }] },
      },
    }),
  })
  assert.equal(lowAndModerate.status, 0, lowAndModerate.stderr)

  const today = new Date().toISOString().slice(0, 10)
  const exceptionsFile = JSON.parse(readFileSync(join(root, 'audit-exceptions.json'), 'utf8'))
  const activeGhsa = exceptionsFile.exceptions.find((entry) => entry.expires >= today && /^GHSA-/i.test(entry.id))
  if (activeGhsa) {
    const exceptedHigh = runAuditCliWithStub({
      exitCode: 1,
      stdout: JSON.stringify({
        vulnerabilities: {
          'excepted-pkg': {
            severity: 'high',
            via: [{ url: `https://github.com/advisories/${activeGhsa.id}` }],
          },
        },
      }),
    })
    assert.equal(exceptedHigh.status, 0, exceptedHigh.stderr)
  }

  const unexceptedHigh = runAuditCliWithStub({
    exitCode: 1,
    stdout: JSON.stringify({
      vulnerabilities: {
        'bad-high-pkg': {
          severity: 'high',
          via: [{ url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc' }],
        },
      },
    }),
  })
  assert.equal(unexceptedHigh.status, 1)
  assert.match(unexceptedHigh.stdout, /bad-high-pkg/)

  const unexceptedCritical = runAuditCliWithStub({
    exitCode: 1,
    stdout: JSON.stringify({
      vulnerabilities: {
        'bad-crit-pkg': {
          severity: 'critical',
          via: [{ url: 'https://github.com/advisories/GHSA-dddd-eeee-ffff' }],
        },
      },
    }),
  })
  assert.equal(unexceptedCritical.status, 1)
  assert.match(unexceptedCritical.stdout, /bad-crit-pkg/)
})
