import assert from 'node:assert/strict'
import { ensureLocaleLoaded, isLocaleLoaded } from '../src/lib/i18n/locale-loader'
import { t } from '../src/lib/i18n/translate'
import { AppError, errorMessage } from '../src/platform/app-error'

async function main(): Promise<void> {
  // 0. Default runtime keeps zh-CN preloaded while deferring en until requested;
  // AppError code recognition below runs while en is still unloaded.
  assert.equal(isLocaleLoaded('zh-CN'), true)
  assert.equal(isLocaleLoaded('en'), false)
  assert.equal(t('menu.file', 'en'), t('menu.file', 'zh-CN'))
  // 1. Standard Error wrapping serialized backend AppError JSON preserves metadata.
  const wrapped = new Error(JSON.stringify({
    code: 'provider-timeout',
    messageKey: 'errors.provider-timeout',
    message: 'timed out',
    retryable: true,
    details: { attempt: 2 },
  }))
  const parsed = AppError.from(wrapped, 'agents_chat')
  assert.equal(parsed.code, 'provider-timeout')
  assert.equal(parsed.messageKey, 'errors.provider-timeout')
  assert.equal(parsed.message, 'timed out')
  assert.equal(parsed.retryable, true)
  assert.deepEqual(parsed.details, { attempt: 2 })
  assert.equal(parsed.command, 'agents_chat')
  assert.equal(parsed.cause, wrapped)
  const expectedLocalized = t('errors.provider-timeout')
  assert.notEqual(expectedLocalized, 'errors.provider-timeout')
  assert.notEqual(expectedLocalized, 'timed out')
  assert.equal(parsed.localizedMessage(), expectedLocalized)
  assert.equal(errorMessage(wrapped), expectedLocalized)

  // 2. Wrapped JSON preserving its own command when no command arg is passed.
  const wrappedWithCommand = new Error(JSON.stringify({
    code: 'pty-write-busy',
    messageKey: 'errors.pty-write-busy',
    message: 'busy',
    retryable: true,
    command: 'process_terminal_write',
  }))
  const parsedWithCommand = AppError.from(wrappedWithCommand)
  assert.equal(parsedWithCommand.code, 'pty-write-busy')
  assert.equal(parsedWithCommand.retryable, true)
  assert.equal(parsedWithCommand.command, 'process_terminal_write')
  assert.equal(parsedWithCommand.cause, wrappedWithCommand)

  // 3. Renderer error codes are recognized as valid AppErrorCodes.
  for (const rendererCode of ['desktop-api-unavailable', 'invalid-response', 'invoke-failed'] as const) {
    const rendererWrapped = new Error(JSON.stringify({
      code: rendererCode,
      message: `renderer ${rendererCode}`,
    }))
    const parsedRenderer = AppError.from(rendererWrapped)
    assert.equal(parsedRenderer.code, rendererCode)
    assert.equal(parsedRenderer.message, `renderer ${rendererCode}`)
  }

  // 4. Structured JSON payloads with unknown codes or prototype keys wrapped in Error
  // must map code to 'invoke-failed' while preserving structured metadata.
  const structuredUnknownCases = [
    {
      raw: JSON.stringify({
        code: 'unknown-future-code',
        message: 'future backend failure',
        messageKey: 'errors.future-code',
        retryable: true,
        details: { step: 'sync' },
        command: 'backend_cmd',
      }),
      expectedMessage: 'future backend failure',
      expectedMessageKey: 'errors.future-code',
      expectedRetryable: true,
      expectedDetails: { step: 'sync' },
      expectedCommand: 'backend_cmd',
    },
    {
      raw: JSON.stringify({
        code: 'toString',
        message: 'proto toString',
        messageKey: 'errors.provider-timeout',
        retryable: false,
      }),
      expectedMessage: 'proto toString',
      expectedMessageKey: 'errors.provider-timeout',
      expectedRetryable: false,
      expectedDetails: undefined,
      expectedCommand: undefined,
    },
    {
      raw: JSON.stringify({
        code: 'constructor',
        message: 'proto constructor',
        retryable: true,
      }),
      expectedMessage: 'proto constructor',
      expectedMessageKey: undefined,
      expectedRetryable: true,
      expectedDetails: undefined,
      expectedCommand: undefined,
    },
  ]
  for (const testCase of structuredUnknownCases) {
    const err = new Error(testCase.raw)
    const result = AppError.from(err, 'test_cmd')
    assert.equal(result.code, 'invoke-failed', `expected invoke-failed for ${testCase.raw}`)
    assert.equal(result.message, testCase.expectedMessage)
    assert.equal(result.messageKey, testCase.expectedMessageKey)
    assert.equal(result.retryable, testCase.expectedRetryable)
    assert.deepEqual(result.details, testCase.expectedDetails)
    assert.equal(result.command, 'test_cmd')
    assert.equal(result.cause, err)

    // Without an explicit command argument, embedded command is preserved.
    const resultWithoutArg = AppError.from(err)
    assert.equal(resultWithoutArg.code, 'invoke-failed')
    assert.equal(resultWithoutArg.command, testCase.expectedCommand)
  }

  // Non-string messageKey, non-boolean retryable, and missing message inside a structured payload
  // fall back safely without throwing.
  const malformedFieldsJson = JSON.stringify({
    code: 'future-backend-code',
    messageKey: 123,
    retryable: 'yes',
  })
  const malformedFieldsErr = new Error(malformedFieldsJson)
  const fromMalformedFields = AppError.from(malformedFieldsErr, 'test_cmd')
  assert.equal(fromMalformedFields.code, 'invoke-failed')
  assert.equal(fromMalformedFields.message, 'Desktop command test_cmd failed')
  assert.equal(fromMalformedFields.messageKey, undefined)
  assert.equal(fromMalformedFields.retryable, undefined)
  assert.equal(fromMalformedFields.command, 'test_cmd')
  assert.equal(fromMalformedFields.cause, malformedFieldsErr)

  // Empty JSON objects, invalid JSON, and plain strings wrapped in Error must
  // fall back to 'invoke-failed' and preserve the original error.message.
  const fallbackCases = [
    '{}',
    '{not-json}',
    'plain local failure',
  ]
  for (const rawMessage of fallbackCases) {
    const err = new Error(rawMessage)
    const result = AppError.from(err, 'test_cmd')
    assert.equal(result.code, 'invoke-failed', `expected invoke-failed for ${rawMessage}`)
    assert.equal(result.message, rawMessage, `expected original message preserved for ${rawMessage}`)
    assert.equal(result.messageKey, undefined)
    assert.equal(result.retryable, undefined)
    assert.equal(result.command, 'test_cmd')
    assert.equal(result.cause, err)
  }

  // 5. Raw string and plain object inputs with unknown codes also validate and fall back to 'invoke-failed'.
  const rawUnknownString = AppError.from('{"code":"unknown-future-code","message":"backend msg"}')
  assert.equal(rawUnknownString.code, 'invoke-failed')
  assert.equal(rawUnknownString.message, 'backend msg')

  const rawUnknownObj = AppError.from({ code: 'bogus-code', message: 'obj msg' })
  assert.equal(rawUnknownObj.code, 'invoke-failed')
  assert.equal(rawUnknownObj.message, 'obj msg')

  // 6. Tagged Error with known code keeps its code; tagged Error with unknown code falls back.
  const taggedKnown = Object.assign(new Error('tagged known'), { code: 'invalid-path' })
  assert.equal(AppError.from(taggedKnown).code, 'invalid-path')
  const taggedUnknown = Object.assign(new Error('tagged unknown'), { code: 'not-a-real-code' })
  assert.equal(AppError.from(taggedUnknown).code, 'invoke-failed')

  // 7. Loading en on demand populates the locale registry and activates English copy.
  assert.equal(isLocaleLoaded('en'), false)
  await ensureLocaleLoaded('en')
  assert.equal(isLocaleLoaded('en'), true)
  assert.equal(t('menu.file', 'en'), 'File')
  assert.notEqual(t('errors.provider-timeout', 'en'), t('errors.provider-timeout', 'zh-CN'))

  console.log('AppError contract checks passed')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
