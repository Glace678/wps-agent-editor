import { useCallback, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { isImeComposing } from '@/lib/ime'
import { findTableRegions, removeTableFromSource, replaceMarkdownBodyRegion, stripTableRegions } from './notepad-tables'
import { serializeMarkdownBodyRegion } from './text-editor/markdown'
import { enableEditablePreviewRegions, focusAdjacentTableCell, focusMarkdownBodyRegion } from './text-editor/preview-dom'
import { clearTableRowSelection, getDirectRows, insertTableRowAfter, markTableRowInsertTarget, markTableSelected } from './text-editor/table'
import type { SelectionRange, TableDragCandidate } from './text-editor/selection-types'

interface NotepadTableKeyboardOptions {
  previewRef: React.RefObject<HTMLElement>
  selectedTableRef: React.MutableRefObject<HTMLTableElement | null>
  tableDragCandidateRef: React.MutableRefObject<TableDragCandidate | null>
  commitTableHistory: () => void
  rowInsertTargetRef: React.MutableRefObject<HTMLTableRowElement | null>
  documentType: string
  syncMarkdownTableToSource: (table: HTMLTableElement) => void
  syncPlainPreviewToSource: (recordHistory: boolean) => void
  scheduleTableHistoryCommit: () => void
  textRef: React.MutableRefObject<string>
  livePreviewSourceRef: React.MutableRefObject<string | null>
  lastPreviewShellRef: React.MutableRefObject<string | null>
  applyText: (value: string,start: number,end: number,recordHistory: boolean) => void
  setMarkdownView: React.Dispatch<React.SetStateAction<"formatted" | "syntax">>
  textareaRef: React.RefObject<HTMLTextAreaElement>
  activeSpellCheck: boolean
  selectionRef: React.MutableRefObject<SelectionRange>
}

export function useNotepadTableKeyboard({
    previewRef, selectedTableRef, tableDragCandidateRef, commitTableHistory, rowInsertTargetRef,
    documentType, syncMarkdownTableToSource, syncPlainPreviewToSource, scheduleTableHistoryCommit,
    textRef, livePreviewSourceRef, lastPreviewShellRef, applyText, setMarkdownView, textareaRef,
    activeSpellCheck, selectionRef
}: NotepadTableKeyboardOptions) {
  const handlePreviewKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    if (isImeComposing(event, { includeTab: true })) {
      return
    }
    const target = event.target as HTMLElement | null
    const cell = target?.closest?.('th, td') as HTMLTableCellElement | null
    const root = previewRef.current

    const selectedTable = selectedTableRef.current
    if (selectedTable && root?.contains(selectedTable)) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        clearTableRowSelection(selectedTable)
        markTableSelected(selectedTable, null)
        selectedTableRef.current = null
        tableDragCandidateRef.current = null
        return
      }

      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault()
        event.stopPropagation()
        const rawIndex = selectedTable.getAttribute('data-notepad-table-index')
        const tableIndex = rawIndex !== null
          ? Number.parseInt(rawIndex, 10)
          : Array.from(root.querySelectorAll('table')).indexOf(selectedTable)
        if (tableIndex < 0) return

        const allRows = getDirectRows(selectedTable)
        const selectedRows = allRows.filter((row) =>
          row.getAttribute('data-notepad-row-selected') === 'true',
        )
        if (selectedRows.length > 0 && selectedRows.length < allRows.length) {
          commitTableHistory()
          selectedRows.forEach((row) => row.remove())
          clearTableRowSelection(selectedTable)
          markTableSelected(selectedTable, null)
          selectedTableRef.current = null
          tableDragCandidateRef.current = null
          markTableRowInsertTarget(rowInsertTargetRef.current, null)
          rowInsertTargetRef.current = null
          if (documentType === 'markdown') syncMarkdownTableToSource(selectedTable)
          else syncPlainPreviewToSource(false)
          scheduleTableHistoryCommit()
          return
        }

        const sourceRegion = findTableRegions(textRef.current)[tableIndex]
        const next = removeTableFromSource(textRef.current, tableIndex)
        if (next === textRef.current) return

        commitTableHistory()
        clearTableRowSelection(selectedTable)
        markTableSelected(selectedTable, null)
        selectedTableRef.current = null
        tableDragCandidateRef.current = null
        markTableRowInsertTarget(rowInsertTargetRef.current, null)
        rowInsertTargetRef.current = null
        livePreviewSourceRef.current = null
        lastPreviewShellRef.current = null
        const caret = Math.min(sourceRegion?.start ?? 0, next.length)
        applyText(next, caret, caret, true)
        if (documentType === 'markdown' && findTableRegions(next).length === 0) {
          setMarkdownView('syntax')
          requestAnimationFrame(() => {
            const editor = textareaRef.current
            if (!editor) return
            editor.focus()
            editor.setSelectionRange(caret, caret)
          })
        }
        return
      }
    }

    if (!cell) {
      const row = rowInsertTargetRef.current
      if (
        event.key === 'Enter'
        && root
        && target === root
        && row
        && row.isConnected
        && root.contains(row)
      ) {
        event.preventDefault()
        event.stopPropagation()
        const inserted = insertTableRowAfter(row)
        if (!inserted) return

        markTableRowInsertTarget(row, inserted)
        rowInsertTargetRef.current = inserted
        enableEditablePreviewRegions(root, activeSpellCheck)

        const table = inserted.closest('table') as HTMLTableElement | null
        if (documentType === 'markdown' && table) syncMarkdownTableToSource(table)
        else if (documentType === 'plain') syncPlainPreviewToSource(false)
        scheduleTableHistoryCommit()
        return
      }

      if (event.key === 'Tab') {
        event.preventDefault()
        event.stopPropagation()
        if (event.shiftKey) {
          document.execCommand('outdent')
        } else {
          document.execCommand('indent')
        }
        const markdownRegion = target?.closest?.('[data-notepad-markdown-region]') as HTMLElement | null
        if (markdownRegion) {
          const regionIndex = Number.parseInt(
            markdownRegion.getAttribute('data-notepad-markdown-region') ?? '0',
            10,
          )
          if (Number.isInteger(regionIndex)) {
            const next = replaceMarkdownBodyRegion(
              textRef.current,
              regionIndex,
              serializeMarkdownBodyRegion(markdownRegion),
            )
            if (next !== textRef.current) {
              livePreviewSourceRef.current = next
              lastPreviewShellRef.current = stripTableRegions(next)
              applyText(next, selectionRef.current.start, selectionRef.current.end, false)
              scheduleTableHistoryCommit()
            }
          }
        }
        return
      }

      return
    }

    if (!root?.contains(cell)) return
    markTableRowInsertTarget(rowInsertTargetRef.current, null)
    rowInsertTargetRef.current = null

    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      // Use Chromium's editing command so consecutive breaks and caret
      // placement follow contenteditable semantics without reaching the
      // editor-wide Enter shortcut chain.
      document.execCommand('insertLineBreak')
      return
    }

    if (event.key === 'Tab') {
      event.preventDefault()
      event.stopPropagation()
      const direction = event.shiftKey ? -1 : 1
      if (focusAdjacentTableCell(cell, direction)) return
      if (documentType !== 'markdown') return
      if (!root) return
      const tables = Array.from(root.querySelectorAll('table'))
      const table = cell.closest('table')
      const tableIndex = table ? tables.indexOf(table) : -1
      if (tableIndex >= 0) {
        focusMarkdownBodyRegion(root, tableIndex + (direction > 0 ? 1 : 0), direction)
      }
    }
  }, [
    activeSpellCheck,
    applyText,
    commitTableHistory,
    documentType,
    scheduleTableHistoryCommit,
    syncMarkdownTableToSource,
    syncPlainPreviewToSource,
  ])
  return handlePreviewKeyDown
}
