// Runs fast source-level and behavior regressions that do not need a browser.
//
// Source guards cover required API shapes; database-free unit cases exercise
// executable behavior that does not require E2E browser fixtures.
// To prevent a script from passing with zero executed assertions, every run
// gets the assertion-count loader (scripts/lib/structural-assert-loader.mjs),
// and a missing/zero STRUCTURAL_OK marker fails here even on exit code 0.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// node --import parses its argument as a URL; a bare C:\ path would parse
// with protocol 'c:'.
const assertRegister = pathToFileURL(
  path.join(root, 'scripts', 'lib', 'structural-assert-register.mjs'),
).href

export const STRUCTURAL_TESTS = [
  'test-a11y-live-region-and-popup-primitives.mjs',
  'test-agent-attachments.ts',
  'test-agent-chat-keystroke-isolation.ts',
  'test-agent-config-dialog-scroll.mjs',
  'test-agent-markdown-streaming.ts',
  'test-agent-model-picker-search.ts',
  'test-agent-model-picker.ts',
  'test-agent-provider-and-ollama-perf.ts',
  'test-agent-reasoning-switch-and-cache-scope.ts',
  'test-agent-store-memory-bounds.ts',
  'test-agent-store-state.ts',
  'test-agent-turn-settlement.ts',
  'test-app-error-contract.ts',
  'test-bottom-panel-drag-and-subscriptions.ts',
  'test-code-editor-zoom-and-animations.ts',
  'test-code-file-tab-visuals.ts',
  'test-collaboration-events-cap.ts',
  'test-collaboration-stream-batching.ts',
  'test-command-contract-drift.ts',
  'test-ctrl-w-close-tab.mjs',
  'test-dev-server-port.mjs',
  'test-document-tab-bar-layers-focus.mjs',
  'test-document-tab-displacement.ts',
  'test-document-tab-reorder.mjs',
  'test-document-zoom-context.mjs',
  'test-editor-preload-scheduling.mjs',
  'test-editor-save-conflict.mjs',
  'test-editor-state-regressions.mjs',
  'test-editor-zoom-standardization.ts',
  'test-engine-cache.mjs',
  'test-excel-array-match.mjs',
  'test-excel-autofilter-roundtrip.ts',
  'test-excel-canvas-transform-cache.ts',
  'test-excel-dark-color-preservation.mjs',
  'test-excel-dirty-fingerprint.mjs',
  'test-excel-features-roundtrip.ts',
  'test-excel-font-picker-search-pin.mjs',
  'test-excel-format-picker-width.mjs',
  'test-excel-formula-errors.ts',
  'test-excel-formula-recalc.ts',
  'test-excel-frame-scroll.mjs',
  'test-excel-live-resize.mjs',
  'test-excel-paste-and-ctrl-r.mjs',
  'test-excel-perf-hotpaths.ts',
  'test-excel-print-controller.ts',
  'test-excel-save-conflict.ts',
  'test-excel-shortcuts-f4-zoom-reset.mjs',
  'test-excel-sort-regressions.mjs',
  'test-excel-style-roundtrip.ts',
  'test-excel-toolbar-selected-theme.mjs',
  'test-excel-toolbar-shortcuts.mjs',
  'test-excel-unicode-sheet-refs.ts',
  'test-excel-unsupported-charts.ts',
  'test-excel-viewport-lifecycle.ts',
  'test-file-cache-toctou-and-invalidation.ts',
  'test-file-hover-card-border.mjs',
  'test-file-list-row-hover-border.mjs',
  'test-file-tree-hover-windowing.mjs',
  'test-generated-dto-tree.mjs',
  'test-grants-and-path.ts',
  'test-idle-wakeup-elimination.ts',
  'test-ime-composition-guard.ts',
  'test-memory-tier-caches-and-observers.ts',
  'test-modal-dialog-focus.mjs',
  'test-monaco-action-disposal.ts',
  'test-monaco-workers-and-text-history.ts',
  'test-notepad-clipboard-paste.ts',
  'test-notepad-format-menu-compact.mjs',
  'test-notepad-menubar.mjs',
  'test-notepad-menubar-narrow.mjs',
  'test-notepad-popup-center-fit.mjs',
  'test-notepad-remove-recent-updates.mjs',
  'test-notepad-sanitization.ts',
  'test-notepad-settings-no-wheel-zoom.mjs',
  'test-notepad-table-delete-edit.mjs',
  'test-notepad-table-newlines.mjs',
  'test-notepad-toolbar-language.mjs',
  'test-notepad-toolbar-no-document-zoom.mjs',
  // The scripts below import extensionless TS modules, so they run under tsx.
  'test-office-shortcuts-dispatch.mjs',
  'test-office-shortcuts-catalog.mjs',
  'test-office-shortcuts-listener.mjs',
  'test-panel-collapse-icons.mjs',
  'test-panel-resize-drag-session.mjs',
  'test-pdf-annotation-incremental-index.ts',
  'test-pdf-appearance-wrap.ts',
  'test-pdf-find-search.ts',
  'test-pdf-font-lru-and-journal-checkpoint.ts',
  'test-pdf-font-normalization.ts',
  'test-pdf-inline-edit-dom.ts',
  'test-pdf-memory-budgets.mjs',
  'test-pdf-normalize-rect.ts',
  'test-pdf-offscreen-rerender.ts',
  'test-pdf-page-visibility-perf.ts',
  'test-pdf-print-controller.ts',
  'test-pdf-rotated-appearance.ts',
  'test-pdf-rotated-image-import.ts',
  'test-pdf-rotated-stamp.ts',
  'test-pdf-save-undo.ts',
  'test-pdf-text-alignment-batching.ts',
  'test-pdf-text-paragraphs.ts',
  'test-pdf-two-page-navigation.ts',
  'test-pdf-update-geometry-ap.ts',
  'test-pdf-view-state-lru.mjs',
  'test-pdf-viewer-escape-undo.ts',
  'test-pdf-wheel-zoom-and-paging.ts',
  'test-pdf-wheel-zoom-and-toolbar-popup.mjs',
  'test-pdf-worker-lifecycle.ts',
  'test-pointer-drag-raf.mjs',
  'test-presentation-inline-field.mjs',
  'test-presentation-prepare-race.ts',
  'test-presentation-print-controller.ts',
  'test-presentation-rendering-perf.ts',
  'test-presentation-slides.ts',
  'test-presentation-spaces.ts',
  'test-presentation-stage-layout.ts',
  'test-presentation-thumbnail-lru.ts',
  'test-provider-catalog-cache.ts',
  'test-provider-settings-perf.ts',
  'test-recent-hover-details.mjs',
  'test-recent-hover-selection.mjs',
  'test-reload-cancel-lifecycle.ts',
  'test-resizable-layout-drag-race.mjs',
  'test-resize-handle-scrollbar-hit-area.mjs',
  'test-save-conflict-reload.ts',
  'test-session-cache-rate.ts',
  'test-superdoc-cjk-line-breaking.mjs',
  'test-superdoc-float-available-width.mjs',
  'test-superdoc-footnote-layout.mjs',
  'test-superdoc-measure-cache.mjs',
  'test-superdoc-rtl-alignment-and-tabs.mjs',
  'test-superdoc-script-fonts.mjs',
  'test-superdoc-section-break-parity.mjs',
  'test-superdoc-table-and-textbox-geometry.mjs',
  'test-superdoc-toc-layout-and-fields.mjs',
  'test-system-fonts-cache.ts',
  'test-terminal-lifecycle.mjs',
  'test-terminal-resize-scheduling.mjs',
  'test-text-editor-shell-menu-actions.mjs',
  'test-toolbar-popover-shortcut-controls.ts',
  'test-use-popover-scroll-focus.mjs',
  'test-window-events-lifecycle.ts',
  'test-word-agent-ops.ts',
  'test-word-dirty-state.ts',
  'test-word-dom-observers.mjs',
  'test-word-font-size-input.ts',
  'test-word-memory-cleanup.ts',
  'test-word-page-stitch-settle.mjs',
  'test-word-print-controller.ts',
  'test-word-save-export-guard.ts',
  'test-word-save-lifecycle.ts',
  'test-word-toolbar-overflow.mjs',
  'test-xlsx-import-bounds.ts',
]

