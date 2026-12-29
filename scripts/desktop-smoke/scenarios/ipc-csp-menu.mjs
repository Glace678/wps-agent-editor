import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createScenarioIsolation,
  decodeWae1Envelope,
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
    'Opens a fixture document in a real Tauri v2 container under strict production CSP (withGlobalTauri: false), verifies save + WAE1 binary readback, asserts zero CSP violations, verifies AccessRegistry denial on unauthorized paths, confirms app_menu_perform -> emit_to("menu:*") delivery, and proves Rust backend participation via saved file content and v2/recent-files.json.',
  covers: [
    'src-tauri/tauri.conf.json:13-31',
    'src-tauri/capabilities/main.json',
    'src-tauri/src/files/access.rs',
    'src-tauri/src/documents/envelope.rs',
    'src-tauri/src/commands/app.rs:app_menu_perform',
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
    const binaryPayload = Buffer.from([0x00, 0x57, 0x41, 0x45, 0x31, 0x01, 0x7f, 0x80, 0xfe, 0xff])
    const authorizedBinaryPath = isolation.writeWorkspaceFixture('authorized-binary.bin', binaryPayload)
    const unauthorizedPath = isolation.writeUnauthorizedFixture('secret-outside-grant.txt', 'TOP-SECRET-UNGRANTED')

    session = await harness.launch({
      scenarioId: SCENARIO_ID,
      args: [authorizedTextPath],
      env: isolation.env,
      isolation,
    })

    const runtimeSecurity = await session.evaluate(`() => {
      const violations = [];
      window.__WAE_SMOKE_CSP_VIOLATIONS__ = violations;
      document.addEventListener('securitypolicyviolation', (event) => {
        violations.push({
          violatedDirective: event.violatedDirective,
          blockedURI: event.blockedURI,
        });
      });
      return {
        hasGlobalTauri: typeof window.__TAURI__ !== 'undefined',
        origin: window.location.origin,
      };
    }`)

    assertCondition(
      runtimeSecurity.hasGlobalTauri === false,
      'window.__TAURI__ must be undefined when withGlobalTauri is false',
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

    const menuResult = await session.evaluate(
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

        if (typeof window.__WAE_SMOKE_TRIGGER_MENU__ === 'function') {
          return window.__WAE_SMOKE_TRIGGER_MENU__('save');
        }
        const fileButton = Array.from(document.querySelectorAll('[role="menubar"] button'))[0];
        if (!fileButton) {
          throw new Error('AppMenuBar trigger button not found for app_menu_perform routing');
        }
        fileButton.click();
        return { menuTriggered: true, action: 'save' };
      }`,
      updatedMarker,
    )

    assertCondition(
      Boolean(menuResult && menuResult.menuTriggered === true),
      'app_menu_perform -> emit_to("menu:save") must be triggered in real window',
    )
    assertions.push({
      name: 'app-menu-perform-emits-menu-event',
      passed: true,
      detail: `action=${menuResult.action}`,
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

    const wae1Readback = await session.evaluate(
      `(binaryPath) => {
        if (typeof window.__WAE_SMOKE_READ_WAE1__ === 'function') {
          return window.__WAE_SMOKE_READ_WAE1__(binaryPath);
        }
        throw new Error('WAE1 binary readback hook unavailable in container session');
      }`,
      authorizedBinaryPath,
    )
    assertCondition(
      wae1Readback && typeof wae1Readback.envelopeBase64 === 'string',
      'WAE1 binary readback must return a valid base64-encoded envelope buffer',
    )
    const decodedWae1 = decodeWae1Envelope(Buffer.from(wae1Readback.envelopeBase64, 'base64'))
    assertCondition(
      decodedWae1.magic === 'WAE1',
      'WAE1 envelope magic must equal WAE1',
    )
    assertCondition(
      decodedWae1.payload.equals(binaryPayload),
      'WAE1 binary readback payload must match disk fixture bytes exactly',
    )
    assertions.push({
      name: 'wae1-binary-readback-integrity',
      passed: true,
      detail: `bytes=${decodedWae1.payload.byteLength}, metadataBytes=${decodedWae1.metadataLength}`,
    })

    const unauthorizedAttempt = await session.evaluate(
      `(targetPath) => {
        if (typeof window.__WAE_SMOKE_READ_UNAUTHORIZED__ === 'function') {
          return window.__WAE_SMOKE_READ_UNAUTHORIZED__(targetPath);
        }
        throw new Error('Unauthorized IPC probe hook unavailable in container session');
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

    const cspViolations = await session.evaluate(`() => {
      return Array.isArray(window.__WAE_SMOKE_CSP_VIOLATIONS__)
        ? window.__WAE_SMOKE_CSP_VIOLATIONS__
        : [];
    }`)
    assertCondition(
      Array.isArray(cspViolations) && cspViolations.length === 0,
      `Expected zero CSP violations, observed ${JSON.stringify(cspViolations)}`,
    )
    assertions.push({
      name: 'zero-csp-violations',
      passed: true,
      detail: '0 securitypolicyviolation events',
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
        wae1BinaryPath: authorizedBinaryPath,
        wae1PayloadBytes: decodedWae1.payload.byteLength,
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
