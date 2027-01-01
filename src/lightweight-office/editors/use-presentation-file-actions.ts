import { useCallback, useEffect, useState, type MutableRefObject } from 'react'
import { desktopApi } from '@/platform'
import { AppError } from '@/platform/app-error'
import { confirmDialog } from '@/platform/dialogs'
import { useTranslation } from '@/lib/i18n/runtime'
import { isSamePath } from '@/lib/path'
import { useEditorStore } from '@/stores/editor.store'
import type { PresentationEditOperation, PresentationEditResult } from '@/types/presentation'
import { registerActiveEditorCommands } from '../document-shortcuts'
import { invalidatePreparedFileCache, readPresentationBuffer, saveFileBuffer } from '../utils/file-io'
import type { PresentationFileSession } from '../utils/presentation-file-session'
import { readFileBaselineStat } from '../utils/save-conflict'
import { selectGuardedSaveAsPath } from '../utils/save-as-guard'

interface Actions {
  file: PresentationFileSession
  adoptEditedSlide: (
    index: number,
    count: number,
    options?: { preserveCurrentSlide?: boolean },
  ) => void
  contentChanged: () => void
  beforeSaveRef?: MutableRefObject<(() => Promise<void>) | null>
  onDirty?: () => void
  onSaveSuccess?: (savedPath?: string) => void
  onRegisterSave?: (fn: (() => Promise<void>) | null) => void
  onRegisterSaveAs?: (fn: (() => Promise<void>) | null) => void
}

async function promptSaveAsTarget(path: string, sourcePath: string): Promise<string | null> {
  const defaultName = path.split(/[/\\]/).pop() || 'presentation.pptx'
  return selectGuardedSaveAsPath(defaultName, sourcePath)
}

