import { useCallback, useEffect, useState, type MutableRefObject } from 'react'
import { desktopApi } from '@/platform'
import { AppError } from '@/platform/app-error'
import { useTranslation } from '@/lib/i18n/runtime'
import { isSamePath } from '@/lib/path'
import { useEditorStore } from '@/stores/editor.store'
import type { PresentationEditOperation, PresentationEditResult } from '@/types/presentation'
import { registerDocumentSaveAs } from '../document-shortcuts'
import { saveFileBuffer } from '../utils/file-io'
import type { PresentationFileSession } from '../utils/presentation-file-session'
import { checkSaveConflict, type FileBaselineStat } from '../utils/save-conflict'

interface Actions {
  file: PresentationFileSession
  adoptEditedSlide: (index: number, count: number) => void
  contentChanged: () => void
  beforeSaveRef?: MutableRefObject<(() => Promise<void>) | null>
  reloadToken?: number
  onReload?: () => void
  onDirty?: () => void
  onSaveSuccess?: () => void
  onRegisterSave?: (fn: (() => Promise<void>) | null) => void
  onRegisterSaveAs?: (fn: (() => Promise<void>) | null) => void
}

async function promptSaveAsTarget(path: string): Promise<string | null> {
  const defaultName = path.split(/[/\\]/).pop() || 'presentation.pptx'
  return (await desktopApi.files.selectSaveFile(defaultName))?.path ?? null
}

async function readBaselineStat(path: string): Promise<FileBaselineStat | null> {
  const stat = await desktopApi.files.stat(path)
  return stat.exists ? { size: stat.size, modifiedAt: stat.modifiedAt } : null
}

export function usePresentationFileActions({
  file,
  adoptEditedSlide,
  contentChanged,
  beforeSaveRef,
  reloadToken = 0,
  onReload,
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

  useEffect(() => {
    if (!isSamePath(file.targetPath, file.path)) {
      file.setBaselineStat(null)
      return
    }
    let cancelled = false
    void readBaselineStat(file.path)
      .then((stat) => {
        if (!cancelled) file.setBaselineStat(stat)
      })
      .catch(() => {
        if (!cancelled) file.setBaselineStat(null)
      })
    return () => {
      cancelled = true
    }
  }, [file, reloadToken])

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
        return promptSaveAsTarget(suggestedPath)
      }
      try {
        const existing = await desktopApi.files.stat(suggestedPath)
        if (existing.exists) {
          return promptSaveAsTarget(suggestedPath)
        }
      } catch {
        return promptSaveAsTarget(suggestedPath)
      }
      return suggestedPath
    }

    const decision = await checkSaveConflict({
      filePath: suggestedPath,
      baseline: file.baselineStat,
      stat: (path) => desktopApi.files.stat(path),
      confirm: (message) => window.confirm(message),
      conflictMessage: t('appShell.externalSaveConflict'),
    })
    if (decision === 'reload') {
      file.bytes = null
      file.setBaselineStat(null)
      onSaveSuccess?.()
      onReload?.()
      return null
    }
    if (decision === 'save-as' || !desktopApi.files.getGrantId(suggestedPath)) {
      return promptSaveAsTarget(suggestedPath)
    }
    return suggestedPath
  }, [file, onReload, onSaveSuccess, t])

  const save = useCallback(async () => {
    setEditError('')
    try {
      await beforeSaveRef?.current?.()
      await file.save(
        selectSaveTarget,
        saveFileBuffer,
        (target) => {
          onSaveSuccess?.()
          if (!isSamePath(target, file.path)) setCurrentFile(target)
        },
        readBaselineStat,
      )
    } catch (error) {
      console.error('[PresentationViewer] Presentation save failed:', error)
      setEditError(describeSaveError(error))
      throw error
    }
  }, [beforeSaveRef, describeSaveError, file, onSaveSuccess, selectSaveTarget, setCurrentFile])

  const saveAs = useCallback(async () => {
    setEditError('')
    try {
      await beforeSaveRef?.current?.()
      await file.save(
        promptSaveAsTarget,
        saveFileBuffer,
        (target) => {
          onSaveSuccess?.()
          if (!isSamePath(target, file.path)) setCurrentFile(target)
        },
        readBaselineStat,
      )
    } catch (error) {
      console.error('[PresentationViewer] Presentation Save As failed:', error)
      setEditError(describeSaveError(error))
      throw error
    }
  }, [beforeSaveRef, describeSaveError, file, onSaveSuccess, setCurrentFile])

  useEffect(() => {
    onRegisterSave?.(save)
    return () => onRegisterSave?.(null)
  }, [onRegisterSave, save])

  useEffect(() => {
    onRegisterSaveAs?.(saveAs)
    const unregisterBridge = registerDocumentSaveAs(saveAs)
    return () => {
      onRegisterSaveAs?.(null)
      unregisterBridge()
    }
  }, [onRegisterSaveAs, saveAs])

  const describeEditError = useCallback((error: unknown) => {
    const { code, message } = AppError.from(error)
    if (code === 'presentation-cannot-delete-only-slide') return t('presentationViewer.cannotDeleteOnlySlide')
    if (code === 'dependency-missing') return t('presentationViewer.editorUnavailable')
    if (code.startsWith('presentation-reuse')) return t('presentationViewer.reuseFailed')
    console.warn('[PresentationViewer] edit operation failed:', code, message)
    return t('presentationViewer.editFailedGeneric')
  }, [t])

  const executeEditOperation = useCallback(async (
    operation: PresentationEditOperation,
  ): Promise<PresentationEditResult | null> => {
    setEditError('')
    try {
      return await file.edit(operation, (request) => desktopApi.documents.editPresentation(request), (result) => {
        adoptEditedSlide(result.currentSlideIndex, result.slideCount)
        contentChanged()
        onDirty?.()
      }, setEditBusy)
    } catch (error) {
      console.error('[PresentationViewer] Presentation edit failed:', error)
      setEditError(describeEditError(error))
      return null
    }
  }, [adoptEditedSlide, contentChanged, describeEditError, file, onDirty])

  return { editBusy, editError, setEditError, executeEditOperation, save, saveAs }
}
