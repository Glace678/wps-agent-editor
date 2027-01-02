import { readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TextDecoder } from 'node:util'
import { languages, setLanguage, translations } from '../src/lib/i18n'
import { t } from '../src/lib/i18n/translate'
import { OFFICE_SHORTCUT_CATALOG } from '../src/lib/office-shortcuts/catalog'
import { getShortcutCommandTranslationKey } from '../src/lib/office-shortcuts/i18n'
import type {
  LanguageCode,
  Translation,
  TranslationKey,
} from '../src/lib/i18n/types'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const localeDirectory = resolve(projectRoot, 'src/lib/i18n/locales')
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

// The generated DTO and all nine dictionaries use the registry. Producers must not
// bypass it with a literal that can silently drift away from the localized key.
function checkNativeErrorProducers(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) {
      checkNativeErrorProducers(path)
    } else if (entry.name.endsWith('.rs') && entry.name !== 'tests.rs') {
      const source = readFileSync(path, 'utf8')
      assert(
        !/\b(?:AppError::new|app_error)\(\s*"[\w-]+"/.test(source),
        'Use an error::codes constant in ' + path,
      )
    }
  }
}

checkNativeErrorProducers(resolve(projectRoot, 'src-tauri/src'))

function flatten(tree: unknown, prefix = ''): Map<string, string> {
  const result = new Map<string, string>()
  assert(typeof tree === 'object' && tree !== null, `Expected an object at ${prefix || '<root>'}`)

  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (typeof value === 'string') {
      result.set(path, value)
    } else {
      for (const [nestedKey, nestedValue] of flatten(value, path)) {
        result.set(nestedKey, nestedValue)
      }
    }
  }

  return result
}

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{([A-Za-z][A-Za-z0-9]*)\}/g)]
    .map((match) => match[1])
    .sort()
}

function countMatches(value: string, pattern: RegExp): number {
  return [...value.matchAll(pattern)].length
}

const localeEntries = Object.entries(translations) as [LanguageCode, Translation][]
// The canonical language list lives in `src/lib/i18n/types.ts`. Deriving the
// codes from it here keeps this script from silently drifting out of sync with
// the runtime list; drift is still caught by the translation-registry and
// locale-file checks below.
const expectedCodes = languages.map(({ code }) => code)
const reviewedLocaleCodes = ['ja', 'es', 'pt', 'de', 'fr', 'ru', 'ar'] as const
type ReviewedLocaleCode = (typeof reviewedLocaleCodes)[number]
// Locales that legitimately bypass the deep reviewed-section checks: `en` is the
// English baseline and `zh-CN` is the source-of-truth locale (not translated from
// English, so "copied from English" has no meaning there) -- both already get the
// generic key-parity, non-empty-value, placeholder, <30%-identical-to-English and
// script-family checks in the loop over `localeEntries` below.
//
// Hard consistency guard: every locale that is NOT explicitly exempted above MUST
// be listed in `reviewedLocaleCodes` (with its copiedEnglishAllowlist and
// reviewedTranslationExpectations). When a new locale is added to `languages` it
// lands in expectedCodes; unless it is added to this exempt list the assertion
// below fails, so a new language can never silently skip the reviewed-section
// checks just because the generic <30%-English threshold still passes.
const exemptReviewedCodes = ['en', 'zh-CN'] as const
const expectedReviewedCodes = expectedCodes
  .filter((code) => !(exemptReviewedCodes as readonly string[]).includes(code))
  .slice()
  .sort()
