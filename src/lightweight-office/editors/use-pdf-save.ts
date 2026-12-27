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
}

const EXPORT_PNG_TARGET_WIDTH = 1600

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
  onSaveSuccess: (savedPath?: string) => void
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

  const isCleanAtEpoch = useCallback(
    (epoch: number) => epoch === editEpochRef.current && queuedEditsRef.current === 0 && !hasUncommittedText(),
    [editEpochRef, hasUncommittedText, queuedEditsRef],
  )

  const releaseUnusedTargetGrant = useCallback((targetPath: string) => {
    if (!samePath(useEditorStore.getState().currentFile ?? '', targetPath)) {
      releaseDocumentGrant(targetPath)
    }
  }, [])

  const commitSaveAsTarget = useCallback(async (
    targetPath: string,
    client: MuPdfWorkerClient,
    current: () => boolean,
    initialEpoch: number,
    needsFollowUp: boolean,
  ) => {
    let commitEpoch = initialEpoch
    if (needsFollowUp) {
      // Save As (!sameTarget): run outside the first queue step so edits queued on
      // mutationQueueRef while saveBinary was in flight finish before we serialize
      // and write the final copy to targetPath.
      discardFreshAnnotations()
      blurActiveTextEditor()
      flushBodyDrafts()
      const followUp = await enqueuePdfSaveStep(mutationQueueRef, async () => {
        if (!current()) return { saved: false, epoch: editEpochRef.current }
        if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
        const followUpEpoch = editEpochRef.current
        const latest = await client.save()
        if (!current()) return { saved: false, epoch: followUpEpoch }
        await saveFileBuffer(targetPath, latest.data)
        if (!current()) return { saved: false, epoch: followUpEpoch }
        return { saved: true, epoch: followUpEpoch }
      })
      if (!followUp.saved) {
        releaseUnusedTargetGrant(targetPath)
        return
      }
      commitEpoch = followUp.epoch
    }
    if (!current() || !isCleanAtEpoch(commitEpoch)) {
      if (current()) dirtyRef.current = true
      releaseUnusedTargetGrant(targetPath)
      return
    }
    // A durable save is not undone by a recent-file bookkeeping failure;
    // await open before switching and release its grant if this viewer already unmounted
    // or received new edits before commit.
    try {
      await desktopApi.files.open(targetPath)
    } catch (cause) {
      console.warn('[PdfViewer] Recent-file update failed:', cause)
    }
    if (!current() || !isCleanAtEpoch(commitEpoch)) {
      if (current()) dirtyRef.current = true
      releaseUnusedTargetGrant(targetPath)
      return
    }
    dirtyRef.current = false
    onSaveSuccess(targetPath)
    setCurrentFile(targetPath, targetPath.split(/[/\\]/).pop() || targetPath)
  }, [blurActiveTextEditor, dirtyRef, discardFreshAnnotations, editEpochRef, flushBodyDrafts, isCleanAtEpoch,
    language, mutationQueueRef, onSaveSuccess, releaseUnusedTargetGrant, setCurrentFile])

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
        if (!dirtyRef.current) return { saved: false, epoch: editEpochRef.current, needsFollowUp: false }
        const epoch = editEpochRef.current
        const result = await client.save()
        if (!current()) throw staleDocument()
        await saveFileBuffer(target.path, result.data)
        if (!current()) {
          if (!sameTarget) releaseUnusedTargetGrant(target.path)
          return { saved: false, epoch, needsFollowUp: false }
        }
        if (sameTarget) {
          try {
            const stat = await desktopApi.files.stat(filePath)
            if (!current()) return { saved: false, epoch, needsFollowUp: false }
            baselineRef.current = stat.exists ? stat : null
          } catch (cause) {
            console.warn('[PdfViewer] Post-save stat failed:', cause)
            if (current()) baselineRef.current = null
          }
          if (!isCleanAtEpoch(epoch)) {
            return { saved: false, epoch, needsFollowUp: false }
          }
          if (typeof client.markSaved === 'function') {
            const marked = await client.markSaved()
            if (!current()) return { saved: false, epoch, needsFollowUp: false }
            if (marked && typeof marked.canUndo === 'boolean' && typeof marked.canRedo === 'boolean') {
              onJournalState?.({ canUndo: marked.canUndo, canRedo: marked.canRedo })
            }
          }
          dirtyRef.current = false
          onSaveSuccess()
          return { saved: true, epoch, needsFollowUp: false }
        }
        return { saved: true, epoch, needsFollowUp: !isCleanAtEpoch(epoch) }
      })
      if (!outcome.saved) return
      if (!sameTarget) {
        await commitSaveAsTarget(target.path, client, current, outcome.epoch, outcome.needsFollowUp)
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
  }, [baselineRef, blurActiveTextEditor, clientRef, commitSaveAsTarget, dirtyRef, discardFreshAnnotations, editEpochRef,
    filePath, flushBodyDrafts, hasSignatures, isCleanAtEpoch, language, mutationQueueRef, onJournalState, onSaveSuccess,
    pendingConflictReloadRef, preserveViewForReload, releaseUnusedTargetGrant, requestReload])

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
      const outcome = await enqueuePdfSaveStep(mutationQueueRef, async () => {
        if (!current()) throw staleDocument()
        if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
        const epoch = editEpochRef.current
        const result = await client.save()
        if (!current()) throw staleDocument()
        await saveFileBuffer(targetPath, result.data)
        if (!current()) {
          if (!sameTarget) releaseUnusedTargetGrant(targetPath)
          return { saved: false, epoch, needsFollowUp: false }
        }
        if (!sameTarget) {
          return { saved: true, epoch, needsFollowUp: !isCleanAtEpoch(epoch) }
        }
        try {
          const stat = await desktopApi.files.stat(filePath)
          if (current()) baselineRef.current = stat.exists ? stat : null
        } catch (cause) {
          console.warn('[PdfViewer] Post-save stat failed:', cause)
          if (current()) baselineRef.current = null
        }
        if (!isCleanAtEpoch(epoch)) return { saved: false, epoch, needsFollowUp: false }
        if (typeof client.markSaved === 'function') {
          const marked = await client.markSaved()
          if (!current()) return { saved: false, epoch, needsFollowUp: false }
          if (marked && typeof marked.canUndo === 'boolean' && typeof marked.canRedo === 'boolean') {
            onJournalState?.({ canUndo: marked.canUndo, canRedo: marked.canRedo })
          }
        }
        dirtyRef.current = false
        onSaveSuccess()
        return { saved: true, epoch, needsFollowUp: false }
      })
      if (!outcome.saved) return
      if (!sameTarget) {
        await commitSaveAsTarget(targetPath, client, current, outcome.epoch, outcome.needsFollowUp)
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
  }, [baselineRef, blurActiveTextEditor, clientRef, commitSaveAsTarget, dirtyRef, discardFreshAnnotations, editEpochRef,
    filePath, flushBodyDrafts, isCleanAtEpoch, language, mutationQueueRef, onJournalState, onSaveSuccess,
    releaseUnusedTargetGrant])

  const exportDocument = useCallback(async ({ format, pageIndices }: PdfExportOptions) => {
    const client = clientRef.current
    if (!client || savingOwner.current === client) {
      throw new MuPdfClientError('save-unavailable', 'The PDF is not ready to export or a save is already in progress')
    }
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
      await mutationQueueRef.current
      if (!current()) throw staleDocument()
      if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))

      const defaultName = format === 'pdf'
        ? exportedPdfName(filePath)
        : exportedImageName(filePath, uniquePages)
      const chosen = await desktopApi.files.selectSaveFile(defaultName)
      if (!current()) throw staleDocument()
      const targetPath = chosen?.path ?? null
      if (!targetPath) throw new MuPdfClientError('export-cancelled', pdfMessage(language, 'exportCancelled'))

      let outputBytes: Uint8Array
      if (format === 'pdf') {
        const extracted = await client.extractPages(uniquePages)
        if (!current()) throw staleDocument()
        outputBytes = new Uint8Array(extracted.data)
      } else if (uniquePages.length === 1) {
        const rendered = await client.render(uniquePages[0]!, EXPORT_PNG_TARGET_WIDTH, 0, {
          priority: 'high',
          includeWaeAnnotations: true,
          format: 'png',
        })
        if (!current()) throw staleDocument()
        if (!rendered.png) throw new Error('PNG render output missing')
        outputBytes = new Uint8Array(rendered.png)
      } else {
        const { default: JSZip } = await import('jszip')
        const zip = new JSZip()
        for (const pageIndex of uniquePages) {
          const rendered = await client.render(pageIndex, EXPORT_PNG_TARGET_WIDTH, 0, {
            priority: 'high',
            includeWaeAnnotations: true,
            format: 'png',
          })
          if (!current()) throw staleDocument()
          if (!rendered.png) throw new Error('PNG render output missing')
          zip.file(`page-${pageIndex + 1}.png`, new Uint8Array(rendered.png))
        }
        outputBytes = await zip.generateAsync({ type: 'uint8array' })
      }
      if (!current()) throw staleDocument()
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
