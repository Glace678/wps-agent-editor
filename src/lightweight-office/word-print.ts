import type { SuperDocInstance } from '@superdoc-dev/react'
import { findWordScrollContainer } from './components/WordDocumentLayout'
import {
  resolvePresentationEditor,
  type VirtualizationOptionsLike,
} from './components/WordPageStitch'
import { bindPrintMediaLifecycle } from './utils/print-media-lifecycle'
import {
  cleanupDynamicPageRules,
  injectDynamicPageRules as injectSharedDynamicPageRules,
  isPrintMediaActive,
  roundPageDimension,
  type PrintPageSizeTarget,
  type SavedPageRuleAssignment,
} from './print-page-rules'

type WordLayoutMode = 'vertical' | 'horizontal' | 'book'

interface SavedPrintState {
  layoutMode: WordLayoutMode
  virtualization: VirtualizationOptionsLike | null
  scrollTop: number
  scrollLeft: number
  changed: boolean
  styleEl: HTMLStyleElement | null
  pageAssignments: SavedPageRuleAssignment[]
}

export interface WordPrintController {
  prepareForPrint: () => boolean
  restoreAfterPrint: () => void
  triggerPrint: () => void
  dispose: () => void
}

const PRINT_PAGE_STYLE_ATTR = 'data-word-print-page-rules'
const NAMED_PAGE_PREFIX = 'wae-word-page-'
/** Safety timeout to restore virtualization if afterprint/focus/visibility never fire. */
export const POST_DIALOG_RECOVERY_TIMEOUT_MS = 60_000

function parseCssPx(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const match = /^([0-9]+(?:\.[0-9]+)?)(px|pt|mm|cm|in)$/i.exec(trimmed)
  if (!match) return null
  const value = Number.parseFloat(match[1])
  if (!Number.isFinite(value) || value <= 0) return null
  switch (match[2].toLowerCase()) {
    case 'px':
      return value
    case 'in':
      return value * 96
    case 'pt':
      return (value * 96) / 72
    case 'mm':
      return (value * 96) / 25.4
    case 'cm':
      return (value * 96) / 2.54
    default:
      return null
  }
}

function readPageSizePx(pageEl: HTMLElement): { width: number; height: number } | null {
  let width = parseCssPx(pageEl.style.width)
  let height = parseCssPx(pageEl.style.height)
  if (width === null || height === null) {
    if (width === null && pageEl.offsetWidth > 0) width = pageEl.offsetWidth
    if (height === null && pageEl.offsetHeight > 0) height = pageEl.offsetHeight
  }
  if (width === null || height === null) {
    const rect = pageEl.getBoundingClientRect()
    if (width === null && rect.width > 0) width = rect.width
    if (height === null && rect.height > 0) height = rect.height
  }
  if (!width || !height || !Number.isFinite(width) || !Number.isFinite(height)) {
    return null
  }
  // Round up to 0.01px so sub-pixel truncation in print layout never overflows
  // a rendered page onto an extra blank sheet.
  return {
    width: roundPageDimension(width),
    height: roundPageDimension(height),
  }
}

function injectDynamicPageRules(root: HTMLElement | null): {
  styleEl: HTMLStyleElement | null
  pageAssignments: SavedPageRuleAssignment[]
} {
  if (!root || typeof document === 'undefined') {
    return { styleEl: null, pageAssignments: [] }
  }

  const pageElements = Array.from(root.querySelectorAll<HTMLElement>('.superdoc-page'))
  if (pageElements.length === 0) {
    return { styleEl: null, pageAssignments: [] }
  }

  const items: PrintPageSizeTarget[] = []
  for (const pageEl of pageElements) {
    const size = readPageSizePx(pageEl)
    if (!size) continue
    items.push({ element: pageEl, width: size.width, height: size.height })
  }

  const { styleEl, pageAssignments } = injectSharedDynamicPageRules({
    items,
    unit: 'px',
    styleAttr: PRINT_PAGE_STYLE_ATTR,
    namedPagePrefix: NAMED_PAGE_PREFIX,
  })
  return { styleEl, pageAssignments }
}

/**
 * Coordinates SuperDoc page virtualization and dynamic CSS `@page` rules with
 * browser printing.
 *
 * SuperDoc mounts only a sliding window of pages in vertical mode (default
 * window=5, overscan=1), which leaves off-screen pages missing from print and
 * print-to-PDF output. Before printing (via Ctrl+P, File -> Print, native
 * beforeprint, or print media emulation), this controller temporarily disables
 * virtualization in vertical layout without mutating document content or
 * creating ProseMirror undo transactions, injects scoped `@page` rules matching
 * each rendered page's dimensions/orientation, and restores the exact prior
 * virtualization config, layout mode, scroll offset, and page styles on
 * afterprint, print-media exit, or post-dialog focus/visibility recovery.
 */
