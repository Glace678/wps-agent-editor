import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { desktopApi } from '@/platform'
import { releaseDocumentGrant } from '@/platform/grants'
import { useEditorStore } from '@/stores/editor.store'
import type { FileStatInfo } from '@/types/file'
import type { LanguageCode } from '@/lib/i18n'
import { MuPdfClientError, type MuPdfWorkerClient } from '../pdf/mupdf-client'
import { pdfMessage } from '../pdf/pdf-messages'
import { editedPdfName, errorMessage, exportedImageName, exportedPdfName, samePath } from '../pdf/pdf-viewer-utils'
import { resolvePdfSaveTarget } from '../pdf/pdf-save-target'
import { saveFileBuffer, toArrayBuffer } from '../utils/file-io'

export type PdfExportFormat = 'pdf' | 'png'

export interface PdfExportOptions {
  format: PdfExportFormat
  pageIndices: number[]
  signal?: AbortSignal
  maxTotalBytes?: number
}

const EXPORT_PNG_TARGET_WIDTH = 1600
export const EXPORT_PNG_MAX_TOTAL_BYTES = 100 * 1024 * 1024

function throwIfExportAborted(signal: AbortSignal | undefined, language: LanguageCode): void {
  if (signal?.aborted) {
    throw new MuPdfClientError('export-cancelled', pdfMessage(language, 'exportCancelled'))
  }
}

function awaitWithExportAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  language: LanguageCode,
): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(new MuPdfClientError('export-cancelled', pdfMessage(language, 'exportCancelled')))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new MuPdfClientError('export-cancelled', pdfMessage(language, 'exportCancelled')))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export interface BuildPdfExportBytesInputs {
  client: Pick<MuPdfWorkerClient, 'extractPages' | 'render'>
  format: PdfExportFormat
  pageIndices: number[]
  language: LanguageCode
  isCurrent: () => boolean
  signal?: AbortSignal
  maxTotalBytes?: number
}

export async function buildPdfExportBytes({
  client,
  format,
  pageIndices,
  language,
  isCurrent,
  signal,
  maxTotalBytes,
}: BuildPdfExportBytesInputs): Promise<Uint8Array> {
  throwIfExportAborted(signal, language)
  const maxPngBytes = typeof maxTotalBytes === 'number' && Number.isFinite(maxTotalBytes) && maxTotalBytes > 0
    ? maxTotalBytes
    : EXPORT_PNG_MAX_TOTAL_BYTES
  if (format === 'pdf') {
    const extracted = await awaitWithExportAbort(client.extractPages(pageIndices), signal, language)
    if (!isCurrent()) throw staleDocument()
    throwIfExportAborted(signal, language)
    return new Uint8Array(extracted.data)
  }
  if (pageIndices.length === 1) {
    const rendered = await awaitWithExportAbort(
      client.render(pageIndices[0]!, EXPORT_PNG_TARGET_WIDTH, 0, {
        priority: 'high',
        includeWaeAnnotations: true,
        format: 'png',
      }),
      signal,
      language,
    )
    if (!isCurrent()) throw staleDocument()
    throwIfExportAborted(signal, language)
    if (!rendered.png) throw new Error('PNG render output missing')
    const pngBytes = new Uint8Array(rendered.png)
    if (pngBytes.byteLength > maxPngBytes) {
      throw new MuPdfClientError('export-too-large', 'The exported PNG images exceed the 100 MiB export limit')
    }
    return pngBytes
  }
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  let totalPngBytes = 0
  for (const pageIndex of pageIndices) {
    throwIfExportAborted(signal, language)
    const rendered = await awaitWithExportAbort(
      client.render(pageIndex, EXPORT_PNG_TARGET_WIDTH, 0, {
        priority: 'high',
        includeWaeAnnotations: true,
        format: 'png',
      }),
      signal,
      language,
    )
    if (!isCurrent()) throw staleDocument()
    throwIfExportAborted(signal, language)
    if (!rendered.png) throw new Error('PNG render output missing')
    const pngBytes = new Uint8Array(rendered.png)
    totalPngBytes += pngBytes.byteLength
    if (totalPngBytes > maxPngBytes) {
      throw new MuPdfClientError('export-too-large', 'The exported PNG images exceed the 100 MiB export limit')
    }
    zip.file(`page-${pageIndex + 1}.png`, pngBytes, { compression: 'STORE' })
  }
  throwIfExportAborted(signal, language)
  const output = await awaitWithExportAbort(
    zip.generateAsync({ type: 'uint8array', compression: 'STORE' }),
    signal,
    language,
  )
  if (!isCurrent()) throw staleDocument()
  throwIfExportAborted(signal, language)
  return output
}

