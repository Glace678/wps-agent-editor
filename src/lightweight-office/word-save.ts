export interface ActiveWordExport {
  hasError: boolean
  error: unknown
}

export interface WordExportTracker {
  current: ActiveWordExport | null
}

/**
 * Records an exception emitted by SuperDoc's `onException` callback only while
 * a Word save export is in flight, preventing unrelated editor errors from
 * poisoning later saves. Returns `true` when an active export captured the
 * exception and `false` otherwise.
 */
export function recordWordExportException(
  tracker: WordExportTracker,
  error: unknown,
): boolean {
  const active = tracker.current
  if (!active) return false
  active.hasError = true
  if (active.error == null) {
    active.error = error
  }
  return true
}

/**
 * Guards against SuperDoc's `exportEditorsToDOCX` fallback, which catches
 * `editor.exportDocx` failures, emits `exception`, and resolves with the
 * original unedited `document` File (or an empty/missing result).
 */
export function validateWordExportBlob(
  blob: Blob | null | undefined | void,
  options: {
    sourceDocument: Blob | null
    exportException: ActiveWordExport
  },
): Blob {
  const { sourceDocument, exportException } = options
  if (exportException.hasError) {
    const cause = exportException.error
    if (cause instanceof Error) {
      throw cause
    }
    const detail = cause == null ? 'unknown export error' : String(cause)
    throw new Error(`Word export failed: ${detail}`)
  }
  if (
    !blob
    || typeof blob.size !== 'number'
    || blob.size <= 0
    || typeof blob.arrayBuffer !== 'function'
  ) {
    throw new Error('Word export produced an empty or missing DOCX blob')
  }
  if (sourceDocument !== null && blob === sourceDocument) {
    throw new Error('Word export fell back to the original unedited document')
  }
  return blob
}

export async function exportWordDocumentForSave(options: {
  exportDocx: () => Promise<Blob | null | undefined | void>
  tracker: WordExportTracker
  sourceDocument: Blob | null
  isCurrent: () => boolean
}): Promise<Blob | null> {
  const activeExport: ActiveWordExport = { hasError: false, error: null }
  options.tracker.current = activeExport
  let blob: Blob | null | undefined | void
  try {
    blob = await options.exportDocx()
  } finally {
    if (options.tracker.current === activeExport) {
      options.tracker.current = null
    }
  }
  if (!options.isCurrent()) return null
  return validateWordExportBlob(blob, {
    sourceDocument: options.sourceDocument,
    exportException: activeExport,
  })
}
