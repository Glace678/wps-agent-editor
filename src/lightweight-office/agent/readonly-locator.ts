import type { WorkbookInstance } from '@fortune-sheet/react'
import type { SuperDocInstance } from '@superdoc-dev/react'
import { isSamePath } from '@/lib/path'
import { getFileGrantId } from '@/platform/grants'
import { useEditorStore } from '@/stores/editor.store'
import { useFileSessionStore } from '@/stores/file-session.store'
import type {
  DocVersionKey,
  DocumentLocateTarget,
  LocateErrorCode,
  PdfDocumentBridgeAdapter,
  StableNodeRef,
} from '@/types/document'
import type { PdfNormalizedRect } from '../pdf/mupdf-protocol'
import { formatA1Ref, parseA1Range } from './excel-document-ops'
import { collectWordBlocks } from './word-document-ops'

export type { DocVersionKey, LocateErrorCode, StableNodeRef }

export interface ReadonlyLocateRequest {
  filePath: string
  grantId?: string
  expectedVersion?: DocVersionKey
  stableRef?: StableNodeRef
  fallback?: {
    blockIndex?: number
    page?: number
    bbox?: PdfNormalizedRect
    sheet?: string
    range?: string
    searchText?: string
  }
  activateTabIfOpen?: boolean
}

export interface ReadonlyLocateResult {
  ok: boolean
  errorCode?: LocateErrorCode
  message?: string
  resolvedVersion?: DocVersionKey
  resolvedAnchor?: StableNodeRef
}

export interface ReadonlyDocumentLocator {
  locate: (request: ReadonlyLocateRequest) => Promise<ReadonlyLocateResult>
}

export interface ReadonlyLocatorBridgeSnapshot {
  kind: 'word' | 'excel' | 'pdf' | 'presentation' | 'text' | 'none'
  filePath: string | null
  superdoc: SuperDocInstance | null
  workbook: WorkbookInstance | null
  pdfAdapter: PdfDocumentBridgeAdapter | null
  pdfText: string
  plainText: string
  codeEditorText?: string
  codeEditorLineCount?: number
}

export interface ReadonlyDocumentLocatorDeps {
  getGrantId?: (filePath: string) => string | undefined
  getOpenFiles?: () => string[]
  getActiveState?: () => ReadonlyLocatorBridgeSnapshot
  getDocVersion?: () => DocVersionKey
  activateOpenTab?: (filePath: string) => Promise<void> | void
  locateActive?: (target: DocumentLocateTarget) => Promise<boolean>
}

interface DefaultBridgeProvider {
  getActiveState: () => ReadonlyLocatorBridgeSnapshot
  getDocVersion: () => DocVersionKey
  locateActive: (target: DocumentLocateTarget) => Promise<boolean>
}

let defaultBridgeProvider: DefaultBridgeProvider | null = null

export function registerReadonlyLocatorBridgeProvider(provider: DefaultBridgeProvider): void {
  defaultBridgeProvider = provider
}

export function formatDocVersionKey(version: DocVersionKey): string {
  const parts = [`g${version.documentGeneration}`, `r${version.revision}`]
  if (version.fileLen !== undefined) {
    parts.push(`len${version.fileLen}`)
  }
  if (version.modifiedNanos !== undefined) {
    parts.push(`mtime${String(version.modifiedNanos)}`)
  }
  return parts.join(':')
}

export function docVersionMatches(
  current: DocVersionKey,
  expected: DocVersionKey | string,
): boolean {
  if (typeof expected === 'string') {
    const trimmed = expected.trim()
    if (!trimmed) {
      return false
    }
    if (trimmed === formatDocVersionKey(current)) {
      return true
    }
    return trimmed === `g${current.documentGeneration}:r${current.revision}`
  }
  if (current.documentGeneration !== expected.documentGeneration) {
    return false
  }
  if (current.revision !== expected.revision) {
    return false
  }
  if (expected.fileLen !== undefined && current.fileLen !== expected.fileLen) {
    return false
  }
  if (
    expected.modifiedNanos !== undefined
    && String(current.modifiedNanos ?? '') !== String(expected.modifiedNanos)
  ) {
    return false
  }
  return true
}

