import { Suspense, lazy, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useCallback, type CSSProperties, type MutableRefObject } from 'react'
import '../../../node_modules/superdoc/dist/style.css'
import '../word-editor.css'
import '../word-color-picker.css'
import { MousePointer2 } from 'lucide-react'
import type {
  DocumentMode,
  Editor,
  SuperDocConfig,
  SuperDocEditorCreateEvent,
  SuperDocExceptionEvent,
  SuperDocInstance,
  SuperDocReadyEvent,
  SuperDocTransactionEvent,
  SuperDocZoomChangeEvent,
} from '@superdoc-dev/react'
import { registerDocumentDirtyProbe, useEditorStore } from '@/stores/editor.store'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { registerWordEditorCacheEviction } from './word-cache-lifecycle'
import { useDocumentZoom } from '@/components/layout/modules/DocumentZoom'
import {
  WHEEL_ZOOM_GESTURE_IDLE_MS,
  accumulateWheelZoomDelta,
  consumeWheelZoomSteps,
  createWheelZoomGestureState,
  normalizeWheelZoomDelta,
} from '@/components/layout/modules/document-zoom-wheel'
import { useTranslation } from '@/lib/i18n/runtime'
import { isImeComposing, isImeCompositionActive } from '@/lib/ime'
import { hasOpenModalDialog } from '@/lib/use-modal-dialog'
import { isSamePath } from '@/lib/path'
import { runWithoutGlobalOfficeShortcuts, type ShortcutHandlerMap } from '@/lib/office-shortcuts'
import type { LanguageCode } from '@/lib/i18n'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { LiveFeedback } from '@/components/ui/live-feedback'
import { readClipboardText, showPasteHint } from '@/lib/clipboard-paste'
import { documentBridge, type WordEditMenuAction } from '../agent/document-bridge'
import { AGENT_EDIT_META_KEY } from '../agent/word-document-ops'
import { createWordDirtyState, fingerprintWordDoc } from './word-dirty-state'
import {
  WORD_CLIPBOARD_IMAGE_REJECTED_EVENT,
  executeWordMenuCutFallback,
  executeWordMenuPasteFallback,
  formatWordClipboardImageRejectionHint,
  getNativeClipboardBlockedHtmlImageHint,
  pastePlainTextIntoWordEditor,
  type WordClipboardEditorLike,
  type WordClipboardImageRejectedDetail,
} from './word-clipboard'
import { getExtension, readWordBuffer, saveFileBuffer } from '../utils/file-io'
import { prepareWordBytes, resolveSavePathForWord } from '../utils/doc-compat'
import {
  beginPendingConflictReload,
  cancelPendingConflictReload,
  checkSaveConflict,
  isFileConflictError,
  rejectPendingConflictReload,
  resolveFileConflictChoice,
  resolvePendingConflictReload,
  toSaveBaseline,
  type FileBaselineStat,
  type PendingConflictReload,
  type SaveConflictDecision,
} from '../utils/save-conflict'
import { selectGuardedSaveAsPath } from '../utils/save-as-guard'
import { confirmDialog } from '@/platform/dialogs'
import { desktopApi } from '@/platform'
import { AppError } from '@/platform/app-error'
import {
  createFallbackSystemFontFaces,
  getCachedSystemFontFaces,
  loadSystemFontFaces,
  type SystemFontFace,
} from '../utils/system-fonts'
import {
  createFullWordEditorModules,
  installWordDocumentModeCommandPolicy,
  syncWordToolbarFonts,
} from '../word-toolbar'
import {
  installWordToolbarTooltipLocalization,
  resolveWordDocumentModeFromLabel,
  syncWordToolbarLanguage,
} from '../word-toolbar-i18n'
import { installWordToolbarOverflowPolicy } from '../word-toolbar-overflow'
import { installWordFontPickerSearch } from '../word-font-search'
import { installWordFontSizeApplyOnBlur } from '../word-font-size-input'
import { installWordTablePicker } from '../word-table-picker'
import { installWordFontColorPicker, type WordColorToolbar } from '../word-color-picker'
import { installWordAlignmentPolicy } from '../word-alignment-policy'
import {
  WordDocumentLayout,
  captureScrollAnchor,
  findWordScrollContainer,
  restoreScrollAnchor,
  syncWordLayoutWithZoom,
} from '../components/WordDocumentLayout'
import { resolvePresentationEditor } from '../components/WordPageStitch'
import type { WordPrintController } from '../word-print'
import {
  exportWordDocumentForSave,
  recordWordExportException,
  type ActiveWordExport,
} from '../word-save'
import {
  WordExportWorkerClient,
  canUseWordExportWorker,
  type WordExportSnapshotPayload,
} from '../word/word-export-worker-client'
import { WordCaret } from '../components/WordCaret'
import {
  WordAlternateView,
  WordViewStatusBar,
  sanitizeWordAlternateViewHtml,
  type WordOutlineItem,
  type WordViewMode,
  type WordViewSnapshot,
} from '../components/WordViewStatusBar'
import {
  applyProseMirrorLocateDecoration,
  clearProseMirrorLocateDecoration,
  measureWordLocateHighlightRects,
  resolveWordLocateRangeFromEvent,
  type ProseMirrorDecorationApiLike,
  type ProseMirrorViewLike,
  type WordLocateBlockKind,
  type WordLocateHighlightRect,
  type WordLocateOffsetOutcome,
} from './word-locate-highlight'
import type { DocumentEvent } from '@/types/document'

const LazyWordInsertTableDialog = lazy(async () => {
  const mod = await import('../components/WordInsertTableDialog')
  return { default: mod.WordInsertTableDialog }
})

const LEGACY_WORD_EXTENSIONS = new Set(['doc', 'odt'])
const CONVERTER_ERROR_CODES = new Set([
  'dependency-missing',
  'timeout',
  'file-too-large',
  'conversion-failed',
])

type WordLoadError =
  | 'dependency-missing'
  | 'timeout'
  | 'file-too-large'
  | 'conversion-failed'
  | 'document'
  | null

export interface PopoverPollRafStore {
  findReplace: number | null
  linkPopover: number | null
}

export function cancelPopoverRafSlot(
  store: PopoverPollRafStore,
  slot: keyof PopoverPollRafStore,
): void {
  const pendingId = store[slot]
  if (pendingId !== null) {
    cancelAnimationFrame(pendingId)
    store[slot] = null
  }
}

export function cancelAllPopoverRafPolls(store: PopoverPollRafStore): void {
  cancelPopoverRafSlot(store, 'findReplace')
  cancelPopoverRafSlot(store, 'linkPopover')
}

export function startPopoverRafPoll(
  store: PopoverPollRafStore,
  slot: keyof PopoverPollRafStore,
  maxAttempts: number,
  tryResolve: () => boolean,
): void {
  cancelPopoverRafSlot(store, slot)
  let attempts = 0
  const poll = () => {
    store[slot] = null
    if (tryResolve()) return
    attempts += 1
    if (attempts < maxAttempts) {
      store[slot] = requestAnimationFrame(poll)
    }
  }
  store[slot] = requestAnimationFrame(poll)
}

function isLegacyWordFile(filePath: string): boolean {
  return LEGACY_WORD_EXTENSIONS.has(getExtension(filePath))
}

function classifyWordLoadError(filePath: string, error: unknown): Exclude<WordLoadError, null> {
  const appError = AppError.from(error)
  if (isLegacyWordFile(filePath) && CONVERTER_ERROR_CODES.has(appError.code)) {
    return appError.code as Exclude<WordLoadError, 'document' | null>
  }
  return 'document'
}

/**
 * Bridge identity must stay bound to the active tab's original open path
 * (e.g. .doc / .odt) so AgentSidebar's beginRun target matches, while
 * savePathRef keeps the rewritten .docx Save As target.
 */
export function resolveWordBridgePath(filePath: string): string {
  return filePath
}

function formatWordConverterErrorDetail(error: unknown): string {
  const appError = AppError.from(error)
  if (!CONVERTER_ERROR_CODES.has(appError.code)) return ''
  return new AppError({
    code: appError.code,
    messageKey: appError.messageKey ?? `errors.${appError.code}`,
    message: appError.message,
  }).localizedMessage()
}

interface WordEditorProps {
  filePath: string
  onReady: () => void
  onDirty: () => void
  onDirtyChange?: (dirty: boolean) => void
  onSaveSuccess: (savedPath?: string) => void
  onRegisterSave: (fn: (() => Promise<void>) | null) => void
  onRegisterPrint?: (fn: (() => void) | null) => void
  onRegisterShortcuts?: (handlers: ShortcutHandlerMap | null) => void
}

type WordDocumentNode = ReturnType<Editor['doc']['getNodeById']>['node']
type WordHeadingNode = Extract<WordDocumentNode, { kind: 'heading' }>
type WordInlineNode = WordHeadingNode['heading']['inlines'][number]

function getWordInlineText(inline: WordInlineNode): string {
  switch (inline.kind) {
    case 'run':
      return inline.run.text
    case 'hyperlink':
      return inline.hyperlink.inlines.map(getWordInlineText).join('')
    case 'crossRef':
      return inline.crossRef.resolvedText ?? inline.crossRef.display ?? ''
    case 'citation':
      return inline.citation.displayText ?? ''
    case 'field':
      return inline.field.resultText ?? ''
    case 'tocEntry':
      return inline.tocEntry.text ?? ''
    case 'sdt':
      return inline.sdt.inlines?.map(getWordInlineText).join('') ?? ''
    case 'customXml':
      return inline.customXml.inlines?.map(getWordInlineText).join('') ?? ''
    default:
      return ''
  }
}

function getWordOutlineText(editor: Editor, nodeId: string, summary: string): string {
  if (summary.trim()) return summary
  try {
    const { node } = editor.doc.getNodeById({ nodeId })
    if (node.kind === 'heading') {
      return node.heading.inlines.map(getWordInlineText).join('').trim()
    }
  } catch {
    /* Keep the outline row stable when a stale node ID cannot be resolved. */
  }
  return ''
}

interface ProseMirrorNodeLike {
  type?: { name?: string }
  attrs?: Record<string, unknown>
  isText?: boolean
  nodeSize?: number
  textContent?: string
  content?: { size?: number }
  descendants?: (cb: (node: ProseMirrorNodeLike, pos: number) => boolean | void) => void
}

interface DocHeadingEntry {
  pos: number
  contentPos: number
  ordinal: number
  text: string
  ids: string[]
}

const HEADING_STYLE_ID_RE = /heading\s*([1-6])/i

function isHeadingPmNode(node: ProseMirrorNodeLike): boolean {
  const typeName = node.type?.name
  if (typeName === 'heading') return true
  if (typeName !== 'paragraph') return false
  const props = node.attrs?.paragraphProperties as { styleId?: unknown } | undefined
  return typeof props?.styleId === 'string' && HEADING_STYLE_ID_RE.test(props.styleId)
}

function collectHeadingNodeIds(attrs: Record<string, unknown> | undefined): string[] {
  if (!attrs) return []
  const ids: string[] = []
  for (const key of ['paraId', 'sdBlockId', 'blockId', 'id', 'uuid']) {
    const raw = attrs[key]
    if (typeof raw === 'string' && raw.trim()) {
      ids.push(raw.trim())
    }
  }
  return ids
}

function resolveHeadingContentPos(node: ProseMirrorNodeLike, nodePos: number): number {
  let contentPos = nodePos + 1
  if (typeof node.descendants === 'function') {
    let found = false
    node.descendants((child, offset) => {
      if (found) return false
      if (child.isText && (child.textContent ?? '').length > 0) {
        contentPos = nodePos + 1 + offset
        found = true
        return false
      }
      return undefined
    })
  }
  return contentPos
}

function collectDocHeadings(doc: ProseMirrorNodeLike | null | undefined): DocHeadingEntry[] {
  if (!doc || typeof doc.descendants !== 'function') return []
  const headings: DocHeadingEntry[] = []
  doc.descendants((node, pos) => {
    if (!isHeadingPmNode(node)) return
    headings.push({
      pos,
      contentPos: resolveHeadingContentPos(node, pos),
      ordinal: headings.length,
      text: (node.textContent ?? '').trim(),
      ids: collectHeadingNodeIds(node.attrs),
    })
  })
  return headings
}

function clampDocPosition(pos: number, docSize: number): number {
  return Math.max(1, Math.min(Math.floor(pos), Math.max(1, docSize)))
}

function pickClosestByOrdinal(entries: DocHeadingEntry[], targetOrdinal?: number): DocHeadingEntry {
  if (entries.length === 1 || typeof targetOrdinal !== 'number') return entries[0]
  return entries.reduce((best, candidate) =>
    Math.abs(candidate.ordinal - targetOrdinal) < Math.abs(best.ordinal - targetOrdinal)
      ? candidate
      : best,
  )
}

function resolveOutlineHeadingPos(
  doc: ProseMirrorNodeLike | null | undefined,
  item: WordOutlineItem,
): number | null {
  const docSize = doc?.content?.size
  if (!doc || typeof docSize !== 'number' || !Number.isFinite(docSize) || docSize <= 0) {
    return null
  }
  const headings = collectDocHeadings(doc)
  const headingText = item.text.trim()
  const nodeId = item.nodeId?.trim()

  if (nodeId) {
    const idMatches = headings.filter((entry) => entry.ids.includes(nodeId))
    if (idMatches.length > 0) {
      const chosen = pickClosestByOrdinal(idMatches, item.ordinal)
      return clampDocPosition(chosen.contentPos, docSize)
    }
  }

  if (typeof item.ordinal === 'number' && item.ordinal >= 0 && item.ordinal < headings.length) {
    const byOrdinal = headings[item.ordinal]
    if (!headingText || byOrdinal.text === headingText) {
      return clampDocPosition(byOrdinal.contentPos, docSize)
    }
  }

  if (typeof item.pos === 'number' && Number.isFinite(item.pos)) {
    const byPos = headings.find((entry) => entry.pos === item.pos)
    if (byPos && (!headingText || byPos.text === headingText)) {
      return clampDocPosition(byPos.contentPos, docSize)
    }
  }

  if (headingText) {
    const textMatches = headings.filter((entry) => entry.text === headingText)
    if (textMatches.length > 0) {
      const chosen = pickClosestByOrdinal(textMatches, item.ordinal)
      return clampDocPosition(chosen.contentPos, docSize)
    }
  }

  if (typeof item.ordinal === 'number' && item.ordinal >= 0 && item.ordinal < headings.length) {
    return clampDocPosition(headings[item.ordinal].contentPos, docSize)
  }

  if (typeof item.pos === 'number' && Number.isFinite(item.pos)) {
    return clampDocPosition(item.pos + 1, docSize)
  }

  return null
}

const WORD_FONT_EMPTY_TEXTS: Record<LanguageCode, string> = {
  'zh-CN': '没有匹配的字体',
  en: 'No matching font',
  ja: '一致するフォントがありません',
  es: 'No hay fuentes coincidentes',
  pt: 'Nenhuma fonte correspondente',
  de: 'Keine passenden Schriftarten',
  fr: 'Aucune police correspondante',
  ru: 'Шрифты не найдены',
  ar: 'لا توجد خطوط مطابقة',
}

const SUPERDOC_TELEMETRY_DISABLED = { enabled: false }

const MUTATING_COMMENT_EVENTS = new Set([
  'add',
  'new',
  'update',
  'deleted',
  'resolved',
  'change-accepted',
  'change-rejected',
])

