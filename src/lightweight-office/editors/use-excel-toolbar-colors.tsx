import { useEffect } from 'react'
import type { WorkbookInstance } from '@fortune-sheet/react'
import type { Sheet } from '@fortune-sheet/core'
import { applyExcelFontColorToSelection, excelSelectionUsesFontColor, getActiveExcelFontColorTarget, getExcelFontColorCombo, getExcelFontColorCommand, getExcelSheet, isExcelFontColorPickerTrigger, scheduleExcelCanvasRefresh, type ExcelFontColorTarget } from '../utils/excel-color'
import { applyExcelFontColorToEditorTextSelection, captureExcelCellEditorTextRange, getActiveExcelCellEditor, restoreExcelCellEditorTextRange, syncExcelCellEditorFontColor, type ExcelCellEditorTextSelection } from '../utils/excel-cell-editor'

interface ExcelToolbarColorsOptions {
  shellRef: React.RefObject<HTMLDivElement>
  sheets: Sheet[]|null
  fontLibraryReady: boolean
  workbookRef: React.MutableRefObject<(WorkbookInstance & {
    setToolbarWidth?: (width: number | null) => void
    syncViewportSize?: (forceRedraw?: boolean) => void
  }) | null>
  activeCellColorSyncRef: React.MutableRefObject<() => void>
}

