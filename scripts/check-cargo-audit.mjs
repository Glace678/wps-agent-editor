// cargo audit gate: fail on unexcepted RustSec advisories or expired exceptions.
// Exceptions live in cargo-audit-exceptions.json with a valid RUSTSEC-YYYY-NNNN
// id, a non-expired `expires` date (YYYY-MM-DD), and a non-empty `reason`.
// Exceptions are time-boxed so an upstream advisory can unblock an emergency
// release without silently weakening the gate forever.
//
// cargo-audit-exceptions.json:
// {
//   "exceptions": [
//     { "id": "RUSTSEC-2026-0001", "expires": "2027-04-06",
//       "reason": "upstream fix pending; tracked in #123" }
//   ]
// }
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const RUSTSEC_ID_RE = /^RUSTSEC-\d{4}-\d{4}$/i
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function formatStderr(stderr) {
  const text = typeof stderr === 'string' ? stderr.trim() : ''
  return text ? `\n${text}` : ''
}

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export function validateCargoAuditResult(result) {
  if (!result || typeof result !== 'object') {
    throw new Error('cargo audit returned an invalid process result')
  }
  if (result.error) throw result.error
  const stderrSuffix = formatStderr(result.stderr)
  if (result.signal != null) {
    throw new Error(`cargo audit terminated by signal ${result.signal}${stderrSuffix}`)
  }
  if (result.status === null || (result.status !== 0 && result.status !== 1)) {
    throw new Error(`cargo audit exited with unexpected status ${result.status}${stderrSuffix}`)
  }
  let payload
  try {
    payload = JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`cargo audit did not return JSON: ${error.message}${stderrSuffix}`)
  }
  if (!isPlainObject(payload)) {
    throw new Error(`cargo audit returned a non-object JSON payload${stderrSuffix}`)
  }
  if (!isPlainObject(payload.vulnerabilities) || !Array.isArray(payload.vulnerabilities.list)) {
    throw new Error(`cargo audit JSON payload is missing a valid vulnerabilities.list array${stderrSuffix}`)
  }
  for (const [index, entry] of payload.vulnerabilities.list.entries()) {
    if (!isPlainObject(entry) || !isPlainObject(entry.advisory) || typeof entry.advisory.id !== 'string' || !entry.advisory.id.trim()) {
      throw new Error(`cargo audit vulnerabilities.list[${index}] is missing a valid advisory.id${stderrSuffix}`)
    }
  }
  return payload.vulnerabilities.list
}

export function parseCargoAuditExceptions(exceptionsFile, today = new Date().toISOString().slice(0, 10)) {
  if (!isPlainObject(exceptionsFile) || !Array.isArray(exceptionsFile.exceptions)) {
    throw new Error('cargo-audit-exceptions.json must contain an exceptions array')
  }
  const activeExceptions = new Map()
  const expired = []
  const seenIds = new Set()

  for (const entry of exceptionsFile.exceptions) {
    assert.equal(typeof entry?.id, 'string', 'Each cargo audit exception needs a string id')
    assert.match(
      entry.id,
      RUSTSEC_ID_RE,
      `Cargo audit exception id must match RUSTSEC-YYYY-NNNN; received ${entry.id}`,
    )
    const normalizedId = entry.id.toUpperCase()
    assert.ok(
      isValidIsoDate(entry.expires),
      `Cargo audit exception ${normalizedId} needs a valid expires date (YYYY-MM-DD); received ${entry.expires}`,
    )
    assert.equal(typeof entry.reason, 'string', `Cargo audit exception ${normalizedId} needs a reason`)
    assert.ok(entry.reason.trim().length > 0, `Cargo audit exception ${normalizedId} needs a non-empty reason`)
    if (seenIds.has(normalizedId)) {
      throw new Error(`Duplicate cargo audit exception: ${normalizedId}`)
    }
    seenIds.add(normalizedId)
    if (entry.expires < today) {
      expired.push({
        id: normalizedId,
        expires: entry.expires,
        reason: entry.reason.trim(),
      })
      continue
    }
    activeExceptions.set(normalizedId, {
      id: normalizedId,
      expires: entry.expires,
      reason: entry.reason.trim(),
    })
  }

  return { activeExceptions, expired }
}

