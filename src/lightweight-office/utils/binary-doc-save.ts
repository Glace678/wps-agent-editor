import { AppError, errorMessage } from '@/platform/app-error'
import { alertDialog } from '@/platform/dialogs'
import type { TranslationKey } from '@/lib/i18n/types'
import type { DocumentSaveHandler, DocumentSaveOutcome } from './save-conflict'

export type BinaryDocKind = 'word' | 'excel' | 'slide' | 'pdf'

const CANCELLED_ERROR_CODES = new Set(['cancelled', 'save-cancelled'])

export function isSaveCancelledError(error: unknown, cancelledMessage?: string): boolean {
  const normalizedCancelled = cancelledMessage?.trim()
  if (typeof error === 'string') {
    return Boolean(normalizedCancelled && error.trim() === normalizedCancelled)
  }
  if (typeof error !== 'object' || error === null) return false
  const record = error as {
    code?: unknown
    messageKey?: unknown
    name?: unknown
    message?: unknown
  }
  if (typeof record.code === 'string' && CANCELLED_ERROR_CODES.has(record.code)) return true
  if (record.messageKey === 'errors.cancelled') return true
  if (record.name === 'AbortError') return true
  if (normalizedCancelled && typeof record.message === 'string' && record.message.trim() === normalizedCancelled) {
    return true
  }
  return false
}

export function formatBinarySaveError(error: unknown, fallbackMessage: string): string {
  let detail = ''
  if (error instanceof AppError) {
    detail = error.localizedMessage().trim()
  } else if (error instanceof Error) {
    detail = error.message.trim() ? errorMessage(error).trim() : ''
  } else if (typeof error === 'string') {
    detail = error.trim()
  } else if (typeof error === 'object' && error !== null && ('message' in error || 'code' in error || 'messageKey' in error)) {
    detail = errorMessage(error).trim()
  }
  if (!detail || detail === fallbackMessage) return fallbackMessage
  return `${fallbackMessage}\n${detail}`
}

export function handleBinaryDocSave(
  save: DocumentSaveHandler | null | undefined,
  options: {
    kind: BinaryDocKind
    t: (key: TranslationKey) => string
    alert?: (message: string) => unknown
    onError?: (message: string, error: unknown) => void
  },
): Promise<void> | undefined {
  if (!save) return undefined
  const reportFailure = async (error: unknown) => {
    const logError = options.onError ?? ((message: string, cause: unknown) => console.error(message, cause))
    logError('Document save failed', error)
    // Skip alerting on explicit user cancellations and for PDF saves, where
    // use-pdf-save already alerts before rethrowing so we avoid duplicate dialogs.
    if (options.kind === 'pdf' || isSaveCancelledError(error, options.t('errors.cancelled'))) {
      return
    }
    const notify = options.alert ?? ((message: string) => alertDialog(message))
    try {
      await notify(formatBinarySaveError(error, options.t('recentFiles.errorOperationFailed')))
    } catch (notifyError) {
      logError('Document save alert failed', notifyError)
    }
  }
  let pending: Promise<DocumentSaveOutcome | void> | undefined
  try {
    pending = save()
  } catch (error) {
    void reportFailure(error)
    return undefined
  }
  if (!pending) return undefined
  return pending.then(() => undefined, reportFailure)
}