assert(
  JSON.stringify([...reviewedLocaleCodes].slice().sort()) === JSON.stringify(expectedReviewedCodes),
  'reviewedLocaleCodes must cover every non-exempt locale: expected ['
    + `${expectedReviewedCodes.join(', ')}], reviewed [`
    + `${[...reviewedLocaleCodes].slice().sort().join(', ')}]. `
    + 'Add the new locale to reviewedLocaleCodes (with its copiedEnglishAllowlist '
    + 'and reviewedTranslationExpectations) or, if it is a source/baseline locale, '
    + 'list it in exemptReviewedCodes.',
)
const reviewedSections = ['codeEditor.', 'bottomPanel.'] as const
const copiedEnglishAllowlist = {
  ja: [],
  es: ['bottomPanel.terminal', 'bottomPanel.variables'],
  pt: ['bottomPanel.terminal'],
  de: ['bottomPanel.terminal'],
  fr: ['bottomPanel.terminal', 'bottomPanel.variables'],
  ru: [],
  ar: [],
} satisfies Record<ReviewedLocaleCode, readonly string[]>
const reviewedTranslationExpectations = {
  ja: {
    'fileHandler.codeDocuments': 'コードファイル',
    'codeEditor.goToImplementation': '実装箇所へ移動',
    'notepad.openInNewTab': '新しいタブで開く',
    'notepad.openInNewWindow': '新しいウィンドウで開く',
    'notepad.autoCorrectDescription': 'スペルチェックが有効な場合、入力ミスを自動修正します。',
  },
  es: {
    'fileHandler.codeDocuments': 'Archivos de código',
    'codeEditor.stepOut': 'Salir de la depuración',
    'notepad.openInNewTab': 'Abrir en una pestaña nueva',
    'notepad.openInNewWindow': 'Abrir en una ventana nueva',
    'notepad.autoCorrectDescription': 'Los errores tipográficos se corrigen automáticamente al activar la revisión ortográfica.',
  },
  pt: {
    'fileHandler.codeDocuments': 'Arquivos de código',
    'codeEditor.runtimeMissing': 'O compilador ou ambiente de execução necessário não foi encontrado no PATH.',
    'codeEditor.inlineChat': 'Abrir chat embutido',
    'codeEditor.stepOver': 'Contornar',
    'codeEditor.stepInto': 'Intervir',
    'codeEditor.stepOut': 'Sair',
    'notepad.lineColumn': 'Lin. {line}, Col. {column}',
    'excelEditor.cannotLoad': 'Não foi possível carregar a pasta de trabalho: {error}',
    'excelEditor.cannotLoadGeneric': 'Não foi possível carregar a pasta de trabalho.',
    'excelEditor.loading': 'Carregando pasta de trabalho...',
    'notepad.openInNewTab': 'Abrir em uma nova guia',
    'notepad.openInNewWindow': 'Abrir em uma nova janela',
    'notepad.autoCorrectDescription': 'Os erros de digitação são corrigidos automaticamente quando a verificação ortográfica está ativada.',
  },
  de: {
    'fileHandler.codeDocuments': 'Codedateien',
    'appShell.browse': 'Durchsuchen',
    'appShell.homeNoRecent': 'Keine zuletzt geöffneten Ordner',
    'notepad.goToAction': 'Gehe zu',
    'codeEditor.goToImplementation': 'Zu den Implementierungen',
    'codeEditor.inlinePlaceholder': 'Fragen zum ausgewählten Code stellen oder ihn bearbeiten...',
    'notepad.openInNewTab': 'In neuer Registerkarte öffnen',
    'notepad.openInNewWindow': 'In neuem Fenster öffnen',
    'notepad.autoCorrectDescription': 'Tippfehler werden bei aktivierter Rechtschreibprüfung automatisch korrigiert.',
  },
  fr: {
    'fileHandler.codeDocuments': 'Fichiers de code',
    'codeEditor.goToImplementation': 'Atteindre les implémentations',
    'notepad.openInNewTab': 'Ouvrir dans un nouvel onglet',
    'notepad.openInNewWindow': 'Ouvrir dans une nouvelle fenêtre',
    'notepad.autoCorrectDescription': 'Les fautes de frappe sont automatiquement corrigées lorsque la vérification orthographique est activée.',
  },
  ru: {
    'fileHandler.codeDocuments': 'Файлы с кодом',
    'codeEditor.goToImplementation': 'Перейти к реализациям',
    'notepad.openInNewTab': 'Открыть в новой вкладке',
    'notepad.openInNewWindow': 'Открыть в новом окне',
    'notepad.autoCorrectDescription': 'Опечатки исправляются автоматически при включённой проверке орфографии.',
  },
  ar: {
    'fileHandler.codeDocuments': 'ملفات التعليمات البرمجية',
    'agentOrchestrator.agentUnavailable': 'الـ Agent المطلوب غير متاح أو معطّل',
    'excelEditor.closeDialog': 'إغلاق مربع الحوار',
    'excelEditor.excelDialog': 'مربع حوار Excel',
    'codeEditor.stepOver': 'تجاوز الدالة',
    'codeEditor.stepInto': 'الدخول إلى الدالة',
    'codeEditor.stepOut': 'الخروج من الدالة',
    'bottomPanel.callStack': 'مكدس الاستدعاءات',
    'bottomPanel.noFrames': 'لا توجد إطارات في مكدس الاستدعاءات',
    'bottomPanel.debugConsoleIdle': 'جلسة التصحيح غير قيد التشغيل',
    'bottomPanel.terminalExited': 'انتهت عملية الطرفية',
    'notepad.openInNewTab': 'فتح في علامة تبويب جديدة',
    'notepad.openInNewWindow': 'فتح في نافذة جديدة',
    'notepad.autoCorrectDescription': 'يتم تصحيح الأخطاء الإملائية تلقائيًا عند تشغيل التدقيق الإملائي.',
  },
} satisfies Record<ReviewedLocaleCode, Record<string, string>>
const countTextExpectations = {
  'zh-CN': {
    'codeEditor.referencesFound': '找到 {symbol} 的 {count} 个引用。',
    'bottomPanel.referencesHint': '共找到 {count} 个引用',
  },
  en: {
    'codeEditor.referencesFound': 'References found for {symbol}: {count}.',
    'bottomPanel.referencesHint': 'References found: {count}',
  },
  ja: {
    'codeEditor.referencesFound': '{symbol} の参照が {count} 件見つかりました。',
    'bottomPanel.referencesHint': '合計 {count} 件の参照が見つかりました',
  },
  es: {
    'codeEditor.referencesFound': 'Referencias encontradas para {symbol}: {count}.',
    'bottomPanel.referencesHint': 'Referencias encontradas: {count}',
  },
  pt: {
    'codeEditor.referencesFound': 'Referências encontradas para {symbol}: {count}.',
    'bottomPanel.referencesHint': 'Referências encontradas: {count}',
  },
  de: {
    'codeEditor.referencesFound': 'Gefundene Referenzen für {symbol}: {count}.',
    'bottomPanel.referencesHint': 'Gefundene Referenzen: {count}',
  },
  fr: {
    'codeEditor.referencesFound': 'Références trouvées pour {symbol} : {count}.',
    'bottomPanel.referencesHint': 'Références trouvées : {count}',
  },
  ru: {
    'codeEditor.referencesFound': 'Найдено ссылок для {symbol}: {count}.',
    'bottomPanel.referencesHint': 'Всего найдено ссылок: {count}',
  },
  ar: {
    'codeEditor.referencesFound': 'عدد المراجع التي تم العثور عليها لـ {symbol}: {count}.',
    'bottomPanel.referencesHint': 'عدد المراجع التي تم العثور عليها: {count}',
  },
} satisfies Record<LanguageCode, Record<'codeEditor.referencesFound' | 'bottomPanel.referencesHint', string>>
const windowsNotepadFontPreviews = {
  'zh-CN': '海浪的声音平静了我的心灵。',
  en: 'The sound of ocean waves calms my soul.',
  ja: '海の波の音が私の心を落ち着かせます。',
  es: 'El sonido de las olas del mar me calma el alma.',
  pt: 'O som das ondas do oceano acalma minha alma.',
  de: 'Das Rauschen der Wellen des Ozeans beruhigt meine Seele.',
  fr: 'Les sons des vagues de l’océan apaisent mon âme.',
  ru: 'Звуки океана успокаивают меня.',
  ar: 'صوت أمواج المحيط يهدئ روحي.',
} satisfies Record<LanguageCode, string>
const registeredCodes = localeEntries.map(([code]) => code)
const expectedFiles = expectedCodes
  .map((code) => `${code}.ts`)
  .sort()
