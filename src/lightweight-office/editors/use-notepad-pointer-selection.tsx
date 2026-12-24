import { useCallback, type MouseEvent as ReactMouseEvent } from 'react'
import { focusMarkdownBodyRegion, focusPlainTextBodyRegion } from './text-editor/preview-dom'
import { clearTableRowSelection, markTableRowInsertTarget, markTableRowRangeSelected, markTableSelected, tableRowAtPoint } from './text-editor/table'
import type { TableDragCandidate } from './text-editor/selection-types'

interface NotepadPointerSelectionOptions {
  handleLinkCtrlClick: (event: ReactMouseEvent<HTMLElement>) => void
  previewRef: React.RefObject<HTMLElement>
  selectedTableRef: React.MutableRefObject<HTMLTableElement | null>
  tableDragCandidateRef: React.MutableRefObject<TableDragCandidate | null>
  rowInsertTargetRef: React.MutableRefObject<HTMLTableRowElement | null>
  documentType: string
}

export function useNotepadPointerSelection({
    handleLinkCtrlClick, previewRef, selectedTableRef, tableDragCandidateRef, rowInsertTargetRef,
    documentType
}: NotepadPointerSelectionOptions) {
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
  }, [documentType, handleLinkCtrlClick])

  const handlePreviewMouseMove = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    const candidate = tableDragCandidateRef.current
    const root = previewRef.current
    if (!candidate || !root || (event.buttons & 1) === 0 || !root.contains(candidate.table)) return

    const distance = Math.hypot(
      event.clientX - candidate.startX,
      event.clientY - candidate.startY,
    )
    if (distance < 5) return

    const target = event.target as HTMLElement | null
    const currentCell = target?.closest?.('th, td') as HTMLTableCellElement | null
    const currentRow = currentCell && candidate.table.contains(currentCell)
      ? currentCell.closest('tr') as HTMLTableRowElement | null
      : tableRowAtPoint(candidate.table, event.clientY)
    if (!currentRow || !candidate.startRow) return

    const crossedCellBoundary = candidate.startCell
      ? currentCell !== candidate.startCell || currentRow !== candidate.startRow
      : true
    if (!crossedCellBoundary && !candidate.row) return

    candidate.selected = true
    candidate.currentRow = currentRow
    markTableRowInsertTarget(rowInsertTargetRef.current, null)
    rowInsertTargetRef.current = null
    markTableRowRangeSelected(candidate.table, candidate.startRow, currentRow)
    selectedTableRef.current = candidate.table
    root.focus({ preventScroll: true })
    window.getSelection()?.removeAllRanges()
    event.preventDefault()
    event.stopPropagation()
  }, [])

  const handlePreviewMouseUp = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    const candidate = tableDragCandidateRef.current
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
  }, [])
  return { handlePreviewMouseDown, handlePreviewMouseMove, handlePreviewMouseUp }
}
