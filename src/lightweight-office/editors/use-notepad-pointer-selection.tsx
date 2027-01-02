import { useCallback, useEffect, useRef, type MouseEvent as ReactMouseEvent } from 'react'
import { focusMarkdownBodyRegion, focusPlainTextBodyRegion } from './text-editor/preview-dom'
import {
  clearTableRowSelection,
  getDirectRows,
  markTableRowInsertTarget,
  markTableRowRangeSelected,
  markTableSelected,
  measureTableRowBounds,
  tableRowAtPointFromBounds,
} from './text-editor/table'
import type { TableDragCandidate } from './text-editor/selection-types'

interface NotepadPointerSelectionOptions {
  handleLinkCtrlClick: (event: ReactMouseEvent<HTMLElement>) => void
  previewRef: React.RefObject<HTMLElement>
  selectedTableRef: React.MutableRefObject<HTMLTableElement | null>
  tableDragCandidateRef: React.MutableRefObject<TableDragCandidate | null>
  rowInsertTargetRef: React.MutableRefObject<HTMLTableRowElement | null>
  documentType: string
}

interface PendingTableDragMove {
  clientY: number
  target: HTMLElement | null
}

export function useNotepadPointerSelection({
    handleLinkCtrlClick, previewRef, selectedTableRef, tableDragCandidateRef, rowInsertTargetRef,
    documentType
}: NotepadPointerSelectionOptions) {
  const rafIdRef = useRef<number | null>(null)
  const pendingMoveRef = useRef<PendingTableDragMove | null>(null)
  const scrollTargetRef = useRef<HTMLElement | null>(null)

  const handlePreviewScroll = useCallback(() => {
    const candidate = tableDragCandidateRef.current
    if (candidate) {
      candidate.rowBounds = null
    }
  }, [tableDragCandidateRef])

  const detachScrollListener = useCallback(() => {
    const target = scrollTargetRef.current
    if (target) {
      target.removeEventListener('scroll', handlePreviewScroll)
      scrollTargetRef.current = null
    }
  }, [handlePreviewScroll])

  const attachScrollListener = useCallback((root: HTMLElement) => {
    if (scrollTargetRef.current === root) return
    detachScrollListener()
    root.addEventListener('scroll', handlePreviewScroll, { passive: true })
    scrollTargetRef.current = root
  }, [detachScrollListener, handlePreviewScroll])

  const cancelPendingDragFrame = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
    pendingMoveRef.current = null
  }, [])

  useEffect(() => {
    return () => {
      cancelPendingDragFrame()
      detachScrollListener()
    }
  }, [cancelPendingDragFrame, detachScrollListener])

  const applyTableDragPoint = useCallback((clientY: number, target: HTMLElement | null) => {
    const candidate = tableDragCandidateRef.current
    const root = previewRef.current
    if (!candidate || !root || !root.contains(candidate.table) || !candidate.startRow) return

    const currentCell = target?.closest?.('th, td') as HTMLTableCellElement | null
    let currentRow: HTMLTableRowElement | null = null
    if (currentCell && candidate.table.contains(currentCell)) {
      currentRow = currentCell.closest('tr') as HTMLTableRowElement | null
    } else {
      if (!candidate.directRows) {
        candidate.directRows = getDirectRows(candidate.table)
      }
      if (!candidate.rowBounds) {
        candidate.rowBounds = measureTableRowBounds(candidate.table, candidate.directRows)
      }
      currentRow = tableRowAtPointFromBounds(candidate.rowBounds, clientY)
    }
    if (!currentRow) return

    const crossedCellBoundary = candidate.startCell
      ? currentCell !== candidate.startCell || currentRow !== candidate.startRow
      : true
    if (!crossedCellBoundary && !candidate.row) return

    if (candidate.selected && currentRow === candidate.currentRow) return

    if (!candidate.directRows) {
      candidate.directRows = getDirectRows(candidate.table)
    }

    const wasSelected = candidate.selected
    candidate.selected = true
    candidate.currentRow = currentRow
    if (!wasSelected) {
      markTableRowInsertTarget(rowInsertTargetRef.current, null)
      rowInsertTargetRef.current = null
    }
    markTableRowRangeSelected(candidate.table, candidate.startRow, currentRow, candidate.directRows)
    selectedTableRef.current = candidate.table
    if (!wasSelected) {
      root.focus({ preventScroll: true })
      window.getSelection()?.removeAllRanges()
    }
  }, [previewRef, rowInsertTargetRef, selectedTableRef, tableDragCandidateRef])

  const handlePreviewMouseDown = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    // Ctrl+点击链接：优先处理链接跳转
    handleLinkCtrlClick(event)
    if (event.defaultPrevented) return

    if (event.button !== 0) return
    const root = previewRef.current
    const target = event.target as HTMLElement | null
    if (!root || !target) return

    const rootRect = root.getBoundingClientRect()
    const verticalScrollbarWidth = root.offsetWidth - root.clientWidth
    const horizontalScrollbarHeight = root.offsetHeight - root.clientHeight
    const onVerticalScrollbar = verticalScrollbarWidth > 0
      && event.clientX >= rootRect.right - verticalScrollbarWidth
    const onHorizontalScrollbar = horizontalScrollbarHeight > 0
      && event.clientY >= rootRect.bottom - horizontalScrollbarHeight
    if (onVerticalScrollbar || onHorizontalScrollbar) return

    cancelPendingDragFrame()
    detachScrollListener()
    markTableSelected(selectedTableRef.current, null)
    clearTableRowSelection(selectedTableRef.current)
    selectedTableRef.current = null
    tableDragCandidateRef.current = null

    const cell = target.closest('th, td') as HTMLTableCellElement | null
    if (cell && root.contains(cell)) {
      markTableRowInsertTarget(rowInsertTargetRef.current, null)
      rowInsertTargetRef.current = null
      const table = cell.closest('table') as HTMLTableElement | null
      if (table) {
        tableDragCandidateRef.current = {
          table,
          row: null,
          startCell: cell,
          startRow: cell.closest('tr') as HTMLTableRowElement | null,
          currentRow: cell.closest('tr') as HTMLTableRowElement | null,
          startX: event.clientX,
          startY: event.clientY,
          selected: false,
        }
        attachScrollListener(root)
        root.setAttribute('data-notepad-dragging', 'true')
      }
      return
    }

    if (target.closest(
      '[data-notepad-text-region], [data-notepad-markdown-region]',
    )) {
      markTableRowInsertTarget(rowInsertTargetRef.current, null)
      rowInsertTargetRef.current = null
      return
    }

    const tables = Array.from(root.querySelectorAll<HTMLTableElement>('table'))
    if (tables.length === 0 || target.closest('table')) return

    const point = { x: event.clientX, y: event.clientY }
    let regionIndex = tables.length
    let atEnd = true
    let bodyDirection: 1 | -1 = 1

    const besideTable = tables.findIndex((table) => {
      const rect = table.getBoundingClientRect()
      return point.y >= rect.top && point.y <= rect.bottom
        && (point.x < rect.left || point.x > rect.right)
    })

    if (besideTable >= 0) {
      const table = tables[besideTable]
      const row = Array.from(table.rows).find((candidate) => {
        const rect = candidate.getBoundingClientRect()
        return point.y >= rect.top && point.y <= rect.bottom
      })
      if (row) {
        tableDragCandidateRef.current = {
          table,
          row,
          startCell: null,
          startRow: row,
          currentRow: row,
          startX: event.clientX,
          startY: event.clientY,
          selected: false,
        }
        attachScrollListener(root)
        root.setAttribute('data-notepad-dragging', 'true')
        return
      }

      const rect = table.getBoundingClientRect()
      const afterTable = point.x > rect.right
      regionIndex = besideTable + (afterTable ? 1 : 0)
      atEnd = !afterTable
      bodyDirection = afterTable ? 1 : -1
    } else {
      const nextTable = tables.findIndex((table) => point.y < table.getBoundingClientRect().top)
      regionIndex = nextTable >= 0 ? nextTable : tables.length
      atEnd = nextTable < 0
      bodyDirection = nextTable >= 0 ? -1 : 1
    }

    const focused = documentType === 'markdown'
      ? focusMarkdownBodyRegion(root, regionIndex, bodyDirection)
      : focusPlainTextBodyRegion(root, regionIndex, atEnd)
    if (!focused) return

    markTableRowInsertTarget(rowInsertTargetRef.current, null)
    rowInsertTargetRef.current = null
    event.preventDefault()
    event.stopPropagation()
  }, [attachScrollListener, cancelPendingDragFrame, detachScrollListener, documentType, handleLinkCtrlClick, previewRef, rowInsertTargetRef, selectedTableRef, tableDragCandidateRef])

  const handlePreviewMouseMove = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    const candidate = tableDragCandidateRef.current
    const root = previewRef.current
    if (!candidate || !root || (event.buttons & 1) === 0 || !root.contains(candidate.table)) return

    const distance = Math.hypot(
      event.clientX - candidate.startX,
      event.clientY - candidate.startY,
    )
    if (distance < 5) return

    if (candidate.selected || candidate.row) {
      event.preventDefault()
      event.stopPropagation()
    }

    pendingMoveRef.current = {
      clientY: event.clientY,
      target: event.target as HTMLElement | null,
    }
    if (rafIdRef.current !== null) return

    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null
      const pending = pendingMoveRef.current
      pendingMoveRef.current = null
      if (!pending) return
      applyTableDragPoint(pending.clientY, pending.target)
    })
  }, [applyTableDragPoint, previewRef, tableDragCandidateRef])

  const handlePreviewMouseUp = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    const pendingMove = pendingMoveRef.current
    cancelPendingDragFrame()
    detachScrollListener()

    const candidate = tableDragCandidateRef.current
    if (candidate && pendingMove) {
      applyTableDragPoint(pendingMove.clientY, pendingMove.target)
    }
    tableDragCandidateRef.current = null
    if (!candidate) return

    const root = previewRef.current
    root?.removeAttribute('data-notepad-dragging')
    if (!root || !root.contains(candidate.table)) return
    if (candidate.selected || selectedTableRef.current === candidate.table) {
      root.focus({ preventScroll: true })
      window.getSelection()?.removeAllRanges()
      event.preventDefault()
      event.stopPropagation()
      return
    }

    if (candidate.row?.isConnected && root.contains(candidate.row)) {
      markTableRowInsertTarget(rowInsertTargetRef.current, candidate.row)
      rowInsertTargetRef.current = candidate.row
      root.focus({ preventScroll: true })
      window.getSelection()?.removeAllRanges()
      event.preventDefault()
      event.stopPropagation()
    }
  }, [applyTableDragPoint, cancelPendingDragFrame, detachScrollListener, previewRef, rowInsertTargetRef, selectedTableRef, tableDragCandidateRef])
  return { handlePreviewMouseDown, handlePreviewMouseMove, handlePreviewMouseUp }
}
