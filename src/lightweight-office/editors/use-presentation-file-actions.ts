import { useCallback, useEffect, useState, type MutableRefObject } from 'react'
import { desktopApi } from '@/platform'
import { AppError } from '@/platform/app-error'
import { useTranslation } from '@/lib/i18n/runtime'
import { isSamePath } from '@/lib/path'
import { useEditorStore } from '@/stores/editor.store'
import type { PresentationEditOperation, PresentationEditResult } from '@/types/presentation'
import { readPresentationBuffer, saveFileBuffer } from '../utils/file-io'
import type { PresentationFileSession } from '../utils/presentation-file-session'

interface Actions {
  file: PresentationFileSession
  adoptEditedSlide: (index: number, count: number) => void
  contentChanged: () => void
  beforeSaveRef?: MutableRefObject<(() => Promise<void>) | null>
  onDirty?: () => void
  onSaveSuccess?: () => void
  onRegisterSave?: (fn: (() => Promise<void>) | null) => void
}

async function selectSaveTarget(path: string): Promise<string | null> {
  if (desktopApi.files.getGrantId(path)) return path
  const defaultName = path.split(/[/\\]/).pop() || 'presentation.pptx'
  return (await desktopApi.files.selectSaveFile(defaultName))?.path ?? null
}

export function usePresentationFileActions({
  file, adoptEditedSlide, contentChanged, beforeSaveRef, onDirty, onSaveSuccess, onRegisterSave,
}: Actions) {
  const { t } = useTranslation()
  const setCurrentFile = useEditorStore((state) => state.setCurrentFile)
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState('')

  useEffect(() => {
    setEditBusy(false)
    setEditError('')
  }, [file])

  const ensureFileBytes = useCallback(async () => {
    if (file.bytes) return
    const { buffer } = await readPresentationBuffer(file.path, { cache: false })
    if (!file.bytes) file.bytes = buffer
  }, [file])

  useEffect(() => {
    onRegisterSave?.(async () => {
      await beforeSaveRef?.current?.()
      await ensureFileBytes()
      await file.save(selectSaveTarget, saveFileBuffer, (target) => {
        onSaveSuccess?.()
        if (!isSamePath(target, file.path)) setCurrentFile(target)
      })
    })
    return () => onRegisterSave?.(null)
  }, [beforeSaveRef, ensureFileBytes, file, onRegisterSave, onSaveSuccess, setCurrentFile])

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
      await ensureFileBytes()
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
  }, [adoptEditedSlide, contentChanged, describeEditError, ensureFileBytes, file, onDirty])

  return { editBusy, editError, setEditError, executeEditOperation }
}
