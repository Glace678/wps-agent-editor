import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Trash2 } from 'lucide-react'
import { desktopApi } from '@/platform'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { useDocumentZoom } from '@/components/layout/modules/DocumentZoom'
import { useTranslation } from '@/lib/i18n/runtime'
import { cn } from '@/lib/utils'
import { registerDocumentDirtyProbe, useEditorStore } from '@/stores/editor.store'
import type { FileStatInfo } from '@/types/file'
import { documentBridge } from '../agent/document-bridge'
import { PdfToolbar, type PdfEditTool, type PdfFitMode, type PdfPageLayout } from '../components/PdfToolbar'
import { readFileBytes } from '../utils/file-io'
import {
  DEFAULT_OFFICE_FONT_FAMILY,
  loadSystemFontFaces,
  normalizeSystemFontFamilyName,
  type SystemFontFace,
} from '../utils/system-fonts'
import { MuPdfClientError, MuPdfWorkerClient } from '../pdf/mupdf-client'
import { extractEditedLineSpans, renderLineSpansHtml, samplePageBackgroundColor } from '../pdf/pdf-inline-edit-dom'
import {
  computeBodyLetterSpacingPt,
  hasHeterogeneousSpans,
  measureBodyEditMinSizePt,
  measureSpaceWidthPt,
  pdfTextBaselineShift,
  pdfTextFontFamily,
} from '../pdf/pdf-text-layout'
import { normalizeFontMatchKey, parsePdfFontName } from '../pdf/pdf-text-normalize'
import {
  detectImageMime,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  readImageDimensions,
} from '../pdf/pdf-image-header'
import {
  PDF_BASE_FONT,
  PDF_BASE_FONTS,
  pdfMessage,
} from '../pdf/pdf-messages'
import {
  canonicalLayerStyle,
  clampZoom,
  editedPdfName,
  errorMessage,
  fontDescriptor,
  isDigitKey,
  isEditableTarget,
  isPdfEmbeddableFont,
  RESIZE_HANDLE_STYLES,
  isZoomInKey,
  isZoomOutKey,
  isZoomResetKey,
  sameNumberArray,
  samePath,
  standaloneBuffer,
} from '../pdf/pdf-viewer-utils'
import { PDF_TEXT_WRAP_TOLERANCE } from '../pdf/pdf-text-paragraphs'
import {
  normalizePdfRect,
  pdfCanonicalToViewRect,
  pdfViewSize,
  pdfViewToCanonicalRect,
} from '../pdf/pdf-coordinates'
import type {
  PdfAnnotationRecord,
  PdfFontDescriptor,
  PdfImageAnnotationRecord,
  PdfMutationResult,
  PdfNormalizedRect,
  PdfOpenResult,
  PdfPageImage,
  PdfPageInfo,
  PdfRotation,
  PdfTextAnnotationRecord,
  PdfTextLayer,
  PdfTextParagraph,
  PdfTextSpan,
} from '../pdf/mupdf-protocol'

const MAX_PAGE_CSS_WIDTH = 896
const CONTAINER_H_PADDING = 32
const PAGE_GAP = 16

interface PdfViewerProps {
  filePath: string
  onReady: () => void
  onDirty: () => void
  onSaveSuccess: () => void
  onRegisterSave: (fn: (() => Promise<void>) | null) => void
}

type PdfUiImageAnnotation = Omit<PdfImageAnnotationRecord, 'previewPng'>
type PdfUiAnnotation = PdfTextAnnotationRecord | PdfUiImageAnnotation
type PdfTextPatch = Partial<Omit<PdfTextAnnotationRecord, 'id' | 'type' | 'pageIndex' | 'rect'>>
type PdfTextUpdate = PdfTextPatch | ((record: PdfTextAnnotationRecord) => PdfTextAnnotationRecord)

interface RenderedPage {
  url: string
  targetWidth: number
  rotation: PdfRotation
  /** devicePixelRatio the bitmap was rasterized at (F14). */
  deviceScale: number
}

interface DragState {
  annotationId: string
  startX: number
  startY: number
  originalViewRect: PdfNormalizedRect
  pageWidth: number
  pageHeight: number
  resizeCorner: string | null
  moved: boolean
}

function basePageWidth(clientWidth: number): number {
  return Math.max(64, Math.min(MAX_PAGE_CSS_WIDTH, clientWidth - CONTAINER_H_PADDING))
}

