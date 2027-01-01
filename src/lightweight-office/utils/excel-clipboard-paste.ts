export const EXCEL_IMAGE_PASTE_UNSUPPORTED_HINT =
  '当前电子表格暂不支持直接粘贴剪贴板图片，请使用插入图片功能'

export interface ExcelClipboardPastePayload {
  html: string
  text: string
  hasImage: boolean
}

export interface ClipboardDataLike {
  getData: (type: string) => string
  files?: ArrayLike<{ type?: string }> | null
  items?: ArrayLike<{ type?: string }> | null
}

function clipboardItemHasImageType(types: readonly string[]): boolean {
  for (let i = 0; i < types.length; i += 1) {
    if (types[i].startsWith('image/')) {
      return true
    }
  }
  return false
}

export function isImageOnlyClipboardData(
  clipboardData: ClipboardDataLike | null | undefined,
): boolean {
  if (!clipboardData) {
    return false
  }
  const html = clipboardData.getData('text/html')
  const text = clipboardData.getData('text/plain')
  if (html || text) {
    return false
  }
  const files = clipboardData.files
  if (files && files.length > 0) {
    for (let i = 0; i < files.length; i += 1) {
      const fileType = files[i]?.type
      if (typeof fileType === 'string' && fileType.startsWith('image/')) {
        return true
      }
    }
  }
  const items = clipboardData.items
  if (items && items.length > 0) {
    for (let i = 0; i < items.length; i += 1) {
      const itemType = items[i]?.type
      if (typeof itemType === 'string' && itemType.startsWith('image/')) {
        return true
      }
    }
  }
  return false
}

interface InternalCopyTableData {
  tsv: string
  rawCompareText: string
}

function extractTableCellText(node: Node): string {
  if (node.nodeType === 3) {
    return (node.nodeValue ?? '').replace(/\r\n?/g, '\n')
  }
  if (node.nodeType === 1) {
    const element = node as Element
    if (element.tagName.toUpperCase() === 'BR') {
      return '\n'
    }
    let result = ''
    for (let i = 0; i < element.childNodes.length; i += 1) {
      result += extractTableCellText(element.childNodes[i])
    }
    return result
  }
  return ''
}

function formatTsvCell(value: string): string {
  if (
    value.includes('\t')
    || value.includes('\n')
    || value.includes('\r')
    || value.includes('"')
  ) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

function extractInternalCopyTableData(container: HTMLElement): InternalCopyTableData {
  const rows = container.querySelectorAll('table tr')
  if (rows.length === 0) {
    const fallback = container.textContent ?? ''
    return { tsv: fallback, rawCompareText: fallback }
  }
  const tsvRows: string[] = []
  const rawCells: string[] = []
  for (let r = 0; r < rows.length; r += 1) {
    const cells = rows[r].querySelectorAll('td, th')
    const rowTsvCells: string[] = []
    for (let c = 0; c < cells.length; c += 1) {
      const cellText = extractTableCellText(cells[c])
      rawCells.push(cellText)
      rowTsvCells.push(formatTsvCell(cellText))
    }
    tsvRows.push(rowTsvCells.join('\t'))
  }
  return {
    tsv: tsvRows.join('\n'),
    rawCompareText: rawCells.join(' '),
  }
}

export function extractInternalCopyTableText(container: HTMLElement): string {
  return extractInternalCopyTableData(container).tsv
}

export async function readExcelClipboardForPaste(
  options?: { textOnly?: boolean },
): Promise<ExcelClipboardPastePayload | null> {
  const textOnly = Boolean(options?.textOnly)
  let html = ''
  let text = ''
  let hasImage = false
  let readable = false
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  if (textOnly && clipboard && typeof clipboard.readText === 'function') {
    try {
      text = await clipboard.readText()
      readable = true
    } catch (error) {
      console.debug('[ExcelEditor] clipboard.readText unavailable for textOnly paste:', error)
    }
  }
  if (textOnly && readable && !text && clipboard && typeof clipboard.read === 'function') {
    try {
      const items = await clipboard.read()
      for (const item of items) {
        if (clipboardItemHasImageType(item.types)) {
          hasImage = true
          break
        }
      }
    } catch (error) {
      console.debug('[ExcelEditor] clipboard.read unavailable while checking image clipboard:', error)
    }
  }
  if (!readable && clipboard && typeof clipboard.read === 'function') {
    try {
      const items = await clipboard.read()
      readable = true
      for (const item of items) {
        for (const type of item.types) {
          if (type.startsWith('image/')) {
            hasImage = true
            continue
          }
          try {
            if (!textOnly && type === 'text/html') {
              html += await (await item.getType(type)).text()
            } else if (type === 'text/plain') {
              text += await (await item.getType(type)).text()
            }
          } catch (error) {
            console.debug(`[ExcelEditor] Skipping unreadable clipboard MIME entry (${type}):`, error)
          }
        }
      }
    } catch (error) {
      console.debug('[ExcelEditor] clipboard.read unavailable, falling back to readText:', error)
    }
  }
  if (!readable && !textOnly && clipboard && typeof clipboard.readText === 'function') {
    try {
      text = await clipboard.readText()
      readable = true
    } catch (error) {
      console.debug('[ExcelEditor] clipboard.readText unavailable, checking internal copy buffer:', error)
    }
  }
  const internalCopy = typeof document !== 'undefined'
    ? document.getElementById('fortune-copy-content')
    : null
  const internalHtml = internalCopy?.innerHTML ?? ''
  const internalTable = internalCopy
    ? extractInternalCopyTableData(internalCopy)
    : { tsv: '', rawCompareText: '' }
  const internalText = internalTable.tsv
  if (!html && !hasImage && internalHtml.includes('fortune-copy-action-table')) {
    const normalizedText = text.replace(/\s+/g, ' ').trim()
    const normalizedInternalRaw = internalTable.rawCompareText.replace(/\s+/g, ' ').trim()
    const normalizedInternalTsv = internalText.replace(/\s+/g, ' ').trim()
    if (
      !readable
      || !normalizedText
      || normalizedText === normalizedInternalRaw
      || normalizedText === normalizedInternalTsv
    ) {
      if (!textOnly) {
        html = internalHtml
      }
      if (!text) {
        text = internalText
      }
      readable = true
    }
  }
  if (!readable) {
    return null
  }
  return { html: textOnly ? '' : html, text, hasImage }
}
