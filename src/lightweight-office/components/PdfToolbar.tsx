import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  Bold,
  ChevronDown,
  ChevronUp,
  Columns2,
  Download,
  Fullscreen,
  Highlighter,
  ImageIcon,
  Italic,
  ListTree,
  MessageSquareText,
  MoveHorizontal,
  PanelLeft,
  Pencil,
  RectangleVertical,
  RefreshCw,
  RotateCcw,
  RotateCw,
  SaveAll,
  Search,
  StickyNote,
  Strikethrough,
  Trash2,
  Type,
  Underline,
  Undo2,
  Redo2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import {
  computePopoverPosition,
  isTriggerVisibleInViewport,
  type PopoverPosition,
} from '@/hooks/use-popover'
import { isImeComposing } from '@/lib/ime'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/i18n/runtime'
import type { SystemFontFace } from '../utils/system-fonts'
import { formatPdfFontSizeLabel } from '../pdf/pdf-text-normalize'
import { ListboxTriggerButton } from './ListboxTriggerButton'

export type PdfFitMode = 'custom' | 'page' | 'width'
export type PdfPageLayout = 'single' | 'two'
export type PdfEditTool = 'select' | 'text' | 'image' | 'highlight' | 'underline' | 'strikeout' | 'note' | null
export type PdfSidebarTab = 'thumbnails' | 'outline'

export const PDF_MARKUP_COLORS = [
  '#ffe066',
  '#8ce99a',
  '#74c0fc',
  '#ffa8a8',
  '#e599f7',
  '#ffc078',
] as const

interface PdfToolbarProps {
  currentPage: number
  totalPages: number
  /** 当前缩放百分比（整数） */
  percent: number
  fitMode: PdfFitMode
  layout: PdfPageLayout
  editMode: boolean
  editEnabled: boolean
  canAnnotate?: boolean
  canEdit?: boolean
  currentTool: PdfEditTool
  fontSize: number
  fontWeight: number
  fontItalic: boolean
  fontUnderline: boolean
  fontColor: string
  fontFamily: string
  fontFaces: SystemFontFace[]
  canUndoEdit: boolean
  canRedoEdit: boolean
  canDeleteSelection?: boolean
  canReplaceImage?: boolean
  organizerOpen?: boolean
  sidebarTab?: PdfSidebarTab
  annotationsOpen?: boolean
  annotationCount?: number
  markupColor?: string
  canSaveAs?: boolean
  canExport?: boolean
  onPrevPage: () => void
  onNextPage: () => void
  onGoToPage: (page: number) => void
  onZoomIn: () => void
  onZoomOut: () => void
  onZoomReset: () => void
  onFitPage: () => void
  onFitWidth: () => void
  onRotateLeft: () => void
  onRotateRight: () => void
  onLayoutSingle: () => void
  onLayoutTwo: () => void
  onToggleOrganizer?: () => void
  onToggleOutline?: () => void
  onToggleAnnotations?: () => void
  onToggleEditMode: () => void
  onSetTool: (tool: PdfEditTool) => void
  onSetMarkupColor?: (color: string) => void
  onSetFontFamily: (family: string) => void
  onSetFontSize: (size: number) => void
  onToggleBold: () => void
  onToggleItalic: () => void
  onToggleUnderline: () => void
  onSetFontColor: (color: string) => void
  onInsertImage: () => void
  onReplaceImage?: () => void
  onDeleteSelection?: () => void
  onUndoEdit: () => void
  onRedoEdit: () => void
  findOpen?: boolean
  onToggleFind?: () => void
  onSaveAs?: () => void
  onExportPdf?: () => void
  onExportPng?: () => void
  /** 注册「聚焦页码输入框」回调（Ctrl+G） */
  onRegisterFocusPageInput?: (focus: (() => void) | null) => void
  /** 页码输入框获焦前记录先前焦点 */
  onPageInputFocus?: (previousFocus: HTMLElement | null) => void
  /** 页码输入框按 Escape 取消后恢复焦点 */
  onCancelPageInput?: () => void
  /** 页码输入框按 Enter 提交后恢复焦点 */
  onCommitPageInput?: () => void
}

/**
 * Office 风格增强提示：功能名称 +（快捷键）+ 功能说明。
 */
function RichTooltip({
  name,
  shortcut,
  description,
  children,
}: {
  name: string
  shortcut?: string
  description: string
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-[320px]">
        <p className="text-[13px] font-semibold leading-tight">
          {name}
          {shortcut && (
            <span className="ml-1.5 font-normal opacity-60">({shortcut})</span>
          )}
        </p>
        <p className="mt-1 text-[12px] leading-snug opacity-75">{description}</p>
      </TooltipContent>
    </Tooltip>
  )
}

function ToolButton({
  name,
  shortcut,
  description,
  pressed,
  disabled,
  testId,
  onClick,
  children,
}: {
  name: string
  shortcut?: string
  description: string
  pressed?: boolean
  disabled?: boolean
  testId: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <RichTooltip name={name} shortcut={shortcut} description={description}>
      {/* 禁用态用 aria-disabled 而非原生 disabled：Office 风格下
          禁用按钮仍显示悬停提示、保留在 Tab 顺序中 */}
      <button
        type="button"
        className={cn(
          'flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] text-foreground/80 outline-none',
          'hover:bg-black/[0.07] focus-visible:ring-2 focus-visible:ring-[#4f93e7] dark:hover:bg-white/[0.08]',
          pressed && 'bg-black/[0.09] text-foreground dark:bg-white/[0.12]',
          disabled && 'cursor-default opacity-40 hover:bg-transparent dark:hover:bg-transparent',
        )}
        aria-label={shortcut ? `${name} (${shortcut})` : name}
        aria-pressed={pressed}
        aria-disabled={disabled || undefined}
        data-testid={testId}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (!disabled) onClick()
        }}
      >
        {children}
      </button>
    </RichTooltip>
  )
}

