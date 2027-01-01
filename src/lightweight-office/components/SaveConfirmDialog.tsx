import { useCallback, useEffect, useRef, useState } from 'react'
import { TriangleAlert, X } from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import type { LanguageCode } from '@/lib/i18n'
import { useModalDialog } from '@/lib/use-modal-dialog'
import { isImeComposing } from '@/lib/ime'
import { getParentDirectoryPath } from '../document-tabs'

export interface SaveConfirmCustomDialog {
  title: string
  message: string
  primaryText: string
  secondaryText: string
  tertiaryText: string
  disableLetterShortcuts?: boolean
  disableEnterShortcut?: boolean
  onTertiary: () => void | Promise<void>
}

interface SaveConfirmDialogProps {
  fileName: string
  filePath?: string
  isOpen: boolean
  onSave: () => void | Promise<void>
  onDontSave: () => void
  onCancel: () => void
  customDialog?: SaveConfirmCustomDialog
}

interface SaveConfirmTexts {
  title: string
  message: (fileName: string) => string
  save: string
  dontSave: string
  cancel: string
}

const SAVE_CONFIRM_TEXTS: Record<LanguageCode, SaveConfirmTexts> = {
  'zh-CN': {
    title: '是否保存文档？',
    message: (f) => `是否保存对 "${f}" 的更改？`,
    save: '保存(S)',
    dontSave: '不保存(N)',
    cancel: '取消',
  },
  en: {
    title: 'Save Document?',
    message: (f) => `Do you want to save the changes you made to "${f}"?`,
    save: 'Save (S)',
    dontSave: "Don't Save (N)",
    cancel: 'Cancel',
  },
  ja: {
    title: 'ドキュメントを保存しますか？',
    message: (f) => `"${f}" への変更を保存しますか？`,
    save: '保存 (S)',
    dontSave: '保存しない (N)',
    cancel: 'キャンセル',
  },
  es: {
    title: '¿Guardar documento?',
    message: (f) => `¿Desea guardar los cambios en "${f}"?`,
    save: 'Guardar (S)',
    dontSave: 'No guardar (N)',
    cancel: 'Cancelar',
  },
  pt: {
    title: 'Salvar documento?',
    message: (f) => `Deseja salvar as alterações em "${f}"?`,
    save: 'Salvar (S)',
    dontSave: 'Não salvar (N)',
    cancel: 'Cancelar',
  },
  de: {
    title: 'Dokument speichern?',
    message: (f) => `Möchten Sie die Änderungen an "${f}" speichern?`,
    save: 'Speichern (S)',
    dontSave: 'Nicht speichern (N)',
    cancel: 'Abbrechen',
  },
  fr: {
    title: 'Enregistrer le document ?',
    message: (f) => `Voulez-vous enregistrer les modifications apportées à « ${f} » ?`,
    save: 'Enregistrer (S)',
    dontSave: 'Ne pas enregistrer (N)',
    cancel: 'Annuler',
  },
  ru: {
    title: 'Сохранить документ?',
    message: (f) => `Сохранить изменения в файле "${f}"?`,
    save: 'Сохранить (S)',
    dontSave: 'Не сохранять (N)',
    cancel: 'Отмена',
  },
  ar: {
    title: 'هل تريد حفظ المستند؟',
    message: (f) => `هل تريد حفظ التغييرات التي تم إجراؤها على "${f}"؟`,
    save: 'حفظ (S)',
    dontSave: 'عدم الحفظ (N)',
    cancel: 'إلغاء',
  },
}