const actualFiles = readdirSync(localeDirectory)
  .filter((name) => name.endsWith('.ts'))
  .sort()

assert(
  JSON.stringify([...registeredCodes].sort()) === JSON.stringify([...expectedCodes].sort()),
  'The language list and translation registry are out of sync.',
)
assert(
  JSON.stringify(actualFiles) === JSON.stringify(expectedFiles),
  `Unexpected locale files. Expected ${expectedFiles.join(', ')}, received ${actualFiles.join(', ')}.`,
)

for (const code of expectedCodes) {
  assert(
    translations[code].notepad.fontPreview === windowsNotepadFontPreviews[code],
    `${code}: the font preview must match Windows Notepad SettingFontSampleText.`,
  )
}

const english = flatten(translations.en)
const englishKeys = [...english.keys()].sort()
// Baseline key count. The exact value is deliberate: it makes this a hard guard
// against accidentally deleting a whole section of the English tree, which a
// threshold check would let through. Update the literal (and note the source)
// whenever keys are intentionally added or removed.
//
// 739 -> 761: the agent-collaboration UI added 22 keys — 21 under `agentUi`
// (collaborationChat, collaborationMode, modeDirected/modeParallel and their
// hints, directorAgent, stopCollaboration, backToChat, delegationTag and the
// line* timeline strings) plus pdfViewer.bodyEditHint.
// 761 -> 884: defect-report work added the earlier collaboration/editor strings
// plus codeEditor.runFailed, presentationViewer.editFailedGeneric, the
// `debugger` namespace (5), agentUi.lineEventsTruncated and
// agentUi.reasoningTokens.
// 884 -> 886: wps_05 added menu.pasteHint and bottomPanel.problemsLoadFailed.
// 886 -> 888: localized provider timeout and agent collaboration errors.
// 888 -> 889: surface state-recovery notices to the desktop shell.
// 889 -> 890: register `errors.conversion-failed` in codes::ALL and all 9 locales.
// 890 -> 896: agentUi prompt-cache badge/details/session tooltip & code-copy strings.
// 896 -> 897: #240 added taskStatus.retryable indicator for retryable AppError statuses.
// 897 -> 902: #285 added excelEditor converter error classification & retry button strings.
// 902 -> 910: #314 added pdfViewer find bar labels, tooltips, and scanned-PDF notice.
// 910 -> 911: #317 added appShell.saveHistoryWarning for local history snapshot failures.
// 911 -> 914: #319 added excelEditor unsupported-chart warning banner, save confirmation, and dismiss label.
// 914 -> 930: #322 added pdfViewer page organizer, image replacement, Save As, and Export controls.
// 930 -> 932: #387 added agentUi session prompt-cache telemetry & badge keys (+2).
// 932 -> 933: #397 added excelEditor multi-sheet CSV export warning key (+1).
// 933 -> 952: #425 added AI document edit confirm-gate & diff-preview keys (+19).
// 952 -> 976: #426 added pdfViewer review markup annotation & sidebar keys (+24).
// 976 -> 985: #444 added pdfViewer outline & link overlay keys (+9).
// 985 -> 986: #456 added legacy Office interop / converter retry feedback key (+1).
// 986 -> 988: #672 added taskStatus.retry and taskStatus.restoreDraft (+2).
// 988 -> 989: #679 added appShell.saveAsDirtyTabBlocked (+1).
// 989 -> 995: #683 added presentationViewer speaker notes & printWithNotes keys (+6).
// 995 -> 999: #685 added single-agent streaming tool & document progress keys under agentUi (+4).
// 999 -> 1001: #686 added presentationViewer.moveSlideUp and presentationViewer.moveSlideDown for PPTX slide reordering (+2).
// 1001 -> 1002: #698 added codeEditor.saveAsKeptEdits for in-flight Save As edit retention (+1).
// 1002 -> 1004: #705 added agentUi.messageIncompleteError and agentUi.messageIncompleteCancelled (+2).
// 1004 -> 1006: #722 added presentationViewer.reuseConformanceMismatch and errors.presentation-reuse-conformance-mismatch (+2).
// 1006 -> 1010: #725 added appShell recoveryNotice detail toggle & copy-path keys (+4).
// 1010 -> 1019: added excelEditor unmodeled OOXML parts banner, confirm & category label keys (+9).
// 1019 -> 1029: added errors.file-conflict (+1) and appShell external-change / save-conflict keys (+9).
// 1029 -> 1031: added bottomPanel.newTerminal and bottomPanel.terminalSessions for terminal tablist accessibility (+2).
assert(englishKeys.length === 1031, `Expected 1031 translation keys, received ${englishKeys.length}.`)

