/**
 * Rows that belong directly to this table's own sections, excluding rows inside
 * nested tables, so outer-table selection/cleanup never reaches inner rows.
 */
export function getDirectRows(table: HTMLTableElement): HTMLTableRowElement[] {
  const rows: HTMLTableRowElement[] = []
  for (const child of Array.from(table.children)) {
    if (child.tagName !== 'TBODY' && child.tagName !== 'THEAD' && child.tagName !== 'TFOOT') continue
    for (const row of Array.from(child.children)) {
      if (row instanceof HTMLTableRowElement) rows.push(row)
    }
  }
  return rows
}

export function markTableRowInsertTarget(
  previous: HTMLTableRowElement | null,
  next: HTMLTableRowElement | null,
): void {
  if (previous && previous !== next) {
    previous.removeAttribute('data-notepad-row-insert-after')
  }
  if (next) next.setAttribute('data-notepad-row-insert-after', 'true')
}

export interface TableRowBounds {
  row: HTMLTableRowElement
  top: number
  bottom: number
}

export function markTableSelected(
  previous: HTMLTableElement | null,
  next: HTMLTableElement | null,
): void {
  if (previous && previous !== next) {
    if (previous.hasAttribute('data-notepad-table-selected')) {
      previous.removeAttribute('data-notepad-table-selected')
    }
    if (previous.hasAttribute('aria-selected')) {
      previous.removeAttribute('aria-selected')
    }
  }
  if (next) {
    if (next.getAttribute('data-notepad-table-selected') !== 'true') {
      next.setAttribute('data-notepad-table-selected', 'true')
    }
    if (next.getAttribute('aria-selected') !== 'true') {
      next.setAttribute('aria-selected', 'true')
    }
  }
}

export function clearTableRowSelection(table: HTMLTableElement | null): void {
  if (!table) return
  // Only clear selection on rows owned by this table, never nested-table rows.
  for (const row of getDirectRows(table)) {
    row.removeAttribute('data-notepad-row-selected')
  }
}

export function markTableRowRangeSelected(
  table: HTMLTableElement,
  start: HTMLTableRowElement | null,
  end: HTMLTableRowElement | null,
  cachedRows?: readonly HTMLTableRowElement[],
): void {
  const rows = cachedRows ?? getDirectRows(table)
  const startIndex = start ? rows.indexOf(start) : -1
  const endIndex = end ? rows.indexOf(end) : -1
  if (startIndex < 0 || endIndex < 0) return

  const first = Math.min(startIndex, endIndex)
  const last = Math.max(startIndex, endIndex)
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    const shouldSelect = i >= first && i <= last
    if (shouldSelect) {
      if (row.getAttribute('data-notepad-row-selected') !== 'true') {
        row.setAttribute('data-notepad-row-selected', 'true')
      }
    } else if (row.hasAttribute('data-notepad-row-selected')) {
      row.removeAttribute('data-notepad-row-selected')
    }
  }
  const allRowsSelected = first === 0 && last === rows.length - 1
  markTableSelected(table, allRowsSelected ? table : null)
}

export function measureTableRowBounds(
  table: HTMLTableElement,
  cachedRows?: readonly HTMLTableRowElement[],
): TableRowBounds[] {
  const rows = cachedRows ?? getDirectRows(table)
  return rows.map((row) => {
    const rect = row.getBoundingClientRect()
    return { row, top: rect.top, bottom: rect.bottom }
  })
}

export function tableRowAtCachedPoint(
  bounds: readonly TableRowBounds[],
  clientY: number,
): HTMLTableRowElement | null {
  for (let i = 0; i < bounds.length; i += 1) {
    const entry = bounds[i]
    if (clientY >= entry.top && clientY <= entry.bottom) {
      return entry.row
    }
  }
  return null
}

export function tableRowAtPoint(
  table: HTMLTableElement,
  clientY: number,
): HTMLTableRowElement | null {
  const rows = getDirectRows(table)
  return rows.find((row) => {
    const rect = row.getBoundingClientRect()
    return clientY >= rect.top && clientY <= rect.bottom
  }) ?? null
}

interface CellSpan {
  cell: HTMLTableCellElement
  left: number
  right: number
  bottom: number
}

/** Span coordinates are section-local and use exclusive right and bottom edges. */
function sectionLayout(section: HTMLTableSectionElement, insertion?: number) {
  let width = 0
  let active: CellSpan[] = []
  const crossing: CellSpan[] = []
  for (const [r, row] of Array.from(section.rows).entries()) {
    active = active.filter((span) => span.bottom > r).sort((a, b) => a.left - b.left)
    let col = 0
    for (const cell of Array.from(row.cells)) {
      for (const span of active) {
        if (col + cell.colSpan <= span.left) break
        if (col < span.right) col = span.right
      }
      const right = col + cell.colSpan
      const bottom = cell.rowSpan === 0 ? Infinity : r + cell.rowSpan
      const span = { cell, left: col, right, bottom }
      if (bottom > r + 1) active.push(span)
      if (insertion !== undefined && r < insertion && bottom > insertion) crossing.push(span)
      col = right
      width = Math.max(width, col)
    }
  }
  return { width, crossing }
}

export function insertTableRowAfter(row: HTMLTableRowElement): HTMLTableRowElement | null {
  const table = row.closest('table')
  const section = row.parentElement
  if (!table || !(section instanceof HTMLTableSectionElement)) return null
  const afterHeader = section.tagName === 'THEAD'
  const target = afterHeader ? table.tBodies[0] ?? table.createTBody() : section
  const insertion = afterHeader ? 0 : row.sectionRowIndex + 1
  const { width, crossing } = sectionLayout(target, insertion)
  let gridWidth = Math.max(1, width)
  for (const other of Array.from(table.children)) {
    if (other !== target && other instanceof HTMLTableSectionElement) {
      gridWidth = Math.max(gridWidth, sectionLayout(other).width)
    }
  }
  const movesExistingRows = insertion < target.rows.length
  const inserted = target.insertRow(insertion)
  let occupied = 0
  for (const { cell, left, right } of crossing) {
    occupied += right - left
    if (movesExistingRows && cell.rowSpan > 0) cell.rowSpan++
  }
  for (let i = occupied; i < gridWidth; i++) {
    inserted.insertCell().append(document.createElement('br'))
  }
  return inserted
}
