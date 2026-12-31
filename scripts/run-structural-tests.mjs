// Runs fast source-level and behavior regressions that do not need a browser.
//
// Source guards cover required API shapes; database-free unit cases exercise
// executable behavior that does not require E2E browser fixtures.
// To prevent a script from passing with zero executed assertions, every run
// gets the assertion-count loader (scripts/lib/structural-assert-loader.mjs),
// and a missing/zero STRUCTURAL_OK marker fails here even on exit code 0.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// node --import parses its argument as a URL; a bare C:\ path would parse
// with protocol 'c:'.
const assertRegister = pathToFileURL(
  path.join(root, 'scripts', 'lib', 'structural-assert-register.mjs'),
).href
const workerEntryPath = path.join(root, 'scripts', 'lib', 'structural-worker.mjs')

export const WORKER_MEMORY_BUDGET_BYTES = 512 * 1024 * 1024
export const DEFAULT_TIMEOUT_MS = 120_000
const ASSERTION_MARKER_RE = /STRUCTURAL_OK: (\d+) assertions/

// Static patterns that indicate a test script mutates process-wide loader
// hooks, installs React DevTools hooks before React loads, imports
// child_process to spawn subprocesses, registers process-level event
// listeners, or mounts live React DOM trees (which mutate module-level
// Zustand stores, Radix portals, and global DOM/document listeners) — all of
// which require a dedicated isolated Node process rather than a long-lived
// worker.
const ISOLATION_HAZARD_RE = /(?:\._load\b|\._resolveFilename\b|\._extensions\b|\bregisterHooks\b|\bmodule\.register\b|__REACT_DEVTOOLS_GLOBAL_HOOK__|['"](?:node:)?child_process['"]|\bprocess\.(?:on|once|addListener)\s*\(|['"]react-dom\/client['"]|\bcreateRoot\s*\()/

// Explicit isolation allowlist for scripts with cross-script module-level
// singleton or global state dependencies verified by order-permutation tests.
export const ISOLATED_TESTS = new Set([
  'test-agent-chat-keystroke-isolation.ts',
  'test-notepad-clipboard-paste.ts',
  'test-notepad-sanitization.ts',
  'test-pdf-worker-lifecycle.ts',
  'test-presentation-lazy-open-and-zip-cache.ts',
  'test-reload-cancel-lifecycle.ts',
  'test-structural-runner.mjs',
  'test-word-alternate-view-sanitize.ts',
])

// Longest-running scripts dispatched first to reduce tail idle time across
// the worker pool. Remaining scripts keep their original STRUCTURAL_TESTS order.
export const PRIORITY_SLOW_TESTS = [
  'test-pdf-save-undo.ts',
  'test-pdf-find-search.ts',
  'test-pdf-merge-extract-fidelity.ts',
  'test-text-editor-shell-menu-actions.mjs',
  'test-agent-chat-history-perf.ts',
  'test-provider-settings-perf.ts',
  'test-pdf-rotation-visibility-and-find.ts',
  'test-pdf-text-tool-layer-passthrough.ts',
  'test-pdf-multipage-selection.ts',
  'test-notepad-clipboard-paste.ts',
  'test-native-dialogs.ts',
  'test-pdf-edited-text-search-select.ts',
  'test-excel-print-controller.ts',
  'test-pdf-outline-and-links.ts',
  'test-file-tree-hover-windowing.mjs',
  'test-pdf-viewer-escape-undo.ts',
  'test-modal-dialog-focus.mjs',
  'test-editor-state-regressions.mjs',
  'test-excel-features-roundtrip.ts',
  'test-xlsx-import-bounds.ts',
  'test-editor-save-conflict.mjs',
  'test-bidirectional-dirty-state.mjs',
  'test-agent-model-picker-search.ts',
]

export const STRUCTURAL_TESTS = [
  'test-a11y-css-tokens-and-media.mjs',
  'test-a11y-live-region-and-popup-primitives.mjs',
  'test-agent-attachments.ts',
  'test-agent-chat-history-perf.ts',
  'test-agent-chat-keystroke-isolation.ts',
  'test-agent-config-dialog-effects.ts',
  'test-agent-config-dialog-scroll.mjs',
  'test-agent-markdown-streaming.ts',
  'test-agent-model-picker-search.ts',
  'test-agent-model-picker.ts',
  'test-agent-provider-and-ollama-perf.ts',
  'test-agent-reasoning-switch-and-cache-scope.ts',
  'test-agent-store-memory-bounds.ts',
  'test-agent-store-state.ts',
  'test-agent-stream-flush-and-restore.ts',
  'test-agent-turn-settlement.ts',
  'test-app-async-ipc-guards.mjs',
  'test-app-error-contract.ts',
  'test-bidirectional-dirty-state.mjs',
  'test-bottom-panel-drag-and-subscriptions.ts',
  'test-bottom-panel-output-and-height.ts',
  'test-centralized-zoom-shortcuts.mjs',
  'test-check-sensitive-data.mjs',
  'test-code-editor-wheel-zoom.ts',
  'test-code-editor-zoom-and-animations.ts',
  'test-code-file-tab-visuals.ts',
  'test-code-official-icons.mjs',
  'test-code-print-controller.ts',
  'test-collaboration-events-cap.ts',
  'test-collaboration-history-isolation.ts',
  'test-collaboration-stream-batching.ts',
  'test-command-contract-drift.ts',
  'test-ctrl-w-close-tab.mjs',
  'test-debug-console-batching-and-isolation.ts',
  'test-desktop-perf-stats.mjs',
  'test-desktop-smoke-harness.mjs',
  'test-dev-server-port.mjs',
  'test-dialog-reasoning-catalog-wizard-caches.ts',
  'test-document-tab-bar-layers-focus.mjs',
  'test-document-tab-displacement.ts',
  'test-document-tab-reorder.mjs',
  'test-document-zoom-context.mjs',
  'test-editor-command-bridge.mjs',
  'test-editor-preload-scheduling.mjs',
  'test-editor-save-conflict.mjs',
  'test-editor-state-regressions.mjs',
  'test-editor-store-equality.ts',
  'test-editor-zoom-standardization.ts',
  'test-engine-cache.mjs',
  'test-excel-array-match.mjs',
  'test-excel-autofilter-dollar-replacers.ts',
  'test-excel-autofilter-roundtrip.ts',
  'test-excel-canvas-transform-cache.ts',
  'test-excel-cut-paste-and-formula-shift.mjs',
  'test-excel-dark-color-preservation.mjs',
  'test-excel-defined-names-cse-errors.ts',
  'test-excel-defined-names-runtime.ts',
  'test-excel-delete-sheet-refs.ts',
  'test-excel-dirty-fingerprint.mjs',
  'test-excel-features-roundtrip.ts',
  'test-excel-fill-regressions.mjs',
  'test-excel-font-picker-search-pin.mjs',
  'test-excel-format-picker-width.mjs',
  'test-excel-formula-cycles-and-volatile.ts',
  'test-excel-formula-errors.ts',
  'test-excel-formula-recalc.ts',
  'test-excel-formula-semantics.ts',
  'test-excel-frame-scroll.mjs',
  'test-excel-live-resize.mjs',
  'test-excel-paste-and-ctrl-r.mjs',
  'test-excel-paste-type-roundtrip.ts',
  'test-excel-pdf-save-as-sync.ts',
  'test-excel-perf-hotpaths.ts',
  'test-excel-print-controller.ts',
  'test-excel-range-border-bounds.ts',
  'test-excel-rowcol-formula-scope.ts',
  'test-excel-save-conflict.ts',
  'test-excel-serial-date-epoch.ts',
  'test-excel-set-cell-value-roundtrip.ts',
  'test-excel-sheet-rename-formulas.ts',
  'test-excel-shortcuts-f4-zoom-reset.mjs',
  'test-excel-sort-regressions.mjs',
  'test-excel-style-roundtrip.ts',
  'test-excel-subtotal-hidden-rows.mjs',
  'test-excel-toolbar-selected-theme.mjs',
  'test-excel-toolbar-shortcuts.mjs',
  'test-excel-unicode-sheet-refs.ts',
  'test-excel-unsupported-charts.ts',
  'test-excel-update-cell-formula-literal.mjs',
  'test-excel-validation-dropdown-roundtrip.ts',
  'test-excel-viewport-lifecycle.ts',
  'test-excel-workbook-identity.ts',
  'test-file-cache-toctou-and-invalidation.ts',
  'test-file-hover-card-border.mjs',
  'test-file-list-row-hover-border.mjs',
  'test-file-tree-hover-windowing.mjs',
  'test-focus-refs-and-resize-cleanup.mjs',
  'test-generated-dto-tree.mjs',
  'test-grants-and-path.ts',
  'test-idle-animations-and-excel-scrim.ts',
  'test-idle-wakeup-elimination.ts',
  'test-ime-composition-guard.ts',
  'test-memory-tier-caches-and-observers.ts',
  'test-modal-dialog-focus.mjs',
  'test-modal-shortcut-isolation.ts',
  'test-monaco-action-disposal.ts',
  'test-monaco-lazy-languages.ts',
  'test-monaco-slim-entry.mjs',
  'test-monaco-workers-and-text-history.ts',
  'test-multi-tables.ts',
  'test-native-dialogs.ts',
  'test-native-menu-guard-and-sync.ts',
  'test-notepad-clipboard-paste.ts',
  'test-notepad-format-menu-compact.mjs',
  'test-notepad-menubar-narrow.mjs',
  'test-notepad-menubar.mjs',
  'test-notepad-popup-center-fit.mjs',
  'test-notepad-print-controller.ts',
  'test-notepad-remove-recent-updates.mjs',
  'test-notepad-sanitization.ts',
  'test-notepad-settings-no-wheel-zoom.mjs',
  'test-notepad-settings-overlay.mjs',
  'test-notepad-table-delete-edit.mjs',
  'test-notepad-table-newlines.mjs',
  'test-notepad-toolbar-language.mjs',
  'test-notepad-toolbar-no-document-zoom.mjs',
  'test-office-shortcuts-catalog.mjs',
  'test-office-shortcuts-dispatch.mjs',
  'test-office-shortcuts-listener.mjs',
  'test-ollama-cache-and-picker-catalog-sync.ts',
  'test-panel-collapse-icons.mjs',
  'test-panel-resize-drag-session.mjs',
  'test-path-disambiguation-and-history-guard.mjs',
  'test-pdf-a11y.mjs',
  'test-pdf-annotation-drag-raf.ts',
  'test-pdf-annotation-drag-rollback.ts',
  'test-pdf-annotation-incremental-index.ts',
  'test-pdf-annotation-relative-rotation.ts',
  'test-pdf-annotation-text-rotation-dom.mjs',
  'test-pdf-appearance-wrap.ts',
  'test-pdf-bridge-reregister-rollback.ts',
  'test-pdf-concurrent-save-dirty-sync.ts',
  'test-pdf-edited-text-search-select.ts',
  'test-pdf-encrypted-save-and-png-cap.ts',
  'test-pdf-find-search.ts',
  'test-pdf-font-lru-and-journal-checkpoint.ts',
  'test-pdf-font-normalization.ts',
  'test-pdf-hidden-cache-eviction.ts',
  'test-pdf-image-delete-clip-and-form.ts',
  'test-pdf-image-mime-and-signature.ts',
  'test-pdf-inline-edit-dom.ts',
  'test-pdf-memory-budgets.mjs',
  'test-pdf-merge-extract-fidelity.ts',
  'test-pdf-multipage-selection.ts',
  'test-pdf-normalize-rect.ts',
  'test-pdf-offscreen-rerender.ts',
  'test-pdf-organizer-thumbnails.ts',
  'test-pdf-outline-and-links.ts',
  'test-pdf-page-organization.ts',
  'test-pdf-page-visibility-perf.ts',
  'test-pdf-print-controller.ts',
  'test-pdf-quadpoints-overlay-and-selection.ts',
  'test-pdf-review-annotations.ts',
  'test-pdf-rotated-appearance.ts',
  'test-pdf-rotated-image-import.ts',
  'test-pdf-rotated-stamp.ts',
  'test-pdf-rotated-text-layer.ts',
  'test-pdf-rotation-visibility-and-find.ts',
  'test-pdf-save-undo.ts',
  'test-pdf-tab-restore-and-organizer.mjs',
  'test-pdf-text-alignment-batching.ts',
  'test-pdf-text-paragraphs.ts',
  'test-pdf-text-tool-layer-passthrough.ts',
  'test-pdf-two-page-navigation.ts',
  'test-pdf-update-geometry-ap.ts',
  'test-pdf-view-state-lru.mjs',
  'test-pdf-viewer-concurrent-user-edit.ts',
  'test-pdf-viewer-escape-undo.ts',
  'test-pdf-wheel-zoom-and-paging.ts',
  'test-pdf-wheel-zoom-and-toolbar-popup.mjs',
  'test-pdf-worker-lifecycle.ts',
  'test-pdf-zoom-scroll-anchor.ts',
  'test-pointer-drag-raf.mjs',
  'test-popover-modal-coordination.ts',
  'test-pptx-echarts-lazy-load.mjs',
  'test-pptx-renderer-tab-indent.mjs',
  'test-presentation-animation.ts',
  'test-presentation-inline-commit-lockout.mjs',
  'test-presentation-inline-field.mjs',
  'test-presentation-lazy-open-and-zip-cache.ts',
  'test-presentation-media-lru-and-abort.ts',
  'test-presentation-notes-pane.mjs',
  'test-presentation-open-and-outline.ts',
  'test-presentation-prepare-race.ts',
  'test-presentation-print-controller.ts',
  'test-presentation-rendering-perf.ts',
  'test-presentation-session-history.ts',
  'test-presentation-slide-reorder.mjs',
  'test-presentation-slides-bridge-identity.ts',
  'test-presentation-slides.ts',
  'test-presentation-spaces.ts',
  'test-presentation-stage-layout.ts',
  'test-presentation-thumbnail-lru.ts',
  'test-presentation-viewer-interactions.ts',
  'test-problems-view-coalesce-and-windowing.ts',
  'test-provider-catalog-cache.ts',
  'test-provider-logos-gate.mjs',
  'test-provider-settings-perf.ts',
  'test-recent-hover-details.mjs',
  'test-recent-hover-selection.mjs',
  'test-recovery-notices.ts',
  'test-reload-cancel-lifecycle.ts',
  'test-resizable-layout-drag-race.mjs',
  'test-resize-handle-scrollbar-hit-area.mjs',
  'test-resize-layout-raf-coalescing.mjs',
  'test-save-as-open-tab-guard.ts',
  'test-save-conflict-reload.ts',
  'test-session-cache-rate.ts',
  'test-shell-tab-identity-callbacks.mjs',
  'test-shortcut-settings-tab-navigation.mjs',
  'test-sidebar-collapsed-inert-and-aria.mjs',
  'test-structural-runner.mjs',
  'test-superdoc-cjk-justify-distribute.mjs',
  'test-superdoc-cjk-line-breaking.mjs',
  'test-superdoc-float-available-width.mjs',
  'test-superdoc-footnote-layout.mjs',
  'test-superdoc-gutter-and-mirror-margins.mjs',
  'test-superdoc-measure-cache.mjs',
  'test-superdoc-partial-row-pagination.mjs',
  'test-superdoc-rtl-alignment-and-tabs.mjs',
  'test-superdoc-ruby-and-symbol.mjs',
  'test-superdoc-script-fonts.mjs',
  'test-superdoc-section-break-parity.mjs',
  'test-superdoc-table-and-textbox-geometry.mjs',
  'test-superdoc-toc-layout-and-fields.mjs',
  'test-superdoc-widow-orphan-control.mjs',
  'test-sync-fortune-core-cjs.mjs',
  'test-system-fonts-cache.ts',
  'test-terminal-lifecycle.mjs',
  'test-terminal-resize-scheduling.mjs',
  'test-text-editor-ime-history.mjs',
  'test-text-editor-shell-menu-actions.mjs',
  'test-toolbar-popover-shortcut-controls.ts',
  'test-use-popover-scroll-focus.mjs',
  'test-window-events-lifecycle.ts',
  'test-word-agent-ops.ts',
  'test-word-alignment-policy.ts',
  'test-word-alternate-view-sanitize.ts',
  'test-word-color-picker.mjs',
  'test-word-dirty-state.ts',
  'test-word-dom-observers.mjs',
  'test-word-fit-zoom-active-page.mjs',
  'test-word-font-search.ts',
  'test-word-font-size-input.ts',
  'test-word-layout-no-clone.mjs',
  'test-word-lifecycle-leaks.ts',
  'test-word-memory-cleanup.ts',
  'test-word-page-stitch-settle.mjs',
  'test-word-plain-text-paste.ts',
  'test-word-print-controller.ts',
  'test-word-save-export-guard.ts',
  'test-word-save-lifecycle.ts',
  'test-word-toolbar-overflow-reflow.ts',
  'test-word-toolbar-overflow.mjs',
  'test-xlsx-export-fast-path.ts',
  'test-xlsx-import-bounds.ts',
]

const NEEDS_TSX = new Set([
  'test-a11y-live-region-and-popup-primitives.mjs',
  'test-app-async-ipc-guards.mjs',
  'test-bidirectional-dirty-state.mjs',
  'test-centralized-zoom-shortcuts.mjs',
  'test-code-official-icons.mjs',
  'test-document-tab-reorder.mjs',
  'test-document-zoom-context.mjs',
  'test-editor-command-bridge.mjs',
  'test-editor-save-conflict.mjs',
  'test-editor-state-regressions.mjs',
  'test-excel-dirty-fingerprint.mjs',
  'test-excel-shortcuts-f4-zoom-reset.mjs',
  'test-file-tree-hover-windowing.mjs',
  'test-focus-refs-and-resize-cleanup.mjs',
  'test-modal-dialog-focus.mjs',
  'test-notepad-menubar.mjs',
  'test-notepad-table-delete-edit.mjs',
  'test-notepad-table-newlines.mjs',
  'test-notepad-toolbar-language.mjs',
  'test-office-shortcuts-catalog.mjs',
  'test-office-shortcuts-dispatch.mjs',
  'test-office-shortcuts-listener.mjs',
  'test-path-disambiguation-and-history-guard.mjs',
  'test-pdf-a11y.mjs',
  'test-pdf-annotation-text-rotation-dom.mjs',
  'test-pdf-memory-budgets.mjs',
  'test-pdf-tab-restore-and-organizer.mjs',
  'test-pdf-view-state-lru.mjs',
  'test-pdf-wheel-zoom-and-toolbar-popup.mjs',
  'test-presentation-inline-commit-lockout.mjs',
  'test-presentation-inline-field.mjs',
  'test-presentation-notes-pane.mjs',
  'test-presentation-slide-reorder.mjs',
  'test-resize-layout-raf-coalescing.mjs',
  'test-shell-tab-identity-callbacks.mjs',
  'test-shortcut-settings-tab-navigation.mjs',
  'test-sidebar-collapsed-inert-and-aria.mjs',
  'test-text-editor-ime-history.mjs',
  'test-text-editor-shell-menu-actions.mjs',
  'test-use-popover-scroll-focus.mjs',
  'test-word-dom-observers.mjs',
  'test-word-fit-zoom-active-page.mjs',
  'test-word-layout-no-clone.mjs',
  'test-word-page-stitch-settle.mjs',
])

export function resolveConcurrency(options = {}) {
  const envValue = 'envValue' in options
    ? options.envValue
    : process.env.WAE_STRUCTURAL_CONCURRENCY
  const availableParallelism = options.availableParallelism ?? os.availableParallelism()
  const totalMemBytes = options.totalMemBytes ?? os.totalmem()

  if (envValue !== undefined) {
    const trimmed = String(envValue).trim()
    if (!/^[1-9]\d*$/.test(trimmed)) {
      throw new Error(
        `Invalid WAE_STRUCTURAL_CONCURRENCY=${JSON.stringify(envValue)}: expected a positive integer`,
      )
    }
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new Error(
        `Invalid WAE_STRUCTURAL_CONCURRENCY=${JSON.stringify(envValue)}: expected a safe positive integer`,
      )
    }
    return parsed
  }

  const cpuLimit = Math.max(1, Math.floor(availableParallelism))
  const memLimit = Math.max(1, Math.floor(totalMemBytes / WORKER_MEMORY_BUDGET_BYTES))
  return Math.max(1, Math.min(cpuLimit, memLimit))
}

export function orderTestsForPool(tests, priorityList = PRIORITY_SLOW_TESTS) {
  const testSet = new Set(tests)
  const seen = new Set()
  const ordered = []

  for (const name of priorityList) {
    if (testSet.has(name) && !seen.has(name)) {
      ordered.push(name)
      seen.add(name)
    }
  }
  for (const name of tests) {
    if (!seen.has(name)) {
      ordered.push(name)
      seen.add(name)
    }
  }
  return ordered
}

export function parseAssertionCount(stdout) {
  const marker = ASSERTION_MARKER_RE.exec(stdout)
  return marker ? Number(marker[1]) : 0
}

export function resolveCompileCacheDir(baseEnv = process.env, projectRoot = root, nodeVersion = process.version) {
  if (baseEnv?.WAE_DISABLE_COMPILE_CACHE === '1') {
    return null
  }
  const existing = baseEnv?.NODE_COMPILE_CACHE
  if (typeof existing === 'string' && existing.trim().length > 0) {
    return existing.trim()
  }
  return path.join(projectRoot, 'node_modules', '.cache', 'structural-compile-cache', nodeVersion)
}

export function buildWorkerEnv({
  baseEnv = process.env,
  concurrency,
  projectRoot = root,
} = {}) {
  const nextEnv = {
    ...baseEnv,
    TSX_TSCONFIG_PATH: path.join(projectRoot, 'tsconfig.web.json'),
  }
  if (concurrency !== undefined) {
    nextEnv.WAE_STRUCTURAL_CONCURRENCY = String(concurrency)
  }
  const cacheDir = resolveCompileCacheDir(baseEnv, projectRoot)
  if (cacheDir) {
    nextEnv.NODE_COMPILE_CACHE = cacheDir
  }
  return nextEnv
}

export function requiresIsolatedProcess(scriptPath, name, isolatedSet = ISOLATED_TESTS) {
  if (isolatedSet.has(name)) {
    return true
  }
  try {
    const source = fs.readFileSync(scriptPath, 'utf8')
    return ISOLATION_HAZARD_RE.test(source)
  } catch {
    return true
  }
}

export function buildNodeArgs(scriptPath, usesTsx) {
  // TS scripts: tsx must be registered BEFORE the assertion counter so the
  // counter's resolve hook stays outermost (multiple --import flags register
  // in order; the last one's hooks run first).
  return usesTsx
    ? ['--import', 'tsx', '--import', assertRegister, scriptPath]
    : ['--import', assertRegister, scriptPath]
}

export function buildLongLivedWorkerArgs() {
  return ['--import', 'tsx', '--import', assertRegister, workerEntryPath]
}

function classifyOutcome({
  name,
  exitCode,
  signal,
  timedOut,
  spawnError,
  stdout,
  stderr,
  assertionCount,
  timeoutMs,
  durationMs,
  mode,
  rssBytes,
}) {
  let passed = false
  let reason = null

  if (spawnError) {
    reason = `spawn error: ${spawnError.message}`
  } else if (timedOut) {
    reason = `timed out after ${timeoutMs}ms (SIGKILL)`
  } else if (signal) {
    reason = `terminated by signal ${signal}`
  } else if (exitCode !== 0) {
    reason = `exit ${exitCode}`
  } else if (assertionCount > 0) {
    passed = true
  } else {
    reason = 'no executed assertions detected (missing STRUCTURAL_OK marker)'
  }

  return {
    name,
    passed,
    assertionCount,
    exitCode,
    signal,
    timedOut,
    reason,
    stdout,
    stderr,
    durationMs,
    mode,
    rssBytes,
  }
}

export function runSingleStructuralTest({
  name,
  scriptPath,
  usesTsx,
  cwd = root,
  env = buildWorkerEnv(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  activeChildren,
}) {
  const nodeArgs = buildNodeArgs(scriptPath, usesTsx)
  const startedAt = performance.now()

  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    const child = spawn(process.execPath, nodeArgs, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    if (activeChildren) {
      activeChildren.add(child)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)

    function finish({ exitCode, signal, spawnError }) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (activeChildren) {
        activeChildren.delete(child)
      }

      const durationMs = performance.now() - startedAt
      const assertionCount = parseAssertionCount(stdout)

      resolve(classifyOutcome({
        name,
        exitCode,
        signal,
        timedOut,
        spawnError,
        stdout,
        stderr,
        assertionCount,
        timeoutMs,
        durationMs,
        mode: 'isolated',
        rssBytes: 0,
      }))
    }

    child.on('error', (spawnError) => {
      finish({ exitCode: null, signal: null, spawnError })
    })

    child.on('close', (exitCode, signal) => {
      finish({ exitCode, signal, spawnError: null })
    })
  })
}

