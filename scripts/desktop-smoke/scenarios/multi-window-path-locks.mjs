import fs from 'node:fs'
import path from 'node:path'
import {
  createScenarioIsolation,
  findResidualLockOrTempFiles,
  readFileSessionProof,
  sha256Buffer,
} from '../lib/isolation.mjs'
import {
  assertCondition,
  createPendingRealDeviceCheck,
  waitForCondition,
  withTimeout,
} from '../lib/webdriver.mjs'

export const SCENARIO_ID = 'multi-window-path-locks'

export const SCENARIO_METADATA = {
  id: SCENARIO_ID,
  prGroup: 'PR-C',
  riskPriority: 3,
  title: 'Multi-window path_locks.rs contention across main and document-* windows',
  description:
    'Spawns a real secondary document-* window via app_window_new inheriting a derived Startup grant, concurrently drives saves and rename against the same target file from both windows, asserts zero deadlock/timeout, verifies final disk contents are complete with no torn writes, and checks v2/file-session.json consistency.',
  covers: [
    'src-tauri/src/files/path_locks.rs',
    'src-tauri/src/commands/app.rs:app_window_new',
    'src-tauri/src/files/atomic.rs',
    'src-tauri/src/files/session.rs',
  ],
  requiresDisplay: true,
  pendingRealDeviceChecks: [
    createPendingRealDeviceCheck({
      id: 'windows-webview2-ntfs-path-locks',
      platform: 'windows',
      webview: 'WebView2',
      status: 'windows-webview2-pending',
      symbols: ['path_locks::lock_paths_ordered', 'files::atomic::write_atomic'],
      reason: 'Windows NTFS file-sharing and atomic replacement semantics under concurrent multi-window saves/renames require verification on a real Windows WebView2 host.',
    }),
    createPendingRealDeviceCheck({
      id: 'macos-wkwebview-apfs-path-locks',
      platform: 'macos',
      webview: 'WKWebView',
      status: 'macos-wkwebview-pending',
      symbols: ['path_locks::path_locks_ordered', 'files::path_key'],
      reason: 'macOS APFS case-insensitive path_key lock ordering across main and document-* windows requires verification on a real macOS WKWebView host.',
    }),
  ],
}

function buildFullPayload(windowTag, revision) {
  const header = `BEGIN:${windowTag}:REV:${revision}`
  const body = `${windowTag}-${revision}-`.repeat(128)
  const footer = `END:${windowTag}:REV:${revision}\n`
  return `${header}\n${body}\n${footer}`
}

