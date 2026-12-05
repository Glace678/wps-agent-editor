export function destroyObject(value: { destroy(): void } | null | undefined): void {
  try {
    value?.destroy()
  } catch (error) {
    console.warn('Could not release a MuPDF resource', error)
  }
}

/** A MuPDF handle must be released even if construction of a later handle throws. */
type PdfHandle = { destroy(): void }
export function withPdfHandles<T>(use: (own: <V extends PdfHandle>(handle: V) => V) => T): T {
  const handles: PdfHandle[] = []
  try {
    return use((handle) => { handles.push(handle); return handle })
  } finally {
    for (let index = handles.length - 1; index >= 0; index--) destroyObject(handles[index])
  }
}