class PooledWorkerSlot {
  constructor({ cwd, env, activeChildren, maxRssBytes }) {
    this.cwd = cwd
    this.env = env
    this.activeChildren = activeChildren
    this.maxRssBytes = maxRssBytes
    this.child = null
    this.readyPromise = null
    this.rawStdout = ''
    this.rawStderr = ''
    this.nextRunId = 1
  }

  ensureStarted() {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null && this.child.connected) {
      return this.readyPromise
    }
    this.destroy()

    const child = spawn(process.execPath, buildLongLivedWorkerArgs(), {
      cwd: this.cwd,
      env: this.env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    this.child = child
    this.rawStdout = ''
    this.rawStderr = ''
    if (this.activeChildren) {
      this.activeChildren.add(child)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      this.rawStdout += chunk
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      this.rawStderr += chunk
    })

    child.on('close', () => {
      if (this.activeChildren) {
        this.activeChildren.delete(child)
      }
      if (this.child === child) {
        this.child = null
        this.readyPromise = null
      }
    })

    this.readyPromise = new Promise((resolve, reject) => {
      const onReadyMessage = (msg) => {
        if (msg && msg.type === 'ready') {
          cleanup()
          resolve()
        }
      }
      const onError = (err) => {
        cleanup()
        reject(err)
      }
      const onClose = (code, signal) => {
        cleanup()
        reject(new Error(`structural worker exited before ready (code=${code}, signal=${signal}): ${this.rawStderr}`))
      }
      const cleanup = () => {
        child.off('message', onReadyMessage)
        child.off('error', onError)
        child.off('close', onClose)
      }
      child.on('message', onReadyMessage)
      child.on('error', onError)
      child.on('close', onClose)
    })

    return this.readyPromise
  }

