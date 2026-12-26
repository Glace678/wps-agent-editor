import { getFallbackTranslation } from '@/lib/i18n/locale-loader'
import { t } from '@/lib/i18n/translate'
import type { TranslationKey } from '@/lib/i18n/types'
import type { AppErrorCode, AppErrorData } from '@/types/desktop-api'

const RENDERER_ERROR_CODES = new Set<string>([
  'desktop-api-unavailable',
  'invalid-response',
  'invoke-failed',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isKnownAppErrorCode(value: unknown): value is AppErrorCode {
  if (typeof value !== 'string' || !value) return false
  if (RENDERER_ERROR_CODES.has(value)) return true
  return Object.prototype.hasOwnProperty.call(getFallbackTranslation().errors, value)
}

function parseSerializedError(value: string): unknown {
  const trimmed = value.trim()
  if (!trimmed.startsWith('{')) return value
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return value
  }
}

export class AppError extends Error implements AppErrorData {
  readonly code: AppErrorCode
  readonly messageKey?: string
  readonly details?: unknown
  readonly retryable?: boolean
  readonly command?: string
  override readonly cause?: unknown

  constructor(data: AppErrorData, cause?: unknown) {
    super(data.message)
    this.name = 'AppError'
    this.code = data.code
    this.messageKey = data.messageKey
    this.details = data.details
    this.retryable = data.retryable
    this.command = data.command
    this.cause = cause
  }

  static from(error: unknown, command?: string): AppError {
    if (error instanceof AppError) {
      if (!command || error.command) return error
      return new AppError({
        code: error.code,
        messageKey: error.messageKey,
        message: error.message,
        details: error.details,
        retryable: error.retryable,
        command,
      }, error.cause)
    }

    if (error instanceof Error && !('code' in error) && !('messageKey' in error)) {
      const parsed = parseSerializedError(error.message)
      if (isRecord(parsed) && isKnownAppErrorCode(parsed.code)) {
        const message = typeof parsed.message === 'string'
          ? parsed.message
          : `Desktop command${command ? ` ${command}` : ''} failed`
        return new AppError({
          code: parsed.code,
          messageKey: typeof parsed.messageKey === 'string' ? parsed.messageKey : undefined,
          message,
          details: parsed.details,
          retryable: typeof parsed.retryable === 'boolean' ? parsed.retryable : undefined,
          command: command ?? (typeof parsed.command === 'string' ? parsed.command : undefined),
        }, error)
      }
      return new AppError({ code: 'invoke-failed', message: error.message, command }, error)
    }

    const parsed = typeof error === 'string' ? parseSerializedError(error) : error
    if (isRecord(parsed)) {
      const code: AppErrorCode = isKnownAppErrorCode(parsed.code)
        ? parsed.code
        : 'invoke-failed'
      const message = typeof parsed.message === 'string'
        ? parsed.message
        : `Desktop command${command ? ` ${command}` : ''} failed`
      return new AppError({
        code,
        messageKey: typeof parsed.messageKey === 'string' ? parsed.messageKey : undefined,
        message,
        details: parsed.details,
        retryable: typeof parsed.retryable === 'boolean' ? parsed.retryable : undefined,
        command: command ?? (typeof parsed.command === 'string' ? parsed.command : undefined),
      }, error)
    }


    return new AppError({
      code: 'invoke-failed',
      message: typeof parsed === 'string' ? parsed : 'Desktop command failed',
      command,
    }, error)
  }

  /// User-facing message in the active language: resolves the backend
  /// messageKey through the i18n registry and falls back to the raw Rust
  /// message when no localized entry exists (wps_03 D2).
  localizedMessage(): string {
    if (this.messageKey) {
      const translated = t(this.messageKey as TranslationKey)
      if (translated !== this.messageKey) return translated
    }
    return this.message
  }

  toJSON(): AppErrorData {
    return {
      code: this.code,
      messageKey: this.messageKey,
      message: this.message,
      details: this.details,
      retryable: this.retryable,
      command: this.command,
    }
  }
}

/// Resolve any thrown value to a localized, user-readable message. UI catch
/// blocks should use this instead of `error.message` so backend messageKeys
/// reach the user (wps_03 D2).
export function errorMessage(error: unknown): string {
  if (error instanceof AppError) return error.localizedMessage()
  if (error instanceof Error) {
    // Non-AppError Error may still be a serialized backend error structurally.
    return AppError.from(error).localizedMessage()
  }
  return AppError.from(error).localizedMessage()
}

export function unavailableError(capability: string): AppError {
  return new AppError({
    code: 'desktop-api-unavailable',
    message: `${capability} is unavailable outside a supported desktop runtime`,
  })
}
