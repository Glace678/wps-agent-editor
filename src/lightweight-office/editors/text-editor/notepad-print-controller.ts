import { applyLineEnding, type LineEnding } from '../text-editor-utils'
import {
  bindPrintMediaLifecycle,
  isPrintMediaActive,
  scheduleAsyncPrintRestore,
} from '../../utils/print-media-lifecycle'
import {
  expandPrintTemplate,
  type NotepadOrientation,
  type NotepadPageSetup,
  type NotepadPageSize,
} from './print'

const MAX_MARGIN_MM = 100

export interface NotepadPrintSnapshotData {
  text: string
  lineEnding: LineEnding
  pageSetup: NotepadPageSetup
  displayName: string
}

export interface NotepadPrintControllerOptions {
  getSnapshot: () => NotepadPrintSnapshotData | null
  fallbackRestoreMs?: number
  focusGraceMs?: number
}

export interface NotepadPrintController {
  prepareForPrint: () => boolean
  restoreAfterPrint: () => void
  triggerPrint: () => void
  dispose: () => void
}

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
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return DEFAULT_MARGIN_MM
  }
  return Math.min(value, MAX_MARGIN_MM)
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

/**
 * Coordinates TextEditor (Notepad / Markdown) printing with browser print lifecycle events.
 *
 * Before printing (via Ctrl+P, File -> Print, native beforeprint, or print media emulation),
 * this controller mounts an isolated `.notepad-print-root` table container onto `document.body`
 * and injects a temporary `@page` rule, then removes both on `afterprint` or print-media exit
 * (with a guarded async focus/visibility + fallback timeout if a print dialog cancels silently).
 */
export function createNotepadPrintController(
  options: NotepadPrintControllerOptions,
): NotepadPrintController {
  let mountedContainer: HTMLDivElement | null = null
  let mountedStyle: HTMLStyleElement | null = null
  let pendingRaf: number | null = null
  let cancelAsyncRestore: (() => void) | null = null
  let disposed = false

  const clearAsyncRestore = () => {
    if (cancelAsyncRestore !== null) {
      cancelAsyncRestore()
      cancelAsyncRestore = null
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
    if (disposed || typeof document === 'undefined' || !document.body) {
      return false
    }
    clearAsyncRestore()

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
    clearAsyncRestore()
    removeMountedNodes()
  }

  const scheduleFallbackRestore = () => {
    clearAsyncRestore()
    if (disposed || (mountedContainer === null && mountedStyle === null)) {
      return
    }
    cancelAsyncRestore = scheduleAsyncPrintRestore({
      onRestore: () => {
        if (disposed) {
          return
        }
        restoreAfterPrint()
      },
      isPrintMediaActive,
      fallbackMs: options.fallbackRestoreMs,
      focusGraceMs: options.focusGraceMs,
    })
  }

  const triggerPrint = () => {
    if (disposed) {
      return
    }
    clearPendingRaf()
    clearAsyncRestore()
    if (!prepareForPrint()) {
      return
    }
    pendingRaf = window.requestAnimationFrame(() => {
      pendingRaf = null
      if (disposed) {
        return
      }
      try {
        window.print()
      } finally {
        scheduleFallbackRestore()
      }
    })
  }

  const unbindMedia = bindPrintMediaLifecycle({
    onEnterPrint: prepareForPrint,
    onExitPrint: restoreAfterPrint,
  })

  const dispose = () => {
    if (disposed) {
      return
    }
    disposed = true
    clearPendingRaf()
    clearAsyncRestore()
    unbindMedia()
    restoreAfterPrint()
  }

  return {
    prepareForPrint,
    restoreAfterPrint,
    triggerPrint,
    dispose,
  }
}
