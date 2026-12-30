// Code editor clipboard safety helpers:
// - Await clipboard write confirmation before deleting selection on menu Cut

export interface CodeMenuCutFallbackOptions {
  selectedText: string
  writeText?: (text: string) => Promise<void>
  canDeleteSelection: () => boolean
  deleteSelection: () => void
  onError: (message: string) => void
  errorMessage: string
}

/**
 * Fallback for CodeEditor menu Cut when Monaco's `clipboardCutAction` does not
 * modify the model or is unsupported. Awaits `clipboard.writeText` before
 * deleting the selection so clipboard failures never cause silent data loss.
 */
export async function executeCodeMenuCutFallback(
  options: CodeMenuCutFallbackOptions,
): Promise<boolean> {
  if (!options.selectedText) {
    return false
  }

  let writeText = options.writeText
  if (!writeText && typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    writeText = (text: string) => navigator.clipboard.writeText(text)
  }

  if (!writeText) {
    options.onError(options.errorMessage)
    return false
  }

  try {
    await writeText(options.selectedText)
  } catch {
    options.onError(options.errorMessage)
    return false
  }

  if (!options.canDeleteSelection()) {
    return false
  }

  options.deleteSelection()
  return true
}