function isValidNormalizedRect(rect: PdfNormalizedRect): boolean {
  return (
    Number.isFinite(rect.x)
    && Number.isFinite(rect.y)
    && Number.isFinite(rect.width)
    && Number.isFinite(rect.height)
    && rect.x >= 0
    && rect.x <= 1
    && rect.y >= 0
    && rect.y <= 1
    && rect.width > 0
    && rect.height > 0
  )
}

function isStructuredPmDoc(doc: unknown): boolean {
  if (!doc || typeof doc !== 'object') {
    return false
  }
  const candidate = doc as { childCount?: unknown; forEach?: unknown }
  return typeof candidate.childCount === 'number' && typeof candidate.forEach === 'function'
}

function resolveWordTarget(
  snapshot: ReadonlyLocatorBridgeSnapshot,
  request: ReadonlyLocateRequest,
  version: DocVersionKey,
): { ok: true; target: DocumentLocateTarget; anchor: StableNodeRef } | ReadonlyLocateResult {
  const ref = request.stableRef
  const fb = request.fallback
  const blockIndex = ref?.blockIndex ?? fb?.blockIndex
  const tableIndex = ref?.tableIndex
  const sectionHeading = ref?.sectionHeading?.trim()
  const searchText = fb?.searchText?.trim()
  const occurrence = ref?.occurrence

  const hasWordCoord =
    blockIndex !== undefined
    || tableIndex !== undefined
    || Boolean(sectionHeading)
    || Boolean(searchText)
  if (!hasWordCoord) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_TARGET',
      resolvedVersion: version,
      message: 'Word locate requires blockIndex, tableIndex, sectionHeading, or searchText',
    }
  }

  const activeEditor = snapshot.superdoc?.activeEditor as
    | { state?: { doc?: { textContent?: string } } }
    | undefined
  const pmDoc = activeEditor?.state?.doc
  if (!pmDoc) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      resolvedVersion: version,
      message: 'Word editor document is not ready',
    }
  }

  if (isStructuredPmDoc(pmDoc)) {
    const blocks = collectWordBlocks(pmDoc)
    if (sectionHeading) {
      const heading = blocks.find(
        (b) => b.kind === 'heading' && b.text.toLowerCase().includes(sectionHeading.toLowerCase()),
      )
      if (!heading) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          resolvedVersion: version,
          message: `Word section heading not found: "${sectionHeading}"`,
        }
      }
      return {
        ok: true,
        target: {
          filePath: request.filePath,
          engine: 'superdoc',
          blockIndex: heading.blockIndex,
          searchText: heading.text,
        },
        anchor: {
          kind: 'word-heading',
          blockIndex: heading.blockIndex,
          sectionHeading: heading.text,
        },
      }
    }

    if (tableIndex !== undefined) {
      const targetIdx = Math.floor(tableIndex)
      const table = blocks.find((b) => b.kind === 'table' && b.tableIndex === targetIdx)
      if (!table) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          resolvedVersion: version,
          message: `Word table #${targetIdx} not found`,
        }
      }
      return {
        ok: true,
        target: {
          filePath: request.filePath,
          engine: 'superdoc',
          blockIndex: table.blockIndex,
          searchText: table.text.slice(0, 120) || undefined,
        },
        anchor: {
          kind: 'word-table',
          blockIndex: table.blockIndex,
          tableIndex: table.tableIndex,
        },
      }
    }

    if (blockIndex !== undefined) {
      if (!Number.isInteger(blockIndex) || blockIndex < 1 || blockIndex > blocks.length) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          resolvedVersion: version,
          message: `Word blockIndex ${blockIndex} is out of range (1..${blocks.length})`,
        }
      }
      const block = blocks[blockIndex - 1]
      if (searchText && !block.text.toLowerCase().includes(searchText.toLowerCase())) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          resolvedVersion: version,
          message: `Word block P${blockIndex} does not contain "${searchText}"`,
        }
      }
      return {
        ok: true,
        target: {
          filePath: request.filePath,
          engine: 'superdoc',
          blockIndex: block.blockIndex,
          searchText: searchText ?? (block.text.slice(0, 120) || undefined),
        },
        anchor: {
          kind: 'word-block',
          blockIndex: block.blockIndex,
        },
      }
    }

    if (searchText) {
      const matches = blocks.filter((b) =>
        b.text.toLowerCase().includes(searchText.toLowerCase()),
      )
      const targetOccurrence = occurrence !== undefined ? Math.floor(occurrence) : 1
      if (targetOccurrence < 1 || targetOccurrence > matches.length) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          resolvedVersion: version,
          message: `Word text "${searchText}" (occurrence ${targetOccurrence}) not found`,
        }
      }
      const matched = matches[targetOccurrence - 1]
      return {
        ok: true,
        target: {
          filePath: request.filePath,
          engine: 'superdoc',
          blockIndex: matched.blockIndex,
          searchText,
        },
        anchor: {
          kind: 'word-block',
          blockIndex: matched.blockIndex,
          occurrence: targetOccurrence,
        },
      }
    }
  }

  const rawText = pmDoc.textContent ?? ''
  if (searchText && !rawText.toLowerCase().includes(searchText.toLowerCase())) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      resolvedVersion: version,
      message: `Word text "${searchText}" not found`,
    }
  }
  if (blockIndex !== undefined && (!Number.isInteger(blockIndex) || blockIndex < 1)) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      resolvedVersion: version,
      message: `Invalid Word blockIndex: ${blockIndex}`,
    }
  }
  return {
    ok: true,
    target: {
      filePath: request.filePath,
      engine: 'superdoc',
      ...(blockIndex !== undefined ? { blockIndex } : {}),
      ...(searchText ? { searchText } : {}),
    },
    anchor: {
      kind: 'word-block',
      ...(blockIndex !== undefined ? { blockIndex } : {}),
    },
  }
}

