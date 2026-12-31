import fs from 'node:fs'
import {
  createScenarioIsolation,
  findResidualLockOrTempFiles,
  sha256Buffer,
} from '../lib/isolation.mjs'
import {
  assertCondition,
  createPendingRealDeviceCheck,
  waitForCondition,
} from '../lib/webdriver.mjs'

export const SCENARIO_ID = 'unsaved-close-guard'

export const SCENARIO_METADATA = {
  id: SCENARIO_ID,
  prGroup: 'PR-B',
  riskPriority: 2,
  title: 'Unsaved dirty-tab native CloseRequested interception and recovery',
  description:
    'Modifies an open document inside a real Tauri container to create a dirty tab, sends a native X11/Tauri CloseRequested signal, verifies the window stays open with SaveConfirmDialog active, verifies cancelling close preserves both process and unsaved edits, and verifies saving on close persists edits to disk, exits cleanly, and leaves zero residual lock/temp files.',
  covers: [
    'src-tauri/src/lib.rs:78-88,295-308',
    'src-tauri/src/window_guard.rs',
    'src/lib/use-native-close-guard.ts',
    'src/lightweight-office/components/SaveConfirmDialog.tsx',
  ],
  requiresDisplay: true,
  pendingRealDeviceChecks: [
    createPendingRealDeviceCheck({
      id: 'windows-webview2-close-guard',
      platform: 'windows',
      webview: 'WebView2',
      status: 'windows-webview2-pending',
      symbols: ['WindowEvent::CloseRequested', 'RunEvent::ExitRequested'],
      reason: 'Windows WM_CLOSE and taskbar close-group lifecycle require verification on a real Windows WebView2 host.',
    }),
    createPendingRealDeviceCheck({
      id: 'macos-wkwebview-quit-guard',
      platform: 'macos',
      webview: 'WKWebView',
      status: 'macos-wkwebview-pending',
      symbols: ['RunEvent::ExitRequested', 'RunEvent::Reopen'],
      reason: 'macOS Cmd+Q application quit guard and dock reopen behavior require verification on a real macOS WKWebView host.',
    }),
  ],
}

