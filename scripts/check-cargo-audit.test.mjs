import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  evaluateCargoAudit,
  parseCargoAuditExceptions,
  validateCargoAuditResult,
} from './check-cargo-audit.mjs'

const scriptPath = resolve(import.meta.dirname, 'check-cargo-audit.mjs')
const canStubCargoViaPath = process.platform !== 'win32'

function makeVulnerability({
  id = 'RUSTSEC-2026-0001',
  pkg = 'example-crate',
  version = '1.0.0',
  title = 'Example advisory',
  patched = ['>=1.0.1'],
} = {}) {
  return {
    advisory: { id, package: pkg, title, cvss: null },
    versions: { patched, unaffected: [] },
    package: { name: pkg, version },
  }
}

function makeAuditPayload(list = []) {
  return JSON.stringify({
    vulnerabilities: {
      found: list.length > 0,
      count: list.length,
      list,
    },
  })
}

function runCargoAuditCliWithStub({
  stdout = '',
  stderr = '',
  exitCode = 0,
  signal = null,
  exceptions = null,
}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-cargo-audit-test-'))
  try {
    const payloadPath = join(dir, 'stdout.txt')
    const stderrPath = join(dir, 'stderr.txt')
    writeFileSync(payloadPath, stdout, 'utf8')
    writeFileSync(stderrPath, stderr, 'utf8')
    const cargoStub = join(dir, 'cargo')
    const lines = [
      '#!/bin/sh',
      `cat "${payloadPath}"`,
      `cat "${stderrPath}" >&2`,
      signal ? `kill -${signal} $$` : `exit ${exitCode}`,
    ]
    writeFileSync(cargoStub, `${lines.join('\n')}\n`, 'utf8')
    chmodSync(cargoStub, 0o755)

    const args = [scriptPath]
    if (exceptions !== null) {
      const exceptionsPath = join(dir, 'cargo-audit-exceptions.json')
      writeFileSync(
        exceptionsPath,
        typeof exceptions === 'string' ? exceptions : JSON.stringify(exceptions),
        'utf8',
      )
      args.push('--exceptions', exceptionsPath)
    } else {
      // Point to a non-existent file so tests do not depend on the repo's baseline file.
      args.push('--exceptions', join(dir, 'missing-exceptions.json'))
    }

    return spawnSync(process.execPath, args, {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('validateCargoAuditResult rejects invalid JSON, non-object JSON, and missing vulnerabilities.list', () => {
  assert.throws(
    () => validateCargoAuditResult({ status: 1, signal: null, stdout: 'not-json', stderr: 'network failure' }),
    /did not return JSON[\s\S]*network failure/i,
  )
  for (const stdout of ['null', '[]', '"ok"', '42']) {
    assert.throws(
      () => validateCargoAuditResult({ status: 0, signal: null, stdout, stderr: '' }),
      /non-object JSON payload/i,
    )
  }
  for (const payload of [{}, { vulnerabilities: null }, { vulnerabilities: {} }, { vulnerabilities: { list: 'bad' } }]) {
    assert.throws(
      () => validateCargoAuditResult({ status: 0, signal: null, stdout: JSON.stringify(payload), stderr: 'bad payload' }),
      /vulnerabilities\.list/i,
    )
  }
  assert.throws(
    () => validateCargoAuditResult({
      status: 1,
      signal: null,
      stdout: makeAuditPayload([{ advisory: {} }]),
      stderr: '',
    }),
    /advisory\.id/i,
  )
})

test('validateCargoAuditResult rejects unexpected exit status, signal termination, and re-throws spawn errors', () => {
  assert.throws(
    () => validateCargoAuditResult({
      status: 2,
      signal: null,
      stdout: makeAuditPayload([]),
      stderr: 'error: could not fetch advisory database',
    }),
    /unexpected status 2[\s\S]*could not fetch advisory database/i,
  )
  assert.throws(
    () => validateCargoAuditResult({
      status: null,
      signal: null,
      stdout: makeAuditPayload([]),
      stderr: 'unknown exit',
    }),
    /unexpected status null[\s\S]*unknown exit/i,
  )
  assert.throws(
    () => validateCargoAuditResult({
      status: null,
      signal: 'SIGTERM',
      stdout: '',
      stderr: 'terminated',
    }),
    /signal SIGTERM[\s\S]*terminated/i,
  )
  const spawnErr = new Error('ENOENT')
  assert.throws(
    () => validateCargoAuditResult({ error: spawnErr, status: null, signal: null, stdout: '', stderr: '' }),
    (err) => err === spawnErr,
  )
})

test('validateCargoAuditResult accepts valid status 0 and status 1 vulnerability lists', () => {
  assert.deepEqual(
    validateCargoAuditResult({
      status: 0,
      signal: null,
      stdout: makeAuditPayload([]),
      stderr: '',
    }),
    [],
  )
  const list = [makeVulnerability()]
  assert.deepEqual(
    validateCargoAuditResult({
      status: 1,
      signal: null,
      stdout: makeAuditPayload(list),
      stderr: '',
    }),
    list,
  )
})

test('parseCargoAuditExceptions validates id format, expires date, non-empty reason, and duplicates', () => {
  assert.throws(
    () => parseCargoAuditExceptions({ exceptions: 'nope' }, '2027-01-02'),
    /exceptions array/i,
  )
  assert.throws(
    () => parseCargoAuditExceptions({
      exceptions: [{ id: 'GHSA-1111-2222-3333', expires: '2027-04-06', reason: 'wrong id format' }],
    }, '2027-01-02'),
    /RUSTSEC-YYYY-NNNN/,
  )
  assert.throws(
    () => parseCargoAuditExceptions({
      exceptions: [{ id: 'RUSTSEC-2026-0001', expires: '2027-02-30', reason: 'invalid calendar date' }],
    }, '2027-01-02'),
    /expires date/i,
  )
  assert.throws(
    () => parseCargoAuditExceptions({
      exceptions: [{ id: 'RUSTSEC-2026-0001', expires: '2027-04-06', reason: '   ' }],
    }, '2027-01-02'),
    /non-empty reason/i,
  )
  assert.throws(
    () => parseCargoAuditExceptions({
      exceptions: [
        { id: 'RUSTSEC-2026-0001', expires: '2027-04-06', reason: 'first' },
        { id: 'rustsec-2026-0001', expires: '2027-05-01', reason: 'duplicate' },
      ],
    }, '2027-01-02'),
    /Duplicate cargo audit exception/i,
  )
})

test('evaluateCargoAudit handles unexcepted advisories, active exceptions, and expired exceptions', () => {
  const vuln = makeVulnerability({ id: 'RUSTSEC-2026-0367', pkg: 'zip', version: '4.6.1' })

  const unexcepted = evaluateCargoAudit([vuln], { exceptions: [] }, '2027-01-02')
  assert.equal(unexcepted.blocking.length, 1)
  assert.equal(unexcepted.blocking[0].id, 'RUSTSEC-2026-0367')
  assert.equal(unexcepted.expired.length, 0)

  const active = evaluateCargoAudit(
    [vuln],
    {
      exceptions: [
        { id: 'rustsec-2026-0367', expires: '2027-04-06', reason: 'zip major upgrade pending' },
      ],
    },
    '2027-01-02',
  )
  assert.equal(active.blocking.length, 0)
  assert.equal(active.expired.length, 0)
  assert.deepEqual(active.unused, [])

  const expired = evaluateCargoAudit(
    [vuln],
    {
      exceptions: [
        { id: 'RUSTSEC-2026-0367', expires: '2026-12-31', reason: 'expired waiver' },
      ],
    },
    '2027-01-02',
  )
  assert.equal(expired.blocking.length, 1)
  assert.equal(expired.expired.length, 1)
  assert.equal(expired.expired[0].id, 'RUSTSEC-2026-0367')
})

test('CLI fails closed on unexpected exit status, invalid JSON, unexcepted RUSTSEC, and expired exceptions; passes on clean or active exception', { skip: !canStubCargoViaPath }, () => {
  const clean = runCargoAuditCliWithStub({
    exitCode: 0,
    stdout: makeAuditPayload([]),
  })
  assert.equal(clean.status, 0, clean.stderr)

  const unexcepted = runCargoAuditCliWithStub({
    exitCode: 1,
    stdout: makeAuditPayload([makeVulnerability({ id: 'RUSTSEC-2026-9999', pkg: 'bad-crate', version: '0.1.0' })]),
  })
  assert.equal(unexcepted.status, 1)
  assert.match(unexcepted.stdout, /RUSTSEC-2026-9999/)
  assert.match(unexcepted.stdout, /bad-crate@0\.1\.0/)

  const activeExcepted = runCargoAuditCliWithStub({
    exitCode: 1,
    stdout: makeAuditPayload([makeVulnerability({ id: 'RUSTSEC-2026-9999', pkg: 'bad-crate', version: '0.1.0' })]),
    exceptions: {
      exceptions: [
        { id: 'RUSTSEC-2026-9999', expires: '2099-01-01', reason: 'temporary waiver' },
      ],
    },
  })
  assert.equal(activeExcepted.status, 0, activeExcepted.stderr)

  const expiredOnly = runCargoAuditCliWithStub({
    exitCode: 0,
    stdout: makeAuditPayload([]),
    exceptions: {
      exceptions: [
        { id: 'RUSTSEC-2026-9999', expires: '2020-01-01', reason: 'stale waiver' },
      ],
    },
  })
  assert.equal(expiredOnly.status, 1)
  assert.match(expiredOnly.stdout, /Expired cargo audit exceptions/)
  assert.match(expiredOnly.stdout, /RUSTSEC-2026-9999/)

  const statusTwo = runCargoAuditCliWithStub({
    exitCode: 2,
    stdout: '',
    stderr: 'error: failed to fetch advisory-db',
  })
  assert.notEqual(statusTwo.status, 0)
  assert.match(statusTwo.stderr, /unexpected status 2/)

  const invalidJson = runCargoAuditCliWithStub({
    exitCode: 1,
    stdout: 'not json',
    stderr: 'cargo audit error',
  })
  assert.notEqual(invalidJson.status, 0)
  assert.match(invalidJson.stderr, /did not return JSON/)
})