  async run({ name, scriptPath, timeoutMs }) {
    const startedAt = performance.now()
    try {
      await this.ensureStarted()
    } catch (spawnError) {
      return classifyOutcome({
        name,
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: spawnError instanceof Error ? spawnError : new Error(String(spawnError)),
        stdout: this.rawStdout,
        stderr: this.rawStderr,
        assertionCount: 0,
        timeoutMs,
        durationMs: performance.now() - startedAt,
        mode: 'pooled',
        rssBytes: 0,
      })
    }

    const child = this.child
    const runId = this.nextRunId++
    this.rawStdout = ''
    this.rawStderr = ''

    return new Promise((resolve) => {
      let settled = false
      let timedOut = false

      const timer = setTimeout(() => {
        timedOut = true
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore if already exited.
        }
      }, timeoutMs)

      const cleanupListeners = () => {
        clearTimeout(timer)
        child.off('message', onMessage)
        child.off('error', onError)
        child.off('close', onClose)
      }

      const onMessage = (msg) => {
        if (!msg || msg.type !== 'result' || msg.id !== runId || settled) return
        settled = true
        cleanupListeners()

        const stdout = msg.stdout || this.rawStdout
        const stderr = msg.stderr || this.rawStderr
        const assertionCount = typeof msg.assertionCount === 'number'
          ? msg.assertionCount
          : parseAssertionCount(stdout)

        if (msg.recycle) {
          // Worker is exiting on its own after sending the IPC payload;
          // detach from this slot immediately so the next test gets a fresh worker.
          if (this.child === child) {
            this.child = null
            this.readyPromise = null
          }
        }

        resolve(classifyOutcome({
          name,
          exitCode: msg.exitCode,
          signal: null,
          timedOut: false,
          spawnError: null,
          stdout,
          stderr,
          assertionCount,
          timeoutMs,
          durationMs: performance.now() - startedAt,
          mode: 'pooled',
          rssBytes: msg.rssBytes ?? 0,
        }))
      }

      const onError = (spawnError) => {
        if (settled) return
        settled = true
        cleanupListeners()
        this.destroy()
        resolve(classifyOutcome({
          name,
          exitCode: null,
          signal: null,
          timedOut,
          spawnError,
          stdout: this.rawStdout,
          stderr: this.rawStderr,
          assertionCount: parseAssertionCount(this.rawStdout),
          timeoutMs,
          durationMs: performance.now() - startedAt,
          mode: 'pooled',
          rssBytes: 0,
        }))
      }

      const onClose = (exitCode, signal) => {
        if (settled) return
        settled = true
        cleanupListeners()
        if (this.child === child) {
          this.child = null
          this.readyPromise = null
        }
        resolve(classifyOutcome({
          name,
          exitCode,
          signal,
          timedOut,
          spawnError: null,
          stdout: this.rawStdout,
          stderr: this.rawStderr,
          assertionCount: parseAssertionCount(this.rawStdout),
          timeoutMs,
          durationMs: performance.now() - startedAt,
          mode: 'pooled',
          rssBytes: 0,
        }))
      }

      child.on('message', onMessage)
      child.on('error', onError)
      child.on('close', onClose)

      child.send({
        type: 'run',
        id: runId,
        scriptPath,
        maxRssBytes: this.maxRssBytes,
      })
    })
  }

  shutdown() {
    const child = this.child
    this.child = null
    this.readyPromise = null
    if (!child) return
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (child.connected) {
          child.send({ type: 'shutdown' })
        }
      } catch {
        // Fall through to kill.
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Ignore.
          }
        }
      }, 1_000)
      killTimer.unref()
    }
  }

  destroy() {
    const child = this.child
    this.child = null
    this.readyPromise = null
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore.
      }
    }
  }
}