export function useExcelToolbarColors({
    shellRef, sheets, fontLibraryReady, workbookRef, activeCellColorSyncRef
}: ExcelToolbarColorsOptions) {
  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets || !fontLibraryReady) return

    type PendingFontColorCommand = {
      color: string | undefined
      target: ExcelFontColorTarget
    }

    let fallbackSnapshot: boolean | null = null
    let richTextRangeSnapshot: ExcelCellEditorTextSelection | null = null
    let triggerSawMouseDown = false
    let pendingCommand: PendingFontColorCommand | null = null
    let pendingResetAfterEdit: PendingFontColorCommand | null = null
    const pendingTimers = new Set<number>()

    const captureCommand = (color: string | undefined): PendingFontColorCommand | null => {
      const api = workbookRef.current
      if (!api) return null
      const target = getActiveExcelFontColorTarget(api)
      return target ? { color, target } : null
    }

    const scheduleFallback = (
      command: PendingFontColorCommand,
      correctingEditorCommit = false,
    ) => {
      const timer = window.setTimeout(() => {
        pendingTimers.delete(timer)
        const api = workbookRef.current
        if (!api) return

        // Let Fortune handle a genuine rich-text selection first. Its collapsed-
        // caret branch is a no-op, so only write the whole cell when nothing changed.
        const sheet = getExcelSheet(api, command.target.sheetId)
        if (!excelSelectionUsesFontColor(api, command.target, command.color, sheet)) {
          applyExcelFontColorToSelection(api, command.target, command.color, sheet)
          scheduleExcelCanvasRefresh(api)
        }
        const editorStillActive = syncExcelCellEditorFontColor(
          shell,
          api,
          command.target,
          command.color,
        )
        if (command.color === undefined && editorStillActive && !correctingEditorCommit) {
          pendingResetAfterEdit = command
          startEditorStateWatch()
        } else if (command.color !== undefined || correctingEditorCommit) {
          pendingResetAfterEdit = null
          stopEditorStateWatch()
        }
        activeCellColorSyncRef.current()
      }, 0)
      pendingTimers.add(timer)
    }

    const scheduleRichTextCorrection = (
      snapshot: ExcelCellEditorTextSelection,
      color: string | undefined,
    ) => {
      const timer = window.setTimeout(() => {
        pendingTimers.delete(timer)
        applyExcelFontColorToEditorTextSelection(shell, snapshot, color)
      }, 0)
      pendingTimers.add(timer)
    }

    const handleFontColorPointer = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return

      const command = getExcelFontColorCommand(target)
      if (command) {
        if (fallbackSnapshot === null) {
          richTextRangeSnapshot = captureExcelCellEditorTextRange(shell)
          fallbackSnapshot = richTextRangeSnapshot === null
        }
        if (richTextRangeSnapshot) {
          restoreExcelCellEditorTextRange(shell, richTextRangeSnapshot)
        }
        if (fallbackSnapshot && !pendingCommand) {
          pendingCommand = captureCommand(command.color)
        }

        if (event.type === 'click') {
          const commandToApply = pendingCommand
          const richTextSelectionToApply = richTextRangeSnapshot
          pendingCommand = null
          fallbackSnapshot = null
          richTextRangeSnapshot = null
          triggerSawMouseDown = false
          if (richTextSelectionToApply) {
            scheduleRichTextCorrection(richTextSelectionToApply, command.color)
          }
          if (commandToApply) scheduleFallback(commandToApply)
        }
        return
      }

      if (isExcelFontColorPickerTrigger(target)) {
        if (event.type === 'mousedown') {
          // Capture before the toolbar takes focus and collapses a rich-text selection.
          richTextRangeSnapshot = captureExcelCellEditorTextRange(shell)
          fallbackSnapshot = richTextRangeSnapshot === null
          triggerSawMouseDown = true
        } else if (!triggerSawMouseDown) {
          // Keyboard activation and programmatic clicks do not emit mousedown.
          richTextRangeSnapshot = captureExcelCellEditorTextRange(shell)
          fallbackSnapshot = richTextRangeSnapshot === null
        }
        if (event.type === 'click') triggerSawMouseDown = false
        return
      }

      if (getExcelFontColorCombo(target)
        && target.closest('.fortune-toolbar-combo-popup')) return

      if (event.type === 'mousedown') {
        fallbackSnapshot = null
        richTextRangeSnapshot = null
        triggerSawMouseDown = false
        pendingCommand = null
      }
    }

    const handleEditorFocusOut = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof Element)
        || !target.matches('.luckysheet-input-box .luckysheet-cell-input')) return
      const resetCommand = pendingResetAfterEdit
      if (!resetCommand) return
      pendingResetAfterEdit = null
      stopEditorStateWatch()
      scheduleFallback(resetCommand, true)
    }

    let editorWasActive = false
    let editorStateWatching = false
    let editorStateFrame: number | null = null
    const stopEditorStateWatch = () => {
      if (!editorStateWatching) return
      editorStateWatching = false
      editorStateObserver.disconnect()
      if (editorStateFrame !== null) {
        cancelAnimationFrame(editorStateFrame)
        editorStateFrame = null
      }
    }
    const probeEditorState = () => {
      editorStateFrame = null
      if (!pendingResetAfterEdit) {
        stopEditorStateWatch()
        return
      }
      const editorIsActive = getActiveExcelCellEditor(shell) !== null
      if (editorWasActive && !editorIsActive) {
        const resetCommand = pendingResetAfterEdit
        pendingResetAfterEdit = null
        stopEditorStateWatch()
        scheduleFallback(resetCommand, true)
      }
      editorWasActive = editorIsActive
    }
    const scheduleEditorStateProbe = () => {
      if (!pendingResetAfterEdit || editorStateFrame !== null) return
      editorStateFrame = requestAnimationFrame(probeEditorState)
    }
    const editorStateObserver = new MutationObserver(scheduleEditorStateProbe)
    const startEditorStateWatch = () => {
      editorWasActive = true
      if (editorStateWatching) return
      editorStateWatching = true
      const target = shell.querySelector<HTMLElement>('.luckysheet-input-box') ?? shell
      editorStateObserver.observe(target, {
        attributes: true,
        attributeFilter: ['style'],
        childList: true,
        subtree: true,
      })
    }

    shell.addEventListener('mousedown', handleFontColorPointer, true)
    shell.addEventListener('click', handleFontColorPointer, true)
    shell.addEventListener('focusout', handleEditorFocusOut, true)

    return () => {
      shell.removeEventListener('mousedown', handleFontColorPointer, true)
      shell.removeEventListener('click', handleFontColorPointer, true)
      shell.removeEventListener('focusout', handleEditorFocusOut, true)
      stopEditorStateWatch()
      for (const timer of pendingTimers) window.clearTimeout(timer)
      pendingTimers.clear()
    }
  }, [sheets, fontLibraryReady])
}
