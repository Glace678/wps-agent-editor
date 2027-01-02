import { useEffect } from 'react'
import type { WorkbookInstance } from '@fortune-sheet/react'
import type { Sheet } from '@fortune-sheet/core'
import { DEFAULT_SPREADSHEET_FONT_SIZE } from '../utils/xlsx-defaults'
import { getExcelCellFromSheet, isExcelInlineStringCell, resolveExcelCellEditorColors } from '../utils/excel-color'
import { isExcelInputBoxActive, syncExcelCellEditorLayout } from '../utils/excel-cell-editor'

type ExcelWorkbookRef = React.MutableRefObject<(WorkbookInstance & {
  setToolbarWidth?: (width: number | null) => void
  syncViewportSize?: (forceRedraw?: boolean) => void
}) | null>

interface ExcelInputStyleOptions {
  shellRef: React.RefObject<HTMLDivElement>
  sheets: Sheet[]|null
  fontLibraryReady: boolean
  workbookRef: ExcelWorkbookRef
  activeCellColorSyncRef: React.MutableRefObject<() => void>
}

export interface ExcelInputStyleSyncParams {
  shell: HTMLElement
  workbookRef: ExcelWorkbookRef
  activeCellColorSyncRef: React.MutableRefObject<() => void>
}

export function attachExcelInputStyleSync({
  shell,
  workbookRef,
  activeCellColorSyncRef,
}: ExcelInputStyleSyncParams): () => void {
  let syncFrame: number | null = null
  let isSyncingEditor = false
  let observedInputBox: HTMLElement | null = null
  let shellObserverActive = false
  const ensureShellObserver = () => {
    if (shellObserverActive) return
    shellObserverActive = true
    editorObserver.observe(shell, { childList: true, subtree: true })
  }
  const stopShellObserver = () => {
    if (!shellObserverActive) return
    shellObserverActive = false
    editorObserver.disconnect()
  }
  const syncActiveCellColors = () => {
    syncFrame = null
    if (isSyncingEditor) return
    if (observedInputBox && !observedInputBox.isConnected) {
      observedInputBox = null
      inputBoxStyleObserver.disconnect()
      ensureShellObserver()
    }
    const editor = observedInputBox?.querySelector<HTMLElement>('.luckysheet-input-box-inner')
      ?? shell.querySelector<HTMLElement>('.luckysheet-input-box-inner')
    const input = editor?.querySelector<HTMLElement>('.luckysheet-cell-input') ?? null
    const inputBox = editor?.closest<HTMLElement>('.luckysheet-input-box') ?? null
    if (inputBox && inputBox !== observedInputBox) {
      observedInputBox = inputBox
      inputBoxStyleObserver.disconnect()
      inputBoxStyleObserver.observe(inputBox, {
        attributes: true,
        attributeFilter: ['style'],
        childList: true,
        subtree: true,
      })
      // Once the input box is mounted and observed directly, drop the
      // full-shell subtree observer to avoid waking on unrelated sheet DOM churn.
      stopShellObserver()
    }
    const api = workbookRef.current
    const selection = api?.getSelection?.()?.[0] as
      | { row?: number[]; column?: number[]; row_focus?: number; column_focus?: number }
      | undefined
    const row = selection?.row_focus ?? selection?.row?.[0]
    const column = selection?.column_focus ?? selection?.column?.[0]
    if (!editor || !api || row === undefined || column === undefined) return

    const cell = getExcelCellFromSheet(api, row, column)
    // Read visibility/layout metrics BEFORE writing inline styles so we never
    // trigger a forced synchronous reflow on dirty styles.
    const isEditorActive = Boolean(input) && isExcelInputBoxActive(inputBox)
    const isDark = document.documentElement.classList.contains('dark')

    isSyncingEditor = true
    try {
      syncExcelCellEditorLayout(shell, cell, DEFAULT_SPREADSHEET_FONT_SIZE, {
        inner: editor,
        input,
      })
      const colors = resolveExcelCellEditorColors(cell, isDark)
      const editableElements = [editor, input].filter(
        (element): element is HTMLElement => Boolean(element),
      )
      for (const element of editableElements) {
        if (element.dataset.excelCellBackground !== colors.background) {
          element.style.backgroundColor = colors.background
          element.dataset.excelCellBackground = colors.background
        }
        if (element.dataset.excelCellForeground !== colors.foreground) {
          element.style.color = colors.foreground
          element.dataset.excelCellForeground = colors.foreground
        }
      }

      if (!isEditorActive && !isExcelInlineStringCell(cell)) {
        input?.querySelectorAll<HTMLElement>('span').forEach((span) => {
          if (span.classList.contains('fortune-formula-functionrange-cell')
            || span.classList.contains('luckysheet-formula-text-color')) return
          if (span.dataset.excelSpanForeground !== colors.foreground) {
            span.style.color = colors.foreground
            span.dataset.excelSpanForeground = colors.foreground
          }
        })
      }
    } finally {
      inputBoxStyleObserver.takeRecords()
      isSyncingEditor = false
    }
  }

  const scheduleActiveCellColorSync = () => {
    if (syncFrame !== null) return
    syncFrame = requestAnimationFrame(syncActiveCellColors)
  }
  activeCellColorSyncRef.current = scheduleActiveCellColorSync

  const inputBoxStyleObserver = new MutationObserver(() => {
    if (!isSyncingEditor) scheduleActiveCellColorSync()
  })
  const editorObserver = new MutationObserver(scheduleActiveCellColorSync)
  ensureShellObserver()
  const editorThemeObserver = new MutationObserver(scheduleActiveCellColorSync)
  editorThemeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class'],
  })
  shell.addEventListener('mousedown', scheduleActiveCellColorSync, true)
  shell.addEventListener('dblclick', scheduleActiveCellColorSync, true)
  shell.addEventListener('keydown', scheduleActiveCellColorSync, true)
  shell.addEventListener('click', scheduleActiveCellColorSync, true)
  scheduleActiveCellColorSync()

  return () => {
    activeCellColorSyncRef.current = () => {}
    inputBoxStyleObserver.disconnect()
    stopShellObserver()
    editorThemeObserver.disconnect()
    shell.removeEventListener('mousedown', scheduleActiveCellColorSync, true)
    shell.removeEventListener('dblclick', scheduleActiveCellColorSync, true)
    shell.removeEventListener('keydown', scheduleActiveCellColorSync, true)
    shell.removeEventListener('click', scheduleActiveCellColorSync, true)
    if (syncFrame !== null) {
      cancelAnimationFrame(syncFrame)
      syncFrame = null
    }
  }
}

export function useExcelInputStyle({
  shellRef, sheets, fontLibraryReady, workbookRef, activeCellColorSyncRef,
}: ExcelInputStyleOptions) {
  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets || !fontLibraryReady) return
    return attachExcelInputStyleSync({
      shell,
      workbookRef,
      activeCellColorSyncRef,
    })
  }, [sheets, fontLibraryReady])
}