function applyTestOrder(orderedTests, order) {
  if (order === 'reverse') {
    return [...orderedTests].reverse()
  }
  if (order === 'random') {
    const shuffled = [...orderedTests]
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
    }
    return shuffled
  }
  return orderedTests
}

export async function runStructuralTests({
  tests = STRUCTURAL_TESTS,
  scriptsDir = path.join(root, 'scripts'),
  needsTsxSet = NEEDS_TSX,
  priorityList = PRIORITY_SLOW_TESTS,
  isolatedSet = ISOLATED_TESTS,
  isolated = process.env.WAE_STRUCTURAL_ISOLATED === '1',
  order = 'default',
  concurrency = resolveConcurrency(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  workerMaxRssBytes = WORKER_MEMORY_BUDGET_BYTES,
  cwd = root,
  env = buildWorkerEnv({ concurrency }),
  quiet = false,
  registerSignalHandlers = true,
} = {}) {
  const startedAt = performance.now()
  const originalOrder = new Map(tests.map((name, index) => [name, index]))
  const orderedTests = applyTestOrder(orderTestsForPool(tests, priorityList), order)
  const results = new Array(tests.length)
  const activeChildren = new Set()
  const workerSlots = []
  let nextIndex = 0
  let abortedSignal = null

  function killActiveChildren(signal) {
    if (abortedSignal) return
    abortedSignal = signal
    for (const slot of workerSlots) {
      slot.destroy()
    }
    for (const child of activeChildren) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore already exited children.
      }
    }
  }

  const onSigInt = () => killActiveChildren('SIGINT')
  const onSigTerm = () => killActiveChildren('SIGTERM')

  if (registerSignalHandlers) {
    process.on('SIGINT', onSigInt)
    process.on('SIGTERM', onSigTerm)
  }

  try {
    const workerCount = Math.min(concurrency, orderedTests.length)
    const workers = Array.from({ length: workerCount }, async () => {
      const slot = isolated
        ? null
        : new PooledWorkerSlot({
            cwd,
            env,
            activeChildren,
            maxRssBytes: workerMaxRssBytes,
          })
      if (slot) {
        workerSlots.push(slot)
      }

      try {
        while (!abortedSignal) {
          const current = nextIndex++
          if (current >= orderedTests.length) {
            break
          }
          const name = orderedTests[current]
          const scriptPath = path.join(scriptsDir, name)
          const useIsolated = isolated || requiresIsolatedProcess(scriptPath, name, isolatedSet)

          let result
          if (useIsolated) {
            const usesTsx = name.endsWith('.ts') || needsTsxSet.has(name)
            result = await runSingleStructuralTest({
              name,
              scriptPath,
              usesTsx,
              cwd,
              env,
              timeoutMs,
              activeChildren,
            })
          } else {
            result = await slot.run({
              name,
              scriptPath,
              timeoutMs,
            })
          }

          const originalIdx = originalOrder.get(name)
          results[originalIdx] = result
          if (!quiet && result.passed) {
            console.log(`PASS ${result.name} (${result.assertionCount} assertions)`)
          }
        }
      } finally {
        if (slot) {
          slot.shutdown()
        }
      }
    })

    await Promise.all(workers)
  } finally {
    for (const slot of workerSlots) {
      slot.shutdown()
    }
    if (registerSignalHandlers) {
      process.off('SIGINT', onSigInt)
      process.off('SIGTERM', onSigTerm)
    }
  }

  const completedResults = results.filter(Boolean)
  const failed = completedResults.filter((r) => !r.passed)
  const passedCount = completedResults.length - failed.length
  const totalAssertions = completedResults.reduce(
    (sum, r) => sum + (r.passed ? r.assertionCount : 0),
    0,
  )
  const pooledCount = completedResults.filter((r) => r.mode === 'pooled').length
  const isolatedCount = completedResults.filter((r) => r.mode === 'isolated').length
  const peakWorkerRssBytes = completedResults.reduce(
    (max, r) => Math.max(max, r.rssBytes ?? 0),
    0,
  )
  const elapsedMs = performance.now() - startedAt

  if (!quiet) {
    const elapsedSec = (elapsedMs / 1000).toFixed(2)
    if (abortedSignal) {
      console.error(`\nAborted by ${abortedSignal} (${passedCount}/${tests.length} passed, ${elapsedSec}s)`)
    } else if (failed.length > 0) {
      console.error('')
      for (const failure of failed) {
        const output = `${failure.stdout}${failure.stderr}`
        console.error(
          output
            ? `FAIL ${failure.name}: ${failure.reason}\n${output}`
            : `FAIL ${failure.name}: ${failure.reason}`,
        )
      }
      console.error(
        `\n${failed.length}/${tests.length} structural tests failed (${passedCount} passed, ${totalAssertions} assertions, ${elapsedSec}s, concurrency=${concurrency}, pooled=${pooledCount}, isolated=${isolatedCount})`,
      )
    } else {
      console.log(
        `\n${tests.length} structural tests passed (${totalAssertions} assertions, ${elapsedSec}s, concurrency=${concurrency}, pooled=${pooledCount}, isolated=${isolatedCount})`,
      )
    }
  }

  return {
    passedCount,
    failedCount: failed.length,
    totalAssertions,
    elapsedMs,
    concurrency,
    pooledCount,
    isolatedCount,
    peakWorkerRssBytes,
    abortedSignal,
    results: completedResults,
    failed,
  }
}

