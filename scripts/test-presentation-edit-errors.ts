import assert from 'node:assert/strict'
import { translations, type LanguageCode, type TranslationKey, type TranslationParams } from '../src/lib/i18n'
import { t } from '../src/lib/i18n/translate'
import { describeEditError } from '../src/lightweight-office/editors/use-presentation-file-actions'
import { AppError } from '../src/platform/app-error'

function makeTranslator(language: LanguageCode) {
  return (key: TranslationKey, params?: TranslationParams) => t(key, params, language)
}

function main(): void {
  const locales: readonly LanguageCode[] = ['en', 'zh-CN']

  // 1. All 6 target error codes map to their specific localized messages in en and zh-CN.
  for (const language of locales) {
    const translate = makeTranslator(language)

    const dependencyMissing = describeEditError(
      new AppError({
        code: 'dependency-missing',
        message: 'No compatible converter found',
        messageKey: 'errors.dependency-missing',
      }),
      translate,
    )
    assert.equal(dependencyMissing, translate('presentationViewer.editorUnavailable'))
    assert.match(dependencyMissing, /LibreOffice/)
    assert.doesNotMatch(dependencyMissing, /Simple editing|简单编辑/)

    const mappedErrors: ReadonlyArray<readonly [AppError['code'], TranslationKey]> = [
      ['timeout', 'errors.timeout'],
      ['file-too-large', 'errors.file-too-large'],
      ['conversion-failed', 'errors.conversion-failed'],
      ['presentation-too-many-slides', 'errors.presentation-too-many-slides'],
      ['presentation-text-too-large', 'errors.presentation-text-too-large'],
    ]

    for (const [code, expectedKey] of mappedErrors) {
      const actual = describeEditError(
        new AppError({
          code,
          message: `backend ${code}`,
          messageKey: expectedKey,
        }),
        translate,
      )
      assert.equal(actual, translate(expectedKey), `${language}: ${code} should map to ${expectedKey}`)
      assert.notEqual(
        actual,
        translate('presentationViewer.editFailedGeneric'),
        `${language}: ${code} must not fall back to generic edit error`,
      )
    }
  }

  // 2. Serialized backend AppError JSON wrapped in a native Error is normalized via AppError.from().
  const enT = makeTranslator('en')
  const serializedDependency = new Error(JSON.stringify({
    code: 'dependency-missing',
    message: 'No compatible Office converter found',
    messageKey: 'errors.dependency-missing',
  }))
  assert.equal(
    describeEditError(serializedDependency, enT),
    enT('presentationViewer.editorUnavailable'),
  )

  const serializedTimeout = new Error(JSON.stringify({
    code: 'timeout',
    message: 'Converter timed out',
    messageKey: 'errors.timeout',
  }))
  assert.equal(
    describeEditError(serializedTimeout, enT),
    enT('errors.timeout'),
  )

  // 3. Adjacent regression branches keep their existing contracts.
  for (const language of locales) {
    const translate = makeTranslator(language)

    assert.equal(
      describeEditError(
        new AppError({
          code: 'presentation-cannot-delete-only-slide',
          message: 'cannot delete only slide',
        }),
        translate,
      ),
      translate('presentationViewer.cannotDeleteOnlySlide'),
    )

    assert.equal(
      describeEditError(
        new AppError({
          code: 'presentation-reuse-conformance-mismatch',
          message: 'conformance mismatch',
          details: {
            sourceConformance: 'strict',
            destinationConformance: 'transitional',
          },
        }),
        translate,
      ),
      translate('presentationViewer.reuseConformanceMismatch', {
        source: 'Strict OOXML',
        destination: 'Transitional OOXML',
      }),
    )

    assert.equal(
      describeEditError(
        new AppError({
          code: 'presentation-reuse-conformance-mismatch',
          message: 'conformance mismatch without details',
        }),
        translate,
      ),
      translate('errors.presentation-reuse-conformance-mismatch'),
    )

    assert.equal(
      describeEditError(
        new AppError({
          code: 'presentation-reuse-empty',
          message: 'no slides to reuse',
        }),
        translate,
      ),
      translate('presentationViewer.reuseFailed'),
    )

    const originalWarn = console.warn
    const warnings: unknown[][] = []
    console.warn = (...args: unknown[]) => {
      warnings.push(args)
    }
    try {
      assert.equal(
        describeEditError(new Error('unexpected failure'), translate),
        translate('presentationViewer.editFailedGeneric'),
      )
      assert.equal(
        describeEditError(
          new AppError({
            code: 'internal',
            message: 'unmapped internal error',
          }),
          translate,
        ),
        translate('presentationViewer.editFailedGeneric'),
      )
    } finally {
      console.warn = originalWarn
    }
    assert.equal(warnings.length, 2)
  }

  // 4. All 9 locale dictionaries mention LibreOffice in presentationViewer.editorUnavailable.
  for (const [code, dict] of Object.entries(translations)) {
    assert.match(
      dict.presentationViewer.editorUnavailable,
      /LibreOffice/,
      `${code}: presentationViewer.editorUnavailable must mention LibreOffice`,
    )
  }
}

main()
