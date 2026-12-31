import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createScenarioIsolation,
  decodeWae1Envelope,
  encodeWae1Envelope,
  validateProductionCsp,
  verifyProductionSecurityConfig,
} from './lib/isolation.mjs'
import { listScenarios } from './run-desktop-smoke.mjs'
import { runRegisteredScenarios } from './run-scenarios.mjs'
import {
  collectPendingRealDeviceChecks,
  DESKTOP_SMOKE_SCENARIOS,
} from './scenarios/index.mjs'
import * as ipcCspMenu from './scenarios/ipc-csp-menu.mjs'
import * as multiWindowPathLocks from './scenarios/multi-window-path-locks.mjs'
import * as realImeComposition from './scenarios/real-ime-composition.mjs'
import * as unsavedCloseGuard from './scenarios/unsaved-close-guard.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..')

function collectMjsFiles(dirPath) {
  const results = []
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      const nested = collectMjsFiles(fullPath)
      for (const item of nested) {
        results.push(item)
      }
    } else if (entry.name.endsWith('.mjs')) {
      results.push(fullPath)
    }
  }
  return results
}

function hasBracelessSingleLineIf(trimmedLine) {
  if (!trimmedLine.startsWith('if (') && !trimmedLine.startsWith('else if (')) {
    return false
  }
  const openIndex = trimmedLine.indexOf('(')
  let depth = 0
  let closeIndex = -1
  for (let i = openIndex; i < trimmedLine.length; i += 1) {
    const ch = trimmedLine[i]
    if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth -= 1
      if (depth === 0) {
        closeIndex = i
        break
      }
    }
  }
  if (closeIndex === -1) {
    return false
  }
  const trailing = trimmedLine.slice(closeIndex + 1).trim()
  return trailing.length > 0 && !trailing.startsWith('{')
}

function assertCodeHealthRules() {
  const files = collectMjsFiles(SCRIPT_DIR)
  assert.ok(files.length >= 8, `Expected at least 8 .mjs files under scripts/desktop-smoke, found ${files.length}`)

  const forbiddenPatterns = [
    { name: 'as any', regex: /\bas\s+any\b/ },
    { name: 'eslint-disable', regex: /eslint-disable/ },
    { name: '@ts-ignore', regex: /@ts-ignore/ },
    { name: '@ts-expect-error', regex: /@ts-expect-error/ },
    { name: 'empty catch', regex: /catch\s*(?:\([^)]*\))?\s*\{\s*\}/ },
  ]

  for (const filePath of files) {
    const relPath = path.relative(REPO_ROOT, filePath)
    const content = fs.readFileSync(filePath, 'utf8')
    const lines = content.split(/\r?\n/)

    for (const rule of forbiddenPatterns) {
      if (filePath.endsWith('verify-scenarios.mjs')) {
        continue
      }
      assert.equal(
        rule.regex.test(content),
        false,
        `Code-health violation (${rule.name}) in ${relPath}`,
      )
    }

    for (let index = 0; index < lines.length; index += 1) {
      const trimmed = lines[index].trim()
      if (hasBracelessSingleLineIf(trimmed)) {
        throw new Error(`Braceless single-line if detected at ${relPath}:${index + 1}: ${trimmed}`)
      }
      const ternaryCount = (trimmed.match(/\?\s+[^:]+\s+:/g) ?? []).length
      if (ternaryCount > 1) {
        throw new Error(`Nested ternary detected at ${relPath}:${index + 1}: ${trimmed}`)
      }
    }
  }
}