const flattenedByLocale = new Map<LanguageCode, Map<string, string>>()
const localeBodies = {} as Record<LanguageCode, string>
const identicalCounts = new Map<LanguageCode, number>()

for (const [code, translation] of localeEntries) {
  const current = code === 'en' ? english : flatten(translation)
  flattenedByLocale.set(code, current)
  const currentKeys = [...current.keys()].sort()

  assert(
    JSON.stringify(currentKeys) === JSON.stringify(englishKeys),
    `${code}: key tree differs from en.`,
  )

  for (const key of englishKeys) {
    const englishValue = english.get(key)!
    const localizedValue = current.get(key)!
    assert(localizedValue.trim().length > 0, `${code}:${key} is empty.`)
    assert(
      JSON.stringify(placeholders(localizedValue)) ===
        JSON.stringify(placeholders(englishValue)),
      `${code}:${key} has a different placeholder set.`,
    )
  }

  const body = [...current.values()].join('\n')
  localeBodies[code] = body
  assert(!body.includes('\uFFFD'), `${code}: contains the Unicode replacement character.`)
  assert(!body.includes('�?'), `${code}: contains a damaged UTF-8 sequence.`)
  assert(!body.includes('…'), `${code}: use three periods for ellipses.`)
  assert(!/\[(?:WordEditor|LightweightOffice)\]/.test(body), `${code}: contains debug log text.`)
  assert(!body.includes(' MB)'), `${code}: contains the old download fragment.`)
  assert(body.includes('insert_text'), `${code}: insert_text was translated or removed.`)
  assert(body.includes('append_paragraph'), `${code}: append_paragraph was translated or removed.`)
  assert(body.includes('replace_text'), `${code}: replace_text was translated or removed.`)
  assert(body.includes('read_document'), `${code}: read_document was translated or removed.`)
  assert(body.includes('```tool'), `${code}: the tool code-block identifier is missing.`)
  if (code !== 'en') {
    const identical = englishKeys.filter((key) => current.get(key) === english.get(key))
    identicalCounts.set(code, identical.length)
    assert(
      identical.length < englishKeys.length * 0.3,
      `${code}: ${identical.length}/${englishKeys.length} values are copied from English.`,
    )
    assert(
      translation.agents.customAssistantPrompt !== translations.en.agents.customAssistantPrompt,
      `${code}: an Agent system prompt was copied from English.`,
    )
  } else {
    identicalCounts.set(code, 0)
  }
}