export function SaveConfirmDialog({
  fileName,
  filePath,
  isOpen,
  onSave,
  onDontSave,
  onCancel,
  customDialog,
}: SaveConfirmDialogProps) {
  const { language, t } = useTranslation()
  const dialogRef = useModalDialog<HTMLElement>({ open: isOpen, closeOnEsc: false })
  const texts = SAVE_CONFIRM_TEXTS[language as LanguageCode] ?? SAVE_CONFIRM_TEXTS.en
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const savingRef = useRef(false)

  useEffect(() => {
    setSaveError(false)
  }, [fileName, filePath, isOpen])

  // Guard against double-trigger (rapid Enter/S/clicks) and surface async save
  // failures instead of dropping the rejection and letting the user assume the
  // document was saved.
  const handleSave = useCallback(async () => {
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    dialogRef.current?.focus()
    setSaveError(false)
    try {
      await onSave()
    } catch (error) {
      console.warn('[SaveConfirmDialog] Save failed:', error)
      setSaveError(true)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }, [dialogRef, onSave])

  useEffect(() => {
    if (!isOpen) return

    const handleKeyDown = (event: KeyboardEvent) => {
      // Ignore keys that are part of IME composition, not an explicit answer.
      if (isImeComposing(event)) return
      // Prevent propagation to underlying editors
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (!savingRef.current) onCancel()
        return
      }

      if (!customDialog?.disableLetterShortcuts && (event.key === 's' || event.key === 'S')) {
        if (!event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault()
          event.stopPropagation()
          void handleSave()
          return
        }
      }

      if (!customDialog?.disableLetterShortcuts && (event.key === 'n' || event.key === 'N')) {
        if (!event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault()
          event.stopPropagation()
          if (!savingRef.current) onDontSave()
          return
        }
      }

      if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault()
        event.stopPropagation()
        if (!customDialog?.disableEnterShortcut) {
          void handleSave()
        }
        return
      }
    }

    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [customDialog?.disableEnterShortcut, customDialog?.disableLetterShortcuts, isOpen, onCancel, onDontSave, handleSave])

  if (!isOpen) return null

  const titleText = customDialog ? customDialog.title : texts.title
  const messageText = customDialog ? customDialog.message : texts.message(fileName)
  const parentDir = filePath && filePath !== fileName ? getParentDirectoryPath(filePath) : null
  const saveText = customDialog ? customDialog.primaryText : texts.save
  const dontSaveText = customDialog ? customDialog.secondaryText : texts.dontSave
  const cancelText = customDialog ? customDialog.tertiaryText : texts.cancel
  const handleTertiaryClick = () => {
    if (customDialog) {
      void customDialog.onTertiary()
      return
    }
    onCancel()
  }

  return (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 p-4 backdrop-blur-[1px] select-none"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !savingRef.current) onCancel()
      }}
    >
      <section
        className="flex w-full max-w-[420px] flex-col rounded-2xl border border-black/10 bg-[#f9f9f9] p-5 text-[#1f1f1f] shadow-2xl dark:border-white/10 dark:bg-[#202020] dark:text-[#f5f5f5]"
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-busy={saving}
        aria-modal="true"
        aria-label={titleText}
      >
        <header className="flex items-center justify-between">
          <h2 className="flex items-center gap-2.5 text-[16px] font-semibold text-foreground dark:text-[#f5f5f5]">
            <TriangleAlert className="h-5 w-5 text-amber-500 fill-amber-500/20 shrink-0" />
            {titleText}
          </h2>
          <button
            type="button"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/10 dark:hover:text-[#f5f5f5] transition-colors"
            aria-label={texts.cancel}
            onClick={onCancel}
            disabled={saving}
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="mt-4 mb-6">
          <p className="text-[14px] leading-relaxed text-foreground/90 dark:text-[#e0e0e0]">
            {messageText}
          </p>
          {parentDir && (
            <p
              className="mt-1.5 truncate font-mono text-[12px] text-muted-foreground"
              title={filePath}
              data-testid="save-confirm-file-path"
            >
              {parentDir}
            </p>
          )}
          {saveError && (
            <p className="mt-2 text-[13px] text-red-600 dark:text-red-400" role="alert">
              {t('recentFiles.errorOperationFailed')}
            </p>
          )}
        </div>

        <footer className="flex items-center justify-end gap-2.5">
          <button
            type="button"
            className="flex h-8 min-w-[76px] items-center justify-center rounded-lg bg-[#0078d4] px-4 text-[13px] font-medium text-white shadow-sm hover:bg-[#106ebe] active:bg-[#005a9e] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            onClick={() => void handleSave()}
            disabled={saving}
          >
            {saveText}
          </button>
          <button
            type="button"
            className="flex h-8 min-w-[76px] items-center justify-center rounded-lg border border-black/10 bg-secondary/80 px-4 text-[13px] font-medium text-foreground hover:bg-secondary active:bg-secondary/60 dark:border-white/10 dark:bg-[#303030] dark:text-[#f5f5f5] dark:hover:bg-[#3a3a3a] transition-colors cursor-pointer"
            onClick={onDontSave}
            disabled={saving}
          >
            {dontSaveText}
          </button>
          <button
            type="button"
            className="flex h-8 min-w-[64px] items-center justify-center rounded-lg border border-black/10 bg-secondary/80 px-4 text-[13px] font-medium text-foreground hover:bg-secondary active:bg-secondary/60 dark:border-white/10 dark:bg-[#303030] dark:text-[#f5f5f5] dark:hover:bg-[#3a3a3a] transition-colors cursor-pointer"
            onClick={handleTertiaryClick}
            disabled={saving}
          >
            {cancelText}
          </button>
        </footer>
      </section>
    </div>
  )
}
