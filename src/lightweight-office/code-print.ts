export interface CodePrintOptions {
  /** Maximum number of source lines rendered before truncating to protect WebView responsiveness. */
  maxLines?: number
  /** Maximum number of source characters rendered before truncating. */
  maxChars?: number
  /** Whether to render the file title heading above the code listing (defaults to true when title is non-empty). */
  includeTitle?: boolean
  /** Whether to render a fixed line-number gutter column (defaults to true). */
  showLineNumbers?: boolean
}

export interface CodePrintLine {
  lineNumber: number
  text: string
}

export interface CodePrintModel {
  title: string
  includeTitle: boolean
  showLineNumbers: boolean
  lines: CodePrintLine[]
  totalLines: number
  renderedLines: number
  totalChars: number
  renderedChars: number
  isEmpty: boolean
  truncated: boolean
  truncationReason: 'lines' | 'chars' | null
  maxLines: number
  maxChars: number
}

export interface CodePrintController {
  prepareForPrint: () => boolean
  restoreAfterPrint: () => void
  triggerPrint: () => void
  dispose: () => void
}

export const DEFAULT_MAX_CODE_PRINT_LINES = 5_000
export const DEFAULT_MAX_CODE_PRINT_CHARS = 500_000
const FALLBACK_RESTORE_MS = 1000

function normalizePositiveLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return fallback
  }
  return Math.floor(value)
}

/**
 * Builds a bounded, line-numbered print model from raw code text.
 * Enforces both line-count and character-count budgets so printing huge source
 * files cannot freeze desktop WebViews with excessive DOM nodes.
 */
export function buildCodePrintModel(
  source: string,
  title = '',
  options: CodePrintOptions = {},
): CodePrintModel {
  const maxLines = normalizePositiveLimit(options.maxLines, DEFAULT_MAX_CODE_PRINT_LINES)
  const maxChars = normalizePositiveLimit(options.maxChars, DEFAULT_MAX_CODE_PRINT_CHARS)
  const normalizedTitle = title.trim()
  const includeTitle = options.includeTitle ?? normalizedTitle.length > 0
  const showLineNumbers = options.showLineNumbers ?? true

  const normalized = source.replace(/\r\n?/g, '\n')
  const totalChars = normalized.length

  if (totalChars === 0) {
    return {
      title: normalizedTitle,
      includeTitle,
      showLineNumbers,
      lines: [],
      totalLines: 0,
      renderedLines: 0,
      totalChars: 0,
      renderedChars: 0,
      isEmpty: true,
      truncated: false,
      truncationReason: null,
      maxLines,
      maxChars,
    }
  }

  const rawLines = normalized.split('\n')
  const totalLines = rawLines.length
  const lines: CodePrintLine[] = []
  let renderedChars = 0
  let truncated = false
  let truncationReason: 'lines' | 'chars' | null = null

  for (let index = 0; index < totalLines; index += 1) {
    if (lines.length >= maxLines) {
      truncated = true
      truncationReason = 'lines'
      break
    }

    const lineText = rawLines[index]
    const separatorCost = index > 0 ? 1 : 0
    const remainingBudget = maxChars - renderedChars - separatorCost

    if (remainingBudget <= 0) {
      truncated = true
      truncationReason = 'chars'
      break
    }

    if (lineText.length > remainingBudget) {
      lines.push({
        lineNumber: index + 1,
        text: lineText.slice(0, remainingBudget),
      })
      renderedChars += separatorCost + remainingBudget
      truncated = true
      truncationReason = 'chars'
      break
    }

    lines.push({
      lineNumber: index + 1,
      text: lineText,
    })
    renderedChars += separatorCost + lineText.length
  }

  return {
    title: normalizedTitle,
    includeTitle,
    showLineNumbers,
    lines,
    totalLines,
    renderedLines: lines.length,
    totalChars,
    renderedChars,
    isEmpty: false,
    truncated,
    truncationReason,
    maxLines,
    maxChars,
  }
}

export function formatCodeTruncationNotice(model: CodePrintModel): string {
  if (model.truncationReason === 'chars') {
    return `Print output truncated: showing ${model.renderedLines} of ${model.totalLines} lines (${model.renderedChars.toLocaleString()} of ${model.totalChars.toLocaleString()} characters; limit ${model.maxChars.toLocaleString()} characters).`
  }
  return `Print output truncated: showing ${model.renderedLines} of ${model.totalLines} lines (limit ${model.maxLines.toLocaleString()} lines).`
}