export function parseCliArgs(argv) {
  let isolated = process.env.WAE_STRUCTURAL_ISOLATED === '1'
  let concurrencyOverride = undefined
  let order = 'default'

  for (const arg of argv) {
    if (arg === '--isolated') {
      isolated = true
    } else if (arg.startsWith('--concurrency=')) {
      concurrencyOverride = arg.slice('--concurrency='.length)
    } else if (arg.startsWith('--order=')) {
      const value = arg.slice('--order='.length)
      if (value !== 'default' && value !== 'reverse' && value !== 'random') {
        throw new Error(`Invalid --order=${JSON.stringify(value)}: expected default, reverse, or random`)
      }
      order = value
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  return { isolated, concurrencyOverride, order }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let concurrency
  let cli
  try {
    cli = parseCliArgs(process.argv.slice(2))
    concurrency = cli.concurrencyOverride !== undefined
      ? resolveConcurrency({ envValue: cli.concurrencyOverride })
      : resolveConcurrency()
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }

  const summary = await runStructuralTests({
    concurrency,
    isolated: cli.isolated,
    order: cli.order,
  })
  if (summary.abortedSignal) {
    const signalNum = os.constants.signals[summary.abortedSignal] ?? 1
    process.exit(128 + signalNum)
  }
  if (summary.failedCount > 0) {
    process.exit(1)
  }
}
