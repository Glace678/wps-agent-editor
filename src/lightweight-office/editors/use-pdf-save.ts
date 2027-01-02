import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { desktopApi } from '@/platform'
import { errorMessage } from '@/platform/app-error'
import { alertDialog, confirmDialog } from '@/platform/dialogs'
import { releaseDocumentGrant } from '@/platform/grants'
import { useEditorStore } from '@/stores/editor.store'
import type { FileStatInfo } from '@/types/file'
import type { LanguageCode } from '@/lib/i18n'
import { MuPdfClientError, type MuPdfWorkerClient } from '../pdf/mupdf-client'
import { pdfMessage } from '../pdf/pdf-messages'
import { editedPdfName, exportedImageName, exportedPdfName, samePath } from '../pdf/pdf-viewer-utils'
import { resolvePdfSaveTarget } from '../pdf/pdf-save-target'
import { saveFileBuffer, toArrayBuffer } from '../utils/file-io'
import {
  beginPendingConflictReload,
  cancelPendingConflictReload,
  type PendingConflictReload,
} from '../pdf/pdf-conflict-reload'
import { isPathOpenInTabs, selectGuardedSaveAsPath } from '../utils/save-as-guard'
import {
  isFileConflictError,
  resolveFileConflictChoice,
  toSaveBaseline,
} from '../utils/save-conflict'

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
  canCopy?: boolean
  signal?: AbortSignal
  maxTotalBytes?: number
}

interface PdfSaveInputs {
  filePath: string
  language: LanguageCode
  hasSignatures: boolean
  canCopy?: boolean
  clientRef: MutableRefObject<MuPdfWorkerClient | null>
  dirtyRef: MutableRefObject<boolean>
  baselineRef: MutableRefObject<FileStatInfo | null>
  pendingConflictReloadRef?: MutableRefObject<PendingConflictReload | null>
  editEpochRef: MutableRefObject<number>
  queuedEditsRef: MutableRefObject<number>
  mutationQueueRef: MutableRefObject<Promise<void>>
  hasUncommittedText: () => boolean
  hasPendingCommentDraft?: () => boolean
  discardFreshAnnotations: () => void
  blurActiveTextEditor: () => void
  flushCommentDraft?: () => void
  flushBodyDrafts: () => void
  preserveViewForReload: (targetPath?: string) => void
  requestReload: () => void
  getPageCount?: () => number
  onSaveSuccess: (savedPath?: string) => void
  onJournalState?: (state: { canUndo: boolean; canRedo: boolean }) => void
  onRegisterSave: (save: (() => Promise<void>) | null) => void
}

