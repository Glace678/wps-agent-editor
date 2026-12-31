import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertStartupGrantNotPersistedInFileSession,
  decodeWae1Envelope,
  encodeWae1Envelope,
  verifyProductionSecurityConfig,
} from './lib/isolation.mjs'
import {
  allocateFreeX11Display,
  buildSingleGraphemeKeyActions,
  commandExistsOnPath,
  isProcessAlive,
  probeLinuxDesktopTools,
  probeLinuxImeCapabilities,
  sendX11WindowClose,
  startManagedXvfb,
  terminateDetachedProcessGroup,
} from './lib/webdriver.mjs'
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
const FORBIDDEN_SMOKE_HOOK_PREFIX = ['__', 'WAE', '_', 'SMOKE', '_'].join('')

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

    assert.equal(
      content.includes(FORBIDDEN_SMOKE_HOOK_PREFIX),
      false,
      `Forbidden ghost hook prefix ${FORBIDDEN_SMOKE_HOOK_PREFIX} found in ${relPath}`,
    )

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

/**
 * Contract verification double that models the real production DOM & Rust IPC
 * contracts (AppMenuBar two-step click, window.__TAURI_INTERNALS__.invoke,
 * AppResult<SuccessResult> { success: true }, files_rename "file-open",
 * Startup grant non-persistence in v2/file-session.json, and FindBar 50ms IME guard)
 * without any undefined global hooks.
 */
