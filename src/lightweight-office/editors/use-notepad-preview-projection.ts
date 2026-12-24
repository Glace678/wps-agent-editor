import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type MutableRefObject, type RefObject } from 'react'
import DOMPurify from 'dompurify'
import type { PendingTableInsertion, SelectionRange, TableDragCandidate } from './text-editor/selection-types'
import { renderNotepadMarkdown } from './text-editor/markdown'
import { enableEditablePreviewRegions, locatePreviewRangeByOffsets } from './text-editor/preview-dom'
import { markTableSelected } from './text-editor/table'
import { findTableRegions, renderPlainTextTableDocument, serializeTableElement, shouldRecoverSyntaxEditMode, shouldSkipPreviewTableRebuild, stripTableRegions } from './notepad-tables'

export function useNotepadPreviewRefs() {
  const previewRef = useRef<HTMLElement>(null)
  /** Non-table shell of last painted source — skip full DOM rebuild when only cells change. */
  const lastPreviewShellRef = useRef<string | null>(null)
  /** Exact source already represented by a live contentEditable DOM mutation. */
  const livePreviewSourceRef = useRef<string | null>(null)
  /**
   * Inline format requested from the syntax view on a plain document. Plain
   * text has no `~~`/`**` syntax to insert, so the click is deferred to the
   * formatted preview, where execCommand draws a real strike-through line.
   */
  const pendingPlainFormatRef = useRef<{ command: string; start: number; end: number } | null>(null)
  /** Keep a plain document in the formatted view for a formatting session; the
   * table-only auto-recovery stays off until the user leaves the view. */
  const keepPlainFormattedRef = useRef(false)
  const tableDragCandidateRef = useRef<TableDragCandidate | null>(null)
  const selectedTableRef = useRef<HTMLTableElement | null>(null)
  const previewSelectionRef = useRef<Range | null>(null)
  const pendingTableInsertionRef = useRef<PendingTableInsertion | null>(null)
  return useMemo(() => ({
    previewRef, lastPreviewShellRef, livePreviewSourceRef, pendingPlainFormatRef, keepPlainFormattedRef,
    tableDragCandidateRef, selectedTableRef, previewSelectionRef, pendingTableInsertionRef,
  }), [])
}

interface Projection {
  preview: ReturnType<typeof useNotepadPreviewRefs>
  textareaRef: RefObject<HTMLTextAreaElement>
  textRef: MutableRefObject<string>
  selectionRef: MutableRefObject<SelectionRange>
  documentType: 'markdown' | 'plain'
  markdownView: 'formatted' | 'syntax'
  setMarkdownView: (view: 'formatted' | 'syntax') => void
  text: string
  activeSpellCheck: boolean
  formatFormattedPreview: (command: string) => void
}

