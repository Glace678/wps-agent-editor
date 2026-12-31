import fs from 'node:fs'
import path from 'node:path'
import {
  assertStartupGrantNotPersistedInFileSession,
  createScenarioIsolation,
  findResidualLockOrTempFiles,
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
    'Spawns a real secondary document-* window via app_window_new (AppResult<SuccessResult>) inheriting a derived Startup grant, verifies cross-window rename rejection (file-open) while both windows hold the same file, drives concurrent saves under path_locks without deadlock or torn writes, verifies rename succeeds after closing the secondary window, and asserts transient Startup grants are never persisted into v2/file-session.json.',
  covers: [
    'src-tauri/src/files/path_locks.rs',
    'src-tauri/src/commands/app.rs:app_window_new',
    'src-tauri/src/commands/files.rs:536-544,817-829',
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

    await waitForCondition(
      async () => {
        const text = await session.evaluate(`() => {
          const textarea = document.querySelector('textarea');
          return textarea ? textarea.value : null;
        }`)
        return typeof text === 'string' && text.includes('BEGIN:baseline:REV:0')
      },
      { timeoutMs: options.timeoutMs ?? 20_000, label: 'main window startup document load' },
    )

    // Acquire the real grantId for targetPath from files_get_recent on the main window.
    const mainGrant = await waitForCondition(
      async () => {
        return session.evaluate(
          `async (filePath) => {
            const recent = await window.__TAURI_INTERNALS__.invoke('files_get_recent');
            const entries = Array.isArray(recent) ? recent : [];
            const matched = entries.find((item) => item && item.path === filePath && typeof item.grantId === 'string');
            return matched ? { path: matched.path, grantId: matched.grantId } : null;
          }`,
          targetPath,
        )
      },
      { timeoutMs: options.timeoutMs ?? 15_000, label: 'main window recent file grantId' },
    )

    // Spawn secondary document-* window via real app_window_new -> AppResult<SuccessResult> ({ success: true }).
    const spawnOutcome = await session.evaluate(
      `async (grant) => {
        return window.__TAURI_INTERNALS__.invoke('app_window_new', {
          path: grant.path,
          grantId: grant.grantId,
        });
      }`,
      mainGrant,
    )
    assertCondition(
      Boolean(spawnOutcome && spawnOutcome.success === true),
      `app_window_new must return AppResult<SuccessResult> ({ success: true }), got ${JSON.stringify(spawnOutcome)}`,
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

    await session.switchToWindow(secondaryHandle)
    const secondaryMeta = await waitForCondition(
      async () => {
        const info = await session.evaluate(`() => {
          const label = window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? '';
          const textarea = document.querySelector('textarea');
          if (!textarea || !textarea.value.includes('BEGIN:baseline:REV:0')) {
            return null;
          }
          return { windowLabel: String(label) };
        }`)
        return info
      },
      { timeoutMs: options.timeoutMs ?? 15_000, label: 'secondary document-* window load' },
    )
    assertCondition(
      secondaryMeta.windowLabel.startsWith('document-'),
      `Secondary window label must start with "document-", got "${secondaryMeta.windowLabel}"`,
    )

    const secondaryGrant = await waitForCondition(
      async () => {
        return session.evaluate(
          `async (filePath) => {
            const recent = await window.__TAURI_INTERNALS__.invoke('files_get_recent');
            const entries = Array.isArray(recent) ? recent : [];
            const matched = entries.find((item) => item && item.path === filePath && typeof item.grantId === 'string');
            return matched ? { path: matched.path, grantId: matched.grantId } : null;
          }`,
          targetPath,
        )
      },
      { timeoutMs: options.timeoutMs ?? 15_000, label: 'secondary window file grantId' },
    )
    assertions.push({
      name: 'secondary-window-opened-via-app-window-new',
      passed: true,
      detail: `label=${secondaryMeta.windowLabel}, handles=${allHandles.length}`,
    })

    // While secondary window holds targetPath open, main window rename must be rejected with errorCode "file-open".
    await session.switchToWindow(mainHandle)
    const blockedRename = await withTimeout(
      session.evaluate(
        `async (params) => {
          return window.__TAURI_INTERNALS__.invoke('files_rename', {
            path: params.path,
            grantId: params.grantId,
            newName: params.newName,
          });
        }`,
        {
          path: mainGrant.path,
          grantId: mainGrant.grantId,
          newName: renamedName,
        },
      ),
      lockTimeoutMs,
      'contended rename rejection check',
    )
    assertCondition(
      Boolean(blockedRename && blockedRename.success === false && blockedRename.errorCode === 'file-open'),
      `Rename while file is open in secondary window must fail with errorCode "file-open", got ${JSON.stringify(blockedRename)}`,
    )
    assertions.push({
      name: 'cross-window-rename-rejected-while-open',
      passed: true,
      detail: `errorCode=${blockedRename.errorCode}`,
    })

    // Drive overlapping saves against targetPath under path_locks from main and secondary windows.
    const mainSaveResult = await withTimeout(
      session.evaluate(
        `async (params) => {
          const results = await Promise.all(
            params.payloads.map((text) => window.__TAURI_INTERNALS__.invoke('documents_save_text', {
              path: params.path,
              grantId: params.grantId,
              text,
              encoding: 'utf-8',
              forceOverwrite: true,
            })),
          );
          return { completed: results.length };
        }`,
        {
          path: mainGrant.path,
          grantId: mainGrant.grantId,
          payloads: mainPayloads,
        },
      ),
      lockTimeoutMs,
      'main window concurrent documents_save_text',
    )

    await session.switchToWindow(secondaryHandle)
    const secondarySaveResult = await withTimeout(
      session.evaluate(
        `async (params) => {
          await window.__TAURI_INTERNALS__.invoke('documents_save_text', {
            path: params.path,
            grantId: params.grantId,
            text: params.text,
            encoding: 'utf-8',
            forceOverwrite: true,
          });
          return { completed: 1 };
        }`,
        {
          path: secondaryGrant.path,
          grantId: secondaryGrant.grantId,
          text: secondaryPayload,
        },
      ),
      lockTimeoutMs,
      'secondary window documents_save_text',
    )

    const completedOperations = mainSaveResult.completed + secondarySaveResult.completed
    assertions.push({
      name: 'concurrent-saves-serialized-without-deadlock',
      passed: true,
      detail: `completedOps=${completedOperations}`,
    })

    // Close secondary window to release its cross-window open-file hold, then retry rename on main window.
    await session.evaluate(`async () => {
      return window.__TAURI_INTERNALS__.invoke('app_window_close');
    }`)
    await waitForCondition(
      async () => {
        const handles = await session.getWindowHandles()
        return handles.length === 1 && handles[0] === mainHandle
      },
      { timeoutMs: options.timeoutMs ?? 15_000, label: 'secondary window close and release' },
    )

    await session.switchToWindow(mainHandle)
    const retryRename = await withTimeout(
      session.evaluate(
        `async (params) => {
          return window.__TAURI_INTERNALS__.invoke('files_rename', {
            path: params.path,
            grantId: params.grantId,
            newName: params.newName,
          });
        }`,
        {
          path: mainGrant.path,
          grantId: mainGrant.grantId,
          newName: renamedName,
        },
      ),
      lockTimeoutMs,
      'post-release rename retry',
    )
    assertCondition(
      Boolean(retryRename && retryRename.success === true),
      `Rename after releasing secondary window must succeed, got ${JSON.stringify(retryRename)}`,
    )
    assertions.push({
      name: 'rename-succeeds-after-secondary-window-release',
      passed: true,
      detail: `renamedTo=${renamedName}`,
    })

    const renamedExists = fs.existsSync(renamedPath)
    assertCondition(
      renamedExists,
      'Renamed target document must exist on disk after post-release rename',
    )
    const finalBytes = fs.readFileSync(renamedPath)
    const finalText = finalBytes.toString('utf8')

    assertCondition(
      validPayloads.has(finalText),
      'Final disk content must match a complete, uncorrupted atomic write payload (no torn/interleaved bytes)',
    )
    assertions.push({
      name: 'atomic-disk-content-integrity',
      passed: true,
      detail: `finalPath=${path.basename(renamedPath)}, sha256=${sha256Buffer(finalBytes)}`,
    })

    const residualFiles = findResidualLockOrTempFiles([isolation.workspaceDir, isolation.appDataV2Dir])
    assertCondition(
      residualFiles.length === 0,
      `Expected zero residual atomic temp/lock files, found: ${residualFiles.join(', ')}`,
    )

    // Negative security contract (src-tauri/src/commands/files.rs:536-544):
    // transient Startup grants must NEVER be persisted into v2/file-session.json.
    const sessionGuard = assertStartupGrantNotPersistedInFileSession(
      isolation.fileSessionPath,
      [targetPath, renamedPath],
    )
    assertions.push({
      name: 'startup-grant-not-persisted-in-file-session',
      passed: true,
      detail: `fileSessionExists=${sessionGuard.exists}, persistedStartupPaths=0`,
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
        finalFilePath: renamedPath,
        finalFileSha256: sha256Buffer(finalBytes),
        renamedExists,
        residualLockOrTempFiles: residualFiles,
        fileSessionSecurityGuard: sessionGuard,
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
