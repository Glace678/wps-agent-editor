import type { SuperDocInstance } from '@superdoc-dev/react'
import { findWordScrollContainer } from './components/WordDocumentLayout'
import {
  resolvePresentationEditor,
  type VirtualizationOptionsLike,
} from './components/WordPageStitch'

type WordLayoutMode = 'vertical' | 'horizontal' | 'book'

interface SavedPageRuleAssignment {
  element: HTMLElement
  previousValue: string
  previousPriority: string
}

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

function isPrintMediaActive(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('print').matches
  } catch {
    return false
  }
}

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
    width: Math.ceil(width * 100) / 100,
    height: Math.ceil(height * 100) / 100,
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

  interface SizeBucket {
    key: string
    width: number
    height: number
    elements: HTMLElement[]
  }

  const buckets = new Map<string, SizeBucket>()
  for (const pageEl of pageElements) {
    const size = readPageSizePx(pageEl)
    if (!size) continue
    const key = `${size.width}x${size.height}`
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { key, width: size.width, height: size.height, elements: [] }
      buckets.set(key, bucket)
    }
    bucket.elements.push(pageEl)
  }

  if (buckets.size === 0) {
    return { styleEl: null, pageAssignments: [] }
  }

  // Use the most frequent page size (tie-broken by first appearance) as the
  // default @page rule, and emit named @page rules for distinct orientations/sizes.
  let defaultBucket: SizeBucket | null = null
  for (const bucket of buckets.values()) {
    if (!defaultBucket || bucket.elements.length > defaultBucket.elements.length) {
      defaultBucket = bucket
    }
  }
  if (!defaultBucket) {
    return { styleEl: null, pageAssignments: [] }
  }

  const rules: string[] = [
    `@page { size: ${defaultBucket.width}px ${defaultBucket.height}px; margin: 0; }`,
  ]
  const pageAssignments: SavedPageRuleAssignment[] = []
  let namedIndex = 0

  for (const bucket of buckets.values()) {
    if (bucket.key === defaultBucket.key) continue
    namedIndex += 1
    const pageName = `${NAMED_PAGE_PREFIX}${namedIndex}`
    rules.push(`@page ${pageName} { size: ${bucket.width}px ${bucket.height}px; margin: 0; }`)
    for (const element of bucket.elements) {
      pageAssignments.push({
        element,
        previousValue: element.style.getPropertyValue('page'),
        previousPriority: element.style.getPropertyPriority('page'),
      })
      element.style.setProperty('page', pageName)
    }
  }

  const styleEl = document.createElement('style')
  styleEl.setAttribute(PRINT_PAGE_STYLE_ATTR, 'true')
  styleEl.textContent = rules.join('\n')
  const host = document.head ?? document.documentElement
  host?.appendChild(styleEl)

  return { styleEl, pageAssignments }
}

function cleanupDynamicPageRules(
  styleEl: HTMLStyleElement | null,
  pageAssignments: SavedPageRuleAssignment[],
): void {
  for (const { element, previousValue, previousPriority } of pageAssignments) {
    if (previousValue) {
      element.style.setProperty('page', previousValue, previousPriority)
    } else {
      element.style.removeProperty('page')
    }
  }
  styleEl?.remove()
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
        presentation.setLayoutMode('vertical')
        changed = true
      } else if (layoutMode !== 'vertical') {
        const live = presentation.getLayoutOptions()?.virtualization
        if (live && typeof live === 'object') {
          live.enabled = false
          mutatedVirtualization = true
        }
        presentation.setLayoutMode('vertical')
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

  const triggerPrint = () => {
    if (disposed) return
    clearPendingRaf()
    detachPostDialogRecovery()
    prepareForPrint()
    pendingRaf = window.requestAnimationFrame(() => {
      pendingRaf = null
      if (disposed) return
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
    detachPostDialogRecovery()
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