export function PdfViewer({
  filePath,
  onReady,
  onDirty,
  onSaveSuccess,
  onRegisterSave,
}: PdfViewerProps) {
  const { t, language } = useTranslation()
  const setCurrentFile = useEditorStore((state) => state.setCurrentFile)
  const { zoom, zoomIn, zoomOut, zoomReset, setZoomPercent } = useDocumentZoom()

  const [pages, setPages] = useState<PdfPageInfo[]>([])
  const [annotations, setAnnotations] = useState<PdfUiAnnotation[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [containerWidth, setContainerWidth] = useState(0)
  const [rotation, setRotation] = useState<PdfRotation>(0)
  const [layout, setLayout] = useState<PdfPageLayout>('single')
  const [fitMode, setFitMode] = useState<PdfFitMode>('custom')
  const [fitZoom, setFitZoom] = useState<number | null>(null)
  const [currentPage, setCurrentPage] = useState(1)
  const [renderTargets, setRenderTargets] = useState<number[]>([])
  // Repaint-only tick: bumped when the ref-held rendered-page map mutates
  // (new bitmap ready, off-target bitmap revoked). It never re-dispatches
  // renders (F8).
  const [, setRenderRevision] = useState(0)
  // Drives the render-dispatch effect only when a forced single-page
  // re-render is needed.
  const [renderDispatchTick, setRenderDispatchTick] = useState(0)
  // Content-relative visible band (px) of the PDF scroller; drives text-layer
  // line virtualization so a dense page never mounts thousands of line nodes
   // (F10).
  const [textViewport, setTextViewport] = useState({ top: 0, bottom: 0 })
  // F14: track devicePixelRatio across monitors (dragging the window to a
  // HiDPI screen does not necessarily resize it, so resize events miss it);
  // the resolution media query re-subscribes whenever the value changes.
  const [devicePixelRatio, setDevicePixelRatio] = useState(() => window.devicePixelRatio || 1)
  const [canAnnotate, setCanAnnotate] = useState(false)
  const [hasSignatures, setHasSignatures] = useState(false)
  const [saving, setSaving] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)

  const [editMode, setEditMode] = useState(false)
  const [currentTool, setCurrentTool] = useState<PdfEditTool>(null)
  const [selectedAnnotId, setSelectedAnnotId] = useState<string | null>(null)
  const [selectedPageImage, setSelectedPageImage] = useState<{
    pageIndex: number
    index: number
    rect: PdfPageImage
  } | null>(null)
  const [editFontFamily, setEditFontFamily] = useState(DEFAULT_OFFICE_FONT_FAMILY)
  const [editFontSize, setEditFontSize] = useState(14)
  const [editFontBold, setEditFontBold] = useState(false)
  const [editFontItalic, setEditFontItalic] = useState(false)
  const [editFontUnderline, setEditFontUnderline] = useState(false)
  const [editFontColor, setEditFontColor] = useState('#000000')
  const [systemFontFaces, setSystemFontFaces] = useState<SystemFontFace[]>([])
  const [canUndoEdit, setCanUndoEdit] = useState(false)
  const [canRedoEdit, setCanRedoEdit] = useState(false)

  const rootRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const focusPageInputRef = useRef<(() => void) | null>(null)
  const clientRef = useRef<MuPdfWorkerClient | null>(null)
  // Tracks automatic worker-degraded reopens per document path so a PDF that
  // deterministically wedges the worker cannot trigger a reload loop.
  const autoReopenRef = useRef<{ path: string; count: number } | null>(null)
  const documentGenerationRef = useRef(0)
  const renderEpochRef = useRef(0)
  // F8: live render targets (stale closure avoided), in-flight requests
  // (de-duped across effect re-runs) and per-page request sequences (stale
  // responses dropped).
  const renderTargetsRef = useRef<Set<number>>(new Set())
  const inFlightRendersRef = useRef<
    Map<number, { width: number; rotation: PdfRotation; sequence: number }>
  >(new Map())
  const renderSequenceRef = useRef<Map<number, number>>(new Map())
  // Previous render inputs, used to tell a real config change (which must
  // invalidate in-flight renders via a new epoch) from a forced-page tick
  // (which must not kill unrelated in-flight renders) (F8).
  const prevRenderConfigRef = useRef({
    displayWidth: 0,
    rotation: 0 as PdfRotation,
    pagesLength: 0,
    targetsKey: '',
  })
  const renderedPagesRef = useRef(new Map<number, RenderedPage>())
  // 正文替换后这些页需要无视缓存强制重绘（redaction 已改变页面内容）
  const forcedRerenderRef = useRef(new Set<number>())
  const previewUrlsRef = useRef(new Map<string, string>())
  const pagesRef = useRef<PdfPageInfo[]>([])
  const annotationsRef = useRef<PdfUiAnnotation[]>([])
  const baselineRef = useRef<FileStatInfo | null>(null)
  const dirtyRef = useRef(false)
  const queuedEditsRef = useRef(0)
  const editEpochRef = useRef(0)
  const saveInProgressRef = useRef(false)
  const viewInputsRef = useRef({ language, onReady })
  viewInputsRef.current = { language, onReady }
  const [workerWarning, setWorkerWarning] = useState(false)
  const currentPageRef = useRef(1)
  const rotationRef = useRef<PdfRotation>(0)
  const layoutRef = useRef<PdfPageLayout>('single')
  const fitModeRef = useRef<PdfFitMode>('custom')
  const fitZoomRef = useRef<number | null>(null)
  // 进入适合模式前的原始缩放，二次点击时恢复。
  const preFitZoomRef = useRef<number | null>(null)
  const loadedWorkerFontsRef = useRef(new Set<string>())
  const fontBytesRef = useRef(new Map<string, Promise<Uint8Array>>())
  const mutationQueueRef = useRef<Promise<void>>(Promise.resolve())
  const dragStateRef = useRef<DragState | null>(null)
  // Detach for any in-flight annotation drag so a mid-drag unmount (tab switch)
  // or a pointercancel does not leak document-level pointermove/up listeners.
  const dragDetachRef = useRef<(() => void) | null>(null)
  const editStyleRef = useRef({ bold: false, italic: false, underline: false })
  const editModeRef = useRef(editMode)
  const currentToolRef = useRef(currentTool)
  const selectedAnnotIdRef = useRef<string | null>(null)
  const selectedPageImageRef = useRef<{ pageIndex: number; index: number; rect: PdfPageImage } | null>(null)
  // 文本工具在页面上新建的文本框：等 worker 在页面对应位置生成注释、元素挂载后立即进入编辑
  const pendingTextEditRef = useRef<Set<string>>(new Set())
  const pendingBodyClickPosRef = useRef<Map<string, { x: number; y: number }>>(new Map())
  const pendingBodyFitRef = useRef<Map<string, { expectedLines: number; passes: number }>>(new Map())
  // 刚创建、用户尚未输入任何内容的文本框（blur/退出编辑时为空或仍是占位符则自动删除）
  const freshTextAnnotationsRef = useRef<Set<string>>(new Set())
  // 页面对应的 MuPDF 结构化文字层（懒加载，按可见页缓存）
  const textLayersRef = useRef(new Map<number, PdfTextLayer>())
  const [textLayerVersion, setTextLayerVersion] = useState(0)
  // “点原文直接改”的本地草稿（未提交的 WAE FreeText 占位，失焦才落盘到 worker）
  const bodyDraftsRef = useRef(new Map<string, {
    annotation: PdfTextAnnotationRecord
    redactionRect: PdfNormalizedRect
    redactionRects: PdfNormalizedRect[]
    originalText: string
    originalLineSpans?: PdfTextSpan[][]
    backgroundColor: string
  }>())
  // 正文被涂改的页：撤销/重做后这些页的位图与文字层都要重新拉取
  const bodyEditedPagesRef = useRef(new Set<number>())

  const setSelectedAnnotationId = useCallback((annotationId: string | null) => {
    selectedAnnotIdRef.current = annotationId
    setSelectedAnnotId(annotationId)
    if (annotationId) {
      selectedPageImageRef.current = null
      setSelectedPageImage(null)
    }
  }, [])

  const selectPageImage = useCallback((target: { pageIndex: number; index: number; rect: PdfPageImage } | null) => {
    selectedPageImageRef.current = target
    setSelectedPageImage(target)
    if (target) {
      selectedAnnotIdRef.current = null
      setSelectedAnnotId(null)
    }
  }, [])

  const hasUncommittedText = useCallback(() => {
    const element = rootRef.current?.querySelector<HTMLElement>('.pdf-annot-text[contenteditable="true"]')
    const id = element?.closest('[data-annot-id]')?.getAttribute('data-annot-id')
    if (!element || !id) return false
    const original = annotationsRef.current.find((item) => item.id === id)
    return original?.type === 'text' && element.innerText.replace(/\r\n?/g, '\n').replace(/\n+$/, '') !== original.text
  }, [])
  const hasLocalEdits = useCallback(() => dirtyRef.current || queuedEditsRef.current > 0
    || Boolean(clientRef.current?.hasUnsettledEdits) || hasUncommittedText(), [hasUncommittedText])
  useEffect(() => registerDocumentDirtyProbe(filePath, hasLocalEdits), [filePath, hasLocalEdits])

  pagesRef.current = pages
  annotationsRef.current = annotations
  currentPageRef.current = currentPage
  rotationRef.current = rotation
  layoutRef.current = layout
  fitModeRef.current = fitMode
  fitZoomRef.current = fitZoom
  editModeRef.current = editMode
  currentToolRef.current = currentTool
  selectedAnnotIdRef.current = selectedAnnotId

  const eligibleFontFaces = useMemo(
    () => [...PDF_BASE_FONTS, ...systemFontFaces.filter(isPdfEmbeddableFont)],
    [systemFontFaces],
  )

  const syncTextEditState = useCallback((record: PdfTextAnnotationRecord) => {
    const bold = record.font.weight >= 700
    const italic = record.font.style !== 'normal'
    editStyleRef.current = { bold, italic, underline: record.underline }
    setEditFontFamily(record.font.familyName)
    setEditFontSize(record.fontSize)
    setEditFontBold(bold)
    setEditFontItalic(italic)
    setEditFontUnderline(record.underline)
    setEditFontColor(record.color)
  }, [])

  const clearRenderedPages = useCallback(() => {
    renderEpochRef.current += 1
    for (const rendered of renderedPagesRef.current.values()) URL.revokeObjectURL(rendered.url)
    renderedPagesRef.current.clear()
    setRenderRevision((value) => value + 1)
  }, [])

  const clearPreviewUrls = useCallback(() => {
    for (const url of previewUrlsRef.current.values()) URL.revokeObjectURL(url)
    previewUrlsRef.current.clear()
  }, [])

  const installAnnotations = useCallback((records: PdfAnnotationRecord[]) => {
    const previousUrls = previewUrlsRef.current
    const nextUrls = new Map<string, string>()
    const nextRecords: PdfUiAnnotation[] = records.map((record) => {
      if (record.type === 'text') return record
      let previewUrl = previousUrls.get(record.id)
      if (record.previewPng) {
        previewUrl = URL.createObjectURL(new Blob([record.previewPng], { type: 'image/png' }))
      }
      if (previewUrl) nextUrls.set(record.id, previewUrl)
      return {
        id: record.id,
        type: record.type,
        pageIndex: record.pageIndex,
        rect: record.rect,
        mimeType: record.mimeType,
      }
    })
    for (const [id, url] of previousUrls) {
      if (nextUrls.get(id) !== url) URL.revokeObjectURL(url)
    }
    previewUrlsRef.current = nextUrls
    // 未提交的“原文就地编辑”草稿仍在本地：mutation 回包里没有它，需保留以免闪烁丢失
    if (bodyDraftsRef.current.size > 0) {
      for (const draft of bodyDraftsRef.current.values()) {
        if (!nextRecords.some((record) => record.id === draft.annotation.id)) {
          nextRecords.push(draft.annotation)
        }
      }
    }
    annotationsRef.current = nextRecords
    setAnnotations(nextRecords)
    const selected = selectedAnnotIdRef.current
    if (selected && !nextRecords.some((record) => record.id === selected)) {
      setSelectedAnnotationId(null)
    }
  }, [setSelectedAnnotationId])

  const setDirty = useCallback((dirty: boolean) => {
    if (dirtyRef.current === dirty) return
    dirtyRef.current = dirty
    if (dirty) onDirty()
    else onSaveSuccess()
  }, [onDirty, onSaveSuccess])

  const applyMutationResult = useCallback((result: PdfMutationResult) => {
    installAnnotations(result.annotations)
    setCanUndoEdit(result.canUndo)
    setCanRedoEdit(result.canRedo)
    setDirty(result.dirty)
  }, [installAnnotations, setDirty])
  // Latest reconcile primitive, used by late mutation responses (wps_04 F6).
  const applyMutationResultRef = useRef(applyMutationResult)
  applyMutationResultRef.current = applyMutationResult

  const showOperationError = useCallback((operation: string, cause: unknown) => {
    console.error(`[PdfViewer] ${operation}:`, cause)
    window.alert(errorMessage(cause))
  }, [])

  useEffect(() => {
    let cancelled = false
    void loadSystemFontFaces(language)
      .then((faces) => {
        if (!cancelled) setSystemFontFaces(faces)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [language])

  useEffect(() => {
    const currentFamily = normalizeSystemFontFamilyName(editFontFamily)
    if (eligibleFontFaces.some((face) => normalizeSystemFontFamilyName(face.familyName) === currentFamily)) return
    const preferred = eligibleFontFaces.find(
      (face) => normalizeSystemFontFamilyName(face.familyName) === normalizeSystemFontFamilyName(DEFAULT_OFFICE_FONT_FAMILY),
    ) ?? eligibleFontFaces[0]
    setEditFontFamily(preferred.familyName)
  }, [editFontFamily, eligibleFontFaces])

  useEffect(() => {
    const generation = ++documentGenerationRef.current
    const client = new MuPdfWorkerClient(crypto.randomUUID())
    clientRef.current?.dispose()
    clientRef.current = client
    loadedWorkerFontsRef.current.clear()
    fontBytesRef.current.clear()
    pendingTextEditRef.current.clear()
    freshTextAnnotationsRef.current.clear()
    bodyDraftsRef.current.clear()
    forcedRerenderRef.current.clear()
    bodyEditedPagesRef.current.clear()
    textLayersRef.current.clear()
    setTextLayerVersion((value) => value + 1)
    mutationQueueRef.current = Promise.resolve()
    baselineRef.current = null
    dirtyRef.current = false
    queuedEditsRef.current = 0
    editEpochRef.current++
    setWorkerWarning(false)
    clearRenderedPages()
    clearPreviewUrls()
    documentBridge.clear()
    setPages([])
    setAnnotations([])
    annotationsRef.current = []
    setRenderTargets([])
    setLoading(true)
    setError(null)
    setCanAnnotate(false)
    setHasSignatures(false)
    setCanUndoEdit(false)
    setCanRedoEdit(false)
    setEditMode(false)
    setCurrentTool(null)
    setSelectedAnnotationId(null)
    setEditFontFamily(DEFAULT_OFFICE_FONT_FAMILY)
    setEditFontSize(14)
    setEditFontBold(false)
    setEditFontItalic(false)
    setEditFontUnderline(false)
    setEditFontColor('#000000')
    editStyleRef.current = { bold: false, italic: false, underline: false }
    setRotation(0)
    rotationRef.current = 0
    setCurrentPage(1)
    currentPageRef.current = 1
    let extractTimer: number | null = null

    // F6: reconcile mutations that completed in the worker after their
    // watchdog timeout instead of leaving UI/worker state diverged.
    const unsubscribeLateMutations = client.onLateMutation(({ result }) => {
      if (documentGenerationRef.current === generation && clientRef.current === client) {
        setWorkerWarning(false)
        applyMutationResultRef.current(result)
      }
    })

    // Reset the auto-reopen counter when the document itself changes.
    if (autoReopenRef.current?.path !== filePath) {
      autoReopenRef.current = { path: filePath, count: 0 }
    }
    const unsubscribeRecovered = client.onRecovered(() => {
      if (documentGenerationRef.current === generation && clientRef.current === client) setWorkerWarning(false)
    })
    const unsubscribeDegraded = client.onDegraded(() => {
      if (documentGenerationRef.current !== generation || clientRef.current !== client) return
      // Reopening loads the old bytes and destroys the live journal. Only a
      // genuinely clean document may be transparently reloaded.
      if (hasLocalEdits()) {
        setWorkerWarning(true)
        return
      }
      const tracker = autoReopenRef.current
      if (tracker && tracker.count >= 1) {
        // The reopened client wedged again: stop and show the error rather
        // than looping; the user can reopen manually.
        setLoading(false)
        setError(pdfMessage(viewInputsRef.current.language, 'workerDegraded'))
        return
      }
      if (tracker) tracker.count += 1
      setReloadToken((value) => value + 1)
    })

    const applyOpenResult = (result: PdfOpenResult, stat: FileStatInfo) => {
      if (documentGenerationRef.current !== generation || clientRef.current !== client) return
      pagesRef.current = result.pages
      setPages(result.pages)
      installAnnotations(result.annotations)
      setCanAnnotate(result.canAnnotate)
      setHasSignatures(result.hasSignatures)
      setCanUndoEdit(result.canUndo)
      setCanRedoEdit(result.canRedo)
      setRenderTargets(result.pages.slice(0, 3).map((page) => page.index))
      baselineRef.current = stat
      setLoading(false)
      viewInputsRef.current.onReady()
      extractTimer = window.setTimeout(() => {
        void client.extractText()
          .then((text) => {
            if (documentGenerationRef.current === generation && clientRef.current === client) {
              documentBridge.setPdf(text, filePath)
            }
          })
          .catch((cause) => console.warn('[PdfViewer] text extraction failed:', cause))
      }, 750)
    }

    void (async () => {
      try {
        const [bytes, stat] = await Promise.all([
          readFileBytes(filePath),
          desktopApi.files.stat(filePath),
        ])
        if (documentGenerationRef.current !== generation || clientRef.current !== client) return
        let result = await client.open(standaloneBuffer(bytes))
        let retry = false
        while (result.needsPassword) {
          const password = window.prompt(pdfMessage(viewInputsRef.current.language, retry ? 'passwordRetry' : 'encryptedPrompt'))
          if (password == null) {
            throw new MuPdfClientError('password-cancelled', pdfMessage(viewInputsRef.current.language, 'passwordCancelled'))
          }
          const authenticated = await client.authenticate(password)
          if (!authenticated.authenticated || !authenticated.document) {
            retry = true
            continue
          }
          result = authenticated.document
        }
        applyOpenResult(result, stat)
      } catch (cause) {
        if (documentGenerationRef.current !== generation || clientRef.current !== client) return
        console.error('[PdfViewer] load error:', cause)
        setLoading(false)
        setError(errorMessage(cause))
      }
    })()

    return () => {
      documentGenerationRef.current += 1
      unsubscribeLateMutations()
      unsubscribeDegraded()
      unsubscribeRecovered()
      if (extractTimer != null) window.clearTimeout(extractTimer)
      if (clientRef.current === client) clientRef.current = null
      client.dispose()
      clearRenderedPages()
      clearPreviewUrls()
      documentBridge.clear()
    }
  }, [clearPreviewUrls, clearRenderedPages, filePath, installAnnotations, hasLocalEdits, reloadToken, setSelectedAnnotationId])

  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    const update = () => setContainerWidth(element.clientWidth)
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // Cancel any in-flight annotation drag on unmount so document-level pointer
  // listeners are not left attached to a torn-down component.
  useEffect(() => () => {
    dragDetachRef.current?.()
    dragDetachRef.current = null
  }, [])

  const effectiveZoom = fitMode !== 'custom' && fitZoom != null ? fitZoom : clampZoom(zoom)
  const displayWidth = Math.max(64, Math.round(basePageWidth(containerWidth) * effectiveZoom))
  const displayPercent = Math.round(effectiveZoom * 100)

  const applyFit = useCallback((mode: 'page' | 'width') => {
    const element = scrollRef.current
    const page = pagesRef.current[currentPageRef.current - 1] ?? pagesRef.current[0]
    if (!element || !page) return
    const view = pdfViewSize(page, rotationRef.current)
    const innerWidth = element.clientWidth - CONTAINER_H_PADDING
    const innerHeight = element.clientHeight - CONTAINER_H_PADDING
    const baseWidth = basePageWidth(element.clientWidth)
    if (innerWidth <= 40 || innerHeight <= 40 || baseWidth <= 0) return
    const perPageWidth = layoutRef.current === 'two' ? (innerWidth - PAGE_GAP) / 2 : innerWidth
    let next = perPageWidth / baseWidth
    if (mode === 'page') {
      next = Math.min(next, innerHeight / (baseWidth * (view.height / view.width)))
    }
    next = clampZoom(next)
    fitZoomRef.current = next
    setFitZoom(next)
  }, [])

  // 仅在容器/布局真正变化且已处于适合模式时重算，避免切换 fitMode 时
  // 同一轮被重复计算导致的跳动与横向滚动条闪现。
  useEffect(() => {
    if (fitMode !== 'custom') applyFit(fitMode)
  }, [applyFit, containerWidth, layout, rotation])

  const exitFitMode = useCallback(() => {
    if (fitModeRef.current === 'custom') return
    fitModeRef.current = 'custom'
    fitZoomRef.current = null
    setFitMode('custom')
    setFitZoom(null)
    // 恢复进入适合模式之前的原始缩放
    const original = preFitZoomRef.current
    preFitZoomRef.current = null
    if (original != null) setZoomPercent(Math.round(original * 100))
  }, [setZoomPercent])

  const zoomInPdf = useCallback(() => {
    exitFitMode()
    zoomIn()
  }, [exitFitMode, zoomIn])
  const zoomOutPdf = useCallback(() => {
    exitFitMode()
    zoomOut()
  }, [exitFitMode, zoomOut])
  const zoomResetPdf = useCallback(() => {
    exitFitMode()
    zoomReset()
  }, [exitFitMode, zoomReset])

  const toggleFit = useCallback((mode: 'page' | 'width') => {
    if (fitModeRef.current === mode) {
      exitFitMode()
      return
    }
    // 记录当前实际缩放作为还原点（仅首次进入适合模式时记录）
    if (fitModeRef.current === 'custom') {
      preFitZoomRef.current = clampZoom(zoom)
    }
    fitModeRef.current = mode
    setFitMode(mode)
    applyFit(mode)
  }, [applyFit, exitFitMode, zoom])

  const setLayoutMode = useCallback((mode: PdfPageLayout) => {
    layoutRef.current = mode
    setLayout(mode)
  }, [])

  const goToPage = useCallback((value: number) => {
    const element = scrollRef.current
    const total = pagesRef.current.length
    if (!element || total === 0) return
    const pageNumber = Math.min(Math.max(Math.round(value) || 1, 1), total)
    const page = element.querySelector<HTMLElement>(`[data-page-num="${pageNumber}"]`)
    if (!page) return
    const top = page.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop
    element.scrollTo({ top: Math.max(0, top - PAGE_GAP) })
    currentPageRef.current = pageNumber
    setCurrentPage(pageNumber)
  }, [])

  useEffect(() => {
    const element = scrollRef.current
    if (!element || pages.length === 0) return
    let frame = 0
    const update = () => {
      frame = 0
      const viewport = element.getBoundingClientRect()
      const visible: number[] = []
      let nearest = currentPageRef.current - 1
      let nearestDistance = Number.POSITIVE_INFINITY
      element.querySelectorAll<HTMLElement>('[data-page-num]').forEach((page) => {
        const index = Math.max(0, Number(page.dataset.pageNum) - 1)
        const rect = page.getBoundingClientRect()
        if (rect.bottom >= viewport.top && rect.top <= viewport.bottom) visible.push(index)
        const distance = Math.abs((rect.top + rect.bottom) / 2 - (viewport.top + viewport.height / 2))
        if (distance < nearestDistance) {
          nearest = index
          nearestDistance = distance
        }
      })
      const pageNumber = nearest + 1
      if (pageNumber !== currentPageRef.current) {
        currentPageRef.current = pageNumber
        setCurrentPage(pageNumber)
      }
      // F10: expose the scroller's visible band for line virtualization.
      const viewTop = element.scrollTop
      const viewBottom = viewTop + element.clientHeight
      setTextViewport((previous) => (
        previous.top === viewTop && previous.bottom === viewBottom
          ? previous
          : { top: viewTop, bottom: viewBottom }
      ))
      const first = visible.length > 0 ? Math.min(...visible) : nearest
      const last = visible.length > 0 ? Math.max(...visible) : nearest
      const targets: number[] = []
      for (let index = Math.max(0, first - 2); index <= Math.min(pages.length - 1, last + 2); index += 1) {
        targets.push(index)
      }
      setRenderTargets((previous) => sameNumberArray(previous, targets) ? previous : targets)
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    element.addEventListener('scroll', schedule, { passive: true })
    update()
    return () => {
      element.removeEventListener('scroll', schedule)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [displayWidth, layout, pages.length, rotation])

  // F10: content-relative page bands (px) for text-layer line virtualization.
  // Derived from the same geometry the JSX renders (no forced sync layout).
  // Scroller is p-4; both flex-col and grid gaps are PAGE_GAP; grid rows take
  // the taller page's height (items-start).
  const pageBands = useMemo(() => {
    const heights = pages.map((page) => {
      const view = pdfViewSize(page, rotation)
      return Math.max(64, Math.round(displayWidth * view.height / view.width))
    })
    const bands: { top: number; height: number }[] = []
    let cursor = 16
    if (layout === 'two') {
      for (let index = 0; index < heights.length; index += 2) {
        const rowHeight = Math.max(heights[index], heights[index + 1] ?? 0)
        bands[index] = { top: cursor, height: heights[index] }
        if (index + 1 < heights.length) {
          bands[index + 1] = { top: cursor, height: heights[index + 1] }
        }
        cursor += rowHeight + PAGE_GAP
      }
    } else {
      heights.forEach((height, index) => {
        bands[index] = { top: cursor, height }
        cursor += height + PAGE_GAP
      })
    }
    return bands
  }, [displayWidth, layout, pages, rotation])

  // Extra px kept above/below the viewport when virtualizing text lines, so
  // fast scroll and drag-select do not empty the layer.
  const TEXT_LAYER_BUFFER = 800

  useEffect(() => {
    const media = window.matchMedia(`(resolution: ${devicePixelRatio}dppx)`)
    const handleChange = () => setDevicePixelRatio(window.devicePixelRatio || 1)
    media.addEventListener('change', handleChange)
    return () => media.removeEventListener('change', handleChange)
  }, [devicePixelRatio])

  useEffect(() => {
    const client = clientRef.current
    if (!client || pages.length === 0) return
    const targets = new Set(renderTargets)
    // Live target set consulted when renders resolve; the closure `targets`
    // above is stale by then (F8).
    renderTargetsRef.current = targets

    // Only a real change of the document-level render inputs invalidates
    // in-flight renders. Scrolling (targetsKey) used to bump the epoch too,
    // discarding renders of pages that stayed visible and re-requesting
    // them (F8). A forced-page tick also reuses the current epoch.
    const targetsKey = renderTargets.join(',')
    const previousConfig = prevRenderConfigRef.current
    const configChanged =
      previousConfig.displayWidth !== displayWidth
      || previousConfig.rotation !== rotation
      || previousConfig.pagesLength !== pages.length
    prevRenderConfigRef.current = {
      displayWidth,
      rotation,
      pagesLength: pages.length,
      targetsKey,
    }
    if (configChanged) {
      renderEpochRef.current += 1
      // In-flight results belong to the old geometry; they resolve stale.
      inFlightRendersRef.current.clear()
    }
    const epoch = renderEpochRef.current

    let changed = false
    for (const [index, rendered] of renderedPagesRef.current) {
      if (!targets.has(index)) {
        URL.revokeObjectURL(rendered.url)
        renderedPagesRef.current.delete(index)
        changed = true
      }
    }
    if (changed) setRenderRevision((value) => value + 1)

    // 正文行替换成功后需要新位图，但保留旧图垫底，等新位图就绪后再替换，
    // 避免提交后出现空白帧（点击外部时的闪烁）。
    // 1K / 100% DPI 屏幕下默认 1x 栅格化发糊；使用 >=2x 超采样并严格对齐像素宽度，
    // 避免 ±10% 旧图拉伸造成的双线性模糊。
    const deviceScale = Math.min(Math.max(devicePixelRatio * 1.5, 2), 3)
    const targetWidthAll = Math.max(64, Math.round(displayWidth * deviceScale))
    const staleWidths = new Map<number, number>()
    if (forcedRerenderRef.current.size > 0) {
      for (const pageIndex of forcedRerenderRef.current) {
        staleWidths.set(pageIndex, targetWidthAll)
      }
      forcedRerenderRef.current.clear()
    }

    for (const pageIndex of renderTargets) {
      const forced = staleWidths.has(pageIndex)
      const requiredWidth = targetWidthAll
      const currentRendered = renderedPagesRef.current.get(pageIndex)
      if (
        !forced
        && currentRendered
        && currentRendered.rotation === rotation
        && currentRendered.deviceScale === deviceScale
        && Math.abs(requiredWidth - currentRendered.targetWidth) <= 1
      ) continue

      // F8: de-duplicate in-flight requests. Every scroll tick re-runs this
      // effect; without this gate pages already rendering were requested a
      // second time. The sequence makes stale responses (older request
      // resolving after a newer one) drop instead of overwriting a fresh
      // bitmap.
      const inFlight = inFlightRendersRef.current.get(pageIndex)
      if (
        !forced
        && inFlight
        && inFlight.width === requiredWidth
        && inFlight.rotation === rotation
      ) continue
      const sequence = inFlight?.sequence !== undefined
        ? inFlight.sequence + 1
        : (renderSequenceRef.current.get(pageIndex) ?? 0) + 1
      renderSequenceRef.current.set(pageIndex, sequence)
      inFlightRendersRef.current.set(pageIndex, {
        width: requiredWidth,
        rotation,
        sequence,
      })
      void client.render(pageIndex, requiredWidth, rotation)
        .then((result) => {
          if (renderEpochRef.current !== epoch || clientRef.current !== client) return
          // Only the latest request for this page may commit, and only while
          // the page is still on screen.
          if (inFlightRendersRef.current.get(pageIndex)?.sequence !== sequence) return
          if (!renderTargetsRef.current.has(pageIndex)) {
            inFlightRendersRef.current.delete(pageIndex)
            return
          }
          inFlightRendersRef.current.delete(pageIndex)
          const url = URL.createObjectURL(new Blob([result.png], { type: 'image/png' }))
          const previous = renderedPagesRef.current.get(pageIndex)
          renderedPagesRef.current.set(pageIndex, {
            url,
            targetWidth: requiredWidth,
            rotation,
            deviceScale,
          })
          if (previous) URL.revokeObjectURL(previous.url)
          setRenderRevision((value) => value + 1)
        })
        .catch((cause) => {
          if (inFlightRendersRef.current.get(pageIndex)?.sequence === sequence) {
            inFlightRendersRef.current.delete(pageIndex)
          }
          console.error('[PdfViewer] page render failed:', pageIndex + 1, cause)
        })
    }
  }, [devicePixelRatio, displayWidth, pages.length, renderDispatchTick, renderTargets, rotation])

  // 可见页的结构化文字层懒加载（供鼠标划选/复制 PDF 原文），离屏即释放
  useEffect(() => {
    const client = clientRef.current
    if (!client || pages.length === 0) return
    let cancelled = false
    const targets = new Set(renderTargets)
    const cached = textLayersRef.current
    let changed = false
    for (const pageIndex of [...cached.keys()]) {
      if (!targets.has(pageIndex)) {
        cached.delete(pageIndex)
        changed = true
      }
    }
    for (const pageIndex of renderTargets) {
      if (cached.has(pageIndex)) continue
      void client.loadTextLayer(pageIndex)
        .then((layer) => {
          if (cancelled || clientRef.current !== client) return
          textLayersRef.current.set(pageIndex, layer)
          setTextLayerVersion((value) => value + 1)
        })
        .catch((cause) => {
          if (!cancelled && clientRef.current === client) {
            console.error('[PdfViewer] text layer failed:', pageIndex + 1, cause)
          }
        })
    }
    if (changed) setTextLayerVersion((value) => value + 1)
    return () => { cancelled = true }
  }, [pages.length, renderTargets])

  const selectFontFace = useCallback((family: string, bold: boolean, italic: boolean): SystemFontFace => {
    const key = normalizeSystemFontFamilyName(family)
    const familyFaces = eligibleFontFaces.filter(
      (face) => normalizeSystemFontFamilyName(face.familyName) === key,
    )
    if (familyFaces.length === 0) return PDF_BASE_FONT
    const targetWeight = bold ? 700 : 400
    return [...familyFaces].sort((left, right) => {
      const leftItalic = left.style !== 'normal'
      const rightItalic = right.style !== 'normal'
      return Math.abs(left.weight - targetWeight) - Math.abs(right.weight - targetWeight)
        || Number(leftItalic !== italic) - Number(rightItalic !== italic)
    })[0]
  }, [eligibleFontFaces])

  const fontTransfer = useCallback(async (font: PdfFontDescriptor): Promise<ArrayBuffer | undefined> => {
    if (font.fontId.startsWith('builtin:') || loadedWorkerFontsRef.current.has(font.fontId)) return undefined
    let request = fontBytesRef.current.get(font.fontId)
    if (!request) {
      request = desktopApi.documents.readFont(font.fontId)
      fontBytesRef.current.set(font.fontId, request)
      // 失败后移出缓存，允许后续重试（对齐 MuPdfClient.loadTextLayer 的失败处理）
      request.catch(() => {
        if (fontBytesRef.current.get(font.fontId) === request) fontBytesRef.current.delete(font.fontId)
      })
    }
    return standaloneBuffer(await request)
  }, [])

  const queueMutation = useCallback((
    client: MuPdfWorkerClient,
    operation: () => Promise<PdfMutationResult>,
    description: string,
    synchronizeSelection = false,
    afterCommit?: (result: PdfMutationResult) => void,
  ) => {
    if (clientRef.current !== client) return
    queuedEditsRef.current++
    editEpochRef.current++
    const run = async () => {
      if (clientRef.current !== client) return
      try {
        const result = await operation()
        if (clientRef.current === client) {
          applyMutationResult(result)
          afterCommit?.(result)
          if (synchronizeSelection && selectedAnnotIdRef.current) {
            const selected = result.annotations.find(
              (record) => record.id === selectedAnnotIdRef.current,
            )
            if (!selected) setSelectedAnnotationId(null)
            else if (selected.type === 'text') syncTextEditState(selected)
          }
        }
      } catch (cause) {
        if (clientRef.current === client) showOperationError(description, cause)
      } finally {
        if (clientRef.current === client) queuedEditsRef.current--
      }
    }
    const next = mutationQueueRef.current.then(run, run)
    mutationQueueRef.current = next.catch(() => {})
  }, [applyMutationResult, setSelectedAnnotationId, showOperationError, syncTextEditState])

  const upsertText = useCallback(async (
    client: MuPdfWorkerClient,
    record: PdfTextAnnotationRecord,
  ): Promise<PdfMutationResult> => {
    const data = await fontTransfer(record.font)
    const result = await client.upsertText(record, data)
    if (!record.font.fontId.startsWith('builtin:')) {
      loadedWorkerFontsRef.current.add(record.font.fontId)
    }
    return result
  }, [fontTransfer])

  const commitText = useCallback((record: PdfTextAnnotationRecord) => {
    const client = clientRef.current
    if (!client) return
    queueMutation(client, () => upsertText(client, record), 'edit text')
  }, [queueMutation, upsertText])

  const isCJKText = useCallback(
    (value: string): boolean => /[㐀-䶿一-鿿豈-﫿]/.test(value),
    [],
  )

  /**
   * 正文行就地编辑时，按 PDF 提取到的字体族（已剥子集前缀）匹配可嵌入的系统字体；
   * 匹配不到时：含中文的行优先用微软雅黑，其余回退 Helvetica。
   */
  const matchBodyFontFace = useCallback((
    family: string | undefined,
    text: string,
    bold: boolean,
    italic: boolean,
    weightHint?: number,
    mono?: boolean,
  ): SystemFontFace => {
    const parsed = parsePdfFontName(family)
    const targetWeight = weightHint ?? parsed.weightHint ?? (bold ? 700 : 400)
    const targetItalic = italic || Boolean(parsed.italicHint)
    const pickBest = (candidates: SystemFontFace[]) => [...candidates].sort((left, right) => {
      const leftItalic = left.style !== 'normal'
      const rightItalic = right.style !== 'normal'
      return Math.abs(left.weight - targetWeight) - Math.abs(right.weight - targetWeight)
        || Number(leftItalic !== targetItalic) - Number(rightItalic !== targetItalic)
    })[0]
    if (parsed.aliases.length > 0) {
      const aliasSet = new Set(parsed.aliases)
      const matched = eligibleFontFaces.filter((face) => (
        aliasSet.has(normalizeFontMatchKey(face.familyName))
        || aliasSet.has(normalizeFontMatchKey(face.displayName))
      ))
      if (matched.length > 0) return pickBest(matched)
    }
    if (mono || parsed.monoHint) {
      for (const monoFamily of ['Courier New', 'Consolas']) {
        const monoFaces = eligibleFontFaces.filter(
          (face) => normalizeFontMatchKey(face.familyName) === normalizeFontMatchKey(monoFamily),
        )
        if (monoFaces.length > 0) return pickBest(monoFaces)
      }
    }
    if (isCJKText(text)) {
      for (const cjkFamily of ['DengXian', 'Microsoft YaHei', 'SimSun']) {
        const cjkFaces = eligibleFontFaces.filter(
          (face) => normalizeFontMatchKey(face.familyName) === normalizeFontMatchKey(cjkFamily),
        )
        if (cjkFaces.length > 0) return pickBest(cjkFaces)
      }
    }
    return pickBest(PDF_BASE_FONTS) ?? PDF_BASE_FONT
  }, [eligibleFontFaces, isCJKText])

  /** 就地编辑草稿失焦：有改动则「涂白原文 + 原位写新字」；无改动/Esc 则丢弃草稿。 */
  const commitBodyDraft = useCallback((
    annotationId: string,
    raw: string,
    cancel: boolean,
    editedLineSpans?: PdfTextSpan[][],
  ) => {
    const draft = bodyDraftsRef.current.get(annotationId)
    if (!draft) return false
    const client = clientRef.current
    const spansChanged = editedLineSpans !== undefined
      && JSON.stringify(editedLineSpans) !== JSON.stringify(draft.originalLineSpans)
    const unchanged = raw === draft.originalText && !spansChanged
    if (cancel || !client) {
      bodyDraftsRef.current.delete(annotationId)
      const next = annotationsRef.current.filter((record) => record.id !== annotationId)
      annotationsRef.current = next
      setAnnotations(next)
      if (selectedAnnotIdRef.current === annotationId) setSelectedAnnotationId(null)
      return true
    }
    const current = annotationsRef.current.find(
      (record): record is PdfTextAnnotationRecord => record.id === annotationId && record.type === 'text',
    )
    const resolved = current ?? draft.annotation
    if (unchanged) {
      bodyDraftsRef.current.delete(annotationId)
      const next = annotationsRef.current.filter((record) => record.id !== annotationId)
      annotationsRef.current = next
      setAnnotations(next)
      if (selectedAnnotIdRef.current === annotationId) setSelectedAnnotationId(null)
      return true
    }
    bodyDraftsRef.current.delete(annotationId)
    const record: PdfTextAnnotationRecord = {
      ...resolved,
      text: raw,
      lineSpans: editedLineSpans ?? resolved.lineSpans,
    }
    const pageIndex = record.pageIndex
    bodyEditedPagesRef.current.add(pageIndex)
    const refreshPage = () => {
      forcedRerenderRef.current.add(pageIndex)
      setRenderDispatchTick((value) => value + 1)
      // 原文已被涂除：丢弃本地与 client 的文字层缓存并重新提取
      textLayersRef.current.delete(pageIndex)
      client.invalidateTextLayer(pageIndex)
      void client.loadTextLayer(pageIndex)
        .then((layer) => {
          if (clientRef.current === client) {
            textLayersRef.current.set(pageIndex, layer)
            setTextLayerVersion((value) => value + 1)
          }
        })
        .catch((cause) => console.error('[PdfViewer] text layer reload failed:', pageIndex + 1, cause))
    }
    queueMutation(
      client,
      async () => {
        try {
          const data = await fontTransfer(record.font)
          const result = await client.replaceBodyText(pageIndex, draft.redactionRect, record, data, draft.redactionRects)
          if (!record.font.fontId.startsWith('builtin:')) {
            loadedWorkerFontsRef.current.add(record.font.fontId)
          }
          return result
        } catch (cause) {
          // 提交失败：移除仅存在于本地的草稿注释，避免页面残留无法提交的孤儿框
          const reverted = annotationsRef.current.filter((item) => item.id !== record.id)
          annotationsRef.current = reverted
          setAnnotations(reverted)
          if (selectedAnnotIdRef.current === record.id) setSelectedAnnotationId(null)
          throw cause
        }
      },
      'edit body text',
      false,
      refreshPage,
    )
    return true
  }, [fontTransfer, queueMutation, setSelectedAnnotationId])

  /**
   * 清理所有「新建但从未输入」的文本框（点击别处/退出编辑/保存时调用）。
   * 只删除 worker 已确认存在的注释，避免创建失败后误报 not-found。
   */
  const discardFreshAnnotations = useCallback(() => {
    const client = clientRef.current
    const freshIds = [...freshTextAnnotationsRef.current]
    if (!client || freshIds.length === 0) return
    // 正在编辑的框交给即将发生的 blur 处理，避免重复删除
    const activeId = document.activeElement instanceof HTMLElement
      ? document.activeElement.closest('[data-annot-id]')?.getAttribute('data-annot-id')
      : null
    for (const id of freshIds) {
      if (id === activeId) continue
      freshTextAnnotationsRef.current.delete(id)
      if (annotationsRef.current.some((record) => record.id === id)) {
        queueMutation(client, () => client.deleteAnnotation(id), 'discard empty annotation')
      }
    }
  }, [queueMutation])

  /**
   * 文本框结束编辑：有改动则提交；空内容、或新建后一字未输（仍是占位文字）则删除，
   * 避免页面上残留无人认领的「双击编辑文字」空框。失焦目标是工具栏时先保留
   * （用户可能还要调字体/颜色），由 discardFreshAnnotations 在决定性时机统一清理。
   */
  const finishTextAnnotationEdit = useCallback((
    annotation: PdfTextAnnotationRecord,
    element: HTMLElement,
    relatedTarget: EventTarget | null,
    cancel = false,
  ) => {
    if (!element.isContentEditable) return
    // 「点原文直接改」的本地草稿：提交 = 涂白原字+原位写新字；取消/未改 = 丢弃草稿
    const draft = bodyDraftsRef.current.get(annotation.id)
    if (draft) {
      const movingToToolbar = relatedTarget instanceof Node
        && (rootRef.current?.querySelector('[data-testid="pdf-toolbar"]')?.contains(relatedTarget)
          || (relatedTarget instanceof Element
            && !!relatedTarget.closest('[role="listbox"][data-testid$="-menu"]')))
      const extracted = extractEditedLineSpans(
        element,
        annotation.color,
        annotation.font.weight >= 700,
        annotation.font.style !== 'normal',
      )
      const raw = extracted.text.replace(/\n+$/, '')
      // 焦点只是移到工具栏（改字体/颜色）且内容未改时，保持草稿不丢（退出可编辑态）
      if (!cancel && movingToToolbar && raw === draft.originalText) {
        element.contentEditable = 'false'
        return
      }
      element.contentEditable = 'false'
      const selection = window.getSelection()
      if (selection && element.contains(selection.anchorNode)) selection.removeAllRanges()
      commitBodyDraft(annotation.id, raw, cancel, extracted.lineSpans)
      return
    }
    const toolbar = rootRef.current?.querySelector('[data-testid="pdf-toolbar"]')
    // 字体/字号/颜色菜单通过 portal 挂在 body 下，不属于工具栏 DOM，需单独识别
    const movingToFormatMenu = relatedTarget instanceof Element
      && !!relatedTarget.closest('[role="listbox"][data-testid$="-menu"]')
    const movingToToolbar = movingToFormatMenu
      || (relatedTarget instanceof Node && toolbar?.contains(relatedTarget))
    const extracted = extractEditedLineSpans(
      element,
      annotation.color,
      annotation.font.weight >= 700,
      annotation.font.style !== 'normal',
    )
    const raw = extracted.text.replace(/\n+$/, '')
    const isEmpty = !raw.trim()
    const unchangedPlaceholder = raw === annotation.text
      && freshTextAnnotationsRef.current.has(annotation.id)
    if ((isEmpty || unchangedPlaceholder) && movingToToolbar) {
      // 暂存：退出可编辑态但保留空框，等新建/退出编辑/保存时再清理
      element.contentEditable = 'false'
      return
    }
    element.contentEditable = 'false'
    freshTextAnnotationsRef.current.delete(annotation.id)
    const selection = window.getSelection()
    if (selection && element.contains(selection.anchorNode)) selection.removeAllRanges()
    const client = clientRef.current
    if (isEmpty || unchangedPlaceholder) {
      if (client) {
        queueMutation(client, () => client.deleteAnnotation(annotation.id), 'discard empty annotation')
      }
      return
    }
    const nextCandidate: PdfTextAnnotationRecord = { ...annotation, text: raw, lineSpans: extracted.lineSpans }
    const nextLineSpans = hasHeterogeneousSpans(nextCandidate) ? extracted.lineSpans : undefined
    if (raw !== annotation.text || JSON.stringify(nextLineSpans) !== JSON.stringify(annotation.lineSpans)) {
      commitText({ ...annotation, text: raw, lineSpans: nextLineSpans })
    }
  }, [commitBodyDraft, commitText, queueMutation])

  const blurActiveTextEditor = useCallback(() => {
    const active = document.activeElement
    if (active instanceof HTMLElement && active.classList.contains('pdf-annot-text')) {
      active.blur()
    }
  }, [])

  const selectAnnotation = useCallback((record: PdfUiAnnotation) => {
    setSelectedAnnotationId(record.id)
    if (record.type !== 'text') return
    syncTextEditState(record)
  }, [setSelectedAnnotationId, syncTextEditState])

  const placeCaretAtPoint = useCallback((element: HTMLElement, clientX: number, clientY?: number) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    let bestOffset: { node: Node; offset: number } | null = null
    let bestDistance = Number.POSITIVE_INFINITY
    let textNode: Node | null = walker.nextNode()
    while (textNode) {
      const length = textNode.textContent?.length ?? 0
      for (let offset = 0; offset <= length; offset += 1) {
        const range = document.createRange()
        range.setStart(textNode, offset)
        range.collapse(true)
        const rect = range.getBoundingClientRect()
        const x = rect.width > 0 ? rect.left : element.getBoundingClientRect().left
        const dy = clientY != null && rect.height > 0
          ? Math.abs(rect.top + rect.height / 2 - clientY) * 10
          : 0
        const distance = dy + Math.abs(x - clientX)
        if (distance < bestDistance) {
          bestDistance = distance
          bestOffset = { node: textNode, offset }
        }
      }
      textNode = walker.nextNode()
    }
    if (!bestOffset) return
    const selection = window.getSelection()
    const range = document.createRange()
    range.setStart(bestOffset.node, bestOffset.offset)
    range.collapse(true)
    selection?.removeAllRanges()
    selection?.addRange(range)
  }, [])

  const enterTextAnnotationEdit = useCallback((
    annotationId: string,
    selectAll: boolean,
    clickX?: number,
    clickY?: number,
  ) => {
    const element = rootRef.current?.querySelector<HTMLElement>(
      `[data-annot-id="${annotationId}"] .pdf-annot-text`,
    )
    if (!element || element.isContentEditable) return
    element.contentEditable = 'true'
    element.focus()
    if (clickX != null && !selectAll) {
      placeCaretAtPoint(element, clickX, clickY)
      return
    }
    if (selectAll) {
      const range = document.createRange()
      range.selectNodeContents(element)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
    }
  }, [placeCaretAtPoint])

  /** 点击正文段落：多行共用一个草稿，保留原字号、行距和首行缩进。 */
  const startBodyParagraphEdit = useCallback((
    pageIndex: number,
    paragraph: PdfTextParagraph,
    clickX?: number,
    clickY?: number,
  ) => {
    const existingId = annotationsRef.current
      .find((annotation) => annotation.type === 'text'
        && annotation.pageIndex === pageIndex
        && Math.abs(annotation.rect.x - paragraph.x) < 0.002
        && Math.abs(annotation.rect.y - paragraph.y) < 0.002)?.id
    if (existingId) {
      setSelectedAnnotationId(existingId)
      enterTextAnnotationEdit(existingId, false, clickX, clickY)
      return
    }
    // 进入前先提交正在编辑的其他框
    blurActiveTextEditor()
    discardFreshAnnotations()
    selectPageImage(null)
    const fontSize = paragraph.fontSize && Number.isFinite(paragraph.fontSize) ? paragraph.fontSize : 12
    const face = matchBodyFontFace(
      paragraph.fontFamily,
      paragraph.text,
      Boolean(paragraph.fontBold),
      Boolean(paragraph.fontItalic),
      paragraph.fontWeight,
      paragraph.fontMono,
    )
    const canonicalRect: PdfNormalizedRect = {
      x: paragraph.x, y: paragraph.y, width: paragraph.width, height: paragraph.height,
    }
    const pageImg = scrollRef.current?.querySelector<HTMLImageElement>(`[data-page-num="${pageIndex + 1}"] > img`)
    const backgroundColor = samplePageBackgroundColor(pageImg, canonicalRect)
    const annotation: PdfTextAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'text',
      pageIndex,
      rect: canonicalRect,
      text: paragraph.text,
      font: fontDescriptor(face),
      fontSize,
      baseline: paragraph.baseline,
      lineHeight: paragraph.lineHeight,
      firstLineIndent: paragraph.firstLineIndent,
      paragraph: paragraph.lines.length > 1,
      align: paragraph.align ?? 'left',
      lineSpans: paragraph.lineSpans,
      fontMono: paragraph.fontMono,
      underline: false,
      color: paragraph.color ?? '#000000',
    }
    // Recover original PDF tracking (e.g. negative Tc in PowerPoint exports) and ensure
    // initial box width/height never clip trailing glyphs or wrap lines prematurely.
    const pageInfo = pagesRef.current[pageIndex]
    if (pageInfo) {
      const tracked = computeBodyLetterSpacingPt(annotation, paragraph.lines, pageInfo.width)
      if (tracked !== undefined) annotation.letterSpacingPt = tracked
      const { widthPt, heightPt } = measureBodyEditMinSizePt(
        annotation,
        paragraph.lines.map((line) => line.text),
      )
      const neededW = widthPt > 0 ? (widthPt + 4) / pageInfo.width : 0
      const neededH = heightPt > 0 ? heightPt / pageInfo.height : 0
      const maxW = Math.max(canonicalRect.width, 1 - canonicalRect.x - 0.004)
      const maxH = Math.max(canonicalRect.height, 1 - canonicalRect.y - 0.004)
      if (neededW > canonicalRect.width) {
        annotation.rect = { ...annotation.rect, width: Math.min(maxW, neededW) }
      }
      if (neededH > annotation.rect.height + 0.001) {
        annotation.rect = { ...annotation.rect, height: Math.min(maxH, neededH) }
      }
    }
    bodyDraftsRef.current.set(annotation.id, {
      annotation,
      redactionRect: canonicalRect,
      redactionRects: paragraph.lines.map(({ x, y, width, height }) => ({ x, y, width, height })),
      originalText: paragraph.text,
      originalLineSpans: paragraph.lineSpans,
      backgroundColor,
    })
    const next = [...annotationsRef.current, annotation]
    annotationsRef.current = next
    setAnnotations(next)
    setSelectedAnnotationId(annotation.id)
    syncTextEditState(annotation)
    pendingTextEditRef.current.add(annotation.id)
    pendingBodyFitRef.current.set(annotation.id, { expectedLines: paragraph.lines.length, passes: 0 })
    if (clickX != null) pendingBodyClickPosRef.current.set(annotation.id, { x: clickX, y: clickY ?? 0 })
  }, [
    blurActiveTextEditor,
    discardFreshAnnotations,
    enterTextAnnotationEdit,
    matchBodyFontFace,
    selectPageImage,
    setSelectedAnnotationId,
    syncTextEditState,
  ])

  useLayoutEffect(() => {
    const pendingFit = pendingBodyFitRef.current
    if (pendingFit.size === 0) return
    let changed = false
    const next = annotationsRef.current.map((record) => {
      if (record.type !== 'text') return record
      const meta = pendingFit.get(record.id)
      if (!meta) return record
      const box = rootRef.current?.querySelector<HTMLElement>(`[data-annot-id="${record.id}"]`)
      const vp = box?.querySelector<HTMLElement>('[data-pdf-text-viewport]')
      const txt = box?.querySelector<HTMLElement>('.pdf-annot-text')
      const pageEl = box?.closest<HTMLElement>('[data-page-num]')
      if (!box || !vp || !txt || !pageEl) return record
      const pageRect = pageEl.getBoundingClientRect()
      if (pageRect.width <= 0 || pageRect.height <= 0) return record
      const walker = document.createTreeWalker(txt, NodeFilter.SHOW_TEXT)
      const range = document.createRange()
      const tops = new Set<number>()
      while (walker.nextNode()) {
        range.selectNodeContents(walker.currentNode)
        for (const r of range.getClientRects()) if (r.width > 0) tops.add(Math.round(r.top))
      }
      const wrappedExtra = meta.expectedLines > 1 && tops.size > meta.expectedLines
      const overflowW = txt.scrollWidth - txt.clientWidth
      const overflowH = meta.expectedLines > 1 ? vp.scrollHeight - vp.clientHeight : 0
      const maxW = Math.max(record.rect.width, 1 - record.rect.x - 0.004)
      const maxH = Math.max(record.rect.height, 1 - record.rect.y - 0.004)
      let width = record.rect.width
      let height = record.rect.height
      if (wrappedExtra || overflowW > 1) {
        const fsPx = Number.parseFloat(getComputedStyle(txt).fontSize) || 14
        const stepPx = Math.max(overflowW + 6, Math.ceil(fsPx * 1.35))
        width = Math.min(maxW, width + stepPx / pageRect.width)
      }
      if (!wrappedExtra && overflowH > 1) {
        height = Math.min(maxH, (vp.scrollHeight + 2) / pageRect.height)
      }
      if (meta.passes >= 2 || (width === record.rect.width && height === record.rect.height)) {
        pendingFit.delete(record.id)
        return record
      }
      meta.passes += 1
      changed = true
      const updated = { ...record, rect: { ...record.rect, width, height } }
      const draft = bodyDraftsRef.current.get(record.id)
      if (draft) bodyDraftsRef.current.set(record.id, { ...draft, annotation: updated })
      return updated
    })
    if (changed) {
      annotationsRef.current = next
      setAnnotations(next)
    }
  }, [annotations])

  useEffect(() => {
    const pending = pendingTextEditRef.current
    if (pending.size === 0) return
    for (const annotationId of pending) {
      if (annotations.some((record) => record.id === annotationId && record.type === 'text')) {
        pending.delete(annotationId)
        const clickPos = pendingBodyClickPosRef.current.get(annotationId)
        pendingBodyClickPosRef.current.delete(annotationId)
        enterTextAnnotationEdit(annotationId, clickPos == null, clickPos?.x, clickPos?.y)
      }
    }
  }, [annotations, enterTextAnnotationEdit])

  const updateSelectedText = useCallback((update: PdfTextUpdate) => {
    const client = clientRef.current
    const annotationId = selectedAnnotIdRef.current
    if (!annotationId) return
    // 正文就地编辑的草稿尚未写入 worker，字体/字号/颜色只做本地更新，随提交一起落盘
    if (bodyDraftsRef.current.has(annotationId)) {
      const record = annotationsRef.current.find(
        (annotation): annotation is PdfTextAnnotationRecord => (
          annotation.id === annotationId && annotation.type === 'text'
        ),
      )
      if (!record) return
      const el = rootRef.current?.querySelector<HTMLElement>(`[data-annot-id="${annotationId}"] .pdf-annot-text`)
      const baseRecord = el
        ? (() => {
            const extracted = extractEditedLineSpans(el, record.color, record.font.weight >= 700, record.font.style !== 'normal')
            return { ...record, text: extracted.text.replace(/\n+$/, ''), lineSpans: extracted.lineSpans }
          })()
        : record
      const rawNext = typeof update === 'function' ? update(baseRecord) : { ...baseRecord, ...update }
      const syncedSpans = rawNext.lineSpans && (rawNext.color !== baseRecord.color || rawNext.font.weight !== baseRecord.font.weight || rawNext.font.style !== baseRecord.font.style)
        ? rawNext.lineSpans.map((spans) => spans.map((span) => ({
            ...span,
            color: rawNext.color !== baseRecord.color ? rawNext.color : span.color,
            bold: rawNext.font.weight !== baseRecord.font.weight ? rawNext.font.weight >= 700 : span.bold,
            italic: rawNext.font.style !== baseRecord.font.style ? rawNext.font.style !== 'normal' : span.italic,
          })))
        : rawNext.lineSpans
      const next: PdfTextAnnotationRecord = {
        ...rawNext,
        lineSpans: hasHeterogeneousSpans({ ...rawNext, lineSpans: syncedSpans }) ? syncedSpans : undefined,
      }
      bodyDraftsRef.current.set(annotationId, {
        ...bodyDraftsRef.current.get(annotationId)!,
        annotation: next,
      })
      const updated = annotationsRef.current.map((annotation) => (
        annotation.id === annotationId ? next : annotation
      ))
      annotationsRef.current = updated
      setAnnotations(updated)
      syncTextEditState(next)
      return
    }
    if (!client) return
    queueMutation(client, () => {
      const record = annotationsRef.current.find(
        (annotation): annotation is PdfTextAnnotationRecord => (
          annotation.id === annotationId && annotation.type === 'text'
        ),
      )
      if (!record) {
        throw new MuPdfClientError('annotation-not-found', 'The selected PDF text no longer exists')
      }
      const rawNext = typeof update === 'function' ? update(record) : { ...record, ...update }
      const syncedSpans = rawNext.lineSpans && (rawNext.color !== record.color || rawNext.font.weight !== record.font.weight || rawNext.font.style !== record.font.style)
        ? rawNext.lineSpans.map((spans) => spans.map((span) => ({
            ...span,
            color: rawNext.color !== record.color ? rawNext.color : span.color,
            bold: rawNext.font.weight !== record.font.weight ? rawNext.font.weight >= 700 : span.bold,
            italic: rawNext.font.style !== record.font.style ? rawNext.font.style !== 'normal' : span.italic,
          })))
        : rawNext.lineSpans
      const next: PdfTextAnnotationRecord = {
        ...rawNext,
        lineSpans: hasHeterogeneousSpans({ ...rawNext, lineSpans: syncedSpans }) ? syncedSpans : undefined,
      }
      return upsertText(client, next)
    }, 'edit text')
  }, [queueMutation, syncTextEditState, upsertText])

  const toggleBold = useCallback(() => {
    const bold = !editStyleRef.current.bold
    editStyleRef.current.bold = bold
    setEditFontBold(bold)
    updateSelectedText((record) => ({
      ...record,
      font: fontDescriptor(selectFontFace(
        record.font.familyName,
        bold,
        record.font.style !== 'normal',
      )),
    }))
  }, [selectFontFace, updateSelectedText])

  const toggleItalic = useCallback(() => {
    const italic = !editStyleRef.current.italic
    editStyleRef.current.italic = italic
    setEditFontItalic(italic)
    updateSelectedText((record) => ({
      ...record,
      font: fontDescriptor(selectFontFace(
        record.font.familyName,
        record.font.weight >= 700,
        italic,
      )),
    }))
  }, [selectFontFace, updateSelectedText])

  const toggleUnderline = useCallback(() => {
    const underline = !editStyleRef.current.underline
    editStyleRef.current.underline = underline
    setEditFontUnderline(underline)
    updateSelectedText({ underline })
  }, [updateSelectedText])

  const addTextAnnotation = useCallback((
    pageIndex: number,
    viewX: number,
    viewY: number,
    pageWidth: number,
    pageHeight: number,
  ) => {
    // 新建另一个文本框时，之前暂存的空框统一清理
    discardFreshAnnotations()
    const face = selectFontFace(editFontFamily, editFontBold, editFontItalic)
    const viewRect = normalizePdfRect({
      x: viewX,
      y: viewY,
      width: Math.min(0.42, 180 / Math.max(pageWidth, 1)),
      height: Math.min(0.2, Math.max(28, editFontSize * 1.8) / Math.max(pageHeight, 1)),
    })
    const record: PdfTextAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'text',
      pageIndex,
      rect: pdfViewToCanonicalRect(viewRect, rotationRef.current),
      text: t('pdfViewer.editTextPlaceholder'),
      font: fontDescriptor(face),
      fontSize: editFontSize,
      underline: editFontUnderline,
      color: editFontColor,
    }
    setSelectedAnnotationId(record.id)
    pendingTextEditRef.current.add(record.id)
    freshTextAnnotationsRef.current.add(record.id)
    commitText(record)
  }, [commitText, discardFreshAnnotations, editFontBold, editFontColor, editFontFamily, editFontItalic, editFontSize, editFontUnderline, selectFontFace, setSelectedAnnotationId, t])

  const handleImageFile = useCallback(async (file: File) => {
    try {
      if (file.size <= 0 || file.size > MAX_IMAGE_BYTES) {
        throw new Error(pdfMessage(language, 'imageTooLarge'))
      }
      const declared = file.type === 'image/png' || file.type === 'image/jpeg' || file.type === 'image/webp'
        ? file.type
        : null
      const data = await file.arrayBuffer()
      const detected = detectImageMime(new Uint8Array(data))
      if (!declared || declared !== detected) throw new Error(pdfMessage(language, 'invalidImage'))
      const dimensions = await readImageDimensions(data, declared)
      if (dimensions.width <= 0 || dimensions.height <= 0 || dimensions.width * dimensions.height > MAX_IMAGE_PIXELS) {
        throw new Error(pdfMessage(language, 'imageTooLarge'))
      }
      const pageIndex = Math.max(0, currentPageRef.current - 1)
      const pageElement = scrollRef.current?.querySelector<HTMLElement>(`[data-page-num="${pageIndex + 1}"]`)
      const pageRect = pageElement?.getBoundingClientRect()
      if (!pageRect) throw new Error('The active PDF page is not available')
      const width = Math.min(0.6, Math.max(0.08, dimensions.width / pageRect.width))
      const height = Math.min(
        0.8,
        Math.max(0.04, width * pageRect.width * (dimensions.height / dimensions.width) / pageRect.height),
      )
      const viewRect = normalizePdfRect({ x: (1 - width) / 2, y: 0.06, width, height })
      const record: PdfImageAnnotationRecord = {
        id: crypto.randomUUID(),
        type: 'image',
        pageIndex,
        rect: pdfViewToCanonicalRect(viewRect, rotationRef.current),
        mimeType: declared,
      }
      const client = clientRef.current
      if (!client) return
      setSelectedAnnotationId(record.id)
      setCurrentTool(null)
      queueMutation(client, () => client.createImage(record, data), 'insert image')
    } catch (cause) {
      showOperationError('insert image', cause)
    }
  }, [language, queueMutation, setSelectedAnnotationId, showOperationError])

  const removeSelectedAnnotation = useCallback(() => {
    const pageImgTarget = selectedPageImageRef.current
    if (pageImgTarget) {
      const client = clientRef.current
      selectPageImage(null)
      if (!client) return
      const { pageIndex, rect } = pageImgTarget
      bodyEditedPagesRef.current.add(pageIndex)
      const refreshPage = () => {
        forcedRerenderRef.current.add(pageIndex)
        setRenderDispatchTick((value) => value + 1)
        textLayersRef.current.delete(pageIndex)
        client.invalidateTextLayer(pageIndex)
        void client.loadTextLayer(pageIndex)
          .then((layer) => {
            if (clientRef.current === client) {
              textLayersRef.current.set(pageIndex, layer)
              setTextLayerVersion((value) => value + 1)
            }
          })
          .catch((cause) => console.error('[PdfViewer] text layer reload failed:', pageIndex + 1, cause))
      }
      queueMutation(client, () => client.deletePageImage(pageIndex, rect), 'delete page image', false, refreshPage)
      return
    }
    const id = selectedAnnotIdRef.current
    if (!id) return
    // 未提交的正文草稿只存在于本地，直接丢弃即可
    if (bodyDraftsRef.current.has(id)) {
      bodyDraftsRef.current.delete(id)
      setSelectedAnnotationId(null)
      const next = annotationsRef.current.filter((record) => record.id !== id)
      annotationsRef.current = next
      setAnnotations(next)
      return
    }
    const client = clientRef.current
    if (!client) return
    setSelectedAnnotationId(null)
    queueMutation(client, () => client.deleteAnnotation(id), 'delete annotation')
  }, [queueMutation, selectPageImage, setSelectedAnnotationId])

  /** 撤销/重做可能恢复或再次涂除正文：重拉相关页的位图与文字层。 */
  const refreshPagesAfterHistory = useCallback((client: MuPdfWorkerClient) => {
    if (bodyEditedPagesRef.current.size === 0) return
    for (const pageIndex of bodyEditedPagesRef.current) {
      forcedRerenderRef.current.add(pageIndex)
      textLayersRef.current.delete(pageIndex)
      client.invalidateTextLayer(pageIndex)
      void client.loadTextLayer(pageIndex)
        .then((layer) => {
          if (clientRef.current === client) {
            textLayersRef.current.set(pageIndex, layer)
            setTextLayerVersion((value) => value + 1)
          }
        })
        .catch((cause) => console.error('[PdfViewer] text layer reload failed:', pageIndex + 1, cause))
    }
    setRenderDispatchTick((value) => value + 1)
  }, [])

  const undoEdit = useCallback(() => {
    const client = clientRef.current
    if (client) {
      queueMutation(client, () => client.undo(), 'undo', true, () => refreshPagesAfterHistory(client))
    }
  }, [queueMutation, refreshPagesAfterHistory])

  const redoEdit = useCallback(() => {
    const client = clientRef.current
    if (client) {
      queueMutation(client, () => client.redo(), 'redo', true, () => refreshPagesAfterHistory(client))
    }
  }, [queueMutation, refreshPagesAfterHistory])

  const editShortcutActionsRef = useRef({
    redoEdit,
    removeSelectedAnnotation,
    toggleBold,
    toggleItalic,
    toggleUnderline,
    undoEdit,
  })
  editShortcutActionsRef.current = {
    redoEdit,
    removeSelectedAnnotation,
    toggleBold,
    toggleItalic,
    toggleUnderline,
    undoEdit,
  }

  const startAnnotationDrag = useCallback((
    event: React.PointerEvent<HTMLDivElement>,
    annotation: PdfUiAnnotation,
  ) => {
    if (!editMode || event.button !== 0) return
    // 首次进入编辑时全选；后续点击/拖选交给浏览器定位光标，不能阻止默认行为。
    if ((event.target as HTMLElement).isContentEditable) {
      event.stopPropagation()
      return
    }
    // 正文就地编辑的草稿尚未写入 worker，不允许拖拽/缩放；单击直接回到编辑态
    if (bodyDraftsRef.current.has(annotation.id)) {
      event.preventDefault()
      event.stopPropagation()
      selectAnnotation(annotation)
      enterTextAnnotationEdit(annotation.id, false, event.clientX, event.clientY)
      return
    }
    // preventDefault 会阻止原生失焦：切到别的注释前先让当前编辑框提交内容
    const activeElement = document.activeElement
    if (
      activeElement instanceof HTMLElement
      && activeElement.classList.contains('pdf-annot-text')
      && !event.currentTarget.contains(activeElement)
    ) {
      activeElement.blur()
    }
    event.preventDefault()
    event.stopPropagation()
    selectAnnotation(annotation)
    const pageElement = scrollRef.current?.querySelector<HTMLElement>(
      `[data-page-num="${annotation.pageIndex + 1}"]`,
    )
    const pageRect = pageElement?.getBoundingClientRect()
    if (!pageRect) return
    const target = event.target as HTMLElement
    dragStateRef.current = {
      annotationId: annotation.id,
      startX: event.clientX,
      startY: event.clientY,
      originalViewRect: pdfCanonicalToViewRect(annotation.rect, rotationRef.current),
      pageWidth: pageRect.width,
      pageHeight: pageRect.height,
      resizeCorner: target.classList.contains('pdf-annot-resize-handle')
        ? target.dataset.corner ?? null
        : null,
      moved: false,
    }

    const onMove = (moveEvent: PointerEvent) => {
      const state = dragStateRef.current
      if (!state || state.annotationId !== annotation.id) return
      const dx = (moveEvent.clientX - state.startX) / state.pageWidth
      const dy = (moveEvent.clientY - state.startY) / state.pageHeight
      if (Math.abs(dx) + Math.abs(dy) > 0.001) state.moved = true
      const original = state.originalViewRect
      let next = { ...original }
      const minWidth = 20 / state.pageWidth
      const minHeight = 20 / state.pageHeight
      if (state.resizeCorner) {
        if (state.resizeCorner.includes('e')) next.width = original.width + dx
        if (state.resizeCorner.includes('w')) {
          next.width = original.width - dx
          next.x = original.x + dx
        }
        if (state.resizeCorner.includes('s')) next.height = original.height + dy
        if (state.resizeCorner.includes('n')) {
          next.height = original.height - dy
          next.y = original.y + dy
        }
        next.width = Math.max(next.width, minWidth)
        next.height = Math.max(next.height, minHeight)
      } else {
        next.x = original.x + dx
        next.y = original.y + dy
      }
      next = normalizePdfRect(next)
      const canonical = pdfViewToCanonicalRect(next, rotationRef.current)
      const updated = annotationsRef.current.map((record) => (
        record.id === annotation.id ? { ...record, rect: canonical } : record
      ))
      annotationsRef.current = updated
      setAnnotations(updated)
    }

    const onUp = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onUp)
      dragDetachRef.current = null
      const state = dragStateRef.current
      dragStateRef.current = null
      if (!state?.moved) {
        // 已保存的正文行：点击后光标直接落在点击位置，不再全选。
        if (
          state && !state.resizeCorner
          && annotation.type === 'text'
          && (annotation.baseline !== undefined || currentToolRef.current === 'text')
        ) {
          enterTextAnnotationEdit(annotation.id, false, state.startX)
        }
        return
      }
      const currentAnnotation = annotationsRef.current.find((record) => record.id === annotation.id)
      const client = clientRef.current
      if (currentAnnotation && client) {
        queueMutation(client, () => currentAnnotation.type === 'text'
          ? upsertText(client, currentAnnotation)
          : client.updateGeometry(currentAnnotation), 'move or resize annotation')
      }
    }

    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
    document.addEventListener('pointercancel', onUp)
    dragDetachRef.current = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onUp)
      dragStateRef.current = null
    }
  }, [editMode, enterTextAnnotationEdit, queueMutation, selectAnnotation, upsertText])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!editModeRef.current) return
      const actions = editShortcutActionsRef.current
      const key = event.key.toLowerCase()
      const commandKey = event.ctrlKey || event.metaKey
      const formatShortcut = commandKey && !event.altKey && !event.shiftKey
        && (key === 'b' || key === 'i' || key === 'u')
      const historyShortcut = commandKey && !event.altKey && (key === 'z' || key === 'y')
      if (isEditableTarget(event.target) && !formatShortcut && !historyShortcut) return
      if (event.key === 'Escape') {
        setSelectedAnnotationId(null)
        selectPageImage(null)
        setCurrentTool(null)
        return
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && (selectedAnnotIdRef.current || selectedPageImageRef.current)) {
        event.preventDefault()
        actions.removeSelectedAnnotation()
        return
      }
      if (!commandKey || event.altKey) return
      if (!event.shiftKey && key === 'b') {
        event.preventDefault()
        actions.toggleBold()
      } else if (!event.shiftKey && key === 'i') {
        event.preventDefault()
        actions.toggleItalic()
      } else if (!event.shiftKey && key === 'u') {
        event.preventDefault()
        actions.toggleUnderline()
      } else if (key === 'z') {
        event.preventDefault()
        if (event.shiftKey) actions.redoEdit()
        else actions.undoEdit()
      } else if (key === 'y') {
        event.preventDefault()
        actions.redoEdit()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [setSelectedAnnotationId])

  // 工具栏按钮会 preventDefault 掉 mousedown 以保焦点，因此退出编辑模式时
  // 必须主动让正在编辑的文本框失焦（触发提交/空框删除）
  useEffect(() => {
    if (editMode) return
    selectPageImage(null)
    // 工具栏铅笔按钮会阻止 mousedown 失焦：退出时主动收尾编辑框并清理空框
    discardFreshAnnotations()
    blurActiveTextEditor()
    // 未提交的“原文就地编辑”草稿一律丢弃（未改动任何 PDF 内容）
    if (bodyDraftsRef.current.size > 0) {
      const draftIds = new Set(bodyDraftsRef.current.keys())
      bodyDraftsRef.current.clear()
      const next = annotationsRef.current.filter((record) => !draftIds.has(record.id))
      annotationsRef.current = next
      setAnnotations(next)
      if (selectedAnnotIdRef.current && draftIds.has(selectedAnnotIdRef.current)) {
        setSelectedAnnotationId(null)
      }
    }
  }, [blurActiveTextEditor, discardFreshAnnotations, editMode, setSelectedAnnotationId])

  useEffect(() => {
    const element = rootRef.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.deltaY === 0) return
      event.preventDefault()
      event.stopPropagation()
      if (event.deltaY < 0) zoomInPdf()
      else zoomOutPdf()
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [zoomInPdf, zoomOutPdf])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      const editable = isEditableTarget(event.target)
      if (event.shiftKey) {
        if (isDigitKey(event, 1) && !editable) {
          event.preventDefault()
          setLayoutMode('single')
        } else if (isDigitKey(event, 2) && !editable) {
          event.preventDefault()
          setLayoutMode('two')
        } else if (isZoomInKey(event)) {
          event.preventDefault()
          setRotation((value) => ((value + 90) % 360) as PdfRotation)
        } else if (isZoomOutKey(event)) {
          event.preventDefault()
          setRotation((value) => ((value + 270) % 360) as PdfRotation)
        }
        return
      }
      if (isDigitKey(event, 1) && !editable) {
        event.preventDefault()
        toggleFit('page')
      } else if (isDigitKey(event, 2) && !editable) {
        event.preventDefault()
        toggleFit('width')
      } else if ((event.key.toLowerCase() === 'g' || event.code === 'KeyG') && !editable) {
        event.preventDefault()
        focusPageInputRef.current?.()
      } else if (isZoomInKey(event)) {
        event.preventDefault()
        zoomInPdf()
      } else if (isZoomOutKey(event)) {
        event.preventDefault()
        zoomOutPdf()
      } else if (isZoomResetKey(event)) {
        event.preventDefault()
        zoomResetPdf()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [setLayoutMode, toggleFit, zoomInPdf, zoomOutPdf, zoomResetPdf])

  const saveDocument = useCallback(async () => {
    const client = clientRef.current
    if (!client || saveInProgressRef.current) {
      throw new MuPdfClientError('save-unavailable', 'The PDF is not ready to save or a save is already in progress')
    }
    saveInProgressRef.current = true
    setSaving(true)
    try {
      // 保存前丢弃所有未输入内容的新文本框，并收尾正在编辑的框
      discardFreshAnnotations()
      blurActiveTextEditor()
      await mutationQueueRef.current
      if (clientRef.current !== client) {
        throw new MuPdfClientError('stale-document', 'The PDF changed before it could be saved')
      }
      if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
      if (!dirtyRef.current) return
      let targetPath = filePath
      let saveAs = hasSignatures
      if (hasSignatures) window.alert(pdfMessage(language, 'signed'))

      if (!saveAs && baselineRef.current) {
        const latest = await desktopApi.files.stat(filePath)
        const baseline = baselineRef.current
        if (latest.size !== baseline.size || latest.modifiedAt !== baseline.modifiedAt) {
          const reload = window.confirm(pdfMessage(language, 'conflict'))
          if (reload) {
            dirtyRef.current = false
            onSaveSuccess()
            setReloadToken((value) => value + 1)
            return
          }
          saveAs = true
        }
      }

      if (saveAs) {
        const selected = await desktopApi.files.selectSaveFile(editedPdfName(filePath))
        if (!selected) throw new MuPdfClientError('save-cancelled', pdfMessage(language, 'saveCancelled'))
        targetPath = selected.path
      }

      if (clientRef.current !== client) throw new MuPdfClientError('stale-document', 'The PDF changed before it could be saved')
      const epoch = editEpochRef.current
      const result = await client.save()
      await desktopApi.documents.saveBinary(targetPath, new Uint8Array(result.data))
      if (clientRef.current !== client) return
      const sameTarget = samePath(targetPath, filePath)
      if (sameTarget) {
        const stat = await desktopApi.files.stat(filePath)
        if (clientRef.current !== client) return
        baselineRef.current = stat
      }
      // Only confirm the snapshot that was actually persisted. A newly typed
      // inline edit may not have blurred (and therefore queued) yet.
      if (epoch !== editEpochRef.current || queuedEditsRef.current > 0 || hasUncommittedText()) return
      dirtyRef.current = false
      onSaveSuccess()
      if (sameTarget) {
        setReloadToken((value) => value + 1)
      } else {
        void desktopApi.files.open(targetPath)
        setCurrentFile(targetPath, targetPath.split(/[/\\]/).pop() || targetPath)
      }
    } catch (error) {
      if (!(error instanceof MuPdfClientError && error.code === 'save-cancelled')) {
        window.alert(errorMessage(error))
      }
      throw error
    } finally {
      saveInProgressRef.current = false
      setSaving(false)
    }
  }, [blurActiveTextEditor, discardFreshAnnotations, filePath, hasSignatures, hasUncommittedText, language, onSaveSuccess, setCurrentFile])

  useEffect(() => {
    onRegisterSave(saveDocument)
    return () => onRegisterSave(null)
  }, [onRegisterSave, saveDocument])

  // 透明文字层的字体与 PDF 内嵌字体不同：按行实测自然宽并 scaleX 拉齐 bbox，
  // 让划选高亮/光标尽量贴合底图文字
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    root.querySelectorAll<HTMLElement>('[data-pdf-text-line]').forEach((element) => {
      const natural = element.scrollWidth
      if (natural <= 0) return
      const ratio = element.clientWidth / natural
      element.style.transform = Math.abs(ratio - 1) < 0.005 ? '' : `scaleX(${ratio})`
    })
  }, [displayWidth, rotation, textLayerVersion, pages.length])

  const previousDisplayWidthRef = useRef(0)
  useLayoutEffect(() => {
    const element = scrollRef.current
    const previous = previousDisplayWidthRef.current
    previousDisplayWidthRef.current = displayWidth
    if (!element || previous <= 0 || previous === displayWidth || pages.length === 0) return
    const ratio = displayWidth / previous
    const centerY = element.scrollTop + element.clientHeight / 2
    element.scrollTop = centerY * ratio - element.clientHeight / 2
    const centerX = element.scrollLeft + element.clientWidth / 2
    element.scrollLeft = centerX * ratio - element.clientWidth / 2
  }, [displayWidth, pages.length])

  const selectedText = selectedAnnotId
    ? annotations.find((record): record is PdfTextAnnotationRecord => (
        record.id === selectedAnnotId && record.type === 'text'
      ))
    : undefined

  return (
    <div ref={rootRef} data-manages-document-zoom className="flex h-full min-h-0 flex-col">
      <PdfToolbar
        currentPage={currentPage}
        totalPages={pages.length}
        percent={displayPercent}
        fitMode={fitMode}
        layout={layout}
        editMode={editMode}
        editEnabled={canAnnotate && !loading && !saving}
        currentTool={currentTool}
        fontSize={editFontSize}
        fontWeight={editFontBold ? 700 : 400}
        fontItalic={editFontItalic}
        fontUnderline={editFontUnderline}
        fontColor={editFontColor}
        fontFamily={editFontFamily}
        fontFaces={eligibleFontFaces}
        canUndoEdit={canUndoEdit}
        canRedoEdit={canRedoEdit}
        canDeleteSelection={Boolean(selectedAnnotId || selectedPageImage)}
        onPrevPage={() => goToPage(currentPageRef.current - 1)}
        onNextPage={() => goToPage(currentPageRef.current + 1)}
        onGoToPage={goToPage}
        onZoomIn={zoomInPdf}
        onZoomOut={zoomOutPdf}
        onZoomReset={zoomResetPdf}
        onFitPage={() => toggleFit('page')}
        onFitWidth={() => toggleFit('width')}
        onRotateLeft={() => setRotation((value) => ((value + 270) % 360) as PdfRotation)}
        onRotateRight={() => setRotation((value) => ((value + 90) % 360) as PdfRotation)}
        onLayoutSingle={() => setLayoutMode('single')}
        onLayoutTwo={() => setLayoutMode('two')}
        onToggleEditMode={() => {
          if (!canAnnotate) {
            window.alert(pdfMessage(language, 'readOnly'))
            return
          }
          setEditMode((value) => !value)
          setCurrentTool(null)
          setSelectedAnnotationId(null)
        }}
        onSetTool={(tool) => {
          discardFreshAnnotations()
          blurActiveTextEditor()
          setCurrentTool(tool)
        }}
        onSetFontFamily={(family) => {
          setEditFontFamily(family)
          if (selectedText) {
            const face = selectFontFace(family, editFontBold, editFontItalic)
            updateSelectedText({ font: fontDescriptor(face) })
          }
        }}
        onSetFontSize={(fontSize) => {
          setEditFontSize(fontSize)
          updateSelectedText({ fontSize })
        }}
        onToggleBold={toggleBold}
        onToggleItalic={toggleItalic}
        onToggleUnderline={toggleUnderline}
        onSetFontColor={(color) => {
          setEditFontColor(color)
          updateSelectedText((record) => ({
            ...record,
            color,
            lineSpans: record.lineSpans?.map((spans) => spans.map((span) => ({ ...span, color }))),
          }))
        }}
        onInsertImage={() => fileInputRef.current?.click()}
        onDeleteSelection={removeSelectedAnnotation}
        onUndoEdit={undoEdit}
        onRedoEdit={redoEdit}
        onRegisterFocusPageInput={(focus) => { focusPageInputRef.current = focus }}
      />

      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0]
          if (file) void handleImageFile(file)
          event.target.value = ''
        }}
      />

      {workerWarning && (
        <p role="status" className="shrink-0 border-b px-3 py-1.5 text-xs">
          {pdfMessage(language, 'workerEditsKept')}
        </p>
      )}
      {(hasSignatures || (!loading && pages.length > 0 && !canAnnotate)) && (
        <div className="shrink-0 border-b border-amber-300/70 bg-amber-50 px-3 py-1.5 text-xs text-amber-950 dark:border-amber-700/60 dark:bg-amber-950/35 dark:text-amber-100">
          {hasSignatures ? pdfMessage(language, 'signed') : pdfMessage(language, 'readOnly')}
        </div>
      )}

      <div
        ref={scrollRef}
        className="relative min-h-0 flex-1 overflow-auto bg-muted/30 p-4 [scrollbar-gutter:stable]"
      >
        {error ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-destructive">
            <p className="font-medium">{t('pdfViewer.cannotLoadPdf')}</p>
            <p className="max-w-xl text-xs opacity-80">{error}</p>
          </div>
        ) : loading ? (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
            <WaitingText text={t('pdfViewer.loadingPdf')} />
          </div>
        ) : (
          <div
            className={cn(
              'mx-auto gap-4',
              layout === 'two' ? 'grid grid-cols-2 items-start' : 'flex flex-col',
            )}
            style={{ width: layout === 'two' ? displayWidth * 2 + PAGE_GAP : displayWidth }}
          >
            {pages.map((page, pageIndex) => {
              const view = pdfViewSize(page, rotation)
              const pageHeight = Math.max(64, Math.round(displayWidth * view.height / view.width))
              const canonicalWidth = rotation === 90 || rotation === 270 ? pageHeight : displayWidth
              const canonicalHeight = rotation === 90 || rotation === 270 ? displayWidth : pageHeight
              // 缓存按当前 rotation 命中；旋转瞬间若新位图未就绪，直接复用
              // 已缓存的同页旧图（配合 CSS rotate 立即显示），避免卡顿。
              const rendered = renderedPagesRef.current.get(pageIndex)
              const textLayer = textLayersRef.current.get(pageIndex)
              const pageAnnotations = annotations.filter((record) => record.pageIndex === pageIndex)
              // F10: virtualize the transparent text layer's line nodes — a
              // dense page can carry up to MAX_TEXT_LINES_PER_PAGE records.
              // Entries are positioned in the canonical (unrotated) layer; for
              // 90/270 the canonical x-axis maps to the screen's vertical
              // axis, and 180 flips the y-axis, so visibility is computed in
              // the rotated coordinate space instead of skipping virtualization.
              const textBand = pageBands[pageIndex]
              const textEntryVisible = (entry: {
                x: number
                y: number
                width: number
                height: number
              }): boolean => {
                if (!textBand) return true
                // Vertical extent of the entry as fractions of the page box.
                let topFraction: number
                let bottomFraction: number
                if (rotation === 90) {
                  topFraction = entry.x
                  bottomFraction = entry.x + entry.width
                } else if (rotation === 270) {
                  topFraction = 1 - (entry.x + entry.width)
                  bottomFraction = 1 - entry.x
                } else if (rotation === 180) {
                  topFraction = 1 - (entry.y + entry.height)
                  bottomFraction = 1 - entry.y
                } else {
                  topFraction = entry.y
                  bottomFraction = entry.y + entry.height
                }
                const entryTop = textBand.top + topFraction * textBand.height
                const entryBottom = textBand.top + bottomFraction * textBand.height
                return entryBottom >= textViewport.top - TEXT_LAYER_BUFFER
                  && entryTop <= textViewport.bottom + TEXT_LAYER_BUFFER
              }
              return (
                <div
                  key={`${filePath}-${pageIndex}`}
                  data-page-num={pageIndex + 1}
                  className="relative w-full overflow-hidden bg-white shadow-md"
                  style={{ height: pageHeight }}
                >
                  {rendered ? (
                    <img
                      src={rendered.url}
                      alt={t('pdfViewer.pageNumber', { number: pageIndex + 1 })}
                      className="h-full w-full select-none object-fill"
                      decoding="async"
                      draggable={false}
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-xs text-muted-foreground">
                      <WaitingText text={t('pdfViewer.renderingPage', { number: pageIndex + 1 })} />
                    </div>
                  )}

                  <div
                    className="absolute inset-0"
                    data-edit-page={pageIndex}
                    style={{
                      cursor: editMode && currentTool === 'text' ? 'text' : 'default',
                      pointerEvents: editMode ? 'auto' : 'none',
                    }}
                    onPointerDown={(event) => {
                      if (!editMode || (event.target as HTMLElement).closest('[data-annot-id], [data-pdf-page-image]')) return
                      if (currentTool !== 'text') {
                        // 切回选择态：丢弃暂存的空文本框（原生失焦会先提交正在编辑的框）
                        discardFreshAnnotations()
                        setSelectedAnnotationId(null)
                        selectPageImage(null)
                        return
                      }
                      // preventDefault 会阻止原生失焦：新建前先结束正在编辑的文本框
                      blurActiveTextEditor()
                      event.preventDefault()
                      const rect = event.currentTarget.getBoundingClientRect()
                      addTextAnnotation(
                        pageIndex,
                        (event.clientX - rect.left) / rect.width,
                        (event.clientY - rect.top) / rect.height,
                        rect.width,
                        rect.height,
                      )
                    }}
                  >
                    <div
                      className="absolute left-0 top-0"
                      style={canonicalLayerStyle(rotation, displayWidth, pageHeight)}
                    >
                      {/* 透明可选文字层：浏览模式可鼠标划选 PDF 原文 */}
                      {textLayer && (
                        <div
                          className="absolute inset-0"
                          data-testid={`pdf-text-layer-${pageIndex}`}
                          style={{
                            pointerEvents: editMode ? 'none' : 'auto',
                            cursor: editMode ? 'default' : 'text',
                          }}
                        >
                          {textLayer.lines
                            .map((line, lineIndex) => ({ line, lineIndex }))
                            .filter(({ line }) => textEntryVisible(line))
                            .map(({ line, lineIndex }) => (
                            <div
                              key={lineIndex}
                              data-pdf-text-line
                              className="absolute select-text whitespace-pre text-transparent [&::selection]:bg-blue-600/25"
                              style={{
                                left: `${line.x * 100}%`,
                                top: `${line.y * 100}%`,
                                width: `${line.width * 100}%`,
                                height: `${line.height * 100}%`,
                                fontSize: `${line.height * canonicalHeight}px`,
                                lineHeight: 1,
                                transformOrigin: 'left center',
                              }}
                            >
                              {line.text}
                            </div>
                          ))}
                        </div>
                      )}
                      {/* 编辑模式：可点击选中并删除 PDF 原有内嵌图片（层级低于正文，不遮挡图上文字） */}
                      {editMode && textLayer && textLayer.images?.length > 0 && (
                        <div
                          className="absolute inset-0"
                          data-testid={`pdf-page-images-layer-${pageIndex}`}
                          style={{ pointerEvents: 'none' }}
                        >
                          {textLayer.images.map((imgRect, imgIndex) => {
                            const isSelectedImg = selectedPageImage?.pageIndex === pageIndex
                              && selectedPageImage?.index === imgIndex
                            return (
                              <div
                                key={`img-${imgIndex}`}
                                data-pdf-page-image={`${pageIndex}-${imgIndex}`}
                                role="button"
                                tabIndex={0}
                                aria-label={t('notepad.delete')}
                                className={cn(
                                  'absolute rounded-[2px] border border-transparent transition-colors hover:border-[#0f6cbd]/60 hover:bg-[#0f6cbd]/5',
                                  isSelectedImg && 'border-[#0f6cbd] ring-2 ring-[#0f6cbd] ring-offset-1 dark:border-[#60a5fa] dark:ring-[#60a5fa]',
                                )}
                                style={{
                                  left: `${imgRect.x * 100}%`,
                                  top: `${imgRect.y * 100}%`,
                                  width: `${imgRect.width * 100}%`,
                                  height: `${imgRect.height * 100}%`,
                                  pointerEvents: 'auto',
                                  cursor: 'pointer',
                                }}
                                onPointerDown={(event) => {
                                  event.preventDefault()
                                  event.stopPropagation()
                                  blurActiveTextEditor()
                                  discardFreshAnnotations()
                                  selectPageImage({ pageIndex, index: imgIndex, rect: imgRect })
                                }}
                              >
                                {isSelectedImg && (
                                  <button
                                    type="button"
                                    data-testid="pdf-page-image-delete-btn"
                                    title={t('notepad.delete')}
                                    className="absolute -right-2 -top-2 z-20 flex h-6 w-6 items-center justify-center rounded-full bg-destructive text-destructive-foreground shadow hover:bg-destructive/90"
                                    onPointerDown={(event) => {
                                      event.preventDefault()
                                      event.stopPropagation()
                                    }}
                                    onClick={(event) => {
                                      event.preventDefault()
                                      event.stopPropagation()
                                      removeSelectedAnnotation()
                                    }}
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                      {/* 编辑模式：每个正文段落只有一个编辑入口，可跨行修改。 */}
                      {editMode && textLayer && (
                        <div
                          className="absolute inset-0"
                          data-testid={`pdf-body-edit-layer-${pageIndex}`}
                          style={{ pointerEvents: 'none' }}
                        >
                          {textLayer.paragraphs
                            .map((paragraph, paragraphIndex) => ({ paragraph, paragraphIndex }))
                            .filter(({ paragraph }) => textEntryVisible(paragraph))
                            .map(({ paragraph, paragraphIndex }) => (
                            <button
                              type="button"
                              key={`body-${paragraphIndex}`}
                              data-pdf-body-paragraph
                              title={t('pdfViewer.bodyEditHint')}
                              className="absolute whitespace-nowrap rounded-[2px] border border-transparent text-transparent outline-none transition-colors hover:border-[#0f6cbd]/60 hover:bg-[#0f6cbd]/10 focus:border-[#0f6cbd]/60 focus:bg-[#0f6cbd]/10 dark:hover:border-[#60a5fa]/70"
                              style={{
                                left: `${paragraph.x * 100}%`,
                                top: `${paragraph.y * 100}%`,
                                width: `${paragraph.width * 100}%`,
                                height: `${paragraph.height * 100}%`,
                                pointerEvents: 'auto',
                                cursor: 'text',
                                padding: 0,
                              }}
                              onPointerDown={(event) => {
                                event.preventDefault()
                                event.stopPropagation()
                              }}
                              onClick={(event) => {
                                event.preventDefault()
                                event.stopPropagation()
                                startBodyParagraphEdit(pageIndex, paragraph, event.clientX, event.clientY)
                              }}
                            />
                          ))}
                        </div>
                      )}
                      {pageAnnotations.map((annotation) => {
                        const selected = selectedAnnotId === annotation.id
                        const previewUrl = annotation.type === 'image'
                          ? previewUrlsRef.current.get(annotation.id)
                          : undefined
                        const fontScale = canonicalWidth / page.width
                        const bodyDraft = bodyDraftsRef.current.get(annotation.id)
                        const isBodyDraft = Boolean(bodyDraft)
                        const richSpans = annotation.type === 'text' && hasHeterogeneousSpans(annotation)
                        return (
                          <div
                            key={annotation.id}
                            data-annot-id={annotation.id}
                            data-pdf-body-draft={isBodyDraft ? 'true' : undefined}
                            className={cn(
                              'absolute',
                              isBodyDraft ? 'z-10 cursor-text' : 'cursor-move',
                              selected && 'ring-2 ring-[#0f6cbd] ring-offset-1 dark:ring-[#60a5fa]',
                            )}
                            style={{
                              left: `${annotation.rect.x * 100}%`,
                              top: `${annotation.rect.y * 100}%`,
                              width: `${annotation.rect.width * 100}%`,
                              height: `${annotation.rect.height * 100}%`,
                              // 浏览模式让指针穿透到文字层，编辑模式才能拖动/缩放注释
                              pointerEvents: editMode ? 'auto' : 'none',
                            }}
                            onPointerDown={(event) => startAnnotationDrag(event, annotation)}
                            onDoubleClick={() => {
                              if (editMode && annotation.type === 'text') {
                                enterTextAnnotationEdit(annotation.id, true)
                              }
                            }}
                          >
                            {annotation.type === 'text' ? (
                              <div
                                className="h-full w-full overflow-hidden"
                                style={isBodyDraft ? { backgroundColor: bodyDraft?.backgroundColor ?? '#ffffff' } : undefined}
                                data-pdf-text-viewport
                              >
                                <div
                                  key={richSpans ? 'rich' : 'plain'}
                                  className={cn(
                                    'pdf-annot-text h-full w-full outline-none',
                                    '[&_div]:indent-0 [&_p]:indent-0',
                                    annotation.baseline === undefined || annotation.paragraph
                                      ? 'whitespace-pre-wrap break-words' : 'whitespace-pre',
                                  )}
                                  dir="auto"
                                  suppressContentEditableWarning
                                  style={{
                                    width: annotation.paragraph
                                      ? `calc(100% + ${PDF_TEXT_WRAP_TOLERANCE * fontScale}px)`
                                      : undefined,
                                    color: annotation.color,
                                    fontFamily: pdfTextFontFamily(annotation),
                                    fontSize: `${annotation.fontSize * fontScale}px`,
                                    fontStyle: annotation.font.style === 'normal' ? 'normal' : 'italic',
                                    fontWeight: annotation.font.weight,
                                    letterSpacing: annotation.letterSpacingPt
                                      ? `${annotation.letterSpacingPt * fontScale}px`
                                      : undefined,
                                    lineHeight: annotation.lineHeight ? `${annotation.lineHeight * fontScale}px` : 1.2,
                                    textIndent: `${(annotation.firstLineIndent ?? 0) * fontScale}px`,
                                    transform: `translateY(${pdfTextBaselineShift(annotation, fontScale)}px)`,
                                    textDecoration: annotation.underline ? 'underline' : 'none',
                                    userSelect: editMode ? 'text' : 'none',
                                  }}
                                  onInput={(event) => {
                                    // 用户一旦改过内容就不再算“新建未输入”，失焦时按实际内容提交/删除
                                    if (event.currentTarget.innerText !== annotation.text) {
                                      freshTextAnnotationsRef.current.delete(annotation.id)
                                    }
                                  }}
                                  onKeyDown={(event) => {
                                    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
                                      && event.key.toLowerCase() === 's') {
                                      event.preventDefault()
                                      event.stopPropagation()
                                      // 全局快捷键会忽略可编辑元素；在这里提交正在编辑的整段并保存。
                                      void saveDocument().catch(() => {})
                                      return
                                    }
                                    if (event.key === 'Enter' && !event.shiftKey) {
                                      // 回车 = 在光标处新建一行，不提交、不清空已有内容。
                                      event.preventDefault()
                                      document.execCommand('insertLineBreak')
                                      return
                                    }
                                    if (event.key === 'Escape') {
                                      event.preventDefault()
                                      // Esc = 明确取消：草稿丢弃，空框立即删除，不等失焦目标判断
                                      event.currentTarget.dataset.cancelEdit = '1'
                                      event.currentTarget.blur()
                                    }
                                  }}
                                  onBlur={(event) => {
                                    const cancel = event.currentTarget.dataset.cancelEdit === '1'
                                    delete event.currentTarget.dataset.cancelEdit
                                    finishTextAnnotationEdit(
                                      annotation,
                                      event.currentTarget,
                                      event.relatedTarget,
                                      cancel,
                                    )
                                  }}
                                  {...(richSpans
                                    ? {
                                        dangerouslySetInnerHTML: {
                                          __html: renderLineSpansHtml(
                                            annotation,
                                            fontScale,
                                            measureSpaceWidthPt(annotation),
                                          ),
                                        },
                                      }
                                    : { children: annotation.text })}
                                />
                              </div>
                            ) : previewUrl ? (
                              <img src={previewUrl} alt="" className="h-full w-full object-fill" draggable={false} />
                            ) : (
                              <div className="h-full w-full bg-muted/40" />
                            )}

                            {selected && !isBodyDraft && (
                              <>
                                {(['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const).map((corner) => (
                                  <div
                                    key={corner}
                                    className="pdf-annot-resize-handle absolute z-10 h-2 w-2 rounded-sm border border-white bg-[#0f6cbd] shadow dark:bg-[#60a5fa]"
                                    data-corner={corner}
                                    style={RESIZE_HANDLE_STYLES[corner]}
                                  />
                                ))}
                              </>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
