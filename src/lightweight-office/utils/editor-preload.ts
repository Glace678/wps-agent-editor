import { getDocKind } from './file-io'

type PreloadableEditorKind = 'word' | 'excel' | 'slide' | 'pdf' | 'text' | 'code'

const preloadedKinds = new Set<PreloadableEditorKind>()
let hoverPreloadTimer: ReturnType<typeof setTimeout> | null = null

const EDITOR_LOADERS: Record<PreloadableEditorKind, () => Promise<unknown>> = {
  word: () => import('../editors/WordEditor'),
  excel: () => import('../editors/ExcelEditor'),
  slide: () => import('../editors/PresentationViewer'),
  pdf: () => import('../editors/PdfViewer'),
  code: () => import('../editors/CodeEditor'),
  text: () => import('../editors/TextEditor'),
}

export function preloadEditorKind(kind: ReturnType<typeof getDocKind>): void {
  if (kind === 'unknown' || preloadedKinds.has(kind)) return
  preloadedKinds.add(kind)
  void EDITOR_LOADERS[kind]().catch(() => {
    preloadedKinds.delete(kind)
  })
}

export function preloadEditorForPath(filePath: string | null | undefined): void {
  if (!filePath) return
  preloadEditorKind(getDocKind(filePath))
}

export function scheduleHoverEditorPreload(filePath: string, delayMs = 80): void {
  cancelHoverEditorPreload()
  const kind = getDocKind(filePath)
  if (kind === 'unknown' || preloadedKinds.has(kind)) return
  hoverPreloadTimer = setTimeout(() => {
    hoverPreloadTimer = null
    preloadEditorKind(kind)
  }, delayMs)
}

export function cancelHoverEditorPreload(): void {
  if (hoverPreloadTimer !== null) {
    clearTimeout(hoverPreloadTimer)
    hoverPreloadTimer = null
  }
}