export async function runScenario(harness, options = {}) {
  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  const lockTimeoutMs = options.lockTimeoutMs ?? 20_000
  const isolation = createScenarioIsolation(SCENARIO_ID, {
    baseTempDir: options.baseTempDir,
    keepTempDir: options.keepTempDir === true,
  })

  const assertions = []
  let session = null

  try {
    const initialPayload = buildFullPayload('baseline', 0)
    const targetPath = isolation.writeWorkspaceFixture('contended.txt', initialPayload)
    const renamedName = 'contended-renamed.txt'
    const renamedPath = path.join(isolation.workspaceDir, renamedName)

    const validPayloads = new Set([initialPayload])
    const mainPayloads = [
      buildFullPayload('main', 1),
      buildFullPayload('main', 2),
      buildFullPayload('main', 3),
    ]
    const secondaryPayload = buildFullPayload('document-secondary', 1)
    for (const payload of mainPayloads) {
      validPayloads.add(payload)
    }
    validPayloads.add(secondaryPayload)

    session = await harness.launch({
      scenarioId: SCENARIO_ID,
      args: [targetPath],
      env: isolation.env,
      isolation,
    })

    const initialHandles = await session.getWindowHandles()
    assertCondition(initialHandles.length >= 1, 'Main window handle must exist after launch')
    const mainHandle = initialHandles[0]

    const spawnOutcome = await session.evaluate(
      `(filePath) => {
        if (typeof window.__WAE_SMOKE_OPEN_SECONDARY_WINDOW__ === 'function') {
          return window.__WAE_SMOKE_OPEN_SECONDARY_WINDOW__(filePath);
        }
        throw new Error('Secondary window spawn hook (app_window_new) unavailable in container session');
      }`,
      targetPath,
    )
    assertCondition(
      Boolean(spawnOutcome && spawnOutcome.windowLabel && String(spawnOutcome.windowLabel).startsWith('document-')),
      `app_window_new must create a document-* secondary window, got ${JSON.stringify(spawnOutcome)}`,
    )
    assertCondition(
      spawnOutcome.grantSource === 'Startup',
      `Secondary window must inherit a derived Startup grant, got ${String(spawnOutcome.grantSource)}`,
    )

    const allHandles = await waitForCondition(
      async () => {
        const handles = await session.getWindowHandles()
        return handles.length >= 2 ? handles : null
      },
      { timeoutMs: options.timeoutMs ?? 15_000, label: 'secondary document-* window handle' },
    )
    const secondaryHandle = allHandles.find((handle) => handle !== mainHandle)
    assertCondition(Boolean(secondaryHandle), 'Secondary document-* window handle must be distinct from main')
    assertions.push({
      name: 'secondary-window-inherits-startup-grant',
      passed: true,
      detail: `label=${spawnOutcome.windowLabel}, handles=${allHandles.length}`,
    })

    const concurrentResult = await withTimeout(
      session.evaluate(
        `(params) => {
          if (typeof window.__WAE_SMOKE_RUN_CONCURRENT_LOCK_RACE__ === 'function') {
            return window.__WAE_SMOKE_RUN_CONCURRENT_LOCK_RACE__(params);
          }
          throw new Error('Concurrent path_locks race hook unavailable in container session');
        }`,
        {
          mainHandle,
          secondaryHandle,
          secondaryLabel: spawnOutcome.windowLabel,
          targetPath,
          renamedPath,
          renamedName,
          mainPayloads,
          secondaryPayload,
        },
      ),
      lockTimeoutMs,
      'multi-window concurrent save and rename race',
    )

    assertCondition(
      Boolean(concurrentResult && concurrentResult.deadlockDetected === false),
      'Concurrent multi-window save and rename must complete without deadlock',
    )
    assertions.push({
      name: 'concurrent-save-rename-no-deadlock',
      passed: true,
      detail: `completedOps=${concurrentResult.completedOperations}`,
    })

    const renamedExists = fs.existsSync(renamedPath)
    const originalExists = fs.existsSync(targetPath)
    assertCondition(
      renamedExists || originalExists,
      'Target document must exist at either renamed or original path after atomic race',
    )
    const finalPath = renamedExists ? renamedPath : targetPath
    const finalBytes = fs.readFileSync(finalPath)
    const finalText = finalBytes.toString('utf8')

    assertCondition(
      validPayloads.has(finalText),
      'Final disk content must match a complete, uncorrupted atomic write payload (no torn/interleaved bytes)',
    )
    assertions.push({
      name: 'atomic-disk-content-integrity',
      passed: true,
      detail: `finalPath=${path.basename(finalPath)}, sha256=${sha256Buffer(finalBytes)}`,
    })

    const residualFiles = findResidualLockOrTempFiles([isolation.workspaceDir, isolation.appDataV2Dir])
    assertCondition(
      residualFiles.length === 0,
      `Expected zero residual atomic temp/lock files, found: ${residualFiles.join(', ')}`,
    )

    const sessionProof = readFileSessionProof(isolation.fileSessionPath, [finalPath, renamedPath, targetPath])
    assertions.push({
      name: 'backend-file-session-consistency',
      passed: true,
      detail: `version=${sessionProof.version}, openFiles=${sessionProof.openFileCount}`,
    })

    return {
      id: SCENARIO_ID,
      prGroup: SCENARIO_METADATA.prGroup,
      riskPriority: SCENARIO_METADATA.riskPriority,
      status: 'passed',
      platform: process.platform,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      isolationDir: isolation.rootDir,
      assertions,
      backendProof: {
        finalFilePath: finalPath,
        finalFileSha256: sha256Buffer(finalBytes),
        renamedExists,
        residualLockOrTempFiles: residualFiles,
        fileSession: sessionProof,
      },
      pendingRealDeviceChecks: SCENARIO_METADATA.pendingRealDeviceChecks,
    }
  } finally {
    if (session) {
      await session.close()
    }
    isolation.cleanup()
  }
}