export function usePresentationFileActions({
  file,
  adoptEditedSlide,
  contentChanged,
  beforeSaveRef,
  onDirty,
  onSaveSuccess,
  onRegisterSave,
  onRegisterSaveAs,
}: Actions) {
  const { t } = useTranslation()
  const setCurrentFile = useEditorStore((state) => state.setCurrentFile)
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState('')

  useEffect(() => {
    setEditBusy(false)
    setEditError('')
  }, [file])

  const describeSaveError = useCallback((error: unknown) => {
    const appError = AppError.from(error)
    switch (appError.code) {
      case 'permission-denied':
        return t('errors.permission-denied')
      case 'not-found':
        return t('errors.not-found')
      case 'already-exists':
        return t('errors.already-exists')
      case 'io-error':
        return t('errors.io-error')
      case 'timeout':
        return t('errors.timeout')
      case 'dependency-missing':
        return t('errors.dependency-missing')
      case 'unsupported':
        return t('errors.unsupported')
      case 'cancelled':
        return t('errors.cancelled')
      default: {
        if (appError.messageKey) {
          const localized = appError.localizedMessage()
          if (localized && localized !== appError.messageKey) return localized
        }
        return t('errors.io-error')
      }
    }
  }, [t])

  const selectSaveTarget = useCallback(async (suggestedPath: string): Promise<string | null> => {
    const isConvertedSiblingTarget = !isSamePath(suggestedPath, file.path) && !file.hasSavedTarget
    if (isConvertedSiblingTarget) {
      if (!desktopApi.files.getGrantId(suggestedPath)) {
        return promptSaveAsTarget(suggestedPath, file.path)
      }
      try {
        const existing = await desktopApi.files.stat(suggestedPath)
        if (existing.exists) {
          return promptSaveAsTarget(suggestedPath, file.path)
        }
      } catch {
        return promptSaveAsTarget(suggestedPath, file.path)
      }
      return suggestedPath
    }
    if (desktopApi.files.getGrantId(suggestedPath)) return suggestedPath
    return promptSaveAsTarget(suggestedPath, file.path)
  }, [file])

  const writeAndInvalidate = useCallback(async (
    path: string,
    buffer: ArrayBuffer,
    options?: import('@/types/desktop-api').SaveDocumentOptions,
  ) => {
    await saveFileBuffer(path, buffer, options)
    invalidatePreparedFileCache(path)
  }, [])

  const reloadPresentation = useCallback(async (path: string) => {
    invalidatePreparedFileCache(path)
    const statPromise = readFileBaselineStat(path, (p) => desktopApi.files.stat(p))
    const { buffer } = await readPresentationBuffer(path, { clone: true })
    const baselineStat = await statPromise
    return { bytes: buffer, baselineStat }
  }, [])

  const handleReloaded = useCallback(() => {
    contentChanged()
    onSaveSuccess?.()
  }, [contentChanged, onSaveSuccess])

  const save = useCallback(async () => {
    setEditError('')
    try {
      await beforeSaveRef?.current?.()
      const savedPath = await file.save(
        selectSaveTarget,
        writeAndInvalidate,
        (target) => {
          onSaveSuccess?.(target)
          if (!isSamePath(target, file.path)) {
            setCurrentFile(target)
          }
        },
        {
          stat: (path) => desktopApi.files.stat(path),
          confirm: (message) => confirmDialog(message),
          conflictMessage: t('appShell.externalSaveConflict'),
          selectSaveAsTarget: (suggestedPath) => promptSaveAsTarget(suggestedPath, file.path),
          reload: reloadPresentation,
          onReloaded: handleReloaded,
        },
      )
      if (!savedPath) {
        throw new AppError({
          code: 'cancelled',
          message: t('errors.cancelled'),
          messageKey: 'errors.cancelled',
        })
      }
    } catch (error) {
      const appError = AppError.from(error)
      if (appError.code !== 'cancelled') {
        console.error('[PresentationViewer] Presentation save failed:', error)
        setEditError(describeSaveError(error))
      }
      throw error
    }
  }, [beforeSaveRef, describeSaveError, file, handleReloaded, onSaveSuccess, reloadPresentation, selectSaveTarget, setCurrentFile, t, writeAndInvalidate])

  const saveAs = useCallback(async () => {
    setEditError('')
    try {
      await beforeSaveRef?.current?.()
      const savedPath = await file.save(
        (suggestedPath) => promptSaveAsTarget(suggestedPath, file.path),
        writeAndInvalidate,
        (target) => {
          onSaveSuccess?.(target)
          if (!isSamePath(target, file.path)) {
            setCurrentFile(target)
          }
        },
        {
          stat: (path) => desktopApi.files.stat(path),
          reload: reloadPresentation,
          onReloaded: handleReloaded,
        },
      )
      if (!savedPath) {
        throw new AppError({
          code: 'cancelled',
          message: t('errors.cancelled'),
          messageKey: 'errors.cancelled',
        })
      }
    } catch (error) {
      const appError = AppError.from(error)
      if (appError.code !== 'cancelled') {
        console.error('[PresentationViewer] Presentation Save As failed:', error)
        setEditError(describeSaveError(error))
      }
      throw error
    }
  }, [beforeSaveRef, describeSaveError, file, handleReloaded, onSaveSuccess, reloadPresentation, setCurrentFile, t, writeAndInvalidate])

  useEffect(() => {
    onRegisterSave?.(save)
    return () => onRegisterSave?.(null)
  }, [onRegisterSave, save])

  useEffect(() => {
    onRegisterSaveAs?.(saveAs)
    const unregisterBridge = registerActiveEditorCommands({
      ownsNonEditableDocument: true,
      saveAs,
    })
    return () => {
      onRegisterSaveAs?.(null)
      unregisterBridge()
    }
  }, [onRegisterSaveAs, saveAs])

  const describeEditError = useCallback((error: unknown) => {
    const { code, message, details } = AppError.from(error)
    if (code === 'presentation-cannot-delete-only-slide') return t('presentationViewer.cannotDeleteOnlySlide')
    if (code === 'dependency-missing') return t('presentationViewer.editorUnavailable')
    if (code === 'presentation-reuse-conformance-mismatch') {
      const record = typeof details === 'object' && details !== null
        ? (details as Record<string, unknown>)
        : null
      const formatConformance = (value: unknown) =>
        value === 'strict' ? 'Strict OOXML' : value === 'transitional' ? 'Transitional OOXML' : null
      const source = formatConformance(record?.sourceConformance)
      const destination = formatConformance(record?.destinationConformance)
      if (source && destination) {
        return t('presentationViewer.reuseConformanceMismatch', { source, destination })
      }
      return t('errors.presentation-reuse-conformance-mismatch')
    }
    if (code.startsWith('presentation-reuse')) return t('presentationViewer.reuseFailed')
    console.warn('[PresentationViewer] edit operation failed:', code, message)
    return t('presentationViewer.editFailedGeneric')
  }, [t])

  const syncDirtyState = useCallback(() => {
    if (file.isDirty) {
      onDirty?.()
    } else {
      onSaveSuccess?.()
    }
  }, [file, onDirty, onSaveSuccess])

  const undo = useCallback(async (): Promise<boolean> => {
    setEditError('')
    const entry = await file.undo()
    if (!entry) return false
    adoptEditedSlide(entry.slideIndex, entry.slideCount)
    contentChanged()
    syncDirtyState()
    return true
  }, [adoptEditedSlide, contentChanged, file, syncDirtyState])

  const redo = useCallback(async (): Promise<boolean> => {
    setEditError('')
    const entry = await file.redo()
    if (!entry) return false
    adoptEditedSlide(entry.slideIndex, entry.slideCount)
    contentChanged()
    syncDirtyState()
    return true
  }, [adoptEditedSlide, contentChanged, file, syncDirtyState])

  const executeEditOperation = useCallback(async (
    operation: PresentationEditOperation,
  ): Promise<PresentationEditResult | null> => {
    setEditError('')
    const isVisualMutation = operation.type !== 'updateNotes'
    try {
      return await file.edit(operation, (request) => desktopApi.documents.editPresentation(request), (result) => {
        if (isVisualMutation) {
          adoptEditedSlide(
            result.currentSlideIndex,
            result.slideCount,
            operation.type === 'updateNodeText' ? { preserveCurrentSlide: true } : undefined,
          )
          contentChanged()
        }
        onDirty?.()
      }, setEditBusy)
    } catch (error) {
      console.error('[PresentationViewer] Presentation edit failed:', error)
      setEditError(describeEditError(error))
      return null
    }
  }, [adoptEditedSlide, contentChanged, describeEditError, file, onDirty])

  const inspectSlide = useCallback(async (slideIndex: number) => {
    try {
      const result = await file.inspect(
        { type: 'inspect', slideIndex },
        (request) => desktopApi.documents.editPresentation(request),
      )
      return result?.slide ?? null
    } catch (error) {
      console.warn('[PresentationViewer] Failed to inspect slide:', error)
      return null
    }
  }, [file])

  return { editBusy, editError, setEditError, executeEditOperation, inspectSlide, undo, redo, save, saveAs }
}