/**
 * Constructs the isolated `.code-print-document` DOM subtree strictly via DOM
 * APIs (`createElement` + `textContent`) without using `innerHTML`.
 */
export function createCodePrintElement(
  source: string,
  title = '',
  doc: Document = document,
  options: CodePrintOptions = {},
): { element: HTMLDivElement; model: CodePrintModel } {
  const model = buildCodePrintModel(source, title, options)
  const container = doc.createElement('div')
  container.className = 'code-print-document'
  container.setAttribute('data-code-print-container', 'true')
  container.setAttribute('aria-hidden', 'true')

  if (model.includeTitle && model.title) {
    const titleEl = doc.createElement('div')
    titleEl.className = 'code-print-title'
    titleEl.textContent = model.title
    container.appendChild(titleEl)
  }

  if (model.isEmpty) {
    const emptyEl = doc.createElement('div')
    emptyEl.className = 'code-print-empty'
    emptyEl.textContent = '(Empty file)'
    container.appendChild(emptyEl)
    return { element: container, model }
  }

  const table = doc.createElement('table')
  table.className = 'code-print-table'
  const tbody = doc.createElement('tbody')

  for (const line of model.lines) {
    const tr = doc.createElement('tr')
    tr.className = 'code-print-line'

    if (model.showLineNumbers) {
      const lineNumCell = doc.createElement('td')
      lineNumCell.className = 'code-print-line-number'
      lineNumCell.textContent = String(line.lineNumber)
      tr.appendChild(lineNumCell)
    }

    const codeCell = doc.createElement('td')
    codeCell.className = 'code-print-line-code'
    codeCell.textContent = line.text
    tr.appendChild(codeCell)

    tbody.appendChild(tr)
  }

  table.appendChild(tbody)
  container.appendChild(table)

  if (model.truncated) {
    const notice = doc.createElement('div')
    notice.className = 'code-print-truncation-notice'
    notice.textContent = formatCodeTruncationNotice(model)
    container.appendChild(notice)
  }

  return { element: container, model }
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
 * Coordinates CodeEditor printing with browser print lifecycle events.
 *
 * Before printing (via menu print, Ctrl/Cmd+P, native beforeprint, or print
 * media emulation), this controller mounts an isolated `.code-print-document`
 * onto `document.body` so the full source text prints with line numbers and
 * wrapping (avoiding Monaco's virtualized viewport clipping), then cleans it up
 * on `afterprint`, print media exit, or a fallback timer if the dialog cancels.
 */
export function createCodePrintController(options: {
  getContent: () => string | null
  getTitle?: () => string
  maxLines?: number
  maxChars?: number
  showLineNumbers?: boolean
  fallbackRestoreMs?: number
}): CodePrintController {
  const fallbackRestoreMs = options.fallbackRestoreMs ?? FALLBACK_RESTORE_MS
  let mountedContainer: HTMLDivElement | null = null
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

  const removeMountedContainer = () => {
    if (mountedContainer) {
      mountedContainer.remove()
      mountedContainer = null
    }
    if (typeof document !== 'undefined') {
      const staleNodes = document.querySelectorAll('[data-code-print-container="true"]')
      staleNodes.forEach((node) => node.remove())
    }
  }

  const prepareForPrint = (): boolean => {
    if (disposed || typeof document === 'undefined' || !document.body) return false
    clearFallbackTimer()

    let content: string | null = null
    try {
      content = options.getContent()
    } catch (err) {
      console.warn('[CodePrint] Failed to read code buffer before print:', err)
      return false
    }
    if (typeof content !== 'string') return false

    let title = ''
    try {
      title = options.getTitle?.() ?? ''
    } catch {
      title = ''
    }

    removeMountedContainer()

    try {
      const { element, model } = createCodePrintElement(content, title, document, {
        maxLines: options.maxLines,
        maxChars: options.maxChars,
        showLineNumbers: options.showLineNumbers,
      })
      if (model.truncated) {
        console.warn(`[CodePrint] ${formatCodeTruncationNotice(model)}`)
      }
      document.body.appendChild(element)
      mountedContainer = element
      return true
    } catch (err) {
      console.warn('[CodePrint] Failed to build printable code document:', err)
      return false
    }
  }

  const restoreAfterPrint = () => {
    clearFallbackTimer()
    removeMountedContainer()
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
