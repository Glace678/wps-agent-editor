import { desktopApi } from '@/platform'
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type PointerEvent as ReactPointerEvent } from 'react'
import { Keyboard } from 'lucide-react'
import { useEditorStore } from '@/stores/editor.store'
import { beginFileOpenRequest, isCurrentFileOpenRequest } from '@/stores/file-session.store'
import {
  useOfficeShortcuts,
  type OfficeActionId,
  type OfficeActionInvocation,
  type ShortcutHandlerMap,
} from '@/lib/office-shortcuts'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslation } from '@/lib/i18n/runtime'
import { documentBridge, type WordEditMenuAction } from './agent/document-bridge'
import { isImageFile } from './utils/file-io'
import { preloadEditorForPath } from './utils/editor-preload'
import { handleBinaryDocSave, type BinaryDocKind } from './utils/binary-doc-save'
import { useModalDialog } from '@/lib/use-modal-dialog'
import { invokeDocumentZoomCommand } from '@/components/layout/modules/DocumentZoom'

const ShortcutSettingsPanel = lazy(() =>
  import('@/components/shortcuts/ShortcutSettingsPanel').then((mod) => ({
    default: mod.ShortcutSettingsPanel,
  })),
)

export function ShortcutSettingsModal({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  // #10: initial focus, Esc to close, Tab focus cycling inside the dialog.
  const sectionRef = useModalDialog<HTMLElement>({ onClose, initialFocus: 'first' })

  return (
    <div
      className="absolute inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-[1px]"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        ref={sectionRef}
        tabIndex={-1}
        className="flex max-h-[calc(100%-2rem)] w-full max-w-[720px] flex-col rounded-2xl border border-black/10 bg-[#f9f9f9] text-[#1f1f1f] shadow-2xl outline-none dark:border-white/10 dark:bg-[#2b2b2b] dark:text-[#f5f5f5]"
        role="dialog"
        aria-modal="true"
        aria-label={t('appShell.shortcutSettings')}
      >
        <header className="flex h-12 items-center justify-between px-5">
          <h2 className="flex items-center gap-2 text-[16px] font-semibold">
            <Keyboard className="h-4 w-4" />
            {t('appShell.shortcutSettings')}
          </h2>
          <button
            type="button"
            className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-black/[0.07] dark:hover:bg-white/[0.08]"
            aria-label={t('appShell.close')}
            onClick={onClose}
          >
            ×
          </button>
        </header>
        <div className="min-h-0 overflow-y-auto px-5 pb-5">
          <Suspense fallback={<div className="h-48 animate-pulse rounded-lg bg-muted/40" />}>
            <ShortcutSettingsPanel onClose={onClose} />
          </Suspense>
        </div>
      </section>
    </div>
  )
}

export { formatBinarySaveError, handleBinaryDocSave, isSaveCancelledError, type BinaryDocKind } from './utils/binary-doc-save'

export type ActiveEditorEditAction =
  | 'undo'
  | 'redo'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'pasteTextOnly'
  | 'selectAll'

export type ActiveEditorCommandAction = ActiveEditorEditAction | 'saveAs'

export interface ActiveEditorCommandHandlers {
  undo?: (invocation?: OfficeActionInvocation) => boolean | void
  redo?: (invocation?: OfficeActionInvocation) => boolean | void
  cut?: (invocation?: OfficeActionInvocation) => boolean | void
  copy?: (invocation?: OfficeActionInvocation) => boolean | void
  paste?: (invocation?: OfficeActionInvocation) => boolean | void | Promise<void>
  pasteTextOnly?: (invocation?: OfficeActionInvocation) => boolean | void | Promise<void>
  selectAll?: (invocation?: OfficeActionInvocation) => boolean | void
  saveAs?: () => Promise<void> | void
  /**
   * True when the active editor renders its document on a non-editable canvas
   * (e.g. Excel, PDF, Presentation) so `selectAll` must not fall back to
   * `document.execCommand('selectAll')` and select app chrome text.
   */
  ownsNonEditableDocument?: boolean
}

type AsyncDocumentAction = () => Promise<void>

interface ActiveEditorCommandEntry {
  token: number
  handlers: ActiveEditorCommandHandlers
}

const activeEditorCommandStack: ActiveEditorCommandEntry[] = []
let activeEditorCommandToken = 0

function findActiveEditorCommand<K extends ActiveEditorCommandAction>(
  action: K,
): ActiveEditorCommandHandlers[K] | null {
  for (let index = activeEditorCommandStack.length - 1; index >= 0; index -= 1) {
    const fn = activeEditorCommandStack[index].handlers[action]
    if (fn) return fn
  }
  return null
}

/**
 * Register typed Edit / Save As command handlers for the active editor.
 * Returns an unregister function that removes only this registration.
 */
export function registerActiveEditorCommands(
  handlers: ActiveEditorCommandHandlers | null,
): () => void {
  if (!handlers) return () => {}
  const token = ++activeEditorCommandToken
  activeEditorCommandStack.push({ token, handlers })
  return () => {
    const index = activeEditorCommandStack.findIndex((entry) => entry.token === token)
    if (index !== -1) activeEditorCommandStack.splice(index, 1)
  }
}

export function hasActiveNonEditableDocumentOwner(): boolean {
  for (let index = activeEditorCommandStack.length - 1; index >= 0; index -= 1) {
    const owns = activeEditorCommandStack[index].handlers.ownsNonEditableDocument
    if (owns !== undefined) return owns
  }
  return false
}

export function executeActiveEditorEditAction(
  action: ActiveEditorEditAction,
  invocation?: OfficeActionInvocation,
): boolean {
  const handler = findActiveEditorCommand(action)
  if (!handler) return false
  const result = handler(invocation)
  if (result === false) return false
  if (result && typeof (result as Promise<void>).then === 'function') {
    void Promise.resolve(result).catch((error) => {
      console.error('[document-shortcuts] Active editor edit action failed:', action, error)
    })
  }
  return true
}

export function executeActiveEditorSaveAs(
  onSaveError?: (error: unknown) => void,
): boolean {
  const handler = findActiveEditorCommand('saveAs')
  if (!handler) return false
  const result = handler()
  if (result && typeof (result as Promise<void>).then === 'function') {
    void Promise.resolve(result).catch((error) => {
      if (onSaveError) onSaveError(error)
      else console.error('Document saveAs failed', error)
    })
  }
  return true
}

/**
 * Register a Save As handler for the active binary document viewer.
 * Returns an unregister function that clears only this registration.
 */
export function registerDocumentSaveAs(handler: AsyncDocumentAction | null): () => void {
  if (!handler) return () => {}
  return registerActiveEditorCommands({ saveAs: handler })
}

const WORD_DELEGATED_ACTIONS: readonly OfficeActionId[] = [
  'saveAs',
  'find',
  'replace',
  'findNext',
  'findPrevious',
  'hyperlink',
  'pasteTextOnly',
  'alignLeft',
  'alignCenter',
  'alignRight',
  'alignJustify',
  'clearFormat',
  'bold',
  'italic',
  'underline',
  'strikethrough',
  'increaseFont',
  'decreaseFont',
  'zoomIn',
  'zoomOut',
  'zoomReset',
]

/**
 * Shared Office-style shortcuts for Word / Excel / PDF shells.
 * Text editor registers its own richer handler map.
 * PDF 借用 word 上下文注册（nav/file 类绑定的 contexts 都是 'all'）；
 * 缩放/适配/旋转等由 PdfViewer 自己的按键监听处理，这里不注册对应 handler，
 * dispatch 会以 no-handler 放行，不拦截事件。
 */
export function useBinaryDocShortcuts(
  kind: BinaryDocKind | null,
  saveRef: MutableRefObject<(() => Promise<void>) | null>,
  tabNav?: {
    nextTab: () => void
    previousTab: () => void
    /** Ctrl+W — close the active shell document tab (not just clear currentFile). */
    closeActiveTab: () => void
  },
  printRef?: MutableRefObject<(() => void) | null>,
  undoRef?: MutableRefObject<(() => boolean) | null>,
  redoRef?: MutableRefObject<(() => boolean) | null>,
  editorHandlersRef?: MutableRefObject<ShortcutHandlerMap | null>,
  saveAsRef?: MutableRefObject<(() => Promise<void>) | null>,
  onSaveError?: (error: unknown) => void,
  selectAllRef?: MutableRefObject<(() => boolean) | null>,
  copyRef?: MutableRefObject<(() => boolean) | null>,
) {
  const { t } = useTranslation()
  const setCurrentFile = useEditorStore((s) => s.setCurrentFile)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const handlers = useMemo<ShortcutHandlerMap>(() => {
    if (!kind) return {}
    const delegated: ShortcutHandlerMap = {}
    if (kind === 'word' && editorHandlersRef) {
      for (const actionId of WORD_DELEGATED_ACTIONS) {
        delegated[actionId] = (invocation) => {
          const fn = editorHandlersRef.current?.[actionId]
          if (!fn) return false
          return fn(invocation)
        }
      }
    }
    const runEditMenuCommand = (
      action: ActiveEditorEditAction,
      invocation?: OfficeActionInvocation,
    ): boolean => {
      // Keep native WebView / editor handling for keyboard shortcuts.
      // Only menu invocations route through the active-editor command bridge.
      if (invocation?.source !== 'menu') return false
      if (kind === 'word') {
        if (documentBridge.executeWordEditAction(action as WordEditMenuAction, {
          pasteHint: invocation.pasteHint,
        })) {
          return true
        }
      }
      return executeActiveEditorEditAction(action, invocation)
    }
    const resolvedSaveAsError =
      onSaveError ??
      (kind === 'word' || kind === 'excel'
        ? (error: unknown) => {
            void handleBinaryDocSave(() => Promise.reject(error), { kind, t })
          }
        : undefined)
    return {
      ...delegated,
      save: () => {
        void handleBinaryDocSave(saveRef.current, { kind, t })
      },
      saveAs: (invocation) => {
        const delegatedSaveAs = kind === 'word' ? editorHandlersRef?.current?.saveAs : undefined
        if (delegatedSaveAs) {
          let result: void | boolean | Promise<void>
          try {
            result = delegatedSaveAs(invocation)
          } catch (error) {
            if (resolvedSaveAsError) {
              resolvedSaveAsError(error)
              return true
            }
            throw error
          }
          if (result === false) return false
          if (result && typeof (result as Promise<void>).then === 'function') {
            if (resolvedSaveAsError) {
              void Promise.resolve(result).catch(resolvedSaveAsError)
              return true
            }
            return result
          }
          return result
        }
        if (saveAsRef?.current) {
          const pending = saveAsRef.current()
          if (pending) {
            void pending.catch((error) => {
              if (resolvedSaveAsError) resolvedSaveAsError(error)
              else console.error('Document saveAs failed', error)
            })
          }
          return true
        }
        return executeActiveEditorSaveAs(resolvedSaveAsError)
      },
      newWindow: () => {
        void desktopApi.app.newWindow()
      },
      nextTab: () => tabNav?.nextTab(),
      previousTab: () => tabNav?.previousTab(),
      open: () => {
        void (async () => {
          const selected = await desktopApi.files.selectFile('all')
          if (!mountedRef.current || !selected) return
          const target = selected.path
          // 图片等文件交给系统默认应用打开
          if (isImageFile(target)) {
            await desktopApi.files.openExternal(target)
            return
          }
          const fileSeq = beginFileOpenRequest()
          // 立即切换文件渲染编辑器，最近文件记录后台完成
          preloadEditorForPath(target)
          await desktopApi.files.open(target)
          if (!mountedRef.current || !isCurrentFileOpenRequest(fileSeq)) return
          setCurrentFile(target)
        })().catch((error: unknown) => {
          console.error('Failed to open the selected document', error)
        })
      },
      print: () => {
        if (printRef?.current) {
          printRef.current()
        } else {
          window.print()
        }
      },
      // Must remove the tab from DocumentTabBar; setCurrentFile(null) alone leaves it.
      close: () => {
        tabNav?.closeActiveTab()
      },
      closeWindow: () => {
        void desktopApi.app.close()
      },
      // Zoom: Word delegates via WORD_DELEGATED_ACTIONS; Excel / PDF / Presentation
      // route through the central DocumentZoom bridge (overrideZoomBridge ?? defaultZoomBridge).
      zoomIn: (invocation) => {
        if (kind === 'word') return delegated.zoomIn ? delegated.zoomIn(invocation) : false
        return invokeDocumentZoomCommand('zoomIn')
      },
      zoomOut: (invocation) => {
        if (kind === 'word') return delegated.zoomOut ? delegated.zoomOut(invocation) : false
        return invokeDocumentZoomCommand('zoomOut')
      },
      zoomReset: (invocation) => {
        if (kind === 'word') return delegated.zoomReset ? delegated.zoomReset(invocation) : false
        return invokeDocumentZoomCommand('zoomReset')
      },
      // Keyboard clipboard/history chords stay with the native webview (return false),
      // while menu clicks route through the active-editor command bridge and
      // PDF edit-mode undo/redo routes through undoRef/redoRef.
      cut: (invocation) => runEditMenuCommand('cut', invocation),
      copy: (invocation) => {
        if (runEditMenuCommand('copy', invocation)) return true
        return kind === 'pdf' ? (copyRef?.current?.() ?? false) : false
      },
      paste: (invocation) => runEditMenuCommand('paste', invocation),
      pasteTextOnly: (invocation) => {
        if (kind === 'word') return delegated.pasteTextOnly ? delegated.pasteTextOnly(invocation) : false
        return executeActiveEditorEditAction('pasteTextOnly', invocation)
      },
      selectAll: (invocation) => {
        if (runEditMenuCommand('selectAll', invocation)) return true
        return kind === 'pdf' ? (selectAllRef?.current?.() ?? false) : false
      },
      undo: (invocation) => {
        if (runEditMenuCommand('undo', invocation)) return true
        return undoRef?.current?.() ?? false
      },
      redo: (invocation) => {
        if (runEditMenuCommand('redo', invocation)) return true
        return redoRef?.current?.() ?? false
      },
    }
  }, [copyRef, editorHandlersRef, kind, onSaveError, printRef, redoRef, saveAsRef, saveRef, selectAllRef, setCurrentFile, t, tabNav, undoRef])

  useOfficeShortcuts(kind === 'excel' ? 'excel' : 'word', handlers, Boolean(kind))
}

const SHORTCUT_POSITION_KEY = 'officeagentic-shortcut-position'

const TOP_BOTTOM_BAR_GAP = 8

const SNAP_DISTANCE = 12

const DRAG_THRESHOLD_PX = 4

export interface ShortcutPosition { x: number; y: number }

export function clampAndSnapShortcutPosition(
  x: number,
  y: number,
  containerWidth: number,
  containerHeight: number,
  buttonWidth: number,
  buttonHeight: number,
): ShortcutPosition {
  const maxX = Math.max(0, containerWidth - buttonWidth)
  const minY = Math.min(TOP_BOTTOM_BAR_GAP, Math.max(0, containerHeight - buttonHeight))
  const maxY = Math.max(minY, containerHeight - buttonHeight - TOP_BOTTOM_BAR_GAP)
  let nx = Math.min(Math.max(0, x), maxX)
  let ny = Math.min(Math.max(minY, y), maxY)
  // Snap to edges and to top/bottom bars
  if (nx <= SNAP_DISTANCE) nx = 0
  if (maxX - nx <= SNAP_DISTANCE) nx = maxX
  if (ny - minY <= SNAP_DISTANCE) ny = minY
  if (maxY - ny <= SNAP_DISTANCE) ny = maxY
  return { x: Math.round(nx), y: Math.round(ny) }
}

function readStoredPosition(): ShortcutPosition | null {
  try {
    const raw = localStorage.getItem(SHORTCUT_POSITION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as ShortcutPosition
    return Number.isFinite(parsed.x) && Number.isFinite(parsed.y) ? parsed : null
  } catch {
    return null
  }
}

/** Floating shortcuts button, draggable within the area with edge snapping. */
export function ShortcutFloatButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation()
  const [position, setPosition] = useState<ShortcutPosition | null>(readStoredPosition)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    offsetX: number
    offsetY: number
    parentLeft: number
    parentTop: number
    containerWidth: number
    containerHeight: number
    buttonWidth: number
    buttonHeight: number
    lastClientX: number
    lastClientY: number
    moved: boolean
    appliedTransformLayout: boolean
    latestPosition: ShortcutPosition | null
  } | null>(null)
  const dragRafRef = useRef<number | null>(null)
  const suppressClickRef = useRef(false)

  useEffect(() => {
    return () => {
      if (dragRafRef.current !== null) {
        cancelAnimationFrame(dragRafRef.current)
        dragRafRef.current = null
      }
    }
  }, [])

  const clampAndSnap = useCallback((x: number, y: number): ShortcutPosition => {
    const button = buttonRef.current
    const parent = button?.parentElement
    if (!button || !parent) return { x, y }
    return clampAndSnapShortcutPosition(
      x,
      y,
      parent.clientWidth,
      parent.clientHeight,
      button.offsetWidth,
      button.offsetHeight,
    )
  }, [])

  const hasPosition = position !== null
  useLayoutEffect(() => {
    if (!hasPosition) return
    const button = buttonRef.current
    const parent = button?.parentElement
    if (!button || !parent) return

    let resizeRafId: number | null = null

    const reclamp = () => {
      if (parent.clientWidth <= 0 || parent.clientHeight <= 0) return
      setPosition((prev) => {
        if (!prev) return prev
        const next = clampAndSnap(prev.x, prev.y)
        return next.x === prev.x && next.y === prev.y ? prev : next
      })
    }

    const scheduleReclamp = () => {
      if (resizeRafId !== null) return
      resizeRafId = requestAnimationFrame(() => {
        resizeRafId = null
        reclamp()
      })
    }

    reclamp()

    let observer: ResizeObserver | null = null
    let useWindowResizeFallback = false
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(scheduleReclamp)
      observer.observe(parent)
    } else {
      useWindowResizeFallback = true
      window.addEventListener('resize', scheduleReclamp)
    }

    return () => {
      if (resizeRafId !== null) {
        cancelAnimationFrame(resizeRafId)
        resizeRafId = null
      }
      observer?.disconnect()
      if (useWindowResizeFallback) {
        window.removeEventListener('resize', scheduleReclamp)
      }
    }
  }, [clampAndSnap, hasPosition])

  const computeDraggedPosition = (
    drag: NonNullable<typeof dragRef.current>,
    clientX: number,
    clientY: number,
  ): ShortcutPosition =>
    clampAndSnapShortcutPosition(
      clientX - drag.parentLeft - drag.offsetX,
      clientY - drag.parentTop - drag.offsetY,
      drag.containerWidth,
      drag.containerHeight,
      drag.buttonWidth,
      drag.buttonHeight,
    )

  const applyDragTransform = (
    button: HTMLButtonElement,
    drag: NonNullable<typeof dragRef.current>,
    next: ShortcutPosition,
  ) => {
    if (!drag.appliedTransformLayout) {
      button.style.left = '0px'
      button.style.top = '0px'
      button.style.right = 'auto'
      button.style.bottom = 'auto'
      drag.appliedTransformLayout = true
    }
    button.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    const button = event.currentTarget
    const parent = button.parentElement
    suppressClickRef.current = false
    if (!parent) return
    const rect = button.getBoundingClientRect()
    const parentRect = parent.getBoundingClientRect()
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      parentLeft: parentRect.left,
      parentTop: parentRect.top,
      containerWidth: parent.clientWidth,
      containerHeight: parent.clientHeight,
      buttonWidth: button.offsetWidth,
      buttonHeight: button.offsetHeight,
      lastClientX: event.clientX,
      lastClientY: event.clientY,
      moved: false,
      appliedTransformLayout: position !== null,
      latestPosition: position,
    }
    button.setPointerCapture(event.pointerId)
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_THRESHOLD_PX) {
      return
    }
    drag.moved = true
    drag.lastClientX = event.clientX
    drag.lastClientY = event.clientY
    if (dragRafRef.current !== null) return
    dragRafRef.current = requestAnimationFrame(() => {
      dragRafRef.current = null
      const activeDrag = dragRef.current
      const button = buttonRef.current
      if (!activeDrag || !button) return
      const next = computeDraggedPosition(activeDrag, activeDrag.lastClientX, activeDrag.lastClientY)
      activeDrag.latestPosition = next
      applyDragTransform(button, activeDrag, next)
    })
  }

  const endDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const hadPendingFrame = dragRafRef.current !== null
    if (dragRafRef.current !== null) {
      cancelAnimationFrame(dragRafRef.current)
      dragRafRef.current = null
    }
    const button = buttonRef.current
    if (button?.hasPointerCapture(event.pointerId)) {
      button.releasePointerCapture(event.pointerId)
    }
    dragRef.current = null
    if (drag.moved) {
      if (event.type === 'pointerup') suppressClickRef.current = true
      const finalPosition = hadPendingFrame || !drag.latestPosition
        ? computeDraggedPosition(drag, drag.lastClientX, drag.lastClientY)
        : drag.latestPosition
      if (button) {
        applyDragTransform(button, drag, finalPosition)
      }
      setPosition(finalPosition)
      try { localStorage.setItem(SHORTCUT_POSITION_KEY, JSON.stringify(finalPosition)) } catch { /* ignore */ }
    }
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          ref={buttonRef}
          type="button"
          className="absolute z-20 flex h-8 items-center gap-1.5 rounded-md border border-black/10 bg-white/95 px-2.5 text-[12px] shadow-sm hover:bg-white dark:border-white/10 dark:bg-[#2a2a2a]/95 dark:hover:bg-[#2a2a2a] touch-none"
          style={position
            ? {
                left: 0,
                top: 0,
                right: 'auto',
                bottom: 'auto',
                transform: `translate3d(${position.x}px, ${position.y}px, 0)`,
              }
            : { right: 12, bottom: 48 }}
          onClick={(event) => {
            if (suppressClickRef.current) {
              suppressClickRef.current = false
              event.preventDefault()
              return
            }
            onClick()
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          data-testid="open-shortcut-settings"
        >
          <Keyboard className="h-3.5 w-3.5" />
          {t('appShell.shortcuts')}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-[260px]">
        <p className="text-[13px] font-semibold leading-tight">{t('appShell.shortcutSettings')}</p>
        <p className="mt-1 text-[12px] leading-snug opacity-75">{t('appShell.shortcuts')}</p>
      </TooltipContent>
    </Tooltip>
  )
}
