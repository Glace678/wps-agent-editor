import type { TableRowBounds } from './table'

export interface SelectionRange {
  start: number
  end: number
}

export interface TableDragCandidate {
  table: HTMLTableElement
  row: HTMLTableRowElement | null
  startCell: HTMLTableCellElement | null
  startRow: HTMLTableRowElement | null
  currentRow: HTMLTableRowElement | null
  startX: number
  startY: number
  selected: boolean
  cachedRows?: HTMLTableRowElement[]
  cachedRowBounds?: TableRowBounds[] | null
}

export interface PendingTableInsertion {
  tableIndex: number
}
