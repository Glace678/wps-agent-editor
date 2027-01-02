import { useEffect } from 'react'
import type { WorkbookInstance } from '@fortune-sheet/react'
import type { Sheet } from '@fortune-sheet/core'
import { DEFAULT_SPREADSHEET_FONT_SIZE } from '../utils/xlsx-defaults'
import { getExcelCellFromSheet, isExcelInlineStringCell, resolveExcelCellEditorColors } from '../utils/excel-color'
import { isExcelCellEditorBoxActive, syncExcelCellEditorLayout } from '../utils/excel-cell-editor'

interface ExcelInputStyleOptions {
  shellRef: React.RefObject<HTMLDivElement>
  sheets: Sheet[]|null
  fontLibraryReady: boolean
  workbookRef: React.MutableRefObject<(WorkbookInstance & {
    setToolbarWidth?: (width: number | null) => void
    syncViewportSize?: (forceRedraw?: boolean) => void
  }) | null>
  activeCellColorSyncRef: React.MutableRefObject<() => void>
}

export function useExcelInputStyle({
    shellRef, sheets, fontLibraryReady, workbookRef, activeCellColorSyncRef
}: ExcelInputStyleOptions) {
  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets || !fontLibraryReady) return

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
      const input = editor?.querySelector<HTMLElement>('.luckysheet-cell-input')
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

      isSyncingEditor = true
      try {
        const cell = getExcelCellFromSheet(api, row, column)
        const spans = input && !isExcelInlineStringCell(cell)
          ? input.querySelectorAll<HTMLElement>('span')
          : null
        const isEditorActive = spans && spans.length > 0
          ? isExcelCellEditorBoxActive(inputBox)
          : false

        syncExcelCellEditorLayout(shell, cell, DEFAULT_SPREADSHEET_FONT_SIZE, {
          inner: editor,
          input,
        })
        const colors = resolveExcelCellEditorColors(
          cell,
          document.documentElement.classList.contains('dark'),
        )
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

        if (!isEditorActive && spans && spans.length > 0) {
          spans.forEach((span) => {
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
      if (syncFrame !== null) cancelAnimationFrame(syncFrame)
    }
  }, [sheets, fontLibraryReady])
}