export function createWordPrintController(options: {
  getSuperdoc: () => SuperDocInstance | null
  getRoot: () => HTMLElement | null
  postDialogRecoveryTimeoutMs?: number
}): WordPrintController {
  let savedState: SavedPrintState | null = null
  let pendingRaf: number | null = null
  let recoveryAttached = false
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  let printRequestToken = 0
  const recoveryTimeoutMs =
    typeof options.postDialogRecoveryTimeoutMs === 'number' &&
    Number.isFinite(options.postDialogRecoveryTimeoutMs) &&
    options.postDialogRecoveryTimeoutMs > 0
      ? options.postDialogRecoveryTimeoutMs
      : POST_DIALOG_RECOVERY_TIMEOUT_MS

  const clearPendingRaf = () => {
    if (pendingRaf !== null) {
      window.cancelAnimationFrame(pendingRaf)
      pendingRaf = null
    }
  }

  const clearRecoveryTimer = () => {
    if (recoveryTimer !== null) {
      clearTimeout(recoveryTimer)
      recoveryTimer = null
    }
  }

  const scheduleRecoveryTimer = () => {
    clearRecoveryTimer()
    if (!recoveryAttached || disposed || savedState === null) return
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null
      if (disposed || savedState === null) return
      if (isPrintMediaActive()) {
        scheduleRecoveryTimer()
        return
      }
      restoreAfterPrint()
    }, recoveryTimeoutMs)
  }

  const onPostDialogRecovery = () => {
    if (disposed || savedState === null) return
    if (isPrintMediaActive()) {
      scheduleRecoveryTimer()
      return
    }
    restoreAfterPrint()
  }

  const onRecoveryActivity = () => {
    if (!recoveryAttached || disposed || savedState === null) return
    scheduleRecoveryTimer()
  }

  const onVisibilityRecovery = () => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      onRecoveryActivity()
      return
    }
    onPostDialogRecovery()
  }

  const detachPostDialogRecovery = () => {
    clearRecoveryTimer()
    if (!recoveryAttached) return
    recoveryAttached = false
    window.removeEventListener('focus', onPostDialogRecovery)
    window.removeEventListener('blur', onRecoveryActivity)
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityRecovery)
    }
  }

  const attachPostDialogRecovery = () => {
    if (recoveryAttached || disposed || savedState === null) return
    recoveryAttached = true
    window.addEventListener('focus', onPostDialogRecovery)
    window.addEventListener('blur', onRecoveryActivity)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityRecovery)
    }
    scheduleRecoveryTimer()
  }

  const prepareForPrint = (): boolean => {
    if (disposed) return false
    detachPostDialogRecovery()
    if (savedState !== null) return true

    const superdoc = options.getSuperdoc()
    if (!superdoc) return false
    const presentation = resolvePresentationEditor(superdoc)
    if (!presentation?.setLayoutMode || !presentation.getLayoutOptions) return false

    if (presentation.isProgressiveLayoutPending?.()) {
      void presentation.ensureLayoutComplete?.()
    }

    const layoutOptions = presentation.getLayoutOptions()
    const layoutMode: WordLayoutMode = layoutOptions?.layoutMode ?? 'vertical'
    const virtualization = layoutOptions?.virtualization
    const hasVirtualizationObject = Boolean(virtualization && typeof virtualization === 'object')
    const isVirtualized = Boolean(hasVirtualizationObject && virtualization?.enabled)
    const root = options.getRoot()
    const scrollEl = findWordScrollContainer(root)
    const scrollTop = scrollEl?.scrollTop ?? 0
    const scrollLeft = scrollEl?.scrollLeft ?? 0
    const savedVirtualization = hasVirtualizationObject ? { ...virtualization } : null

    let changed = false
    let mutatedVirtualization = false
    let mutatedLayoutMode = false
    try {
      if (layoutMode === 'vertical' && isVirtualized) {
        // SuperDoc's setLayoutMode early-returns on same mode; bouncing through
        // horizontal resets the painter and sets virtualization.enabled = false.
        presentation.setLayoutMode('horizontal')
        mutatedLayoutMode = true
        const live = presentation.getLayoutOptions()?.virtualization
        if (live && typeof live === 'object') {
          live.enabled = false
          mutatedVirtualization = true
        }
        presentation.setLayoutMode('vertical', { restoreVirtualization: false })
        changed = true
      } else if (layoutMode !== 'vertical') {
        const live = presentation.getLayoutOptions()?.virtualization
        if (live && typeof live === 'object') {
          live.enabled = false
          mutatedVirtualization = true
        }
        presentation.setLayoutMode('vertical', { restoreVirtualization: false })
        mutatedLayoutMode = true
        changed = true
      }
    } catch (err) {
      console.warn('[WordPrint] Failed to expand virtualized pages before print:', err)
      try {
        if (mutatedVirtualization && savedVirtualization) {
          const live = presentation.getLayoutOptions()?.virtualization
          if (live && typeof live === 'object') {
            Object.assign(live, savedVirtualization)
          }
        }
        if (mutatedLayoutMode || presentation.getLayoutOptions()?.layoutMode !== layoutMode) {
          presentation.setLayoutMode(layoutMode)
        }
      } catch (rollbackErr) {
        console.warn('[WordPrint] Failed to roll back print layout state:', rollbackErr)
      }
      return false
    }

    const { styleEl, pageAssignments } = injectDynamicPageRules(root)

    savedState = {
      layoutMode,
      virtualization: savedVirtualization,
      scrollTop,
      scrollLeft,
      changed,
      styleEl,
      pageAssignments,
    }
    return true
  }

  const restoreAfterPrint = () => {
    detachPostDialogRecovery()
    const state = savedState
    if (!state) return
    savedState = null

    cleanupDynamicPageRules(state.styleEl, state.pageAssignments)

    if (!state.changed) return

    const superdoc = options.getSuperdoc()
    const presentation = superdoc ? resolvePresentationEditor(superdoc) : null
    if (!presentation?.setLayoutMode || !presentation.getLayoutOptions) return

    try {
      if (state.layoutMode === 'vertical' && state.virtualization?.enabled) {
        presentation.setLayoutMode('horizontal')
        const live = presentation.getLayoutOptions()?.virtualization
        if (live && typeof live === 'object') {
          Object.assign(live, state.virtualization)
        }
        presentation.setLayoutMode('vertical')
      } else if (state.layoutMode !== 'vertical') {
        // Restore prior virtualization config before switching back to book/horizontal
        // so returning to vertical mode later never leaves virtualization stuck disabled.
        const live = presentation.getLayoutOptions()?.virtualization
        if (live && typeof live === 'object' && state.virtualization) {
          Object.assign(live, state.virtualization)
        }
        presentation.setLayoutMode(state.layoutMode)
      }
    } catch (err) {
      console.warn('[WordPrint] Failed to restore virtualization after print:', err)
    }

    const scrollEl = findWordScrollContainer(options.getRoot())
    if (scrollEl) {
      scrollEl.scrollTop = state.scrollTop
      scrollEl.scrollLeft = state.scrollLeft
    }
  }

  const executePrint = () => {
    if (disposed) {
      return
    }
    clearPendingRaf()
    detachPostDialogRecovery()
    prepareForPrint()
    pendingRaf = window.requestAnimationFrame(() => {
      pendingRaf = null
      if (disposed) {
        return
      }
      let printThrew = false
      try {
        window.print()
      } catch (err) {
        printThrew = true
        console.warn('[WordPrint] window.print() failed:', err)
      } finally {
        if (printThrew) {
          restoreAfterPrint()
        } else if (!disposed && savedState !== null) {
          attachPostDialogRecovery()
        }
      }
    })
  }

  const triggerPrint = () => {
    if (disposed) {
      return
    }
    printRequestToken += 1
    const token = printRequestToken
    const superdoc = options.getSuperdoc()
    const presentation = superdoc ? resolvePresentationEditor(superdoc) : null
    if (presentation?.isProgressiveLayoutPending?.() && presentation.ensureLayoutComplete) {
      void presentation
        .ensureLayoutComplete()
        .catch((err) => {
          console.warn('[WordPrint] Failed while waiting for progressive layout completion:', err)
        })
        .finally(() => {
          if (disposed || token !== printRequestToken) {
            return
          }
          executePrint()
        })
      return
    }
    executePrint()
  }

  const unbindPrintMedia = bindPrintMediaLifecycle({
    onEnterPrint: prepareForPrint,
    onExitPrint: restoreAfterPrint,
  })

  const dispose = () => {
    if (disposed) return
    disposed = true
    printRequestToken += 1
    clearPendingRaf()
    detachPostDialogRecovery()
    unbindPrintMedia()
    restoreAfterPrint()
  }

  return {
    prepareForPrint,
    restoreAfterPrint,
    triggerPrint,
    dispose,
  }
}
