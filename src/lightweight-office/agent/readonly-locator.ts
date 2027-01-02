import type { WorkbookInstance } from '@fortune-sheet/react'
import type { SuperDocInstance } from '@superdoc-dev/react'
import { isSamePath } from '@/lib/path'
import { getFileGrantId } from '@/platform/grants'
import { useEditorStore } from '@/stores/editor.store'
import { useFileSessionStore } from '@/stores/file-session.store'
import type {
  DocVersionKey,
  DocumentLocateOutcome,
  DocumentLocateTarget,
  LocateErrorCode,
  PdfDocumentBridgeAdapter,
  StableNodeRef,
} from '@/types/document'
import type { PdfNormalizedRect } from '../pdf/mupdf-protocol'
import {
  MAX_EXCEL_COLS,
  MAX_EXCEL_ROWS,
  formatA1Ref,
  parseA1Range,
} from './excel-document-ops'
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
  restoreTab?: (previousFilePath: string | null, attemptedTargetPath: string) => Promise<void> | void
  tabActivationTimeoutMs?: number
  tabActivationPollIntervalMs?: number
  locateActive?: (target: DocumentLocateTarget) => Promise<DocumentLocateOutcome>
}

interface DefaultBridgeProvider {
  getActiveState: () => ReadonlyLocatorBridgeSnapshot
  getDocVersion: () => DocVersionKey
  locateActive: (target: DocumentLocateTarget) => Promise<DocumentLocateOutcome>
}

const DEFAULT_TAB_ACTIVATION_TIMEOUT_MS = 1500
const DEFAULT_TAB_ACTIVATION_POLL_INTERVAL_MS = 16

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
  if (parsedRange === null && (ref?.row !== undefined || ref?.col !== undefined)) {
    if (ref.row === undefined || ref.col === undefined) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        resolvedVersion: version,
        message: 'Excel cell locate requires both row and col coordinates',
      }
    }
    if (
      !Number.isInteger(ref.row)
      || ref.row < 0
      || ref.row >= MAX_EXCEL_ROWS
      || !Number.isInteger(ref.col)
      || ref.col < 0
      || ref.col >= MAX_EXCEL_COLS
    ) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        resolvedVersion: version,
        message: `Excel cell coordinates out of bounds: row=${ref.row}, col=${ref.col}`,
      }
    }
  }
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

function resolvePdfDocVersion(
  snapshot: ReadonlyLocatorBridgeSnapshot,
  fallbackFilePath: string,
  version: DocVersionKey,
): string {
  if (typeof snapshot.pdfAdapter?.getDocVersion === 'function') {
    return snapshot.pdfAdapter.getDocVersion()
  }
  return `${snapshot.filePath ?? fallbackFilePath}:${version.documentGeneration}:${version.revision}`
}

function isTabSnapshotReady(
  snapshot: ReadonlyLocatorBridgeSnapshot,
  targetPath: string,
): boolean {
  return Boolean(
    snapshot.filePath
    && isSamePath(snapshot.filePath, targetPath)
    && snapshot.kind !== 'none',
  )
}