function resolveExcelTarget(
  snapshot: ReadonlyLocatorBridgeSnapshot,
  request: ReadonlyLocateRequest,
  version: DocVersionKey,
): { ok: true; target: DocumentLocateTarget; anchor: StableNodeRef } | ReadonlyLocateResult {
  const ref = request.stableRef
  const fb = request.fallback
  const rawRange = ref?.range ?? fb?.range
  const parsedRange = typeof rawRange === 'string' && rawRange.trim().length > 0
    ? parseA1Range(rawRange)
    : null
  if (typeof rawRange === 'string' && rawRange.trim().length > 0 && !parsedRange) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      resolvedVersion: version,
      message: `Invalid Excel A1 range: "${rawRange}"`,
    }
  }

  const requestedSheet = (ref?.sheet ?? fb?.sheet ?? parsedRange?.sheet)?.trim()
  const row = parsedRange?.startRow ?? ref?.row
  const col = parsedRange?.startCol ?? ref?.col
  const endRow = parsedRange?.endRow ?? row
  const endCol = parsedRange?.endCol ?? col
  const hasExcelCoord =
    Boolean(requestedSheet)
    || parsedRange !== null
    || (row !== undefined && col !== undefined)

  if (!hasExcelCoord) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_TARGET',
      resolvedVersion: version,
      message: 'Excel locate requires sheet, range, or row/col coordinates',
    }
  }

  if (!snapshot.workbook) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      resolvedVersion: version,
      message: 'Excel workbook is not ready',
    }
  }

  const allSheets = typeof snapshot.workbook.getAllSheets === 'function'
    ? snapshot.workbook.getAllSheets()
    : []
  let resolvedSheetName = requestedSheet
  if (requestedSheet) {
    const matchedSheet = allSheets.find(
      (s) => s.name?.toLowerCase() === requestedSheet.toLowerCase(),
    )
    if (!matchedSheet) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        resolvedVersion: version,
        message: `Excel sheet not found: "${requestedSheet}"`,
      }
    }
    resolvedSheetName = matchedSheet.name
  } else {
    const active = allSheets.find((s) => Number(s.status) === 1) ?? allSheets[0]
    resolvedSheetName = active?.name
  }

  const hasCell = typeof row === 'number' && typeof col === 'number'
  const cellRef = hasCell ? formatA1Ref(row, col) : undefined
  const rangeRef = parsedRange?.rangeRef ?? cellRef
  const target: DocumentLocateTarget = {
    filePath: request.filePath,
    engine: 'excel',
    position: {
      ...(resolvedSheetName ? { sheet: resolvedSheetName } : {}),
      ...(hasCell ? { row, col, ref: cellRef } : {}),
    },
    ...(hasCell && endRow !== undefined && endCol !== undefined
      ? {
          range: {
            start: {
              ...(resolvedSheetName ? { sheet: resolvedSheetName } : {}),
              row,
              col,
              ref: formatA1Ref(row, col),
            },
            end: {
              ...(resolvedSheetName ? { sheet: resolvedSheetName } : {}),
              row: endRow,
              col: endCol,
              ref: formatA1Ref(endRow, endCol),
            },
          },
        }
      : {}),
  }

  return {
    ok: true,
    target,
    anchor: {
      kind: parsedRange && parsedRange.rangeRef.includes(':') ? 'excel-range' : 'excel-cell',
      ...(resolvedSheetName ? { sheet: resolvedSheetName } : {}),
      ...(rangeRef ? { range: rangeRef } : {}),
      ...(hasCell ? { row, col } : {}),
    },
  }
}