export async function runScenario(harness, options = {}) {
  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  const isolation = createScenarioIsolation(SCENARIO_ID, {
    baseTempDir: options.baseTempDir,
    keepTempDir: options.keepTempDir === true,
  })

  const assertions = []
  let session = null

  try {
    const initialContent = 'PR-B clean baseline content\n'
    const dirtyContent = `PR-B unsaved modification (${Date.now()})\n`
    const documentPath = isolation.writeWorkspaceFixture('dirty-close-guard.txt', initialContent)

    session = await harness.launch({
      scenarioId: SCENARIO_ID,
      args: [documentPath],
      env: isolation.env,
      isolation,
    })

    await waitForCondition(
      async () => {
        const state = await session.evaluate(`() => {
          const textarea = document.querySelector('textarea');
          return textarea ? textarea.value : null;
        }`)
        return typeof state === 'string' && state.includes('PR-B clean baseline content')
      },
      { timeoutMs: options.timeoutMs ?? 20_000, label: 'initial clean document load' },
    )

    await session.evaluate(
      `(nextText) => {
        const textarea = document.querySelector('textarea');
        if (!textarea) {
          throw new Error('Editor textarea not found for dirty edit');
        }
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          'value',
        )?.set;
        if (!nativeSetter) {
          throw new Error('HTMLTextAreaElement value setter unavailable');
        }
        nativeSetter.call(textarea, nextText);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      }`,
      dirtyContent,
    )

    const activeDisplay = session.display ?? session.env?.DISPLAY ?? null
    if (process.platform === 'linux') {
      assertCondition(
        typeof activeDisplay === 'string' && activeDisplay.trim().length > 0,
        'Managed Xvfb/X11 DISPLAY must be exposed on Linux before sending WM_DELETE_WINDOW via xdotool',
      )
    }

    await session.requestNativeClose()

    const dialogVisibleAfterFirstClose = await waitForCondition(
      async () => {
        return session.evaluate(`() => {
          const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
          return Boolean(dialog);
        }`)
      },
      { timeoutMs: options.timeoutMs ?? 10_000, label: 'SaveConfirmDialog after native CloseRequested' },
    )
    assertCondition(
      dialogVisibleAfterFirstClose === true,
      'SaveConfirmDialog must appear when native CloseRequested hits a dirty tab',
    )
    const aliveAfterFirstClose = await session.isAlive()
    assertCondition(
      aliveAfterFirstClose === true,
      'Tauri container process must remain alive when native CloseRequested is intercepted',
    )
    assertions.push({
      name: 'native-close-intercepted-on-dirty-tab',
      passed: true,
      detail: 'Window stayed alive and displayed SaveConfirmDialog',
    })

    await session.evaluate(`() => {
      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
      if (!dialog) {
        throw new Error('SaveConfirmDialog missing when cancelling close');
      }
      const buttons = dialog.querySelectorAll('footer button');
      const cancelButton = buttons[2];
      if (!cancelButton) {
        throw new Error('Cancel button missing in SaveConfirmDialog');
      }
      cancelButton.click();
    }`)

    await waitForCondition(
      async () => {
        const stillOpen = await session.evaluate(`() => {
          return Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'));
        }`)
        return stillOpen === false
      },
      { timeoutMs: options.timeoutMs ?? 10_000, label: 'SaveConfirmDialog dismissal after cancel' },
    )

    const aliveAfterCancel = await session.isAlive()
    assertCondition(aliveAfterCancel === true, 'Process must remain alive after cancelling close')
    const editorValueAfterCancel = await session.evaluate(`() => {
      const textarea = document.querySelector('textarea');
      return textarea ? textarea.value : '';
    }`)
    assertCondition(
      editorValueAfterCancel === dirtyContent,
      'Unsaved edits in editor must be preserved after cancelling close',
    )
    assertCondition(
      fs.readFileSync(documentPath, 'utf8') === initialContent,
      'Cancelling close must not overwrite disk file before save',
    )
    assertions.push({
      name: 'cancel-close-preserves-process-and-edits',
      passed: true,
      detail: 'Process remained alive, dirty buffer intact, disk untouched',
    })

    await session.requestNativeClose()

    await waitForCondition(
      async () => {
        return session.evaluate(`() => {
          return Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'));
        }`)
      },
      { timeoutMs: options.timeoutMs ?? 10_000, label: 'SaveConfirmDialog after second CloseRequested' },
    )

    await session.evaluate(`() => {
      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
      if (!dialog) {
        throw new Error('SaveConfirmDialog missing when confirming save-and-close');
      }
      const buttons = dialog.querySelectorAll('footer button');
      const saveButton = buttons[0];
      if (!saveButton) {
        throw new Error('Save button missing in SaveConfirmDialog');
      }
      saveButton.click();
    }`)

    const exitOutcome = await session.waitForExit(options.timeoutMs ?? 15_000)
    assertCondition(
      exitOutcome.exitCode === 0,
      `Expected clean exit code 0 after save-and-close, got ${exitOutcome.exitCode}`,
    )

    const finalDiskBytes = fs.readFileSync(documentPath)
    assertCondition(
      finalDiskBytes.toString('utf8') === dirtyContent,
      'Disk file must contain persisted edits after save-and-close',
    )
    const residualFiles = findResidualLockOrTempFiles([isolation.workspaceDir, isolation.appDataV2Dir])
    assertCondition(
      residualFiles.length === 0,
      `Expected zero residual lock/temp files after clean exit, found: ${residualFiles.join(', ')}`,
    )
    assertions.push({
      name: 'confirm-save-and-close-exits-cleanly-without-residual-locks',
      passed: true,
      detail: `exitCode=${exitOutcome.exitCode}, sha256=${sha256Buffer(finalDiskBytes)}`,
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
        display: activeDisplay,
        savedFilePath: documentPath,
        savedFileSha256: sha256Buffer(finalDiskBytes),
        exitCode: exitOutcome.exitCode,
        residualLockOrTempFiles: residualFiles,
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
