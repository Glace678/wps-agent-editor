import React, { useEffect, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Table2 } from 'lucide-react'
import type { Editor } from '@superdoc-dev/react'
import type { LanguageCode } from '@/lib/i18n'
import { isImeComposing } from '@/lib/ime'
import { hasOpenModalDialog } from '@/lib/use-modal-dialog'
import { observeDocumentMutations } from './dom-observer'

export interface WordTablePickerProps {
  language: LanguageCode
  onInsertTable: (rows: number, cols: number) => boolean
  onOpenCustomDialog: () => void
  onCloseDropdown: () => void
  onAfterInsert?: () => void
  onAfterCancel?: () => void
}

const GRID_ROWS = 8
const GRID_COLS = 14

interface TablePickerTexts {
  insertTable: string
  moreRowsCols: string
  tableSizeFormat: (rows: number, cols: number) => string
}

const TABLE_PICKER_TEXTS: Record<LanguageCode, TablePickerTexts> = {
  'zh-CN': {
    insertTable: '插入表格',
    moreRowsCols: '更多行列(I)',
    tableSizeFormat: (r, c) => `${r}行 × ${c}列 表格`,
  },
  en: {
    insertTable: 'Insert Table',
    moreRowsCols: 'More Rows/Cols(I)',
    tableSizeFormat: (r, c) => `${r} × ${c} Table`,
  },
  ja: {
    insertTable: '表の挿入',
    moreRowsCols: 'その他の行・列(I)',
    tableSizeFormat: (r, c) => `${r} × ${c} の表`,
  },
  es: {
    insertTable: 'Insertar tabla',
    moreRowsCols: 'Más filas/columnas(I)',
    tableSizeFormat: (r, c) => `Tabla de ${r} × ${c}`,
  },
  pt: {
    insertTable: 'Inserir tabela',
    moreRowsCols: 'Mais linhas/colunas(I)',
    tableSizeFormat: (r, c) => `Tabela ${r} × ${c}`,
  },
  de: {
    insertTable: 'Tabelle einfügen',
    moreRowsCols: 'Weitere Zeilen/Spalten(I)',
    tableSizeFormat: (r, c) => `Tabelle ${r} × ${c}`,
  },
  fr: {
    insertTable: 'Insérer un tableau',
    moreRowsCols: 'Autres lignes/colonnes(I)',
    tableSizeFormat: (r, c) => `Tableau ${r} × ${c}`,
  },
  ru: {
    insertTable: 'Вставить таблицу',
    moreRowsCols: 'Другие строки/столбцы(I)',
    tableSizeFormat: (r, c) => `Таблица ${r} × ${c}`,
  },
  ar: {
    insertTable: 'إدراج جدول',
    moreRowsCols: 'المزيد من الصفوف/الأعمدة (I)',
    tableSizeFormat: (r, c) => `جدول ${r} × ${c}`,
  },
}