function isValidPdfPageNumber(page: number, knownPageCount: number | undefined): boolean {
  if (!Number.isInteger(page) || page < 1) {
    return false
  }
  if (knownPageCount !== undefined && knownPageCount > 0 && page > knownPageCount) {
    return false
  }
  return true
}

function parsePdfSearchResultPage(rawContent: string, searchText: string): number | null {
  if (!rawContent || !searchText) {
    return null
  }
  const normalized = rawContent.replace(/\r\n?/g, '\n')
  const searchLower = searchText.toLowerCase()
  const firstNewlineIndex = normalized.indexOf('\n')
  const firstLine = firstNewlineIndex >= 0 ? normalized.slice(0, firstNewlineIndex) : normalized

  const isSearchHeader =
    /^\[PDF Search ".*": \d+ matching page\(s\)[^\n]*\]$/.test(firstLine)
    || (firstLine.startsWith('[PDF Search "') && firstLine.endsWith(']'))

  let body = normalized
  if (isSearchHeader) {
    if (/^\[PDF Search ".*": 0 matching page\(s\)[^\n]*\]$/.test(firstLine)) {
      return null
    }
    if (firstNewlineIndex < 0) {
      return null
    }
    body = normalized.slice(firstNewlineIndex + 1).replace(/^\n+/, '')
    if (!body) {
      return null
    }
  }

  const separatorPattern = /^--- Page (\d+)(?:\s*\/\s*\d+)? ---$/gm
  const separators: Array<{ page: number; index: number; bodyStart: number }> = []
  let match = separatorPattern.exec(body)
  while (match !== null) {
    separators.push({
      page: Number.parseInt(match[1], 10),
      index: match.index,
      bodyStart: match.index + match[0].length,
    })
    match = separatorPattern.exec(body)
  }

  if (separators.length > 0) {
    for (let i = 0; i < separators.length; i += 1) {
      const current = separators[i]
      const nextIndex = i + 1 < separators.length ? separators[i + 1].index : body.length
      const pageBody = body.slice(current.bodyStart, nextIndex)
      if (
        Number.isInteger(current.page)
        && current.page >= 1
        && pageBody.toLowerCase().includes(searchLower)
      ) {
        return current.page
      }
    }
    return null
  }

  let plainBody = body
  if (!isSearchHeader && firstLine.startsWith('[PDF Document:') && firstLine.endsWith(']')) {
    if (firstNewlineIndex < 0) {
      return null
    }
    plainBody = normalized.slice(firstNewlineIndex + 1).replace(/^\n+/, '')
  }

  if (!plainBody || !plainBody.toLowerCase().includes(searchLower)) {
    return null
  }
  return 1
}