function createRealContractHarness(overrides = {}) {
  const observedIsolationDirs = []

  return {
    kind: 'real-contract-verification-double',
    observedIsolationDirs,
    async launch({ scenarioId, args, isolation }) {
      observedIsolationDirs.push(isolation.rootDir)
      const startupFile = args[0]
      let editorText = fs.readFileSync(startupFile, 'utf8')
      let dirty = false
      let dialogOpen = false
      let fileMenuOpen = false
      let findBarOpen = false
      let alive = true
      let activeHandle = 'window-main'
      let handles = ['window-main']
      const windowLabels = new Map([['window-main', 'main']])
      const windowOpenFiles = new Map([['window-main', new Set([startupFile])]])
      const grantedFiles = new Map([['grant-startup-main', startupFile]])
      const cspViolations = overrides.injectCspViolation
        ? [{ violatedDirective: 'script-src', blockedURI: 'inline' }]
        : []
      const display = overrides.omitDisplay ? '' : ':99'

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

      // Startup file is recorded in recent-files.json on launch.
      writeRecentFiles(startupFile)

      if (overrides.persistStartupInFileSession) {
        const leakedSession = {
          version: 1,
          session: {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [{ path: startupFile, writable: true }],
            activeFile: startupFile,
          },
        }
        fs.writeFileSync(isolation.fileSessionPath, JSON.stringify(leakedSession, null, 2), 'utf8')
      }

      return {
        display,
        env: { ...isolation.env, DISPLAY: display },
        getDriverLogs() {
          return ''
        },
        async evaluate(fnSource, ...evalArgs) {
          if (fnSource.includes('hasGlobalTauri') && fnSource.includes('hasTauriInternals')) {
            return {
              hasGlobalTauri: false,
              hasTauriInternals: true,
              origin: 'tauri://localhost',
            }
          }
          if (fnSource.includes('dataset.cspViolations') && fnSource.includes('JSON.parse')) {
            return cspViolations
          }
          // AppMenuBar step 1: edit textarea and click [data-testid="app-menu-file"]
          if (fnSource.includes('[data-testid="app-menu-file"]')) {
            editorText = evalArgs[0]
            dirty = true
            fileMenuOpen = true
            return { openedMenu: 'file' }
          }
          // Post-save DOM state check
          if (fnSource.includes('saveMenuStillOpen')) {
            return {
              value: editorText,
              saveMenuStillOpen: fileMenuOpen,
            }
          }
          // AppMenuBar visibility check for [data-testid="app-menu-action-save"]
          if (fnSource.includes('Boolean(document.querySelector(\'[data-testid="app-menu-action-save"]\'))')) {
            return fileMenuOpen
          }
          // AppMenuBar step 2: click [data-testid="app-menu-action-save"]
          if (fnSource.includes('saveMenuItem.click()')) {
            assert.equal(fileMenuOpen, true, 'File menu must be opened before clicking app-menu-action-save')
            fileMenuOpen = false
            dirty = false
            fs.writeFileSync(startupFile, editorText, 'utf8')
            writeRecentFiles(startupFile)
            return { menuTriggered: true, action: 'save' }
          }
          // Authorized documents_read_file readback via files_get_recent + documents_read_file
          if (fnSource.includes("invoke('files_get_recent')") && fnSource.includes("invoke('documents_read_file'")) {
            const targetPath = evalArgs[0]
            const rawBytes = fs.readFileSync(targetPath)
            return {
              byteLength: rawBytes.byteLength,
              text: rawBytes.toString('utf8'),
            }
          }
          // Unauthorized documents_read_file probe
          if (fnSource.includes('ungranted-smoke-probe')) {
            if (overrides.allowUnauthorizedLeak) {
              return { denied: false, errorCode: null, body: 'TOP-SECRET-UNGRANTED' }
            }
            return { denied: true, errorCode: 'ACCESS_DENIED', body: 'Access denied for path' }
          }
          // Unsaved close guard: dirty edit
          if (fnSource.includes('HTMLTextAreaElement.prototype') && !fnSource.includes('app-menu-file')) {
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
          // Multi-window: files_get_recent grant lookup
          if (fnSource.includes("invoke('files_get_recent')") && !fnSource.includes('documents_read_file')) {
            const filePath = evalArgs[0]
            const grantId = activeHandle === 'window-main' ? 'grant-startup-main' : 'grant-startup-secondary'
            grantedFiles.set(grantId, filePath)
            return { path: filePath, grantId }
          }
          // Multi-window: app_window_new -> AppResult<SuccessResult> ({ success: true })
          if (fnSource.includes("invoke('app_window_new'")) {
            const grant = evalArgs[0]
            assert.ok(grant && typeof grant.path === 'string' && typeof grant.grantId === 'string')
            const secondaryHandle = 'window-document-secondary'
            const secondaryLabel = 'document-smoke-secondary'
            handles = ['window-main', secondaryHandle]
            windowLabels.set(secondaryHandle, secondaryLabel)
            windowOpenFiles.set(secondaryHandle, new Set([grant.path]))
            return { success: true }
          }
          // Multi-window: secondary window label & textarea verification
          if (fnSource.includes('metadata?.currentWindow?.label')) {
            return { windowLabel: windowLabels.get(activeHandle) ?? '' }
          }
          // Multi-window: files_rename contention & post-release retry
          if (fnSource.includes("invoke('files_rename'")) {
            const params = evalArgs[0]
            let openInOtherWindow = false
            for (const [handleKey, openSet] of windowOpenFiles.entries()) {
              if (handleKey !== activeHandle && openSet.has(params.path)) {
                openInOtherWindow = true
                break
              }
            }
            if (openInOtherWindow) {
              return { success: false, errorCode: 'file-open' }
            }
            const renamedPath = path.join(path.dirname(params.path), params.newName)
            fs.renameSync(params.path, renamedPath)
            return { success: true }
          }
          // Multi-window: documents_save_text concurrent saves
          if (fnSource.includes("invoke('documents_save_text'")) {
            const params = evalArgs[0]
            if (Array.isArray(params.payloads)) {
              for (const payload of params.payloads) {
                fs.writeFileSync(params.path, payload, 'utf8')
              }
              return { completed: params.payloads.length }
            }
            if (overrides.corruptAtomicWrite) {
              fs.writeFileSync(params.path, 'PARTIAL-CORRUPTED-INTERLEAVED', 'utf8')
            } else {
              fs.writeFileSync(params.path, params.text, 'utf8')
            }
            return { completed: 1 }
          }
          // Multi-window: app_window_close on secondary window
          if (fnSource.includes("invoke('app_window_close')")) {
            handles = handles.filter((h) => h !== activeHandle)
            windowOpenFiles.delete(activeHandle)
            windowLabels.delete(activeHandle)
            activeHandle = handles[0] ?? 'window-main'
            return { success: true }
          }
          // Real IME: Ctrl+F opens FindBar
          if (fnSource.includes("key: 'f'") && fnSource.includes('ctrlKey: true')) {
            findBarOpen = true
            return null
          }
          if (fnSource.includes('Boolean(document.querySelector(\'[data-testid="text-find-input"]\'))')) {
            return findBarOpen
          }
          // Real IME: within 50ms grace window verification
          if (fnSource.includes("new CompositionEvent('compositionstart'") && fnSource.includes('withinGraceElapsedMs')) {
            const now = Date.now()
            return {
              events: [
                { type: 'compositionstart', data: '' },
                { type: 'compositionupdate', data: '测' },
                { type: 'compositionupdate', data: '测试' },
                { type: 'compositionend', data: '测试' },
              ],
              compositionEndAt: now,
              withinGraceElapsedMs: 8,
              enterGuardedWithinGrace: true,
              escapeGuardedWithinGrace: true,
              findBarVisibleWithinGrace: findBarOpen,
              reliesSolelyOnSyntheticKeyCode229: Boolean(overrides.syntheticOnlyIme),
            }
          }
          // Real IME: after 50ms grace window verification
          if (fnSource.includes('afterGraceElapsedMs') && fnSource.includes('escapeClosedFindBarAfterGrace')) {
            const params = evalArgs[0]
            findBarOpen = false
            return {
              afterGraceElapsedMs: Math.max(120, Date.now() - params.compositionEndAt),
              enterExecutedAfterGrace: true,
              escapeClosedFindBarAfterGrace: true,
            }
          }
          if (fnSource.includes('textarea.value.includes') && scenarioId === 'real-ime-composition') {
            return editorText.includes('测试一')
          }
          if (fnSource.includes("document.querySelector('textarea')")) {
            if (fnSource.includes('return { value: textarea.value }')) {
              return { value: editorText }
            }
            return editorText
          }
          throw new Error(`Unhandled evaluate script in real-contract double: ${fnSource.slice(0, 140)}`)
        },
        async getWindowHandles() {
          return alive ? [...handles] : []
        },
        async switchToWindow(handle) {
          assert.ok(handles.includes(handle), `Unknown window handle: ${handle}`)
          activeHandle = handle
        },
        async sendImeComposition(selector, sequence) {
          assert.equal(selector, '[data-testid="text-find-input"]')
          assert.equal(findBarOpen, true, 'FindBar must be open before sendImeComposition')
          const { graphemes, actions } = buildSingleGraphemeKeyActions(sequence.composedText)
          for (const action of actions) {
            assert.equal(Array.from(action.value).length, 1, 'W3C WebDriver key action must be a single grapheme')
          }
          return {
            focused: true,
            graphemes,
            imeCapabilities: probeLinuxImeCapabilities({}),
          }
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

async function verifyWebDriverHelpers() {
  // 1. Tool availability probe reports missing tools explicitly.
  const missingProbe = probeLinuxDesktopTools({
    headless: true,
    commandExistsFn: (cmd) => cmd === 'Xvfb',
  })
  assert.equal(missingProbe.ok, false)
  assert.ok(missingProbe.missing.includes('tauri-driver'))
  assert.ok(missingProbe.missing.includes('WebKitWebDriver'))
  assert.ok(missingProbe.missing.includes('xdotool'))
  assert.ok(missingProbe.missing.includes('dbus-run-session'))
  assert.equal(missingProbe.available.Xvfb, true)

  const completeProbe = probeLinuxDesktopTools({
    headless: true,
    commandExistsFn: () => true,
  })
  assert.equal(completeProbe.ok, true)
  assert.deepEqual(completeProbe.missing, [])

  // 2. X11 display allocator skips occupied lock/socket entries.
  const allocated = allocateFreeX11Display({
    startDisplay: 120,
    maxDisplay: 125,
    existsSyncFn: (target) => target.includes('120') || target.includes('121'),
  })
  assert.equal(allocated.displayNum, 122)
  assert.equal(allocated.display, ':122')

  // 3. sendX11WindowClose fails fast when DISPLAY is absent.
  assert.throws(
    () => sendX11WindowClose({ env: {} }),
    /requires env\.DISPLAY/,
  )

  // 4. Single-grapheme W3C WebDriver IME key action builder never emits multi-char values.
  const keySeq = buildSingleGraphemeKeyActions('测试')
  assert.deepEqual(keySeq.graphemes, ['测', '试'])
  assert.deepEqual(keySeq.actions, [
    { type: 'keyDown', value: '测' },
    { type: 'keyUp', value: '测' },
    { type: 'keyDown', value: '试' },
    { type: 'keyUp', value: '试' },
  ])

  // 5. Linux IME capability probe distinguishes configured native IME vs headless Xvfb mode.
  const headlessIme = probeLinuxImeCapabilities({}, () => false)
  assert.equal(headlessIme.nativeImeDaemonAvailable, false)
  assert.equal(headlessIme.mode, 'linux-xvfb-single-grapheme-and-dom-composition-guard')

  const ibusIme = probeLinuxImeCapabilities({ GTK_IM_MODULE: 'ibus' }, (cmd) => cmd === 'ibus')
  assert.equal(ibusIme.nativeImeDaemonAvailable, true)
  assert.equal(ibusIme.mode, 'linux-native-ime-configured')

  // 6. Startup grant file-session negative security guard.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-session-guard-test-'))
  try {
    const missingSessionPath = path.join(tmpDir, 'file-session.json')
    const startupDoc = path.join(tmpDir, 'startup.txt')
    fs.writeFileSync(startupDoc, 'hello', 'utf8')
    const absentResult = assertStartupGrantNotPersistedInFileSession(missingSessionPath, [startupDoc])
    assert.equal(absentResult.exists, false)

    fs.writeFileSync(
      missingSessionPath,
      JSON.stringify({
        version: 1,
        session: {
          openFiles: [{ path: path.join(tmpDir, 'other.txt'), writable: true }],
          activeFile: path.join(tmpDir, 'other.txt'),
        },
      }),
      'utf8',
    )
    const cleanResult = assertStartupGrantNotPersistedInFileSession(missingSessionPath, [startupDoc])
    assert.equal(cleanResult.exists, true)
    assert.deepEqual(cleanResult.persistedStartupPaths, [])

    fs.writeFileSync(
      missingSessionPath,
      JSON.stringify({
        version: 1,
        session: {
          openFiles: [{ path: startupDoc, writable: true }],
          activeFile: startupDoc,
        },
      }),
      'utf8',
    )
    assert.throws(
      () => assertStartupGrantNotPersistedInFileSession(missingSessionPath, [startupDoc]),
      /Security contract violation: transient Startup grant path/,
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // 7. Real detached process-group reclamation test on Unix.
  if (process.platform !== 'win32') {
    const stubborn = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); console.log("READY"); setInterval(() => {}, 1000);'],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error('Timed out waiting for detached child READY')), 5_000)
      stubborn.stdout.on('data', (chunk) => {
        if (String(chunk).includes('READY')) {
          clearTimeout(timer)
          resolveReady()
        }
      })
      stubborn.once('error', (error) => {
        clearTimeout(timer)
        rejectReady(error)
      })
    })
    assert.equal(isProcessAlive(stubborn.pid), true)
    const teardown = await terminateDetachedProcessGroup(stubborn, { graceMs: 250 })
    assert.equal(teardown.sentTerm, true)
    assert.equal(teardown.escalatedKill, true)
    assert.equal(teardown.stillAlive, false)
    assert.equal(isProcessAlive(stubborn.pid), false)
  }

  // 8. Real managed Xvfb start/stop smoke check when Xvfb is installed on Linux.
  if (process.platform === 'linux' && commandExistsOnPath('Xvfb')) {
    const xvfb = await startManagedXvfb({ startDisplay: 140, maxDisplay: 180 })
    try {
      assert.match(xvfb.display, /^:\d+$/)
      assert.equal(fs.existsSync(xvfb.socketPath), true)
      assert.equal(isProcessAlive(xvfb.process.pid), true)
    } finally {
      const stopResult = await xvfb.stop()
      assert.equal(stopResult.stillAlive, false)
      assert.equal(isProcessAlive(xvfb.process.pid), false)
    }
  }
}

async function runVerification() {
  assertCodeHealthRules()
  await verifyWebDriverHelpers()

  const securityConfig = verifyProductionSecurityConfig(REPO_ROOT)
  assert.equal(securityConfig.withGlobalTauri, false)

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

  const harness = createRealContractHarness()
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
    () => ipcCspMenu.runScenario(createRealContractHarness({ injectCspViolation: true }), { repoRoot: REPO_ROOT }),
    /Expected zero CSP violations/,
  )
  await assert.rejects(
    () => ipcCspMenu.runScenario(createRealContractHarness({ allowUnauthorizedLeak: true }), { repoRoot: REPO_ROOT }),
    /AccessRegistry must deny unauthorized path access/,
  )
  await assert.rejects(
    () => unsavedCloseGuard.runScenario(createRealContractHarness({ injectResidualLockFile: true })),
    /Expected zero residual lock\/temp files/,
  )
  await assert.rejects(
    () => unsavedCloseGuard.runScenario(createRealContractHarness({ omitDisplay: true })),
    /Managed Xvfb\/X11 DISPLAY must be exposed/,
  )
  await assert.rejects(
    () => multiWindowPathLocks.runScenario(createRealContractHarness({ corruptAtomicWrite: true })),
    /Final disk content must match a complete, uncorrupted atomic write payload/,
  )
  await assert.rejects(
    () => multiWindowPathLocks.runScenario(createRealContractHarness({ persistStartupInFileSession: true })),
    /Security contract violation: transient Startup grant path/,
  )
  await assert.rejects(
    () => realImeComposition.runScenario(createRealContractHarness({ syntheticOnlyIme: true })),
    /Real IME verification must not rely solely on synthetic keyCode: 229/,
  )

  console.log(
    `DESKTOP_SMOKE_VERIFY_OK: ${report.passedScenarios} scenarios passed, 7 negative guards verified, webdriver/Xvfb helpers verified, ${pendingChecks.length} cross-platform real-device pending checks tracked`,
  )
}

runVerification().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exit(1)
})