export function WordTablePickerMenu({
  language,
  onInsertTable,
  onOpenCustomDialog,
  onCloseDropdown,
  onAfterInsert,
  onAfterCancel,
}: WordTablePickerProps) {
  const [hovered, setHovered] = useState<{ rows: number; cols: number }>({ rows: 0, cols: 0 })
  const [activeCell, setActiveCell] = useState<{ row: number; col: number }>({ row: 1, col: 1 })
  const gridRef = useRef<HTMLDivElement | null>(null)
  const cellRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const texts = TABLE_PICKER_TEXTS[language] ?? TABLE_PICKER_TEXTS.en

  // Focus cell (1, 1) on mount via rAF so keyboard-only users entering the dropdown
  // can immediately navigate with arrow keys without losing focus to document.body.
  useEffect(() => {
    let rafId: number | null = null
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => {
        rafId = null
        cellRefs.current['1-1']?.focus()
      })
    } else {
      cellRefs.current['1-1']?.focus()
    }
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
    }
  }, [])

  const focusCell = (nextRow: number, nextCol: number) => {
    setActiveCell({ row: nextRow, col: nextCol })
    setHovered({ rows: nextRow, cols: nextCol })
    cellRefs.current[`${nextRow}-${nextCol}`]?.focus()
  }

  const handleSelect = (r: number, c: number) => {
    // Only close the dropdown when the insert actually succeeded; on failure keep
    // it open so the user can retry.
    if (onInsertTable(r, c)) {
      onCloseDropdown()
      onAfterInsert?.()
    }
  }

  const handleOpenDialog = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    onCloseDropdown()
    onOpenCustomDialog()
  }

  const titleText = hovered.rows > 0 && hovered.cols > 0
    ? texts.tableSizeFormat(hovered.rows, hovered.cols)
    : texts.insertTable

  return (
    <div
      className="word-table-picker select-none rounded-lg border border-black/15 bg-white p-3 text-[#1f1f1f] shadow-xl dark:border-white/15 dark:bg-[#222222] dark:text-[#eeeeee] dark:shadow-2xl"
      style={{ width: 280 }}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(event) => {
        if (isImeComposing(event) || event.key !== 'Escape') return
        event.preventDefault()
        // If hosted inside SuperDoc's ToolbarDropdown, let SuperDoc's capture-phase
        // handler close the menu; only invoke onCloseDropdown for standalone use.
        const inSuperDocDropdown = Boolean(
          event.currentTarget.closest(
            '.superdoc-dropdown, .toolbar-dropdown, .toolbar-dropdown-menu, .sd-toolbar-dropdown-menu',
          ),
        )
        if (!inSuperDocDropdown) {
          onCloseDropdown()
        }
        onAfterCancel?.()
      }}
    >
      {/* Top Bar: Title */}
      <div className="flex h-7 items-center justify-between gap-2 pb-1.5">
        <span className="text-[13px] font-medium tracking-wide text-black/90 dark:text-white/95">
          {titleText}
        </span>
      </div>

      {/* 8 x 14 Table Grid */}
      <div
        ref={gridRef}
        role="grid"
        aria-label={texts.insertTable}
        className="my-1 flex cursor-pointer flex-col gap-[3px]"
        onPointerLeave={() => {
          if (typeof document !== 'undefined' && gridRef.current?.contains(document.activeElement)) {
            setHovered({ rows: activeCell.row, cols: activeCell.col })
          } else {
            setHovered({ rows: 0, cols: 0 })
          }
        }}
      >
        {Array.from({ length: GRID_ROWS }, (_, rowIndex) => {
          const row = rowIndex + 1
          return (
            <div
              key={row}
              role="row"
              className="grid"
              style={{ gridTemplateColumns: `repeat(${GRID_COLS}, 15px)`, gap: '3px' }}
            >
              {Array.from({ length: GRID_COLS }, (_, colIndex) => {
                const col = colIndex + 1
                const isSelected = row <= hovered.rows && col <= hovered.cols
                const isActiveCell = row === activeCell.row && col === activeCell.col
                return (
                  <button
                    ref={(node) => { cellRefs.current[`${row}-${col}`] = node }}
                    key={`${row}-${col}`}
                    type="button"
                    role="gridcell"
                    tabIndex={isActiveCell ? 0 : -1}
                    aria-selected={isSelected}
                    aria-label={texts.tableSizeFormat(row, col)}
                    data-row={row}
                    data-col={col}
                    data-selected={isSelected ? 'true' : 'false'}
                    className="word-table-picker__cell h-[15px] w-[15px] rounded-[2px] p-0 transition-colors duration-75 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onPointerEnter={() => setHovered({ rows: row, cols: col })}
                    onFocus={() => {
                      setActiveCell({ row, col })
                      setHovered({ rows: row, cols: col })
                    }}
                    onClick={() => handleSelect(row, col)}
                    onKeyDown={(event) => {
                      if (isImeComposing(event)) return
                      let nextRow = row
                      let nextCol = col
                      if (event.key === 'ArrowRight') nextCol = Math.min(GRID_COLS, col + 1)
                      else if (event.key === 'ArrowLeft') nextCol = Math.max(1, col - 1)
                      else if (event.key === 'ArrowDown') nextRow = Math.min(GRID_ROWS, row + 1)
                      else if (event.key === 'ArrowUp') nextRow = Math.max(1, row - 1)
                      else if (event.key === 'Home') { nextCol = 1; if (event.ctrlKey) nextRow = 1 }
                      else if (event.key === 'End') { nextCol = GRID_COLS; if (event.ctrlKey) nextRow = GRID_ROWS }
                      else return
                      event.preventDefault()
                      event.stopPropagation()
                      focusCell(nextRow, nextCol)
                    }}
                  />
                )
              })}
            </div>
          )
        })}
      </div>

      {/* Footer: 更多行列(I) */}
      <div className="mt-2 border-t border-black/10 pt-2 dark:border-white/10">
        <button
          type="button"
          className="flex h-7 w-full items-center gap-2 rounded px-1.5 text-[12px] text-black/85 outline-none transition-colors hover:bg-black/5 focus-visible:ring-2 focus-visible:ring-ring active:bg-blue-600/15 active:text-blue-700 dark:text-white/90 dark:hover:bg-white/10 dark:active:bg-blue-600/25 dark:active:text-blue-300"
          onClick={handleOpenDialog}
        >
          <div className="flex h-4 w-4 items-center justify-center text-blue-600 dark:text-blue-400">
            <Table2 className="h-3.5 w-3.5" />
          </div>
          <span>{texts.moreRowsCols}</span>
        </button>
      </div>
    </div>
  )
}

export interface InstallWordTablePickerOptions {
  language: LanguageCode
  getEditor: () => Editor | null
  onOpenCustomDialog: () => void
}

export function closeSuperdocDropdown(): void {
  // SuperDoc's ToolbarDropdown outside-click handler requires
  // `event.target instanceof Element` — dispatching on `document` fails that
  // check and leaves the dropdown stuck open. Dispatching `pointerdown` on
  // `document.body` closes the dropdown immediately without triggering
  // Escape's `focusTrigger()` steal back onto the toolbar button.
  if (typeof document === 'undefined') return
  const target = document.body ?? document.documentElement
  target?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }))
}