function createContractHarness(overrides = {}) {
  const observedIsolationDirs = []

  return {
    kind: 'contract-verification-double',
    observedIsolationDirs,
    async launch({ scenarioId, args, isolation }) {
      observedIsolationDirs.push(isolation.rootDir)
      const startupFile = args[0]
      let editorText = fs.readFileSync(startupFile, 'utf8')
      let dirty = false
      let dialogOpen = false
      let alive = true
      let handles = ['window-main']
      const cspViolations = overrides.injectCspViolation
        ? [{ violatedDirective: 'script-src', blockedURI: 'inline' }]
        : []

      function writeRecentFiles(targetPath) {
        const payload = {
          version: 1,
          entries: [
            {
              path: targetPath,
              name: path.basename(targetPath),
              lastOpened: Date.now(),
            },
          ],
        }
        fs.writeFileSync(isolation.recentFilesPath, JSON.stringify(payload, null, 2), 'utf8')
      }

      function writeFileSession(openPaths, activePath) {
        const payload = {
          version: 1,
          session: {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: openPaths.map((item) => ({ path: item, writable: true })),
            activeFile: activePath,
          },
        }
        fs.writeFileSync(isolation.fileSessionPath, JSON.stringify(payload, null, 2), 'utf8')
      }

      return {
        async evaluate(fnSource, ...evalArgs) {
          if (fnSource.includes('hasGlobalTauri')) {
            return {
              hasGlobalTauri: false,
              origin: 'tauri://localhost',
            }
          }
          if (fnSource.includes('__WAE_SMOKE_CSP_VIOLATIONS__') && !fnSource.includes('hasGlobalTauri')) {
            return cspViolations
          }
          if (fnSource.includes('__WAE_SMOKE_TRIGGER_MENU__')) {
            const marker = evalArgs[0]
            editorText = marker
            fs.writeFileSync(startupFile, editorText, 'utf8')
            writeRecentFiles(startupFile)
            return { menuTriggered: true, action: 'save' }
          }
          if (fnSource.includes('__WAE_SMOKE_READ_WAE1__')) {
            const binaryPath = evalArgs[0]
            const rawBytes = fs.readFileSync(binaryPath)
            const envelope = encodeWae1Envelope(
              { path: binaryPath, size: rawBytes.byteLength },
              rawBytes,
            )
            return { envelopeBase64: envelope.toString('base64') }
          }
          if (fnSource.includes('__WAE_SMOKE_READ_UNAUTHORIZED__')) {
            if (overrides.allowUnauthorizedLeak) {
              return { denied: false, body: 'TOP-SECRET-UNGRANTED' }
            }
            return { denied: true, errorCode: 'permission-denied', body: '' }
          }
          if (fnSource.includes('HTMLTextAreaElement.prototype') && !fnSource.includes('__WAE_SMOKE_TRIGGER_MENU__')) {
            editorText = evalArgs[0]
            dirty = true
            return null
          }
          if (fnSource.includes('[role="dialog"][aria-modal="true"]') && !fnSource.includes('footer button')) {
            return dialogOpen
          }
          if (fnSource.includes('const cancelButton = buttons[2]')) {
            dialogOpen = false
            return null
          }
          if (fnSource.includes('const saveButton = buttons[0]')) {
            fs.writeFileSync(startupFile, editorText, 'utf8')
            dirty = false
            dialogOpen = false
            alive = false
            if (overrides.injectResidualLockFile) {
              fs.writeFileSync(path.join(isolation.workspaceDir, 'stale.lock'), 'locked', 'utf8')
            }
            return null
          }
          if (fnSource.includes('__WAE_SMOKE_OPEN_SECONDARY_WINDOW__')) {
            const label = 'document-smoke-secondary'
            handles = ['window-main', label]
            return { windowLabel: label, grantSource: 'Startup' }
          }
          if (fnSource.includes('__WAE_SMOKE_RUN_CONCURRENT_LOCK_RACE__')) {
            const params = evalArgs[0]
            for (const payload of params.mainPayloads) {
              fs.writeFileSync(params.targetPath, payload, 'utf8')
            }
            if (overrides.corruptAtomicWrite) {
              fs.writeFileSync(params.targetPath, 'PARTIAL-CORRUPTED-INTERLEAVED', 'utf8')
            } else {
              fs.writeFileSync(params.targetPath, params.secondaryPayload, 'utf8')
            }
            fs.renameSync(params.targetPath, params.renamedPath)
            writeFileSession([params.renamedPath], params.renamedPath)
            return {
              deadlockDetected: false,
              completedOperations: params.mainPayloads.length + 2,
            }
          }
          if (fnSource.includes('__WAE_SMOKE_RUN_REAL_IME_SEQUENCE__')) {
            return {
              events: [
                { type: 'compositionstart', isTrusted: true },
                { type: 'compositionupdate', isTrusted: true, data: '测' },
                { type: 'compositionupdate', isTrusted: true, data: '测试' },
                { type: 'compositionend', isTrusted: true, data: '测试' },
              ],
              reliesSolelyOnSyntheticKeyCode229: Boolean(overrides.syntheticOnlyIme),
              withinGraceElapsedMs: 12,
              enterGuardedWithinGrace: true,
              escapeGuardedWithinGrace: true,
              findBarVisibleWithinGrace: true,
              afterGraceElapsedMs: 125,
              enterExecutedAfterGrace: true,
              escapeClosedFindBarAfterGrace: true,
            }
          }
          if (fnSource.includes('textarea.value.includes') && scenarioId === 'real-ime-composition') {
            return editorText.includes('测试一')
          }
          if (fnSource.includes('document.querySelector(\'textarea\')')) {
            if (fnSource.includes('return { value: textarea.value }')) {
              return { value: editorText }
            }
            return editorText
          }
          throw new Error(`Unhandled evaluate script in contract double: ${fnSource.slice(0, 120)}`)
        },
        async getWindowHandles() {
          return alive ? [...handles] : []
        },
        async switchToWindow(handle) {
          assert.ok(handles.includes(handle), `Unknown window handle: ${handle}`)
        },
        async requestNativeClose() {
          if (dirty) {
            dialogOpen = true
          } else {
            alive = false
          }
        },
        async isAlive() {
          return alive
        },
        async waitForExit() {
          assert.equal(alive, false, 'Process must have exited when waitForExit completes')
          return { exitCode: 0 }
        },
        async close() {
          alive = false
        },
      }
    },
  }
}