async function resolvePdfPageBySearch(
  adapter: PdfDocumentBridgeAdapter,
  searchText: string,
  knownPageCount: number | undefined,
): Promise<number | null> {
  if (typeof adapter.searchMatches === 'function') {
    const matches = await adapter.searchMatches(searchText, { maxMatches: 1 })
    if (!Array.isArray(matches) || matches.length === 0) {
      return null
    }
    const firstPage = matches[0].page
    if (!isValidPdfPageNumber(firstPage, knownPageCount)) {
      return null
    }
    return firstPage
  }

  if (typeof adapter.readDocumentStructured === 'function') {
    const structured = await adapter.readDocumentStructured({ search: searchText })
    if (!structured.success || structured.code === 'NOT_FOUND') {
      return null
    }
    const parsedPage = parsePdfSearchResultPage(structured.content, searchText)
    if (parsedPage === null || !isValidPdfPageNumber(parsedPage, knownPageCount)) {
      return null
    }
    return parsedPage
  }

  const matchedText = await adapter.readDocument({ search: searchText })
  const parsedPage = parsePdfSearchResultPage(matchedText, searchText)
  if (parsedPage === null || !isValidPdfPageNumber(parsedPage, knownPageCount)) {
    return null
  }
  return parsedPage
}

async function resolvePdfTarget(
  snapshot: ReadonlyLocatorBridgeSnapshot,
  request: ReadonlyLocateRequest,
  version: DocVersionKey,
): Promise<{ ok: true; target: DocumentLocateTarget; anchor: StableNodeRef } | ReadonlyLocateResult> {
  const ref = request.stableRef
  const fb = request.fallback
  const page = ref?.page ?? fb?.page
  const bbox = ref?.bbox ?? fb?.bbox
  const searchText = fb?.searchText?.trim()

  if (page === undefined && !bbox && !searchText) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_TARGET',
      resolvedVersion: version,
      message: 'PDF locate requires page, bbox, or searchText',
    }
  }
  if (bbox && !isValidNormalizedRect(bbox)) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_TARGET',
      resolvedVersion: version,
      message: 'PDF bbox must contain finite normalized coordinates in [0, 1]',
    }
  }

  const knownPageCount = typeof snapshot.pdfAdapter?.getPageCount === 'function'
    ? snapshot.pdfAdapter.getPageCount()
    : undefined

  let resolvedPage = page
  if (resolvedPage !== undefined) {
    if (!Number.isInteger(resolvedPage) || resolvedPage < 1) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        resolvedVersion: version,
        message: `Invalid PDF page number: ${resolvedPage}`,
      }
    }
    if (knownPageCount !== undefined && knownPageCount > 0 && resolvedPage > knownPageCount) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        resolvedVersion: version,
        message: `PDF page ${resolvedPage} exceeds total page count ${knownPageCount}`,
      }
    }
  } else if (searchText) {
    if (snapshot.pdfAdapter) {
      const matchedPage = await resolvePdfPageBySearch(
        snapshot.pdfAdapter,
        searchText,
        knownPageCount,
      )
      if (matchedPage === null) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          resolvedVersion: version,
          message: `PDF text not found: "${searchText}"`,
        }
      }
      resolvedPage = matchedPage
    } else if (snapshot.pdfText.toLowerCase().includes(searchText.toLowerCase())) {
      resolvedPage = 1
    } else {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        resolvedVersion: version,
        message: `PDF text not found: "${searchText}"`,
      }
    }
  } else {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_TARGET',
      resolvedVersion: version,
      message: 'PDF bbox locate also requires a valid 1-based page number',
    }
  }

  return {
    ok: true,
    target: {
      filePath: request.filePath,
      engine: 'pdf',
      position: { page: resolvedPage },
      ...(searchText ? { searchText } : {}),
    },
    anchor: {
      kind: bbox ? 'pdf-rect' : 'pdf-page',
      page: resolvedPage,
      ...(bbox ? { bbox } : {}),
    },
  }
}