const NEEDS_TSX = new Set([
  'test-a11y-live-region-and-popup-primitives.mjs',
  'test-document-tab-reorder.mjs',
  'test-document-zoom-context.mjs',
  'test-editor-save-conflict.mjs',
  'test-editor-state-regressions.mjs',
  'test-excel-dirty-fingerprint.mjs',
  'test-excel-shortcuts-f4-zoom-reset.mjs',
  'test-file-tree-hover-windowing.mjs',
  'test-modal-dialog-focus.mjs',
  'test-notepad-menubar.mjs',
  'test-notepad-table-newlines.mjs',
  'test-notepad-toolbar-language.mjs',
  'test-office-shortcuts-catalog.mjs',
  'test-office-shortcuts-dispatch.mjs',
  'test-office-shortcuts-listener.mjs',
  'test-pdf-memory-budgets.mjs',
  'test-pdf-view-state-lru.mjs',
  'test-pdf-wheel-zoom-and-toolbar-popup.mjs',
  'test-presentation-inline-field.mjs',
  'test-text-editor-shell-menu-actions.mjs',
  'test-use-popover-scroll-focus.mjs',
  'test-word-dom-observers.mjs',
  'test-word-page-stitch-settle.mjs',
])
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failed = []
  for (const name of STRUCTURAL_TESTS) {
    const script = path.join(root, 'scripts', name)
    const usesTsx = name.endsWith('.ts') || NEEDS_TSX.has(name)
    // TS scripts: tsx must be registered BEFORE the assertion counter so the
    // counter's resolve hook stays outermost (multiple --import flags register
    // in order; the last one's hooks run first).
    const nodeArgs = usesTsx
      ? ['--import', 'tsx', '--import', assertRegister, script]
      : ['--import', assertRegister, script]
    const result = spawnSync(process.execPath, nodeArgs, {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, TSX_TSCONFIG_PATH: path.join(root, 'tsconfig.web.json') },
      timeout: 120_000,
      killSignal: 'SIGKILL',
    })
    // B5: require an executed-assertion marker regardless of the exit code.
    const marker = /STRUCTURAL_OK: (\d+) assertions/.exec(result.stdout)
    const assertionCount = marker ? Number(marker[1]) : 0
    if (result.error) {
      failed.push(name)
      console.error(`FAIL ${name}: spawn error: ${result.error.message}\n${result.stdout}${result.stderr}`)
    } else if (result.status === 0 && assertionCount > 0) {
      console.log(`PASS ${name} (${assertionCount} assertions)`)
    } else {
      failed.push(name)
      const reason = result.status !== 0
        ? `exit ${result.status}`
        : 'no executed assertions detected (missing STRUCTURAL_OK marker)'
      console.error(`FAIL ${name}: ${reason}\n${result.stdout}${result.stderr}`)
    }
  }
  if (failed.length) {
    console.error(`\n${failed.length}/${STRUCTURAL_TESTS.length} structural tests failed`)
    process.exit(1)
  }
  console.log(`\n${STRUCTURAL_TESTS.length} structural tests passed`)
}