async function resolvePdfTarget(
  snapshot: ReadonlyLocatorBridgeSnapshot,
  request: ReadonlyLocateRequest,
  version: DocVersionKey,
  initialPdfDocVersion: string,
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
      const matchedText = await snapshot.pdfAdapter.readDocument({ search: searchText })
      const pageMatch = matchedText.match(/(?:--- Page |Page )(\d+)/i)
      if (!matchedText.toLowerCase().includes(searchText.toLowerCase())) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          resolvedVersion: version,
          message: `PDF text not found: "${searchText}"`,
        }
      }
      resolvedPage = pageMatch ? Number.parseInt(pageMatch[1], 10) : 1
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
      ...(bbox ? { bbox } : {}),
      ...(searchText ? { searchText } : {}),
      docVersion: initialPdfDocVersion,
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
  const restoreTab = deps.restoreTab ?? ((previousFilePath: string | null, attemptedTargetPath: string) => {
    if (previousFilePath === null) {
      return
    }
    const currentFile = useEditorStore.getState().currentFile
    if (currentFile && isSamePath(currentFile, attemptedTargetPath)) {
      useEditorStore.getState().setCurrentFile(previousFilePath)
    }
  })
  const tabActivationTimeoutMs = (
    typeof deps.tabActivationTimeoutMs === 'number'
    && Number.isFinite(deps.tabActivationTimeoutMs)
    && deps.tabActivationTimeoutMs >= 0
  )
    ? deps.tabActivationTimeoutMs
    : DEFAULT_TAB_ACTIVATION_TIMEOUT_MS
  const tabActivationPollIntervalMs = (
    typeof deps.tabActivationPollIntervalMs === 'number'
    && Number.isFinite(deps.tabActivationPollIntervalMs)
    && deps.tabActivationPollIntervalMs > 0
  )
    ? deps.tabActivationPollIntervalMs
    : DEFAULT_TAB_ACTIVATION_POLL_INTERVAL_MS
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
        const previousFilePath = initialSnapshot.filePath
        await activateOpenTab(targetPath)
        let postSwitchSnapshot = getActiveState()
        if (!isTabSnapshotReady(postSwitchSnapshot, targetPath)) {
          const deadline = Date.now() + tabActivationTimeoutMs
          while (!isTabSnapshotReady(postSwitchSnapshot, targetPath)) {
            const remainingMs = deadline - Date.now()
            if (remainingMs <= 0) {
              break
            }
            const sleepMs = Math.min(tabActivationPollIntervalMs, remainingMs)
            await new Promise<void>((resolve) => {
              setTimeout(resolve, sleepMs)
            })
            postSwitchSnapshot = getActiveState()
          }
        }
        if (!isTabSnapshotReady(postSwitchSnapshot, targetPath)) {
          await restoreTab(previousFilePath, targetPath)
          return {
            ok: false,
            errorCode: 'NOT_READY',
            message: 'Target tab did not become ready within timeout',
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
      let initialPdfDocVersion: string | undefined
      let hadInitialPdfAdapterDocVersion = false

      if (activeSnapshot.kind === 'word') {
        resolved = resolveWordTarget(activeSnapshot, request, currentVersion)
      } else if (activeSnapshot.kind === 'excel') {
        resolved = resolveExcelTarget(activeSnapshot, request, currentVersion)
      } else if (activeSnapshot.kind === 'pdf') {
        hadInitialPdfAdapterDocVersion = typeof activeSnapshot.pdfAdapter?.getDocVersion === 'function'
        initialPdfDocVersion = resolvePdfDocVersion(activeSnapshot, targetPath, currentVersion)
        resolved = await resolvePdfTarget(
          activeSnapshot,
          request,
          currentVersion,
          initialPdfDocVersion,
        )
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

      if (activeSnapshot.kind === 'pdf') {
        const postSnapshot = getActiveState()
        const postVersion = getDocVersion()
        if (
          !postSnapshot.filePath
          || !isSamePath(postSnapshot.filePath, targetPath)
          || postSnapshot.kind !== 'pdf'
        ) {
          return {
            ok: false,
            errorCode: 'STALE_VERSION',
            resolvedVersion: postVersion,
            message: 'Active document changed during async PDF locate',
          }
        }
        const postAdapterDocVersion = typeof postSnapshot.pdfAdapter?.getDocVersion === 'function'
          ? postSnapshot.pdfAdapter.getDocVersion()
          : undefined
        const pdfAdapterVersionDrifted =
          (hadInitialPdfAdapterDocVersion && postAdapterDocVersion !== initialPdfDocVersion)
          || (postAdapterDocVersion !== undefined && postAdapterDocVersion !== initialPdfDocVersion)
        if (
          !docVersionMatches(postVersion, currentVersion)
          || (request.expectedVersion !== undefined && !docVersionMatches(postVersion, request.expectedVersion))
          || pdfAdapterVersionDrifted
        ) {
          return {
            ok: false,
            errorCode: 'STALE_VERSION',
            resolvedVersion: postVersion,
            message: 'PDF document version changed during async locate',
          }
        }
      }

      const located = await locateActive(resolved.target)
      if (located === 'STALE_VERSION') {
        return {
          ok: false,
          errorCode: 'STALE_VERSION',
          resolvedVersion: getDocVersion(),
          message: 'Document version changed during locate',
        }
      }
      if (located !== true) {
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