type WordSuperdocWithCleanups = Omit<SuperDocInstance, 'toolbar'> & {
  __wordToolbarResizeCleanup?: () => void
  __wordToolbarOverflowCleanup?: () => void
  __wordFontColorPickerCleanup?: () => void
  __wordDocumentModeCleanup?: () => void
  __wordCommentsDirtyCleanup?: () => void
  __wpsDocxPackager?: (payload: WordExportSnapshotPayload) => Promise<Blob | null>
  toolbar?: (SuperDocInstance['toolbar'] & WordColorToolbar & {
    config?: { texts?: Record<string, string> }
    emitCommand?: (payload: {
      item?: { name?: { value?: string } | string }
      argument?: unknown
      option?: unknown
    }) => unknown
  }) | null
  activeEditor?: Editor | null
  editor?: Editor | null
}

function resolveWordEditor(
  editor: Editor | null,
  superdoc: SuperDocInstance | null,
): Editor | null {
  if (editor) return editor
  const candidate = superdoc as WordSuperdocWithCleanups | null
  return candidate?.activeEditor ?? candidate?.editor ?? null
}

type EditorCtorWithMeasurementCache = {
  clearMeasurementCache?: () => void
}

let activeWordEditorCount = 0

function resolveSuperdocClearMeasurementCache(
  editor: Editor | null | undefined,
  superdoc?: { activeEditor?: Editor | null; editor?: Editor | null } | null,
): (() => void) | null {
  const resolvedEditor = editor ?? superdoc?.activeEditor ?? superdoc?.editor ?? null
  const clearFn = (
    resolvedEditor?.constructor as EditorCtorWithMeasurementCache | undefined
  )?.clearMeasurementCache
  return typeof clearFn === 'function' ? clearFn : null
}

function cleanupWordInstanceHooks(inst: WordSuperdocWithCleanups | null): void {
  if (!inst) return
  inst.__wordToolbarResizeCleanup?.()
  inst.__wordToolbarOverflowCleanup?.()
  inst.__wordFontColorPickerCleanup?.()
  inst.__wordDocumentModeCleanup?.()
  inst.__wordCommentsDirtyCleanup?.()
  delete inst.__wordToolbarResizeCleanup
  delete inst.__wordToolbarOverflowCleanup
  delete inst.__wordFontColorPickerCleanup
  delete inst.__wordDocumentModeCleanup
  delete inst.__wordCommentsDirtyCleanup
}

function isEditableFormControl(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(target.closest('input, textarea, select, [data-shortcut-recorder]'))
}

function isUnrelatedPanelTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(
    target.closest(
      '[data-testid="terminal-view"], .xterm, [data-panel="agent-assistant"], [data-panel="file-manager"], [data-code-editor-root], .monaco-editor',
    ),
  )
}

function isWordToolbarControlTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(
    target.closest(
      '.superdoc-toolbar, .sd-toolbar-dropdown-menu, .toolbar-dropdown-menu, .sd-font-combobox__listbox, .word-table-picker, .word-font-color-picker, .sd-find-replace, .link-input-ctn, .context-menu, .superdoc__right-sidebar, .superdoc__compact-comment-popover',
    ),
  )
}

function isAppMenuTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(
    target.closest(
      '[role="menubar"], [role="menu"], [role="menuitem"], [data-radix-popper-content-wrapper]',
    ),
  )
}

type WordCommandEditor = Editor & {
  commands?: Record<string, (...args: unknown[]) => unknown>
  state?: {
    doc?: {
      content?: { size?: number }
      textBetween?: (from: number, to: number, blockSeparator?: string) => string
    }
    selection?: { from: number; to: number }
    tr?: {
      deleteSelection: () => { scrollIntoView: () => unknown }
      insertText: (text: string, from?: number, to?: number) => { scrollIntoView: () => unknown }
    }
  }
  view?: {
    dom?: HTMLElement | null
    focus?: () => void
    dispatch?: (tr: unknown) => void
    composing?: boolean
  }
}

function focusWordEditor(editor: WordCommandEditor): void {
  try {
    editor.view?.focus?.()
  } catch {
    /* ignore focus errors during view transitions */
  }
  const dom = editor.view?.dom
  if (dom && globalThis.document.activeElement !== dom) {
    try {
      if (typeof editor.commands?.focus === 'function') {
        editor.commands.focus()
      } else {
        dom.focus({ preventScroll: true })
      }
    } catch {
      /* best-effort focus restore */
    }
  }
}

function getSelectedWordText(editor: WordCommandEditor): string {
  const sel = editor.state?.selection
  const doc = editor.state?.doc
  if (!sel || !doc || sel.from >= sel.to || typeof doc.textBetween !== 'function') {
    return ''
  }
  try {
    return doc.textBetween(sel.from, sel.to, '\n')
  } catch {
    return ''
  }
}

const NON_EDIT_KEYS = new Set([
  'Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock',
  'Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown', 'Insert',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
])

function isImeComposingKeyEvent(event: KeyboardEvent): boolean {
  return isImeComposing(event) || event.key === 'Dead'
}

function clampWordPercent(value: number): number {
  return Math.min(500, Math.max(10, Math.round(value)))
}

const WORD_FONT_SIZE_STEPS_PT = [8, 9, 10, 10.5, 11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72] as const

function parseWordFontSizePt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw !== 'string') return null
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(pt|px)?$/i)
  if (!match) return null
  const value = Number.parseFloat(match[1])
  if (!Number.isFinite(value) || value <= 0) return null
  const unit = (match[2] ?? 'pt').toLowerCase()
  return unit === 'px' ? Math.round(((value * 72) / 96) * 2) / 2 : value
}

function stepWordFontSizePt(currentPt: number, direction: 1 | -1): number {
  if (direction > 0) {
    const next = WORD_FONT_SIZE_STEPS_PT.find((size) => size > currentPt + 0.01)
    return next ?? Math.min(1638, Math.round(currentPt + 2))
  }
  for (let i = WORD_FONT_SIZE_STEPS_PT.length - 1; i >= 0; i -= 1) {
    if (WORD_FONT_SIZE_STEPS_PT[i] < currentPt - 0.01) return WORD_FONT_SIZE_STEPS_PT[i]
  }
  return Math.max(1, Math.round(currentPt - 1))
}

function focusFindReplaceInputs(surface: Element, expandReplace: boolean): void {
  const inputs = surface.querySelectorAll<HTMLInputElement>('.sd-find-replace__input')
  if (expandReplace) {
    const toggleBtn = surface.querySelector<HTMLButtonElement>('.sd-find-replace__options button.sd-find-replace__btn--toggle')
    if (inputs.length < 2 && toggleBtn && !toggleBtn.classList.contains('sd-find-replace__btn--active')) {
      toggleBtn.click()
      requestAnimationFrame(() => {
        const nextInputs = surface.querySelectorAll<HTMLInputElement>('.sd-find-replace__input')
        const findInput = nextInputs[0]
        const replaceInput = nextInputs[1]
        if (findInput?.value && replaceInput) {
          replaceInput.focus({ preventScroll: true })
          replaceInput.select()
        } else if (findInput) {
          findInput.focus({ preventScroll: true })
          findInput.select()
        }
      })
      return
    }
    const findInput = inputs[0]
    const replaceInput = inputs[1]
    if (findInput?.value && replaceInput) {
      replaceInput.focus({ preventScroll: true })
      replaceInput.select()
    } else if (findInput) {
      findInput.focus({ preventScroll: true })
      findInput.select()
    }
    return
  }
  const findInput = inputs[0]
  if (findInput) {
    findInput.focus({ preventScroll: true })
    findInput.select()
  }
}

export {
  registerWordEditorCacheEviction,
  type WordEditorCacheEvictionOptions,
} from './word-cache-lifecycle'

interface WordSuperDocHostProps {
  className?: string
  style?: CSSProperties
  contained?: boolean
  initialDocumentRef: MutableRefObject<File | null>
  documentMode: DocumentMode
  role: NonNullable<SuperDocConfig['role']>
  telemetry: SuperDocConfig['telemetry']
  zoom: SuperDocConfig['zoom']
  user: SuperDocConfig['user']
  modules: SuperDocConfig['modules']
  onReady?: (event: SuperDocReadyEvent) => void
  onEditorCreate?: (event: SuperDocEditorCreateEvent) => void
  onPaginationUpdate?: (event: { totalPages?: number; isProgressive?: boolean; isFinal?: boolean }) => void
  onZoomChange?: (event: SuperDocZoomChangeEvent) => void
  onTransaction?: (event: SuperDocTransactionEvent) => void
  onEditorUpdate?: SuperDocConfig['onEditorUpdate']
  onException?: (event: SuperDocExceptionEvent) => void
}

type WordSuperDocInitConfig = SuperDocConfig & {
  onPaginationUpdate?: (event: { totalPages?: number; isProgressive?: boolean; isFinal?: boolean }) => void
}

function WordSuperDocHost({
  className,
  style,
  contained = false,
  initialDocumentRef,
  documentMode,
  role,
  telemetry,
  zoom,
  user,
  modules,
  onReady,
  onEditorCreate,
  onPaginationUpdate,
  onZoomChange,
  onTransaction,
  onEditorUpdate,
  onException,
}: WordSuperDocHostProps) {
  const reactId = useId()
  const editorId = `superdoc${reactId}`
  const toolbarId = `${editorId}-toolbar`
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const superdocRef = useRef<SuperDocInstance | null>(null)
  const initializingRef = useRef(false)
  const pendingModeRef = useRef<DocumentMode | null>(null)
  const prevModeRef = useRef<DocumentMode>(documentMode)
  const [isLoading, setIsLoading] = useState(true)
  const [hasError, setHasError] = useState(false)

  const callbacksRef = useRef({
    onReady,
    onEditorCreate,
    onPaginationUpdate,
    onZoomChange,
    onTransaction,
    onEditorUpdate,
    onException,
  })
  callbacksRef.current = {
    onReady,
    onEditorCreate,
    onPaginationUpdate,
    onZoomChange,
    onTransaction,
    onEditorUpdate,
    onException,
  }

  useEffect(() => {
    if (prevModeRef.current !== documentMode) {
      if (superdocRef.current) {
        superdocRef.current.setDocumentMode(documentMode)
      } else if (initializingRef.current) {
        pendingModeRef.current = documentMode
      }
    }
    prevModeRef.current = documentMode
  }, [documentMode])

  useEffect(() => {
    setIsLoading(true)
    setHasError(false)
    initializingRef.current = true
    let cancelled = false
    let instance: SuperDocInstance | null = null
    const initialDocument = initialDocumentRef.current
    const initialMode = prevModeRef.current

    void (async () => {
      try {
        const superdocMod = await import('superdoc')
        if (cancelled) {
          return
        }
        const config: WordSuperDocInitConfig = {
          selector: `#${CSS.escape(editorId)}`,
          documentMode: initialMode,
          role,
          contained,
          telemetry,
          zoom,
          onReady: (event: SuperDocReadyEvent) => {
            if (cancelled) {
              return
            }
            setIsLoading(false)
            initializingRef.current = false
            if (pendingModeRef.current && pendingModeRef.current !== initialMode) {
              event.superdoc.setDocumentMode(pendingModeRef.current)
              pendingModeRef.current = null
            }
            callbacksRef.current.onReady?.(event)
          },
          onEditorCreate: (event: SuperDocEditorCreateEvent) => {
            if (!cancelled) {
              callbacksRef.current.onEditorCreate?.(event)
            }
          },
          onPaginationUpdate: (event: { totalPages?: number; isProgressive?: boolean; isFinal?: boolean }) => {
            if (!cancelled) {
              callbacksRef.current.onPaginationUpdate?.(event)
            }
          },
          onZoomChange: (event: SuperDocZoomChangeEvent) => {
            if (!cancelled) {
              callbacksRef.current.onZoomChange?.(event)
            }
          },
          onTransaction: (event: SuperDocTransactionEvent) => {
            if (!cancelled) {
              callbacksRef.current.onTransaction?.(event)
            }
          },
          onEditorUpdate: (event) => {
            if (!cancelled) {
              callbacksRef.current.onEditorUpdate?.(event)
            }
          },
          onException: (event: SuperDocExceptionEvent) => {
            if (!cancelled) {
              callbacksRef.current.onException?.(event)
            }
          },
        }
        if (toolbarRef.current) {
          config.toolbar = `#${CSS.escape(toolbarId)}`
        }
        if (initialDocument !== null) {
          config.document = initialDocument
        }
        if (user) {
          config.user = user
        }
        if (modules) {
          config.modules = modules
        }
        instance = new superdocMod.SuperDoc(config)
        superdocRef.current = instance
      } catch (initError: unknown) {
        if (!cancelled) {
          initializingRef.current = false
          setIsLoading(false)
          setHasError(true)
          console.error('[WordEditor] Failed to initialize SuperDoc:', initError)
          callbacksRef.current.onException?.({
            error: initError instanceof Error ? initError : new Error(String(initError)),
          })
        }
      }
    })()

    return () => {
      cancelled = true
      initializingRef.current = false
      pendingModeRef.current = null
      if (instance) {
        instance.destroy()
        superdocRef.current = null
      }
    }
  }, [contained, editorId, initialDocumentRef, modules, role, telemetry, toolbarId, user, zoom])

  const wrapperClassName = ['superdoc-wrapper', className].filter(Boolean).join(' ')
  const hiddenStyle: CSSProperties | undefined = isLoading ? { display: 'none' } : undefined
  const wrapperStyle: CSSProperties = contained
    ? { ...style, display: 'flex', flexDirection: 'column' }
    : { ...style }
  const editorContainerStyle: CSSProperties = contained
    ? { ...hiddenStyle, flex: 1, minHeight: 0 }
    : { ...hiddenStyle }

  return (
    <div className={wrapperClassName} style={wrapperStyle}>
      <div
        ref={toolbarRef}
        id={toolbarId}
        className="superdoc-toolbar-container"
        style={hiddenStyle}
      />
      <div
        id={editorId}
        className="superdoc-editor-container"
        style={editorContainerStyle}
      />
      {hasError && (
        <div className="superdoc-error-container">
          Failed to load editor. Check console for details.
        </div>
      )}
    </div>
  )
}