export function useNotepadPreviewProjection({
  preview, textareaRef, textRef, selectionRef, documentType, markdownView, setMarkdownView, text, activeSpellCheck, formatFormattedPreview,
}: Projection) {
  const { previewRef, lastPreviewShellRef, livePreviewSourceRef, pendingPlainFormatRef, keepPlainFormattedRef,
    tableDragCandidateRef, selectedTableRef, previewSelectionRef, pendingTableInsertionRef } = preview
  const revealPendingTableInsertion = useCallback((root: HTMLElement) => {
    const pending = pendingTableInsertionRef.current
    if (!pending) return

    const newTable = root.querySelector<HTMLTableElement>('table[data-notepad-new-table="true"]')
    const tables = root.querySelectorAll<HTMLTableElement>('table')
    const table = tables[pending.tableIndex] ?? newTable ?? tables[tables.length - 1]
    if (!table) return

    pendingTableInsertionRef.current = null
    table.removeAttribute('data-notepad-new-table')

    const focusAndCenterTable = (deferred = false) => {
      if (!table.isConnected || previewRef.current !== root || !root.contains(table)) return
      const active = document.activeElement
      if (deferred && active && active !== document.body && !root.contains(active)) return

      // Scroll the inserted table into the center of the viewport
      table.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' })

      const firstCell = table.querySelector<HTMLTableCellElement>('td, th')
      if (firstCell) {
        firstCell.focus({ preventScroll: true })
        const selection = window.getSelection()
        if (selection) {
          const range = document.createRange()
          range.selectNodeContents(firstCell)
          range.collapse(true)
          selection.removeAllRanges()
          selection.addRange(range)
          previewSelectionRef.current = range.cloneRange()
        }
      }
    }

    focusAndCenterTable()
    requestAnimationFrame(() => focusAndCenterTable(true))
    setTimeout(() => focusAndCenterTable(true), 30)
  }, [])

  // End a formatted table-editing session when its final table is deleted (plain text files only).
  // A deliberate formatting session (inline format clicked from the syntax view)
  // stays in the formatted view until the user switches back manually.
  useEffect(() => {
    if (documentType === 'markdown') return
    if (!shouldRecoverSyntaxEditMode(text, markdownView, documentType)) return
    if (keepPlainFormattedRef.current) return
    livePreviewSourceRef.current = null
    lastPreviewShellRef.current = null
    setMarkdownView('syntax')
    requestAnimationFrame(() => {
      const editor = textareaRef.current
      if (!editor) return
      editor.focus()
      const caret = selectionRef.current
      const start = Math.min(caret.start, textRef.current.length)
      const end = Math.min(caret.end, textRef.current.length)
      editor.setSelectionRange(start, end)
    })
  }, [documentType, text, markdownView])

  /** Apply an inline format deferred from the syntax view once the preview is painted. */
  const applyPendingPlainFormat = useCallback((root: HTMLElement) => {
    const pending = pendingPlainFormatRef.current
    pendingPlainFormatRef.current = null
    if (!pending) return
    const range = locatePreviewRangeByOffsets(root, pending.start, pending.end)
    if (!range) return
    const selection = window.getSelection()
    if (!selection) return
    root.focus({ preventScroll: true })
    selection.removeAllRanges()
    selection.addRange(range)
    previewSelectionRef.current = range.cloneRange()
    formatFormattedPreview(pending.command)
  }, [formatFormattedPreview])

  useLayoutEffect(() => {
    if (markdownView !== 'formatted') {
      keepPlainFormattedRef.current = false
      markTableSelected(selectedTableRef.current, null)
      selectedTableRef.current = null
      tableDragCandidateRef.current = null
      livePreviewSourceRef.current = null
      lastPreviewShellRef.current = null
      return
    }
    // No tables left: the recovery effect will return plain text sessions to syntax.
    if (
      documentType !== 'markdown'
      && !keepPlainFormattedRef.current
      && shouldRecoverSyntaxEditMode(text, 'formatted', documentType)
    ) {
      livePreviewSourceRef.current = null
      lastPreviewShellRef.current = null
      return
    }
    const root = previewRef.current
    if (!root) {
      livePreviewSourceRef.current = null
      return
    }

    const shell = stripTableRegions(text)
    const tables = root.querySelectorAll('table')
    const liveDomAlreadyMatches = livePreviewSourceRef.current === text
      && tables.length === findTableRegions(text).length
    livePreviewSourceRef.current = null
    if (liveDomAlreadyMatches) {
      lastPreviewShellRef.current = shell
      enableEditablePreviewRegions(root, activeSpellCheck)
      revealPendingTableInsertion(root)
      return
    }

    // Skip rebuild only when non-table body is unchanged AND source table cells
    // still match the live DOM (live typing). Undo/redo changes cells without
    // touching the shell — must rebuild so the preview is not stale.
    const domTableHtmls = Array.from(tables, table => serializeTableElement(table))
    if (shouldSkipPreviewTableRebuild(text, domTableHtmls, lastPreviewShellRef.current)) {
      enableEditablePreviewRegions(root, activeSpellCheck)
      revealPendingTableInsertion(root)
      return
    }

    const prevScrollTop = root.scrollTop
    lastPreviewShellRef.current = shell
    markTableSelected(selectedTableRef.current, null)
    selectedTableRef.current = null
    tableDragCandidateRef.current = null
    // Syntax typing and live table edits never build an unused HTML copy.
    root.innerHTML = documentType === 'plain'
      ? DOMPurify.sanitize(renderPlainTextTableDocument(text))
      : renderNotepadMarkdown(text)
    enableEditablePreviewRegions(root, activeSpellCheck)
    if (pendingTableInsertionRef.current) {
      revealPendingTableInsertion(root)
    } else {
      root.scrollTop = prevScrollTop
    }
    applyPendingPlainFormat(root)
  }, [activeSpellCheck, applyPendingPlainFormat, documentType, markdownView, revealPendingTableInsertion, text])
}
