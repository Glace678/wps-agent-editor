import { desktopApi } from '@/platform'
import { Suspense, lazy, useCallback, useMemo, useRef, useState, type MutableRefObject, type PointerEvent as ReactPointerEvent } from 'react'
import { Keyboard } from 'lucide-react'
import { useEditorStore } from '@/stores/editor.store'
import { useOfficeShortcuts, type ShortcutHandlerMap } from '@/lib/office-shortcuts'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslation } from '@/lib/i18n/runtime'
import { isImageFile } from './utils/file-io'
import { preloadEditorForPath } from './utils/editor-preload'
import { useModalDialog } from '@/lib/use-modal-dialog'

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

/**
 * Shared Office-style shortcuts for Word / Excel / PDF shells.
 * Text editor registers its own richer handler map.
 * PDF 借用 word 上下文注册（nav/file 类绑定的 contexts 都是 'all'）；
 * 缩放/适配/旋转等由 PdfViewer 自己的按键监听处理，这里不注册对�?handler�?
 * dispatch 会以 no-handler 放行，不拦截事件�?
 */
type AsyncDocumentAction = () => Promise<void>

let registeredSaveAsHandler: AsyncDocumentAction | null = null

/**
 * Register a Save As handler for the active binary document viewer.
 * Returns an unregister function that clears only this registration.
 */
export function registerDocumentSaveAs(handler: AsyncDocumentAction | null): () => void {
  registeredSaveAsHandler = handler
  return () => {
    if (registeredSaveAsHandler === handler) registeredSaveAsHandler = null
  }
}

export function useBinaryDocShortcuts(
  kind: 'word' | 'excel' | 'slide' | 'pdf' | null,
  saveRef: MutableRefObject<(() => Promise<void>) | null>,
  tabNav?: {
    nextTab: () => void
    previousTab: () => void
    /** Ctrl+W �?close the active shell document tab (not just clear currentFile). */
    closeActiveTab: () => void
  },
  printRef?: MutableRefObject<(() => void) | null>,
  saveAsRef?: MutableRefObject<(() => Promise<void>) | null>,
  onSaveError?: (error: unknown) => void,
) {
  const setCurrentFile = useEditorStore((s) => s.setCurrentFile)

  const handlers = useMemo<ShortcutHandlerMap>(() => {
    if (!kind) return {}
    return {
      save: () => {
        const pending = saveRef.current?.()
        if (pending) {
          void pending.catch((error) => {
            if (onSaveError) onSaveError(error)
            else console.error('Document save failed', error)
          })
        }
      },
      saveAs: () => {
        const handler = saveAsRef?.current ?? registeredSaveAsHandler
        if (!handler) return false
        const pending = handler()
        if (pending) {
          void pending.catch((error) => {
            if (onSaveError) onSaveError(error)
            else console.error('Document saveAs failed', error)
          })
        }
        return true
      },
      nextTab: () => tabNav?.nextTab(),
      previousTab: () => tabNav?.previousTab(),
      open: () => {
        void (async () => {
          const selected = await desktopApi.files.selectFile('all')
          if (!selected) return
          const target = selected.path
          // 图片等文件交给系统默认应用打开
          if (isImageFile(target)) {
            await desktopApi.files.openExternal(target)
            return
          }
          // 立即切换文件渲染编辑器，最近文件记录后台完�?
          preloadEditorForPath(target)
          await desktopApi.files.open(target)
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
      // Zoom: Word stays with DocumentZoom; Excel delegates to Fortune Sheet.
      // Clipboard roles stay with the native webview when we return false.
      cut: () => false,
      copy: () => false,
      paste: () => false,
      selectAll: () => false,
      undo: () => false,
      redo: () => false,
    }
  }, [kind, onSaveError, printRef, saveAsRef, saveRef, setCurrentFile, tabNav])

  useOfficeShortcuts(kind === 'excel' ? 'excel' : 'word', handlers, Boolean(kind))
}

const SHORTCUT_POSITION_KEY = 'officeagentic-shortcut-position'

const TOP_BOTTOM_BAR_GAP = 8

const SNAP_DISTANCE = 12

const DRAG_THRESHOLD_PX = 4

interface ShortcutPosition { x: number; y: number }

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
    moved: boolean
    latestPosition: ShortcutPosition | null
  } | null>(null)
  const suppressClickRef = useRef(false)

  const clampAndSnap = useCallback((x: number, y: number): ShortcutPosition => {
    const button = buttonRef.current
    const parent = button?.parentElement
    if (!button || !parent) return { x, y }
    const w = button.offsetWidth
    const h = button.offsetHeight
    const maxX = parent.clientWidth - w
    const maxY = parent.clientHeight - h
    let nx = Math.min(Math.max(0, x), Math.max(0, maxX))
    let ny = Math.min(Math.max(TOP_BOTTOM_BAR_GAP, y), Math.max(TOP_BOTTOM_BAR_GAP, maxY - TOP_BOTTOM_BAR_GAP))
    // Snap to edges and to top/bottom bars
    if (nx <= SNAP_DISTANCE) nx = 0
    if (maxX - nx <= SNAP_DISTANCE) nx = maxX
    if (ny - TOP_BOTTOM_BAR_GAP <= SNAP_DISTANCE) ny = TOP_BOTTOM_BAR_GAP
    if (maxY - ny <= SNAP_DISTANCE) ny = maxY - TOP_BOTTOM_BAR_GAP
    return { x: Math.round(nx), y: Math.round(ny) }
  }, [])

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    const button = event.currentTarget
    const rect = button.getBoundingClientRect()
    suppressClickRef.current = false
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      moved: false,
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
    const parent = buttonRef.current?.parentElement
    if (!parent) return
    const parentRect = parent.getBoundingClientRect()
    const next = clampAndSnap(
      event.clientX - parentRect.left - drag.offsetX,
      event.clientY - parentRect.top - drag.offsetY,
    )
    drag.moved = true
    drag.latestPosition = next
    setPosition(next)
  }

  const endDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (buttonRef.current?.hasPointerCapture(event.pointerId)) {
      buttonRef.current.releasePointerCapture(event.pointerId)
    }
    dragRef.current = null
    if (drag.moved) {
      if (event.type === 'pointerup') suppressClickRef.current = true
      if (drag.latestPosition) {
        try { localStorage.setItem(SHORTCUT_POSITION_KEY, JSON.stringify(drag.latestPosition)) } catch { /* ignore */ }
      }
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
            ? { left: position.x, top: position.y, right: 'auto', bottom: 'auto' }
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
