import { applyLineEnding, type LineEnding } from '../text-editor-utils'
import {
  expandPrintTemplate,
  type NotepadOrientation,
  type NotepadPageSetup,
  type NotepadPageSize,
} from './print'

export interface NotepadPrintSnapshotData {
  text: string
  lineEnding: LineEnding
  pageSetup: NotepadPageSetup
  displayName: string
}

export interface NotepadPrintControllerOptions {
  getSnapshot: () => NotepadPrintSnapshotData | null
  fallbackRestoreMs?: number
}

export interface NotepadPrintController {
  prepareForPrint: () => boolean
  restoreAfterPrint: () => void
  triggerPrint: () => void
  dispose: () => void
}

const FALLBACK_RESTORE_MS = 1000
const PRINT_CONTAINER_ATTR = 'data-notepad-print-container'
const PRINT_PAGE_STYLE_ATTR = 'data-notepad-print-page-rules'
const DEFAULT_MARGIN_MM = 20

function sanitizePageSize(size: NotepadPageSize | string | undefined): NotepadPageSize {
  return size === 'Letter' ? 'Letter' : 'A4'
}

function sanitizeOrientation(orientation: NotepadOrientation | string | undefined): NotepadOrientation {
  return orientation === 'landscape' ? 'landscape' : 'portrait'
}

function sanitizeMarginMm(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_MARGIN_MM
}

export function buildNotepadPageRuleCss(pageSetup: NotepadPageSetup): string {
  const size = sanitizePageSize(pageSetup.size)
  const orientation = sanitizeOrientation(pageSetup.orientation)
  const top = sanitizeMarginMm(pageSetup.margins?.top)
  const right = sanitizeMarginMm(pageSetup.margins?.right)
  const bottom = sanitizeMarginMm(pageSetup.margins?.bottom)
  const left = sanitizeMarginMm(pageSetup.margins?.left)
  return `@page { size: ${size} ${orientation}; margin: ${top}mm ${right}mm ${bottom}mm ${left}mm; }`
}

export function createNotepadPrintElement(
  snapshot: NotepadPrintSnapshotData,
  doc: Document,
): HTMLDivElement {
  const root = doc.createElement('div')
  root.className = 'notepad-print-root'
  root.setAttribute(PRINT_CONTAINER_ATTR, 'true')
  root.setAttribute('aria-hidden', 'true')

  const table = doc.createElement('table')
  table.className = 'notepad-print-table'

  const headerText = expandPrintTemplate(snapshot.pageSetup.header, snapshot.displayName)
  if (headerText.trim().length > 0) {
    const thead = doc.createElement('thead')
    const headerRow = doc.createElement('tr')
    const headerCell = doc.createElement('th')
    headerCell.className = 'notepad-print-header'
    headerCell.scope = 'col'
    headerCell.textContent = headerText
    headerRow.appendChild(headerCell)
    thead.appendChild(headerRow)
    table.appendChild(thead)
  }

  const tbody = doc.createElement('tbody')
  const bodyRow = doc.createElement('tr')
  const bodyCell = doc.createElement('td')
  bodyCell.className = 'notepad-print-body'

  const pre = doc.createElement('pre')
  pre.className = 'notepad-print-document'
  pre.textContent = applyLineEnding(snapshot.text, snapshot.lineEnding)

  bodyCell.appendChild(pre)
  bodyRow.appendChild(bodyCell)
  tbody.appendChild(bodyRow)
  table.appendChild(tbody)

  const footerText = expandPrintTemplate(snapshot.pageSetup.footer, snapshot.displayName)
  if (footerText.trim().length > 0) {
    const tfoot = doc.createElement('tfoot')
    const footerRow = doc.createElement('tr')
    const footerCell = doc.createElement('td')
    footerCell.className = 'notepad-print-footer'
    footerCell.textContent = footerText
    footerRow.appendChild(footerCell)
    tfoot.appendChild(footerRow)
    table.appendChild(tfoot)
  }

  root.appendChild(table)
  return root
}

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
 * Coordinates TextEditor (Notepad / Markdown) printing with browser print lifecycle events.
 *
 * Before printing (via Ctrl+P, File -> Print, native beforeprint, or print media emulation),
 * this controller mounts an isolated `.notepad-print-root` table container onto `document.body`
 * and injects a temporary `@page` rule, then removes both on `afterprint` or print-media exit
 * (with a fallback timer if a print dialog cancels silently).
 */
export function createNotepadPrintController(
  options: NotepadPrintControllerOptions,
): NotepadPrintController {
  const fallbackRestoreMs = options.fallbackRestoreMs ?? FALLBACK_RESTORE_MS
  let mountedContainer: HTMLDivElement | null = null
  let mountedStyle: HTMLStyleElement | null = null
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

  const removeMountedNodes = () => {
    if (mountedContainer) {
      mountedContainer.remove()
      mountedContainer = null
    }
    if (mountedStyle) {
      mountedStyle.remove()
      mountedStyle = null
    }
    if (typeof document !== 'undefined') {
      document
        .querySelectorAll(`[${PRINT_CONTAINER_ATTR}="true"]`)
        .forEach((node) => node.remove())
      document
        .querySelectorAll(`style[${PRINT_PAGE_STYLE_ATTR}="true"]`)
        .forEach((node) => node.remove())
    }
  }

  const prepareForPrint = (): boolean => {
    if (disposed || typeof document === 'undefined' || !document.body) return false
    clearFallbackTimer()

    let snapshot: NotepadPrintSnapshotData | null = null
    try {
      snapshot = options.getSnapshot()
    } catch (err) {
      console.warn('[NotepadPrint] Failed to read document snapshot before print:', err)
      return false
    }
    if (!snapshot) return false

    removeMountedNodes()

    try {
      const container = createNotepadPrintElement(snapshot, document)
      const styleEl = document.createElement('style')
      styleEl.setAttribute(PRINT_PAGE_STYLE_ATTR, 'true')
      styleEl.textContent = buildNotepadPageRuleCss(snapshot.pageSetup)

      ;(document.head ?? document.body).appendChild(styleEl)
      document.body.appendChild(container)
      mountedStyle = styleEl
      mountedContainer = container
      return true
    } catch (err) {
      console.warn('[NotepadPrint] Failed to mount printable document container:', err)
      removeMountedNodes()
      return false
    }
  }

  const restoreAfterPrint = () => {
    clearFallbackTimer()
    removeMountedNodes()
  }

  const scheduleFallbackRestore = () => {
    clearFallbackTimer()
    fallbackTimer = window.setTimeout(() => {
      fallbackTimer = null
      if (disposed || isPrintMediaActive()) return
      restoreAfterPrint()
    }, fallbackRestoreMs)
  }

  const triggerPrint = () => {
    if (disposed) return
    clearPendingRaf()
    clearFallbackTimer()
    if (!prepareForPrint()) return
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
  if (typeof printMediaQuery?.addEventListener === 'function') {
    printMediaQuery.addEventListener('change', onPrintMediaChange)
  } else if (typeof printMediaQuery?.addListener === 'function') {
    printMediaQuery.addListener(onPrintMediaChange)
  }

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
    if (typeof printMediaQuery?.removeEventListener === 'function') {
      printMediaQuery.removeEventListener('change', onPrintMediaChange)
    } else if (typeof printMediaQuery?.removeListener === 'function') {
      printMediaQuery.removeListener(onPrintMediaChange)
    }
    restoreAfterPrint()
  }

  return {
    prepareForPrint,
    restoreAfterPrint,
    triggerPrint,
    dispose,
  }
}