function resolveTextTarget(
  snapshot: ReadonlyLocatorBridgeSnapshot,
  request: ReadonlyLocateRequest,
  version: DocVersionKey,
): { ok: true; target: DocumentLocateTarget; anchor: StableNodeRef } | ReadonlyLocateResult {
  const ref = request.stableRef
  const fb = request.fallback
  const line = ref?.line ?? fb?.blockIndex
  const column = ref?.column ?? 1
  const searchText = fb?.searchText?.trim()
  if (line === undefined && !searchText) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_TARGET',
      resolvedVersion: version,
      message: 'Text locate requires line or searchText',
    }
  }
  const content = snapshot.codeEditorText ?? snapshot.plainText
  const lines = content.split('\n')
  const totalLines = snapshot.codeEditorLineCount ?? lines.length

  if (line !== undefined) {
    if (!Number.isInteger(line) || line < 1 || line > Math.max(1, totalLines)) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        resolvedVersion: version,
        message: `Line ${line} is out of range (1..${totalLines})`,
      }
    }
    return {
      ok: true,
      target: {
        filePath: request.filePath,
        engine: snapshot.codeEditorText !== undefined ? 'monaco' : 'text',
        position: { line, column },
        ...(searchText ? { searchText } : {}),
      },
      anchor: {
        kind: 'text-line',
        line,
        column,
      },
    }
  }

  const idx = content.indexOf(searchText ?? '')
  if (idx < 0) {
    return {
      ok: false,
      errorCode: 'NOT_FOUND',
      resolvedVersion: version,
      message: `Text not found: "${searchText}"`,
    }
  }
  const beforeLines = content.slice(0, idx).split('\n')
  const matchedLine = beforeLines.length
  const matchedCol = (beforeLines[beforeLines.length - 1]?.length ?? 0) + 1
  return {
    ok: true,
    target: {
      filePath: request.filePath,
      engine: snapshot.codeEditorText !== undefined ? 'monaco' : 'text',
      position: { line: matchedLine, column: matchedCol, offset: idx },
      searchText,
    },
    anchor: {
      kind: 'text-line',
      line: matchedLine,
      column: matchedCol,
    },
  }
}