function Divider() {
  return <div aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-black/10 dark:bg-white/10" />
}

const ICON = 'h-4 w-4'

const PDF_COLORS = [
  '#000000', '#434343', '#666666', '#999999', '#b7b7b7', '#cccccc', '#d9d9d9', '#efefef',
  '#c00000', '#ff0000', '#ffc000', '#ffff00', '#92d050', '#00b050', '#00b0f0', '#0070c0',
  '#002060', '#7030a0',
]

const POPUP_GAP = 4
const VIEWPORT_PADDING = 8
const FONT_SIZE_OPTIONS = [8, 9, 10, 11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72] as const
const FONT_FAMILY_COLLATOR = new Intl.Collator('zh-CN')
const EMPTY_FONT_FAMILIES: string[] = []

export function useFixedToolbarPopup(width: number) {
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<PopoverPosition | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)

  const close = useCallback((restoreFocus = false) => {
    setOpen(false)
    setPosition(null)
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus())
  }, [])

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current
    const popup = popupRef.current
    if (!trigger || !popup) return

    const triggerRect = trigger.getBoundingClientRect()
    if (!isTriggerVisibleInViewport(triggerRect, window.innerWidth, window.innerHeight)) {
      close()
      return
    }
    const popupHeight = Math.max(popup.getBoundingClientRect().height, popup.scrollHeight)
    const next = computePopoverPosition({
      triggerRect,
      popoverHeight: popupHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      minWidth: width,
      matchTriggerWidth: false,
      gap: POPUP_GAP,
      padding: VIEWPORT_PADDING,
    })
    setPosition((prev) => (
      prev
      && prev.left === next.left
      && prev.top === next.top
      && prev.width === next.width
      && prev.maxHeight === next.maxHeight
        ? prev
        : next
    ))
  }, [close, width])

  const toggle = useCallback(() => {
    setPosition(null)
    setOpen((value) => !value)
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
    const focusOption = () => {
      const popup = popupRef.current
      if (!popup) return
      const selected = popup.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
        ?? popup.querySelector<HTMLElement>('[role="option"]')
      selected?.focus()
    }
    focusOption()
    const frame = requestAnimationFrame(() => {
      updatePosition()
      if (popupRef.current && !popupRef.current.contains(document.activeElement)) {
        focusOption()
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) return
    const isInside = (target: EventTarget | null) => target instanceof Node
      && (popupRef.current?.contains(target) || triggerRef.current?.contains(target))
    const handlePointerDown = (event: PointerEvent) => {
      if (!isInside(event.target)) close()
    }
    const handleFocusIn = (event: FocusEvent) => {
      if (!isInside(event.target)) close()
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close(true)
    }

    let repositionFrame: number | null = null
    const scheduleUpdatePosition = () => {
      if (repositionFrame !== null) return
      repositionFrame = requestAnimationFrame(() => {
        repositionFrame = null
        updatePosition()
      })
    }
    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && popupRef.current?.contains(event.target)) return
      scheduleUpdatePosition()
    }

    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('focusin', handleFocusIn, true)
    document.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('resize', scheduleUpdatePosition, { passive: true })
    window.addEventListener('scroll', handleScroll, { capture: true, passive: true })
    return () => {
      if (repositionFrame !== null) {
        cancelAnimationFrame(repositionFrame)
        repositionFrame = null
      }
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('focusin', handleFocusIn, true)
      document.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('resize', scheduleUpdatePosition)
      window.removeEventListener('scroll', handleScroll, true)
    }
  }, [close, open, updatePosition])

  return { close, open, popupRef, position, toggle, triggerRef }
}