const sharedReviewedTerms = [
  ['codeEditor.output', 'bottomPanel.output'],
  ['codeEditor.references', 'bottomPanel.references'],
  ['codeEditor.clearOutput', 'bottomPanel.clearOutput'],
  ['codeEditor.copyOutput', 'bottomPanel.copyOutput'],
  ['codeEditor.closePanel', 'bottomPanel.closePanel'],
  ['codeEditor.noOutput', 'bottomPanel.noOutput'],
] as const
for (const [code] of localeEntries) {
  const current = flattenedByLocale.get(code)!
  for (const [editorKey, panelKey] of sharedReviewedTerms) {
    assert(
      current.get(editorKey) === current.get(panelKey),
      `${code}: ${editorKey} and ${panelKey} must use the same terminology.`,
    )
  }
}

for (const code of reviewedLocaleCodes) {
  const current = flattenedByLocale.get(code)!
  const copiedInReviewedSections = englishKeys
    .filter((key) => reviewedSections.some((section) => key.startsWith(section)))
    .filter((key) => current.get(key) === english.get(key))
    .sort()
  const allowedCopiedValues = [...copiedEnglishAllowlist[code]].sort()
  assert(
    JSON.stringify(copiedInReviewedSections) === JSON.stringify(allowedCopiedValues),
    `${code}: unexpected English copies in codeEditor/bottomPanel: ${copiedInReviewedSections.join(', ') || '<none>'}.`,
  )
  assert(
    translations[code].fileHandler.codeDocuments !== translations.en.fileHandler.codeDocuments,
    `${code}: fileHandler.codeDocuments was copied from English.`,
  )

  for (const [key, expected] of Object.entries(reviewedTranslationExpectations[code])) {
    assert(current.get(key) === expected, `${code}:${key} must be ${JSON.stringify(expected)}.`)
  }
}

