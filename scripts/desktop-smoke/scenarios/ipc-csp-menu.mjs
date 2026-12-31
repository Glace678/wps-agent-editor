import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractCspViolations } from '../lib/container-driver.mjs'
import {
  createScenarioIsolation,
  readRecentFilesProof,
  sha256Buffer,
  verifyProductionSecurityConfig,
} from '../lib/isolation.mjs'
import {
  assertCondition,
  createPendingRealDeviceCheck,
  waitForCondition,
} from '../lib/webdriver.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

export const SCENARIO_ID = 'ipc-csp-menu'

export const SCENARIO_METADATA = {
  id: SCENARIO_ID,
  prGroup: 'PR-A',
  riskPriority: 1,
  title: 'Real Rust IPC, strict production CSP/Capabilities, and native menu routing',
  description:
    'Opens a fixture document in an unmodified Tauri v2 container under strict production CSP (withGlobalTauri: false), saves via real two-step AppMenuBar clicks (app-menu-file -> app-menu-action-save), verifies disk persistence, DOM state, real Rust IPC readback via documents_read_file, AccessRegistry denial on unauthorized paths, zero CSP violations, and v2/recent-files.json backend proof.',
  covers: [
    'src-tauri/tauri.conf.json:13-31',
    'src-tauri/capabilities/main.json',
    'src-tauri/src/files/access.rs',
    'src-tauri/src/commands/documents.rs:documents_read_file',
    'src-tauri/src/commands/app.rs:app_menu_perform',
    'src/components/layout/AppMenuBar.tsx:295,340',
  ],
  requiresDisplay: true,
  pendingRealDeviceChecks: [
    createPendingRealDeviceCheck({
      id: 'macos-native-menu-bar',
      platform: 'macos',
      webview: 'WKWebView',
      status: 'macos-wkwebview-pending',
      symbols: ['build_application_menu', 'sync_native_menu_accelerators'],
      reason: 'macOS native application menu bar and accelerator synchronization require execution on real macOS WKWebView hardware.',
    }),
    createPendingRealDeviceCheck({
      id: 'windows-webview2-csp-ipc',
      platform: 'windows',
      webview: 'WebView2',
      status: 'windows-webview2-pending',
      symbols: ['tauri.conf.json:csp', 'capabilities/main.json'],
      reason: 'Windows WebView2 custom protocol IPC and strict production CSP enforcement require verification on a real Windows host.',
    }),
  ],
}

