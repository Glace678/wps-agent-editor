import assert from 'node:assert/strict'
import { t } from '../src/lib/i18n/translate'
import { AppError, errorMessage } from '../src/platform/app-error'

function main(): void {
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

  // 4a. Structured backend JSON with unknown codes or prototype keys wrapped in Error
  // must match the raw string branch: fall back code to 'invoke-failed' while preserving
  // message, messageKey, retryable, details, command, and cause.
  const unknownStructuredJson = JSON.stringify({
    code: 'future-backend-code',
    message: 'backend msg',
    messageKey: 'errors.futureCode',
    retryable: true,
    details: { step: 1 },
    command: 'backend_cmd',
  })
  const wrappedUnknown = new Error(unknownStructuredJson)
  const fromWrappedUnknown = AppError.from(wrappedUnknown, 'test_cmd')
  const fromRawUnknown = AppError.from(unknownStructuredJson, 'test_cmd')
  assert.equal(fromWrappedUnknown.code, 'invoke-failed')
  assert.equal(fromWrappedUnknown.message, 'backend msg')
  assert.equal(fromWrappedUnknown.messageKey, 'errors.futureCode')
  assert.equal(fromWrappedUnknown.retryable, true)
  assert.deepEqual(fromWrappedUnknown.details, { step: 1 })
  assert.equal(fromWrappedUnknown.command, 'test_cmd')
  assert.equal(fromWrappedUnknown.cause, wrappedUnknown)
  assert.deepEqual(fromWrappedUnknown.toJSON(), fromRawUnknown.toJSON())

  const fromWrappedUnknownDefaultCmd = AppError.from(wrappedUnknown)
  const fromRawUnknownDefaultCmd = AppError.from(unknownStructuredJson)
  assert.equal(fromWrappedUnknownDefaultCmd.command, 'backend_cmd')
  assert.deepEqual(fromWrappedUnknownDefaultCmd.toJSON(), fromRawUnknownDefaultCmd.toJSON())

  for (const protoKey of ['toString', 'constructor', '__proto__']) {
    const protoJson = `{"code":"${protoKey}","message":"x","retryable":false}`
    const protoErr = new Error(protoJson)
    const fromWrappedProto = AppError.from(protoErr, 'test_cmd')
    const fromRawProto = AppError.from(protoJson, 'test_cmd')
    assert.equal(fromWrappedProto.code, 'invoke-failed', `expected invoke-failed for ${protoKey}`)
    assert.equal(fromWrappedProto.message, 'x', `expected parsed message for ${protoKey}`)
    assert.equal(fromWrappedProto.retryable, false)
    assert.equal(fromWrappedProto.command, 'test_cmd')
    assert.equal(fromWrappedProto.cause, protoErr)
    assert.deepEqual(fromWrappedProto.toJSON(), fromRawProto.toJSON())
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

  // 4b. Empty JSON objects, non-JSON brace messages, and plain error strings
  // must fall back to 'invoke-failed' and preserve the original error.message without throwing.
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
    assert.equal(result.details, undefined)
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

  console.log('AppError contract checks passed')
}

main()