for (const [key, value] of flattenedByLocale.get('fr')!) {
  assert(!/\p{L}'\p{L}/u.test(value), `fr:${key} contains a straight apostrophe between letters.`)
}

for (const code of expectedCodes) {
  const current = flattenedByLocale.get(code)!
  for (const [key, expected] of Object.entries(countTextExpectations[code])) {
    assert(current.get(key) === expected, `${code}:${key} must use the reviewed count-safe wording.`)
  }

  for (const count of [0, 1, 2]) {
    const symbol = `SampleSymbol${count}`
    const references = t('codeEditor.referencesFound', { count, symbol }, code)
    const hint = t('bottomPanel.referencesHint', { count }, code)
    assert(references.includes(String(count)), `${code}: codeEditor.referencesFound did not interpolate count=${count}.`)
    assert(references.includes(symbol), `${code}: codeEditor.referencesFound did not interpolate {symbol}.`)
    assert(!references.includes('{count}') && !references.includes('{symbol}'), `${code}: codeEditor.referencesFound retains a placeholder.`)
    assert(hint.includes(String(count)), `${code}: bottomPanel.referencesHint did not interpolate count=${count}.`)
    assert(!hint.includes('{count}'), `${code}: bottomPanel.referencesHint retains {count}.`)
  }
}

const i18nSourceFiles = [
  ...actualFiles.map((fileName) => resolve(localeDirectory, fileName)),
  resolve(projectRoot, 'src/lib/i18n/index.ts'),
  resolve(projectRoot, 'src/lib/i18n/translate.ts'),
  resolve(projectRoot, 'src/lib/i18n/types.ts'),
]

for (const filePath of i18nSourceFiles) {
  const bytes = readFileSync(filePath)
  utf8Decoder.decode(bytes)
  assert(
    !(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf),
    `${filePath}: UTF-8 BOM is not expected.`,
  )
}

assert(countMatches(localeBodies['zh-CN'], /\p{Script=Han}/gu) > 100, 'zh-CN: insufficient Simplified Chinese text.')
assert(countMatches(localeBodies.ja, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu) > 100, 'ja: insufficient Japanese text.')
assert(countMatches(localeBodies.ru, /\p{Script=Cyrillic}/gu) > 500, 'ru: insufficient Cyrillic text.')
assert(countMatches(localeBodies.ar, /\p{Script=Arabic}/gu) > 500, 'ar: insufficient Arabic text.')
assert(countMatches(localeBodies.pt, /[áàâãéêíóôõúçÁÀÂÃÉÊÍÓÔÕÚÇ]/gu) > 30, 'pt: Portuguese accents are missing.')

assert(translations.ar.menu.quit.includes('خروج'), 'ar: Quit must use خروج.')
assert(translations.ru.menu.file === 'Файл', 'ru: File must use Cyrillic.')
assert(translations.ja.menu.file === 'ファイル', 'ja: File must use Japanese script.')
assert(translations['zh-CN'].providerSettings.search.includes('模型服务商'), 'zh-CN: Provider terminology is inconsistent.')
assert(translations.en.providerRegistry.tongyiQianwen === 'Qwen', 'en: Qwen brand name is inconsistent.')
assert(translations['zh-CN'].providerRegistry.tongyiQianwen === '通义千问', 'zh-CN: 通义千问 brand name is inconsistent.')
assert(translations.en.providerRegistry.zhipuAi === 'Zhipu AI', 'en: Zhipu AI brand name is inconsistent.')
assert(translations['zh-CN'].providerRegistry.zhipuAi === '智谱 AI', 'zh-CN: 智谱 AI brand name is inconsistent.')

const shortcutTranslationKeys = OFFICE_SHORTCUT_CATALOG.map((binding) =>
  getShortcutCommandTranslationKey(binding.id))
assert(
  new Set(shortcutTranslationKeys).size === OFFICE_SHORTCUT_CATALOG.length,
  'Shortcut binding ids must map to unique translation keys.',
)
for (const [bindingIndex, key] of shortcutTranslationKeys.entries()) {
  const binding = OFFICE_SHORTCUT_CATALOG[bindingIndex]
  for (const code of expectedCodes) {
    assert(t(key, code) !== key, `${code}: missing shortcut translation for ${binding.id}.`)
  }
}

assert(t('pdfViewer.pageNumber', { number: 7 }, 'zh-CN') === '第 7 页', 'Interpolation failed for zh-CN.')
assert(t('notepad.currentZoom', { percent: 125 }, 'en') === 'Zoom 125%', 'Zoom interpolation failed for en.')
assert(t('menu.file', 'ja') === 'ファイル', 'The Japanese menu lookup failed.')
assert(t('menu.file', 'de') === 'Datei', 'The German menu lookup failed.')
assert(t('menu.file', 'fr') === 'Fichier', 'The French menu lookup failed.')
assert(t('menu.file', 'ru') === 'Файл', 'The Russian menu lookup failed.')
const japaneseMenu = translations.ja.menu as { file?: string }
const japaneseFileLabel = japaneseMenu.file
delete japaneseMenu.file
assert(t('menu.file', 'ja') === 'File', 'A missing localized value must fall back to English.')
japaneseMenu.file = japaneseFileLabel

assert(t('missing.key' as TranslationKey, 'en') === 'missing.key', 'Unknown keys must fall back to the key itself.')
setLanguage('ru')
assert(t('menu.file') === 'Файл', 'The active-language lookup failed.')
setLanguage('zh-CN')

console.log(`i18n check passed: ${localeEntries.length} locales, ${englishKeys.length} keys per locale.`)
for (const [code] of localeEntries) {
  const size = flattenedByLocale.get(code)!.size
  const identical = identicalCounts.get(code)!
  console.log(`${code}: keys=${size}, identicalToEn=${identical}`)
}