export function createReadonlyDocumentLocator(
  deps: ReadonlyDocumentLocatorDeps = {},
): ReadonlyDocumentLocator {
  const getGrantId = deps.getGrantId ?? ((path: string) => getFileGrantId(path))
  const getOpenFiles = deps.getOpenFiles ?? (() => useFileSessionStore.getState().openFiles)
  const getActiveState = deps.getActiveState ?? (() => {
    if (!defaultBridgeProvider) {
      return {
        kind: 'none',
        filePath: null,
        superdoc: null,
        workbook: null,
        pdfAdapter: null,
        pdfText: '',
        plainText: '',
      }
    }
    return defaultBridgeProvider.getActiveState()
  })
  const getDocVersion = deps.getDocVersion ?? (() => {
    if (!defaultBridgeProvider) {
      return { documentGeneration: 0, revision: 0 }
    }
    return defaultBridgeProvider.getDocVersion()
  })
  const activateOpenTab = deps.activateOpenTab ?? ((filePath: string) => {
    useEditorStore.getState().setCurrentFile(filePath)
  })
  const locateActive = deps.locateActive ?? (async (target: DocumentLocateTarget) => {
    if (!defaultBridgeProvider) {
      return false
    }
    return defaultBridgeProvider.locateActive(target)
  })

  return {
    async locate(request: ReadonlyLocateRequest): Promise<ReadonlyLocateResult> {
      const targetPath = typeof request.filePath === 'string' ? request.filePath.trim() : ''
      if (!targetPath) {
        return {
          ok: false,
          errorCode: 'UNAUTHORIZED',
          message: 'Target filePath is required for read-only locate',
        }
      }

      const registeredGrant = getGrantId(targetPath)
      if (!registeredGrant) {
        return {
          ok: false,
          errorCode: 'UNAUTHORIZED',
          message: 'Window does not hold an active AccessRegistry grant for target filePath',
        }
      }
      if (request.grantId !== undefined && request.grantId !== registeredGrant) {
        return {
          ok: false,
          errorCode: 'UNAUTHORIZED',
          message: 'Provided grantId does not match the active window grant',
        }
      }

      const initialSnapshot = getActiveState()
      const openFiles = getOpenFiles()
      const isCurrentlyActive = Boolean(
        initialSnapshot.filePath && isSamePath(initialSnapshot.filePath, targetPath),
      )
      const isInOpenTabs = openFiles.some((path) => isSamePath(path, targetPath))
      if (!isCurrentlyActive && !isInOpenTabs) {
        return {
          ok: false,
          errorCode: 'UNAUTHORIZED',
          message: 'Target file is not in the currently open and authorized tab set',
        }
      }

      if (!isCurrentlyActive) {
        if (request.activateTabIfOpen !== true) {
          return {
            ok: false,
            errorCode: 'UNSUPPORTED_TARGET',
            message: 'Target tab is open but not active; pass activateTabIfOpen: true to switch tabs',
          }
        }
        await activateOpenTab(targetPath)
        const postSwitchSnapshot = getActiveState()
        if (!postSwitchSnapshot.filePath || !isSamePath(postSwitchSnapshot.filePath, targetPath)) {
          return {
            ok: false,
            errorCode: 'UNSUPPORTED_TARGET',
            message: 'Unable to activate the already-open target tab',
          }
        }
      }

      const activeSnapshot = getActiveState()
      const currentVersion = getDocVersion()
      if (
        request.expectedVersion !== undefined
        && !docVersionMatches(currentVersion, request.expectedVersion)
      ) {
        return {
          ok: false,
          errorCode: 'STALE_VERSION',
          resolvedVersion: currentVersion,
          message: 'Document version does not match expectedVersion',
        }
      }

      let resolved:
        | { ok: true; target: DocumentLocateTarget; anchor: StableNodeRef }
        | ReadonlyLocateResult

      if (activeSnapshot.kind === 'word') {
        resolved = resolveWordTarget(activeSnapshot, request, currentVersion)
      } else if (activeSnapshot.kind === 'excel') {
        resolved = resolveExcelTarget(activeSnapshot, request, currentVersion)
      } else if (activeSnapshot.kind === 'pdf') {
        resolved = await resolvePdfTarget(activeSnapshot, request, currentVersion)
      } else if (activeSnapshot.kind === 'text') {
        resolved = resolveTextTarget(activeSnapshot, request, currentVersion)
      } else {
        return {
          ok: false,
          errorCode: 'UNSUPPORTED_TARGET',
          resolvedVersion: currentVersion,
          message: `Read-only locate is not supported for document kind "${activeSnapshot.kind}"`,
        }
      }

      if (!('target' in resolved)) {
        return resolved
      }

      const located = await locateActive(resolved.target)
      if (!located) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          resolvedVersion: currentVersion,
          message: 'Active editor could not locate the requested target',
        }
      }

      return {
        ok: true,
        resolvedVersion: currentVersion,
        resolvedAnchor: resolved.anchor,
      }
    },
  }
}

export const readonlyDocumentLocator: ReadonlyDocumentLocator = createReadonlyDocumentLocator()
