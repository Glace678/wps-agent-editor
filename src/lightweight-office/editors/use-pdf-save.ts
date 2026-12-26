import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { desktopApi } from '@/platform'
import { releaseDocumentGrant } from '@/platform/grants'
import { useEditorStore } from '@/stores/editor.store'
import type { FileStatInfo } from '@/types/file'
import type { LanguageCode } from '@/lib/i18n'
import { MuPdfClientError, type MuPdfWorkerClient } from '../pdf/mupdf-client'
import { pdfMessage } from '../pdf/pdf-messages'
import { editedPdfName, errorMessage, samePath } from '../pdf/pdf-viewer-utils'
import { resolvePdfSaveTarget } from '../pdf/pdf-save-target'

interface PdfSaveInputs {
  filePath: string
  language: LanguageCode
  hasSignatures: boolean
  clientRef: MutableRefObject<MuPdfWorkerClient | null>
  dirtyRef: MutableRefObject<boolean>
  baselineRef: MutableRefObject<FileStatInfo | null>
  mutationQueueRef: MutableRefObject<Promise<void>>
  discardFreshAnnotations: () => void
  blurActiveTextEditor: () => void
  flushBodyDrafts: () => void
  preserveViewForReload: () => void
  requestReload: () => void
  onSaveSuccess: () => void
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
  filePath, language, hasSignatures, clientRef, dirtyRef, baselineRef,
  mutationQueueRef, discardFreshAnnotations, blurActiveTextEditor, flushBodyDrafts,
  preserveViewForReload, requestReload, onSaveSuccess, onRegisterSave,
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
        dirtyRef.current = false
        onSaveSuccess()
        preserveViewForReload()
        requestReload()
        return
      }
      const sameTarget = samePath(target.path, filePath)
      const outcome = await enqueuePdfSaveStep(mutationQueueRef, async () => {
        if (!current()) throw staleDocument()
        if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
        if (!dirtyRef.current) return { saved: false }
        const result = await client.save()
        if (!current()) throw staleDocument()
        await desktopApi.documents.saveBinary(target.path, new Uint8Array(result.data))
        if (!current()) return { saved: false }
        if (sameTarget) {
          try {
            const stat = await desktopApi.files.stat(filePath)
            if (!current()) return { saved: false }
            baselineRef.current = stat
          } catch (cause) {
            console.warn('[PdfViewer] Post-save stat failed:', cause)
          }
          await client.markSaved()
          if (!current()) return { saved: false }
        }
        dirtyRef.current = false
        onSaveSuccess()
        return { saved: true }
      })
      if (!outcome.saved) return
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
  }, [baselineRef, blurActiveTextEditor, clientRef, dirtyRef, discardFreshAnnotations, filePath, flushBodyDrafts, hasSignatures,
    language, mutationQueueRef, onSaveSuccess, preserveViewForReload, requestReload, setCurrentFile])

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
  return { saving: savingClient !== null && savingClient === clientRef.current, saveInlineText }
}