export function evaluateCargoAudit(vulnerabilitiesList, exceptionsFile, today = new Date().toISOString().slice(0, 10)) {
  const { activeExceptions, expired } = parseCargoAuditExceptions(exceptionsFile, today)
  const blocking = []
  const matchedExceptions = new Set()

  for (const item of vulnerabilitiesList) {
    const id = item.advisory.id.trim().toUpperCase()
    if (activeExceptions.has(id)) {
      matchedExceptions.add(id)
      continue
    }
    const pkgName = typeof item.package?.name === 'string' ? item.package.name : 'unknown'
    const pkgVersion = typeof item.package?.version === 'string' ? item.package.version : 'unknown'
    const patched = Array.isArray(item.versions?.patched) ? item.versions.patched : []
    blocking.push({
      id,
      package: pkgName,
      version: pkgVersion,
      title: typeof item.advisory.title === 'string' ? item.advisory.title.trim() : '',
      cvss: typeof item.advisory.cvss === 'string' ? item.advisory.cvss : null,
      patched,
    })
  }

  const unused = [...activeExceptions.keys()].filter((id) => !matchedExceptions.has(id))
  return { blocking, expired, unused, activeExceptions }
}

function parseCliArgs(argv, root) {
  let lockfilePath = resolve(root, 'src-tauri', 'Cargo.lock')
  let exceptionsPath = resolve(root, 'cargo-audit-exceptions.json')
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--file') {
      const value = argv[i + 1]
      if (!value) throw new Error('Missing value for --file')
      lockfilePath = resolve(root, value)
      i += 1
    } else if (arg === '--exceptions') {
      const value = argv[i + 1]
      if (!value) throw new Error('Missing value for --exceptions')
      exceptionsPath = resolve(root, value)
      i += 1
    } else {
      throw new Error(`Usage: node check-cargo-audit.mjs [--file <Cargo.lock>] [--exceptions <exceptions.json>] (unexpected arg: ${arg})`)
    }
  }
  return { lockfilePath, exceptionsPath }
}

async function main() {
  const root = resolve(import.meta.dirname, '..')
  const { lockfilePath, exceptionsPath } = parseCliArgs(process.argv.slice(2), root)

  const result = spawnSync('cargo', ['audit', '--json', '--file', lockfilePath], {
    encoding: 'utf8',
    cwd: root,
    maxBuffer: 32 * 1024 * 1024,
  })
  const vulnerabilitiesList = validateCargoAuditResult(result)

  let exceptionsFile = { exceptions: [] }
  try {
    exceptionsFile = JSON.parse(await readFile(exceptionsPath, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new Error(`Cannot read cargo-audit-exceptions.json: ${error.message}`)
    }
  }

  const { blocking, expired, unused } = evaluateCargoAudit(vulnerabilitiesList, exceptionsFile)

  console.log(
    `cargo audit — ${blocking.length} unexcepted finding(s), ${expired.length} expired exception(s)`,
  )
  if (blocking.length > 0) {
    console.log('Unexcepted RustSec advisories:')
    for (const item of blocking) {
      const patchedText = item.patched.length > 0 ? item.patched.join(', ') : 'none'
      const titleSuffix = item.title ? ` — ${item.title}` : ''
      console.log(`- ${item.id} ${item.package}@${item.version} [patched: ${patchedText}]${titleSuffix}`)
    }
  }
  if (expired.length > 0) {
    console.log('Expired cargo audit exceptions:')
    for (const item of expired) {
      console.log(`- ${item.id} expired ${item.expires} (${item.reason})`)
    }
  }
  if (blocking.length > 0 || expired.length > 0) {
    console.log(
      '\nUpdate the affected crate(s) or time-box an exception in cargo-audit-exceptions.json with a future expires date (YYYY-MM-DD) and reason.',
    )
    process.exit(1)
  }

  if (unused.length > 0) {
    console.log(`Note: ${unused.length} active exception(s) not currently matched: ${unused.join(', ')}`)
  }
}

function isMainModule() {
  return process.argv[1] != null && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
}

if (isMainModule()) {
  await main()
}
