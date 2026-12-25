import type { SuperDocInstance } from '@superdoc-dev/react'
import { findWordScrollContainer } from './components/WordDocumentLayout'
import {
  resolvePresentationEditor,
  type VirtualizationOptionsLike,
} from './components/WordPageStitch'

type WordLayoutMode = 'vertical' | 'horizontal' | 'book'

interface SavedPrintState {
  layoutMode: WordLayoutMode
  virtualization: VirtualizationOptionsLike | null
  scrollTop: number
  scrollLeft: number
  changed: boolean
}

export interface WordPrintController {
  prepareForPrint: () => boolean
  restoreAfterPrint: () => void
  triggerPrint: () => void
  dispose: () => void
}

const FALLBACK_RESTORE_MS = 1000

function isPrintMediaActive(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('print').matches
  } catch {
    return false
  }
}

/**
 * Coordinates SuperDoc page virtualization with browser printing.
 *
 * SuperDoc mounts only a sliding window of pages in vertical mode (default
 * window=5, overscan=1), which leaves off-screen pages missing from print and
 * print-to-PDF output. Before printing (via Ctrl+P, File -> Print, native
 * beforeprint, or print media emulation), this controller temporarily disables
 * virtualization in vertical layout without mutating document content or
 * creating ProseMirror undo transactions, then restores the exact prior
 * virtualization config, layout mode, and scroll offset on afterprint (with a
 * fallback timeout if a print dialog cancels silently).
 */
export function createWordPrintController(options: {
  getSuperdoc: () => SuperDocInstance | null
  getRoot: () => HTMLElement | null
}): WordPrintController {
  let savedState: SavedPrintState | null = null
  let pendingRaf: number | null = null
  let fallbackTimer: number | null = null
  let disposed = false

  const clearFallbackTimer = () => {
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer)
      fallbackTimer = null
    }
  }

  const clearPendingRaf = () => {
    if (pendingRaf !== null) {
      window.cancelAnimationFrame(pendingRaf)
      pendingRaf = null
    }
  }

  const prepareForPrint = (): boolean => {
    if (disposed) return false
    clearFallbackTimer()
    if (savedState !== null) return true

    const superdoc = options.getSuperdoc()
    if (!superdoc) return false
    const presentation = resolvePresentationEditor(superdoc)
    if (!presentation?.setLayoutMode || !presentation.getLayoutOptions) return false

    const layoutOptions = presentation.getLayoutOptions()
    const layoutMode: WordLayoutMode = layoutOptions?.layoutMode ?? 'vertical'
    const virtualization = layoutOptions?.virtualization
    const hasVirtualizationObject = Boolean(virtualization && typeof virtualization === 'object')
    const isVirtualized = Boolean(hasVirtualizationObject && virtualization?.enabled)
    const scrollEl = findWordScrollContainer(options.getRoot())
    const scrollTop = scrollEl?.scrollTop ?? 0
    const scrollLeft = scrollEl?.scrollLeft ?? 0
    const savedVirtualization = hasVirtualizationObject ? { ...virtualization } : null

    let changed = false
    try {
      if (layoutMode === 'vertical' && isVirtualized) {
        // SuperDoc's setLayoutMode early-returns on same mode; bouncing through
        // horizontal resets the painter and sets virtualization.enabled = false.
        presentation.setLayoutMode('horizontal')
        const live = presentation.getLayoutOptions()?.virtualization
        if (live && typeof live === 'object') {
          live.enabled = false
        }
        presentation.setLayoutMode('vertical')
        changed = true
      } else if (layoutMode !== 'vertical') {
        const live = presentation.getLayoutOptions()?.virtualization
        if (live && typeof live === 'object') {
          live.enabled = false
        }
        presentation.setLayoutMode('vertical')
        changed = true
      }
    } catch (err) {
      console.warn('[WordPrint] Failed to expand virtualized pages before print:', err)
      return false
    }

    savedState = {
      layoutMode,
      virtualization: savedVirtualization,
      scrollTop,
      scrollLeft,
      changed,
    }
    return true
  }

  const restoreAfterPrint = () => {
    clearFallbackTimer()
    const state = savedState
    if (!state) return
    savedState = null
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

  const scheduleFallbackRestore = () => {
    clearFallbackTimer()
    fallbackTimer = window.setTimeout(() => {
      fallbackTimer = null
      if (disposed || isPrintMediaActive()) return
      restoreAfterPrint()
    }, FALLBACK_RESTORE_MS)
  }

  const triggerPrint = () => {
    if (disposed) return
    clearPendingRaf()
    clearFallbackTimer()
    prepareForPrint()
    pendingRaf = window.requestAnimationFrame(() => {
      pendingRaf = null
      if (disposed) return
      try {
        window.print()
      } finally {
        scheduleFallbackRestore()
      }
    })
  }

  const onBeforePrint = () => {
    prepareForPrint()
  }

  const onAfterPrint = () => {
    restoreAfterPrint()
  }

  const printMediaQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('print')
    : null

  const onPrintMediaChange = (event: MediaQueryListEvent) => {
    if (event.matches) {
      prepareForPrint()
    } else {
      restoreAfterPrint()
    }
  }

  window.addEventListener('beforeprint', onBeforePrint)
  window.addEventListener('afterprint', onAfterPrint)
  printMediaQuery?.addEventListener?.('change', onPrintMediaChange)

  if (printMediaQuery?.matches) {
    prepareForPrint()
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    clearPendingRaf()
    clearFallbackTimer()
    window.removeEventListener('beforeprint', onBeforePrint)
    window.removeEventListener('afterprint', onAfterPrint)
    printMediaQuery?.removeEventListener?.('change', onPrintMediaChange)
    restoreAfterPrint()
  }

  return {
    prepareForPrint,
    restoreAfterPrint,
    triggerPrint,
    dispose,
  }
}