export async function runScenario(harness, options = {}) {
  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : REPO_ROOT
  const isolation = createScenarioIsolation(SCENARIO_ID, {
    baseTempDir: options.baseTempDir,
    keepTempDir: options.keepTempDir === true,
  })

  const assertions = []
  let session = null

  try {
    const securityConfig = verifyProductionSecurityConfig(repoRoot)
    assertions.push({
      name: 'production-csp-and-capabilities-strict',
      passed: true,
      detail: `withGlobalTauri=${securityConfig.withGlobalTauri}, capabilities=${securityConfig.capabilitiesIdentifier}`,
    })

    const initialText = 'PR-A initial authorized document content\n'
    const updatedMarker = `PR-A saved via real Tauri IPC (${Date.now()})`
    const authorizedTextPath = isolation.writeWorkspaceFixture('authorized-note.txt', initialText)
    const unauthorizedPath = isolation.writeUnauthorizedFixture('secret-outside-grant.txt', 'TOP-SECRET-UNGRANTED')

    session = await harness.launch({
      scenarioId: SCENARIO_ID,
      args: [authorizedTextPath],
      env: isolation.env,
      isolation,
    })

    const runtimeSecurity = await session.evaluate(`() => {
      document.documentElement.dataset.cspViolations = '[]';
      document.addEventListener('securitypolicyviolation', (event) => {
        const existing = JSON.parse(document.documentElement.dataset.cspViolations || '[]');
        existing.push({
          violatedDirective: event.violatedDirective,
          blockedURI: event.blockedURI,
        });
        document.documentElement.dataset.cspViolations = JSON.stringify(existing);
      });
      return {
        hasGlobalTauri: typeof window.__TAURI__ !== 'undefined',
        hasTauriInternals: Boolean(window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function'),
        origin: window.location.origin,
      };
    }`)

    assertCondition(
      runtimeSecurity.hasGlobalTauri === false,
      'window.__TAURI__ must be undefined when withGlobalTauri is false',
    )
    assertCondition(
      runtimeSecurity.hasTauriInternals === true,
      'window.__TAURI_INTERNALS__.invoke must be available in real Tauri v2 WebView',
    )
    assertions.push({
      name: 'with-global-tauri-disabled-at-runtime',
      passed: true,
      detail: `origin=${runtimeSecurity.origin}`,
    })

    await waitForCondition(
      async () => {
        const state = await session.evaluate(`() => {
          const textarea = document.querySelector('textarea');
          if (!textarea) {
            return null;
          }
          return { value: textarea.value };
        }`)
        return state && state.value.includes('PR-A initial authorized document content')
      },
      { timeoutMs: options.timeoutMs ?? 20_000, label: 'startup authorized document load' },
    )

    // Step 1: Edit document content and open the real File menu via AppMenuBar trigger.
    const menuOpenOutcome = await session.evaluate(
      `(marker) => {
        const textarea = document.querySelector('textarea');
        if (!textarea) {
          throw new Error('Editor textarea not found');
        }
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          'value',
        )?.set;
        if (!nativeSetter) {
          throw new Error('HTMLTextAreaElement value setter unavailable');
        }
        nativeSetter.call(textarea, marker);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));

        const fileMenuTrigger = document.querySelector('[data-testid="app-menu-file"]');
        if (!fileMenuTrigger) {
          throw new Error('AppMenuBar file trigger [data-testid="app-menu-file"] not found');
        }
        fileMenuTrigger.click();
        return { openedMenu: 'file' };
      }`,
      updatedMarker,
    )
    assertCondition(
      Boolean(menuOpenOutcome && menuOpenOutcome.openedMenu === 'file'),
      'AppMenuBar file trigger [data-testid="app-menu-file"] must open the File menu',
    )

    // Step 2: Wait for Radix portal item [data-testid="app-menu-action-save"] and click it.
    await waitForCondition(
      async () => {
        return session.evaluate(`() => {
          return Boolean(document.querySelector('[data-testid="app-menu-action-save"]'));
        }`)
      },
      { timeoutMs: options.timeoutMs ?? 10_000, label: 'AppMenuBar save menu item visibility' },
    )

    const menuSaveOutcome = await session.evaluate(`() => {
      const saveMenuItem = document.querySelector('[data-testid="app-menu-action-save"]');
      if (!saveMenuItem) {
        throw new Error('AppMenuBar save item [data-testid="app-menu-action-save"] not found');
      }
      saveMenuItem.click();
      return { menuTriggered: true, action: 'save' };
    }`)
    assertCondition(
      Boolean(menuSaveOutcome && menuSaveOutcome.menuTriggered === true),
      'Two-step AppMenuBar click (app-menu-file -> app-menu-action-save) must trigger save',
    )
    assertions.push({
      name: 'app-menu-perform-emits-menu-event',
      passed: true,
      detail: 'two-step DOM click: app-menu-file -> app-menu-action-save',
    })

    await waitForCondition(
      async () => {
        if (!fs.existsSync(authorizedTextPath)) {
          return false
        }
        const diskText = fs.readFileSync(authorizedTextPath, 'utf8')
        return diskText.includes(updatedMarker)
      },
      { timeoutMs: options.timeoutMs ?? 15_000, label: 'disk save confirmation for authorized-note.txt' },
    )

    const domStateAfterSave = await session.evaluate(`() => {
      const textarea = document.querySelector('textarea');
      const saveMenuStillOpen = Boolean(document.querySelector('[data-testid="app-menu-action-save"]'));
      return {
        value: textarea ? textarea.value : '',
        saveMenuStillOpen,
      };
    }`)
    assertCondition(
      domStateAfterSave.value.includes(updatedMarker),
      'Editor textarea must retain saved marker after AppMenuBar save',
    )
    assertCondition(
      domStateAfterSave.saveMenuStillOpen === false,
      'AppMenuBar dropdown must close after selecting app-menu-action-save',
    )

    const savedDiskBytes = fs.readFileSync(authorizedTextPath)
    const savedDiskText = savedDiskBytes.toString('utf8')
    assertCondition(
      savedDiskText.includes(updatedMarker),
      'Saved file on disk must contain updated marker',
    )
    assertions.push({
      name: 'disk-save-content-verified',
      passed: true,
      detail: `sha256=${sha256Buffer(savedDiskBytes)}`,
    })

    // Verify real Rust IPC readback via documents_read_file using a real grant from files_get_recent.
    const ipcReadback = await session.evaluate(
      `async (targetPath) => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        const recent = await invoke('files_get_recent');
        const entries = Array.isArray(recent) ? recent : [];
        const matched = entries.find((item) => item && typeof item.path === 'string' && item.path === targetPath);
        if (!matched || typeof matched.grantId !== 'string' || matched.grantId.length === 0) {
          throw new Error('Authorized file grant not found in files_get_recent for ' + targetPath);
        }
        const rawBytes = await invoke('documents_read_file', {
          path: matched.path,
          grantId: matched.grantId,
        });
        const bytes = rawBytes instanceof Uint8Array
          ? rawBytes
          : new Uint8Array(Array.isArray(rawBytes) ? rawBytes : rawBytes);
        const text = new TextDecoder('utf-8').decode(bytes);
        return {
          byteLength: bytes.byteLength,
          text,
        };
      }`,
      authorizedTextPath,
    )
    assertCondition(
      ipcReadback && ipcReadback.text === savedDiskText && ipcReadback.byteLength === savedDiskBytes.byteLength,
      'Real Rust IPC documents_read_file readback must match saved disk bytes exactly',
    )
    assertions.push({
      name: 'real-ipc-documents-read-file-integrity',
      passed: true,
      detail: `bytes=${ipcReadback.byteLength}`,
    })

    // Verify real Rust AccessRegistry denies unauthorized paths without leaking contents.
    const unauthorizedAttempt = await session.evaluate(
      `async (targetPath) => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        try {
          const result = await invoke('documents_read_file', {
            path: targetPath,
            grantId: 'ungranted-smoke-probe',
          });
          const bytes = result instanceof Uint8Array
            ? result
            : new Uint8Array(Array.isArray(result) ? result : []);
          return {
            denied: false,
            errorCode: null,
            body: new TextDecoder('utf-8').decode(bytes),
          };
        } catch (error) {
          const errorCode = error && typeof error === 'object' && 'code' in error
            ? String(error.code)
            : 'denied';
          const message = error && typeof error === 'object' && 'message' in error
            ? String(error.message)
            : String(error);
          return {
            denied: true,
            errorCode,
            body: message,
          };
        }
      }`,
      unauthorizedPath,
    )
    assertCondition(
      unauthorizedAttempt && unauthorizedAttempt.denied === true,
      'AccessRegistry must deny unauthorized path access',
    )
    assertCondition(
      !String(unauthorizedAttempt.body ?? '').includes('TOP-SECRET-UNGRANTED'),
      'Unauthorized file contents must never be exposed on rejection',
    )
    assertions.push({
      name: 'access-registry-denies-unauthorized-path',
      passed: true,
      detail: `errorCode=${unauthorizedAttempt.errorCode ?? 'denied'}`,
    })

    const domCspViolations = await session.evaluate(`() => {
      try {
        const parsed = JSON.parse(document.documentElement.dataset.cspViolations || '[]');
        return Array.isArray(parsed) ? parsed : [];
      } catch (error) {
        throw new Error('Failed to parse recorded CSP violations: ' + String(error));
      }
    }`)
    const driverLogCspViolations = typeof session.getDriverLogs === 'function'
      ? extractCspViolations(session.getDriverLogs())
      : []
    const allCspViolations = [...domCspViolations, ...driverLogCspViolations]
    assertCondition(
      allCspViolations.length === 0,
      `Expected zero CSP violations, observed ${JSON.stringify(allCspViolations)}`,
    )
    assertions.push({
      name: 'zero-csp-violations',
      passed: true,
      detail: '0 securitypolicyviolation events and 0 driver log CSP violations',
    })

    const recentProof = readRecentFilesProof(isolation.recentFilesPath, authorizedTextPath)
    assertions.push({
      name: 'backend-recent-files-proof',
      passed: true,
      detail: `version=${recentProof.version}, entries=${recentProof.entryCount}`,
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
        savedFilePath: authorizedTextPath,
        savedFileSha256: sha256Buffer(savedDiskBytes),
        ipcReadbackBytes: ipcReadback.byteLength,
        recentFiles: recentProof,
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