async function runVerification() {
  assertCodeHealthRules()

  const securityConfig = verifyProductionSecurityConfig(REPO_ROOT)
  assert.equal(securityConfig.withGlobalTauri, false)

  // Strict CSP token validation: 'wasm-unsafe-eval' must NOT mask 'unsafe-eval' or 'unsafe-inline'
  const baseCsp = "default-src 'self'; object-src 'none'; frame-src 'none'; connect-src 'self' ipc: http://ipc.localhost"
  assert.doesNotThrow(() => {
    validateProductionCsp(`${baseCsp}; script-src 'self' 'wasm-unsafe-eval'`)
  })
  assert.throws(
    () => validateProductionCsp(`${baseCsp}; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'`),
    /must not allow 'unsafe-eval'/,
  )
  assert.throws(
    () => validateProductionCsp(`${baseCsp}; script-src 'self' 'unsafe-eval'`),
    /must not allow 'unsafe-eval'/,
  )
  assert.throws(
    () => validateProductionCsp(`${baseCsp}; script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'`),
    /must not allow 'unsafe-inline'/,
  )
  assert.throws(
    () => validateProductionCsp(baseCsp),
    /missing required script-src directive/,
  )

  // Unified desktop-smoke registry must expose all 6 native scenarios
  const unifiedIds = listScenarios().map((item) => item.name)
  for (const expectedId of [
    'container-startup',
    'ipc-csp-menu',
    'unsaved-close-guard',
    'multi-window-path-locks',
    'real-ime-composition',
    'drag-drop-grant',
  ]) {
    assert.ok(unifiedIds.includes(expectedId), `Unified registry missing scenario: ${expectedId}`)
  }

  // Cross-platform scenario isolation layout checks
  const winScenarioIso = createScenarioIsolation('win-layout-check', { platform: 'win32', baseEnv: {} })
  try {
    assert.ok(winScenarioIso.env.APPDATA.startsWith(winScenarioIso.rootDir))
    assert.ok(winScenarioIso.env.LOCALAPPDATA.startsWith(winScenarioIso.rootDir))
    assert.equal(winScenarioIso.env.XDG_DATA_HOME, undefined)
    assert.equal(winScenarioIso.env.NO_AT_BRIDGE, undefined)
    assert.ok(winScenarioIso.appDataV2Dir.includes(path.join('AppData', 'Roaming', 'com.officeagentic.editor', 'v2')))
  } finally {
    winScenarioIso.cleanup()
  }

  const macScenarioIso = createScenarioIsolation('mac-layout-check', { platform: 'darwin', baseEnv: {} })
  try {
    assert.ok(macScenarioIso.env.HOME.startsWith(macScenarioIso.rootDir))
    assert.equal(macScenarioIso.env.XDG_DATA_HOME, undefined)
    assert.equal(macScenarioIso.env.NO_AT_BRIDGE, undefined)
    assert.ok(macScenarioIso.appDataV2Dir.includes(path.join('Library', 'Application Support', 'com.officeagentic.editor', 'v2')))
  } finally {
    macScenarioIso.cleanup()
  }

  const samplePayload = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xff])
  const encoded = encodeWae1Envelope({ kind: 'verify' }, samplePayload)
  const decoded = decodeWae1Envelope(encoded)
  assert.equal(decoded.magic, 'WAE1')
  assert.deepEqual(decoded.metadata, { kind: 'verify' })
  assert.ok(decoded.payload.equals(samplePayload))
  assert.throws(() => decodeWae1Envelope(Buffer.from('NOPE0000')), /WAE1 magic mismatch/)
  assert.throws(() => decodeWae1Envelope(Buffer.from('WAE1')), /WAE1 envelope truncated/)

  assert.deepEqual(
    DESKTOP_SMOKE_SCENARIOS.map((item) => item.id),
    [
      'ipc-csp-menu',
      'unsaved-close-guard',
      'multi-window-path-locks',
      'real-ime-composition',
    ],
  )
  assert.deepEqual(
    DESKTOP_SMOKE_SCENARIOS.map((item) => item.riskPriority),
    [1, 2, 3, 4],
  )

  const harness = createContractHarness()
  const report = await runRegisteredScenarios(harness, { repoRoot: REPO_ROOT })
  assert.equal(report.ok, true, `Expected all scenarios to pass, got: ${JSON.stringify(report, null, 2)}`)
  assert.equal(report.totalScenarios, 4)
  assert.equal(report.passedScenarios, 4)
  assert.equal(report.failedScenarios, 0)

  const uniqueIsolationDirs = new Set(harness.observedIsolationDirs)
  assert.equal(uniqueIsolationDirs.size, 4, 'Each scenario must use a distinct isolated temp directory')
  for (const dirPath of uniqueIsolationDirs) {
    assert.equal(fs.existsSync(dirPath), false, `Temp isolation dir must be cleaned up: ${dirPath}`)
  }

  const pendingChecks = collectPendingRealDeviceChecks()
  const macMenuPending = pendingChecks.find((item) => item.id === 'macos-native-menu-bar')
  assert.ok(macMenuPending, 'macOS native menu bar pending item must exist')
  assert.equal(macMenuPending.status, 'macos-wkwebview-pending')
  assert.equal(macMenuPending.verified, false)

  const winImePending = pendingChecks.find((item) => item.id === 'windows-webview2-microsoft-pinyin-ime')
  assert.ok(winImePending, 'Windows Microsoft Pinyin pending item must exist')
  assert.equal(winImePending.status, 'windows-webview2-pending')
  assert.equal(winImePending.verified, false)

  const macImePending = pendingChecks.find((item) => item.id === 'macos-wkwebview-cjk-ime')
  assert.ok(macImePending, 'macOS CJK IME pending item must exist')
  assert.equal(macImePending.status, 'macos-wkwebview-pending')
  assert.equal(macImePending.verified, false)

  await assert.rejects(
    () => ipcCspMenu.runScenario(createContractHarness({ injectCspViolation: true }), { repoRoot: REPO_ROOT }),
    /Expected zero CSP violations/,
  )
  await assert.rejects(
    () => ipcCspMenu.runScenario(createContractHarness({ allowUnauthorizedLeak: true }), { repoRoot: REPO_ROOT }),
    /AccessRegistry must deny unauthorized path access/,
  )
  await assert.rejects(
    () => unsavedCloseGuard.runScenario(createContractHarness({ injectResidualLockFile: true })),
    /Expected zero residual lock\/temp files/,
  )
  await assert.rejects(
    () => multiWindowPathLocks.runScenario(createContractHarness({ corruptAtomicWrite: true })),
    /Final disk content must match a complete, uncorrupted atomic write payload/,
  )
  await assert.rejects(
    () => realImeComposition.runScenario(createContractHarness({ syntheticOnlyIme: true })),
    /Real IME verification must not rely solely on synthetic keyCode: 229/,
  )

  console.log(
    `DESKTOP_SMOKE_VERIFY_OK: ${report.passedScenarios} scenarios passed, 5 negative guards verified, ${pendingChecks.length} cross-platform real-device pending checks tracked`,
  )
}

runVerification().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exit(1)
})