export async function buildPdfExportBytes({
  client,
  format,
  pageIndices,
  language,
  isCurrent,
  canCopy,
  signal,
  maxTotalBytes,
}: BuildPdfExportBytesInputs): Promise<Uint8Array> {
  throwIfExportAborted(signal, language)
  if (canCopy === false) {
    throw new MuPdfClientError('copy-not-permitted', pdfMessage(language, 'copyNotPermitted'))
  }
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
        scope: 'export',
      }),
      signal,
      language,
    )
    if (!isCurrent()) throw staleDocument()
    throwIfExportAborted(signal, language)
    if (!rendered.png) throw new Error('PNG render output missing')
    const pngBytes = new Uint8Array(rendered.png)
    if (pngBytes.byteLength > maxPngBytes) {
      throw new MuPdfClientError('export-too-large', pdfMessage(language, 'exportTooLarge'))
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
        scope: 'export',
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
      throw new MuPdfClientError('export-too-large', pdfMessage(language, 'exportTooLarge'))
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
  filePath, language, hasSignatures, canCopy, clientRef, dirtyRef, baselineRef, pendingConflictReloadRef,
  editEpochRef, queuedEditsRef, mutationQueueRef, hasUncommittedText, hasPendingCommentDraft,
  discardFreshAnnotations, blurActiveTextEditor, flushCommentDraft, flushBodyDrafts,
  preserveViewForReload, requestReload, getPageCount,
  onSaveSuccess, onJournalState, onRegisterSave,
}: PdfSaveInputs) {
  const setCurrentFile = useEditorStore(state => state.setCurrentFile)
  const savingOwner = useRef<MuPdfWorkerClient | null>(null)
  const [savingClient, setSavingClient] = useState<MuPdfWorkerClient | null>(null)

  const isCleanAtEpoch = useCallback(
    (epoch: number) => epoch === editEpochRef.current
      && queuedEditsRef.current === 0
      && !hasUncommittedText()
      && !hasPendingCommentDraft?.(),
    [editEpochRef, hasPendingCommentDraft, hasUncommittedText, queuedEditsRef],
  )

  const drainAndSyncSavedDirty = useCallback(async (
    client: MuPdfWorkerClient,
    current: () => boolean,
    savedEpoch: number,
  ) => {
    while (current() && queuedEditsRef.current > 0) {
      const queueHead = mutationQueueRef.current
      await queueHead
      if (mutationQueueRef.current === queueHead) break
    }
    if (
      !current()
      || queuedEditsRef.current > 0
      || hasUncommittedText()
      || hasPendingCommentDraft?.()
      || !dirtyRef.current
    ) {
      return
    }
    let actualDirty: boolean | null = null
    if (typeof client.getJournalState === 'function') {
      try {
        const state = await client.getJournalState()
        if (!current()) {
          return
        }
        onJournalState?.({ canUndo: state.canUndo, canRedo: state.canRedo })
        actualDirty = state.dirty
      } catch {
        actualDirty = null
      }
    }
    if (actualDirty === false || (actualDirty === null && savedEpoch === editEpochRef.current)) {
      dirtyRef.current = false
      onSaveSuccess()
    }
  }, [dirtyRef, editEpochRef, hasPendingCommentDraft, hasUncommittedText, mutationQueueRef, onJournalState, onSaveSuccess, queuedEditsRef])

  const releaseUnusedTargetGrant = useCallback((targetPath: string) => {
    if (
      !samePath(targetPath, filePath)
      && !samePath(useEditorStore.getState().currentFile ?? '', targetPath)
      && !isPathOpenInTabs(targetPath)
    ) {
      releaseDocumentGrant(targetPath)
    }
  }, [filePath])

  const commitSaveAsTarget = useCallback(async (
    targetPath: string,
    client: MuPdfWorkerClient,
    current: () => boolean,
    initialEpoch: number,
    needsFollowUp: boolean,
  ) => {
    let commitEpoch = initialEpoch
    if (needsFollowUp) {
      discardFreshAnnotations()
      blurActiveTextEditor()
      flushCommentDraft?.()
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
    preserveViewForReload(targetPath)
    onSaveSuccess(targetPath)
    setCurrentFile(targetPath, targetPath.split(/[/\\]/).pop() || targetPath)
  }, [blurActiveTextEditor, dirtyRef, discardFreshAnnotations, editEpochRef, flushBodyDrafts, flushCommentDraft,
    isCleanAtEpoch, language, mutationQueueRef, onSaveSuccess, preserveViewForReload, releaseUnusedTargetGrant,
    setCurrentFile])

  const saveDocument = useCallback(async () => {
    const client = clientRef.current
    if (!client || savingOwner.current === client) {
      throw new MuPdfClientError('save-unavailable', 'The PDF is not ready to save or a save is already in progress')
    }
    const current = () => clientRef.current === client
    let awaitingConflictReload = false
    savingOwner.current = client
    setSavingClient(client)
    try {
      discardFreshAnnotations()
      blurActiveTextEditor()
      flushCommentDraft?.()
      flushBodyDrafts()
      await mutationQueueRef.current
      if (!current()) throw staleDocument()
      if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
      if (!dirtyRef.current) return
      const target = await resolvePdfSaveTarget({
        path: filePath, signed: hasSignatures, baseline: baselineRef.current, current,
        stat: path => desktopApi.files.stat(path),
        warnSigned: () => alertDialog(pdfMessage(language, 'signed')),
        confirmReload: () => confirmDialog(pdfMessage(language, 'conflict')),
        chooseCopy: async () => {
          const selected = await selectGuardedSaveAsPath(editedPdfName(filePath), filePath)
          if (selected && !current()) {
            releaseUnusedTargetGrant(selected)
            return null
          }
          return selected
        },
      })
      if (!current() || target.action === 'stale') throw staleDocument()
      if (target.action === 'cancelled') throw new MuPdfClientError('save-cancelled', pdfMessage(language, 'saveCancelled'))
      if (target.action === 'reload') {
        const pendingReload = pendingConflictReloadRef
          ? beginPendingConflictReload(pendingConflictReloadRef, filePath)
          : null
        preserveViewForReload()
        requestReload()
        if (pendingReload) {
          awaitingConflictReload = true
          await pendingReload.promise
        }
        return
      }
      let writeTargetPath = target.path
      let sameTarget = samePath(writeTargetPath, filePath)
      const outcome = await enqueuePdfSaveStep(mutationQueueRef, async () => {
        if (!current()) throw staleDocument()
        if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
        if (!dirtyRef.current) {
          return { saved: false, reloaded: false, epoch: editEpochRef.current, needsFollowUp: false, pendingDrain: false }
        }
        const epoch = editEpochRef.current
        try {
          const result = await client.save()
          if (!current()) {
            throw staleDocument()
          }
          const expectedBaseline = sameTarget ? toSaveBaseline(baselineRef.current) : undefined
          try {
            await saveFileBuffer(
              writeTargetPath,
              result.data,
              expectedBaseline ? { expectedBaseline } : undefined,
            )
          } catch (error) {
            if (!isFileConflictError(error) || !sameTarget) {
              throw error
            }
            const choice = await resolveFileConflictChoice({
              fileName: writeTargetPath.split(/[/\\]/).pop() || writeTargetPath,
              filePath: writeTargetPath,
              confirm: () => confirmDialog(pdfMessage(language, 'conflict')),
              conflictMessage: pdfMessage(language, 'conflict'),
            })
            if (!current()) {
              throw staleDocument()
            }
            if (choice === 'overwrite') {
              await saveFileBuffer(writeTargetPath, result.data, { forceOverwrite: true })
            } else if (choice === 'reload') {
              return { saved: false, reloaded: true, epoch, needsFollowUp: false, pendingDrain: false }
            } else if (choice === 'save-as') {
              const selected = await selectGuardedSaveAsPath(editedPdfName(filePath), filePath)
              if (!current()) {
                if (selected) releaseUnusedTargetGrant(selected)
                throw staleDocument()
              }
              if (!selected || samePath(selected, filePath)) {
                throw new MuPdfClientError('save-cancelled', pdfMessage(language, 'saveCancelled'))
              }
              writeTargetPath = selected
              sameTarget = false
              await saveFileBuffer(writeTargetPath, result.data)
            } else {
              throw new MuPdfClientError('save-cancelled', pdfMessage(language, 'saveCancelled'))
            }
          }
          if (!current()) {
            if (!sameTarget) {
              releaseUnusedTargetGrant(writeTargetPath)
            }
            return { saved: false, reloaded: false, epoch, needsFollowUp: false, pendingDrain: false }
          }
          if (sameTarget) {
            try {
              const stat = await desktopApi.files.stat(filePath)
              if (!current()) {
                return { saved: false, reloaded: false, epoch, needsFollowUp: false, pendingDrain: false }
              }
              baselineRef.current = stat.exists ? stat : null
            } catch (cause) {
              console.warn('[PdfViewer] Post-save stat failed:', cause)
              if (current()) {
                baselineRef.current = null
              }
            }
            let isCleanAfterSave = epoch === editEpochRef.current
            if (typeof client.markSaved === 'function') {
              try {
                const marked = await client.markSaved({
                  journalPosition: result.journalPosition,
                  journalEpoch: result.journalEpoch,
                })
                if (!current()) {
                  return { saved: false, reloaded: false, epoch, needsFollowUp: false, pendingDrain: false }
                }
                if (marked && typeof marked.canUndo === 'boolean' && typeof marked.canRedo === 'boolean') {
                  onJournalState?.({ canUndo: marked.canUndo, canRedo: marked.canRedo })
                }
                isCleanAfterSave = marked?.dirty === false
              } catch (cause) {
                console.warn('[PdfViewer] Post-save markSaved failed:', cause)
                if (!current()) {
                  return { saved: false, reloaded: false, epoch, needsFollowUp: false, pendingDrain: false }
                }
                isCleanAfterSave = epoch === editEpochRef.current
              }
            }
            if (!isCleanAfterSave || hasUncommittedText() || hasPendingCommentDraft?.()) {
              return { saved: false, reloaded: false, epoch, needsFollowUp: false, pendingDrain: false }
            }
            if (queuedEditsRef.current > 0) {
              return { saved: true, reloaded: false, epoch, needsFollowUp: false, pendingDrain: true }
            }
            dirtyRef.current = false
            onSaveSuccess()
            return { saved: true, reloaded: false, epoch, needsFollowUp: false, pendingDrain: false }
          }
          return { saved: true, reloaded: false, epoch, needsFollowUp: !isCleanAtEpoch(epoch), pendingDrain: false }
        } catch (cause) {
          if (!sameTarget) releaseUnusedTargetGrant(writeTargetPath)
          throw cause
        }
      })
      if (outcome.reloaded) {
        const pendingReload = pendingConflictReloadRef
          ? beginPendingConflictReload(pendingConflictReloadRef, filePath)
          : null
        preserveViewForReload()
        requestReload()
        if (pendingReload) {
          awaitingConflictReload = true
          await pendingReload.promise
        }
        return
      }
      if (!outcome.saved) return
      if (sameTarget) {
        if (outcome.pendingDrain) {
          await drainAndSyncSavedDirty(client, current, outcome.epoch)
        }
        return
      }
      await commitSaveAsTarget(writeTargetPath, client, current, outcome.epoch, outcome.needsFollowUp)
    } catch (cause) {
      if (!awaitingConflictReload && current() && !(cause instanceof MuPdfClientError && cause.code === 'save-cancelled')) {
        void alertDialog(errorMessage(cause))
      }
      throw cause
    } finally {
      if (savingOwner.current === client) {
        savingOwner.current = null
        setSavingClient(null)
      }
    }
  }, [baselineRef, blurActiveTextEditor, clientRef, commitSaveAsTarget, dirtyRef, discardFreshAnnotations,
    drainAndSyncSavedDirty, editEpochRef, filePath, flushBodyDrafts, flushCommentDraft, hasPendingCommentDraft,
    hasSignatures, hasUncommittedText, isCleanAtEpoch, language, mutationQueueRef, onJournalState, onSaveSuccess,
    pendingConflictReloadRef, preserveViewForReload, queuedEditsRef, releaseUnusedTargetGrant, requestReload])

  useEffect(() => {
    onRegisterSave(saveDocument)
    return () => onRegisterSave(null)
  }, [onRegisterSave, saveDocument])

  useEffect(() => () => {
    if (pendingConflictReloadRef) {
      cancelPendingConflictReload(pendingConflictReloadRef, {
        reason: 'Conflict reload cancelled because editor unmounted',
      })
    }
  }, [pendingConflictReloadRef])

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
    let awaitingConflictReload = false
    savingOwner.current = client
    setSavingClient(client)
    try {
      discardFreshAnnotations()
      blurActiveTextEditor()
      flushCommentDraft?.()
      flushBodyDrafts()
      await mutationQueueRef.current
      if (!current()) throw staleDocument()
      if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
      const targetPath = await selectGuardedSaveAsPath(editedPdfName(filePath), filePath)
      if (!current()) {
        if (targetPath) releaseUnusedTargetGrant(targetPath)
        throw staleDocument()
      }
      if (!targetPath) throw new MuPdfClientError('save-cancelled', pdfMessage(language, 'saveCancelled'))
      let writeTargetPath = targetPath
      let sameTarget = samePath(writeTargetPath, filePath)
      if (sameTarget && hasSignatures) {
        await alertDialog(pdfMessage(language, 'signed'))
        if (!current()) throw staleDocument()
        throw new MuPdfClientError('save-cancelled', pdfMessage(language, 'saveCancelled'))
      }
      let forceOverwrite = false
      if (sameTarget && baselineRef.current) {
        const latest = await desktopApi.files.stat(filePath)
        if (!current()) throw staleDocument()
        if (
          latest.exists !== false
          && (latest.size !== baselineRef.current.size || latest.modifiedAt !== baselineRef.current.modifiedAt)
        ) {
          const choice = await resolveFileConflictChoice({
            fileName: writeTargetPath.split(/[/\\]/).pop() || writeTargetPath,
            filePath: writeTargetPath,
            confirm: () => confirmDialog(pdfMessage(language, 'conflict')),
            conflictMessage: pdfMessage(language, 'conflict'),
          })
          if (!current()) throw staleDocument()
          if (choice === 'reload') {
            const pendingReload = pendingConflictReloadRef
              ? beginPendingConflictReload(pendingConflictReloadRef, filePath)
              : null
            preserveViewForReload()
            requestReload()
            if (pendingReload) {
              awaitingConflictReload = true
              await pendingReload.promise
            }
            return
          }
          if (choice === 'overwrite') {
            forceOverwrite = true
          } else if (choice === 'save-as') {
            const selected = await selectGuardedSaveAsPath(editedPdfName(filePath), filePath)
            if (!current()) {
              if (selected) releaseUnusedTargetGrant(selected)
              throw staleDocument()
            }
            if (!selected || samePath(selected, filePath)) {
              throw new MuPdfClientError('save-cancelled', pdfMessage(language, 'saveCancelled'))
            }
            writeTargetPath = selected
            sameTarget = false
          } else {
            throw new MuPdfClientError('save-cancelled', pdfMessage(language, 'saveCancelled'))
          }
        }
      }
      const outcome = await enqueuePdfSaveStep(mutationQueueRef, async () => {
        if (!current()) throw staleDocument()
        if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
        const epoch = editEpochRef.current
        try {
          const result = await client.save()
          if (!current()) throw staleDocument()
          const expectedBaseline = sameTarget && !forceOverwrite
            ? toSaveBaseline(baselineRef.current)
            : undefined
          try {
            await saveFileBuffer(
              writeTargetPath,
              result.data,
              forceOverwrite
                ? { forceOverwrite: true }
                : (expectedBaseline ? { expectedBaseline } : undefined),
            )
          } catch (error) {
            if (!isFileConflictError(error) || !sameTarget) {
              throw error
            }
            const choice = await resolveFileConflictChoice({
              fileName: writeTargetPath.split(/[/\\]/).pop() || writeTargetPath,
              filePath: writeTargetPath,
              confirm: () => confirmDialog(pdfMessage(language, 'conflict')),
              conflictMessage: pdfMessage(language, 'conflict'),
            })
            if (!current()) {
              throw staleDocument()
            }
            if (choice === 'overwrite') {
              await saveFileBuffer(writeTargetPath, result.data, { forceOverwrite: true })
            } else if (choice === 'reload') {
              return { saved: false, reloaded: true, epoch, needsFollowUp: false, pendingDrain: false }
            } else if (choice === 'save-as') {
              const selected = await selectGuardedSaveAsPath(editedPdfName(filePath), filePath)
              if (!current()) {
                if (selected) releaseUnusedTargetGrant(selected)
                throw staleDocument()
              }
              if (!selected || samePath(selected, filePath)) {
                throw new MuPdfClientError('save-cancelled', pdfMessage(language, 'saveCancelled'))
              }
              writeTargetPath = selected
              sameTarget = false
              await saveFileBuffer(writeTargetPath, result.data)
            } else {
              throw new MuPdfClientError('save-cancelled', pdfMessage(language, 'saveCancelled'))
            }
          }
          if (!current()) {
            if (!sameTarget) releaseUnusedTargetGrant(writeTargetPath)
            return { saved: false, reloaded: false, epoch, needsFollowUp: false, pendingDrain: false }
          }
          if (!sameTarget) {
            return { saved: true, reloaded: false, epoch, needsFollowUp: !isCleanAtEpoch(epoch), pendingDrain: false }
          }
          try {
            const stat = await desktopApi.files.stat(filePath)
            if (current()) baselineRef.current = stat.exists ? stat : null
          } catch (cause) {
            console.warn('[PdfViewer] Post-save stat failed:', cause)
            if (current()) baselineRef.current = null
          }
          let isCleanAfterSave = epoch === editEpochRef.current
          if (typeof client.markSaved === 'function') {
            try {
              const marked = await client.markSaved({
                journalPosition: result.journalPosition,
                journalEpoch: result.journalEpoch,
              })
              if (!current()) return { saved: false, reloaded: false, epoch, needsFollowUp: false, pendingDrain: false }
              if (marked && typeof marked.canUndo === 'boolean' && typeof marked.canRedo === 'boolean') {
                onJournalState?.({ canUndo: marked.canUndo, canRedo: marked.canRedo })
              }
              isCleanAfterSave = marked?.dirty === false
            } catch (cause) {
              console.warn('[PdfViewer] Post-save markSaved failed:', cause)
              if (!current()) return { saved: false, reloaded: false, epoch, needsFollowUp: false, pendingDrain: false }
              isCleanAfterSave = epoch === editEpochRef.current
            }
          }
          if (!isCleanAfterSave || hasUncommittedText() || hasPendingCommentDraft?.()) {
            return { saved: false, reloaded: false, epoch, needsFollowUp: false, pendingDrain: false }
          }
          if (queuedEditsRef.current > 0) {
            return { saved: true, reloaded: false, epoch, needsFollowUp: false, pendingDrain: true }
          }
          dirtyRef.current = false
          onSaveSuccess()
          return { saved: true, reloaded: false, epoch, needsFollowUp: false, pendingDrain: false }
        } catch (cause) {
          if (!sameTarget) releaseUnusedTargetGrant(writeTargetPath)
          throw cause
        }
      })
      if (outcome.reloaded) {
        const pendingReload = pendingConflictReloadRef
          ? beginPendingConflictReload(pendingConflictReloadRef, filePath)
          : null
        preserveViewForReload()
        requestReload()
        if (pendingReload) {
          awaitingConflictReload = true
          await pendingReload.promise
        }
        return
      }
      if (!outcome.saved) return
      if (sameTarget) {
        if (outcome.pendingDrain) {
          await drainAndSyncSavedDirty(client, current, outcome.epoch)
        }
        return
      }
      await commitSaveAsTarget(writeTargetPath, client, current, outcome.epoch, outcome.needsFollowUp)
    } catch (cause) {
      if (!awaitingConflictReload && current() && !(cause instanceof MuPdfClientError && cause.code === 'save-cancelled')) {
        void alertDialog(errorMessage(cause))
      }
      throw cause
    } finally {
      if (savingOwner.current === client) {
        savingOwner.current = null
        setSavingClient(null)
      }
    }
  }, [baselineRef, blurActiveTextEditor, clientRef, commitSaveAsTarget, dirtyRef, discardFreshAnnotations,
    drainAndSyncSavedDirty, editEpochRef, filePath, flushBodyDrafts, flushCommentDraft, hasPendingCommentDraft,
    hasSignatures, hasUncommittedText, isCleanAtEpoch, language, mutationQueueRef, onJournalState, onSaveSuccess,
    pendingConflictReloadRef, preserveViewForReload, queuedEditsRef, releaseUnusedTargetGrant, requestReload])

  const exportDocument = useCallback(async ({ format, pageIndices, signal, maxTotalBytes }: PdfExportOptions) => {
    const client = clientRef.current
    if (!client || savingOwner.current === client) {
      throw new MuPdfClientError('save-unavailable', 'The PDF is not ready to export or a save is already in progress')
    }
    if (canCopy === false) {
      const err = new MuPdfClientError('copy-not-permitted', pdfMessage(language, 'copyNotPermitted'))
      void alertDialog(err.message)
      throw err
    }
    throwIfExportAborted(signal, language)
    const uniquePages = [...new Set(pageIndices)].filter((index) => Number.isInteger(index) && index >= 0)
    if (uniquePages.length === 0) {
      throw new MuPdfClientError('invalid-page', 'At least one PDF page must be selected for export')
    }
    const current = () => clientRef.current === client
    savingOwner.current = client
    setSavingClient(client)
    let targetPath: string | null = null
    try {
      discardFreshAnnotations()
      blurActiveTextEditor()
      flushCommentDraft?.()
      flushBodyDrafts()
      await awaitWithExportAbort(mutationQueueRef.current, signal, language)
      if (!current()) throw staleDocument()
      throwIfExportAborted(signal, language)
      if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))

      const defaultName = format === 'pdf'
        ? exportedPdfName(filePath)
        : exportedImageName(filePath, uniquePages)
      targetPath = await selectGuardedSaveAsPath(defaultName, filePath, {
        wrapSelectPromise: (selectPromise) => awaitWithExportAbort(selectPromise, signal, language).catch((cause) => {
          if (signal?.aborted) {
            void selectPromise.then((late) => {
              if (late?.path) releaseUnusedTargetGrant(late.path)
            }, () => undefined)
          }
          throw cause
        }),
      })
      if (!current()) throw staleDocument()
      throwIfExportAborted(signal, language)
      if (!targetPath) throw new MuPdfClientError('export-cancelled', pdfMessage(language, 'exportCancelled'))

      discardFreshAnnotations()
      blurActiveTextEditor()
      flushCommentDraft?.()
      flushBodyDrafts()
      const outputBytes = await enqueuePdfSaveStep(mutationQueueRef, async () => {
        if (!current()) throw staleDocument()
        throwIfExportAborted(signal, language)
        if (client.isDegraded) throw new MuPdfClientError('worker-degraded', pdfMessage(language, 'workerDegraded'))
        const livePageCount = getPageCount
          ? getPageCount()
          : (typeof client.pageCount === 'number' ? client.pageCount : null)
        if (
          livePageCount !== null
          && uniquePages.some((pageIndex) => pageIndex < 0 || pageIndex >= livePageCount)
        ) {
          throw new MuPdfClientError('invalid-page', 'The requested PDF page is out of range')
        }
        return buildPdfExportBytes({
          client,
          format,
          pageIndices: uniquePages,
          language,
          isCurrent: current,
          canCopy,
          signal,
          maxTotalBytes,
        })
      })
      if (!current()) throw staleDocument()
      throwIfExportAborted(signal, language)
      await saveFileBuffer(targetPath, toArrayBuffer(outputBytes))
    } catch (cause) {
      if (current() && !(cause instanceof MuPdfClientError && ['export-cancelled', 'save-cancelled'].includes(cause.code))) {
        void alertDialog(errorMessage(cause))
      }
      throw cause
    } finally {
      if (targetPath) releaseUnusedTargetGrant(targetPath)
      if (savingOwner.current === client) {
        savingOwner.current = null
        setSavingClient(null)
      }
    }
  }, [blurActiveTextEditor, canCopy, clientRef, discardFreshAnnotations, filePath, flushBodyDrafts, flushCommentDraft,
    getPageCount, language, mutationQueueRef, releaseUnusedTargetGrant])

  return {
    saving: savingClient !== null && savingClient === clientRef.current,
    saveInlineText,
    saveAsDocument,
    exportDocument,
  }
}