export const PdfToolbar = memo(function PdfToolbar({
  currentPage,
  totalPages,
  percent,
  fitMode,
  layout,
  editMode,
  editEnabled,
  canAnnotate = true,
  canEdit = true,
  currentTool,
  fontSize,
  fontWeight,
  fontItalic,
  fontUnderline,
  fontColor,
  fontFamily,
  fontFaces,
  canUndoEdit,
  canRedoEdit,
  canDeleteSelection,
  canReplaceImage,
  organizerOpen,
  sidebarTab = 'thumbnails',
  annotationsOpen,
  annotationCount = 0,
  markupColor = PDF_MARKUP_COLORS[0],
  canSaveAs,
  canExport = true,
  onPrevPage,
  onNextPage,
  onGoToPage,
  onZoomIn,
  onZoomOut,
  onZoomReset,
  onFitPage,
  onFitWidth,
  onRotateLeft,
  onRotateRight,
  onLayoutSingle,
  onLayoutTwo,
  onToggleOrganizer,
  onToggleOutline,
  onToggleAnnotations,
  onToggleEditMode,
  onSetTool,
  onSetMarkupColor,
  onSetFontFamily,
  onSetFontSize,
  onToggleBold,
  onToggleItalic,
  onToggleUnderline,
  onSetFontColor,
  onInsertImage,
  onReplaceImage,
  onDeleteSelection,
  onUndoEdit,
  onRedoEdit,
  findOpen,
  onToggleFind,
  onSaveAs,
  onExportPdf,
  onExportPng,
  onRegisterFocusPageInput,
  onPageInputFocus,
  onCancelPageInput,
  onCommitPageInput,
}: PdfToolbarProps) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)
  const [pageInput, setPageInput] = useState(String(currentPage))
  const {
    close: closeFontDropdown,
    open: fontDropdownOpen,
    popupRef: fontListRef,
    position: fontPopupPosition,
    toggle: toggleFontDropdown,
    triggerRef: fontTriggerRef,
  } = useFixedToolbarPopup(192)
  const {
    close: closeFontSizeDropdown,
    open: fontSizeDropdownOpen,
    popupRef: fontSizeListRef,
    position: fontSizePopupPosition,
    toggle: toggleFontSizeDropdown,
    triggerRef: fontSizeTriggerRef,
  } = useFixedToolbarPopup(56)
  const {
    close: closeColorDropdown,
    open: colorDropdownOpen,
    popupRef: colorListRef,
    position: colorPopupPosition,
    toggle: toggleColorDropdown,
    triggerRef: colorTriggerRef,
  } = useFixedToolbarPopup(236)
  const {
    close: closeExportDropdown,
    open: exportDropdownOpen,
    popupRef: exportListRef,
    position: exportPopupPosition,
    toggle: toggleExportDropdown,
    triggerRef: exportTriggerRef,
  } = useFixedToolbarPopup(168)
  const {
    close: closeMarkupColorDropdown,
    open: markupColorDropdownOpen,
    popupRef: markupColorListRef,
    position: markupColorPopupPosition,
    toggle: toggleMarkupColorDropdown,
    triggerRef: markupColorTriggerRef,
  } = useFixedToolbarPopup(176)

  const handleListboxKeyDown = useCallback((
    container: HTMLElement | null,
    event: ReactKeyboardEvent<HTMLElement>,
    columns = 1,
  ) => {
    if (!container) return
    const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')]
    if (options.length === 0) return
    const currentIndex = options.indexOf(document.activeElement as HTMLElement)
    const active = currentIndex >= 0 ? currentIndex : 0
    let nextIndex: number | null = null
    if (columns > 1) {
      if (event.key === 'ArrowRight') nextIndex = (active + 1) % options.length
      else if (event.key === 'ArrowLeft') nextIndex = (active - 1 + options.length) % options.length
      else if (event.key === 'ArrowDown') nextIndex = Math.min(options.length - 1, active + columns)
      else if (event.key === 'ArrowUp') nextIndex = Math.max(0, active - columns)
      else if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = options.length - 1
    } else {
      if (event.key === 'ArrowDown') nextIndex = (active + 1) % options.length
      else if (event.key === 'ArrowUp') nextIndex = (active - 1 + options.length) % options.length
      else if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = options.length - 1
    }
    if (nextIndex === null) return
    event.preventDefault()
    const target = options[nextIndex]
    target?.focus()
    target?.scrollIntoView({ block: 'nearest' })
  }, [])

  // 输入框未聚焦时跟随当前页
  useEffect(() => {
    if (document.activeElement !== inputRef.current) {
      setPageInput(String(currentPage))
    }
  }, [currentPage])

  useEffect(() => {
    if (!onRegisterFocusPageInput) return
    onRegisterFocusPageInput(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => onRegisterFocusPageInput(null)
  }, [onRegisterFocusPageInput])

  // Leaving edit mode unmounts the edit-only triggers/portals; close any open
  // popup and clear its position so stale listeners / popovers cannot reappear.
  useEffect(() => {
    if (editMode) return
    closeFontDropdown()
    closeFontSizeDropdown()
    closeColorDropdown()
    closeMarkupColorDropdown()
  }, [editMode, closeFontDropdown, closeFontSizeDropdown, closeColorDropdown, closeMarkupColorDropdown])

  useEffect(() => {
    if (canExport && totalPages > 0) return
    closeExportDropdown()
  }, [canExport, closeExportDropdown, totalPages])

  const commitPageInput = (restoreFocus = false) => {
    const n = Number.parseInt(pageInput, 10)
    // Validate and clamp to the valid page range before navigating, so out-of
    // range input does not reach downstream consumers.
    if (!Number.isFinite(n) || totalPages <= 0) {
      setPageInput(String(currentPage))
      inputRef.current?.blur()
      if (restoreFocus) {
        onCommitPageInput?.()
      }
      return
    }
    onGoToPage(Math.min(Math.max(1, n), totalPages))
    inputRef.current?.blur()
    if (restoreFocus) {
      onCommitPageInput?.()
    }
  }

  /** 输入框聚焦时点击翻页按钮：先失焦，否则同步 effect 会跳过更新导致页码陈旧 */
  const blurPageInputThen = (action: () => void) => {
    if (document.activeElement === inputRef.current) inputRef.current?.blur()
    action()
  }

  // 字体列表（去重，按家族名排序）；非编辑态跳过计算
  const fontFamilies = useMemo(() => {
    if (!editMode) return EMPTY_FONT_FAMILIES
    return [...new Map(
      fontFaces.map((f) => [f.familyName.trim().toLowerCase(), f.familyName]),
    ).values()].sort(FONT_FAMILY_COLLATOR.compare)
  }, [editMode, fontFaces])

  return (
    <TooltipProvider delayDuration={450}>
      <div
        className="h-9 shrink-0 border-b border-black/10 bg-background dark:border-white/10"
        role="toolbar"
        aria-label={t('pdfViewer.toolbarLabel')}
        data-testid="pdf-toolbar"
        data-pdf-print-hide="true"
      >
        <div className="h-full overflow-x-auto overflow-y-hidden px-2">
          {/* 按钮轨道单独滚动；弹层通过 Portal 脱离此裁剪区域。 */}
          <div className="mx-auto flex h-full w-max items-center gap-0.5">
          {/* 页面缩略图 / 目录大纲侧边栏 */}
          {onToggleOrganizer && (
            <ToolButton
              name={t('pdfViewer.toolbarOrganizer')}
              description={t('pdfViewer.toolbarOrganizerDesc')}
              pressed={organizerOpen && (!onToggleOutline || sidebarTab === 'thumbnails')}
              disabled={totalPages <= 0}
              testId="pdf-toggle-organizer"
              onClick={onToggleOrganizer}
            >
              <PanelLeft className={ICON} />
            </ToolButton>
          )}
          {onToggleOutline && (
            <ToolButton
              name={t('pdfViewer.toolbarOutline')}
              description={t('pdfViewer.toolbarOutlineDesc')}
              pressed={organizerOpen && sidebarTab === 'outline'}
              disabled={totalPages <= 0}
              testId="pdf-toggle-outline"
              onClick={onToggleOutline}
            >
              <ListTree className={ICON} />
            </ToolButton>
          )}

          {/* 编辑模式开关 */}
          <ToolButton
            name={editMode ? t('pdfViewer.toolbarExitEdit') : t('pdfViewer.toolbarEditMode')}
            description={t('pdfViewer.toolbarEditModeDesc')}
            pressed={editMode}
            disabled={!editEnabled}
            testId="pdf-edit-mode"
            onClick={onToggleEditMode}
          >
            <Pencil className={ICON} />
          </ToolButton>

          {(editMode || canUndoEdit || canRedoEdit) && (
            <>
              <Divider />

              {/* 撤销/重做 */}
              <ToolButton
                name={t('pdfViewer.toolbarUndo')}
                shortcut="Ctrl+Z"
                description={t('pdfViewer.toolbarUndoDesc')}
                disabled={!canUndoEdit}
                testId="pdf-edit-undo"
                onClick={onUndoEdit}
              >
                <Undo2 className={ICON} />
              </ToolButton>
              <ToolButton
                name={t('pdfViewer.toolbarRedo')}
                shortcut="Ctrl+Y"
                description={t('pdfViewer.toolbarRedoDesc')}
                disabled={!canRedoEdit}
                testId="pdf-edit-redo"
                onClick={onRedoEdit}
              >
                <Redo2 className={ICON} />
              </ToolButton>
            </>
          )}

          {editMode && (
            <>
              <Divider />

              {/* 工具：文本 */}
              <ToolButton
                name={t('pdfViewer.toolbarTextTool')}
                description={t('pdfViewer.toolbarTextToolDesc')}
                pressed={currentTool === 'text'}
                disabled={!canAnnotate}
                testId="pdf-tool-text"
                onClick={() => onSetTool(currentTool === 'text' ? null : 'text')}
              >
                <Type className={ICON} />
              </ToolButton>

              {/* 工具：图片 */}
              <ToolButton
                name={t('pdfViewer.toolbarImageTool')}
                description={t('pdfViewer.toolbarImageToolDesc')}
                pressed={currentTool === 'image'}
                disabled={!canAnnotate}
                testId="pdf-tool-image"
                onClick={() => {
                  if (currentTool === 'image') {
                    onSetTool(null)
                  } else {
                    onSetTool('image')
                    onInsertImage()
                  }
                }}
              >
                <ImageIcon className={ICON} />
              </ToolButton>

              <Divider />

              {/* 审阅批注工具：高亮、下划线、删除线、便签 */}
              <ToolButton
                name={t('pdfViewer.toolbarHighlightTool')}
                description={t('pdfViewer.toolbarHighlightToolDesc')}
                pressed={currentTool === 'highlight'}
                disabled={!canAnnotate}
                testId="pdf-tool-highlight"
                onClick={() => onSetTool(currentTool === 'highlight' ? null : 'highlight')}
              >
                <Highlighter className={ICON} />
              </ToolButton>
              <ToolButton
                name={t('pdfViewer.toolbarUnderlineTool')}
                description={t('pdfViewer.toolbarUnderlineToolDesc')}
                pressed={currentTool === 'underline'}
                disabled={!canAnnotate}
                testId="pdf-tool-underline"
                onClick={() => onSetTool(currentTool === 'underline' ? null : 'underline')}
              >
                <Underline className={ICON} />
              </ToolButton>
              <ToolButton
                name={t('pdfViewer.toolbarStrikeoutTool')}
                description={t('pdfViewer.toolbarStrikeoutToolDesc')}
                pressed={currentTool === 'strikeout'}
                disabled={!canAnnotate}
                testId="pdf-tool-strikeout"
                onClick={() => onSetTool(currentTool === 'strikeout' ? null : 'strikeout')}
              >
                <Strikethrough className={ICON} />
              </ToolButton>
              <ToolButton
                name={t('pdfViewer.toolbarNoteTool')}
                description={t('pdfViewer.toolbarNoteToolDesc')}
                pressed={currentTool === 'note'}
                disabled={!canAnnotate}
                testId="pdf-tool-note"
                onClick={() => onSetTool(currentTool === 'note' ? null : 'note')}
              >
                <StickyNote className={ICON} />
              </ToolButton>

              {onSetMarkupColor && canAnnotate && (
                <div className="relative">
                  <RichTooltip
                    name={t('pdfViewer.toolbarMarkupColor')}
                    description={t('pdfViewer.toolbarMarkupColorDesc')}
                  >
                    <ListboxTriggerButton
                      ref={markupColorTriggerRef}
                      className="flex h-7 items-center gap-1 rounded-[4px] px-1.5 text-foreground/80 outline-none hover:bg-black/[0.07] focus-visible:ring-2 focus-visible:ring-[#4f93e7] dark:hover:bg-white/[0.08]"
                      data-testid="pdf-markup-color"
                      label={t('pdfViewer.toolbarMarkupColor')}
                      expanded={markupColorDropdownOpen}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={toggleMarkupColorDropdown}
                      onOpenFromKeyboard={toggleMarkupColorDropdown}
                    >
                      <span
                        className="h-3.5 w-3.5 rounded-full border border-black/20 dark:border-white/30"
                        style={{ backgroundColor: markupColor }}
                        aria-hidden="true"
                      />
                      <ChevronDown className="h-3 w-3 opacity-60" />
                    </ListboxTriggerButton>
                  </RichTooltip>
                  {markupColorDropdownOpen && createPortal(
                    <div
                      ref={markupColorListRef}
                      className="fixed z-[10000] grid grid-cols-6 gap-1.5 rounded-md border border-black/10 bg-background p-2 shadow-lg dark:border-white/10"
                      style={{
                        left: markupColorPopupPosition?.left ?? -9999,
                        top: markupColorPopupPosition?.top ?? -9999,
                        width: markupColorPopupPosition?.width ?? 176,
                        maxHeight: markupColorPopupPosition?.maxHeight,
                        visibility: markupColorPopupPosition ? 'visible' : 'hidden',
                      }}
                      role="listbox"
                      aria-label={t('pdfViewer.toolbarMarkupColor')}
                      data-testid="pdf-markup-color-menu"
                      data-pdf-toolbar-popup="true"
                      onKeyDown={(event) => handleListboxKeyDown(markupColorListRef.current, event, 6)}
                    >
                      {PDF_MARKUP_COLORS.map((color) => (
                        <button
                          key={color}
                          type="button"
                          role="option"
                          aria-selected={markupColor.toLowerCase() === color.toLowerCase()}
                          aria-label={color}
                          className={cn(
                            'h-5 w-5 rounded-full border border-black/15 outline-none transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-[#0f6cbd] dark:border-white/25',
                            markupColor.toLowerCase() === color.toLowerCase() && 'ring-2 ring-[#0f6cbd] ring-offset-1 dark:ring-[#60a5fa]',
                          )}
                          style={{ backgroundColor: color }}
                          onClick={() => {
                            onSetMarkupColor(color)
                            closeMarkupColorDropdown(true)
                          }}
                        />
                      ))}
                    </div>,
                    document.body,
                  )}
                </div>
              )}

              <Divider />

              {/* 字体选择下拉 */}
              <div className="relative">
                <RichTooltip
                  name={t('pdfViewer.toolbarFontFamily')}
                  description={t('pdfViewer.toolbarFontFamilyDesc')}
                >
                  <ListboxTriggerButton
                    ref={fontTriggerRef}
                    className="flex h-7 items-center gap-1 rounded-[4px] border border-black/10 bg-background px-2 text-[12px] text-foreground/80 hover:bg-black/[0.07] dark:border-white/20 dark:hover:bg-white/[0.08]"
                    data-testid="pdf-font-family"
                    label={t('pdfViewer.toolbarFontFamily')}
                    expanded={fontDropdownOpen}
                    onClick={toggleFontDropdown}
                    onOpenFromKeyboard={toggleFontDropdown}
                    style={{ fontFamily, maxWidth: 140 }}
                  >
                    <span className="truncate">{fontFamily}</span>
                    <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
                  </ListboxTriggerButton>
                </RichTooltip>
                {fontDropdownOpen && createPortal(
                  <div
                    ref={fontListRef}
                    className="fixed z-[10000] max-h-64 overflow-y-auto rounded-md border border-black/10 bg-background p-1 shadow-lg dark:border-white/10"
                    style={{
                      left: fontPopupPosition?.left ?? -9999,
                      top: fontPopupPosition?.top ?? -9999,
                      width: fontPopupPosition?.width ?? 192,
                      maxHeight: fontPopupPosition?.maxHeight,
                      visibility: fontPopupPosition ? 'visible' : 'hidden',
                    }}
                    role="listbox"
                    aria-label={t('pdfViewer.toolbarFontFamily')}
                    data-testid="pdf-font-family-menu"
                    data-pdf-toolbar-popup="true"
                    onKeyDown={(event) => handleListboxKeyDown(fontListRef.current, event)}
                  >
                    {fontFamilies.map((family) => (
                      <button
                        key={family}
                        type="button"
                        role="option"
                        aria-selected={fontFamily === family}
                        className={cn(
                          'block w-full truncate rounded px-2 py-1 text-left text-[12px] outline-none focus-visible:ring-1 focus-visible:ring-ring',
                          'hover:bg-black/[0.07] dark:hover:bg-white/[0.08]',
                          fontFamily === family && 'bg-[#0f6cbd]/10 text-[#0f6cbd] dark:bg-[#60a5fa]/15 dark:text-[#60a5fa]',
                        )}
                        style={{ fontFamily: family }}
                        onClick={() => {
                          onSetFontFamily(family)
                          closeFontDropdown(true)
                        }}
                      >
                        {family}
                      </button>
                    ))}
                  </div>,
                  document.body,
                )}
              </div>

              {/* 字号选择下拉 */}
              <div className="relative">
                <RichTooltip
                  name={t('pdfViewer.toolbarFontSize')}
                  description={t('pdfViewer.toolbarFontSizeDesc')}
                >
                  <ListboxTriggerButton
                    ref={fontSizeTriggerRef}
                    className="flex h-7 w-14 shrink-0 items-center justify-between gap-0.5 overflow-hidden rounded-[4px] border border-black/10 bg-background px-1.5 text-[12px] text-foreground/80 hover:bg-black/[0.07] dark:border-white/20 dark:hover:bg-white/[0.08]"
                    data-testid="pdf-font-size"
                    label={t('pdfViewer.toolbarFontSize')}
                    expanded={fontSizeDropdownOpen}
                    onClick={toggleFontSizeDropdown}
                    onOpenFromKeyboard={toggleFontSizeDropdown}
                  >
                    <span className="min-w-0 truncate tabular-nums">{formatPdfFontSizeLabel(fontSize)}</span>
                    <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
                  </ListboxTriggerButton>
                </RichTooltip>
                {fontSizeDropdownOpen && createPortal(
                  <div
                    ref={fontSizeListRef}
                    className="fixed z-[10000] max-h-64 overflow-y-auto rounded-md border border-black/10 bg-background p-1 shadow-lg dark:border-white/10"
                    style={{
                      left: fontSizePopupPosition?.left ?? -9999,
                      top: fontSizePopupPosition?.top ?? -9999,
                      width: fontSizePopupPosition?.width ?? 56,
                      maxHeight: fontSizePopupPosition?.maxHeight,
                      visibility: fontSizePopupPosition ? 'visible' : 'hidden',
                    }}
                    role="listbox"
                    aria-label={t('pdfViewer.toolbarFontSize')}
                    data-testid="pdf-font-size-menu"
                    data-pdf-toolbar-popup="true"
                    onKeyDown={(event) => handleListboxKeyDown(fontSizeListRef.current, event)}
                  >
                    {FONT_SIZE_OPTIONS.map((size) => (
                      <button
                        key={size}
                        type="button"
                        role="option"
                        aria-selected={Math.abs(fontSize - size) < 0.1}
                        className={cn(
                          'block w-full rounded px-2 py-1 text-center text-[12px] tabular-nums outline-none focus-visible:ring-1 focus-visible:ring-ring',
                          'hover:bg-black/[0.07] dark:hover:bg-white/[0.08]',
                          Math.abs(fontSize - size) < 0.1 && 'bg-[#0f6cbd]/10 text-[#0f6cbd] dark:bg-[#60a5fa]/15 dark:text-[#60a5fa]',
                        )}
                        onClick={() => {
                          onSetFontSize(size)
                          closeFontSizeDropdown(true)
                        }}
                      >
                        {size}
                      </button>
                    ))}
                  </div>,
                  document.body,
                )}
              </div>

              <Divider />

              {/* 加粗/斜体/下划线 */}
              <ToolButton
                name={t('pdfViewer.toolbarBold')}
                shortcut="Ctrl+B"
                description={t('pdfViewer.toolbarBoldDesc')}
                pressed={fontWeight >= 700}
                disabled={!canAnnotate && !canEdit}
                testId="pdf-edit-bold"
                onClick={onToggleBold}
              >
                <Bold className={ICON} />
              </ToolButton>
              <ToolButton
                name={t('pdfViewer.toolbarItalic')}
                shortcut="Ctrl+I"
                description={t('pdfViewer.toolbarItalicDesc')}
                pressed={fontItalic}
                disabled={!canAnnotate && !canEdit}
                testId="pdf-edit-italic"
                onClick={onToggleItalic}
              >
                <Italic className={ICON} />
              </ToolButton>
              <ToolButton
                name={t('pdfViewer.toolbarUnderline')}
                shortcut="Ctrl+U"
                description={t('pdfViewer.toolbarUnderlineDesc')}
                pressed={fontUnderline}
                disabled={!canAnnotate && !canEdit}
                testId="pdf-edit-underline"
                onClick={onToggleUnderline}
              >
                <Underline className={ICON} />
              </ToolButton>

              <Divider />

              {/* 字体颜色 */}
              <div className="relative">
                <RichTooltip
                  name={t('pdfViewer.toolbarFontColor')}
                  description={t('pdfViewer.toolbarFontColorDesc')}
                >
                  <ListboxTriggerButton
                    ref={colorTriggerRef}
                    className="relative flex h-7 w-7 items-center justify-center rounded-[4px] hover:bg-black/[0.07] dark:hover:bg-white/[0.08]"
                    data-testid="pdf-font-color"
                    label={t('pdfViewer.toolbarFontColor')}
                    expanded={colorDropdownOpen}
                    onClick={toggleColorDropdown}
                    onOpenFromKeyboard={toggleColorDropdown}
                  >
                    <svg viewBox="0 0 24 24" className={ICON} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                      <path d="M4 20h16" />
                      <path d="M6.3 17 12 4l5.7 13" />
                    </svg>
                    <span
                      className="absolute bottom-0.5 left-1/2 h-1 w-4 -translate-x-1/2 rounded-sm"
                      style={{ backgroundColor: fontColor }}
                      aria-hidden="true"
                    />
                  </ListboxTriggerButton>
                </RichTooltip>
                {colorDropdownOpen && createPortal(
                  <div
                    ref={colorListRef}
                    className="fixed z-[10000] grid grid-cols-9 gap-1 overflow-y-auto rounded-md border border-black/10 bg-background p-2 shadow-lg dark:border-white/10"
                    style={{
                      left: colorPopupPosition?.left ?? -9999,
                      top: colorPopupPosition?.top ?? -9999,
                      width: colorPopupPosition?.width ?? 236,
                      maxHeight: colorPopupPosition?.maxHeight,
                      visibility: colorPopupPosition ? 'visible' : 'hidden',
                    }}
                    role="listbox"
                    aria-label={t('pdfViewer.toolbarFontColor')}
                    data-testid="pdf-font-color-menu"
                    data-pdf-toolbar-popup="true"
                    onKeyDown={(event) => handleListboxKeyDown(colorListRef.current, event, 9)}
                  >
                    {PDF_COLORS.map((color) => (
                      <button
                        key={color}
                        type="button"
                        role="option"
                        aria-selected={fontColor === color}
                        aria-label={color}
                        className={cn(
                          'h-5 w-5 rounded border border-black/10 outline-none transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-[#0f6cbd] dark:border-white/20',
                          fontColor === color && 'ring-2 ring-[#0f6cbd] ring-offset-1 dark:ring-[#60a5fa]',
                        )}
                        style={{ backgroundColor: color }}
                        onClick={() => {
                          onSetFontColor(color)
                          closeColorDropdown(true)
                        }}
                      />
                    ))}
                  </div>,
                  document.body,
                )}
              </div>

              {onReplaceImage && (
                <ToolButton
                  name={t('pdfViewer.toolbarReplaceImage')}
                  description={t('pdfViewer.toolbarReplaceImageDesc')}
                  disabled={!canReplaceImage}
                  testId="pdf-replace-image"
                  onClick={onReplaceImage}
                >
                  <RefreshCw className={ICON} />
                </ToolButton>
              )}

              {onDeleteSelection && (
                <ToolButton
                  name={t('notepad.delete')}
                  shortcut="Delete"
                  description={t('notepad.delete')}
                  disabled={!canDeleteSelection}
                  testId="pdf-edit-delete"
                  onClick={onDeleteSelection}
                >
                  <Trash2 className={ICON} />
                </ToolButton>
              )}

              <Divider />
            </>
          )}

          {/* 页面导航 */}
          <ToolButton
            name={t('pdfViewer.toolbarPrevPage')}
            description={t('pdfViewer.toolbarPrevPageDesc')}
            disabled={currentPage <= 1}
            testId="pdf-prev-page"
            onClick={() => blurPageInputThen(onPrevPage)}
          >
            <ChevronUp className={ICON} />
          </ToolButton>
          <RichTooltip
            name={t('pdfViewer.toolbarPageInput')}
            shortcut="Ctrl+G"
            description={t('pdfViewer.toolbarPageInputDesc')}
          >
            <span className="flex items-center gap-1 px-1 text-[12px] text-foreground/80">
              <input
                ref={inputRef}
                value={pageInput}
                inputMode="numeric"
                className="h-6 w-10 rounded-[4px] border border-black/15 bg-transparent text-center outline-none focus:border-[#4f93e7] focus:ring-1 focus:ring-[#4f93e7] dark:border-white/20"
                aria-label={t('pdfViewer.toolbarPageInput')}
                data-testid="pdf-page-input"
                onChange={(e) => setPageInput(e.target.value.replace(/[^0-9]/g, ''))}
                onFocus={(e) => {
                  onPageInputFocus?.(e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null)
                  e.currentTarget.select()
                }}
                onBlur={() => setPageInput(String(currentPage))}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    commitPageInput(true)
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    setPageInput(String(currentPage))
                    if (onCancelPageInput) {
                      onCancelPageInput()
                    }
                    if (document.activeElement === inputRef.current) {
                      inputRef.current?.blur()
                    }
                  }
                }}
              />
              <span className="whitespace-nowrap tabular-nums" data-testid="pdf-page-total">
                {t('pdfViewer.toolbarPageTotal', { total: totalPages })}
              </span>
            </span>
          </RichTooltip>
          <ToolButton
            name={t('pdfViewer.toolbarNextPage')}
            description={t('pdfViewer.toolbarNextPageDesc')}
            disabled={currentPage >= totalPages}
            testId="pdf-next-page"
            onClick={() => blurPageInputThen(onNextPage)}
          >
            <ChevronDown className={ICON} />
          </ToolButton>

          <Divider />

          {/* 缩放 */}
          <ToolButton
            name={t('pdfViewer.toolbarZoomOut')}
            shortcut="Ctrl+-"
            description={t('pdfViewer.toolbarZoomOutDesc')}
            testId="pdf-zoom-out"
            onClick={onZoomOut}
          >
            <ZoomOut className={ICON} />
          </ToolButton>
          <RichTooltip
            name={t('pdfViewer.toolbarZoomLevel')}
            shortcut="Ctrl+0"
            description={t('pdfViewer.toolbarZoomLevelDesc')}
          >
            <button
              type="button"
              className="h-7 min-w-[3.25rem] shrink-0 rounded-[4px] px-1 text-center text-[12px] tabular-nums text-foreground/80 outline-none hover:bg-black/[0.07] focus-visible:ring-2 focus-visible:ring-[#4f93e7] dark:hover:bg-white/[0.08]"
              aria-label={`${t('pdfViewer.toolbarZoomLevel')} (Ctrl+0)`}
              data-testid="pdf-zoom-reset"
              onMouseDown={(event) => event.preventDefault()}
              onClick={onZoomReset}
            >
              {percent}%
            </button>
          </RichTooltip>
          <ToolButton
            name={t('pdfViewer.toolbarZoomIn')}
            shortcut="Ctrl+="
            description={t('pdfViewer.toolbarZoomInDesc')}
            testId="pdf-zoom-in"
            onClick={onZoomIn}
          >
            <ZoomIn className={ICON} />
          </ToolButton>

          <Divider />

          {/* 适配 */}
          <ToolButton
            name={t('pdfViewer.toolbarFitWidth')}
            shortcut="Ctrl+2"
            description={t('pdfViewer.toolbarFitWidthDesc')}
            pressed={fitMode === 'width'}
            testId="pdf-fit-width"
            onClick={onFitWidth}
          >
            <MoveHorizontal className={ICON} />
          </ToolButton>
          <ToolButton
            name={t('pdfViewer.toolbarFitPage')}
            shortcut="Ctrl+1"
            description={t('pdfViewer.toolbarFitPageDesc')}
            pressed={fitMode === 'page'}
            testId="pdf-fit-page"
            onClick={onFitPage}
          >
            <Fullscreen className={ICON} />
          </ToolButton>

          <Divider />

          {/* 旋转 */}
          <ToolButton
            name={t('pdfViewer.toolbarRotateLeft')}
            shortcut="Ctrl+Alt+Shift+R"
            description={t('pdfViewer.toolbarRotateLeftDesc')}
            testId="pdf-rotate-left"
            onClick={onRotateLeft}
          >
            <RotateCcw className={ICON} />
          </ToolButton>
          <ToolButton
            name={t('pdfViewer.toolbarRotateRight')}
            shortcut="Ctrl+Shift+R"
            description={t('pdfViewer.toolbarRotateRightDesc')}
            testId="pdf-rotate-right"
            onClick={onRotateRight}
          >
            <RotateCw className={ICON} />
          </ToolButton>

          <Divider />

          {/* 页面布局 */}
          <ToolButton
            name={t('pdfViewer.toolbarSinglePage')}
            shortcut="Ctrl+Shift+1"
            description={t('pdfViewer.toolbarSinglePageDesc')}
            pressed={layout === 'single'}
            testId="pdf-layout-single"
            onClick={onLayoutSingle}
          >
            <RectangleVertical className={ICON} />
          </ToolButton>
          <ToolButton
            name={t('pdfViewer.toolbarTwoPages')}
            shortcut="Ctrl+Shift+2"
            description={t('pdfViewer.toolbarTwoPagesDesc')}
            pressed={layout === 'two'}
            testId="pdf-layout-two"
            onClick={onLayoutTwo}
          >
            <Columns2 className={ICON} />
          </ToolButton>

          {onToggleFind && (
            <>
              <Divider />
              <ToolButton
                name={t('pdfViewer.toolbarFind')}
                shortcut="Ctrl+F"
                description={t('pdfViewer.toolbarFindDesc')}
                pressed={findOpen}
                testId="pdf-find-button"
                onClick={onToggleFind}
              >
                <Search className={ICON} />
              </ToolButton>
            </>
          )}

          {onToggleAnnotations && (
            <>
              {!onToggleFind && <Divider />}
              <RichTooltip
                name={t('pdfViewer.toolbarAnnotations')}
                description={t('pdfViewer.toolbarAnnotationsDesc')}
              >
                <button
                  type="button"
                  className={cn(
                    'relative flex h-7 shrink-0 items-center justify-center gap-1 rounded-[4px] px-1.5 text-foreground/80 outline-none',
                    'hover:bg-black/[0.07] focus-visible:ring-2 focus-visible:ring-[#4f93e7] dark:hover:bg-white/[0.08]',
                    annotationsOpen && 'bg-black/[0.09] text-foreground dark:bg-white/[0.12]',
                    totalPages <= 0 && 'cursor-default opacity-40 hover:bg-transparent dark:hover:bg-transparent',
                  )}
                  aria-label={t('pdfViewer.toolbarAnnotations')}
                  aria-pressed={annotationsOpen}
                  aria-disabled={totalPages <= 0 || undefined}
                  data-testid="pdf-toggle-annotations"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (totalPages > 0) onToggleAnnotations()
                  }}
                >
                  <MessageSquareText className={ICON} />
                  {annotationCount > 0 && (
                    <span className="rounded-full bg-black/10 px-1 text-[10px] font-medium tabular-nums leading-4 dark:bg-white/15">
                      {annotationCount}
                    </span>
                  )}
                </button>
              </RichTooltip>
            </>
          )}

          {(onSaveAs || onExportPdf || onExportPng) && (
            <>
              <Divider />
              {onSaveAs && (
                <ToolButton
                  name={t('pdfViewer.toolbarSaveAs')}
                  description={t('pdfViewer.toolbarSaveAsDesc')}
                  disabled={!(canSaveAs ?? canExport) || totalPages <= 0}
                  testId="pdf-save-as"
                  onClick={onSaveAs}
                >
                  <SaveAll className={ICON} />
                </ToolButton>
              )}
              {(onExportPdf || onExportPng) && (
                <div className="relative">
                  <RichTooltip
                    name={t('pdfViewer.toolbarExport')}
                    description={t('pdfViewer.toolbarExportDesc')}
                  >
                    <ListboxTriggerButton
                      ref={exportTriggerRef}
                      className={cn(
                        'flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] text-foreground/80 outline-none',
                        'hover:bg-black/[0.07] focus-visible:ring-2 focus-visible:ring-[#4f93e7] dark:hover:bg-white/[0.08]',
                        exportDropdownOpen && 'bg-black/[0.09] text-foreground dark:bg-white/[0.12]',
                        (!canExport || totalPages <= 0) && 'cursor-default opacity-40 hover:bg-transparent dark:hover:bg-transparent',
                      )}
                      label={t('pdfViewer.toolbarExport')}
                      expanded={exportDropdownOpen}
                      aria-disabled={!canExport || totalPages <= 0 || undefined}
                      data-testid="pdf-export"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        if (canExport && totalPages > 0) toggleExportDropdown()
                      }}
                      onOpenFromKeyboard={() => {
                        if (canExport && totalPages > 0) toggleExportDropdown()
                      }}
                    >
                      <Download className={ICON} />
                    </ListboxTriggerButton>
                  </RichTooltip>
                  {exportDropdownOpen && createPortal(
                    <div
                      ref={exportListRef}
                      className="fixed z-[10000] overflow-y-auto rounded-md border border-black/10 bg-background p-1 shadow-lg dark:border-white/10"
                      style={{
                        left: exportPopupPosition?.left ?? -9999,
                        top: exportPopupPosition?.top ?? -9999,
                        width: exportPopupPosition?.width ?? 168,
                        maxHeight: exportPopupPosition?.maxHeight,
                        visibility: exportPopupPosition ? 'visible' : 'hidden',
                      }}
                      role="listbox"
                      aria-label={t('pdfViewer.toolbarExport')}
                      data-testid="pdf-export-menu"
                      data-pdf-toolbar-popup="true"
                      onKeyDown={(event) => handleListboxKeyDown(exportListRef.current, event)}
                    >
                      {onExportPdf && (
                        <button
                          type="button"
                          role="option"
                          aria-selected={false}
                          data-testid="pdf-export-pdf"
                          className="block w-full truncate rounded px-2 py-1.5 text-left text-[12px] outline-none hover:bg-black/[0.07] focus-visible:ring-1 focus-visible:ring-ring dark:hover:bg-white/[0.08]"
                          onClick={() => {
                            closeExportDropdown(true)
                            onExportPdf()
                          }}
                        >
                          {t('pdfViewer.exportSelectedPdf')}
                        </button>
                      )}
                      {onExportPng && (
                        <button
                          type="button"
                          role="option"
                          aria-selected={false}
                          data-testid="pdf-export-png"
                          className="block w-full truncate rounded px-2 py-1.5 text-left text-[12px] outline-none hover:bg-black/[0.07] focus-visible:ring-1 focus-visible:ring-ring dark:hover:bg-white/[0.08]"
                          onClick={() => {
                            closeExportDropdown(true)
                            onExportPng()
                          }}
                        >
                          {t('pdfViewer.exportSelectedPng')}
                        </button>
                      )}
                    </div>,
                    document.body,
                  )}
                </div>
              )}
            </>
          )}
          </div>
        </div>
      </div>
    </TooltipProvider>
  )
})