interface PdfSaveInputs {
  filePath: string
  language: LanguageCode
  hasSignatures: boolean
  clientRef: MutableRefObject<MuPdfWorkerClient | null>
  dirtyRef: MutableRefObject<boolean>
  baselineRef: MutableRefObject<FileStatInfo | null>
  pendingConflictReloadRef?: MutableRefObject<string | null>
  editEpochRef: MutableRefObject<number>
  queuedEditsRef: MutableRefObject<number>
  mutationQueueRef: MutableRefObject<Promise<void>>
  hasUncommittedText: () => boolean
  discardFreshAnnotations: () => void
  blurActiveTextEditor: () => void
  flushBodyDrafts: () => void
  preserveViewForReload: () => void
  requestReload: () => void
  onSaveSuccess: () => void
  onJournalState?: (state: { canUndo: boolean; canRedo: boolean }) => void
  onRegisterSave: (save: (() => Promise<void>) | null) => void
}

function staleDocument(): MuPdfClientError {
  return new MuPdfClientError('stale-document', 'The PDF changed before it could be saved')
}

export function enqueuePdfSaveStep<T>(
  mutationQueueRef: MutableRefObject<Promise<void>>,
  work: () => Promise<T>,
): Promise<T> {
  let resolveOuter!: (value: T) => void
  let rejectOuter!: (reason: unknown) => void
  const resultPromise = new Promise<T>((resolve, reject) => {
    resolveOuter = resolve
    rejectOuter = reject
  })
  const run = async () => {
    try {
      resolveOuter(await work())
    } catch (cause) {
      rejectOuter(cause)
    }
  }
  const next = mutationQueueRef.current.then(run, run)
  mutationQueueRef.current = next.catch(() => undefined)
  return resultPromise
}