export function installWordTablePicker(options: InstallWordTablePickerOptions): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}

  const activeRoots = new Map<HTMLElement, Root>()
  let disposed = false
  let pendingFocusRafId: number | null = null

  const restoreEditorFocus = () => {
    if (disposed || hasOpenModalDialog()) return
    const editor = options.getEditor()
    if (!editor) return
    const editorRecord = editor as unknown as {
      isDestroyed?: boolean
      commands?: { focus?: () => unknown }
      view?: { focus?: () => void; isDestroyed?: boolean; dom?: HTMLElement | null }
    }
    if (editorRecord.isDestroyed) return
    if (editorRecord.view?.isDestroyed) return
    if (editorRecord.view?.dom && !editorRecord.view.dom.isConnected) return
    try {
      if (typeof editorRecord.commands?.focus === 'function') {
        editorRecord.commands.focus()
      } else {
        editorRecord.view?.focus?.()
      }
    } catch (err) {
      console.warn('[WordTablePicker] restore focus failed:', err)
    }
  }

  const scheduleEditorFocus = () => {
    if (disposed) return
    if (typeof requestAnimationFrame === 'function') {
      if (pendingFocusRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingFocusRafId)
      }
      pendingFocusRafId = requestAnimationFrame(() => {
        pendingFocusRafId = null
        restoreEditorFocus()
      })
    } else {
      queueMicrotask(restoreEditorFocus)
    }
  }

  const decorate = (wrapper: HTMLElement) => {
    if (wrapper.dataset.wordTablePickerReady === 'true') return
    wrapper.dataset.wordTablePickerReady = 'true'

    // Adjust parent dropdown menu container
    const parentMenu = wrapper.closest<HTMLElement>('.sd-toolbar-dropdown-menu, .toolbar-dropdown-menu')
    if (parentMenu) {
      parentMenu.style.setProperty('min-width', '280px', 'important')
      parentMenu.style.setProperty('max-width', '320px', 'important')
      parentMenu.style.setProperty('padding', '0', 'important')
      parentMenu.style.setProperty('background', 'transparent', 'important')
      parentMenu.style.setProperty('border', 'none', 'important')
      parentMenu.style.setProperty('box-shadow', 'none', 'important')
    }

    // Clear built-in elements and mount React component
    wrapper.innerHTML = ''
    wrapper.style.padding = '0'
    wrapper.style.margin = '0'
    wrapper.style.display = 'block'
    wrapper.style.background = 'transparent'

    const root = createRoot(wrapper)
    activeRoots.set(wrapper, root)

    const handleInsert = (rows: number, cols: number): boolean => {
      const editor = options.getEditor()
      if (!editor) return false
      try {
        if (typeof (editor.commands as Record<string, unknown>)?.insertTable === 'function') {
          return Boolean((editor.commands as Record<string, (args: { rows: number; cols: number }) => boolean>).insertTable({ rows, cols }))
        }
        if (typeof (editor as unknown as { chain?: () => { insertTable?: (args: { rows: number; cols: number }) => { run: () => boolean } } }).chain === 'function') {
          return Boolean((editor as unknown as { chain: () => { insertTable: (args: { rows: number; cols: number }) => { run: () => boolean } } }).chain().insertTable({ rows, cols }).run())
        }
      } catch (err) {
        console.warn('[WordTablePicker] insertTable failed:', err)
      }
      return false
    }

    root.render(
      <WordTablePickerMenu
        language={options.language}
        onInsertTable={handleInsert}
        onOpenCustomDialog={options.onOpenCustomDialog}
        onCloseDropdown={closeSuperdocDropdown}
        onAfterInsert={scheduleEditorFocus}
        onAfterCancel={scheduleEditorFocus}
      />,
    )
  }

  const deferUnmountRoot = (root: Root) => {
    queueMicrotask(() => {
      try {
        root.unmount()
      } catch {
        // ignore unmount races
      }
    })
  }

  // The grid wrapper only exists inside an open table dropdown. Coalescing the
  // document-wide query avoids a querySelectorAll per ProseMirror mutation.
  const scan = () => {
    // Release React roots whose wrapper was removed from the DOM so memory and
    // stale state do not linger until full dispose.
    for (const [wrapper, root] of [...activeRoots]) {
      if (!wrapper.isConnected) {
        activeRoots.delete(wrapper)
        deferUnmountRoot(root)
      }
    }
    document.querySelectorAll<HTMLElement>('.toolbar-table-grid-wrapper').forEach(decorate)
  }

  const disposeObserver = observeDocumentMutations(scan)
  return () => {
    disposed = true
    if (pendingFocusRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingFocusRafId)
      pendingFocusRafId = null
    }
    disposeObserver()
    const roots = [...activeRoots.values()]
    activeRoots.clear()
    for (const root of roots) deferUnmountRoot(root)
  }
}