export function WordEditor({ filePath, onReady, onDirty, onDirtyChange, onSaveSuccess, onRegisterSave, onRegisterPrint, onRegisterShortcuts }: WordEditorProps) {
  const { language, t } = useTranslation()
  const setCurrentFile = useEditorStore((s) => s.setCurrentFile)
  const { zoom, setZoomPercent } = useDocumentZoom()
  const instanceRef = useRef<SuperDocInstance | null>(null)
  const [superdocInstance, setSuperdocInstance] = useState<SuperDocInstance | null>(null)
  const [totalPages, setTotalPages] = useState<number | null>(null)
  const [isLayoutProgressive, setIsLayoutProgressive] = useState(false)
  const savePathRef = useRef(filePath)
  const saveChainRef = useRef<Promise<void>>(Promise.resolve())
  // Stat of the file as last loaded/saved; compared before overwriting to
  // detect an external modification (wps_04 F5).
  const baselineStatRef = useRef<FileBaselineStat | null>(null)
  const pendingConflictReloadRef = useRef<PendingConflictReload | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const [loadedDocument, setLoadedDocument] = useState<{
    path: string
    reloadToken: number
    file: File | null
    displayName: string
    fileSize: number
  } | null>(null)
  const currentLoadedDocument = loadedDocument
    && loadedDocument.path === filePath
    && loadedDocument.reloadToken === reloadToken
    ? loadedDocument
    : null
  const document = currentLoadedDocument?.file ?? null
  const documentRef = useRef<File | null>(null)
  documentRef.current = document
  const sourceDocumentWeakRef = useRef<WeakRef<File> | null>(null)
  const saveInFlightCountRef = useRef(0)
  const activeExportRef = useRef<ActiveWordExport | null>(null)
  const exportWorkerClientRef = useRef<WordExportWorkerClient | null>(null)
  const [error, setError] = useState<WordLoadError>(null)
  const [errorDetail, setErrorDetail] = useState('')
  const [loadingMode, setLoadingMode] = useState<'word' | 'legacy'>('word')
  const [documentMode, setDocumentMode] = useState<DocumentMode>('editing')
  const documentModeRef = useRef<DocumentMode>(documentMode)
  documentModeRef.current = documentMode
  const handleAddCommentRef = useRef<() => void>(() => {})
  const [wordFontFaces, setWordFontFaces] = useState<SystemFontFace[]>(
    () => getCachedSystemFontFaces(language) ?? createFallbackSystemFontFaces(language),
  )
  const [wordEditorModules, setWordEditorModules] = useState<ReturnType<typeof createFullWordEditorModules>>(() => {
    const initialFaces = getCachedSystemFontFaces(language) ?? createFallbackSystemFontFaces(language)
    return createFullWordEditorModules(initialFaces, language, {
      onAddComment: () => handleAddCommentRef.current(),
    })
  })
  const modulesLanguageRef = useRef<LanguageCode>(language)
  const dirtyStateRef = useRef(createWordDirtyState())
  const lastDocFingerprintRef = useRef<{ doc: unknown; fingerprint: string | null }>({
    doc: null,
    fingerprint: null,
  })
  const onDirtyRef = useRef(onDirty)
  onDirtyRef.current = onDirty
  const onDirtyChangeRef = useRef(onDirtyChange)
  onDirtyChangeRef.current = onDirtyChange
  const languageRef = useRef<LanguageCode>(language)
  languageRef.current = language
  const userRef = useRef({ name: t('wordEditor.user'), email: 'user@local' })
  userRef.current = { name: t('wordEditor.user'), email: 'user@local' }
  const editorUser = useMemo(
    () => ({ ...userRef.current }),
    // Keep user identity stable across UI language switches so @superdoc-dev/react
    // does not destroy and recreate a live SuperDoc instance (which wipes edits).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filePath, reloadToken],
  )
  const isInitializedRef = useRef(false)
  const isReadyRef = useRef(false)
  const activeLoadKeyRef = useRef<string | null>(null)
  const initGateTimerRef = useRef<number | null>(null)
  const popoverPollRafIdsRef = useRef<PopoverPollRafStore>({
    findReplace: null,
    linkPopover: null,
  })
  const editorRootRef = useRef<HTMLDivElement | null>(null)
  const [agentPointer, setAgentPointer] = useState<{ label: string; left: number; top: number } | null>(null)
  const [locateHighlight, setLocateHighlight] = useState<{
    rects: WordLocateHighlightRect[]
    from: number
    to: number
    blockIndex?: number
    blockKind?: WordLocateBlockKind
  } | null>(null)
  const locateHighlightViewRef = useRef<ProseMirrorViewLike | null>(null)
  const clearLocateHighlight = useCallback(() => {
    setLocateHighlight(null)
    if (locateHighlightViewRef.current) {
      clearProseMirrorLocateDecoration(locateHighlightViewRef.current)
      locateHighlightViewRef.current = null
    }
  }, [])
  const [editorInstance, setEditorInstance] = useState<Editor | null>(null)
  const editorRef = useRef<Editor | null>(null)
  const clearMeasurementCacheRef = useRef<(() => void) | null>(null)
  const lastNonMenuFocusRef = useRef<Element | null>(null)
  const [viewMode, setViewMode] = useState<WordViewMode>('page')
  const viewModeRef = useRef<WordViewMode>(viewMode)
  viewModeRef.current = viewMode
  const [eyeCare, setEyeCare] = useState(false)
  const [viewSnapshot, setViewSnapshot] = useState<WordViewSnapshot>({ html: '', outline: [] })
  const [insertTableDialogOpen, setInsertTableDialogOpen] = useState(false)
  const [insertTableDialogMounted, setInsertTableDialogMounted] = useState(false)
  const insertTableFocusRafRef = useRef<number | null>(null)
  const insertTableFocusDisposedRef = useRef(false)
  const outlineNavTokenRef = useRef(0)

  useEffect(() => {
    insertTableFocusDisposedRef.current = false
    return () => {
      insertTableFocusDisposedRef.current = true
      if (insertTableFocusRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(insertTableFocusRafRef.current)
        insertTableFocusRafRef.current = null
      }
    }
  }, [])

  const restoreInsertTableEditorFocus = useCallback((targetEditor: Editor) => {
    if (insertTableFocusDisposedRef.current) return
    const rec = targetEditor as unknown as {
      isDestroyed?: boolean
      commands?: { focus?: () => unknown }
      view?: { focus?: () => void; isDestroyed?: boolean; dom?: HTMLElement | null }
    }
    if (rec.isDestroyed || rec.view?.isDestroyed) return
    if (rec.view?.dom && !rec.view.dom.isConnected) return
    try {
      if (typeof rec.commands?.focus === 'function') rec.commands.focus()
      else rec.view?.focus?.()
    } catch (err) {
      console.warn('[WordEditor] restore focus after insertTable failed:', err)
    }
  }, [])

  const scheduleInsertTableEditorFocus = useCallback((targetEditor: Editor) => {
    if (insertTableFocusDisposedRef.current) return
    if (typeof requestAnimationFrame === 'function') {
      if (insertTableFocusRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(insertTableFocusRafRef.current)
      }
      insertTableFocusRafRef.current = requestAnimationFrame(() => {
        insertTableFocusRafRef.current = null
        restoreInsertTableEditorFocus(targetEditor)
      })
    } else {
      queueMicrotask(() => restoreInsertTableEditorFocus(targetEditor))
    }
  }, [restoreInsertTableEditorFocus])

  const armDirtyTracking = useCallback(() => {
    if (!isReadyRef.current || isInitializedRef.current) return
    if (initGateTimerRef.current !== null) {
      window.clearTimeout(initGateTimerRef.current)
      initGateTimerRef.current = null
    }
    isInitializedRef.current = true
  }, [])

  const isViewingMode = useCallback((): boolean => documentModeRef.current === 'viewing', [])
  const canMutateDocument = useCallback(
    (): boolean => !isViewingMode() && viewModeRef.current === 'page' && !hasOpenModalDialog(),
    [isViewingMode],
  )

  useEffect(() => {
    documentBridge.setWordDocumentMode(documentMode)
    if (documentMode === 'viewing') {
      setInsertTableDialogOpen(false)
    }
  }, [documentMode, editorInstance, superdocInstance])

  handleAddCommentRef.current = () => {
    const inst = instanceRef.current
    if (!inst || isViewingMode()) return
    armDirtyTracking()
    // Defer past the toolbar button's click event bubble; SuperDoc's comment
    // composer mounts with a document click-outside listener that otherwise
    // catches this same click and immediately cancels the pending comment.
    window.setTimeout(() => {
      if (instanceRef.current !== inst || isViewingMode()) return
      const commentsStore = (inst as unknown as {
        commentsStore?: { showAddComment?: (superdoc: SuperDocInstance) => unknown } | null
      }).commentsStore
      commentsStore?.showAddComment?.(inst)
    }, 0)
  }

  const refreshWordViewSnapshot = useCallback((editor = resolveWordEditor(editorRef.current ?? editorInstance, instanceRef.current)) => {
    if (!editor) return
    try {
      const info = editor.doc.info({})
      const html = sanitizeWordAlternateViewHtml(editor.doc.getHtml({}))
      const doc = (editor as unknown as { state?: { doc?: ProseMirrorNodeLike } }).state?.doc
      const docHeadings = collectDocHeadings(doc)
      setViewSnapshot({
        html,
        outline: info.outline.map((item, ordinal) => {
          const idMatches = item.nodeId
            ? docHeadings.filter((entry) => entry.ids.includes(item.nodeId))
            : []
          const matchedHeading = idMatches.length > 0
            ? pickClosestByOrdinal(idMatches, ordinal)
            : docHeadings[ordinal]
          return {
            level: item.level,
            text: getWordOutlineText(editor, item.nodeId, item.text),
            nodeId: item.nodeId,
            pos: matchedHeading?.pos,
            ordinal,
          }
        }),
      })
    } catch (err) {
      console.warn('[WordEditor] view snapshot failed:', err)
    }
  }, [editorInstance])

  // F9: getHtml() + DOMPurify serialize the whole document, so rebuilding the
  // snapshot on every keystroke is O(document) per edit. Coalesce edit-driven
  // refreshes into one trailing 300 ms task; view-mode switches and loads
  // still refresh immediately.
  const viewSnapshotTimerRef = useRef<number | null>(null)
  const clearViewSnapshotTimer = useCallback(() => {
    if (viewSnapshotTimerRef.current !== null) {
      clearTimeout(viewSnapshotTimerRef.current)
      viewSnapshotTimerRef.current = null
    }
  }, [])
  const scheduleViewSnapshotRefresh = useCallback(() => {
    if (viewSnapshotTimerRef.current !== null) return
    viewSnapshotTimerRef.current = window.setTimeout(() => {
      viewSnapshotTimerRef.current = null
      refreshWordViewSnapshot()
    }, 300)
  }, [refreshWordViewSnapshot])

  useEffect(() => {
    if (viewMode !== 'page') {
      clearViewSnapshotTimer()
      refreshWordViewSnapshot()
    } else {
      clearViewSnapshotTimer()
      setViewSnapshot((current) => (
        current.html === '' && current.outline.length === 0
          ? current
          : { html: '', outline: [] }
      ))
    }
  }, [clearViewSnapshotTimer, refreshWordViewSnapshot, viewMode])

  useEffect(() => () => {
    outlineNavTokenRef.current += 1
    clearViewSnapshotTimer()
  }, [clearViewSnapshotTimer])

  const locateAgentText = (text: string | undefined): { left: number; top: number } | null => {
    const root = editorRootRef.current
    if (!root || !text) return null
    const rootRect = root.getBoundingClientRect()
    const walker = globalThis.document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let current: Node | null = walker.nextNode()
    while (current) {
      const content = current.textContent ?? ''
      const index = content.indexOf(text)
      if (index >= 0) {
        const range = globalThis.document.createRange()
        range.setStart(current, index)
        range.setEnd(current, index + text.length)
        const rect = range.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) {
          return { left: rect.left - rootRect.left, top: rect.top - rootRect.top }
        }
      }
      current = walker.nextNode()
    }
    return null
  }

  const locateAgentOffsetSync = (offset: number | undefined): { left: number; top: number } | null => {
    if (typeof offset !== 'number' || !Number.isFinite(offset)) return null
    const root = editorRootRef.current
    const activeEditor = resolveWordEditor(editorRef.current, instanceRef.current)
    const view = (activeEditor as {
      view?: {
        coordsAtPos?: (pos: number) => { left: number; top: number; bottom: number }
        state?: { doc?: { content?: { size?: number } } }
      }
    } | null)?.view
    if (!root || !view?.coordsAtPos) return null
    try {
      const maxPos = view.state?.doc?.content?.size ?? offset
      const clamped = Math.max(0, Math.min(Math.floor(offset), maxPos))
      const coords = view.coordsAtPos(clamped)
      const rootRect = root.getBoundingClientRect()
      if (Number.isFinite(coords.left) && Number.isFinite(coords.top)) {
        const scrollEl = findWordScrollContainer(root)
        if (scrollEl) {
          const scrollRect = scrollEl.getBoundingClientRect()
          if (coords.top < scrollRect.top + 24 || coords.bottom > scrollRect.bottom - 24) {
            const delta = coords.top - scrollRect.top - scrollEl.clientHeight / 3
            scrollEl.scrollTop = Math.max(0, Math.round(scrollEl.scrollTop + delta))
          }
        }
        const refreshed = view.coordsAtPos(clamped)
        return {
          left: Math.max(8, refreshed.left - rootRect.left),
          top: Math.max(8, refreshed.top - rootRect.top),
        }
      }
    } catch {
      /* Fall back to text lookup when PM coords cannot be computed. */
    }
    return null
  }

  useEffect(() => {
    clearLocateHighlight()
  }, [clearLocateHighlight, filePath, reloadToken])

  useEffect(() => {
    if (viewMode !== 'page') {
      clearLocateHighlight()
    }
  }, [clearLocateHighlight, viewMode])

  const locateAgentOffset = async (
    offset: number | undefined,
    isStale?: () => boolean,
    rangeEnd?: number,
    blockKind?: WordLocateBlockKind,
  ): Promise<WordLocateOffsetOutcome | null> => {
    if (typeof offset !== 'number' || !Number.isFinite(offset)) {
      return null
    }
    const activeEditor = resolveWordEditor(editorRef.current, instanceRef.current)
    const view = (activeEditor as { view?: ProseMirrorViewLike } | null)?.view ?? null
    const maxPos = view?.state?.doc?.content?.size ?? offset
    const clamped = Math.max(0, Math.min(Math.floor(offset), maxPos))
    const rawEnd = typeof rangeEnd === 'number' && Number.isFinite(rangeEnd) ? Math.floor(rangeEnd) : clamped
    const clampedEnd = Math.max(clamped, Math.min(rawEnd, maxPos))
    const presentation =
      (activeEditor as { presentationEditor?: ReturnType<typeof resolvePresentationEditor> } | null)?.presentationEditor
      ?? (instanceRef.current ? resolvePresentationEditor(instanceRef.current) : null)
    const scrollOptions = {
      block: 'center' as const,
      behavior: 'auto' as const,
      suppressSelectionSyncScroll: true,
    }
    let scrolled = false
    if (typeof presentation?.scrollToPositionAsync === 'function') {
      try {
        scrolled = Boolean(await presentation.scrollToPositionAsync(clamped, scrollOptions))
      } catch (scrollError) {
        console.debug('[WordEditor] Async presentation scroll failed, falling back to sync coords:', scrollError)
      }
      if (isStale?.()) {
        return null
      }
    } else if (typeof presentation?.scrollToPosition === 'function') {
      try {
        scrolled = Boolean(presentation.scrollToPosition(clamped, scrollOptions))
      } catch (scrollError) {
        console.debug('[WordEditor] Presentation scroll failed, falling back to sync coords:', scrollError)
      }
    }

    const decorationApi = (activeEditor as {
      prosemirrorDecorationApi?: ProseMirrorDecorationApiLike
    } | null)?.prosemirrorDecorationApi ?? null
    const root = editorRootRef.current
    const centerAndMeasure = () => {
      let current = measureWordLocateHighlightRects({
        presentation,
        view,
        root,
        from: clamped,
        to: clampedEnd,
      })
      if (root && current.rangeRects.length > 0) {
        const scrollEl = findWordScrollContainer(root)
        if (scrollEl) {
          const rootRect = root.getBoundingClientRect()
          const scrollRect = scrollEl.getBoundingClientRect()
          const firstRect = current.rangeRects[0]!
          const visibleTop = scrollRect.top - rootRect.top
          const visibleBottom = scrollRect.bottom - rootRect.top
          if (firstRect.top < visibleTop + 24 || firstRect.top + firstRect.height > visibleBottom - 24) {
            const desiredTop = visibleTop + Math.max(40, Math.round(scrollEl.clientHeight * 0.35))
            const delta = firstRect.top - desiredTop
            scrollEl.scrollTop = Math.max(0, Math.round(scrollEl.scrollTop + delta))
            current = measureWordLocateHighlightRects({
              presentation,
              view,
              root,
              from: clamped,
              to: clampedEnd,
            })
          }
        }
      }
      return current
    }

    if (scrolled) {
      // Wait for SuperDoc virtualized page layout to paint rects (up to ~6 frames) before centering & measuring.
      let measured = centerAndMeasure()
      for (let attempt = 0; attempt < 6 && measured.rangeRects.length === 0; attempt += 1) {
        await new Promise<void>((resolveFrame) => {
          requestAnimationFrame(() => resolveFrame())
        })
        if (isStale?.()) {
          return null
        }
        measured = centerAndMeasure()
      }
      if (measured.rangeRects.length > 0) {
        await new Promise<void>((resolveFrame) => {
          requestAnimationFrame(() => resolveFrame())
        })
        if (isStale?.()) {
          return null
        }
        measured = centerAndMeasure()
      }
      if (view) {
        applyProseMirrorLocateDecoration(
          view,
          { from: clamped, to: clampedEnd, blockKind },
          decorationApi,
        )
        locateHighlightViewRef.current = view
      }
      return {
        located: true,
        coords: measured.coords,
        rangeRects: measured.rangeRects,
        from: clamped,
        to: clampedEnd,
        blockKind,
      }
    }

    const syncCoords = locateAgentOffsetSync(clamped)
    if (!syncCoords) {
      return null
    }
    const measured = centerAndMeasure()
    if (view) {
      applyProseMirrorLocateDecoration(
        view,
        { from: clamped, to: clampedEnd, blockKind },
        decorationApi,
      )
      locateHighlightViewRef.current = view
    }
    return {
      located: true,
      coords: measured.coords ?? syncCoords,
      rangeRects: measured.rangeRects,
      from: clamped,
      to: clampedEnd,
      blockKind,
    }
  }

  useEffect(() => {
    if (!locateHighlight) {
      return
    }
    const root = editorRootRef.current
    const scrollEl = findWordScrollContainer(root)
    if (!root || !scrollEl) {
      return
    }
    let rafId: number | null = null
    const syncRects = () => {
      rafId = null
      const activeEditor = resolveWordEditor(editorRef.current, instanceRef.current)
      const view = (activeEditor as { view?: ProseMirrorViewLike } | null)?.view ?? null
      const presentation =
        (activeEditor as { presentationEditor?: ReturnType<typeof resolvePresentationEditor> } | null)?.presentationEditor
        ?? (instanceRef.current ? resolvePresentationEditor(instanceRef.current) : null)
      const measured = measureWordLocateHighlightRects({
        presentation,
        view,
        root,
        from: locateHighlight.from,
        to: locateHighlight.to,
      })
      setLocateHighlight((current) => {
        if (!current || current.from !== locateHighlight.from || current.to !== locateHighlight.to) {
          return current
        }
        return { ...current, rects: measured.rangeRects }
      })
    }
    const onScroll = () => {
      if (rafId !== null) {
        return
      }
      rafId = requestAnimationFrame(syncRects)
    }
    scrollEl.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scrollEl.removeEventListener('scroll', onScroll)
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
      }
    }
  }, [locateHighlight?.from, locateHighlight?.to])

  useEffect(() => {
    let timer: number | null = null
    let disposed = false
    let locateToken = 0

    const showPointer = (label: string, left: number, top: number) => {
      setAgentPointer({ label, left, top })
      if (timer != null) {
        clearTimeout(timer)
      }
      timer = window.setTimeout(() => {
        timer = null
        setAgentPointer(null)
      }, 1800)
    }

    const unsubscribe = documentBridge.subscribeDocumentEvents((event: DocumentEvent) => {
      if (event.engine !== 'superdoc' || !event.operationId) {
        return
      }
      if (
        event.type !== 'operation-prepared'
        && event.type !== 'operation-applied'
        && event.type !== 'cursor-moved'
      ) {
        return
      }

      const hasOffset = typeof event.position?.offset === 'number' && Number.isFinite(event.position.offset)
      if (event.type === 'operation-prepared' && !hasOffset) {
        return
      }
      if ((event.type === 'operation-applied' || event.type === 'cursor-moved') && !hasOffset && !event.text) {
        return
      }

      const token = ++locateToken
      const isStale = () => disposed || locateToken !== token
      const targetRange = resolveWordLocateRangeFromEvent(event)

      void (async () => {
        let offsetOutcome: WordLocateOffsetOutcome | null = null
        if (hasOffset) {
          try {
            offsetOutcome = await locateAgentOffset(
              targetRange?.from ?? event.position?.offset,
              isStale,
              targetRange?.to,
              targetRange?.blockKind,
            )
          } catch (locateError) {
            console.debug('[WordEditor] Word offset navigation failed:', locateError)
          }
          if (isStale()) {
            return
          }
          if (offsetOutcome?.located) {
            setLocateHighlight({
              rects: offsetOutcome.rangeRects,
              from: offsetOutcome.from,
              to: offsetOutcome.to,
              blockIndex: targetRange?.blockIndex,
              blockKind: offsetOutcome.blockKind,
            })
            if (offsetOutcome.coords) {
              showPointer(event.agentName || 'Agent', offsetOutcome.coords.left, offsetOutcome.coords.top)
            } else {
              setAgentPointer(null)
            }
            return
          }
        }

        const textCoords = !hasOffset ? locateAgentText(event.text) : null
        if (!textCoords) {
          if (event.type === 'operation-prepared') {
            return
          }
          const root = editorRootRef.current
          if (!root) {
            return
          }
          showPointer(event.agentName || 'Agent', root.clientWidth / 2, root.clientHeight / 2)
          return
        }
        showPointer(event.agentName || 'Agent', textCoords.left, textCoords.top)
      })()
    })

    const root = editorRootRef.current
    const handlePointerDownClear = () => {
      clearLocateHighlight()
    }
    root?.addEventListener('pointerdown', handlePointerDownClear, true)

    return () => {
      disposed = true
      locateToken += 1
      unsubscribe()
      root?.removeEventListener('pointerdown', handlePointerDownClear, true)
      clearLocateHighlight()
      if (timer != null) {
        clearTimeout(timer)
      }
    }
  }, [clearLocateHighlight])

  useEffect(() => {
    const cached = getCachedSystemFontFaces(language)
    if (cached) {
      setWordFontFaces(cached)
      return
    }
    let cancelled = false
    void loadSystemFontFaces(language).then((fontFaces) => {
      if (cancelled) return
      setWordFontFaces(fontFaces)
    })
    return () => {
      cancelled = true
    }
  }, [language])

  // Hot-patch SuperDoc toolbar font options in-place when system fonts finish
  // loading or UI language changes (zero <SuperDocEditor> remount).
  useEffect(() => {
    if (!superdocInstance || wordFontFaces.length === 0) return
    const inst = superdocInstance as WordSuperdocWithCleanups
    syncWordToolbarFonts(inst.toolbar, wordFontFaces)
  }, [superdocInstance, wordFontFaces])

  useEffect(
    () => installWordToolbarTooltipLocalization(language),
    [language],
  )

  // Live-update SuperDoc toolbar tooltips and the 8×8 color picker when UI
  // language changes without recreating SuperDoc (preserving unsaved edits).
  useEffect(() => {
    if (!superdocInstance) return
    const inst = superdocInstance as WordSuperdocWithCleanups
    syncWordToolbarLanguage(inst.toolbar, language)
    inst.__wordFontColorPickerCleanup?.()
    inst.__wordFontColorPickerCleanup = installWordFontColorPicker({
      toolbar: inst.toolbar,
      root: editorRootRef.current,
      language,
      getEditor: () => resolveWordEditor(editorRef.current, instanceRef.current ?? superdocInstance),
    })
    return () => {
      inst.__wordFontColorPickerCleanup?.()
      delete inst.__wordFontColorPickerCleanup
    }
  }, [language, superdocInstance])

  // Arm dirty detection immediately on the first genuine user edit gesture
  // after onReady (even within the 500ms init-settle window) so early edits
  // never silently bypass dirty tracking / save prompts.
  useEffect(() => {
    if (!superdocInstance) return
    const root = editorRootRef.current
    const isEditorDomTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof Node)) return false
      const ed = resolveWordEditor(editorRef.current, instanceRef.current ?? superdocInstance)
      const dom = (ed as { view?: { dom?: Node | null } } | null)?.view?.dom ?? null
      return Boolean((dom && dom.contains(target)) || (root && root.contains(target) && !isEditableFormControl(target)))
    }
    const onDirectEdit = (event: Event) => {
      if (isEditorDomTarget(event.target)) armDirtyTracking()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isEditorDomTarget(event.target)) return
      if (isImeComposingKeyEvent(event)) return
      if (NON_EDIT_KEYS.has(event.key)) return
      if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        const key = event.key.toLowerCase()
        if (key === 'c' || key === 'a' || key === 'f' || key === 'p' || key === 's' || key === 'w' || key === 'o' || key === '=' || key === '+' || key === '-' || key === '0') {
          return
        }
      }
      armDirtyTracking()
    }
    const onToolbarAction = (event: Event) => {
      if (isWordToolbarControlTarget(event.target)) armDirtyTracking()
    }
    const onClipboardImageRejected = (event: Event) => {
      if (!isEditorDomTarget(event.target)) {
        return
      }
      const detail = (event as CustomEvent<WordClipboardImageRejectedDetail | undefined>).detail
      const reason = detail?.reason === 'too-large' ? 'too-large' : 'unsupported-type'
      showPasteHint(formatWordClipboardImageRejectionHint(reason))
    }
    const onPasteFeedback = (event: Event) => {
      if (!isEditorDomTarget(event.target)) {
        return
      }
      const clipboardEvent = event as ClipboardEvent
      const hint = getNativeClipboardBlockedHtmlImageHint(clipboardEvent.clipboardData)
      if (hint) {
        showPasteHint(hint)
      }
    }
    globalThis.document.addEventListener('beforeinput', onDirectEdit, true)
    globalThis.document.addEventListener('paste', onDirectEdit, true)
    globalThis.document.addEventListener('paste', onPasteFeedback, false)
    globalThis.document.addEventListener(WORD_CLIPBOARD_IMAGE_REJECTED_EVENT, onClipboardImageRejected, true)
    globalThis.document.addEventListener('cut', onDirectEdit, true)
    globalThis.document.addEventListener('drop', onDirectEdit, true)
    globalThis.document.addEventListener('keydown', onKeyDown, true)
    globalThis.document.addEventListener('pointerdown', onToolbarAction, true)
    return () => {
      globalThis.document.removeEventListener('beforeinput', onDirectEdit, true)
      globalThis.document.removeEventListener('paste', onDirectEdit, true)
      globalThis.document.removeEventListener('paste', onPasteFeedback, false)
      globalThis.document.removeEventListener(WORD_CLIPBOARD_IMAGE_REJECTED_EVENT, onClipboardImageRejected, true)
      globalThis.document.removeEventListener('cut', onDirectEdit, true)
      globalThis.document.removeEventListener('drop', onDirectEdit, true)
      globalThis.document.removeEventListener('keydown', onKeyDown, true)
      globalThis.document.removeEventListener('pointerdown', onToolbarAction, true)
    }
  }, [armDirtyTracking, superdocInstance])

  // 字号框输入后直接点回正文也要生效(SuperDoc 原生只在 Enter/Tab 时提交)
  useEffect(() => installWordFontSizeApplyOnBlur(), [])

  useEffect(() => {
    if (!superdocInstance || wordFontFaces.length === 0) return
    return installWordFontPickerSearch({
      language,
      fontFaces: wordFontFaces,
      placeholder: t('excelEditor.fontSearchPlaceholder'),
      emptyMessage: WORD_FONT_EMPTY_TEXTS[language as LanguageCode] ?? WORD_FONT_EMPTY_TEXTS.en,
    })
  }, [language, superdocInstance, t, wordFontFaces])

  // Word 插入表格下拉网格与“更多行列”弹窗
  useEffect(() => {
    if (!superdocInstance) return
    return installWordTablePicker({
      language,
      getEditor: () => resolveWordEditor(editorRef.current, instanceRef.current ?? superdocInstance),
      onOpenCustomDialog: () => {
        if (!isViewingMode()) {
          setInsertTableDialogMounted(true)
          setInsertTableDialogOpen(true)
        }
      },
    })
  }, [editorInstance, isViewingMode, language, superdocInstance])

  // Word 对齐方式下拉高对比度状态同步与消除白框
  useEffect(() => {
    if (!superdocInstance) return
    return installWordAlignmentPolicy({
      getEditor: () => resolveWordEditor(editorRef.current, instanceRef.current ?? superdocInstance),
    })
  }, [editorInstance, superdocInstance])

  useEffect(() => {
    let cancelled = false
    const loadKey = `${filePath}:${reloadToken}`
    activeLoadKeyRef.current = loadKey
    setLoadedDocument(null)
    sourceDocumentWeakRef.current = null
    setError(null)
    setErrorDetail('')
    cleanupWordInstanceHooks(instanceRef.current as WordSuperdocWithCleanups | null)
    instanceRef.current = null
    editorRef.current = null
    setSuperdocInstance(null)
    setEditorInstance(null)
    setTotalPages(null)
    setIsLayoutProgressive(false)
    setDocumentMode('editing')
    setViewMode('page')
    setViewSnapshot({ html: '', outline: [] })
    documentBridge.clear()
    // Re-arm the dirty-detection gate so the freshly loaded document's own
    // initialization updates don't immediately mark the file dirty.
    isInitializedRef.current = false
    isReadyRef.current = false
    if (pendingConflictReloadRef.current?.filePath !== filePath) {
      cancelPendingConflictReload(pendingConflictReloadRef, {
        preserveFilePath: filePath,
        reason: 'Conflict reload cancelled due to file switch',
      })
      dirtyStateRef.current.reset()
      lastDocFingerprintRef.current = { doc: null, fingerprint: null }
    }
    savePathRef.current = resolveSavePathForWord(filePath)
    baselineStatRef.current = null
    if (modulesLanguageRef.current !== languageRef.current) {
      const cached = getCachedSystemFontFaces(languageRef.current)
      if (cached) {
        modulesLanguageRef.current = languageRef.current
        setWordEditorModules(createFullWordEditorModules(cached, languageRef.current, {
          onAddComment: () => handleAddCommentRef.current(),
        }))
      }
    }

    async function load() {
      const isLegacy = isLegacyWordFile(filePath)
      try {
        setLoadingMode(isLegacy ? 'legacy' : 'word')
        // Capture the on-disk stat (F5 conflict detection) in parallel with preparing the Word bytes.
        const [openStat, wordFile] = await Promise.all([
          desktopApi.files.stat(filePath),
          readWordBuffer(filePath, { skipCache: true }),
        ])
        if (cancelled) return
        if (openStat.exists) baselineStatRef.current = openStat
        const { buffer } = wordFile

        const prepared = await prepareWordBytes(filePath, buffer, wordFile.convertedFromLegacy)
        if (cancelled) return

        savePathRef.current = resolveSavePathForWord(filePath)
        const filePart =
          prepared.bytes.byteOffset === 0 && prepared.bytes.byteLength === prepared.bytes.buffer.byteLength
            ? (prepared.bytes.buffer as ArrayBuffer)
            : prepared.bytes.slice().buffer
        const nextFile = new File([filePart], prepared.displayName, {
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        })
        if (typeof WeakRef === 'function') {
          sourceDocumentWeakRef.current = new WeakRef(nextFile)
        } else {
          sourceDocumentWeakRef.current = null
        }
        setLoadedDocument({
          path: filePath,
          reloadToken,
          file: nextFile,
          displayName: prepared.displayName,
          fileSize: prepared.bytes.byteLength,
        })
      } catch (err) {
        console.error('[WordEditor] 加载错误:', err)
        if (!cancelled) {
          rejectPendingConflictReload(pendingConflictReloadRef, filePath, err)
          setErrorDetail(formatWordConverterErrorDetail(err))
          setError(classifyWordLoadError(filePath, err))
        }
      }
    }

    load()
    return () => {
      cancelled = true
      if (activeLoadKeyRef.current === loadKey) activeLoadKeyRef.current = null
      isReadyRef.current = false
      isInitializedRef.current = false
      if (pendingConflictReloadRef.current?.filePath !== filePath) {
        dirtyStateRef.current.reset()
        lastDocFingerprintRef.current = { doc: null, fingerprint: null }
      }
      if (initGateTimerRef.current !== null) {
        window.clearTimeout(initGateTimerRef.current)
        initGateTimerRef.current = null
      }
      clearViewSnapshotTimer()
      if (exportWorkerClientRef.current) {
        exportWorkerClientRef.current.dispose()
        exportWorkerClientRef.current = null
      }
      const prevInstance = instanceRef.current as WordSuperdocWithCleanups | null
      const prevClearMeasurementCache =
        resolveSuperdocClearMeasurementCache(editorRef.current, prevInstance) ??
        clearMeasurementCacheRef.current
      if (prevInstance) {
        prevInstance.__wpsDocxPackager = undefined
      }
      cleanupWordInstanceHooks(prevInstance)
      sourceDocumentWeakRef.current = null
      activeExportRef.current = null
      instanceRef.current = null
      editorRef.current = null
      documentBridge.clear()
      if (activeWordEditorCount <= 1) {
        prevClearMeasurementCache?.()
      }
    }
  }, [clearViewSnapshotTimer, filePath, reloadToken])

  useEffect(() => {
    activeWordEditorCount += 1
    return () => {
      activeWordEditorCount = Math.max(0, activeWordEditorCount - 1)
      if (exportWorkerClientRef.current) {
        exportWorkerClientRef.current.dispose()
        exportWorkerClientRef.current = null
      }
      cancelPendingConflictReload(pendingConflictReloadRef, {
        reason: 'Conflict reload cancelled because editor unmounted',
      })
    }
  }, [])

  // 缩放走 SuperDoc 原生 API：外部 CSS zoom 会破坏它的指针坐标换算（无法编辑）
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  // 仅供新实例首帧使用；对象身份保持稳定，避免 wrapper 把它当作配置变更
  const zoomConfig = useMemo(
    () => ({ initial: Math.round(zoomRef.current * 100) }),
    [filePath],
  )

  const applyZoomWithAnchor = useCallback(
    (targetPercent: number, anchorCoords?: { x: number; y: number }) => {
      const nextPercent = clampWordPercent(targetPercent)
      const currentPercent = Math.round(zoomRef.current * 100)
      const inst = instanceRef.current ?? superdocInstance

      // 跨双页↔单页阈值时，在同一次同步调用里一次性完成锚点采集、Zoom + LayoutMode 切换与滚动恢复，
      // 彻底消除“先以旧模式缩放绘制一帧、随后再切换布局模式”的闪烁跳变。
      if (inst && syncWordLayoutWithZoom(inst, { nextPercent, anchorCoords })) {
        setZoomPercent(nextPercent)
        return
      }

      const root = editorRootRef.current
      const presentation = inst ? resolvePresentationEditor(inst) : null
      const scrollEl = findWordScrollContainer(root)
      const pagesHost = root?.querySelector<HTMLElement>('.presentation-editor__pages') ?? null
      const oldZoom =
        presentation?.zoom && Number.isFinite(presentation.zoom) && presentation.zoom > 0
          ? presentation.zoom
          : currentPercent / 100
      const nextZoom = nextPercent / 100

      const pageAnchor =
        scrollEl && pagesHost ? captureScrollAnchor(scrollEl, pagesHost, anchorCoords, oldZoom) : null

      let targetScrollLeft = 0
      let targetScrollTop = 0
      let hasFallbackAnchor = false

      if (!pageAnchor && scrollEl && oldZoom > 0 && nextZoom > 0) {
        const rect = scrollEl.getBoundingClientRect()
        const anchorX = anchorCoords
          ? Math.max(0, Math.min(scrollEl.clientWidth, anchorCoords.x - rect.left))
          : scrollEl.clientWidth / 2
        const anchorY = anchorCoords
          ? Math.max(0, Math.min(scrollEl.clientHeight, anchorCoords.y - rect.top))
          : scrollEl.clientHeight / 2

        const logicalX = (scrollEl.scrollLeft + anchorX) / oldZoom
        const logicalY = (scrollEl.scrollTop + anchorY) / oldZoom

        targetScrollLeft = Math.max(0, Math.round(logicalX * nextZoom - anchorX))
        targetScrollTop = Math.max(0, Math.round(logicalY * nextZoom - anchorY))
        hasFallbackAnchor = true
      }

      if (inst) {
        try {
          if (Math.round(inst.getZoom()) !== nextPercent) {
            inst.setZoom(nextPercent)
          }
          // SuperDoc.setZoom 仅写入 Vue 响应式 activeZoom，需等待微任务才同步给 PresentationEditor；
          // 此处直接同步调用 presentation.setZoom(nextZoom)，确保 .presentation-editor__pages 与页面节点在当前调用栈内立即完成缩放。
          presentation?.setZoom?.(nextZoom)
        } catch (err) {
          console.warn('[WordEditor] setZoom 失败:', err)
        }
      }

      if (scrollEl && pagesHost && pageAnchor) {
        restoreScrollAnchor(scrollEl, pagesHost, pageAnchor, nextZoom)
      } else if (hasFallbackAnchor && scrollEl) {
        scrollEl.scrollLeft = targetScrollLeft
        scrollEl.scrollTop = targetScrollTop
      }

      setZoomPercent(nextPercent)
    },
    [setZoomPercent, superdocInstance],
  )

  useLayoutEffect(() => {
    if (!superdocInstance) return
    const percent = Math.round(zoom * 100)
    if (Math.round(superdocInstance.getZoom()) !== percent) {
      applyZoomWithAnchor(percent)
    }
  }, [superdocInstance, zoom, applyZoomWithAnchor])

  // SuperDoc's image/table resize overlays cache getBoundingClientRect() in a Vue
  // computed without subscribing to zoom, leaving handles floating at stale
  // pre-zoom coordinates if the user zooms while an overlay is visible.
  useEffect(() => {
    const superEditor = editorRootRef.current?.querySelector<HTMLElement>('.super-editor')
    if (!superEditor) return
    if (superEditor.querySelector('.superdoc-image-resize-overlay, .superdoc-table-resize-overlay')) {
      superEditor.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }))
    }
  }, [zoom])

  // Word 自管 Ctrl+滚轮以鼠标所指位置为焦点无感缩放
  useEffect(() => {
    const root = editorRootRef.current
    if (!root) return

    let wheelRaf: number | null = null
    let wheelTimer: number | null = null
    let wheelIdleTimer: number | null = null
    let wheelGesture = createWheelZoomGestureState()
    let lastFlushAt = Number.NEGATIVE_INFINITY
    let lastClientX = 0
    let lastClientY = 0

    const flushWheel = () => {
      wheelRaf = null
      lastFlushAt = performance.now()
      const { steps, remainder } = consumeWheelZoomSteps(wheelGesture.accumulatedDelta)
      wheelGesture = {
        accumulatedDelta: remainder,
        direction: remainder === 0 ? 0 : wheelGesture.direction,
      }
      if (steps === 0) return

      const currentPercent = Math.round(zoomRef.current * 100)
      const nextPercent = clampWordPercent(currentPercent - steps * 10)
      if (nextPercent !== currentPercent) {
        applyZoomWithAnchor(nextPercent, { x: lastClientX, y: lastClientY })
      }
    }

    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      e.preventDefault()
      e.stopPropagation()

      const delta = normalizeWheelZoomDelta(e.deltaY, e.deltaMode)
      if (delta === 0) return

      lastClientX = e.clientX
      lastClientY = e.clientY
      wheelGesture = accumulateWheelZoomDelta(wheelGesture, delta)

      if (wheelIdleTimer !== null) window.clearTimeout(wheelIdleTimer)
      wheelIdleTimer = window.setTimeout(() => {
        wheelGesture = createWheelZoomGestureState()
        wheelIdleTimer = null
      }, WHEEL_ZOOM_GESTURE_IDLE_MS)

      if (wheelRaf === null && wheelTimer === null) {
        const wait = 16 - (performance.now() - lastFlushAt)
        if (wait <= 0) {
          wheelRaf = requestAnimationFrame(flushWheel)
        } else {
          wheelTimer = window.setTimeout(() => {
            wheelTimer = null
            wheelRaf = requestAnimationFrame(flushWheel)
          }, wait)
        }
      }
    }

    root.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      root.removeEventListener('wheel', onWheel)
      if (wheelRaf !== null) cancelAnimationFrame(wheelRaf)
      if (wheelTimer !== null) window.clearTimeout(wheelTimer)
      if (wheelIdleTimer !== null) window.clearTimeout(wheelIdleTimer)
    }
  }, [applyZoomWithAnchor])

  /**
   * Word 表格拖动调整大小后的撤销/重做修复。
   *
   * SuperDoc 的 TableResizeOverlay 通过 ProseMirror transaction 提交列宽变化，
   * 理论上应自动进入历史栈。但在某些场景（表格首次调整、跨插件 transaction
   * 合并、addToHistory 元信息丢失）下 Ctrl+Z 可能无法回退列宽变化。
   *
   * 修复策略：
   *  1. 在 Word 编辑区域（含挂在 body 上的隐藏 .ProseMirror 宿主与 .word-document-layout）
   *     捕获 Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z，排除工具栏/弹窗输入框及非页面视图，
   *     显式调用 editor.commands.undo / redo，确保快捷键能驱动真正的 PM 历史。
   *  2. 兜底：如果 editor.commands 上没有 undo（SuperDoc 版本差异），
   *     则用 document.execCommand('undo') 走 contentEditable 原生历史，
   *     保证至少粗粒度的撤销仍然可用。
   */
  useEffect(() => {
    if (!editorInstance && !superdocInstance) return

    const root = editorRootRef.current
    if (!root) return

    const isInsideWordCanvas = (target: EventTarget | null): boolean => {
      if (!(target instanceof Node)) return false
      if (isEditableFormControl(target)) return false
      if (isUnrelatedPanelTarget(target)) return false
      const activeEditor = resolveWordEditor(editorRef.current ?? editorInstance, instanceRef.current ?? superdocInstance)
      const editorDom = (activeEditor as { view?: { dom?: Node | null } } | null)?.view?.dom ?? null
      if (editorDom && editorDom.contains(target)) return true
      const layout = root.querySelector('.word-document-layout')
      return Boolean(layout && layout.contains(target))
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingKeyEvent(e)) return
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return
      if (viewModeRef.current !== 'page' || hasOpenModalDialog()) return
      if (!isInsideWordCanvas(e.target)) return

      // Ctrl/Cmd+Shift+Z must be redo; undecorated Z (no shift) is undo.
      const isUndo = (e.key === 'z' || e.key === 'Z') && !e.shiftKey
      const isRedo = (e.key === 'y' || e.key === 'Y')
        || ((e.key === 'z' || e.key === 'Z') && e.shiftKey)

      if (!isUndo && !isRedo) return

      if (isViewingMode()) {
        e.preventDefault()
        e.stopPropagation()
        return
      }

      const activeEditor = resolveWordEditor(editorRef.current ?? editorInstance, instanceRef.current ?? superdocInstance)
      if ((activeEditor as { view?: { composing?: boolean } } | null)?.view?.composing) return
      const cmds = (activeEditor as { commands?: Record<string, unknown> } | null)?.commands

      if (cmds && typeof cmds === 'object') {
        const cmdName = isUndo ? 'undo' : 'redo'
        const fn = (cmds as Record<string, unknown>)[cmdName]
        if (typeof fn === 'function') {
          e.preventDefault()
          e.stopPropagation()
          try {
            fn.call(cmds)
          } catch {
            globalThis.document.execCommand(isUndo ? 'undo' : 'redo')
          }
          return
        }
      }

      // 兜底：走原生 contentEditable undo
      e.preventDefault()
      e.stopPropagation()
      globalThis.document.execCommand(isUndo ? 'undo' : 'redo')
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [editorInstance, isViewingMode, superdocInstance])

  // Track the last non-menu focused/clicked element so top-bar Edit menu clicks do not
  // steal actions intended for Agent Chat, Search, or modal inputs — AND clear stale
  // external focus when clicking back onto the non-focusable Viewing canvas.
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      if (!(event.target instanceof Element)) return
      if (isAppMenuTarget(event.target)) return
      lastNonMenuFocusRef.current = event.target
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return
      if (isAppMenuTarget(event.target)) return
      lastNonMenuFocusRef.current = event.target
    }
    globalThis.document.addEventListener('focusin', onFocusIn, true)
    globalThis.document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      globalThis.document.removeEventListener('focusin', onFocusIn, true)
      globalThis.document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [])

  // Register Word Edit-menu command bridge (Undo, Redo, Cut, Copy, Paste, Select All).
  useEffect(() => {
    if (!editorInstance && !superdocInstance) {
      documentBridge.setWordEditHandler(null)
      return
    }

    const isWordSurfaceTarget = (target: EventTarget | null, activeEditor: WordCommandEditor): boolean => {
      if (!(target instanceof Node)) return false
      const dom = activeEditor.view?.dom ?? null
      if (dom && dom.contains(target)) return true
      const root = editorRootRef.current
      if (!root || !root.contains(target)) return false
      return !isEditableFormControl(target) && !isWordToolbarControlTarget(target)
    }

    const isForeignEditableOrPanel = (target: EventTarget | null, activeEditor: WordCommandEditor): boolean => {
      if (!(target instanceof Element)) return false
      if (isAppMenuTarget(target)) return false
      if (isWordSurfaceTarget(target, activeEditor)) return false
      if (isEditableFormControl(target) || isUnrelatedPanelTarget(target) || isWordToolbarControlTarget(target)) {
        return true
      }
      return target instanceof HTMLElement && target.isContentEditable
    }

    const handleWordEditAction = (
      action: WordEditMenuAction,
      options?: { pasteHint?: string },
    ): boolean => {
      if (viewModeRef.current !== 'page' || hasOpenModalDialog()) return false
      const activeEditor = resolveWordEditor(
        editorRef.current ?? editorInstance,
        instanceRef.current ?? superdocInstance,
      ) as WordCommandEditor | null
      if (!activeEditor) return false

      const activeEl = globalThis.document.activeElement
      if (isForeignEditableOrPanel(activeEl, activeEditor)) return false
      if (!isWordSurfaceTarget(activeEl, activeEditor)) {
        const lastFocus = lastNonMenuFocusRef.current
        if (lastFocus && lastFocus.isConnected && isForeignEditableOrPanel(lastFocus, activeEditor)) {
          return false
        }
      }

      if (
        isViewingMode()
        && (action === 'undo' || action === 'redo' || action === 'cut' || action === 'paste')
      ) {
        return true
      }

      const cmds = activeEditor.commands

      if (action === 'undo' || action === 'redo') {
        if (isImeCompositionActive() || activeEditor.view?.composing) return false
        focusWordEditor(activeEditor)
        armDirtyTracking()
        const fn = cmds?.[action]
        if (typeof fn === 'function') {
          try {
            fn.call(cmds)
          } catch {
            globalThis.document.execCommand(action)
          }
        } else {
          globalThis.document.execCommand(action)
        }
        focusWordEditor(activeEditor)
        return true
      }

      if (action === 'selectAll') {
        focusWordEditor(activeEditor)
        if (typeof cmds?.selectAll === 'function') {
          try {
            cmds.selectAll()
          } catch {
            globalThis.document.execCommand('selectAll')
          }
        } else if (
          typeof cmds?.setTextSelection === 'function'
          && typeof activeEditor.state?.doc?.content?.size === 'number'
        ) {
          cmds.setTextSelection({ from: 0, to: activeEditor.state.doc.content.size })
        } else {
          globalThis.document.execCommand('selectAll')
        }
        focusWordEditor(activeEditor)
        return true
      }

      if (action === 'copy') {
        focusWordEditor(activeEditor)
        const selectedText = getSelectedWordText(activeEditor)
        let copied = false
        try {
          copied = globalThis.document.execCommand('copy')
        } catch {
          copied = false
        }
        if (!copied && selectedText) {
          void navigator.clipboard?.writeText?.(selectedText).catch(() => {})
        }
        focusWordEditor(activeEditor)
        return true
      }

      if (action === 'cut') {
        focusWordEditor(activeEditor)
        const sel = activeEditor.state?.selection
        if (!sel || sel.from === sel.to) return true
        const beforeDoc = activeEditor.state?.doc
        const selectedText = getSelectedWordText(activeEditor)
        armDirtyTracking()
        try {
          globalThis.document.execCommand('cut')
        } catch {
          /* fall through to direct ProseMirror deletion */
        }
        if (activeEditor.state?.doc === beforeDoc) {
          const capturedLoadKey = activeLoadKeyRef.current
          void executeWordMenuCutFallback({
            selectedText,
            isCurrent: () => activeLoadKeyRef.current === capturedLoadKey,
            getEditor: () => resolveWordEditor(
              editorRef.current ?? editorInstance,
              instanceRef.current ?? superdocInstance,
            ) as WordClipboardEditorLike | null,
            armDirtyTracking,
            focusEditor: (editor) => focusWordEditor(editor as WordCommandEditor),
            onError: showPasteHint,
            errorMessage: t('errors.clipboard-write-failed'),
          })
          return true
        }
        focusWordEditor(activeEditor)
        return true
      }

      if (action === 'paste') {
        focusWordEditor(activeEditor)
        armDirtyTracking()
        const beforeDoc = activeEditor.state?.doc
        let pasted = false
        try {
          pasted = globalThis.document.execCommand('paste')
        } catch {
          pasted = false
        }
        if (pasted && activeEditor.state?.doc !== beforeDoc) {
          focusWordEditor(activeEditor)
          return true
        }

        const capturedLoadKey = activeLoadKeyRef.current
        const hint = options?.pasteHint ?? t('menu.pasteHint')
        void executeWordMenuPasteFallback({
          hint,
          isCurrent: () => activeLoadKeyRef.current === capturedLoadKey && canMutateDocument(),
          getEditor: () => resolveWordEditor(
            editorRef.current ?? editorInstance,
            instanceRef.current ?? superdocInstance,
          ) as WordClipboardEditorLike | null,
          armDirtyTracking,
          focusEditor: (editor) => focusWordEditor(editor as WordCommandEditor),
          onHint: showPasteHint,
        })
        return true
      }

      return false
    }

    documentBridge.setWordEditHandler(handleWordEditAction)
    return () => {
      documentBridge.setWordEditHandler(null)
    }
  }, [armDirtyTracking, canMutateDocument, editorInstance, isViewingMode, superdocInstance, t])

  const readWordDocFingerprint = useCallback((): string | null => {
    const activeEditor = resolveWordEditor(editorRef.current, instanceRef.current)
    const doc = (activeEditor as { state?: { doc?: unknown } } | null)?.state?.doc
    if (doc !== null && doc !== undefined && lastDocFingerprintRef.current.doc === doc) {
      return lastDocFingerprintRef.current.fingerprint
    }
    const fingerprint = fingerprintWordDoc(doc)
    lastDocFingerprintRef.current = { doc: doc ?? null, fingerprint }
    return fingerprint
  }, [])

  const enqueueWordSave = useCallback((mode: 'save' | 'save-as'): Promise<void> => {
    const instance = instanceRef.current
    if (!instance) return Promise.resolve()
    saveInFlightCountRef.current += 1
    const save = saveChainRef.current.then(async () => {
      if (instanceRef.current !== instance) return
      dirtyStateRef.current.syncContentFingerprint(readWordDocFingerprint())
      const saveEpoch = dirtyStateRef.current.captureSaveEpoch()
      const sourceDocument = documentRef.current ?? sourceDocumentWeakRef.current?.deref() ?? null
      if (canUseWordExportWorker()) {
        if (!exportWorkerClientRef.current) {
          exportWorkerClientRef.current = new WordExportWorkerClient()
        }
        const workerClient = exportWorkerClientRef.current
        ;(instance as WordSuperdocWithCleanups).__wpsDocxPackager = (payload) =>
          workerClient.packageDocx(payload)
      }
      const blob = await exportWordDocumentForSave({
        exportDocx: () => instance.export({ triggerDownload: false }),
        tracker: activeExportRef,
        sourceDocument,
        isCurrent: () => instanceRef.current === instance,
      })
      if (!blob) return

      let decision: SaveConflictDecision = mode === 'save-as' ? 'save-as' : 'proceed'
      if (mode === 'save') {
        // F5: external-modification check runs before any overwrite or save
        // prompt. Reload discards local edits; save-as routes through the file
        // picker below.
        decision = await checkSaveConflict({
          filePath,
          baseline: baselineStatRef.current,
          stat: (path) => desktopApi.files.stat(path),
          confirm: (message) => confirmDialog(message),
          conflictMessage: t('appShell.externalSaveConflict'),
        })
        if (instanceRef.current !== instance) return
        if (decision === 'reload') {
          const pendingReload = beginPendingConflictReload(pendingConflictReloadRef, filePath)
          setReloadToken((value) => value + 1)
          await pendingReload.promise
          return
        }
      }

      let target = savePathRef.current
      const isLegacySource = isLegacyWordFile(filePath)
      // Legacy .doc/.odt sources route through Save As instead of probing
      // ungranted candidate paths with stat or silently overwriting an existing DOCX.
      if (
        decision === 'save-as'
        || !desktopApi.files.getGrantId(target)
        || (isLegacySource && target === resolveSavePathForWord(filePath))
      ) {
        const defaultName = target.split(/[/\\]/).pop() || 'document.docx'
        const selected = await selectGuardedSaveAsPath(defaultName, filePath)
        if (instanceRef.current !== instance) return
        if (!selected) {
          if (mode === 'save-as') return
          throw new Error(t('errors.cancelled'))
        }
        target = selected
      }
      const bytes = await blob.arrayBuffer()
      if (instanceRef.current !== instance) return
      const expectedBaseline = mode === 'save' && isSamePath(target, filePath)
        ? toSaveBaseline(baselineStatRef.current)
        : undefined
      try {
        await saveFileBuffer(target, bytes, expectedBaseline ? { expectedBaseline } : undefined)
      } catch (error) {
        if (!isFileConflictError(error) || mode !== 'save' || !isSamePath(target, filePath)) {
          throw error
        }
        const choice = await resolveFileConflictChoice({
          fileName: target.split(/[/\\]/).pop() || target,
          filePath: target,
          confirm: (message) => confirmDialog(message),
          conflictMessage: t('appShell.externalSaveConflict'),
        })
        if (instanceRef.current !== instance) {
          return
        }
        if (choice === 'overwrite') {
          await saveFileBuffer(target, bytes, { forceOverwrite: true })
        } else if (choice === 'reload') {
          const pendingReload = beginPendingConflictReload(pendingConflictReloadRef, filePath)
          setReloadToken((value) => value + 1)
          await pendingReload.promise
          return
        } else if (choice === 'save-as') {
          const defaultName = target.split(/[/\\]/).pop() || 'document.docx'
          const selected = await selectGuardedSaveAsPath(defaultName, filePath)
          if (instanceRef.current !== instance) {
            return
          }
          if (!selected) {
            throw new Error(t('errors.cancelled'))
          }
          target = selected
          await saveFileBuffer(target, bytes)
        } else {
          throw new Error(t('errors.cancelled'))
        }
      }
      if (instanceRef.current !== instance) return
      const previousBaselineStat = baselineStatRef.current
      let nextBaselineStat: FileBaselineStat | null = null
      // Our write becomes the new conflict baseline once committed. Never fail
      // an already completed save if the follow-up stat call fails.
      try {
        const nextStat = await desktopApi.files.stat(target)
        if (instanceRef.current !== instance) return
        nextBaselineStat = nextStat.exists ? nextStat : null
      } catch (err) {
        console.warn('[WordEditor] post-save stat failed:', err)
        if (instanceRef.current !== instance) return
        nextBaselineStat = null
      }
      dirtyStateRef.current.syncContentFingerprint(readWordDocFingerprint())
      if (!isSamePath(target, filePath)) {
        if (dirtyStateRef.current.hasEditsSince(saveEpoch)) {
          baselineStatRef.current = previousBaselineStat
          onDirtyRef.current()
          return
        }
        savePathRef.current = target
        baselineStatRef.current = nextBaselineStat
        dirtyStateRef.current.completeSave(saveEpoch)
        onSaveSuccess(target)
        setCurrentFile(target)
        return
      }
      baselineStatRef.current = nextBaselineStat
      if (dirtyStateRef.current.completeSave(saveEpoch)) {
        onSaveSuccess(target)
      } else {
        onDirtyRef.current()
      }
    }).finally(() => {
      saveInFlightCountRef.current = Math.max(0, saveInFlightCountRef.current - 1)
    })
    // Failure belongs to the individual caller and must not block the next save.
    saveChainRef.current = save.catch(() => undefined)
    return save
  }, [filePath, onSaveSuccess, readWordDocFingerprint, setCurrentFile, t])

  useEffect(() => {
    onRegisterSave(() => enqueueWordSave('save'))
    return () => onRegisterSave(null)
  }, [enqueueWordSave, onRegisterSave])

  useEffect(
    () => registerDocumentDirtyProbe(filePath, () => {
      dirtyStateRef.current.syncContentFingerprint(readWordDocFingerprint())
      return dirtyStateRef.current.isDirty()
    }),
    [filePath, readWordDocFingerprint],
  )

  useEffect(() => {
    return registerWordEditorCacheEviction({
      filePath,
      isReady: () => isReadyRef.current,
      isDirty: () => {
        dirtyStateRef.current.syncContentFingerprint(readWordDocFingerprint())
        return dirtyStateRef.current.isDirty()
      },
      isSaving: () => saveInFlightCountRef.current > 0 || activeExportRef.current !== null,
      hasPendingConflictReload: () => pendingConflictReloadRef.current !== null,
      isAgentMutating: () => documentBridge.isAgentMutating(),
      hasCachedOriginalFile: () => documentRef.current !== null,
      releaseOriginalFile: () => {
        documentRef.current = null
        setLoadedDocument((current) => {
          if (!current || current.path !== filePath || current.file === null) {
            return current
          }
          return { ...current, file: null }
        })
      },
    })
  }, [filePath, readWordDocFingerprint])

  useEffect(() => {
    if (!superdocInstance && !editorInstance) return
    const resolved = resolveSuperdocClearMeasurementCache(
      editorRef.current ?? editorInstance,
      instanceRef.current ?? superdocInstance,
    )
    if (resolved) {
      clearMeasurementCacheRef.current = resolved
    }
    return registerCacheEvictionParticipant({
      id: 'superdoc-measurement-cache',
      evictIdle: () => 0,
      clear: () => {
        const clearFn =
          resolveSuperdocClearMeasurementCache(
            editorRef.current ?? editorInstance,
            instanceRef.current ?? superdocInstance,
          ) ?? clearMeasurementCacheRef.current
        clearFn?.()
      },
    })
  }, [editorInstance, superdocInstance])

  // Print lifecycle: lazily load the print controller only when the user
  // initiates printing (Ctrl+P / File -> Print) or browser print media activates.
  useEffect(() => {
    if (!superdocInstance) {
      onRegisterPrint?.(null)
      return
    }

    let disposed = false
    let controller: WordPrintController | null = null
    let controllerPromise: Promise<WordPrintController | null> | null = null
    let printMediaActive = false

    const ensureController = (): Promise<WordPrintController | null> => {
      if (disposed) {
        return Promise.resolve(null)
      }
      if (controller) {
        return Promise.resolve(controller)
      }
      if (!controllerPromise) {
        controllerPromise = import('../word-print')
          .then(({ createWordPrintController }) => {
            if (disposed) {
              return null
            }
            const created = createWordPrintController({
              getSuperdoc: () => instanceRef.current ?? superdocInstance,
              getRoot: () => editorRootRef.current,
            })
            controller = created
            return created
          })
          .catch((error: unknown) => {
            controllerPromise = null
            console.error('[WordEditor] Failed to load word-print module:', error)
            return null
          })
      }
      return controllerPromise
    }

    const triggerPrint = () => {
      if (disposed) {
        return
      }
      if (controller) {
        controller.triggerPrint()
        return
      }
      void ensureController().then((loaded) => {
        if (!disposed && loaded) {
          loaded.triggerPrint()
        }
      })
    }

    const handleEnterPrint = () => {
      printMediaActive = true
      if (controller) {
        controller.prepareForPrint()
        return
      }
      void ensureController().then((loaded) => {
        if (!disposed && loaded && printMediaActive) {
          loaded.prepareForPrint()
        }
      })
    }

    const handleExitPrint = () => {
      printMediaActive = false
      if (controller) {
        controller.restoreAfterPrint()
      }
    }

    const printMediaQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('print')
      : null

    const onPrintMediaChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        handleEnterPrint()
      } else {
        handleExitPrint()
      }
    }

    window.addEventListener('beforeprint', handleEnterPrint)
    window.addEventListener('afterprint', handleExitPrint)
    printMediaQuery?.addEventListener?.('change', onPrintMediaChange)
    if (printMediaQuery?.matches) {
      handleEnterPrint()
    }

    onRegisterPrint?.(triggerPrint)

    return () => {
      disposed = true
      printMediaActive = false
      window.removeEventListener('beforeprint', handleEnterPrint)
      window.removeEventListener('afterprint', handleExitPrint)
      printMediaQuery?.removeEventListener?.('change', onPrintMediaChange)
      onRegisterPrint?.(null)
      if (controller) {
        controller.dispose()
        controller = null
      }
    }
  }, [onRegisterPrint, superdocInstance])

  // Register Word-specific Office shortcut handlers (find/replace, link,
  // paste plain text, save as, alignment, formatting, font size, zoom).
  useEffect(() => {
    if (!onRegisterShortcuts) return

    const getActiveEditor = (): Editor | null =>
      resolveWordEditor(editorRef.current ?? editorInstance, instanceRef.current ?? superdocInstance)

    const canRunEditingCommand = (): boolean => canMutateDocument()

    const canRunZoomShortcut = (): boolean => {
      if (hasOpenModalDialog() || isImeCompositionActive()) return false
      const activeEl = globalThis.document.activeElement
      if (isUnrelatedPanelTarget(activeEl) || isEditableFormControl(activeEl)) return false
      return true
    }

    const openFindReplace = (expandReplace: boolean): boolean => {
      if (hasOpenModalDialog()) return false
      const existing = globalThis.document.querySelector('.sd-find-replace')
      if (existing) {
        cancelPopoverRafSlot(popoverPollRafIdsRef.current, 'findReplace')
        focusFindReplaceInputs(existing, expandReplace)
        return true
      }

      const root = editorRootRef.current
      const activeEditor = getActiveEditor()
      const superdocRoot = root?.querySelector<HTMLElement>('.superdoc') ?? null
      const editorDom = (activeEditor as { view?: { dom?: HTMLElement | null } } | null)?.view?.dom ?? null
      const focusTarget = editorDom ?? superdocRoot
      if (!focusTarget) return false

      if (focusTarget === superdocRoot && superdocRoot.tabIndex < 0 && !superdocRoot.hasAttribute('tabindex')) {
        superdocRoot.tabIndex = -1
      }
      focusTarget.focus({ preventScroll: true })
      if (superdocRoot && !superdocRoot.contains(globalThis.document.activeElement)) {
        if (superdocRoot.tabIndex < 0 && !superdocRoot.hasAttribute('tabindex')) {
          superdocRoot.tabIndex = -1
        }
        superdocRoot.focus({ preventScroll: true })
      }

      const dispatchTarget = superdocRoot ?? editorDom ?? root
      if (!dispatchTarget) return false

      runWithoutGlobalOfficeShortcuts(() => {
        dispatchTarget.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'f',
          code: 'KeyF',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }))
      })

      startPopoverRafPoll(popoverPollRafIdsRef.current, 'findReplace', 30, () => {
        const surface = globalThis.document.querySelector('.sd-find-replace')
        if (!surface) return false
        focusFindReplaceInputs(surface, expandReplace)
        return true
      })
      return true
    }

    const navigateFindMatch = (direction: 'next' | 'prev'): boolean => {
      if (hasOpenModalDialog()) return false
      const surface = globalThis.document.querySelector('.sd-find-replace')
      if (!surface) {
        return openFindReplace(false)
      }
      const navButtons = surface.querySelectorAll<HTMLButtonElement>('.sd-find-replace__nav button')
      const btn = direction === 'prev' ? navButtons[0] : navButtons[1]
      if (btn && !btn.disabled) {
        btn.click()
      }
      return true
    }

    let linkPopoverRequestId = 0
    let linkPopoverRafId: number | null = null
    const cancelPendingLinkPopover = () => {
      linkPopoverRequestId += 1
      if (linkPopoverRafId !== null) {
        cancelAnimationFrame(linkPopoverRafId)
        linkPopoverRafId = null
      }
    }
    const isControlDisabled = (el: HTMLElement | null): boolean =>
      Boolean(
        el && (
          (el as HTMLButtonElement).disabled
          || el.getAttribute('aria-disabled') === 'true'
          || el.classList.contains('sd-disabled')
          || el.closest('.sd-disabled')
        ),
      )
    const focusLinkPopoverInput = (popover: Element): void => {
      const urlInput = popover.querySelector<HTMLInputElement>('.url-input-row input:not([readonly])')
        ?? popover.querySelector<HTMLInputElement>('input:not([readonly])')
      if (urlInput) {
        urlInput.focus({ preventScroll: true })
        urlInput.select()
      }
    }

    const openLinkPopover = (): boolean => {
      // Consume Ctrl+K as a no-op in Viewing mode before canRunEditingCommand().
      if (isViewingMode()) return true
      if (!canRunEditingCommand()) return false
      const existingPopover = globalThis.document.querySelector('.link-input-ctn')
      if (existingPopover) {
        cancelPendingLinkPopover()
        focusLinkPopoverInput(existingPopover)
        return true
      }
      type ToolbarItemState = {
        name?: { value?: string }
        type?: string
        expand?: { value: boolean }
        disabled?: { value?: boolean }
      }
      const inst = (instanceRef.current ?? superdocInstance) as WordSuperdocWithCleanups | null
      const toolbar = inst?.toolbar as {
        toolbarItems?: ToolbarItemState[]
        overflowItems?: ToolbarItemState[]
        getToolbarItemByName?: (name: string) => ToolbarItemState | undefined
      } | null | undefined
      const root = editorRootRef.current
      const linkItem = toolbar?.getToolbarItemByName?.('link')
      if (linkItem?.disabled?.value) return false
      const findPrimaryLinkButton = (): HTMLElement | null => {
        if (!root) return null
        for (const c of root.querySelectorAll<HTMLElement>('[aria-label="Link dropdown"], [data-item="btn-link"]')) {
          if (!c.closest('.superdoc-toolbar-overflow')) return c
        }
        return null
      }
      const findOverflowLinkButton = (): HTMLElement | null =>
        root?.querySelector<HTMLElement>(
          '.superdoc-toolbar-overflow [aria-label="Link dropdown"], .superdoc-toolbar-overflow [data-item="btn-link"]',
        ) ?? null
      const scheduleFocusLinkInput = (requestId: number) => {
        let attempts = 0
        const focusLinkInput = () => {
          linkPopoverRafId = null
          if (requestId !== linkPopoverRequestId) return
          const popover = globalThis.document.querySelector('.link-input-ctn')
          if (popover) { focusLinkPopoverInput(popover); return }
          attempts += 1
          if (attempts < 20) linkPopoverRafId = requestAnimationFrame(focusLinkInput)
        }
        linkPopoverRafId = requestAnimationFrame(focusLinkInput)
      }
      const primaryLinkBtn = findPrimaryLinkButton()
      const isLinkInOverflow = Boolean(
        toolbar?.overflowItems?.some((item) => item === linkItem || item.name?.value === 'link'),
      )
      if (isLinkInOverflow && !primaryLinkBtn) {
        const overflowItem = toolbar?.getToolbarItemByName?.('overflow')
          ?? toolbar?.toolbarItems?.find((item) => item.type === 'overflow' || item.name?.value === 'overflow')
        const isOverflowOpen = Boolean(overflowItem?.expand?.value)
          || Boolean(root?.querySelector('.superdoc-toolbar-overflow'))
        const openFromOverflow = (btn: HTMLElement): boolean => {
          if (isControlDisabled(btn) || linkItem?.disabled?.value) return false
          btn.click()
          if (linkItem?.expand && !linkItem.expand.value) linkItem.expand.value = true
          scheduleFocusLinkInput(linkPopoverRequestId)
          return true
        }
        if (!isOverflowOpen) {
          if (overflowItem?.disabled?.value) return false
          const trigger = root?.querySelector<HTMLElement>(
            '.overflow-menu-trigger button, [aria-label="Overflow items"], [data-item="btn-overflow"]',
          ) ?? null
          if (isControlDisabled(trigger)) return false
          cancelPendingLinkPopover()
          if (trigger) trigger.click()
          else if (overflowItem?.expand) overflowItem.expand.value = true
          else return false
        } else {
          cancelPendingLinkPopover()
          const btn = findOverflowLinkButton()
          if (btn) return openFromOverflow(btn)
        }
        const requestId = linkPopoverRequestId
        let mountAttempts = 0
        const pollOverflow = () => {
          linkPopoverRafId = null
          if (requestId !== linkPopoverRequestId) return
          const btn = findOverflowLinkButton()
          if (btn) { openFromOverflow(btn); return }
          mountAttempts += 1
          if (mountAttempts < 20) linkPopoverRafId = requestAnimationFrame(pollOverflow)
        }
        linkPopoverRafId = requestAnimationFrame(pollOverflow)
        return true
      }
      cancelPendingLinkPopover()
      let opened = false
      if (linkItem?.expand) { linkItem.expand.value = true; opened = true }
      else if (primaryLinkBtn && !isControlDisabled(primaryLinkBtn)) { primaryLinkBtn.click(); opened = true }
      if (!opened) return false
      scheduleFocusLinkInput(linkPopoverRequestId)
      return true
    }

    const pastePlainText = async (pasteHint?: string): Promise<void> => {
      if (!canRunEditingCommand()) return
      const capturedLoadKey = activeLoadKeyRef.current
      await pastePlainTextIntoWordEditor({
        hint: pasteHint ?? t('menu.pasteHint'),
        readText: async () => {
          const read = await readClipboardText()
          if (!read.ok) throw new Error('clipboard-read-failed')
          return read.text
        },
        isCurrent: () => activeLoadKeyRef.current === capturedLoadKey && canRunEditingCommand(),
        getEditor: () => getActiveEditor() as WordClipboardEditorLike | null,
        armDirtyTracking,
      })
    }

    const saveAs = (): Promise<void> => enqueueWordSave('save-as')

    const runMutatingCommand = (runner: (editor: Editor) => boolean): boolean => {
      if (!canRunEditingCommand()) return false
      const activeEditor = getActiveEditor()
      if (!activeEditor) return false
      armDirtyTracking()
      try {
        return runner(activeEditor)
      } catch (err) {
        console.warn('[WordEditor] shortcut command failed:', err)
        return false
      }
    }

    const setAlignment = (alignment: 'left' | 'center' | 'right' | 'justify'): boolean =>
      runMutatingCommand((activeEditor) => {
        const cmds = (activeEditor as { commands?: { setTextAlign?: (align: string) => boolean } }).commands
        if (typeof cmds?.setTextAlign !== 'function') return false
        return Boolean(cmds.setTextAlign(alignment))
      })

    const clearFormatting = (): boolean =>
      runMutatingCommand((activeEditor) => {
        const cmds = (activeEditor as {
          commands?: {
            clearFormat?: () => boolean
            unsetAllMarks?: () => boolean
          }
        }).commands
        if (typeof cmds?.clearFormat === 'function') {
          return Boolean(cmds.clearFormat())
        }
        const chainFn = (activeEditor as unknown as {
          chain?: () => {
            clearNodes?: () => { unsetAllMarks?: () => { run?: () => boolean } }
          }
        }).chain
        if (typeof chainFn === 'function') {
          return Boolean(chainFn().clearNodes?.().unsetAllMarks?.().run?.())
        }
        if (typeof cmds?.unsetAllMarks === 'function') {
          return Boolean(cmds.unsetAllMarks())
        }
        return false
      })

    const toggleMark = (cmdName: 'toggleBold' | 'toggleItalic' | 'toggleUnderline' | 'toggleStrike'): boolean =>
      runMutatingCommand((activeEditor) => {
        const cmds = (activeEditor as { commands?: Record<string, (() => boolean) | undefined> }).commands
        const fn = cmds?.[cmdName]
        if (typeof fn !== 'function') return false
        return Boolean(fn.call(cmds))
      })

    const stepFontSize = (direction: 1 | -1): boolean =>
      runMutatingCommand((activeEditor) => {
        const ed = activeEditor as unknown as {
          getAttributes?: (name: string) => Record<string, unknown>
          commands?: { setFontSize?: (size: string | number) => boolean }
        }
        if (typeof ed.commands?.setFontSize !== 'function') return false
        const attrs = ed.getAttributes?.('textStyle')
        const currentPt = parseWordFontSizePt(attrs?.fontSize) ?? 11
        const nextPt = stepWordFontSizePt(currentPt, direction)
        return Boolean(ed.commands.setFontSize(`${nextPt}pt`))
      })

    const handlers: ShortcutHandlerMap = {
      saveAs,
      find: () => openFindReplace(false),
      replace: () => {
        if (isViewingMode() && viewModeRef.current === 'page' && !hasOpenModalDialog()) return true
        if (!canRunEditingCommand()) return false
        return openFindReplace(true)
      },
      findNext: () => navigateFindMatch('next'),
      findPrevious: () => navigateFindMatch('prev'),
      hyperlink: () => openLinkPopover(),
      pasteTextOnly: (invocation) => pastePlainText(invocation?.pasteHint),
      alignLeft: () => setAlignment('left'),
      alignCenter: () => setAlignment('center'),
      alignRight: () => setAlignment('right'),
      alignJustify: () => setAlignment('justify'),
      clearFormat: () => clearFormatting(),
      bold: () => toggleMark('toggleBold'),
      italic: () => toggleMark('toggleItalic'),
      underline: () => toggleMark('toggleUnderline'),
      strikethrough: () => toggleMark('toggleStrike'),
      increaseFont: () => stepFontSize(1),
      decreaseFont: () => stepFontSize(-1),
      zoomIn: () => {
        if (!canRunZoomShortcut()) return false
        applyZoomWithAnchor(clampWordPercent(Math.round(zoomRef.current * 100) + 10))
      },
      zoomOut: () => {
        if (!canRunZoomShortcut()) return false
        applyZoomWithAnchor(clampWordPercent(Math.round(zoomRef.current * 100) - 10))
      },
      zoomReset: () => {
        if (!canRunZoomShortcut()) return false
        applyZoomWithAnchor(100)
      },
    }

    onRegisterShortcuts(handlers)
    return () => {
      cancelPendingLinkPopover()
      cancelAllPopoverRafPolls(popoverPollRafIdsRef.current)
      onRegisterShortcuts(null)
    }
  }, [
    applyZoomWithAnchor,
    armDirtyTracking,
    canMutateDocument,
    editorInstance,
    enqueueWordSave,
    isViewingMode,
    onRegisterShortcuts,
    superdocInstance,
    t,
  ])

  if (error) {
    const errorDescription = error === 'dependency-missing'
      ? t('wordEditor.legacyDocCorrupt')
      : error === 'timeout'
        ? t('errors.timeout')
        : error === 'file-too-large'
          ? t('errors.file-too-large')
          : error === 'conversion-failed'
            ? t('errors.conversion-failed')
            : null
    return (
      <LiveFeedback
        variant="error"
        data-testid="word-load-error"
        data-error-code={error}
        className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-sm text-destructive"
      >
        <p className="font-medium">{t('wordEditor.cannotLoad')}</p>
        {errorDescription && (
          <p className="max-w-md text-center text-muted-foreground">
            {errorDescription}
          </p>
        )}
        {errorDetail && errorDetail !== errorDescription && (
          <p className="max-w-md break-words text-center text-xs text-muted-foreground">
            {errorDetail}
          </p>
        )}
        <button
          type="button"
          className="mt-1 inline-flex items-center justify-center rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-accent hover:text-accent-foreground"
          data-testid="word-load-retry"
          onClick={() => {
            void (async () => {
              setError(null)
              setErrorDetail('')
              try {
                await desktopApi.process.probeDependencies()
              } catch (probeError) {
                console.warn('[WordEditor] Failed to refresh converter dependencies:', probeError)
              }
              setReloadToken((value) => value + 1)
            })()
          }}
        >
          {t('wordEditor.retry')}
        </button>
      </LiveFeedback>
    )
  }

  if (!currentLoadedDocument) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
        <WaitingText
          text={t(loadingMode === 'legacy' ? 'wordEditor.parsingDoc' : 'wordEditor.loading')}
        />
      </div>
    )
  }

  return (
    // 面板不加 transform/contain：transform 会劫持 SuperDoc fixed 定位层的
    // 包含块，contain:paint 会裁掉工具栏 ⋯ 下拉
    <div
      ref={editorRootRef}
      className="word-editor-panel relative h-full min-h-0 w-full flex-1"
      data-word-document-mode={documentMode}
      data-word-view-mode={viewMode}
      data-word-eye-care={eyeCare ? 'true' : 'false'}
      data-manages-document-zoom
    >
      <WordDocumentLayout
        superdoc={superdocInstance}
        totalPages={totalPages}
        isLayoutProgressive={isLayoutProgressive}
      >
        <WordSuperDocHost
          key={`${filePath}:${reloadToken}:${currentLoadedDocument.displayName}:${currentLoadedDocument.fileSize}`}
          className="min-h-0 flex-1"
          style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' }}
          contained
          initialDocumentRef={documentRef}
          documentMode={documentMode}
          role="editor"
          telemetry={SUPERDOC_TELEMETRY_DISABLED}
          zoom={zoomConfig}
          onEditorCreate={({ editor }) => {
            if (activeLoadKeyRef.current !== `${filePath}:${reloadToken}`) return
            editorRef.current = editor
            setEditorInstance(editor)
          }}
          onPaginationUpdate={(event: {
            totalPages?: number
            isProgressive?: boolean
            isFinal?: boolean
          }) => {
            if (activeLoadKeyRef.current !== `${filePath}:${reloadToken}`) {
              return
            }
            const progressive = event?.isProgressive === true && event?.isFinal !== true
            setIsLayoutProgressive(progressive)
            // 构造期回调不会漏掉 onReady 前后的首轮分页事件。
            const nextTotalPages = event?.totalPages
            if (typeof nextTotalPages === 'number' && nextTotalPages > 0) {
              setTotalPages((prev) => {
                if (progressive && prev !== null && nextTotalPages < prev) {
                  return prev
                }
                return nextTotalPages
              })
            }
          }}
          onZoomChange={(event: { zoom?: number }) => {
            if (activeLoadKeyRef.current !== `${filePath}:${reloadToken}`) return
            // SuperDoc 工具栏缩放下拉等内部来源回写全局缩放状态
            if (typeof event?.zoom === 'number') setZoomPercent(event.zoom)
          }}
          user={editorUser}
          // 完整工具栏；窄宽时剩余按钮经 SuperDoc overflow「⋯」展开
          modules={wordEditorModules}
          onReady={(event) => {
            if (activeLoadKeyRef.current !== `${filePath}:${reloadToken}`) {
              cleanupWordInstanceHooks(event.superdoc as WordSuperdocWithCleanups)
              return
            }
            if (instanceRef.current && instanceRef.current !== event.superdoc) {
              cleanupWordInstanceHooks(instanceRef.current as WordSuperdocWithCleanups)
            }
            const nextInst = event.superdoc as WordSuperdocWithCleanups
            cleanupWordInstanceHooks(nextInst)
            instanceRef.current = event.superdoc
            if (!editorRef.current && nextInst.activeEditor) {
              editorRef.current = nextInst.activeEditor
              setEditorInstance(nextInst.activeEditor)
            }
            setSuperdocInstance(event.superdoc)
            documentBridge.setWord(event.superdoc, resolveWordBridgePath(filePath))
            isReadyRef.current = true
            resolvePendingConflictReload(pendingConflictReloadRef, filePath, () => {
              dirtyStateRef.current.reset()
              lastDocFingerprintRef.current = { doc: null, fingerprint: null }
              onSaveSuccess()
            })
            dirtyStateRef.current.setBaselineFingerprint(readWordDocFingerprint())
            onReady()
            // 延迟启用 dirty 检测，避免初始化时的更新触发；真实用户编辑手势会立即解锁。
            if (initGateTimerRef.current != null) clearTimeout(initGateTimerRef.current)
            initGateTimerRef.current = window.setTimeout(() => {
              initGateTimerRef.current = null
              isInitializedRef.current = true
              if (!dirtyStateRef.current.isDirty()) {
                dirtyStateRef.current.setBaselineFingerprint(readWordDocFingerprint())
              }
            }, 500)

            // 溢出策略：窄容器时保留左侧 UI（撤销/重做、搜索、缩放、字体字号、格式），
            // 右端项（格式标记、文档模式等）优先收进「⋯」——覆盖 SuperDoc
            // 内置的「小屏先藏字体字号」降级清单。
            const toolbar = nextInst.toolbar
            const uninstallDocumentModeCommandPolicy =
              installWordDocumentModeCommandPolicy(toolbar)
            const handleDocumentModeChange = (modeEvent?: { documentMode?: unknown }) => {
              if (activeLoadKeyRef.current !== `${filePath}:${reloadToken}`) return
              const nextMode = resolveWordDocumentModeFromLabel(modeEvent?.documentMode)
              if (nextMode) {
                setDocumentMode((current) => (current === nextMode ? current : nextMode))
              }
            }
            nextInst.on?.('document-mode-change', handleDocumentModeChange)
            nextInst.__wordDocumentModeCleanup = () => {
              nextInst.off?.('document-mode-change', handleDocumentModeChange)
              uninstallDocumentModeCommandPolicy()
            }

            const handleCommentsUpdate = (commentEvent?: { type?: unknown }) => {
              if (activeLoadKeyRef.current !== `${filePath}:${reloadToken}`) return
              const eventType = typeof commentEvent?.type === 'string' ? commentEvent.type : ''
              if (!MUTATING_COMMENT_EVENTS.has(eventType)) return
              if (!isInitializedRef.current) return
              if (!documentBridge.isAgentMutating()) {
                documentBridge.markUserEdit()
              }
              dirtyStateRef.current.recordExternalMutation()
              onDirtyRef.current()
            }
            nextInst.on?.('comments-update', handleCommentsUpdate)
            nextInst.__wordCommentsDirtyCleanup = () => {
              nextInst.off?.('comments-update', handleCommentsUpdate)
            }

            nextInst.__wordToolbarOverflowCleanup =
              installWordToolbarOverflowPolicy(toolbar)

            // SuperDoc overflow 依赖容器宽度；侧栏收起/拖动改变中栏宽度时
            // 强制重算可见按钮与「⋯」菜单（与 Excel 三点溢出一致）。
            const root = editorRootRef.current
            if (root && toolbar?.onToolbarResize) {
              let resizeFrame: number | null = null
              const timers = new Set<number>()
              const notifyNow = () => {
                try {
                  toolbar.onToolbarResize?.()
                } catch {
                  /* ignore resize races during unmount */
                }
              }
              const scheduleNotify = () => {
                if (resizeFrame !== null) return
                resizeFrame = requestAnimationFrame(() => {
                  resizeFrame = null
                  notifyNow()
                })
              }
              // 首帧布局完成后再量一次（避免 offsetWidth 仍为 0）
              scheduleNotify()
              for (const delay of [50, 200]) {
                const timer = window.setTimeout(() => {
                  timers.delete(timer)
                  scheduleNotify()
                }, delay)
                timers.add(timer)
              }
              const ro = new ResizeObserver(scheduleNotify)
              ro.observe(root)
              // 挂到 instance 上，组件卸载时在 load effect cleanup 之外再拆
              nextInst.__wordToolbarResizeCleanup = () => {
                ro.disconnect()
                if (resizeFrame !== null) cancelAnimationFrame(resizeFrame)
                for (const timer of timers) clearTimeout(timer)
                timers.clear()
              }
            }
          }}
          onTransaction={(event: { transaction?: { docChanged?: boolean; getMeta?: (key: string) => unknown } }) => {
            if (activeLoadKeyRef.current !== `${filePath}:${reloadToken}`) return
            const tr = event?.transaction
            const outcome = dirtyStateRef.current.recordTransaction(
              {
                docChanged: Boolean(tr?.docChanged ?? true),
                isAgent: Boolean(tr?.getMeta?.(AGENT_EDIT_META_KEY) || documentBridge.isAgentMutating()),
                addToHistory: tr?.getMeta?.('addToHistory'),
              },
              {
                isReady: isReadyRef.current,
                isArmed: isInitializedRef.current,
              },
            )
            if (outcome.shouldArm) {
              armDirtyTracking()
            }
          }}
          onEditorUpdate={() => {
            if (activeLoadKeyRef.current !== `${filePath}:${reloadToken}`) return
            if (viewModeRef.current !== 'page') scheduleViewSnapshotRefresh()
            const isAgentMutating = documentBridge.isAgentMutating()
            const shouldComputeFingerprint =
              isInitializedRef.current || (isReadyRef.current && isAgentMutating)
            const result = dirtyStateRef.current.consumeEditorUpdate({
              isReady: isReadyRef.current,
              isArmed: isInitializedRef.current,
              isAgentMutating,
              docFingerprint: shouldComputeFingerprint ? readWordDocFingerprint() : undefined,
            })
            if (result.armed && !isInitializedRef.current) {
              armDirtyTracking()
            }
            if (result.shouldMarkUserEdit) {
              clearLocateHighlight()
              documentBridge.markUserEdit()
            }
            if (result.shouldMarkDirty) {
              if (onDirtyChangeRef.current) onDirtyChangeRef.current(true)
              else onDirtyRef.current()
            } else if (result.hasDocChange && !result.isDirty) {
              onDirtyChangeRef.current?.(false)
            }
          }}
          onException={(event) => {
            const handledExportError = recordWordExportException(activeExportRef, event.error)
            if (handledExportError) {
              return
            }
            console.error('[WordEditor] editor exception:', event.error)
            rejectPendingConflictReload(
              pendingConflictReloadRef,
              filePath,
              event.error ?? new Error('Word editor failed to reload document'),
            )
            setError(classifyWordLoadError(filePath, event.error))
          }}
        />
        {viewMode !== 'page' && (
          <WordAlternateView
            mode={viewMode}
            snapshot={viewSnapshot}
            zoom={zoom}
            onOutlineSelect={(item: WordOutlineItem) => {
              const navToken = ++outlineNavTokenRef.current
              setViewMode('page')
              const headingText = item.text.trim()
              const fallbackScrollByText = () => {
                if (!headingText) return
                const root = editorRootRef.current
                const scrollEl = findWordScrollContainer(root)
                const located = locateAgentText(headingText)
                if (scrollEl && root && located) {
                  const rootRect = root.getBoundingClientRect()
                  const scrollRect = scrollEl.getBoundingClientRect()
                  const targetTop = located.top + rootRect.top - scrollRect.top + scrollEl.scrollTop - 32
                  scrollEl.scrollTop = Math.max(0, Math.round(targetTop))
                }
              }
              requestAnimationFrame(() => {
                if (outlineNavTokenRef.current !== navToken) return
                const activeEditor = resolveWordEditor(
                  editorRef.current ?? editorInstance,
                  instanceRef.current ?? superdocInstance,
                )
                const doc = (activeEditor as unknown as { state?: { doc?: ProseMirrorNodeLike } } | null)?.state?.doc
                const targetPos = resolveOutlineHeadingPos(doc, item)
                if (targetPos == null) {
                  fallbackScrollByText()
                  return
                }
                const applySelection = () => {
                  try {
                    const cmds = (activeEditor as { commands?: { setTextSelection?: (pos: number) => unknown } } | null)?.commands
                    cmds?.setTextSelection?.(targetPos)
                  } catch {
                    /* Selection sync is best-effort during outline navigation. */
                  }
                }
                const presentation =
                  (activeEditor as { presentationEditor?: ReturnType<typeof resolvePresentationEditor> } | null)?.presentationEditor
                  ?? (instanceRef.current ? resolvePresentationEditor(instanceRef.current) : null)
                const scrollOptions = { block: 'center' as const, behavior: 'auto' as const }
                if (typeof presentation?.scrollToPositionAsync === 'function') {
                  void presentation.scrollToPositionAsync(targetPos, scrollOptions).then((scrolled) => {
                    if (outlineNavTokenRef.current !== navToken) return
                    applySelection()
                    if (!scrolled && !locateAgentOffsetSync(targetPos)) {
                      fallbackScrollByText()
                    }
                  }).catch(() => {
                    if (outlineNavTokenRef.current !== navToken) return
                    applySelection()
                    if (!locateAgentOffsetSync(targetPos)) {
                      fallbackScrollByText()
                    }
                  })
                  return
                }
                if (presentation?.scrollToPosition?.(targetPos, scrollOptions)) {
                  applySelection()
                  return
                }
                applySelection()
                if (!locateAgentOffsetSync(targetPos)) {
                  fallbackScrollByText()
                }
              })
            }}
          />
        )}
      </WordDocumentLayout>
      <WordViewStatusBar
        editorRootRef={editorRootRef}
        eyeCare={eyeCare}
        onEyeCareChange={setEyeCare}
        viewMode={viewMode}
        onViewModeChange={(mode) => setViewMode((current) => (current === mode ? 'page' : mode))}
      />
      <WordCaret
        editorRootRef={editorRootRef}
        editor={editorInstance}
        superdoc={superdocInstance}
        viewMode={viewMode}
        zoom={zoom}
      />
      {viewMode === 'page' && locateHighlight && locateHighlight.rects.length > 0 && (
        <div
          className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
          data-testid="agent-word-locate-highlight"
          data-locate-from={locateHighlight.from}
          data-locate-to={locateHighlight.to}
          data-locate-block-index={locateHighlight.blockIndex ?? ''}
          data-locate-block-kind={locateHighlight.blockKind ?? ''}
        >
          {locateHighlight.rects.map((rect, idx) => (
            <div
              key={`${locateHighlight.from}:${locateHighlight.to}:${idx}`}
              className="absolute rounded-sm border border-fuchsia-500/70 bg-fuchsia-400/20"
              style={{
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
              }}
            />
          ))}
        </div>
      )}
      {viewMode === 'page' && agentPointer && (
        <div
          className="pointer-events-none absolute z-30"
          style={{ left: agentPointer.left, top: agentPointer.top }}
          data-testid="agent-live-word-cursor"
        >
          <MousePointer2 className="absolute -left-1 -top-1 h-4 w-4 fill-fuchsia-500 text-fuchsia-700 drop-shadow" />
          <span className="absolute left-1 top-0 whitespace-nowrap rounded bg-fuchsia-600 px-1.5 py-0.5 text-[10px] font-medium text-white shadow">
            {agentPointer.label}
          </span>
        </div>
      )}
      {(insertTableDialogMounted || insertTableDialogOpen) && (
        <Suspense fallback={null}>
          <LazyWordInsertTableDialog
            open={insertTableDialogOpen}
            onClose={() => setInsertTableDialogOpen(false)}
            onInsert={(rows, cols, fixedWidthCm) => {
              if (isViewingMode() || viewModeRef.current !== 'page') {
                return false
              }
              const editor = resolveWordEditor(editorRef.current ?? editorInstance, instanceRef.current ?? superdocInstance)
              if (!editor) {
                return false
              }
              try {
                // SuperDoc's insertTable expects columnWidths in CSS px at 96 DPI (1 in = 2.54 cm).
                const columnWidths = typeof fixedWidthCm === 'number' && Number.isFinite(fixedWidthCm) && fixedWidthCm > 0
                  ? Array.from({ length: cols }, () => Math.max(24, Math.round((fixedWidthCm * 96) / 2.54)))
                  : undefined
                const payload = columnWidths ? { rows, cols, columnWidths } : { rows, cols }
                let inserted = false
                if (typeof (editor.commands as Record<string, unknown>)?.insertTable === 'function') {
                  inserted = Boolean((editor.commands as Record<string, (args: { rows: number; cols: number; columnWidths?: number[] }) => boolean>).insertTable(payload))
                } else if (typeof (editor as unknown as { chain?: () => { insertTable?: (args: { rows: number; cols: number; columnWidths?: number[] }) => { run: () => boolean } } }).chain === 'function') {
                  inserted = Boolean((editor as unknown as { chain: () => { insertTable: (args: { rows: number; cols: number; columnWidths?: number[] }) => { run: () => boolean } } }).chain().insertTable(payload).run())
                }
                if (inserted) {
                  scheduleInsertTableEditorFocus(editor)
                }
                return inserted
              } catch (err) {
                console.warn('[WordEditor] insertTable failed:', err)
                return false
              }
            }}
          />
        </Suspense>
      )}
    </div>
  )
}