export function usePdfSave({
  filePath, language, hasSignatures, clientRef, dirtyRef, baselineRef, pendingConflictReloadRef,
  editEpochRef, queuedEditsRef, mutationQueueRef, hasUncommittedText, discardFreshAnnotations,
  blurActiveTextEditor, flushBodyDrafts, preserveViewForReload, requestReload, onSaveSuccess,
  onJournalState, onRegisterSave,
}: PdfSaveInputs) {
  const setCurrentFile = useEditorStore(state => state.setCurrentFile)
  const savingOwner = useRef<MuPdfWorkerClient | null>(null)
  const [savingClient, setSavingClient] = useState<MuPdfWorkerClient | null>(null)

  const saveDocument = useCallback(async () => {
    const client = clientRef.current
    if (!client || savingOwner.current === client) {
      throw new MuPdfClientError('save-unavailable', 'The PDF is not ready to save or a save is already in progress')
    }
    const current = () => clientRef.current === client
    savingOwner.current = client
    setSavingClient(client)
    try {
      discardFreshAnnotations()
      blurActiveTextEditor()
      flushBodyDrafts()
      await mutationQueueRef.current
      if (!current()) throw staleDocument()
      if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
      if (!dirtyRef.current) return
      const target = await resolvePdfSaveTarget({
        path: filePath, signed: hasSignatures, baseline: baselineRef.current, current,
        stat: path => desktopApi.files.stat(path),
        warnSigned: () => window.alert(pdfMessage(language, 'signed')),
        confirmReload: () => window.confirm(pdfMessage(language, 'conflict')),
        chooseCopy: async () => (await desktopApi.files.selectSaveFile(editedPdfName(filePath)))?.path ?? null,
      })
      if (!current() || target.action === 'stale') throw staleDocument()
      if (target.action === 'cancelled') throw new MuPdfClientError('save-cancelled', pdfMessage(language, 'saveCancelled'))
      if (target.action === 'reload') {
        if (pendingConflictReloadRef) pendingConflictReloadRef.current = filePath
        preserveViewForReload()
        requestReload()
        return
      }
      const sameTarget = samePath(target.path, filePath)
      const outcome = await enqueuePdfSaveStep(mutationQueueRef, async () => {
        if (!current()) throw staleDocument()
        if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
        if (!dirtyRef.current) return { saved: false, needsFollowUp: false }
        const epoch = editEpochRef.current
        const result = await client.save()
        if (!current()) throw staleDocument()
        await saveFileBuffer(target.path, result.data)
        if (!current()) return { saved: false, needsFollowUp: false }
        if (sameTarget) {
          try {
            const stat = await desktopApi.files.stat(filePath)
            if (!current()) return { saved: false, needsFollowUp: false }
            baselineRef.current = stat.exists ? stat : null
          } catch (cause) {
            console.warn('[PdfViewer] Post-save stat failed:', cause)
            if (current()) baselineRef.current = null
          }
          if (epoch !== editEpochRef.current || queuedEditsRef.current > 0 || hasUncommittedText()) {
            return { saved: false, needsFollowUp: false }
          }
          if (typeof client.markSaved === 'function') {
            const marked = await client.markSaved()
            if (!current()) return { saved: false, needsFollowUp: false }
            if (marked && typeof marked.canUndo === 'boolean' && typeof marked.canRedo === 'boolean') {
              onJournalState?.({ canUndo: marked.canUndo, canRedo: marked.canRedo })
            }
          }
          dirtyRef.current = false
          onSaveSuccess()
          return { saved: true, needsFollowUp: false }
        }
        const needsFollowUp = epoch !== editEpochRef.current || queuedEditsRef.current > 0 || hasUncommittedText()
        if (!needsFollowUp) {
          dirtyRef.current = false
          onSaveSuccess()
        }
        return { saved: true, needsFollowUp }
      })
      if (!outcome.saved) return
      if (!sameTarget && outcome.needsFollowUp) {
        // Save As (!sameTarget): run outside the first queue step so edits queued on
        // mutationQueueRef while saveBinary was in flight finish before we serialize
        // and write the final copy to target.path.
        discardFreshAnnotations()
        blurActiveTextEditor()
        flushBodyDrafts()
        const followUp = await enqueuePdfSaveStep(mutationQueueRef, async () => {
          if (!current()) return { saved: false }
          if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
          const followUpEpoch = editEpochRef.current
          const latest = await client.save()
          if (!current()) return { saved: false }
          await saveFileBuffer(target.path, latest.data)
          if (!current()) return { saved: false }
          if (followUpEpoch === editEpochRef.current && queuedEditsRef.current === 0 && !hasUncommittedText()) {
            dirtyRef.current = false
            onSaveSuccess()
          }
          return { saved: true }
        })
        if (!followUp.saved) return
      }
      if (!sameTarget) {
        // A durable save is not undone by a recent-file bookkeeping failure;
        // await open before switching and release its grant if this viewer already unmounted.
        try {
          await desktopApi.files.open(target.path)
        } catch (cause) {
          console.warn('[PdfViewer] Recent-file update failed:', cause)
        }
        if (!current()) {
          if (!samePath(useEditorStore.getState().currentFile ?? '', target.path)) {
            releaseDocumentGrant(target.path)
          }
          return
        }
        setCurrentFile(target.path, target.path.split(/[/\\]/).pop() || target.path)
      }
    } catch (cause) {
      if (current() && !(cause instanceof MuPdfClientError && cause.code === 'save-cancelled')) {
        window.alert(errorMessage(cause))
      }
      throw cause
    } finally {
      if (savingOwner.current === client) {
        savingOwner.current = null
        setSavingClient(null)
      }
    }
  }, [baselineRef, blurActiveTextEditor, clientRef, dirtyRef, discardFreshAnnotations, editEpochRef, filePath, flushBodyDrafts, hasSignatures,
    hasUncommittedText, language, mutationQueueRef, onJournalState, onSaveSuccess, pendingConflictReloadRef, preserveViewForReload, queuedEditsRef,
    requestReload, setCurrentFile])

  useEffect(() => {
    onRegisterSave(saveDocument)
    return () => onRegisterSave(null)
  }, [onRegisterSave, saveDocument])

  const saveInlineText = useCallback(() => {
    void saveDocument().catch((cause: unknown) => {
      if (cause instanceof MuPdfClientError && ['save-cancelled', 'save-unavailable', 'stale-document'].includes(cause.code)) return
      console.warn('[PdfViewer] Inline save did not complete:', cause)
    })
  }, [saveDocument])

  const saveAsDocument = useCallback(async () => {
    const client = clientRef.current
    if (!client || savingOwner.current === client) {
      throw new MuPdfClientError('save-unavailable', 'The PDF is not ready to save or a save is already in progress')
    }
    const current = () => clientRef.current === client
    savingOwner.current = client
    setSavingClient(client)
    try {
      discardFreshAnnotations()
      blurActiveTextEditor()
      flushBodyDrafts()
      await mutationQueueRef.current
      if (!current()) throw staleDocument()
      if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
      const chosen = await desktopApi.files.selectSaveFile(editedPdfName(filePath))
      if (!current()) throw staleDocument()
      const targetPath = chosen?.path ?? null
      if (!targetPath) throw new MuPdfClientError('save-cancelled', pdfMessage(language, 'saveCancelled'))
      const sameTarget = samePath(targetPath, filePath)
      await enqueuePdfSaveStep(mutationQueueRef, async () => {
        if (!current()) throw staleDocument()
        if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
        const epoch = editEpochRef.current
        const result = await client.save()
        if (!current()) throw staleDocument()
        await saveFileBuffer(targetPath, result.data)
        if (!sameTarget) {
          if (!samePath(useEditorStore.getState().currentFile ?? '', targetPath)) {
            releaseDocumentGrant(targetPath)
          }
          return
        }
        if (!current()) return
        try {
          const stat = await desktopApi.files.stat(filePath)
          if (current()) baselineRef.current = stat.exists ? stat : null
        } catch (cause) {
          console.warn('[PdfViewer] Post-save stat failed:', cause)
          if (current()) baselineRef.current = null
        }
        if (epoch !== editEpochRef.current || queuedEditsRef.current > 0 || hasUncommittedText()) return
        if (typeof client.markSaved === 'function') {
          const marked = await client.markSaved()
          if (!current()) return
          if (marked && typeof marked.canUndo === 'boolean' && typeof marked.canRedo === 'boolean') {
            onJournalState?.({ canUndo: marked.canUndo, canRedo: marked.canRedo })
          }
        }
        dirtyRef.current = false
        onSaveSuccess()
      })
    } catch (cause) {
      if (current() && !(cause instanceof MuPdfClientError && cause.code === 'save-cancelled')) {
        window.alert(errorMessage(cause))
      }
      throw cause
    } finally {
      if (savingOwner.current === client) {
        savingOwner.current = null
        setSavingClient(null)
      }
    }
  }, [baselineRef, blurActiveTextEditor, clientRef, dirtyRef, discardFreshAnnotations, editEpochRef, filePath, flushBodyDrafts,
    hasUncommittedText, language, mutationQueueRef, onJournalState, onSaveSuccess, queuedEditsRef])

  const exportDocument = useCallback(async ({ format, pageIndices, signal, maxTotalBytes }: PdfExportOptions) => {
    const client = clientRef.current
    if (!client || savingOwner.current === client) {
      throw new MuPdfClientError('save-unavailable', 'The PDF is not ready to export or a save is already in progress')
    }
    throwIfExportAborted(signal, language)
    const uniquePages = [...new Set(pageIndices)].filter((index) => Number.isInteger(index) && index >= 0)
    if (uniquePages.length === 0) {
      throw new MuPdfClientError('invalid-page', 'At least one PDF page must be selected for export')
    }
    const current = () => clientRef.current === client
    savingOwner.current = client
    setSavingClient(client)
    try {
      discardFreshAnnotations()
      blurActiveTextEditor()
      flushBodyDrafts()
      await awaitWithExportAbort(mutationQueueRef.current, signal, language)
      if (!current()) throw staleDocument()
      throwIfExportAborted(signal, language)
      if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))

      const defaultName = format === 'pdf'
        ? exportedPdfName(filePath)
        : exportedImageName(filePath, uniquePages)
      const chosen = await awaitWithExportAbort(desktopApi.files.selectSaveFile(defaultName), signal, language)
      if (!current()) throw staleDocument()
      throwIfExportAborted(signal, language)
      const targetPath = chosen?.path ?? null
      if (!targetPath) throw new MuPdfClientError('export-cancelled', pdfMessage(language, 'exportCancelled'))

      const outputBytes = await buildPdfExportBytes({
        client,
        format,
        pageIndices: uniquePages,
        language,
        isCurrent: current,
        signal,
        maxTotalBytes,
      })
      if (!current()) throw staleDocument()
      throwIfExportAborted(signal, language)
      await saveFileBuffer(targetPath, toArrayBuffer(outputBytes))
      if (!samePath(targetPath, filePath) && !samePath(useEditorStore.getState().currentFile ?? '', targetPath)) {
        releaseDocumentGrant(targetPath)
      }
    } catch (cause) {
      if (current() && !(cause instanceof MuPdfClientError && ['export-cancelled', 'save-cancelled'].includes(cause.code))) {
        window.alert(errorMessage(cause))
      }
      throw cause
    } finally {
      if (savingOwner.current === client) {
        savingOwner.current = null
        setSavingClient(null)
      }
    }
  }, [blurActiveTextEditor, clientRef, discardFreshAnnotations, filePath, flushBodyDrafts, language, mutationQueueRef])

  return {
    saving: savingClient !== null && savingClient === clientRef.current,
    saveInlineText,
    saveAsDocument,
    exportDocument,
  }
}
